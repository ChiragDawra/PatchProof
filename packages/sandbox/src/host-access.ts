import { constants, existsSync } from "node:fs";
import { access, lstat, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PatchProofError } from "@patchproof/contracts";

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
    if (!(await lstatOrNull(dir))?.isDirectory()) continue; // never follow a link; the reader rejects it
    const entries = await readdir(dir).catch(() => []);
    for (const path of [dir, ...entries.map((name) => join(dir, name))]) {
      if (await isReadDenied(path)) return release(mountedDir);
    }
  }
}

async function isReadDenied(path: string): Promise<boolean> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return false;
    await access(path, constants.R_OK);
    return false;
  } catch (error) {
    return isPermissionError(error);
  }
}

/**
 * Reads a file that a container could write, or returns null when there is none. Container output is
 * untrusted: a symlink would resolve on the host, outside the sandbox, and a FIFO would block the
 * read. Anything except a regular file is rejected.
 */
export async function readContainerFile(path: string): Promise<string | null> {
  const found = await lstatOrNull(path);
  if (!found) return null;
  if (!found.isFile()) throw unsafeOutput();
  // The flags and the check on the open handle also cover a swap after lstat. Windows lacks both flags.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags).catch((error: unknown) => {
    throw errorCode(error) === "ELOOP" ? unsafeOutput() : error;
  });
  try {
    if (!(await handle.stat()).isFile()) throw unsafeOutput();
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/** Lists a directory that a container could change. A missing one is empty; a link is rejected. */
export async function listContainerDir(path: string): Promise<string[]> {
  const found = await lstatOrNull(path);
  if (!found) return [];
  if (!found.isDirectory()) throw unsafeOutput();
  return readdir(path);
}

/** Ends the run as ABSTAINED. The message is fixed because the container chooses its file names. */
function unsafeOutput(): PatchProofError {
  return new PatchProofError("UNSUPPORTED_REPO", "container output must be regular files in real directories");
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function isPermissionError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EACCES" || code === "EPERM";
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}
