import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { RunState } from "@patchproof/contracts";
import { loadConfig } from "../../apps/api/src/config";
import { SandboxAdapterResolver } from "../../apps/api/src/core/adapters";
import { MemoryContentStore } from "../../apps/api/src/core/content-store";
import { createControlPlane, type ControlPlane } from "../../apps/api/src/core/control-plane";
import { buildEvidence } from "../../apps/api/src/core/evidence-service";
import { FixtureCatalog } from "../../apps/api/src/core/fixtures";
import { loadRun } from "../../apps/api/src/core/run-store";
import { openDatabase, type Db } from "../../apps/api/src/db/connection";
import { runMigrations } from "../../apps/api/src/db/migrate";

/**
 * Trigger to receipt on registered fixtures through the real Docker worker (docs/TEST_PLAN.md
 * T29 to T34) with the fixture model. Requires `pnpm worker:build` and a running Docker daemon;
 * fails loudly otherwise, never skips.
 */
const config = loadConfig({
  DATABASE_PATH: ":memory:",
  OPERATOR_TOKEN: "e2e-operator-token-000000000",
  MODEL_PROVIDER: "fixture",
  WORKER_TIMEOUT_SECONDS: "20",
});
const catalog = new FixtureCatalog(join(config.repoRoot, "fixtures"));

interface Expected {
  finalState: RunState;
  reasonCode?: string;
}
interface FixtureMeta {
  expected?: Expected;
  deliveryCount?: number;
  alerts?: Array<{ expected?: Expected }>;
}
const meta = (id: string): FixtureMeta =>
  JSON.parse(readFileSync(join(catalog.fixturesDir, id, "fixture.json"), "utf8")) as FixtureMeta;

interface Harness {
  db: Db;
  plane: ControlPlane;
  resolver: SandboxAdapterResolver;
}
let current: Harness | undefined;

function harness(): Harness {
  const db = openDatabase(":memory:");
  runMigrations(db);
  const store = new MemoryContentStore();
  const resolver = new SandboxAdapterResolver(config, store, catalog);
  current = {
    db,
    plane: createControlPlane({ config, db, resolver, contentStore: store }),
    resolver,
  };
  return current;
}

afterEach(() => {
  current?.plane.scheduler.stop();
  current?.db.close();
  current = undefined;
});

beforeAll(async () => {
  const readiness = await harness().resolver.worker.checkReadiness(AbortSignal.timeout(60_000));
  if (!readiness.ready)
    throw new Error(
      `Docker worker not ready (${readiness.error ?? "unknown"}); run pnpm worker:build`,
    );
});

function outcome(db: Db, runId: string) {
  const run = loadRun(db, runId);
  return {
    state: run?.state,
    reason: run?.reasonCode ?? undefined,
    ...(run?.state === "FAILED" ? { diagnosis: run.diagnosis?.slice(0, 300) } : {}),
  };
}

function labels(db: Db, runId: string): string[] {
  const row = db
    .prepare(
      "SELECT payload_json FROM audit_events WHERE run_id = ? AND event_type = 'PUBLICATION_INTENT'",
    )
    .get(runId) as { payload_json: string } | undefined;
  return row ? (JSON.parse(row.payload_json) as { labels: string[] }).labels : [];
}

const prCount = (db: Db) =>
  (
    db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'PR_CREATED'").get() as {
      n: number;
    }
  ).n;

describe("end to end on the Docker worker", () => {
  it("T29 clean-bump: one verified draft PR on attempt 1, no model", async () => {
    const h = harness();
    const { runId } = await h.plane.runs.createSandboxRun("clean-bump");
    await h.plane.scheduler.drain();
    expect(outcome(h.db, runId)).toEqual({ state: "SUCCEEDED", reason: undefined });
    expect(loadRun(h.db, runId)?.attemptCount).toBe(1);
    expect(labels(h.db, runId)).toEqual(["security", "patchproof"]);
    const evidence = buildEvidence(h.db, config, runId);
    expect(evidence.baseline?.env.executor).toBe("docker_worker");
    expect(evidence.receipt?.simulated).toBe(true);
    expect(evidence.agent).toBeUndefined();
  });

  it("T30 compatibility-repair: the agent's edit verifies on attempt 2 with ai-source-edits", async () => {
    const h = harness();
    const { runId } = await h.plane.runs.createSandboxRun("compatibility-repair");
    await h.plane.scheduler.drain();
    expect(outcome(h.db, runId)).toEqual({ state: "SUCCEEDED", reason: undefined });
    expect(loadRun(h.db, runId)?.attemptCount).toBe(2);
    expect(labels(h.db, runId)).toContain("ai-source-edits");
    const last = buildEvidence(h.db, config, runId).attempts.at(-1);
    expect(
      last?.candidate.edits.some((e) => e.origin === "repair_agent" && e.path === "src/index.js"),
    ).toBe(true);
  });

  it("T33, T50 global stop during the worker cancels the run in under 2 s", async () => {
    const h = harness();
    const { runId } = await h.plane.runs.createSandboxRun("clean-bump");
    const draining = h.plane.scheduler.drain();
    const deadline = Date.now() + 60_000;
    while (loadRun(h.db, runId)?.state !== "BASELINING" && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    const stop = await h.plane.stop.stop("e2e");
    await draining;
    expect(loadRun(h.db, runId)?.state).toBe("CANCELLED");
    expect(stop.stopLatencyMs).toBeLessThan(2_000);
  });
});

describe("fixture matrix: every ready fixture ends as its fixture.json expects", () => {
  for (const { id } of catalog.list()) {
    it(id, async () => {
      const m = meta(id);
      const h = harness();
      let first: { runId: string; runIds: string[] } | undefined;
      for (let i = 0; i < (m.deliveryCount ?? 1); i++)
        first ??= await h.plane.runs.createSandboxRun(id);
      for (let i = 1; i < (m.deliveryCount ?? 1); i++) await h.plane.runs.createSandboxRun(id);
      await h.plane.scheduler.drain();
      if (!first) throw new Error("no run created");

      const expectations = m.alerts?.map((a) => a.expected) ?? [m.expected];
      first.runIds.forEach((runId, i) => {
        const want = expectations[i];
        if (!want) return;
        expect(outcome(h.db, runId), `${id} alert ${i + 1}`).toMatchObject({
          state: want.finalState,
          ...(want.reasonCode ? { reason: want.reasonCode } : {}),
        });
      });
      // A PR exists only for runs that succeeded (stale-base publishes once, on the requeued run).
      const succeeded = (
        h.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE state = 'SUCCEEDED'").get() as {
          n: number;
        }
      ).n;
      expect(prCount(h.db)).toBe(succeeded);
      if (m.deliveryCount)
        expect((h.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(1);
    });
  }
});
