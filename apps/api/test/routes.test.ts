import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { EvidenceBundleSchema } from "@patchproof/contracts";
import { buildApp } from "../src/app";
import { CSRF_HEADER } from "../src/auth";
import { recoverInterruptedRuns } from "../src/core/control-plane";
import { loadRun } from "../src/core/run-store";
import { transitionRun } from "../src/db/repositories";
import { createTestPlane, OPERATOR_TOKEN, type TestPlane } from "./helpers";

let app: FastifyInstance | undefined;
let plane: TestPlane | undefined;

afterEach(async () => {
  await app?.close();
  plane?.db.close();
  app = undefined;
  plane = undefined;
});

async function setup(env: Record<string, string> = {}) {
  plane = createTestPlane(env);
  app = await buildApp({ config: plane.config, db: plane.db, plane: plane.plane, logger: false });
  const res = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: { token: OPERATOR_TOKEN } });
  const cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
  const op = { cookie, [CSRF_HEADER]: "1" };
  return { app, t: plane, op };
}

describe("sandbox runs API", () => {
  it("requires an operator session, validates input and queues a run", async () => {
    const { app, op } = await setup();
    expect((await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", payload: { fixtureId: "smoke" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "../x" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "nope" } })).statusCode).toBe(404);
    const res = await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "smoke" } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ state: "QUEUED", duplicate: false });
  });

  it("serves run lists, details, evidence and traces", async () => {
    const { app, t, op } = await setup();
    const { runId } = (await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "smoke-repair" } })).json();
    await t.plane.scheduler.drain();

    const list = (await app.inject({ method: "GET", url: "/api/v1/runs" })).json();
    expect(list.runs).toHaveLength(1);
    expect(list.runs[0]).toMatchObject({ id: runId, state: "SUCCEEDED", attemptCount: 2, repo: "fixtures/smoke-repair" });

    const detail = (await app.inject({ method: "GET", url: `/api/v1/runs/${runId}` })).json();
    expect(detail.run.state).toBe("SUCCEEDED");
    expect(detail.attempts).toHaveLength(2);
    expect(detail.attempts[1].edits).toContainEqual({ path: "src/index.js", origin: "repair_agent" });
    expect(detail.publication).toMatchObject({ status: "PR_CREATED", simulated: true });
    expect(detail.agentSteps.length).toBeGreaterThan(0);

    const evidence = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}/evidence` });
    expect(EvidenceBundleSchema.safeParse(evidence.json()).success).toBe(true);

    const trace = await app.inject({ method: "GET", url: `/api/v1/runs/${runId}/trace` });
    expect(trace.headers["content-type"]).toContain("application/x-ndjson");
    const events = trace.body.trim().split("\n").map((l) => JSON.parse(l) as { seq: number; hash: string; prevHash: string });
    expect(events.length).toBeGreaterThan(10);

    expect((await app.inject({ method: "GET", url: "/api/v1/runs/not-a-uuid" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/v1/runs/${runId}/cancel`, headers: op })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/api/v1/runs/${runId}/retry`, headers: op })).statusCode).toBe(409);
  });

  it("is disabled in github mode", async () => {
    const { app, op } = await setup({
      APP_MODE: "github",
      GITHUB_APP_ID: "1",
      GITHUB_PRIVATE_KEY_PATH: "/tmp/unused.pem",
      GITHUB_WEBHOOK_SECRET: "a-webhook-secret-of-sufficient-length",
      GITHUB_ALLOWED_REPOS: "owner/repo",
    });
    const res = await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "smoke" } });
    expect(res.statusCode).toBe(403);
  });
});

describe("system API", () => {
  it("stops, reports status, rejects new runs and resumes", async () => {
    const { app, op } = await setup();
    const stop = await app.inject({ method: "POST", url: "/api/v1/system/stop", headers: op });
    expect(stop.statusCode).toBe(200);
    expect(stop.json()).toMatchObject({ stopped: true, runsCancelled: 0 });
    expect(typeof stop.json().stopLatencyMs).toBe("number");

    const status = (await app.inject({ method: "GET", url: "/api/v1/system/status" })).json();
    expect(status).toMatchObject({ globalStop: true, mode: "sandbox", lastStop: { runsCancelled: 0 } });

    const blocked = await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "smoke" } });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().error.code).toBe("STOP_ACTIVE");

    expect((await app.inject({ method: "POST", url: "/api/v1/system/resume", headers: op })).json()).toEqual({ stopped: false });
    expect((await app.inject({ method: "GET", url: "/api/v1/system/status" })).json().globalStop).toBe(false);
  });

  it("reports metrics", async () => {
    const { app, t, op } = await setup();
    for (const fixtureId of ["smoke", "smoke-repair", "smoke-no-fix"]) {
      await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId } });
    }
    await t.plane.scheduler.drain();
    const m = (await app.inject({ method: "GET", url: "/api/v1/metrics" })).json();
    expect(m).toMatchObject({
      runs: { total: 3 },
      verifiedPrs: 2,
      abstentionsByReason: { NO_SAFE_FIXED_VERSION: 1 },
      duplicatePrs: 0,
      repair: { attempted: 1, succeeded: 1 },
    });
  });
});

describe("live event stream", () => {
  it("replays persisted events and resumes from Last-Event-ID", async () => {
    const { app, t, op } = await setup();
    const { runId } = (await app.inject({ method: "POST", url: "/api/v1/sandbox/runs", headers: op, payload: { fixtureId: "smoke" } })).json();
    await t.plane.scheduler.drain();
    const address = await app.listen({ host: "127.0.0.1", port: 0 });

    async function readIds(lastEventId: number, want: number): Promise<number[]> {
      const controller = new AbortController();
      const res = await fetch(`${address}/api/v1/runs/${runId}/events`, {
        headers: { "last-event-id": String(lastEventId) },
        signal: controller.signal,
      });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      const ids = () => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
      while (ids().length < want) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value);
      }
      controller.abort();
      return ids();
    }

    const total = t.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE run_id = ?").get(runId) as { n: number };
    const all = await readIds(0, total.n);
    expect(all).toHaveLength(total.n);
    expect([...all].sort((a, b) => a - b)).toEqual(all);

    const resumeFrom = all[4] ?? 0;
    const rest = await readIds(resumeFrom, total.n - 5);
    expect(rest[0]).toBe(all[5]);
    expect(rest.every((id) => id > resumeFrom)).toBe(true);
  });
});

describe("restart recovery", () => {
  it("fails interrupted work and sends interrupted publications to review", async () => {
    const t = createTestPlane();
    plane = t;
    const a = await t.plane.runs.createSandboxRun("smoke");
    const b = await t.plane.runs.createSandboxRun("smoke-repair");
    transitionRun(t.db, { runId: a.runId, from: "QUEUED", to: "TRIAGING", expectedRevision: 0, actor: "orchestrator" });
    let rev = 0;
    for (const [from, to] of [
      ["QUEUED", "TRIAGING"],
      ["TRIAGING", "BASELINING"],
      ["BASELINING", "BUMPING"],
      ["BUMPING", "VERIFYING"],
      ["VERIFYING", "READY_TO_PUBLISH"],
      ["READY_TO_PUBLISH", "PUBLISHING"],
    ] as const) {
      rev = transitionRun(t.db, { runId: b.runId, from, to, expectedRevision: rev, actor: "orchestrator" });
    }
    expect(recoverInterruptedRuns(t.db, t.plane.notifier)).toEqual({ failed: 1, needsReview: 1 });
    expect(loadRun(t.db, a.runId)).toMatchObject({ state: "FAILED", reasonCode: "INTERRUPTED" });
    expect(loadRun(t.db, b.runId)).toMatchObject({ state: "NEEDS_REVIEW", reasonCode: "PUBLICATION_UNKNOWN" });
  });
});
