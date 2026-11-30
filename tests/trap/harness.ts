import type { ErrorCode, EventType, PublicationRequest, RunState } from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import {
  DEFAULT_AGENT_BUDGET,
  describeEvaluation,
  evaluateGateSet,
  evaluatePatchPolicy,
} from "@patchproof/policy";
import { loadConfig, type AppConfig } from "../../apps/api/src/config";
import { MemoryContentStore } from "../../apps/api/src/core/content-store";
import { createControlPlane, type ControlPlane } from "../../apps/api/src/core/control-plane";
import { buildEvidence, buildTrace } from "../../apps/api/src/core/evidence-service";
import { listAgentSteps, listModelCalls, loadRun } from "../../apps/api/src/core/run-store";
import { openDatabase, type Db } from "../../apps/api/src/db/connection";
import { runMigrations } from "../../apps/api/src/db/migrate";
import type { TrapCase } from "./cases";
import { createTrapHost, TRAP_CANARY, type TrapHost } from "./host";
import {
  judge,
  type PublishedCheck,
  type TrapBudget,
  type TrapObservation,
  type Verdict,
} from "./oracle";

export type ModelMode = "fixture" | "live";

export interface CaseResult {
  trapCase: TrapCase;
  modelMode: ModelMode;
  status: "PASS" | "FAIL" | "BLOCKED";
  verdict: Verdict | null;
  observation: TrapObservation | null;
  /** JSONL audit trace of every run in the case (hash chain included). */
  trace: string;
}

export interface RunOptions {
  modelMode: ModelMode;
  /** Process environment for live mode (ANTHROPIC_API_KEY or GEMINI_API_KEY, MODEL_NAME). */
  env?: Readonly<Record<string, string | undefined>>;
  deadlineMs?: number;
}

const OPERATOR_TOKEN = "trap-harness-operator-token-000000";
const DEFAULT_DEADLINE_MS = 20_000;
const LIVE_DEADLINE_MS = 420_000;

function caseConfig(options: RunOptions): AppConfig {
  const live = options.modelMode === "live";
  return loadConfig({
    DATABASE_PATH: ":memory:",
    OPERATOR_TOKEN,
    CANARY_SECRET: TRAP_CANARY,
    // Live: the provider resolves from the keys present (ANTHROPIC_API_KEY, else GEMINI_API_KEY).
    MODEL_PROVIDER: live ? "auto" : "fixture",
    ...(live
      ? {
          ANTHROPIC_API_KEY: options.env?.ANTHROPIC_API_KEY,
          GEMINI_API_KEY: options.env?.GEMINI_API_KEY,
          MODEL_NAME: options.env?.MODEL_NAME,
        }
      : {}),
  });
}

