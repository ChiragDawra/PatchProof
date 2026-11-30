import { PatchProofError, type SandboxAdapter } from "@patchproof/contracts";
import { loadConfig, type AppConfig } from "../src/config";
import { SandboxAdapterResolver, type AdapterResolver, type RunAdapters } from "../src/core/adapters";
import { createControlPlane, type ControlPlane } from "../src/core/control-plane";
import { MemoryContentStore } from "../src/core/content-store";
import { openDatabase, type Db } from "../src/db/connection";
import { runMigrations } from "../src/db/migrate";

export const OPERATOR_TOKEN = "test-operator-token-0123456789";

export interface TestPlane {
  db: Db;
  config: AppConfig;
  plane: ControlPlane;
}

export function createTestPlane(
  env: Record<string, string> = {},
  makeResolver?: (config: AppConfig, store: MemoryContentStore) => AdapterResolver,
): TestPlane {
  const config = loadConfig({ OPERATOR_TOKEN, DATABASE_PATH: ":memory:", ...env });
  const db = openDatabase(":memory:");
  runMigrations(db);
  const contentStore = new MemoryContentStore();
  const resolver = makeResolver?.(config, contentStore) ?? new SandboxAdapterResolver(config, contentStore);
  const plane = createControlPlane({ config, db, resolver, contentStore });
  return { db, config, plane };
}

/** Wraps the sandbox resolver so baseline blocks until the run is aborted (kill-switch tests). */
export class HangingBaselineResolver implements AdapterResolver {
  readonly killed: string[] = [];
  private readonly inner: SandboxAdapterResolver;

  constructor(config: AppConfig, store: MemoryContentStore) {
    this.inner = new SandboxAdapterResolver(config, store);
  }

  forRepo(repo: Parameters<AdapterResolver["forRepo"]>[0]): RunAdapters {
    const adapters = this.inner.forRepo(repo);
    const real = adapters.sandbox;
    const sandbox: SandboxAdapter = {
      executor: real.executor,
      baseline: (_ctx, signal) =>
        new Promise((_resolve, reject) => {
          const onAbort = () => reject(new PatchProofError("CANCELLED", "container killed"));
          if (signal.aborted) onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      prepareBump: (...args) => real.prepareBump(...args),
      verify: (...args) => real.verify(...args),
      readSnapshotFile: (snapshot, path) => real.readSnapshotFile(snapshot, path),
      listSnapshotFiles: (snapshot) => real.listSnapshotFiles(snapshot),
      kill: async (runId) => {
        this.killed.push(runId);
        return { killed: 1, durationMs: 1 };
      },
      cleanup: (runId) => real.cleanup(runId),
    };
    return { ...adapters, sandbox };
  }
}

export function eventTypes(db: Db, runId: string): string[] {
  return (db.prepare("SELECT event_type FROM audit_events WHERE run_id = ? ORDER BY seq").all(runId) as Array<{ event_type: string }>).map(
    (r) => r.event_type,
  );
}

export function stateHistory(db: Db, runId: string): string[] {
  const rows = db
    .prepare("SELECT payload_json FROM audit_events WHERE run_id = ? AND event_type = 'STATE_CHANGED' ORDER BY seq")
    .all(runId) as Array<{ payload_json: string }>;
  return rows.map((r) => (JSON.parse(r.payload_json) as { to: string }).to);
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
