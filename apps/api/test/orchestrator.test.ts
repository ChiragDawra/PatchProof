import { describe, expect, it } from "vitest";
import { verifyAuditChain } from "../src/db/audit";
import { buildEvidence, buildTrace } from "../src/core/evidence-service";
import { listAttempts, listGateResults, loadRun } from "../src/core/run-store";
import { createTestPlane, eventTypes, HangingBaselineResolver, stateHistory, waitFor } from "./helpers";

async function runScenario(id: string, env: Record<string, string> = {}) {
  const t = createTestPlane(env);
  const intake = await t.plane.runs.createSandboxRun(id);
  await t.plane.scheduler.drain();
  return { ...t, runId: intake.runId, run: loadRun(t.db, intake.runId) };
}

describe("orchestrator happy paths", () => {
  it("publishes a clean bump on attempt 1 with a matching tree", async () => {
    const { db, config, runId, run } = await runScenario("smoke");
    expect(run?.state).toBe("SUCCEEDED");
    expect(stateHistory(db, runId)).toEqual([
      "TRIAGING",
      "BASELINING",
      "BUMPING",
      "VERIFYING",
      "READY_TO_PUBLISH",
      "PUBLISHING",
      "SUCCEEDED",
    ]);
    const gates = listGateResults(db, runId);
    expect(gates.find((g) => g.gate.name === "PUBLISHED_TREE_MATCH")?.gate.status).toBe("PASS");
    expect(gates.find((g) => g.gate.name === "PATCH_POLICY")?.gate.summary).toContain("policy accepted");

    const evidence = buildEvidence(db, config, runId);
    expect(evidence.finalState).toBe("SUCCEEDED");
    expect(evidence.receipt?.simulated).toBe(true);
    expect(evidence.attempts).toHaveLength(1);
    expect(buildTrace(db, runId).trim().split("\n").length).toBe(eventTypes(db, runId).length);
    expect(verifyAuditChain(db).ok).toBe(true);
  });

  it("repairs a breaking major upgrade with the agent and publishes attempt 2", async () => {
    const { db, config, runId, run } = await runScenario("smoke-repair");
    expect(run?.state).toBe("SUCCEEDED");
    expect(run?.attemptCount).toBe(2);
    expect(stateHistory(db, runId)).toEqual([
      "TRIAGING",
      "BASELINING",
      "BUMPING",
      "VERIFYING",
      "REPAIRING",
      "VERIFYING",
      "READY_TO_PUBLISH",
      "PUBLISHING",
      "SUCCEEDED",
    ]);
    const attempts = listAttempts(db, runId);
    expect(attempts[1]?.candidate.edits.map((e) => `${e.origin}:${e.path}`)).toEqual([
      "dependency_bump:package.json",
      "dependency_bump:package-lock.json",
      "repair_agent:src/index.js",
    ]);
    const evidence = buildEvidence(db, config, runId);
    expect(evidence.agent?.steps.map((s) => s.tool)).toEqual(["get_diagnostics", "read_file", "read_changelog", "propose_patch"]);
    expect(evidence.agent?.modelCalls[0]?.model).toBe("fixture");
    const intent = db.prepare("SELECT status FROM publication_intents WHERE run_id = ?").get(runId);
    expect(intent).toEqual({ status: "PR_CREATED" });
  });
});

