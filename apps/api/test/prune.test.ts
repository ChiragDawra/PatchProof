import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedAlert, RepoRef } from "@patchproof/contracts";
import { appendAuditEvent, readAuditCheckpoint, verifyAuditChain } from "../src/db/audit";
import { openDatabase, type Db } from "../src/db/connection";
import { runMigrations } from "../src/db/migrate";
import { pruneRetention } from "../src/db/prune";
import { insertAlert, insertRepository, insertRun, setGlobalStop } from "../src/db/repositories";

const NOW = new Date("2026-12-15T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

let db: Db;
let root: string;
let artifactDir: string;
let snapshotDir: string;

beforeEach(() => {
  db = openDatabase(":memory:");
  runMigrations(db);
  root = mkdtempSync(join(tmpdir(), "pp-prune-"));
  artifactDir = join(root, "artifacts");
  snapshotDir = join(root, "snapshots");
  mkdirSync(artifactDir, { recursive: true });
  mkdirSync(snapshotDir, { recursive: true });
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function seedRun(state: string, snapshotId?: string, digest?: string): string {
  const repo: RepoRef = {
    id: randomUUID(),
    providerRepoId: `fixture:${randomUUID()}`,
    owner: "fixtures",
    name: "smoke",
    defaultBranch: "main",
    mode: "sandbox",
  };
  const alert: NormalizedAlert = {
    schemaVersion: 2,
    trigger: "sandbox",
    deliveryId: randomUUID(),
    externalAlertId: "1",
    repo,
    advisoryId: "GHSA-0000-0000-0000",
    aliases: [],
    packageName: "left-pad",
    ecosystem: "npm",
    vulnerableRange: "< 1.1.0",
    firstPatchedVersion: "1.1.0",
    severity: "HIGH",
    synthetic: true,
  };
  const alertId = randomUUID();
  const runId = randomUUID();
  insertRepository(db, repo);
  insertAlert(db, alertId, alert);
  insertRun(db, { id: runId, alertId, repositoryId: repo.id, logicalKey: randomUUID(), generation: 1, trigger: "sandbox" });
  db.prepare("UPDATE runs SET state = ?, snapshot_json = ?, candidate_digest = ? WHERE id = ?").run(
    state,
    snapshotId ? JSON.stringify({ snapshotId }) : null,
    digest ?? null,
    runId,
  );
  return runId;
}

function file(path: string, ageDays: number, content = "x"): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  const t = daysAgo(ageDays);
  utimesSync(path, t, t);
  return path;
}

function dir(path: string, ageDays: number): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "index.js"), "module.exports = 1;\n");
  const t = daysAgo(ageDays);
  utimesSync(path, t, t);
  return path;
}

const sha = (c: string) => c.repeat(64);
const content = (s: string) => join(artifactDir, "content", s.slice(0, 2), s);

describe("pnpm db:prune artifacts", () => {
  it("removes old content, evidence and snapshots, and keeps what a run in progress uses", () => {
    const active = seedRun("REPAIRING", "gh-active", sha("b"));
    const done = seedRun("SUCCEEDED", "gh-done");
    const oldFree = file(content(sha("a")), 10);
    const oldActive = file(content(sha("b")), 10);
    const fresh = file(content(sha("c")), 1);
    const doneEvidence = file(join(artifactDir, `${done}.evidence.json`), 10, "{}");
    const activeEvidence = file(join(artifactDir, `${active}.evidence.json`), 10, "{}");
    const oldSnapshot = dir(join(snapshotDir, "gh-done"), 10);
    const activeSnapshot = dir(join(snapshotDir, "gh-active"), 10);

    const report = pruneRetention(db, { artifactDir, snapshotDir, now: NOW });

    expect(report).toMatchObject({ dryRun: false, contentFiles: 1, evidenceFiles: 1, snapshots: 1 });
    expect(existsSync(oldFree)).toBe(false);
    expect(existsSync(doneEvidence)).toBe(false);
    expect(existsSync(oldSnapshot)).toBe(false);
    for (const kept of [oldActive, fresh, activeEvidence, activeSnapshot]) expect(existsSync(kept)).toBe(true);
  });

  it("deletes nothing in a dry run", () => {
    const old = file(content(sha("d")), 30);
    const report = pruneRetention(db, { artifactDir, snapshotDir, now: NOW, dryRun: true });
    expect(report.contentFiles).toBe(1);
    expect(existsSync(old)).toBe(true);
  });

  it("refuses a retention below one day", () => {
    expect(() => pruneRetention(db, { artifactDir, snapshotDir, artifactDays: 0 })).toThrow("at least 1 day");
  });
});

