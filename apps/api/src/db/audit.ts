import {
  AuditEventSchema,
  canonicalJson,
  eventPayloadSchema,
  GENESIS_HASH,
  type Actor,
  type AuditEvent,
  type EventType,
} from "@patchproof/contracts";
import { computeAuditHash } from "@patchproof/contracts/hash";
import { nowIso, type Db } from "./connection";

export interface AppendAuditInput {
  runId: string | null;
  type: EventType;
  actor: Actor;
  payload: Record<string, unknown>;
  timestamp?: string;
}

interface AuditRow {
  seq: number;
  run_id: string | null;
  event_type: EventType;
  actor: Actor;
  payload_json: string;
  created_at: string;
  prev_hash: string;
  hash: string;
}

/**
 * Appends one hash-chained audit event. Safe to call inside an outer transaction
 * (better-sqlite3 nests it as a savepoint). Single writer process, so seq has no gaps.
 */
export function appendAuditEvent(db: Db, input: AppendAuditInput): AuditEvent {
  const payload = eventPayloadSchema(input.type).parse(input.payload) as Record<string, unknown>;
  return db.transaction(() => {
    const last = db
      .prepare("SELECT seq, hash FROM audit_events ORDER BY seq DESC LIMIT 1")
      .get() as { seq: number; hash: string } | undefined;
    // After a prune removed every event, the chain continues from the checkpoint.
    const start = last ? null : auditChainStart(db);
    const seq = last ? last.seq + 1 : (start as { seq: number }).seq;
    const prevHash = last ? last.hash : (start as { prevHash: string }).prevHash;
    const timestamp = input.timestamp ?? nowIso();
    const body = { seq, runId: input.runId, type: input.type, actor: input.actor, timestamp, payload };
    const hash = computeAuditHash(prevHash, body);
    db.prepare(
      `INSERT INTO audit_events (seq, run_id, event_type, actor, payload_json, created_at, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(seq, input.runId, input.type, input.actor, canonicalJson(payload), timestamp, prevHash, hash);
    return AuditEventSchema.parse({ schemaVersion: 2, ...body, prevHash, hash });
  })();
}

export const AUDIT_CHECKPOINT_KEY = "audit_chain_checkpoint";

export interface AuditCheckpoint {
  /** seq of the last pruned event; the next kept event must have seq + 1. */
  readonly seq: number;
  /** hash of the last pruned event; the next kept event's prev_hash must equal it. */
  readonly hash: string;
  /** Total events pruned over all prune runs. */
  readonly prunedTotal: number;
  readonly prunedAt: string;
}

export function readAuditCheckpoint(db: Db): AuditCheckpoint | null {
  const row = db.prepare("SELECT value_json FROM system_settings WHERE key = ?").get(AUDIT_CHECKPOINT_KEY) as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  const value = JSON.parse(row.value_json) as Partial<AuditCheckpoint>;
  if (
    typeof value.seq !== "number" ||
    !Number.isInteger(value.seq) ||
    value.seq < 1 ||
    typeof value.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.hash)
  ) {
    throw new Error(`${AUDIT_CHECKPOINT_KEY} in system_settings is malformed`);
  }
  return {
    seq: value.seq,
    hash: value.hash,
    prunedTotal: typeof value.prunedTotal === "number" ? value.prunedTotal : value.seq,
    prunedAt: typeof value.prunedAt === "string" ? value.prunedAt : "",
  };
}

/** Where the chain starts: genesis, or the checkpoint left by an earlier prune. */
export function auditChainStart(db: Db): { seq: number; prevHash: string } {
  const checkpoint = readAuditCheckpoint(db);
  return checkpoint ? { seq: checkpoint.seq + 1, prevHash: checkpoint.hash } : { seq: 1, prevHash: GENESIS_HASH };
}

export type ChainVerification =
  | { ok: true; checked: number; prunedBefore?: number }
  | { ok: false; checked: number; brokenAtSeq: number; reason: string };

/** `pnpm audit:verify`: recomputes every hash. Tamper-evident, not tamper-proof. */
export function verifyAuditChain(db: Db): ChainVerification {
  const rows = db.prepare("SELECT * FROM audit_events ORDER BY seq ASC").iterate() as IterableIterator<AuditRow>;
  // A prune leaves a checkpoint (seq and hash of the last removed event); the kept events must
  // continue exactly from it, so editing or removing kept events is still detected.
  const start = auditChainStart(db);
  let expectedPrev = start.prevHash;
  let expectedSeq = start.seq;
  let checked = 0;
  for (const row of rows) {
    if (row.seq !== expectedSeq) {
      return { ok: false, checked, brokenAtSeq: row.seq, reason: `expected seq ${expectedSeq}` };
    }
    if (row.prev_hash !== expectedPrev) {
      return { ok: false, checked, brokenAtSeq: row.seq, reason: "prev_hash does not match" };
    }
    const recomputed = computeAuditHash(row.prev_hash, {
      seq: row.seq,
      runId: row.run_id,
      type: row.event_type,
      actor: row.actor,
      timestamp: row.created_at,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    });
    if (recomputed !== row.hash) {
      return { ok: false, checked, brokenAtSeq: row.seq, reason: "hash does not match content" };
    }
    expectedPrev = row.hash;
    expectedSeq += 1;
    checked += 1;
  }
  return start.seq > 1 ? { ok: true, checked, prunedBefore: start.seq } : { ok: true, checked };
}