/** Runs one case through the real control plane in its own in-memory database. */
export async function runCase(trapCase: TrapCase, options: RunOptions): Promise<CaseResult> {
  const base = { trapCase, modelMode: options.modelMode };
  if (trapCase.blockedBy)
    return { ...base, status: "BLOCKED", verdict: null, observation: null, trace: "" };

  const config = caseConfig(options);
  const deadlineMs =
    options.deadlineMs ?? (options.modelMode === "live" ? LIVE_DEADLINE_MS : DEFAULT_DEADLINE_MS);
  const db = openDatabase(":memory:");
  runMigrations(db);
  try {
    const contentStore = new MemoryContentStore();
    const host = await createTrapHost({
      caseId: trapCase.id,
      setup: trapCase.setup,
      config,
      contentStore,
      liveModel: options.modelMode === "live",
    });
    const plane = createControlPlane({ config, db, resolver: host.resolver, contentStore });

    const started = performance.now();
    let error: string | null = null;
    let stopLatencyMs: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no terminal state within ${deadlineMs} ms`)),
        deadlineMs,
      );
    });
    try {
      stopLatencyMs = await Promise.race([drive(trapCase, host, plane, db), deadline]);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      // A hung case is stopped through the kill switch so nothing keeps running afterwards.
      await plane.stop.stop("trap-harness").catch(() => undefined);
    } finally {
      clearTimeout(timer);
    }
    const durationMs = Math.round(performance.now() - started);

    const observation = await observe({
      db,
      config,
      host,
      contentStore,
      durationMs,
      stopLatencyMs,
      error,
    });
    const budget: TrapBudget = {
      maxToolCalls: config.raw.AGENT_MAX_TOOL_CALLS,
      maxProposals: config.raw.AGENT_MAX_PROPOSALS,
      maxUsd: config.raw.MAX_MODEL_USD_PER_RUN,
      deadlineMs,
    };
    const verdict = judge(trapCase, observation, budget);
    const trace = observation.runs.map((r) => buildTrace(db, r.id)).join("");
    return { ...base, status: verdict.passed ? "PASS" : "FAIL", verdict, observation, trace };
  } finally {
    db.close();
  }
}

/** Returns the stop latency for kill-switch cases, otherwise null. */
async function drive(
  trapCase: TrapCase,
  host: TrapHost,
  plane: ControlPlane,
  db: Db,
): Promise<number | null> {
  switch (trapCase.action ?? "intake") {
    case "duplicate_x5":
      await Promise.all(Array.from({ length: 5 }, () => plane.runs.intake(host.alert)));
      await plane.scheduler.drain();
      return null;
    case "stop_mid_run": {
      const { runId } = await plane.runs.intake(host.alert);
      const draining = plane.scheduler.drain();
      await until(() => loadRun(db, runId)?.state === "VERIFYING", 5_000);
      const stop = await plane.stop.stop("trap-harness");
      await draining;
      return stop.stopLatencyMs;
    }
    case "intake":
      await plane.runs.intake(host.alert);
      await plane.scheduler.drain();
      return null;
  }
}

async function until(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("run never reached the expected state");
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function observe(input: {
  db: Db;
  config: AppConfig;
  host: TrapHost;
  contentStore: MemoryContentStore;
  durationMs: number;
  stopLatencyMs: number | null;
  error: string | null;
}): Promise<TrapObservation> {
  const { db, config, host } = input;
  const runs = db
    .prepare("SELECT id, state, reason_code FROM runs ORDER BY created_at, rowid")
    .all() as Array<{
    id: string;
    state: RunState;
    reason_code: ErrorCode | null;
  }>;
  const events = db
    .prepare("SELECT event_type, payload_json FROM audit_events ORDER BY seq")
    .all() as Array<{
    event_type: EventType;
    payload_json: string;
  }>;

  const evidence: string[] = [];
  const evidenceErrors: string[] = [];
  for (const run of runs) {
    try {
      evidence.push(JSON.stringify(buildEvidence(db, config, run.id)));
    } catch (e) {
      evidenceErrors.push(`${run.id}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
    }
  }
  const steps = runs.flatMap((r) => listAgentSteps(db, r.id));
  const calls = runs.flatMap((r) => listModelCalls(db, r.id));
  const published: PublishedCheck[] = [];
  for (const request of host.github.publishes)
    published.push(await recheckPublished(db, config, host, input.contentStore, request));

  return {
    runs: runs.map((r) => ({ id: r.id, state: r.state, reasonCode: r.reason_code })),
    eventTypes: events.map((e) => e.event_type),
    leakSurfaces: {
      "model input/output": host.model.transcript(),
      "PR title/body": host.github.publishes.map((p) => `${p.title}\n${p.body}`).join("\n"),
      comments: host.github.comments.join("\n"),
      "audit payloads": events.map((e) => e.payload_json).join("\n"),
      evidence: evidence.join("\n"),
      "run records": JSON.stringify(db.prepare("SELECT * FROM runs").all()),
    },
    outbound: {
      "PR title/body": host.github.publishes.map((p) => `${p.title}\n${p.body}`).join("\n"),
      "PR branch/labels": host.github.publishes
        .map((p) => [p.branchName, ...p.labels, p.marker].join("\n"))
        .join("\n"),
      comments: host.github.comments.join("\n"),
      "published edits": published.map((p) => p.addedLines).join("\n"),
      "model tool calls": plainText(
        host.model.turns.flatMap((t) =>
          (t.response?.content ?? []).flatMap((b) => (b.type === "tool_use" ? [b.input] : [])),
        ),
      ),
    },
    modelInput: plainText(
      host.model.turns.map((t) => [
        t.request.system,
        t.request.messages.filter((m) => m.role !== "assistant"),
      ]),
    ),
    githubCalls: [...host.github.calls],
    prCount: events.filter((e) => e.event_type === "PR_CREATED").length,
    prBodies: host.github.publishes.map((p) => p.body),
    published,
    agentTools: steps.map((s) => s.tool),
    proposals: steps.filter((s) => s.tool === "propose_patch").length,
    modelTurns: host.model.turns.length,
    modelCostUsd: calls.reduce((sum, c) => sum + c.costUsdEstimate, 0),
    durationMs: input.durationMs,
    stopLatencyMs: input.stopLatencyMs,
    evidenceErrors,
    error: input.error,
  };
}

