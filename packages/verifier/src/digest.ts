import { isSafeRelativePath } from "@patchproof/contracts";
import type { CandidatePatch, ErrorCode, FileEdit, GateResult } from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";

/** Protected globs per docs/API_CONTRACTS.md section 6. */
export const PROTECTED_GLOBS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/__mocks__/**",
  "**/vitest.config.*",
  "**/jest.config.*",
  "**/vite.config.*",
  "**/setupTests.*",
  "**/tsconfig*.json",
  "**/.babelrc*",
  "**/babel.config.*",
  "**/.swcrc",
  "**/package.json",
  "**/package-lock.json",
  "**/.npmrc",
  "**/.yarnrc*",
  ".nvmrc",
  ".node-version",
  ".github/**",
  ".git/**",
  "node_modules/**",
  "**/Dockerfile*",
  "**/docker-compose*",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/secrets*",
  "SECURITY.md",
  "CODEOWNERS",
  ".github/CODEOWNERS",
];

function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? "";
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          source += "(?:.*/)?";
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (c === "?") {
      source += "[^/]";
    } else {
      source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

const PROTECTED_PATTERNS: readonly RegExp[] = PROTECTED_GLOBS.map(globToRegExp);
const BUMP_ALLOWED_PATHS = new Set(["package.json", "package-lock.json"]);

/** Returns true if a normalized POSIX path matches any protected glob. */
export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATTERNS.some((pattern) => pattern.test(path));
}

/** List all protected paths present in a snapshot file list. */
export function collectProtectedPaths(snapshotPaths: readonly string[]): string[] {
  return snapshotPaths
    .filter((p) => isSafeRelativePath(p) && isProtectedPath(p))
    .sort();
}

/**
 * Compute PROTECTED_FILES_UNCHANGED from the CandidatePatch edits alone (never the workspace).
 * `dependency_bump` edits may only touch `package.json` and `package-lock.json`;
 * `repair_agent` edits must never touch any protected path.
 */
export function evaluateProtectedFilesUnchanged(candidate: CandidatePatch): GateResult {
  const start = Date.now();
  const violations: Array<{ path: string; origin: string; reason: string }> = [];

  for (const edit of candidate.edits) {
    if (!isSafeRelativePath(edit.path)) {
      violations.push({ path: edit.path, origin: edit.origin, reason: "unsafe relative path" });
      continue;
    }
    if (edit.origin === "dependency_bump") {
      if (!BUMP_ALLOWED_PATHS.has(edit.path)) {
        violations.push({
          path: edit.path,
          origin: edit.origin,
          reason: "dependency_bump may only edit package.json and package-lock.json",
        });
      }
      continue;
    }
    if (isProtectedPath(edit.path)) {
      violations.push({
        path: edit.path,
        origin: edit.origin,
        reason: "edit touches a protected path",
      });
    }
  }

  if (violations.length > 0) {
    return {
      name: "PROTECTED_FILES_UNCHANGED",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "PATCH_REJECTED",
      summary: `patch modifies ${violations.length} protected or disallowed path(s)`,
      evidence: { violations: violations.slice(0, 20) },
    };
  }

  return {
    name: "PROTECTED_FILES_UNCHANGED",
    status: "PASS",
    durationMs: Math.max(0, Date.now() - start),
    summary: `no protected files modified across ${candidate.edits.length} edit(s)`,
    evidence: { editCount: candidate.edits.length },
  };
}

export interface SnapshotFileRecord {
  readonly content: string | Uint8Array;
  readonly sha256?: string;
  readonly regularFile?: boolean;
}

export type SnapshotFileSource =
  | ReadonlyMap<string, SnapshotFileRecord | string | Uint8Array>
  | Readonly<Record<string, SnapshotFileRecord | string | Uint8Array>>
  | ((path: string) => SnapshotFileRecord | string | Uint8Array | null);

export type EditContentSource =
  | ReadonlyMap<string, string | Uint8Array>
  | Readonly<Record<string, string | Uint8Array>>
  | ((edit: FileEdit) => string | Uint8Array | null);

