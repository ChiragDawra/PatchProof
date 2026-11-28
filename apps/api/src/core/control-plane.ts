import {
  PatchProofError,
  type ContentStore,
  type GitHubAdapter,
  type KnowledgeAdapter,
  type RepairAgent,
  type RepoRef,
  type RunState,
  type SandboxAdapter,
} from "@patchproof/contracts";
import { AnthropicRepairAgent, FixtureRepairAgent } from "@patchproof/agent";
import { OctokitGitHubAdapter, SandboxGitHubAdapter } from "@patchproof/github";
import { CassetteKnowledgeAdapter, LiveKnowledgeAdapter } from "@patchproof/knowledge";
import { DockerSandboxAdapter, SmokeSandboxAdapter } from "@patchproof/sandbox";
import type { AppConfig } from "../config";
import { appendAuditEvent } from "../db/audit";
import type { Db } from "../db/connection";
import { isGlobalStopActive, setGlobalStop } from "../db/repositories";
import { CancellationRegistry } from "./cancellation";
import { FileContentStore, MemoryContentStore } from "./content-store";
import { RunNotifier } from "./notifier";
import { Orchestrator } from "./orchestrator";
import { PublicationService } from "./publication-service";
import { RunService } from "./run-service";
import { loadRepo, loadRun, RunCursor, updateRunFields } from "./run-store";
import {
  SANDBOX_SCENARIOS,
  scenarioAlert,
  scenarioBaseSha,
  scenarioTriage,
  scenarioVulns,
} from "./sandbox-scenarios";
import { Scheduler } from "./scheduler";

export interface RunAdapters {
  sandbox: SandboxAdapter;
  github: GitHubAdapter;
  knowledge: KnowledgeAdapter;
  agent: RepairAgent;
  editableRoots: string[];
}

export interface AdapterResolver {
  forRepo(repo: RepoRef): RunAdapters;
}

const EDITABLE_ROOTS = ["src", "lib"];

function liveOrFixtureAgent(config: AppConfig, fallback: () => RepairAgent): RepairAgent {
  if (config.modelProvider !== "anthropic") return fallback();
  return new AnthropicRepairAgent({
    model: config.raw.MODEL_NAME,
    apiKey: config.raw.ANTHROPIC_API_KEY,
    maxUsd: config.raw.MAX_MODEL_USD_PER_RUN,
  });
}

/** Sandbox mode: registered scenarios with SMOKE verification and simulated GitHub. */
export class SandboxAdapterResolver implements AdapterResolver {
  private readonly cache = new Map<string, RunAdapters>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: ContentStore,
  ) {}

  forRepo(repo: RepoRef): RunAdapters {
    if (!repo.providerRepoId.startsWith("fixture:")) {
      throw new PatchProofError("UNSUPPORTED_REPO", "sandbox mode only runs registered fixtures");
    }
    const id = repo.providerRepoId.slice("fixture:".length);
    const cached = this.cache.get(id);
    if (cached) return cached;
    const scenario = SANDBOX_SCENARIOS[id];
    if (!scenario) throw new PatchProofError("NOT_FOUND", `unknown fixture ${id}`);

    const adapters: RunAdapters = {
      sandbox: new SmokeSandboxAdapter({ scenario: scenario.smoke, packageName: scenario.packageName, store: this.store }),
      github: new SandboxGitHubAdapter({
        baseSha: scenarioBaseSha(scenario),
        alerts: [scenarioAlert(scenario)],
        ...(scenario.faults ? { faults: scenario.faults } : {}),
      }),
      knowledge: new CassetteKnowledgeAdapter({
        recordedAt: "2026-11-28T00:00:00.000Z",
        vulns: scenarioVulns(scenario),
        packuments: {},
        docs: {},
        changelogs: {
          [`${scenario.packageName}@1.0.0..2.0.0`]: "2.0.0 (synthetic): format() was renamed to formatDate().",
        },
        triage: scenarioTriage(scenario),
      }),
      agent: liveOrFixtureAgent(
        this.config,
        () =>
          new FixtureRepairAgent(
            scenario.agentScript ?? { steps: [], final: { kind: "abstain", diagnosis: "No fixture repair script for this scenario." } },
          ),
      ),
      editableRoots: EDITABLE_ROOTS,
    };
    this.cache.set(id, adapters);
    return adapters;
  }
}

