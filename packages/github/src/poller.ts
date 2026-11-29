import { isPatchProofError, type NormalizedAlert, type RepoRef } from "@patchproof/contracts";

export interface PollerDeps {
  listRepos: (signal: AbortSignal) => Promise<RepoRef[]>;
  listOpenAlerts: (repo: RepoRef, signal: AbortSignal) => Promise<NormalizedAlert[]>;
  /** The control plane's intake. A rejected alert is offered again on the next tick. */
  onAlert: (alert: NormalizedAlert) => Promise<unknown>;
  /** True while the global stop is active: the poller then refuses all work. */
  isStopped: () => boolean;
  onError?: (error: unknown) => void;
  intervalMs: number;
}

export interface PollerStatus {
  running: boolean;
  lastPollAt: string | null;
  lastErrorCode: string | null;
  delivered: number;
}

const SEVERITY_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];

/** Lists open npm alerts for allowlisted repositories (docs/SYSTEM_DESIGN.md section 14). */
export class AlertPoller {
  private readonly seen = new Set<string>();
  private controller: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<number> | null = null;
  private lastPollAt: string | null = null;
  private lastErrorCode: string | null = null;
  private delivered = 0;

  constructor(private readonly deps: PollerDeps) {}

  start(): void {
    if (this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    const loop = async () => {
      await this.tick();
      if (this.controller !== controller) return;
      this.timer = setTimeout(() => void loop(), this.deps.intervalMs);
      this.timer.unref?.();
    };
    void loop();
  }

  /** Also used by the kill switch: aborts any request in flight. */
  stop(): void {
    this.controller?.abort();
    this.controller = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  status(): PollerStatus {
    return {
      running: this.controller !== null,
      lastPollAt: this.lastPollAt,
      lastErrorCode: this.lastErrorCode,
      delivered: this.delivered,
    };
  }

  /** One poll. Never overlaps with itself. Returns the number of alerts accepted. */
  tick(signal?: AbortSignal): Promise<number> {
    this.inFlight ??= this.poll(
      signal ?? this.controller?.signal ?? new AbortController().signal,
    ).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async poll(signal: AbortSignal): Promise<number> {
    if (this.deps.isStopped() || signal.aborted) return 0;
    let accepted = 0;
    let failed: unknown = null;
    try {
      const alerts: NormalizedAlert[] = [];
      for (const repo of await this.deps.listRepos(signal)) {
        try {
          alerts.push(...(await this.deps.listOpenAlerts(repo, signal)));
        } catch (error) {
          failed = error;
          this.deps.onError?.(error);
        }
      }
      alerts.sort(
        (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity),
      );
      for (const alert of alerts) {
        if (this.deps.isStopped() || signal.aborted) break;
        const key = `${alert.repo.id}:${alert.deliveryId}`;
        if (this.seen.has(key)) continue;
        try {
          await this.deps.onAlert(alert);
          this.seen.add(key);
          accepted += 1;
        } catch (error) {
          failed = error;
          this.deps.onError?.(error);
        }
      }
    } catch (error) {
      failed = error;
      this.deps.onError?.(error);
    }
    this.lastPollAt = new Date().toISOString();
    this.lastErrorCode = failed
      ? isPatchProofError(failed)
        ? failed.code
        : "INTERNAL_ERROR"
      : null;
    this.delivered += accepted;
    return accepted;
  }
}
