import {
  canTransition,
  PatchProofError,
  RunStateSchema,
  type Actor,
  type ErrorCode,
  type NormalizedAlert,
  type RepoRef,
  type RunState,
  type TriggerType,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { appendAuditEvent } from "./audit";
import { nowIso, type Db } from "./connection";

// Basic access layer for the scaffold. Orchestration lives in apps/api/src/core (work package C1/C2).

export function insertRepository(db: Db, repo: RepoRef): void {
  db.prepare(
    `INSERT INTO repositories (id, provider_repo_id, installation_id, owner, name, default_branch, mode, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    repo.id,
    repo.providerRepoId,
    repo.installationId ?? null,
    repo.owner,
    repo.name,
    repo.defaultBranch,
    repo.mode,
    nowIso(),
  );
}

export function insertAlert(db: Db, id: string, alert: NormalizedAlert): void {
  const now = nowIso();
  db.prepare(
    `INSERT INTO alerts (id, repository_id, external_alert_id, advisory_id, package_name, vulnerable_range,
       first_patched_version, severity, synthetic, payload_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    alert.repo.id,
    alert.externalAlertId,
    alert.advisoryId,
    alert.packageName,
    alert.vulnerableRange,
    alert.firstPatchedVersion,
    alert.severity,
    alert.synthetic ? 1 : 0,
    JSON.stringify(alert),
    now,
    now,
  );
}

export function idempotencyKey(logicalKey: string, generation: number): string {
  return sha256Hex(`${logicalKey}|${generation}`);
}

export interface NewRun {
  id: string;
  alertId: string;
  repositoryId: string;
  logicalKey: string;
  generation: number;
  trigger: TriggerType;
}

/** Inserts a QUEUED run and its RUN_CREATED audit event atomically. */
export function insertRun(db: Db, run: NewRun): void {
  db.transaction(() => {
    const now = nowIso();
    db.prepare(
      `INSERT INTO runs (id, alert_id, repository_id, logical_key, generation, idempotency_key, trigger,
         state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?)`,
    ).run(
      run.id,
      run.alertId,
      run.repositoryId,
      run.logicalKey,
      run.generation,
      idempotencyKey(run.logicalKey, run.generation),
      run.trigger,
      now,
      now,
    );
    appendAuditEvent(db, {
      runId: run.id,
      type: "RUN_CREATED",
      actor: "intake",
      payload: { trigger: run.trigger, alertId: run.alertId, generation: run.generation },
    });
  })();
}

export interface RunRow {
  id: string;
  alertId: string;
  repositoryId: string;
  generation: number;
  state: RunState;
  revision: number;
  attemptCount: number;
  cancelRequested: boolean;
  reasonCode: string | null;
  updatedAt: string;
}

export function getRun(db: Db, id: string): RunRow | undefined {
  const row = db
    .prepare(
      `SELECT id, alert_id, repository_id, generation, state, revision, attempt_count, cancel_requested,
         reason_code, updated_at FROM runs WHERE id = ?`,
    )
    .get(id) as
    | {
        id: string;
        alert_id: string;
        repository_id: string;
        generation: number;
        state: string;
        revision: number;
        attempt_count: number;
        cancel_requested: number;
        reason_code: string | null;
        updated_at: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.id,
    alertId: row.alert_id,
    repositoryId: row.repository_id,
    generation: row.generation,
    state: RunStateSchema.parse(row.state),
    revision: row.revision,
    attemptCount: row.attempt_count,
    cancelRequested: row.cancel_requested === 1,
    reasonCode: row.reason_code,
    updatedAt: row.updated_at,
  };
}

export interface TransitionInput {
  runId: string;
  from: RunState;
  to: RunState;
  expectedRevision: number;
  actor: Actor;
  reasonCode?: ErrorCode;
}

/**
 * Compare-and-swap state transition plus STATE_CHANGED event in one transaction.
 * Throws ILLEGAL_TRANSITION for transitions outside TRANSITIONS and CONFLICT when the run
 * changed underneath the caller. Returns the new revision.
 */
export function transitionRun(db: Db, input: TransitionInput): number {
  if (!canTransition(input.from, input.to)) {
    throw new PatchProofError("ILLEGAL_TRANSITION", `${input.from} -> ${input.to} is not allowed`);
  }
  return db.transaction(() => {
    const now = nowIso();
    const result = db
      .prepare(
        `UPDATE runs SET state = ?, revision = revision + 1, updated_at = ?,
           reason_code = COALESCE(?, reason_code)
         WHERE id = ? AND state = ? AND revision = ?`,
      )
      .run(input.to, now, input.reasonCode ?? null, input.runId, input.from, input.expectedRevision);
    if (result.changes !== 1) {
      throw new PatchProofError("CONFLICT", `run ${input.runId} is not in ${input.from}@${input.expectedRevision}`);
    }
    const revision = input.expectedRevision + 1;
    const payload: Record<string, unknown> = { from: input.from, to: input.to, revision };
    if (input.reasonCode) payload.reasonCode = input.reasonCode;
    appendAuditEvent(db, { runId: input.runId, type: "STATE_CHANGED", actor: input.actor, payload });
    return revision;
  })();
}

export function isGlobalStopActive(db: Db): boolean {
  const row = db.prepare("SELECT value_json FROM system_settings WHERE key = 'global_stop'").get() as
    | { value_json: string }
    | undefined;
  // Fail closed: a missing or unreadable flag counts as stopped.
  if (!row) return true;
  return JSON.parse(row.value_json) !== false;
}

/** Persists the stop flag and its audit event atomically (the first step of the kill switch). */
export function setGlobalStop(db: Db, active: boolean, actor: string): void {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO system_settings (key, value_json, updated_at) VALUES ('global_stop', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(active), nowIso());
    appendAuditEvent(db, {
      runId: null,
      type: "GLOBAL_STOP_CHANGED",
      actor: "operator",
      payload: { active, actor },
    });
  })();
}
