import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PatchProofError } from "@patchproof/contracts";
import { removeTree, type ReleaseToHost } from "./host-access";

const SAFE_RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function assertSafeRunId(runId: string): string {
  if (!SAFE_RUN_ID_RE.test(runId) || runId === "." || runId === "..") {
    throw new PatchProofError("INVALID_INPUT", `unsafe runId: ${runId}`);
  }
  return runId;
}

/**
 * Manages per-run npm cache directories under a temporary base path.
 * A single runId shares its cache across fetch -> offline exec for baseline and attempts,
 * while different runs remain isolated and cleanup(runId) deletes the run's cache.
 */
export class NpmCacheManager {
  private readonly baseDir: string;
  private readonly caches = new Map<string, string>();

  constructor(
    baseDir: string = join(tmpdir(), "patchproof-npm-cache"),
    private readonly release?: ReleaseToHost,
  ) {
    this.baseDir = baseDir;
  }

  async ensureRunCache(runId: string): Promise<string> {
    const safeId = assertSafeRunId(runId);
    const existing = this.caches.get(safeId);
    if (existing) {
      await mkdir(existing, { recursive: true });
      return existing;
    }
    await mkdir(this.baseDir, { recursive: true });
    const dir = await mkdtemp(join(this.baseDir, `${safeId}-`));
    // Ensure non-root container user (10001:10001) can populate /cache on POSIX hosts.
    await chmod(dir, 0o777).catch(() => undefined);
    this.caches.set(safeId, dir);
    return dir;
  }

  getRunCache(runId: string): string | null {
    const safeId = assertSafeRunId(runId);
    return this.caches.get(safeId) ?? null;
  }

  async cleanupRun(runId: string): Promise<void> {
    const safeId = assertSafeRunId(runId);
    const dir = this.caches.get(safeId);
    this.caches.delete(safeId);
    if (dir) {
      await removeTree(dir, [dir], this.release);
    }
  }

  async cleanupAll(): Promise<void> {
    const dirs = [...this.caches.values()];
    this.caches.clear();
    await Promise.all(dirs.map((d) => removeTree(d, [d], this.release)));
  }
}
