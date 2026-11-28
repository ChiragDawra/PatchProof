import { randomUUID } from "node:crypto";
import {
  AuditEventSchema,
  BaselineReportSchema,
  CandidatePatchSchema,
  ErrorCodeSchema,
  GateResultSchema,
  NormalizedAlertSchema,
  RepoRefSchema,
  RunStateSchema,
  SnapshotRefSchema,
  TriageDecisionSchema,
  VerificationReportSchema,
  type AgentStep,
  type AuditEvent,
  type BaselineReport,
  type CandidatePatch,
  type EditOrigin,
  type ErrorCode,
  type GatePhase,
  type GateResult,
  type ModelCallRecord,
  type NormalizedAlert,
  type RepoRef,
  type RunState,
  type RunSummary,
  type SnapshotRef,
  type TriageDecision,
  type TriggerType,
  type VerificationReport,
} from "@patchproof/contracts";
import type { Actor } from "@patchproof/contracts";
import { appendAuditEvent } from "../db/audit";
import { nowIso, type Db } from "../db/connection";
import { transitionRun, type TransitionInput } from "../db/repositories";

/**
 * In-memory view of a run's state and revision. Every change goes through transitionRun
 * (compare-and-swap + STATE_CHANGED event), so a stale cursor fails instead of overwriting.
 */
export class RunCursor {
  state: RunState;
  revision: number;

  constructor(
    private readonly db: Db,
    readonly runId: string,
    current: { state: RunState; revision: number },
    private readonly notify: () => void,
  ) {
    this.state = current.state;
    this.revision = current.revision;
  }

  to(next: RunState, actor: Actor = "orchestrator", reasonCode?: ErrorCode): void {
    const input: TransitionInput = {
      runId: this.runId,
      from: this.state,
      to: next,
      expectedRevision: this.revision,
      actor,
    };
    if (reasonCode) input.reasonCode = reasonCode;
    this.revision = transitionRun(this.db, input);
    this.state = next;
    this.notify();
  }

  /** Moves to a terminal state, stores the diagnosis and emits ABSTAINED / SUPERSEDED / RUN_FINISHED. */
  finish(terminal: RunState, reasonCode?: ErrorCode, diagnosis?: string): void {
    this.db.transaction(() => {
      this.to(terminal, "orchestrator", reasonCode);
      const fields: Record<string, string> = { finished_at: nowIso() };
      if (diagnosis) fields.diagnosis_md = diagnosis.slice(0, 8000);
      updateRunFields(this.db, this.runId, fields);
      const payload: Record<string, unknown> = { state: terminal };
      if (reasonCode) payload.reasonCode = reasonCode;
      if (terminal === "ABSTAINED" || terminal === "SUPERSEDED") {
        appendAuditEvent(this.db, {
          runId: this.runId,
          type: terminal,
          actor: "orchestrator",
          payload: { ...payload, diagnosis: (diagnosis ?? "").slice(0, 500) },
        });
      }
      appendAuditEvent(this.db, { runId: this.runId, type: "RUN_FINISHED", actor: "orchestrator", payload });
    })();
    this.notify();
  }
}