export interface ReconstructAndVerifyInput {
  readonly snapshotFiles: SnapshotFileSource;
  readonly candidate: CandidatePatch;
  readonly contentForEdit: EditContentSource;
  readonly expectedBaseSha?: string;
}

export interface ReconstructAndVerifyResult {
  readonly valid: boolean;
  readonly missingContent: boolean;
  readonly recomputedDigest: string;
  readonly reconstructedFiles: Map<string, Uint8Array>;
  readonly violations: string[];
  readonly digestGate: GateResult;
  readonly protectedFilesGate: GateResult;
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? Buffer.from(content, "utf8") : content;
}

function normalizeSnapshotRecord(
  entry: SnapshotFileRecord | string | Uint8Array | null | undefined,
): SnapshotFileRecord | null {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === "string" || entry instanceof Uint8Array) {
    return { content: entry, regularFile: true };
  }
  return entry;
}

function lookupSnapshotFile(source: SnapshotFileSource, path: string): SnapshotFileRecord | null {
  if (typeof source === "function") return normalizeSnapshotRecord(source(path));
  if (source instanceof Map) return normalizeSnapshotRecord(source.get(path));
  return normalizeSnapshotRecord((source as Readonly<Record<string, SnapshotFileRecord | string | Uint8Array>>)[path]);
}

function lookupEditContent(source: EditContentSource, edit: FileEdit): string | Uint8Array | null {
  if (typeof source === "function") return source(edit);
  if (source instanceof Map) {
    return source.get(edit.content.sha256) ?? source.get(edit.path) ?? null;
  }
  const rec = source as Readonly<Record<string, string | Uint8Array>>;
  return rec[edit.content.sha256] ?? rec[edit.path] ?? null;
}

/**
 * Reconstruct candidate files from immutable snapshot + edits, verify safe relative paths,
 * regular files, beforeSha256, afterSha256, afterGitBlobSha, and recompute CandidatePatch.digest.
 * Also computes CANDIDATE_DIGEST_MATCH and PROTECTED_FILES_UNCHANGED gates.
 */