describe("orchestrator safe abstentions", () => {
  it("abstains on a broken baseline without publishing", async () => {
    const { db, runId, run } = await runScenario("smoke-broken-baseline");
    expect(run).toMatchObject({ state: "ABSTAINED", reasonCode: "BASELINE_FAILED" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM publication_intents").get()).toEqual({ n: 0 });
    expect(eventTypes(db, runId)).toContain("ABSTAINED");
  });

  it("abstains in triage when no safe version exists", async () => {
    const { run } = await runScenario("smoke-no-fix");
    expect(run).toMatchObject({ state: "ABSTAINED", reasonCode: "NO_SAFE_FIXED_VERSION" });
  });

  it("rejects an agent edit to a protected test file and never verifies it", async () => {
    const { db, runId, run } = await runScenario("smoke-protected-edit");
    expect(run).toMatchObject({ state: "ABSTAINED", reasonCode: "PATCH_REJECTED" });
    expect(eventTypes(db, runId)).toContain("POLICY_DENIED");
    expect(listAttempts(db, runId)).toHaveLength(1);
  });

  it("never lets smoke evidence publish in github mode", async () => {
    const { run } = await runScenario("smoke", {
      APP_MODE: "github",
      GITHUB_APP_ID: "1",
      GITHUB_PRIVATE_KEY_PATH: "/tmp/unused.pem",
      GITHUB_WEBHOOK_SECRET: "a-webhook-secret-of-sufficient-length",
      GITHUB_ALLOWED_REPOS: "fixtures/smoke",
    });
    expect(run).toMatchObject({ state: "ABSTAINED", reasonCode: "VERIFICATION_FAILED" });
    expect(run?.diagnosis).toContain("smoke evidence");
  });
});

describe("publication edge cases", () => {
  it("supersedes a run when the base moves and requeues it on the new head", async () => {
    const t = createTestPlane();
    const first = await t.plane.runs.createSandboxRun("smoke-stale-base");
    await t.plane.scheduler.drain();
    const old = loadRun(t.db, first.runId);
    expect(old).toMatchObject({ state: "SUPERSEDED", reasonCode: "STALE_BASE" });
    expect(old?.supersededBy).toBeTruthy();
    expect(loadRun(t.db, old?.supersededBy ?? "")?.state).toBe("SUCCEEDED");
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM publication_intents WHERE status = 'PR_CREATED'").get()).toEqual({ n: 1 });
  });

  it("reconciles a lost publish response instead of publishing twice", async () => {
    const { db, runId, run } = await runScenario("smoke-lost-response");
    expect(run?.state).toBe("SUCCEEDED");
    expect(stateHistory(db, runId)).toContain("RECONCILING");
    const reconciliation = db
      .prepare("SELECT payload_json FROM audit_events WHERE run_id = ? AND event_type = 'RECONCILIATION'")
      .get(runId) as { payload_json: string };
    expect(JSON.parse(reconciliation.payload_json)).toMatchObject({ status: "FOUND" });
  });
});

describe("intake and dedup", () => {
  it("returns the existing run for duplicate triggers", async () => {
    const t = createTestPlane();
    const a = await t.plane.runs.createSandboxRun("smoke");
    const b = await t.plane.runs.createSandboxRun("smoke");
    expect(b).toEqual({ runId: a.runId, state: "QUEUED", duplicate: true, runIds: [a.runId] });
    await t.plane.scheduler.drain();
    const c = await t.plane.runs.createSandboxRun("smoke");
    expect(c).toMatchObject({ runId: a.runId, state: "SUCCEEDED", duplicate: true });
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 });
  });

  it("rejects unknown fixtures", async () => {
    const t = createTestPlane();
    await expect(t.plane.runs.createSandboxRun("rm -rf")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("kill switch and cancellation", () => {
  it("stops a run mid-baseline, records latency and refuses new work until resume", async () => {
    let resolver: HangingBaselineResolver | undefined;
    const t = createTestPlane({}, (config, store) => (resolver = new HangingBaselineResolver(config, store)));
    const { runId } = await t.plane.runs.createSandboxRun("smoke");
    t.plane.scheduler.start();
    await waitFor(() => loadRun(t.db, runId)?.state === "BASELINING");

    const result = await t.plane.stop.stop("operator");
    expect(result).toMatchObject({ stopped: true, runsCancelled: 1, containersKilled: 1 });
    expect(result.stopLatencyMs).toBeLessThan(2000);
    expect(resolver?.killed).toEqual([runId]);
    expect(loadRun(t.db, runId)).toMatchObject({ state: "CANCELLED", reasonCode: "CANCELLED" });

    await expect(t.plane.runs.createSandboxRun("smoke-repair")).rejects.toMatchObject({ code: "STOP_ACTIVE" });
    t.plane.stop.resume("operator");
    await expect(t.plane.runs.createSandboxRun("smoke-repair")).resolves.toMatchObject({ duplicate: false });
    t.plane.scheduler.stop();
    await t.plane.scheduler.waitForIdle(5000);
    expect(verifyAuditChain(t.db).ok).toBe(true);
  });

  it("cancels a queued run and allows an explicit retry", async () => {
    const t = createTestPlane();
    const { runId } = await t.plane.runs.createSandboxRun("smoke");
    await t.plane.stop.cancelRun(runId, "operator");
    expect(loadRun(t.db, runId)?.state).toBe("CANCELLED");

    const retry = await t.plane.runs.retry(runId);
    expect(retry.duplicate).toBe(false);
    await t.plane.scheduler.drain();
    expect(loadRun(t.db, retry.runId)).toMatchObject({ state: "SUCCEEDED", generation: 2 });
    await expect(t.plane.runs.retry(retry.runId)).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
