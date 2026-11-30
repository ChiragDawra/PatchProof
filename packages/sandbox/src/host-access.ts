import { constants, existsSync } from "node:fs";
import { access, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * Containers write to bind mounts as user 10001. On Linux that ownership is real: the host user
 * cannot delete entries in directories 10001 created, or read files it wrote as 0600. (Docker
 * Desktop remaps ownership and hides this.) `ReleaseToHost` opens one mounted directory to the host
 * user and runs only when the host is refused access. Containers never run as the host user.
 */
export type ReleaseToHost = (mountedDir: string) => Promise<void>;

/** Removes `path`. If the host is refused, releases the mounted directories once and retries. */
export async function removeTree(
  path: string,
  mountedDirs: readonly string[],
  release?: ReleaseToHost,
): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (!release || !isPermissionError(error)) throw error;
    for (const dir of mountedDirs) if (existsSync(dir)) await release(dir);
    await rm(path, { recursive: true, force: true });
  }
}

/** Releases `mountedDir` when the host cannot read one of `dirs` or an entry directly inside it. */
export async function ensureReadable(
  mountedDir: string,
  dirs: readonly string[],
  release?: ReleaseToHost,
): Promise<void> {
  if (!release) return;
  for (const dir of dirs) {
    const entries = await readdir(dir).catch(() => []);
    for (const path of [dir, ...entries.map((name) => join(dir, name))]) {
      if (await isReadDenied(path)) return release(mountedDir);
    }
  }
}

async function isReadDenied(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return false;
  } catch (error) {
    return isPermissionError(error);
  }
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}
