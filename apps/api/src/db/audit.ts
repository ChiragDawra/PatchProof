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
    const seq = (last?.seq ?? 0) + 1;
    const prevHash = last?.hash ?? GENESIS_HASH;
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

export type ChainVerification =
  | { ok: true; checked: number }
  | { ok: false; checked: number; brokenAtSeq: number; reason: string };

/** `pnpm audit:verify`: recomputes every hash. Tamper-evident, not tamper-proof. */
export function verifyAuditChain(db: Db): ChainVerification {
  const rows = db.prepare("SELECT * FROM audit_events ORDER BY seq ASC").iterate() as IterableIterator<AuditRow>;
  let expectedPrev = GENESIS_HASH;
  let expectedSeq = 1;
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
  return { ok: true, checked };
}
