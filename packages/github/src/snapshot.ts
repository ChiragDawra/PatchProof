import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  canonicalJson,
  PatchProofError,
  throwIfAborted,
  type SnapshotRef,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { readTarGz } from "@patchproof/knowledge/tar";

/**
 * Snapshot layout (shared with the sandbox, work package P2):
 *   <SNAPSHOT_DIR>/<snapshotId>/<repository files>
 * sha256 = sha256(canonical_json([[path, sha256(content), executable], ...])), sorted by path.
 */
export function snapshotDigest(
  files: ReadonlyArray<{ path: string; data: Uint8Array; executable: boolean }>,
): string {
  const rows = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => [f.path, sha256Hex(f.data), f.executable]);
  return sha256Hex(canonicalJson(rows));
}

/** Extracts a GitHub tarball. Links and special files reject the whole snapshot. */
export async function writeSnapshot(
  archive: Uint8Array,
  target: { rootDir: string; repoId: string; baseSha: string },
  signal: AbortSignal,
): Promise<SnapshotRef> {
  const entries = readTarGz(archive);
  const bad = entries.find((e) => e.type !== "file" && e.type !== "directory");
  if (bad) {
    throw new PatchProofError(
      "UNSUPPORTED_REPO",
      `repository contains a ${bad.type}, which snapshots do not allow`,
    );
  }
  const files = entries.filter((e) => e.type === "file");
  if (files.some((f) => f.path === ".git" || f.path.startsWith(".git/"))) {
    throw new PatchProofError("UNSUPPORTED_REPO", "archive contains a .git directory");
  }
  const sha256 = snapshotDigest(files);
  const snapshotId = `gh-${target.baseSha.slice(0, 12)}-${sha256.slice(0, 12)}`;
  const finalDir = join(target.rootDir, snapshotId);

  // Always rewrite: a directory left on disk is not trusted to still match the digest.
  const staging = join(target.rootDir, `.staging-${randomUUID()}`);
  try {
    await mkdir(staging, { recursive: true });
    for (const file of files) {
      throwIfAborted(signal, "snapshot extraction");
      const path = join(staging, ...file.path.split("/"));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.data, { flag: "wx", mode: file.executable ? 0o755 : 0o644 });
    }
    if (existsSync(finalDir)) await rm(finalDir, { recursive: true, force: true });
    await rename(staging, finalDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return { repoId: target.repoId, baseSha: target.baseSha, snapshotId, sha256 };
}
