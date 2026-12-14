import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isTerminalState, type RunState } from "@patchproof/contracts";
import { readAuditCheckpoint, verifyAuditChain, AUDIT_CHECKPOINT_KEY, type AuditCheckpoint } from "./audit";
import { nowIso, type Db } from "./connection";

/**
 * Retention (docs/DATABASE_DESIGN.md "Retention"): `pnpm db:prune` is an explicit operator
 * action. Artifacts default to 7 days, audit events to 30 days. Nothing that belongs to a run
 * that is still in progress is ever deleted.
 *
 * Audit events are hash-chained and append-only. Pruning removes only a prefix of the chain,
 * and only after the whole chain verifies; before deleting, it records the last removed event's
 * seq and hash as a checkpoint, so `audit:verify` can still check every remaining event and an
 * edit to the kept events is still detected.
 */

export interface PruneOptions {
  readonly artifactDir: string;
  readonly snapshotDir: string;
  readonly artifactDays?: number;
  readonly auditDays?: number;
  readonly dryRun?: boolean;
  readonly now?: Date;
}

export interface PruneReport {
  readonly dryRun: boolean;
  readonly artifactCutoff: string;
  readonly auditCutoff: string;
  readonly contentFiles: number;
  readonly evidenceFiles: number;
  readonly snapshots: number;
  readonly bytes: number;
  readonly auditEvents: number;
  readonly auditSkippedReason?: string;
  readonly checkpoint?: AuditCheckpoint;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SHA_RE = /[a-f0-9]{64}/g;
const CONTENT_NAME_RE = /^[a-f0-9]{64}$/;
const EVIDENCE_RE = /^(.+)\.evidence\.json$/;

function validDays(value: number | undefined, fallback: number, name: string): number {
  const days = value ?? fallback;
  if (!Number.isFinite(days) || days < 1) throw new Error(`${name} must be at least 1 day`);
  return days;
}

export function pruneRetention(db: Db, options: PruneOptions): PruneReport {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const artifactCutoff = new Date(now.getTime() - validDays(options.artifactDays, 7, "artifactDays") * DAY_MS);
  const auditCutoff = new Date(now.getTime() - validDays(options.auditDays, 30, "auditDays") * DAY_MS);

  const runStates = new Map<string, RunState>();
  for (const row of db.prepare("SELECT id, state FROM runs").all() as { id: string; state: RunState }[]) {
    runStates.set(row.id, row.state);
  }
  const activeRuns = [...runStates].filter(([, state]) => !isTerminalState(state)).map(([id]) => id);

  // Everything a run in progress may still need: content hashes and snapshot ids it mentions.
  const protectedText: string[] = [];
  for (const id of activeRuns) {
    const run = db.prepare("SELECT snapshot_json, candidate_digest, baseline_json FROM runs WHERE id = ?").get(id) as {
      snapshot_json: string | null;
      candidate_digest: string | null;
      baseline_json: string | null;
    };
    protectedText.push(run.snapshot_json ?? "", run.candidate_digest ?? "", run.baseline_json ?? "");
    for (const a of db.prepare("SELECT patch_json, verification_json FROM attempts WHERE run_id = ?").all(id) as {
      patch_json: string;
      verification_json: string | null;
    }[]) {
      protectedText.push(a.patch_json, a.verification_json ?? "");
    }
    const intent = db.prepare("SELECT expected_blob_shas_json FROM publication_intents WHERE run_id = ?").get(id) as
      | { expected_blob_shas_json: string }
      | undefined;
    if (intent) protectedText.push(intent.expected_blob_shas_json);
  }
  const joined = protectedText.join("\n");
  const protectedShas = new Set(joined.match(SHA_RE) ?? []);

  let contentFiles = 0;
  let evidenceFiles = 0;
  let snapshots = 0;
  let bytes = 0;
  const isOld = (path: string) => lstatSync(path).mtimeMs < artifactCutoff.getTime();
  const remove = (path: string) => {
    bytes += sizeOf(path);
    if (!dryRun) rmSync(path, { recursive: true, force: true });
  };

  // Verified content store: ARTIFACT_DIR/content/<aa>/<sha256>.
  const contentRoot = join(options.artifactDir, "content");
  if (existsSync(contentRoot)) {
    for (const bucket of readdirSync(contentRoot)) {
      const dir = join(contentRoot, bucket);
      if (!lstatSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (!CONTENT_NAME_RE.test(name) || protectedShas.has(name) || !isOld(file)) continue;
        remove(file);
        contentFiles += 1;
      }
    }
  }

  // Evidence exports: ARTIFACT_DIR/<runId>.evidence.json.
  if (existsSync(options.artifactDir)) {
    for (const name of readdirSync(options.artifactDir)) {
      const match = EVIDENCE_RE.exec(name);
      if (!match) continue;
      const state = runStates.get(match[1] as string);
      const file = join(options.artifactDir, name);
      if ((state && !isTerminalState(state)) || !isOld(file)) continue;
      remove(file);
      evidenceFiles += 1;
    }
  }

  // Repository snapshots (private source): SNAPSHOT_DIR/<snapshotId>/.
  if (existsSync(options.snapshotDir)) {
    for (const name of readdirSync(options.snapshotDir)) {
      const dir = join(options.snapshotDir, name);
      if (!lstatSync(dir).isDirectory() || joined.includes(name) || !isOld(dir)) continue;
      remove(dir);
      snapshots += 1;
    }
  }

  const audit = pruneAudit(db, auditCutoff, new Set(activeRuns), dryRun, now);
  return {
    dryRun,
    artifactCutoff: artifactCutoff.toISOString(),
    auditCutoff: auditCutoff.toISOString(),
    contentFiles,
    evidenceFiles,
    snapshots,
    bytes,
    auditEvents: audit.count,
    ...(audit.skipped ? { auditSkippedReason: audit.skipped } : {}),
    ...(audit.checkpoint ? { checkpoint: audit.checkpoint } : {}),
  };
}

function pruneAudit(
  db: Db,
  cutoff: Date,
  activeRuns: ReadonlySet<string>,
  dryRun: boolean,
  now: Date,
): { count: number; skipped?: string; checkpoint?: AuditCheckpoint } {
  const chain = verifyAuditChain(db);
  if (!chain.ok) {
    // Never checkpoint over a broken chain: that would hide tampering.
    return { count: 0, skipped: `audit chain is broken at seq ${chain.brokenAtSeq} (${chain.reason}); nothing pruned` };
  }
  const cutoffIso = cutoff.toISOString();
  let last: { seq: number; hash: string } | null = null;
  let count = 0;
  const rows = db
    .prepare("SELECT seq, run_id, created_at, hash FROM audit_events ORDER BY seq ASC")
    .iterate() as IterableIterator<{ seq: number; run_id: string | null; created_at: string; hash: string }>;
  for (const row of rows) {
    // Only a contiguous prefix, and never past an event of a run that is still in progress.
    if (row.created_at >= cutoffIso || (row.run_id !== null && activeRuns.has(row.run_id))) break;
    last = { seq: row.seq, hash: row.hash };
    count += 1;
  }
  if (!last) return { count: 0 };
  const previous = readAuditCheckpoint(db);
  const checkpoint: AuditCheckpoint = {
    seq: last.seq,
    hash: last.hash,
    prunedTotal: (previous?.prunedTotal ?? 0) + count,
    prunedAt: now.toISOString(),
  };
  if (dryRun) return { count, checkpoint };

  db.transaction(() => {
    db.prepare(
      `INSERT INTO system_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(AUDIT_CHECKPOINT_KEY, JSON.stringify(checkpoint), nowIso());
    // The append-only trigger is lifted only inside this transaction, for this prefix.
    db.exec("DROP TRIGGER audit_no_delete");
    db.prepare("DELETE FROM audit_events WHERE seq <= ?").run(checkpoint.seq);
    db.exec(
      "CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;",
    );
  })();
  return { count, checkpoint };
}

function sizeOf(path: string): number {
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of readdirSync(path)) total += sizeOf(join(path, name));
  return total;
}
