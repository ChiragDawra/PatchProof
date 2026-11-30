import type { Db } from "../db/connection";
import { isGlobalStopActive } from "../db/repositories";
import type { Orchestrator } from "./orchestrator";
import { nextQueuedRunId } from "./run-store";

/**
 * One active run at a time (MAX_ACTIVE_RUNS = 1), queued runs ordered by severity then age.
 * The scheduler refuses work while the global stop flag is set.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<unknown> | null = null;
  private pendingKick = false;

  constructor(
    private readonly deps: { db: Db; orchestrator: Orchestrator; intervalMs?: number },
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.deps.intervalMs ?? 1000);
    this.timer.unref();
    this.kick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Schedules an immediate tick. A scheduler that was never started (or was stopped) does nothing. */
  kick(): void {
    if (!this.timer || this.pendingKick) return;
    this.pendingKick = true;
    setImmediate(() => {
      this.pendingKick = false;
      if (this.timer) this.tick();
    });
  }

  isBusy(): boolean {
    return this.active !== null;
  }

  /** Resolves true when no run is active (or false after the timeout). Used by the kill switch. */
  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.active) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await Promise.race([this.active, new Promise((r) => setTimeout(r, remaining))]);
    }
    return true;
  }

  /** Runs queued work until the queue is empty (tests and the demo CLI). */
  async drain(maxRuns = 50): Promise<number> {
    let processed = 0;
    while (processed < maxRuns) {
      await this.waitForIdle(60_000);
      if (isGlobalStopActive(this.deps.db)) break;
      const next = nextQueuedRunId(this.deps.db);
      if (!next) break;
      await this.run(next);
      processed += 1;
    }
    return processed;
  }

  private tick(): void {
    try {
      if (this.active || isGlobalStopActive(this.deps.db)) return;
      const next = nextQueuedRunId(this.deps.db);
      if (next) void this.run(next);
    } catch {
      // Database unavailable (shutdown): skip this tick.
    }
  }

  private run(runId: string): Promise<unknown> {
    const promise = this.deps.orchestrator.execute(runId).finally(() => {
      this.active = null;
      if (this.timer) this.kick();
    });
    this.active = promise;
    return promise;
  }
}
