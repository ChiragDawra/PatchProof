import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  canonicalJson,
  isSafeRelativePath,
  PatchProofError,
  throwIfAborted,
} from "@patchproof/contracts";
import type { CandidatePatch, FileEdit, SnapshotRef } from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import { ensureReadable, removeTree, type ReleaseToHost } from "./host-access";
import { assertSafeRunId } from "./npm-cache";

const SAFE_SNAPSHOT_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

export interface SnapshotLocatorOptions {
  readonly snapshotDir?: string;
  readonly fixturesDir?: string;
}

export interface SnapshotFileEntry {
  readonly path: string;
  readonly absPath: string;
  readonly sha256: string;
  readonly executable: boolean;
  readonly data: Buffer;
}

export interface VerifiedSnapshot {
  readonly rootDir: string;
  readonly sha256: string;
  readonly files: readonly SnapshotFileEntry[];
  readonly fileMap: ReadonlyMap<string, SnapshotFileEntry>;
}

export interface AttemptWorkspace {
  readonly rootDir: string;
  readonly workDir: string;
  readonly outDir: string;
  readonly covDir: string;
  cleanup(): Promise<void>;
  clearOutDir(): Promise<void>;
  /** Call before reading test output. On Linux, Node's 0600 coverage files need it. */
  makeOutputsReadable(): Promise<void>;
}

export interface FetchWorkspace {
  readonly rootDir: string;
  readonly workDir: string;
  replaceManifests(packageJsonText: string, packageLockText: string): Promise<void>;
  cleanup(): Promise<void>;
}

export interface ResolvedCandidateEdit {
  readonly edit: FileEdit;
  readonly regularFile: boolean;
  readonly actualBeforeSha256: string | null;
  readonly afterContent: string | null;
  readonly integrityOk: boolean;
  readonly error?: string;
}

export interface CandidateVerificationCheck {
  readonly digestMatched: boolean;
  readonly detail: string;
  readonly resolvedEdits: readonly ResolvedCandidateEdit[];
}

export function computeSnapshotDigest(
  files: ReadonlyArray<{ path: string; sha256: string; executable: boolean }>,
): string {
  const rows = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => [f.path, f.sha256, f.executable]);
  return sha256Hex(canonicalJson(rows));
}

export async function computeSnapshotDigestFromDir(
  rootDir: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; files: SnapshotFileEntry[] }> {
  const resolvedRoot = resolve(rootDir);
  const rootStat = await lstat(resolvedRoot).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new PatchProofError("UNSUPPORTED_REPO", "snapshot root must be a real directory");
  }

  const files: SnapshotFileEntry[] = [];
  await walkDirectory(resolvedRoot, "", files, signal);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sha256: computeSnapshotDigest(files), files };
}

async function walkDirectory(
  baseDir: string,
  relPrefix: string,
  out: SnapshotFileEntry[],
  signal?: AbortSignal,
): Promise<void> {
  const entries = await readdir(baseDir);
  entries.sort();
  for (const name of entries) {
    if (signal) throwIfAborted(signal, "snapshot scan");
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (name === ".git" || relPath === ".git" || relPath.startsWith(".git/")) {
      throw new PatchProofError("UNSUPPORTED_REPO", "snapshot contains a .git directory");
    }
    if (!isSafeRelativePath(relPath)) {
      throw new PatchProofError("UNSUPPORTED_REPO", `unsafe path in snapshot: ${relPath}`);
    }
    const absPath = join(baseDir, name);
    const st = await lstat(absPath);
    if (st.isSymbolicLink()) {
      throw new PatchProofError(
        "UNSUPPORTED_REPO",
        `snapshot contains symlink at ${relPath}, which is not allowed`,
      );
    }
    if (st.isDirectory()) {
      await walkDirectory(absPath, relPath, out, signal);
      continue;
    }
    if (!st.isFile()) {
      throw new PatchProofError(
        "UNSUPPORTED_REPO",
        `snapshot contains non-regular file at ${relPath}`,
      );
    }
    const data = await readFile(absPath);
    const executable = (st.mode & 0o111) !== 0;
    out.push({
      path: relPath,
      absPath,
      sha256: sha256Hex(data),
      executable,
      data,
    });
  }
}