export interface RunRecord {
  id: string;
  alertId: string;
  repositoryId: string;
  generation: number;
  trigger: TriggerType;
  state: RunState;
  revision: number;
  attemptCount: number;
  cancelRequested: boolean;
  baseSha: string | null;
  reasonCode: ErrorCode | null;
  diagnosis: string | null;
  triage: TriageDecision | null;
  snapshot: SnapshotRef | null;
  baseline: BaselineReport | null;
  targetVersion: string | null;
  majorUpgrade: boolean;
  candidateDigest: string | null;
  modelCostUsd: number;
  supersededBy: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface RunRow {
  id: string;
  alert_id: string;
  repository_id: string;
  generation: number;
  trigger: string;
  state: string;
  revision: number;
  attempt_count: number;
  cancel_requested: number;
  base_sha: string | null;
  reason_code: string | null;
  diagnosis_md: string | null;
  triage_json: string | null;
  snapshot_json: string | null;
  baseline_json: string | null;
  target_version: string | null;
  major_upgrade: number;
  candidate_digest: string | null;
  model_cost_usd: number;
  superseded_by: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function parseJson<T>(text: string | null, parse: (value: unknown) => T): T | null {
  return text === null ? null : parse(JSON.parse(text));
}

function toRecord(row: RunRow): RunRecord {
  const reason = row.reason_code === null ? null : ErrorCodeSchema.safeParse(row.reason_code);
  return {
    id: row.id,
    alertId: row.alert_id,
    repositoryId: row.repository_id,
    generation: row.generation,
    trigger: row.trigger as TriggerType,
    state: RunStateSchema.parse(row.state),
    revision: row.revision,
    attemptCount: row.attempt_count,
    cancelRequested: row.cancel_requested === 1,
    baseSha: row.base_sha,
    reasonCode: reason?.success ? reason.data : null,
    diagnosis: row.diagnosis_md,
    triage: parseJson(row.triage_json, (v) => TriageDecisionSchema.parse(v)),
    snapshot: parseJson(row.snapshot_json, (v) => SnapshotRefSchema.parse(v)),
    baseline: parseJson(row.baseline_json, (v) => BaselineReportSchema.parse(v)),
    targetVersion: row.target_version,
    majorUpgrade: row.major_upgrade === 1,
    candidateDigest: row.candidate_digest,
    modelCostUsd: row.model_cost_usd,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function loadRun(db: Db, id: string): RunRecord | undefined {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
  return row ? toRecord(row) : undefined;
}

export function loadAlert(db: Db, alertId: string): NormalizedAlert {
  const row = db.prepare("SELECT payload_json FROM alerts WHERE id = ?").get(alertId) as
    | { payload_json: string }
    | undefined;
  if (!row) throw new Error(`alert ${alertId} not found`);
  return NormalizedAlertSchema.parse(JSON.parse(row.payload_json));
}

export function loadRepo(db: Db, repositoryId: string): RepoRef {
  const row = db.prepare("SELECT * FROM repositories WHERE id = ?").get(repositoryId) as
    | Record<string, string | null>
    | undefined;
  if (!row) throw new Error(`repository ${repositoryId} not found`);
  return RepoRefSchema.parse({
    id: row.id,
    providerRepoId: row.provider_repo_id,
    owner: row.owner,
    name: row.name,
    defaultBranch: row.default_branch,
    mode: row.mode,
    ...(row.installation_id ? { installationId: row.installation_id } : {}),
  });
}

const UPDATABLE = new Set([
  "base_sha",
  "snapshot_json",
  "triage_json",
  "triage_score",
  "target_version",
  "major_upgrade",
  "baseline_json",
  "candidate_digest",
  "attempt_count",
  "diagnosis_md",
  "reason_code",
  "started_at",
  "finished_at",
  "superseded_by",
  "cancel_requested",
]);

/** Updates non-state columns. State changes go through transitionRun (CAS + audit). */
export function updateRunFields(db: Db, runId: string, fields: Record<string, string | number | null>): void {
  const keys = Object.keys(fields);
  for (const key of keys) {
    if (!UPDATABLE.has(key)) throw new Error(`column ${key} cannot be updated here`);
  }
  if (keys.length === 0) return;
  const set = keys.map((k) => `${k} = ?`).join(", ");
  db.prepare(`UPDATE runs SET ${set}, updated_at = ? WHERE id = ?`).run(
    ...keys.map((k) => fields[k] ?? null),
    nowIso(),
    runId,
  );
}

export function insertAttempt(
  db: Db,
  input: { runId: string; candidate: CandidatePatch; origin: EditOrigin },
): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO attempts (id, run_id, attempt_number, origin, candidate_digest, patch_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.runId, input.candidate.attempt, input.origin, input.candidate.digest, JSON.stringify(input.candidate), nowIso());
  return id;
}

export function setAttemptVerification(db: Db, attemptId: string, report: VerificationReport): void {
  db.prepare("UPDATE attempts SET verification_json = ?, finished_at = ? WHERE id = ?").run(
    JSON.stringify(report),
    nowIso(),
    attemptId,
  );
}

export function listAttempts(db: Db, runId: string): Array<{ candidate: CandidatePatch; report: VerificationReport | null }> {
  const rows = db
    .prepare("SELECT patch_json, verification_json FROM attempts WHERE run_id = ? ORDER BY attempt_number")
    .all(runId) as Array<{ patch_json: string; verification_json: string | null }>;
  return rows.map((r) => ({
    candidate: CandidatePatchSchema.parse(JSON.parse(r.patch_json)),
    report: parseJson(r.verification_json, (v) => VerificationReportSchema.parse(v)),
  }));
}

/** Persists gate results and one GATE_COMPLETED event per gate, atomically. */
export function insertGateResults(
  db: Db,
  runId: string,
  attempt: { id: string; number: 1 | 2 | 3 } | null,
  phase: GatePhase,
  gates: readonly GateResult[],
): void {
  db.transaction(() => {
    const now = nowIso();
    const insert = db.prepare(
      `INSERT INTO gate_results (id, run_id, attempt_id, phase, gate_name, status, reason_code, summary,
         evidence_json, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const gate of gates) {
      insert.run(
        randomUUID(),
        runId,
        attempt?.id ?? null,
        phase,
        gate.name,
        gate.status,
        gate.reasonCode ?? null,
        gate.summary,
        JSON.stringify(gate.evidence),
        gate.durationMs,
        now,
      );
      const payload: Record<string, unknown> = { gate: gate.name, status: gate.status, phase };
      if (attempt) payload.attempt = attempt.number;
      appendAuditEvent(db, { runId, type: "GATE_COMPLETED", actor: phase === "publish" || phase === "post_publish" ? "orchestrator" : "verifier", payload });
    }
  })();
}

export interface StoredGate {
  phase: GatePhase;
  attempt: number | null;
  gate: GateResult;
}

export function listGateResults(db: Db, runId: string): StoredGate[] {
  const rows = db
    .prepare(
      `SELECT g.phase, a.attempt_number, g.gate_name, g.status, g.reason_code, g.summary, g.evidence_json, g.duration_ms
       FROM gate_results g LEFT JOIN attempts a ON a.id = g.attempt_id
       WHERE g.run_id = ? ORDER BY g.created_at, g.rowid`,
    )
    .all(runId) as Array<{
    phase: GatePhase;
    attempt_number: number | null;
    gate_name: string;
    status: string;
    reason_code: string | null;
    summary: string;
    evidence_json: string;
    duration_ms: number;
  }>;
  return rows.map((r) => ({
    phase: r.phase,
    attempt: r.attempt_number,
    gate: GateResultSchema.parse({
      name: r.gate_name,
      status: r.status,
      durationMs: r.duration_ms,
      summary: r.summary,
      evidence: JSON.parse(r.evidence_json),
      ...(r.reason_code ? { reasonCode: r.reason_code } : {}),
    }),
  }));
}

export function insertAgentStep(db: Db, runId: string, step: AgentStep): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_steps (id, run_id, seq, tool, input_json, result_summary, ok, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), runId, step.seq, step.tool, JSON.stringify(step.inputRedacted), step.resultSummary, step.ok ? 1 : 0, step.durationMs, nowIso());
    appendAuditEvent(db, { runId, type: "AGENT_STEP", actor: "agent", payload: step });
  })();
}

export function listAgentSteps(db: Db, runId: string): AgentStep[] {
  const rows = db
    .prepare("SELECT seq, tool, input_json, result_summary, ok, duration_ms FROM agent_steps WHERE run_id = ? ORDER BY seq")
    .all(runId) as Array<{ seq: number; tool: AgentStep["tool"]; input_json: string; result_summary: string; ok: number; duration_ms: number }>;
  return rows.map((r) => ({
    seq: r.seq,
    tool: r.tool,
    inputRedacted: JSON.parse(r.input_json) as Record<string, unknown>,
    resultSummary: r.result_summary,
    ok: r.ok === 1,
    durationMs: r.duration_ms,
  }));
}

export function insertModelCall(db: Db, runId: string, call: ModelCallRecord): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO model_calls (id, run_id, model, stop_reason, input_tokens, output_tokens, cache_read_tokens,
         cost_usd_estimate, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(randomUUID(), runId, call.model, call.stopReason, call.inputTokens, call.outputTokens, call.cacheReadTokens, call.costUsdEstimate, call.durationMs, nowIso());
    db.prepare("UPDATE runs SET model_cost_usd = model_cost_usd + ? WHERE id = ?").run(call.costUsdEstimate, runId);
    appendAuditEvent(db, { runId, type: "MODEL_CALL", actor: "model", payload: call });
  })();
}

export function listModelCalls(db: Db, runId: string): ModelCallRecord[] {
  const rows = db
    .prepare(
      `SELECT model, stop_reason, input_tokens, output_tokens, cache_read_tokens, cost_usd_estimate, duration_ms
       FROM model_calls WHERE run_id = ? ORDER BY created_at, rowid`,
    )
    .all(runId) as Array<{ model: string; stop_reason: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cost_usd_estimate: number; duration_ms: number }>;
  return rows.map((r) => ({
    model: r.model,
    stopReason: r.stop_reason,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    costUsdEstimate: r.cost_usd_estimate,
    durationMs: r.duration_ms,
  }));
}

export function listAuditEvents(db: Db, runId: string, afterSeq = 0): AuditEvent[] {
  const rows = db
    .prepare("SELECT * FROM audit_events WHERE run_id = ? AND seq > ? ORDER BY seq")
    .all(runId, afterSeq) as Array<{
    seq: number;
    run_id: string | null;
    event_type: string;
    actor: string;
    payload_json: string;
    created_at: string;
    prev_hash: string;
    hash: string;
  }>;
  return rows.map((r) =>
    AuditEventSchema.parse({
      schemaVersion: 2,
      seq: r.seq,
      runId: r.run_id,
      type: r.event_type,
      actor: r.actor,
      timestamp: r.created_at,
      payload: JSON.parse(r.payload_json),
      prevHash: r.prev_hash,
      hash: r.hash,
    }),
  );
}

export function auditHeadHash(db: Db, runId: string): string | null {
  const row = db.prepare("SELECT hash FROM audit_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1").get(runId) as
    | { hash: string }
    | undefined;
  return row?.hash ?? null;
}

export function nextQueuedRunId(db: Db): string | undefined {
  const row = db
    .prepare(
      `SELECT r.id FROM runs r JOIN alerts a ON a.id = r.alert_id
       WHERE r.state = 'QUEUED' AND r.cancel_requested = 0
       ORDER BY CASE a.severity WHEN 'CRITICAL' THEN 4 WHEN 'HIGH' THEN 3 WHEN 'MEDIUM' THEN 2 WHEN 'LOW' THEN 1 ELSE 0 END DESC,
                r.created_at ASC
       LIMIT 1`,
    )
    .get() as { id: string } | undefined;
  return row?.id;
}

export function listRunSummaries(db: Db, options: { state?: RunState; limit: number; before?: string }): RunSummary[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options.state) {
    where.push("r.state = ?");
    params.push(options.state);
  }
  if (options.before) {
    where.push("r.created_at < ?");
    params.push(options.before);
  }
  const rows = db
    .prepare(
      `SELECT r.id, r.state, r.attempt_count, r.trigger, r.reason_code, r.updated_at, r.created_at,
         a.advisory_id, a.package_name, a.severity, p.owner, p.name, p.mode
       FROM runs r JOIN alerts a ON a.id = r.alert_id JOIN repositories p ON p.id = r.repository_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY r.created_at DESC LIMIT ?`,
    )
    .all(...params, options.limit) as Array<Record<string, string | number | null>>;
  return rows.map((r) => {
    const reason = r.reason_code ? ErrorCodeSchema.safeParse(r.reason_code) : null;
    return {
      id: String(r.id),
      repo: `${r.owner}/${r.name}`,
      advisoryId: String(r.advisory_id),
      packageName: String(r.package_name),
      severity: r.severity as RunSummary["severity"],
      state: RunStateSchema.parse(r.state),
      attemptCount: Number(r.attempt_count),
      mode: r.mode as RunSummary["mode"],
      trigger: r.trigger as TriggerType,
      updatedAt: String(r.updated_at),
      ...(reason?.success ? { reasonCode: reason.data } : {}),
    };
  });
}
