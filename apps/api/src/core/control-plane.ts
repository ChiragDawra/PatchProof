import { PatchProofError, type ContentStore, type RunState } from "@patchproof/contracts";
import { AlertPoller } from "@patchproof/github";
import type { WorkerReadinessResult } from "@patchproof/sandbox";
import type { AppConfig } from "../config";
import { appendAuditEvent } from "../db/audit";
import type { Db } from "../db/connection";
import { isGlobalStopActive, setGlobalStop } from "../db/repositories";
import { CancellationRegistry } from "./cancellation";
import { FileContentStore, MemoryContentStore } from "./content-store";
import { RunNotifier } from "./notifier";
import { Orchestrator } from "./orchestrator";
import { PublicationService } from "./publication-service";
import { RunService } from "./run-service";
import {
  LiveAdapterResolver,
  SandboxAdapterResolver,
  secretValues,
  type AdapterResolver,
} from "./adapters";
import { loadRepo, loadRun, RunCursor, updateRunFields } from "./run-store";
import { Scheduler } from "./scheduler";

export type { AdapterResolver, RunAdapters } from "./adapters";
export { LiveAdapterResolver, SandboxAdapterResolver } from "./adapters";

export interface StopResult {
  stopped: true;
  stopLatencyMs: number;
  containersKilled: number;
  runsCancelled: number;
}

/**
 * Kill switch (docs/SAFETY.md): persist the flag first, abort every signal (model streams,
 * GitHub requests, sandbox commands), kill containers, wait for runs to settle, record latency.
 */
export class StopService {
  constructor(
    private readonly deps: {
      db: Db;
      cancellation: CancellationRegistry;
      scheduler: Scheduler;
      resolver: AdapterResolver;
      notifier: RunNotifier;
    },
  ) {}

  async stop(actor: string): Promise<StopResult> {
    const { db, cancellation, scheduler, resolver, notifier } = this.deps;
    const started = performance.now();
    setGlobalStop(db, true, actor);
    notifier.notify();

    const active = cancellation.abortAll("global stop");
    let containersKilled = 0;
    await Promise.all(
      active.map(async (runId) => {
        const run = loadRun(db, runId);
        if (!run) return;
        try {
          containersKilled += (await resolver.forRepo(loadRepo(db, run.repositoryId)).sandbox.kill(runId)).killed;
        } catch {
          // Best effort: the abort signal still terminates the run.
        }
      }),
    );
    await scheduler.waitForIdle(5_000);

    const result: StopResult = {
      stopped: true,
      stopLatencyMs: Math.round(performance.now() - started),
      containersKilled,
      runsCancelled: active.length,
    };
    appendAuditEvent(db, {
      runId: null,
      type: "STOP_COMPLETED",
      actor: "operator",
      payload: { stopLatencyMs: result.stopLatencyMs, containersKilled, runsCancelled: result.runsCancelled },
    });
    notifier.notify();
    return result;
  }

  resume(actor: string): void {
    setGlobalStop(this.deps.db, false, actor);
    this.deps.notifier.notify();
    this.deps.scheduler.kick();
  }

  isStopped(): boolean {
    return isGlobalStopActive(this.deps.db);
  }

  activeRunIds(): string[] {
    return this.deps.cancellation.activeRunIds();
  }

  /** POST /runs/:id/cancel. Queued runs are cancelled directly; active runs are aborted. */
  async cancelRun(runId: string, actor: string): Promise<void> {
    const { db, cancellation, resolver, notifier } = this.deps;
    const run = loadRun(db, runId);
    if (!run) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
    if (["SUCCEEDED", "ABSTAINED", "FAILED", "CANCELLED", "NEEDS_REVIEW", "SUPERSEDED"].includes(run.state)) {
      throw new PatchProofError("CONFLICT", `run is already ${run.state}`);
    }
    db.transaction(() => {
      updateRunFields(db, runId, { cancel_requested: 1 });
      appendAuditEvent(db, { runId, type: "CANCEL_REQUESTED", actor: "operator", payload: { actor, state: run.state } });
    })();
    if (run.state === "QUEUED" && !cancellation.activeRunIds().includes(runId)) {
      new RunCursor(db, runId, run, () => notifier.notify()).finish("CANCELLED", "CANCELLED", `Cancelled by ${actor} before start.`);
      return;
    }
    if (cancellation.abort(runId)) {
      await resolver.forRepo(loadRepo(db, run.repositoryId)).sandbox.kill(runId).catch(() => undefined);
    }
    notifier.notify();
  }
}