/** GitHub mode: real adapters. Until their work packages land they fail closed with NOT_IMPLEMENTED. */
export class LiveAdapterResolver implements AdapterResolver {
  constructor(private readonly config: AppConfig) {}

  forRepo(_repo: RepoRef): RunAdapters {
    const raw = this.config.raw;
    return {
      sandbox: new DockerSandboxAdapter({
        workerImage: raw.WORKER_IMAGE,
        memoryMb: raw.WORKER_MEMORY_MB,
        cpus: raw.WORKER_CPU,
        pidsLimit: raw.WORKER_PIDS,
        commandTimeoutSeconds: raw.WORKER_TIMEOUT_SECONDS,
        installScriptAllowlist: raw.INSTALL_SCRIPT_ALLOWLIST,
      }),
      github: new OctokitGitHubAdapter(),
      knowledge: new LiveKnowledgeAdapter(),
      agent: liveOrFixtureAgent(this.config, () => {
        throw new PatchProofError("MODEL_UNAVAILABLE", "github mode requires ANTHROPIC_API_KEY for repairs");
      }),
      editableRoots: EDITABLE_ROOTS,
    };
  }
}

export interface StopResult {
  stopped: true;
  stopLatencyMs: number;
  containersKilled: number;
  runsCancelled: number;
}

/**
 * Kill switch (docs/SAFETY.md): persist the flag first, abort every signal (model streams,
 * GitHub requests, sandbox commands), kill containers, wait for runs to settle, record latency.
 */
export class StopService {
  constructor(
    private readonly deps: {
      db: Db;
      cancellation: CancellationRegistry;
      scheduler: Scheduler;
      resolver: AdapterResolver;
      notifier: RunNotifier;
    },
  ) {}

  async stop(actor: string): Promise<StopResult> {
    const { db, cancellation, scheduler, resolver, notifier } = this.deps;
    const started = performance.now();
    setGlobalStop(db, true, actor);
    notifier.notify();

    const active = cancellation.abortAll("global stop");
    let containersKilled = 0;
    await Promise.all(
      active.map(async (runId) => {
        const run = loadRun(db, runId);
        if (!run) return;
        try {
          containersKilled += (await resolver.forRepo(loadRepo(db, run.repositoryId)).sandbox.kill(runId)).killed;
        } catch {
          // Best effort: the abort signal still terminates the run.
        }
      }),
    );
    await scheduler.waitForIdle(5_000);

    const result: StopResult = {
      stopped: true,
      stopLatencyMs: Math.round(performance.now() - started),
      containersKilled,
      runsCancelled: active.length,
    };
    appendAuditEvent(db, {
      runId: null,
      type: "STOP_COMPLETED",
      actor: "operator",
      payload: { stopLatencyMs: result.stopLatencyMs, containersKilled, runsCancelled: result.runsCancelled },
    });
    notifier.notify();
    return result;
  }

  resume(actor: string): void {
    setGlobalStop(this.deps.db, false, actor);
    this.deps.notifier.notify();
    this.deps.scheduler.kick();
  }

  isStopped(): boolean {
    return isGlobalStopActive(this.deps.db);
  }

  activeRunIds(): string[] {
    return this.deps.cancellation.activeRunIds();
  }