function isSafeSegment(segment: string): boolean {
  return (
    SAFE_SNAPSHOT_SEGMENT_RE.test(segment) &&
    segment !== "." &&
    segment !== ".."
  );
}

export function resolveSnapshotDir(
  snapshot: SnapshotRef,
  options: SnapshotLocatorOptions,
): string {
  if (options.snapshotDir && isSafeSegment(snapshot.snapshotId)) {
    const candidate = join(resolve(options.snapshotDir), snapshot.snapshotId);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  if (snapshot.snapshotId.startsWith("fixture:")) {
    const fixtureId = snapshot.snapshotId.slice("fixture:".length);
    if (!isSafeSegment(fixtureId)) {
      throw new PatchProofError("INVALID_INPUT", `unsafe fixture snapshot id: ${snapshot.snapshotId}`);
    }
    if (!options.fixturesDir) {
      throw new PatchProofError(
        "CONFIG_INVALID",
        "fixturesDir is required for fixture snapshots",
      );
    }
    const fixturePath = join(resolve(options.fixturesDir), fixtureId);
    if (existsSync(fixturePath)) {
      return fixturePath;
    }
    throw new PatchProofError("NOT_FOUND", `fixture snapshot not found: ${fixtureId}`);
  }

  if (!options.snapshotDir && !options.fixturesDir) {
    throw new PatchProofError(
      "CONFIG_INVALID",
      "snapshotDir or fixturesDir must be configured",
    );
  }

  throw new PatchProofError("NOT_FOUND", `snapshot not found: ${snapshot.snapshotId}`);
}

export async function loadVerifiedSnapshot(
  snapshot: SnapshotRef,
  options: SnapshotLocatorOptions,
  signal?: AbortSignal,
): Promise<VerifiedSnapshot> {
  const rootDir = resolveSnapshotDir(snapshot, options);
  const { sha256, files } = await computeSnapshotDigestFromDir(rootDir, signal);
  if (sha256 !== snapshot.sha256) {
    throw new PatchProofError(
      "VERIFICATION_FAILED",
      `snapshot digest mismatch for ${snapshot.snapshotId}`,
      { expected: snapshot.sha256, actual: sha256 },
    );
  }
  const fileMap = new Map<string, SnapshotFileEntry>();
  for (const file of files) fileMap.set(file.path, file);
  return { rootDir, sha256, files, fileMap };
}

export function assertSafeSnapshotFilePath(filePath: string): string {
  if (
    !isSafeRelativePath(filePath) ||
    filePath === ".git" ||
    filePath.startsWith(".git/") ||
    filePath.split("/").includes(".git")
  ) {
    throw new PatchProofError("INVALID_INPUT", `unsafe snapshot file path: ${filePath}`);
  }
  return filePath;
}

export async function readVerifiedSnapshotFile(
  snapshot: SnapshotRef,
  filePath: string,
  options: SnapshotLocatorOptions,
  signal?: AbortSignal,
): Promise<string | null> {
  const safePath = assertSafeSnapshotFilePath(filePath);
  const verified = await loadVerifiedSnapshot(snapshot, options, signal);
  const entry = verified.fileMap.get(safePath);
  if (!entry) return null;
  const st = await lstat(entry.absPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new PatchProofError("UNSUPPORTED_REPO", `unsafe non-regular file at ${safePath}`);
  }
  return entry.data.toString("utf8");
}

export async function listVerifiedSnapshotFiles(
  snapshot: SnapshotRef,
  options: SnapshotLocatorOptions,
  signal?: AbortSignal,
): Promise<string[]> {
  const verified = await loadVerifiedSnapshot(snapshot, options, signal);
  return verified.files.map((f) => f.path);
}

export function isStrippedWorkspaceFile(relPath: string): boolean {
  const segments = relPath.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (/^\.npmrc$/i.test(base) || /^\.yarnrc/i.test(base)) return true;
  if (segments.includes("node_modules")) return true;
  return false;
}

export async function createAttemptWorkspace(
  runId: string,
  snapshot: VerifiedSnapshot,
  workspaceBaseDir: string = join(tmpdir(), "patchproof-workspaces"),
  signal?: AbortSignal,
  release?: ReleaseToHost,
): Promise<AttemptWorkspace> {
  const safeRunId = assertSafeRunId(runId);
  await mkdir(workspaceBaseDir, { recursive: true });
  const rootDir = await mkdtemp(join(workspaceBaseDir, `pp-attempt-${safeRunId}-`));
  const workDir = join(rootDir, "workspace");
  const outDir = join(rootDir, "out");
  const covDir = join(outDir, "cov");

  try {
    await mkdir(workDir, { recursive: true });
    await mkdir(covDir, { recursive: true });
    await chmod(workDir, 0o777).catch(() => undefined);
    await chmod(outDir, 0o777).catch(() => undefined);
    await chmod(covDir, 0o777).catch(() => undefined);

    for (const file of snapshot.files) {
      if (signal) throwIfAborted(signal, "workspace creation");
      if (isStrippedWorkspaceFile(file.path)) continue;
      const dest = join(workDir, ...file.path.split("/"));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, file.data, {
        flag: "wx",
        mode: file.executable ? 0o755 : 0o644,
      });
    }
  } catch (error) {
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return {
    rootDir,
    workDir,
    outDir,
    covDir,
    cleanup: () => removeTree(rootDir, [workDir, outDir], release),
    makeOutputsReadable: () => ensureReadable(outDir, [outDir, covDir], release),
    clearOutDir: async () => {
      // Empty the directory but keep it: Docker Desktop (macOS) keeps serving a deleted bind-mount
      // source to new containers, so recreating it makes /out writes fail with ENOENT.
      await mkdir(outDir, { recursive: true });
      for (const entry of await readdir(outDir)) await removeTree(join(outDir, entry), [outDir], release);
      await mkdir(covDir, { recursive: true });
      await chmod(outDir, 0o777).catch(() => undefined);
      await chmod(covDir, 0o777).catch(() => undefined);
    },
  };
}

export async function createFetchWorkspace(
  runId: string,
  packageJsonText: string,
  packageLockText: string,
  workspaceBaseDir: string = join(tmpdir(), "patchproof-workspaces"),
  release?: ReleaseToHost,
): Promise<FetchWorkspace> {
  const safeRunId = assertSafeRunId(runId);
  await mkdir(workspaceBaseDir, { recursive: true });
  const rootDir = await mkdtemp(join(workspaceBaseDir, `pp-fetch-${safeRunId}-`));
  const workDir = join(rootDir, "workspace");
  const replaceManifests = async (packageJson: string, packageLock: string): Promise<void> => {
    for (const [name, text] of [["package.json", packageJson], ["package-lock.json", packageLock]] as const) {
      const path = join(workDir, name);
      // Replace instead of overwriting: npm may have left a file that only container user 10001 can write.
      await rm(path, { force: true });
      await writeFile(path, text, { flag: "wx", encoding: "utf8" });
      // npm edits these as 10001. rootDir is 0700, so other host users cannot reach them.
      await chmod(path, 0o666);
    }
  };
  try {
    await mkdir(workDir, { recursive: true });
    await chmod(workDir, 0o777).catch(() => undefined);
    // Fetch container receives only manifests; never repository source, tests, or .npmrc.
    await replaceManifests(packageJsonText, packageLockText);
  } catch (error) {
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return {
    rootDir,
    workDir,
    replaceManifests,
    cleanup: () => removeTree(rootDir, [workDir], release),
  };
}

export async function verifyCandidatePatch(
  snapshot: VerifiedSnapshot,
  snapshotBaseSha: string,
  candidate: CandidatePatch,
  resolveContent: (sha256: string) => Promise<string | null>,
): Promise<CandidateVerificationCheck> {
  const resolvedEdits: ResolvedCandidateEdit[] = [];
  const reasons: string[] = [];

  if (candidate.baseSha !== snapshotBaseSha) {
    reasons.push(`candidate baseSha ${candidate.baseSha} does not match snapshot ${snapshotBaseSha}`);
  }
  if (candidate.edits.length === 0) {
    reasons.push("candidate contains no edits");
  }

  const seenPaths = new Set<string>();
  for (const edit of candidate.edits) {
    if (seenPaths.has(edit.path)) {
      reasons.push(`duplicate edit path: ${edit.path}`);
    }
    seenPaths.add(edit.path);

    let safePath = true;
    try {
      assertSafeSnapshotFilePath(edit.path);
    } catch {
      safePath = false;
      reasons.push(`unsafe edit path: ${edit.path}`);
    }
    if (isStrippedWorkspaceFile(edit.path)) {
      reasons.push(`forbidden workspace config/node_modules edit path: ${edit.path}`);
    }
    if (edit.operation !== "replace") {
      reasons.push(`unsupported edit operation for ${edit.path}`);
    }

    const baseEntry = safePath ? snapshot.fileMap.get(edit.path) : undefined;
    const actualBeforeSha256 = baseEntry?.sha256 ?? null;
    if (!baseEntry) {
      reasons.push(`target file does not exist in snapshot: ${edit.path}`);
    } else if (actualBeforeSha256 !== edit.beforeSha256) {
      reasons.push(`beforeSha256 mismatch for ${edit.path}`);
    }

    const afterContent = await resolveContent(edit.content.sha256);
    let integrityOk = true;
    let editError: string | undefined;

    if (afterContent === null) {
      integrityOk = false;
      editError = `missing content ${edit.content.sha256} for ${edit.path}`;
      reasons.push(editError);
    } else {
      const actualAfterSha = sha256Hex(afterContent);
      const actualSize = Buffer.byteLength(afterContent, "utf8");
      const actualBlobSha = gitBlobSha(afterContent);
      if (actualAfterSha !== edit.afterSha256 || actualAfterSha !== edit.content.sha256) {
        integrityOk = false;
        editError = `afterSha256 mismatch for ${edit.path}`;
        reasons.push(editError);
      } else if (actualSize !== edit.content.sizeBytes) {
        integrityOk = false;
        editError = `content sizeBytes mismatch for ${edit.path}`;
        reasons.push(editError);
      } else if (actualBlobSha !== edit.afterGitBlobSha) {
        integrityOk = false;
        editError = `afterGitBlobSha mismatch for ${edit.path}`;
        reasons.push(editError);
      }
    }

    if (!baseEntry || actualBeforeSha256 !== edit.beforeSha256 || !safePath) {
      integrityOk = false;
    }

    resolvedEdits.push({
      edit,
      regularFile: baseEntry !== undefined,
      actualBeforeSha256,
      afterContent,
      integrityOk,
      ...(editError ? { error: editError } : {}),
    });
  }

  const recomputedDigest = computeCandidateDigest(candidate.baseSha, candidate.edits);
  if (recomputedDigest !== candidate.digest) {
    reasons.push(`digest mismatch: expected ${recomputedDigest}, got ${candidate.digest}`);
  }

  return {
    digestMatched: reasons.length === 0,
    detail: reasons.length === 0 ? "candidate digest and edit hashes verified" : reasons.join("; "),
    resolvedEdits,
  };
}

export async function applyVerifiedEdits(
  workDir: string,
  resolvedEdits: readonly ResolvedCandidateEdit[],
): Promise<void> {
  const root = resolve(workDir);
  for (const item of resolvedEdits) {
    const safePath = assertSafeSnapshotFilePath(item.edit.path);
    if (isStrippedWorkspaceFile(safePath)) {
      throw new PatchProofError("PATCH_REJECTED", `cannot apply edit to ${safePath}`);
    }
    if (!item.integrityOk || item.afterContent === null) {
      throw new PatchProofError(
        "VERIFICATION_FAILED",
        item.error ?? `cannot apply unverified edit to ${safePath}`,
      );
    }

    // Verify no symlink exists along any parent directory or target file.
    const parts = safePath.split("/");
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      cur = join(cur, parts[i] as string);
      const st = await lstat(cur).catch(() => null);
      if (st && st.isSymbolicLink()) {
        throw new PatchProofError("UNSUPPORTED_REPO", `symlink encountered in workspace at ${safePath}`);
      }
      if (i === parts.length - 1 && st && !st.isFile()) {
        throw new PatchProofError("UNSUPPORTED_REPO", `non-regular file at ${safePath}`);
      }
    }

    const target = join(root, ...parts);
    await writeFile(target, item.afterContent, { encoding: "utf8" });
  }
}