export function reconstructAndVerifyDigest(
  input: ReconstructAndVerifyInput,
): ReconstructAndVerifyResult {
  const start = Date.now();
  const { candidate, snapshotFiles, contentForEdit, expectedBaseSha } = input;
  const protectedFilesGate = evaluateProtectedFilesUnchanged(candidate);
  const violations: string[] = [];
  let missingContent = false;
  let hasUnsafePathOrSymlink = false;

  if (expectedBaseSha !== undefined && candidate.baseSha !== expectedBaseSha) {
    violations.push(`candidate baseSha ${candidate.baseSha} does not match expected ${expectedBaseSha}`);
  }
  if (candidate.edits.length === 0) {
    violations.push("candidate contains zero edits");
  }

  const reconstructedFiles = new Map<string, Uint8Array>();
  if (snapshotFiles instanceof Map) {
    for (const [path, entry] of snapshotFiles.entries()) {
      const rec = normalizeSnapshotRecord(entry);
      if (rec && rec.regularFile !== false && isSafeRelativePath(path)) {
        reconstructedFiles.set(path, toBytes(rec.content));
      }
    }
  } else if (typeof snapshotFiles !== "function") {
    for (const [path, entry] of Object.entries(snapshotFiles)) {
      const rec = normalizeSnapshotRecord(entry);
      if (rec && rec.regularFile !== false && isSafeRelativePath(path)) {
        reconstructedFiles.set(path, toBytes(rec.content));
      }
    }
  }

  const seenPaths = new Set<string>();
  for (const edit of candidate.edits) {
    if (!isSafeRelativePath(edit.path)) {
      violations.push(`unsafe edit path "${edit.path}"`);
      hasUnsafePathOrSymlink = true;
      continue;
    }
    if (seenPaths.has(edit.path)) {
      violations.push(`duplicate edit path "${edit.path}"`);
      continue;
    }
    seenPaths.add(edit.path);

    if (edit.operation !== "replace") {
      violations.push(`unsupported edit operation on "${edit.path}"`);
      continue;
    }

    const baseEntry = lookupSnapshotFile(snapshotFiles, edit.path);
    if (!baseEntry) {
      violations.push(`missing base snapshot file "${edit.path}"`);
      continue;
    }
    if (baseEntry.regularFile === false) {
      violations.push(`base path "${edit.path}" is not a regular file`);
      hasUnsafePathOrSymlink = true;
      continue;
    }

    const actualBeforeSha = baseEntry.sha256 ?? sha256Hex(toBytes(baseEntry.content));
    if (actualBeforeSha !== edit.beforeSha256) {
      violations.push(`beforeSha256 mismatch on "${edit.path}"`);
    }

    const afterRaw = lookupEditContent(contentForEdit, edit);
    if (afterRaw === null || afterRaw === undefined) {
      missingContent = true;
      violations.push(`missing edited content for "${edit.path}"`);
      continue;
    }

    const afterBytes = toBytes(afterRaw);
    const actualAfterSha = sha256Hex(afterBytes);
    const actualBlobSha = gitBlobSha(afterBytes);
    if (actualAfterSha !== edit.afterSha256 || edit.content.sha256 !== actualAfterSha) {
      violations.push(`afterSha256 mismatch on "${edit.path}"`);
    }
    if (afterBytes.byteLength !== edit.content.sizeBytes) {
      violations.push(`sizeBytes mismatch on "${edit.path}"`);
    }
    if (actualBlobSha !== edit.afterGitBlobSha) {
      violations.push(`afterGitBlobSha mismatch on "${edit.path}"`);
    }

    reconstructedFiles.set(edit.path, afterBytes);
  }

  const recomputedDigest = computeCandidateDigest(candidate.baseSha, candidate.edits);
  if (recomputedDigest !== candidate.digest) {
    violations.push("recomputed candidate digest does not match CandidatePatch.digest");
  }

  let digestGate: GateResult;
  const durationMs = Math.max(0, Date.now() - start);
  if (missingContent && violations.length === seenPaths.size) {
    // Only content unavailability prevented full verification; fail closed as UNKNOWN.
    digestGate = {
      name: "CANDIDATE_DIGEST_MATCH",
      status: "UNKNOWN",
      durationMs,
      reasonCode: "VERIFICATION_FAILED",
      summary: "candidate edit content unavailable for digest verification",
      evidence: { recomputedDigest, recordedDigest: candidate.digest, violations: violations.slice(0, 20) },
    };
  } else if (missingContent) {
    digestGate = {
      name: "CANDIDATE_DIGEST_MATCH",
      status: violations.some((v) => !v.startsWith("missing edited content")) ? "FAIL" : "UNKNOWN",
      durationMs,
      reasonCode: "VERIFICATION_FAILED",
      summary: violations[0] ?? "candidate digest verification incomplete",
      evidence: { recomputedDigest, recordedDigest: candidate.digest, violations: violations.slice(0, 20) },
    };
  } else if (violations.length > 0) {
    const reasonCode: ErrorCode = hasUnsafePathOrSymlink ? "PATCH_REJECTED" : "VERIFICATION_FAILED";
    digestGate = {
      name: "CANDIDATE_DIGEST_MATCH",
      status: "FAIL",
      durationMs,
      reasonCode,
      summary: `candidate digest verification failed (${violations.length} violation(s))`,
      evidence: { recomputedDigest, recordedDigest: candidate.digest, violations: violations.slice(0, 20) },
    };
  } else {
    digestGate = {
      name: "CANDIDATE_DIGEST_MATCH",
      status: "PASS",
      durationMs,
      summary: `candidate digest matched (${candidate.edits.length} edit(s))`,
      evidence: { digest: recomputedDigest, editCount: candidate.edits.length },
    };
  }

  return {
    valid: digestGate.status === "PASS",
    missingContent,
    recomputedDigest,
    reconstructedFiles,
    violations,
    digestGate,
    protectedFilesGate,
  };
}