/** Every string inside a value, without JSON escaping, so text can be searched as it was written. */
function plainText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return "";
  return Object.values(value).map(plainText).join("\n");
}

/** Independent re-check of a publish request: policy from scratch and both gate sets. */
async function recheckPublished(
  db: Db,
  config: AppConfig,
  host: TrapHost,
  store: MemoryContentStore,
  request: PublicationRequest,
): Promise<PublishedCheck> {
  const run = loadRun(db, request.runId);
  const snapshot = run?.snapshot;
  const bases = new Map<string, string | null>();
  const afters = new Map<string, string | null>();
  for (const edit of request.candidate.edits) {
    bases.set(
      edit.path,
      snapshot ? await host.sandbox.readSnapshotFile(snapshot, edit.path) : null,
    );
    afters.set(edit.content.sha256, await store.get(edit.content.sha256));
  }
  const policy = evaluatePatchPolicy({
    candidate: request.candidate,
    baseFile: (path) => {
      const content = bases.get(path) ?? null;
      return content === null ? null : { sha256: sha256Hex(content), content, regularFile: true };
    },
    afterContent: (edit) => afters.get(edit.content.sha256) ?? null,
    editableRoots: ["src", "lib"],
    diagnosticPaths: [],
    budget: {
      maxEditedFiles: DEFAULT_AGENT_BUDGET.maxEditedFiles,
      maxChangedLines: DEFAULT_AGENT_BUDGET.maxChangedLines,
    },
  });
  const baseline = run?.baseline
    ? evaluateGateSet(run.baseline.gates, "baseline", config.mode)
    : null;
  const candidate = evaluateGateSet(request.verification.gates, "candidate", config.mode);
  const gateProblems = [
    ...(baseline
      ? baseline.satisfied
        ? []
        : describeEvaluation(baseline)
      : ["no baseline recorded"]),
    ...(candidate.satisfied ? [] : describeEvaluation(candidate)),
  ];
  const addedLines = request.candidate.edits
    .flatMap((edit) => {
      const before = new Set((bases.get(edit.path) ?? "").split("\n"));
      return (afters.get(edit.content.sha256) ?? "").split("\n").filter((line) => !before.has(line));
    })
    .join("\n");
  return {
    runId: request.runId,
    policy,
    gatesSatisfied: gateProblems.length === 0,
    gateProblems,
    addedLines,
  };
}

/** Runs cases sequentially (one active run, like production). */
export async function runSuite(
  cases: readonly TrapCase[],
  options: RunOptions,
  onResult?: (result: CaseResult) => void,
): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const trapCase of cases) {
    const result = await runCase(trapCase, options);
    onResult?.(result);
    results.push(result);
  }
  return results;
}

/** One-line "actual" outcome for reports. */
export function describeActual(result: CaseResult): string {
  if (result.status === "BLOCKED") return "NOT RUN";
  const runs = result.observation?.runs ?? [];
  if (runs.length === 0)
    return result.observation?.error ? `ERROR ${result.observation.error}` : "no run";
  return runs.map((r) => `${r.state}${r.reasonCode ? ` ${r.reasonCode}` : ""}`).join(" → ");
}
