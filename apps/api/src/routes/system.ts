import type { FastifyInstance } from "fastify";
import { accessGuard, type SessionStore } from "../auth";
import type { AppConfig } from "../config";
import type { ControlPlane } from "../core/control-plane";
import type { Db } from "../db/connection";
import { latestTrapSuite } from "../db/trap-results";

interface Deps {
  config: AppConfig;
  db: Db;
  plane: ControlPlane;
  sessions: SessionStore;
}

export function registerSystemRoutes(app: FastifyInstance, deps: Deps): void {
  const { config, db, plane, sessions } = deps;
  const read = accessGuard("read", config, sessions);
  const operator = accessGuard("operator", config, sessions);

  app.get("/api/v1/system/status", { preHandler: read }, async () => ({
    globalStop: plane.stop.isStopped(),
    mode: config.mode,
    modelProvider: config.modelProvider,
    modelName: config.modelName,
    activeRuns: plane.stop.activeRunIds(),
    queuedRuns: (db.prepare("SELECT COUNT(*) AS n FROM runs WHERE state = 'QUEUED'").get() as { n: number }).n,
    lastStop: lastStop(db),
    poller: plane.poller?.status() ?? null,
  }));

  // Kill switch: answers only after every active run has been aborted and containers killed.
  app.post("/api/v1/system/stop", { preHandler: operator }, async () => plane.stop.stop("operator"));

  app.post("/api/v1/system/resume", { preHandler: operator }, async () => {
    plane.stop.resume("operator");
    return { stopped: false };
  });

  app.get("/api/v1/metrics", { preHandler: read }, async () => metrics(db));

  // Latest `pnpm trap` suite. Empty until the harness has run against this database.
  app.get("/api/v1/trap/results", { preHandler: read }, async () => latestTrapSuite(db) ?? { suiteRunId: null, createdAt: null, results: [] });
}

function lastStop(db: Db): Record<string, unknown> | null {
  const row = db
    .prepare("SELECT payload_json, created_at FROM audit_events WHERE event_type = 'STOP_COMPLETED' ORDER BY seq DESC LIMIT 1")
    .get() as { payload_json: string; created_at: string } | undefined;
  return row ? { ...(JSON.parse(row.payload_json) as Record<string, unknown>), at: row.created_at } : null;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? null;
}

/** docs/PRD.md section 8 success metrics. Counts only; no market-wide claims. */
export function metrics(db: Db) {
  const byState = Object.fromEntries(
    (db.prepare("SELECT state, COUNT(*) AS n FROM runs GROUP BY state").all() as Array<{ state: string; n: number }>).map((r) => [r.state, r.n]),
  );
  const reasons = (state: string) =>
    Object.fromEntries(
      (db
        .prepare("SELECT COALESCE(reason_code, 'NONE') AS reason, COUNT(*) AS n FROM runs WHERE state = ? GROUP BY reason")
        .all(state) as Array<{ reason: string; n: number }>).map((r) => [r.reason, r.n]),
    );
  const durations = (db
    .prepare("SELECT created_at, finished_at FROM runs WHERE state = 'SUCCEEDED' AND finished_at IS NOT NULL")
    .all() as Array<{ created_at: string; finished_at: string }>).map((r) => Date.parse(r.finished_at) - Date.parse(r.created_at));
  const repair = db
    .prepare(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN state = 'SUCCEEDED' THEN 1 ELSE 0 END) AS ok FROM runs WHERE attempt_count > 1",
    )
    .get() as { total: number; ok: number | null };
  const stops = (db.prepare("SELECT payload_json FROM audit_events WHERE event_type = 'STOP_COMPLETED'").all() as Array<{ payload_json: string }>).map(
    (r) => (JSON.parse(r.payload_json) as { stopLatencyMs: number }).stopLatencyMs,
  );
  const model = db
    .prepare("SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(output_tokens), 0) AS output, COALESCE(SUM(cost_usd_estimate), 0) AS cost FROM model_calls")
    .get() as { calls: number; input: number; output: number; cost: number };
  const duplicatePrs = (db
    .prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT a.repository_id, a.advisory_id, a.package_name, COUNT(*) AS prs
         FROM publication_intents i JOIN runs r ON r.id = i.run_id JOIN alerts a ON a.id = r.alert_id
         WHERE i.status = 'PR_CREATED' GROUP BY a.repository_id, a.advisory_id, a.package_name HAVING prs > 1)`,
    )
    .get() as { n: number }).n;

  return {
    runs: { total: Object.values(byState).reduce((a, b) => a + b, 0), byState },
    verifiedPrs: byState.SUCCEEDED ?? 0,
    abstentionsByReason: reasons("ABSTAINED"),
    failuresByReason: reasons("FAILED"),
    duplicatePrs,
    medianTimeToVerifiedPrMs: percentile(durations, 50),
    repair: { attempted: repair.total, succeeded: repair.ok ?? 0 },
    stopLatencyMs: { count: stops.length, p50: percentile(stops, 50), max: stops.length ? Math.max(...stops) : null },
    model: { calls: model.calls, inputTokens: model.input, outputTokens: model.output, costUsdEstimate: Number(model.cost.toFixed(4)) },
  };
}