  /** POST /runs/:id/cancel. Queued runs are cancelled directly; active runs are aborted. */
  async cancelRun(runId: string, actor: string): Promise<void> {
    const { db, cancellation, resolver, notifier } = this.deps;
    const run = loadRun(db, runId);
    if (!run) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
    if (["SUCCEEDED", "ABSTAINED", "FAILED", "CANCELLED", "NEEDS_REVIEW", "SUPERSEDED"].includes(run.state)) {
      throw new PatchProofError("CONFLICT", `run is already ${run.state}`);
    }
    db.transaction(() => {
      updateRunFields(db, runId, { cancel_requested: 1 });
      appendAuditEvent(db, { runId, type: "CANCEL_REQUESTED", actor: "operator", payload: { actor, state: run.state } });
    })();
    if (run.state === "QUEUED" && !cancellation.activeRunIds().includes(runId)) {
      new RunCursor(db, runId, run, () => notifier.notify()).finish("CANCELLED", "CANCELLED", `Cancelled by ${actor} before start.`);
      return;
    }
    if (cancellation.abort(runId)) {
      await resolver.forRepo(loadRepo(db, run.repositoryId)).sandbox.kill(runId).catch(() => undefined);
    }
    notifier.notify();
  }
}

/**
 * Restart strategy (docs/SYSTEM_DESIGN.md section 15): never blindly resume half-done commands.
 * Interrupted work becomes FAILED INTERRUPTED (retry creates a new generation); a run that may
 * have written to GitHub goes through RECONCILING to NEEDS_REVIEW for a human to confirm.
 */
export function recoverInterruptedRuns(db: Db, notifier: RunNotifier): { failed: number; needsReview: number } {
  const rows = db
    .prepare("SELECT id, state, revision FROM runs WHERE state NOT IN ('QUEUED','SUCCEEDED','ABSTAINED','FAILED','CANCELLED','NEEDS_REVIEW','SUPERSEDED')")
    .all() as Array<{ id: string; state: RunState; revision: number }>;
  let failed = 0;
  let needsReview = 0;
  for (const row of rows) {
    const cursor = new RunCursor(db, row.id, row, () => notifier.notify());
    if (row.state === "PUBLISHING" || row.state === "RECONCILING") {
      if (row.state === "PUBLISHING") cursor.to("RECONCILING", "system");
      cursor.finish("NEEDS_REVIEW", "PUBLICATION_UNKNOWN", "Interrupted during publication; confirm the PR state manually.");
      needsReview += 1;
    } else {
      cursor.finish("FAILED", "INTERRUPTED", "The control plane restarted while this run was in progress.");
      failed += 1;
    }
  }
  return { failed, needsReview };
}

export interface ControlPlane {
  runs: RunService;
  orchestrator: Orchestrator;
  scheduler: Scheduler;
  stop: StopService;
  notifier: RunNotifier;
  resolver: AdapterResolver;
  contentStore: ContentStore;
}

export function createControlPlane(options: {
  config: AppConfig;
  db: Db;
  resolver?: AdapterResolver;
  contentStore?: ContentStore;
  schedulerIntervalMs?: number;
}): ControlPlane {
  const { config, db } = options;
  const contentStore =
    options.contentStore ??
    (config.databasePath === ":memory:" ? new MemoryContentStore() : new FileContentStore(config.artifactDir));
  const resolver =
    options.resolver ??
    (config.mode === "sandbox" ? new SandboxAdapterResolver(config, contentStore) : new LiveAdapterResolver(config));
  const notifier = new RunNotifier();
  const cancellation = new CancellationRegistry();
  const knownSecrets = [config.raw.ANTHROPIC_API_KEY, config.raw.OPERATOR_TOKEN, config.raw.GITHUB_WEBHOOK_SECRET, config.raw.CANARY_SECRET].filter(
    (s) => s.length >= 8,
  );

  // The run service is created before the scheduler; it kicks the scheduler once one exists.
  const late: { scheduler?: Scheduler } = {};
  const runs = new RunService({ db, resolver, notifier, onQueued: () => late.scheduler?.kick() });
  const publication = new PublicationService({ db, config, onSuperseded: (runId) => runs.requeueSuperseded(runId) });
  const orchestrator = new Orchestrator({ db, config, resolver, contentStore, notifier, cancellation, publication, knownSecrets });
  const scheduler = new Scheduler({ db, orchestrator, ...(options.schedulerIntervalMs ? { intervalMs: options.schedulerIntervalMs } : {}) });
  late.scheduler = scheduler;
  const stop = new StopService({ db, cancellation, scheduler, resolver, notifier });
  return { runs, orchestrator, scheduler, stop, notifier, resolver, contentStore };
}
