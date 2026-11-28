import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedAlert, RepoRef } from "@patchproof/contracts";
import { appendAuditEvent, verifyAuditChain } from "../src/db/audit";
import { openDatabase, type Db } from "../src/db/connection";
import { pendingMigrations, runMigrations } from "../src/db/migrate";
import {
  getRun,
  insertAlert,
  insertRepository,
  insertRun,
  isGlobalStopActive,
  setGlobalStop,
  transitionRun,
} from "../src/db/repositories";

let db: Db;

beforeEach(() => {
  db = openDatabase(":memory:");
  runMigrations(db);
});

afterEach(() => db.close());

function seedRun(): string {
  const repo: RepoRef = {
    id: randomUUID(),
    providerRepoId: "fixture:smoke",
    owner: "fixtures",
    name: "smoke",
    defaultBranch: "main",
    mode: "sandbox",
  };
  const alert: NormalizedAlert = {
    schemaVersion: 2,
    trigger: "sandbox",
    deliveryId: "sandbox-1",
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
  insertRun(db, {
    id: runId,
    alertId,
    repositoryId: repo.id,
    logicalKey: "logical-key",
    generation: 1,
    trigger: "sandbox",
  });
  return runId;
}

describe("migrations", () => {
  it("apply once and are idempotent", () => {
    expect(pendingMigrations(db)).toEqual([]);
    expect(runMigrations(db)).toEqual([]);
  });

  it("seed the global stop flag as inactive", () => {
    expect(isGlobalStopActive(db)).toBe(false);
  });
});

describe("audit hash chain", () => {
  it("verifies an untouched chain", () => {
    for (let i = 0; i < 3; i++) setGlobalStop(db, i % 2 === 0, "operator");
    expect(verifyAuditChain(db)).toEqual({ ok: true, checked: 3 });
    expect(isGlobalStopActive(db)).toBe(true);
  });

  it("rejects payloads that do not match the event schema", () => {
    expect(() =>
      appendAuditEvent(db, {
        runId: null,
        type: "STATE_CHANGED",
        actor: "orchestrator",
        payload: { from: "NOPE" },
      }),
    ).toThrow();
  });

  it("is append-only through the application", () => {
    setGlobalStop(db, true, "operator");
    expect(() => db.prepare("UPDATE audit_events SET actor = 'system'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM audit_events").run()).toThrow(/append-only/);
  });

  it("detects tampering by a privileged writer", () => {
    setGlobalStop(db, true, "operator");
    setGlobalStop(db, false, "operator");
    db.exec("DROP TRIGGER audit_no_update");
    db.prepare("UPDATE audit_events SET payload_json = ? WHERE seq = 1").run(
      JSON.stringify({ active: false, actor: "operator" }),
    );
    const result = verifyAuditChain(db);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.brokenAtSeq).toBe(1);
  });
});

describe("run state transitions", () => {
  it("apply compare-and-swap transitions with audit events", () => {
    const runId = seedRun();
    expect(getRun(db, runId)?.state).toBe("QUEUED");

    const revision = transitionRun(db, {
      runId,
      from: "QUEUED",
      to: "TRIAGING",
      expectedRevision: 0,
      actor: "orchestrator",
    });
    expect(revision).toBe(1);
    expect(getRun(db, runId)).toMatchObject({ state: "TRIAGING", revision: 1 });

    const events = db.prepare("SELECT event_type FROM audit_events ORDER BY seq").all();
    expect(events).toEqual([{ event_type: "RUN_CREATED" }, { event_type: "STATE_CHANGED" }]);
    expect(verifyAuditChain(db).ok).toBe(true);
  });

  it("reject stale revisions", () => {
    const runId = seedRun();
    transitionRun(db, { runId, from: "QUEUED", to: "TRIAGING", expectedRevision: 0, actor: "orchestrator" });
    expect(() =>
      transitionRun(db, { runId, from: "QUEUED", to: "TRIAGING", expectedRevision: 0, actor: "orchestrator" }),
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  });

  it("reject transitions outside the state machine", () => {
    const runId = seedRun();
    expect(() =>
      transitionRun(db, { runId, from: "QUEUED", to: "SUCCEEDED", expectedRevision: 0, actor: "orchestrator" }),
    ).toThrow(expect.objectContaining({ code: "ILLEGAL_TRANSITION" }));
    expect(getRun(db, runId)?.state).toBe("QUEUED");
  });
});