describe("pnpm db:prune audit events", () => {
  function event(ageDays: number, runId: string | null = null): void {
    appendAuditEvent(db, {
      runId,
      type: "GLOBAL_STOP_CHANGED",
      actor: "operator",
      payload: { active: ageDays % 2 === 0, actor: "test" },
      timestamp: daysAgo(ageDays).toISOString(),
    });
  }

  it("removes an old prefix behind a checkpoint, and the rest of the chain still verifies", () => {
    for (const age of [60, 50, 40, 5, 1]) event(age);
    const report = pruneRetention(db, { artifactDir, snapshotDir, now: NOW });
    expect(report.auditEvents).toBe(3);
    expect(readAuditCheckpoint(db)).toMatchObject({ seq: 3, prunedTotal: 3 });
    expect(verifyAuditChain(db)).toEqual({ ok: true, checked: 2, prunedBefore: 4 });
    // Appending continues the chain, and the trigger still blocks deletes.
    setGlobalStop(db, true, "operator");
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, checked: 3 });
    expect(() => db.prepare("DELETE FROM audit_events").run()).toThrow("append-only");
  });

  it("still detects tampering with a kept event", () => {
    for (const age of [60, 5, 1]) event(age);
    pruneRetention(db, { artifactDir, snapshotDir, now: NOW });
    db.exec("DROP TRIGGER audit_no_update");
    db.prepare("UPDATE audit_events SET payload_json = ? WHERE seq = 3").run('{"active":true,"actor":"evil"}');
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, brokenAtSeq: 3 });
  });

  it("detects removal of kept events beyond the checkpoint", () => {
    for (const age of [60, 5, 1]) event(age);
    pruneRetention(db, { artifactDir, snapshotDir, now: NOW });
    db.exec("DROP TRIGGER audit_no_delete");
    db.prepare("DELETE FROM audit_events WHERE seq = 2").run();
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, brokenAtSeq: 3 });
  });

  it("continues the chain when every event was pruned", () => {
    for (const age of [60, 50]) event(age);
    pruneRetention(db, { artifactDir, snapshotDir, now: NOW });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_events").get()).toEqual({ n: 0 });
    setGlobalStop(db, false, "operator");
    expect(verifyAuditChain(db)).toEqual({ ok: true, checked: 1, prunedBefore: 3 });
  });

  it("stops at the first event of a run still in progress", () => {
    setGlobalStop(db, true, "operator"); // seq 1
    seedRun("QUEUED"); // seq 2: RUN_CREATED of a run that is not finished
    setGlobalStop(db, false, "operator"); // seq 3
    const later = new Date(Date.now() + 100 * DAY); // all three are now older than 30 days
    const report = pruneRetention(db, { artifactDir, snapshotDir, now: later });
    expect(report.auditEvents).toBe(1);
    expect(verifyAuditChain(db)).toEqual({ ok: true, checked: 2, prunedBefore: 2 });
  });

  it("prunes nothing over a broken chain, so a checkpoint never hides tampering", () => {
    for (const age of [60, 50]) event(age);
    db.exec("DROP TRIGGER audit_no_update");
    db.prepare("UPDATE audit_events SET actor = 'policy' WHERE seq = 1").run();
    const report = pruneRetention(db, { artifactDir, snapshotDir, now: NOW });
    expect(report.auditEvents).toBe(0);
    expect(report.auditSkippedReason).toContain("broken at seq 1");
    expect(readAuditCheckpoint(db)).toBeNull();
  });
});
