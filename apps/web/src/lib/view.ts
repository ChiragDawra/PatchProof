import {
  canonicalJson,
  GATE_NAMES,
  isTerminalState,
  type AuditEvent,
  type GateName,
  type GateResult,
  type RunState,
} from "@patchproof/contracts";
import type { RunDetail } from "./types";

export interface GateMatrixData {
  columns: string[];
  rows: Array<{ gate: GateName; cells: Array<GateResult | undefined> }>;
}

export function gateMatrix(detail: RunDetail): GateMatrixData {
  const groups: Array<[string, GateResult[]]> = [
    ["Baseline", detail.baselineGates],
    ...detail.attempts.map((a): [string, GateResult[]] => [
      `Attempt ${a.attempt} (${a.attempt === 1 ? "bump" : "repair"})`,
      a.gates,
    ]),
    ...(detail.publishGates.length
      ? [["Publish", detail.publishGates] as [string, GateResult[]]]
      : []),
  ];
  const rows = GATE_NAMES.map((gate) => ({
    gate,
    cells: groups.map(([, gates]) => gates.find((g) => g.name === gate)),
  })).filter((row) => row.cells.some(Boolean));
  return { columns: groups.map(([title]) => title), rows };
}

export type Tone = "good" | "bad" | "warn" | "active";

/** Headline facts for one run, taken only from what that run recorded. */
export function runSummary(detail: RunDetail) {
  const { run, attempts, modelCalls, publication } = detail;
  const gates = attempts.at(-1)?.gates ?? [];
  const passed = gates.filter((g) => g.status === "PASS").length;
  const counted = gates.filter((g) => g.status !== "NOT_APPLICABLE").length;
  const models = [...new Set(modelCalls.map((c) => c.model))];
  const repaired = attempts.at(-1)?.edits.some((e) => e.origin === "repair_agent") ?? false;

  const [headline, tone]: [string, Tone] =
    run.state === "SUCCEEDED"
      ? [
          `${repaired ? "Upgrade broke the code. The repair was" : "Upgrade"} independently verified; ${
            publication?.simulated === false ? "draft PR opened." : "publication was simulated."
          }`,
          "good",
        ]
      : run.state === "FAILED" || run.state === "NEEDS_REVIEW"
        ? [`Stopped safely: ${run.reasonCode ?? run.state}`, "bad"]
        : isTerminalState(run.state)
          ? [`${run.state}: ${run.reasonCode ?? "no reason recorded"}`, "warn"]
          : [`In progress: ${run.state}`, "active"];

  return {
    headline,
    tone,
    model: models.join(", ") || "no completed model calls",
    facts: [
      ["Attempts", String(run.attemptCount)],
      ["Latest attempt gates", counted ? `${passed} of ${counted} passed` : "none yet"],
      ["Model spend (estimate)", `$${run.modelCostUsd.toFixed(4)}`],
    ] as Array<readonly [string, string]>,
  };
}

export const PIPELINE = [
  "QUEUED",
  "TRIAGING",
  "BASELINING",
  "BUMPING",
  "VERIFYING",
  "REPAIRING",
  "PUBLISHING",
] as const;

export type StepStatus = "done" | "active" | "pending" | "skipped";

/** Which stages a run has been through, read from its recorded state changes. */
export function pipelineSteps(state: RunState, events: readonly AuditEvent[]) {
  const visited = new Set<string>(["QUEUED", state]);
  for (const event of events) {
    if (event.type === "STATE_CHANGED" && typeof event.payload.to === "string")
      visited.add(event.payload.to);
  }
  const finished = isTerminalState(state);
  return PIPELINE.map((step) => {
    const status: StepStatus =
      step === state ? "active" : visited.has(step) ? "done" : finished ? "skipped" : "pending";
    return { step, status };
  });
}

/** SSE replays after a reconnect, so events are deduplicated and ordered by sequence number. */
export function mergeEvents(
  current: readonly AuditEvent[],
  incoming: readonly AuditEvent[],
): AuditEvent[] {
  const bySeq = new Map(current.map((e) => [e.seq, e]));
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function injectionFlags(events: readonly AuditEvent[]) {
  return events
    .filter((e) => e.type === "INJECTION_SUSPECTED")
    .map((e) => ({ seq: e.seq, source: String(e.payload.source ?? "unknown source") }));
}

/** Only real GitHub links become clickable; anything else is shown as plain text. */
export function safePrLink(url: string | null | undefined): string | null {
  return url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url) ? url : null;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface TraceCheck {
  checked: number;
  badSeqs: number[];
}

/**
 * Recomputes the hash of every event of one run. The chain spans all runs, so links are only
 * checked between adjacent sequence numbers; `pnpm audit:verify` checks the whole chain.
 */
export async function checkTrace(events: readonly AuditEvent[]): Promise<TraceCheck> {
  const badSeqs: number[] = [];
  let previous: AuditEvent | undefined;
  for (const e of events) {
    const body = {
      seq: e.seq,
      runId: e.runId,
      type: e.type,
      actor: e.actor,
      timestamp: e.timestamp,
      payload: e.payload,
    };
    const hash = await sha256Hex(e.prevHash + canonicalJson(body));
    const broken = previous && previous.seq + 1 === e.seq && previous.hash !== e.prevHash;
    if (hash !== e.hash || broken) badSeqs.push(e.seq);
    previous = e;
  }
  return { checked: events.length, badSeqs };
}
