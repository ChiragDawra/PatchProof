import { randomUUID } from "node:crypto";
import {
  PatchProofError,
  TERMINAL_STATES,
  type NormalizedAlert,
  type RunState,
  type TriggerType,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import type { Db } from "../db/connection";
import { nowIso } from "../db/connection";
import { insertRun, isGlobalStopActive } from "../db/repositories";
import type { AdapterResolver } from "./adapters";
import type { FixtureCatalog } from "./fixtures";
import type { RunNotifier } from "./notifier";
import { loadAlert, loadRepo, loadRun, updateRunFields } from "./run-store";
import { SANDBOX_SCENARIOS, scenarioAlert } from "./sandbox-scenarios";

export interface IntakeResult {
  runId: string;
  state: RunState;
  duplicate: boolean;
}

const TERMINAL_SQL = TERMINAL_STATES.map((s) => `'${s}'`).join(",");
const FINAL_OUTCOMES: readonly RunState[] = ["SUCCEEDED", "ABSTAINED", "NEEDS_REVIEW"];

export function logicalKey(alert: NormalizedAlert, baseSha: string): string {
  return sha256Hex(`${alert.repo.id}|${alert.advisoryId}|${alert.packageName}|${baseSha}`);
}

/**
 * Intake and deduplication (docs/DATABASE_DESIGN.md "Dedup rules"):
 * - a non-terminal run for the alert is returned as a duplicate;
 * - a finished run (SUCCEEDED / ABSTAINED / NEEDS_REVIEW) for the same logical key is returned;
 * - FAILED / CANCELLED / SUPERSEDED get a new generation only on manual retry or supersede requeue.
 */
export class RunService {
  constructor(
    private readonly deps: {
      db: Db;
      resolver: AdapterResolver;
      notifier: RunNotifier;
      /** Registered repository fixtures (real Docker worker); absent outside sandbox mode. */
      fixtures?: FixtureCatalog;
      onQueued?: () => void;
    },
  ) {}

  /** Smoke scenarios first, then registered fixtures not shadowed by a scenario id. */
  listScenarios(): Array<{ id: string; description: string }> {
    const smoke = Object.values(SANDBOX_SCENARIOS).map((s) => ({ id: s.id, description: `SMOKE: ${s.description}` }));
    const real = (this.deps.fixtures?.list() ?? []).filter((f) => !(f.id in SANDBOX_SCENARIOS));
    return [...smoke, ...real];
  }

  /** One run per open alert of the fixture (triage-backlog queues three); returns the first. */
  async createSandboxRun(fixtureId: string): Promise<IntakeResult & { runIds: string[] }> {
    const scenario = SANDBOX_SCENARIOS[fixtureId];
    const alerts = scenario
      ? [scenarioAlert(scenario)]
      : this.deps.fixtures?.has(fixtureId)
        ? this.deps.fixtures.alerts(fixtureId)
        : null;
    if (!alerts) throw new PatchProofError("NOT_FOUND", `unknown fixture ${fixtureId}`);
    const results: IntakeResult[] = [];
    for (const alert of alerts) results.push(await this.intake(alert));
    const first = results[0] as IntakeResult;
    return { ...first, runIds: results.map((r) => r.runId) };
  }

  /** Resolves the current base SHA outside the database transaction, then dedups atomically. */
  async intake(alert: NormalizedAlert, options: { trigger?: TriggerType; supersedes?: string } = {}): Promise<IntakeResult> {
    const { db } = this.deps;
    if (isGlobalStopActive(db)) throw new PatchProofError("STOP_ACTIVE", "global stop is active; new runs are rejected");
    const adapters = this.deps.resolver.forRepo(alert.repo);
    const baseSha = await adapters.github.currentBaseSha(alert.repo, AbortSignal.timeout(30_000));
    const key = logicalKey(alert, baseSha);
    const trigger = options.trigger ?? alert.trigger;

    const result = db.transaction((): IntakeResult => {
      const repositoryId = upsertRepository(db, alert);
      const alertId = upsertAlert(db, repositoryId, alert);

      const active = db
        .prepare(`SELECT id, state FROM runs WHERE alert_id = ? AND state NOT IN (${TERMINAL_SQL}) ORDER BY created_at DESC LIMIT 1`)
        .get(alertId) as { id: string; state: RunState } | undefined;
      if (active) return { runId: active.id, state: active.state, duplicate: true };

      const previous = db
        .prepare("SELECT id, state, generation FROM runs WHERE logical_key = ? ORDER BY generation DESC LIMIT 1")
        .get(key) as { id: string; state: RunState; generation: number } | undefined;
      if (previous) {
        const retryable = trigger === "manual_retry" || options.supersedes !== undefined;
        if (FINAL_OUTCOMES.includes(previous.state) || !retryable) {
          return { runId: previous.id, state: previous.state, duplicate: true };
        }
      }

      const runId = randomUUID();
      insertRun(db, {
        id: runId,
        alertId,
        repositoryId,
        logicalKey: key,
        generation: (previous?.generation ?? 0) + 1,
        trigger,
      });
      if (options.supersedes) updateRunFields(db, options.supersedes, { superseded_by: runId });
      return { runId, state: "QUEUED", duplicate: false };
    })();

    this.deps.notifier.notify();
    if (!result.duplicate) this.deps.onQueued?.();
    return result;
  }

  /** POST /runs/:id/retry: a new generation for FAILED or CANCELLED runs. */
  async retry(runId: string): Promise<IntakeResult> {
    const run = loadRun(this.deps.db, runId);
    if (!run) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
    if (run.state !== "FAILED" && run.state !== "CANCELLED") {
      throw new PatchProofError("CONFLICT", `only FAILED or CANCELLED runs can be retried (run is ${run.state})`);
    }
    return this.intake(loadAlert(this.deps.db, run.alertId), { trigger: "manual_retry" });
  }

  /** Stale base: requeue on the new head, at most once per alert per hour. */
  async requeueSuperseded(runId: string): Promise<IntakeResult | null> {
    const { db } = this.deps;
    const run = loadRun(db, runId);
    if (!run) return null;
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const recent = db
      .prepare("SELECT COUNT(*) AS n FROM runs WHERE alert_id = ? AND created_at >= ?")
      .get(run.alertId, since) as { n: number };
    if (recent.n >= 2) return null;
    const alert = loadAlert(db, run.alertId);
    loadRepo(db, run.repositoryId);
    return this.intake(alert, { trigger: run.trigger, supersedes: runId });
  }
}

function upsertRepository(db: Db, alert: NormalizedAlert): string {
  const existing = db.prepare("SELECT id FROM repositories WHERE provider_repo_id = ?").get(alert.repo.providerRepoId) as
    | { id: string }
    | undefined;
  if (existing) return existing.id;
  db.prepare(
    `INSERT INTO repositories (id, provider_repo_id, installation_id, owner, name, default_branch, mode, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    alert.repo.id,
    alert.repo.providerRepoId,
    alert.repo.installationId ?? null,
    alert.repo.owner,
    alert.repo.name,
    alert.repo.defaultBranch,
    alert.repo.mode,
    nowIso(),
  );
  return alert.repo.id;
}

function upsertAlert(db: Db, repositoryId: string, alert: NormalizedAlert): string {
  const now = nowIso();
  const existing = db
    .prepare("SELECT id FROM alerts WHERE repository_id = ? AND external_alert_id = ?")
    .get(repositoryId, alert.externalAlertId) as { id: string } | undefined;
  const payload = JSON.stringify({ ...alert, repo: { ...alert.repo, id: repositoryId } });
  if (existing) {
    db.prepare("UPDATE alerts SET payload_json = ?, severity = ?, updated_at = ? WHERE id = ?").run(
      payload,
      alert.severity,
      now,
      existing.id,
    );
    return existing.id;
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO alerts (id, repository_id, external_alert_id, advisory_id, package_name, vulnerable_range,
       first_patched_version, severity, synthetic, payload_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    repositoryId,
    alert.externalAlertId,
    alert.advisoryId,
    alert.packageName,
    alert.vulnerableRange,
    alert.firstPatchedVersion,
    alert.severity,
    alert.synthetic ? 1 : 0,
    payload,
    now,
    now,
  );
  return id;
}