/**
 * Restart strategy (docs/SYSTEM_DESIGN.md section 15): never blindly resume half-done commands.
 * Interrupted work becomes FAILED INTERRUPTED (retry creates a new generation); a run that may
 * have written to GitHub goes through RECONCILING to NEEDS_REVIEW for a human to confirm.
 */
export function recoverInterruptedRuns(db: Db, notifier: RunNotifier): { failed: number; needsReview: number } {
  const rows = db
    .prepare("SELECT id, state, revision FROM runs WHERE state NOT IN ('QUEUED','SUCCEEDED','ABSTAINED','FAILED','CANCELLED','NEEDS_REVIEW','SUPERSEDED')")
    .all() as Array<{ id: string; state: RunState; revision: number }>;
  let failed = 0;
  let needsReview = 0;
  for (const row of rows) {
    const cursor = new RunCursor(db, row.id, row, () => notifier.notify());
    if (row.state === "PUBLISHING" || row.state === "RECONCILING") {
      if (row.state === "PUBLISHING") cursor.to("RECONCILING", "system");
      cursor.finish("NEEDS_REVIEW", "PUBLICATION_UNKNOWN", "Interrupted during publication; confirm the PR state manually.");
      needsReview += 1;
    } else {
      cursor.finish("FAILED", "INTERRUPTED", "The control plane restarted while this run was in progress.");
      failed += 1;
    }
  }
  return { failed, needsReview };
}

export interface ControlPlane {
  runs: RunService;
  orchestrator: Orchestrator;
  scheduler: Scheduler;
  stop: StopService;
  notifier: RunNotifier;
  resolver: AdapterResolver;
  contentStore: ContentStore;
  /** GitHub mode with POLLER_ENABLED: started by the server, never by tests. */
  poller: AlertPoller | null;
  /** Docker worker readiness for /ready; null when this resolver has no worker. */
  checkWorker(signal: AbortSignal): Promise<WorkerReadinessResult> | null;
}

export function createControlPlane(options: {
  config: AppConfig;
  db: Db;
  resolver?: AdapterResolver;
  contentStore?: ContentStore;
  schedulerIntervalMs?: number;
}): ControlPlane {
  const { config, db } = options;
  const contentStore =
    options.contentStore ??
    (config.databasePath === ":memory:" ? new MemoryContentStore() : new FileContentStore(config.artifactDir));
  const resolver =
    options.resolver ??
    (config.mode === "sandbox"
      ? new SandboxAdapterResolver(config, contentStore)
      : new LiveAdapterResolver(config, contentStore, {
          onCall: (call) => appendAuditEvent(db, { runId: null, type: "GITHUB_CALL", actor: "github", payload: { ...call } }),
          onDenied: (call) =>
            appendAuditEvent(db, { runId: null, type: "GITHUB_CALL_DENIED", actor: "github", payload: { ...call, reason: call.reason.slice(0, 512) } }),
        }));
  const notifier = new RunNotifier();
  const cancellation = new CancellationRegistry();
  const knownSecrets = secretValues(config);

  // The run service is created before the scheduler; it kicks the scheduler once one exists.
  const late: { scheduler?: Scheduler } = {};
  const runs = new RunService({
    db,
    resolver,
    notifier,
    ...(resolver instanceof SandboxAdapterResolver ? { fixtures: resolver.catalog } : {}),
    onQueued: () => late.scheduler?.kick(),
  });
  const publication = new PublicationService({ db, config, onSuperseded: (runId) => runs.requeueSuperseded(runId) });
  const orchestrator = new Orchestrator({ db, config, resolver, contentStore, notifier, cancellation, publication, knownSecrets });
  const scheduler = new Scheduler({ db, orchestrator, ...(options.schedulerIntervalMs ? { intervalMs: options.schedulerIntervalMs } : {}) });
  late.scheduler = scheduler;
  const stop = new StopService({ db, cancellation, scheduler, resolver, notifier });
  const poller =
    resolver instanceof LiveAdapterResolver && config.raw.POLLER_ENABLED
      ? new AlertPoller({
          listRepos: (signal) => resolver.github.allowedRepositories(signal),
          listOpenAlerts: (repo, signal) => resolver.github.listOpenAlerts(repo, signal),
          onAlert: (alert) => runs.intake(alert),
          isStopped: () => isGlobalStopActive(db),
          intervalMs: config.raw.POLL_INTERVAL_SECONDS * 1000,
        })
      : null;
  const worker = resolver instanceof LiveAdapterResolver || resolver instanceof SandboxAdapterResolver ? resolver.worker : null;
  const checkWorker = (signal: AbortSignal) => worker?.checkReadiness(signal) ?? null;
  return { runs, orchestrator, scheduler, stop, notifier, resolver, contentStore, poller, checkWorker };
}
