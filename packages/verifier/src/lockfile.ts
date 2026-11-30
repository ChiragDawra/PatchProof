import { canonicalJson } from "@patchproof/contracts";
import type { DependencyChange, GateResult } from "@patchproof/contracts";

export interface LockfilePackageEntry {
  readonly name?: string;
  readonly version?: string;
  readonly resolved?: string;
  readonly integrity?: string;
  readonly link?: boolean;
  readonly inBundle?: boolean;
  readonly bundled?: boolean;
  readonly hasInstallScript?: boolean;
  readonly dev?: boolean;
  readonly optional?: boolean;
  readonly devOptional?: boolean;
  readonly peer?: boolean;
  readonly workspaces?: unknown;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly [key: string]: unknown;
}

export interface PackageLockV2V3 {
  readonly name?: string;
  readonly version?: string;
  readonly lockfileVersion: 2 | 3;
  readonly requires?: boolean;
  readonly packages: Record<string, LockfilePackageEntry>;
  readonly [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalStringMap(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  for (const v of Object.values(value)) {
    if (typeof v !== "string") return undefined;
  }
  return value as Record<string, string>;
}

function isValidStringMapOrUndefined(value: unknown): boolean {
  return value === undefined || parseOptionalStringMap(value) !== undefined;
}

function parseLockfilePackageEntry(raw: unknown): LockfilePackageEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.name !== undefined && typeof raw.name !== "string") return null;
  if (raw.version !== undefined && typeof raw.version !== "string") return null;
  if (raw.resolved !== undefined && typeof raw.resolved !== "string") return null;
  if (raw.integrity !== undefined && typeof raw.integrity !== "string") return null;
  if (raw.link !== undefined && typeof raw.link !== "boolean") return null;
  if (raw.inBundle !== undefined && typeof raw.inBundle !== "boolean") return null;
  if (raw.bundled !== undefined && typeof raw.bundled !== "boolean") return null;
  if (raw.hasInstallScript !== undefined && typeof raw.hasInstallScript !== "boolean") return null;
  if (raw.dev !== undefined && typeof raw.dev !== "boolean") return null;
  if (raw.optional !== undefined && typeof raw.optional !== "boolean") return null;
  if (raw.devOptional !== undefined && typeof raw.devOptional !== "boolean") return null;
  if (raw.peer !== undefined && typeof raw.peer !== "boolean") return null;
  if (
    !isValidStringMapOrUndefined(raw.dependencies) ||
    !isValidStringMapOrUndefined(raw.devDependencies) ||
    !isValidStringMapOrUndefined(raw.optionalDependencies) ||
    !isValidStringMapOrUndefined(raw.peerDependencies)
  ) {
    return null;
  }
  return raw as LockfilePackageEntry;
}

function parsePackageLockObject(raw: unknown): PackageLockV2V3 | null {
  if (!isRecord(raw)) return null;
  if (raw.name !== undefined && typeof raw.name !== "string") return null;
  if (raw.version !== undefined && typeof raw.version !== "string") return null;
  if (raw.lockfileVersion !== 2 && raw.lockfileVersion !== 3) return null;
  if (raw.requires !== undefined && typeof raw.requires !== "boolean") return null;
  if (!isRecord(raw.packages)) return null;

  const packages: Record<string, LockfilePackageEntry> = {};
  for (const [k, v] of Object.entries(raw.packages)) {
    const entry = parseLockfilePackageEntry(v);
    if (!entry) return null;
    packages[k] = entry;
  }
  return {
    ...(raw as Record<string, unknown>),
    lockfileVersion: raw.lockfileVersion,
    packages,
  } as PackageLockV2V3;
}

export interface LockfilePackageInstance {
  readonly lockfilePath: string;
  readonly installedAs: string;
  readonly name: string;
  readonly version: string;
  readonly resolved?: string;
  readonly integrity?: string;
  readonly link: boolean;
  readonly hasInstallScript: boolean;
  readonly entry: LockfilePackageEntry;
}

export interface ParsedLockfile {
  readonly raw: PackageLockV2V3;
  readonly root: LockfilePackageEntry;
  readonly instances: readonly LockfilePackageInstance[];
  readonly byPath: ReadonlyMap<string, LockfilePackageInstance>;
  readonly invalidPaths: readonly string[];
}

export type ParseLockfileResult =
  | { ok: true; lockfile: ParsedLockfile }
  | { ok: false; reasonCode: "LOCKFILE_UNSAFE" | "UNSUPPORTED_REPO"; reason: string };

const VALID_LOCKFILE_PATH_RE =
  /^(?:node_modules\/(?:@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-~][a-z0-9-._~]*|[a-z0-9-~][a-z0-9-._~]*)\/)*node_modules\/(@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-~][a-z0-9-._~]*|[a-z0-9-~][a-z0-9-._~]*)$/;

const SRI_INTEGRITY_RE = /^(?:sha512|sha384|sha256|sha1)-[A-Za-z0-9+/]+=*$/;
const UNSAFE_PROTOCOL_RE = /^(?:git(?:\+(?:ssh|https?|file))?:|github:|gitlab:|bitbucket:|file:|link:|http:|workspace:)/i;
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

/** Extract the installed package name from the trailing node_modules/ segment, or null if invalid. */
export function extractPackageNameFromLockfilePath(lockfilePath: string): string | null {
  if (lockfilePath.includes("\\") || lockfilePath.includes("\0")) return null;
  const match = VALID_LOCKFILE_PATH_RE.exec(lockfilePath);
  return match?.[1] ?? null;
}

/** Parse and structurally validate a package-lock.json v2 or v3 payload. */
export function parseLockfile(input: string | unknown): ParseLockfileResult {
  let rawObj: unknown = input;
  if (typeof input === "string") {
    try {
      rawObj = JSON.parse(input) as unknown;
    } catch {
      return { ok: false, reasonCode: "LOCKFILE_UNSAFE", reason: "package-lock.json is not valid JSON" };
    }
  }

  const parsedData = parsePackageLockObject(rawObj);
  if (!parsedData) {
    return {
      ok: false,
      reasonCode: "UNSUPPORTED_REPO",
      reason: "package-lock.json must be lockfileVersion 2 or 3 with a packages map",
    };
  }

  const root = parsedData.packages[""] ?? {};
  const instances: LockfilePackageInstance[] = [];
  const byPath = new Map<string, LockfilePackageInstance>();
  const invalidPaths: string[] = [];

  for (const [lockfilePath, entry] of Object.entries(parsedData.packages)) {
    if (lockfilePath === "") continue;
    const installedAs = extractPackageNameFromLockfilePath(lockfilePath);
    if (!installedAs) {
      invalidPaths.push(lockfilePath);
      continue;
    }
    const name = entry.name ?? installedAs;
    const instance: LockfilePackageInstance = {
      lockfilePath,
      installedAs,
      name,
      version: entry.version ?? "",
      ...(entry.resolved !== undefined ? { resolved: entry.resolved } : {}),
      ...(entry.integrity !== undefined ? { integrity: entry.integrity } : {}),
      link: entry.link === true,
      hasInstallScript: entry.hasInstallScript === true,
      entry,
    };
    instances.push(instance);
    byPath.set(lockfilePath, instance);
  }

  return {
    ok: true,
    lockfile: {
      raw: parsedData,
      root,
      instances,
      byPath,
      invalidPaths,
    },
  };
}

/** Return all package instances in the lockfile matching `packageName` at any nesting depth. */
export function findPackageInstances(
  lockfile: ParsedLockfile,
  packageName: string,
): readonly LockfilePackageInstance[] {
  return lockfile.instances.filter((inst) => inst.name === packageName);
}

function isAllowedRegistryUrl(resolved: string): boolean {
  if (UNSAFE_PROTOCOL_RE.test(resolved)) return false;
  try {
    const url = new URL(resolved);
    return (
      url.protocol === "https:" &&
      url.hostname === "registry.npmjs.org" &&
      url.username === "" &&
      url.password === "" &&
      url.href.startsWith("https://registry.npmjs.org/")
    );
  } catch {
    return false;
  }
}

export interface LockfileHygieneViolation {
  readonly lockfilePath: string;
  readonly packageName: string;
  readonly reasonCode: "LOCKFILE_UNSAFE" | "INSTALL_SCRIPT_REQUIRED";
  readonly detail: string;
}

/**
 * Evaluate LOCKFILE_HYGIENE per API_CONTRACTS §2:
 * Every package entry must have `resolved` under https://registry.npmjs.org/ and a valid `integrity`;
 * no git/file/link entries; no `hasInstallScript` outside `allowlist`.
 */
export function evaluateLockfileHygiene(
  lockInput: ParsedLockfile | string | unknown,
  allowlist: readonly string[] = [],
): GateResult {
  const start = Date.now();
  const parsed = isParsedLockfile(lockInput) ? { ok: true as const, lockfile: lockInput } : parseLockfile(lockInput);
  if (!parsed.ok) {
    return {
      name: "LOCKFILE_HYGIENE",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "LOCKFILE_UNSAFE",
      summary: parsed.reason,
      evidence: { error: parsed.reason },
    };
  }

  const lock = parsed.lockfile;
  const allowedScripts = new Set(allowlist);
  const violations: LockfileHygieneViolation[] = [];

  if (lock.root.workspaces !== undefined) {
    violations.push({
      lockfilePath: "",
      packageName: lock.root.name ?? "root",
      reasonCode: "LOCKFILE_UNSAFE",
      detail: "workspaces are not supported",
    });
  }
  if (lock.root.link === true) {
    violations.push({
      lockfilePath: "",
      packageName: lock.root.name ?? "root",
      reasonCode: "LOCKFILE_UNSAFE",
      detail: "root lockfile entry must not be a link",
    });
  }
  if (lock.root.hasInstallScript === true) {
    violations.push({
      lockfilePath: "",
      packageName: lock.root.name ?? "root",
      reasonCode: "INSTALL_SCRIPT_REQUIRED",
      detail: "root package declares an install script",
    });
  }

  for (const invalidPath of lock.invalidPaths) {
    violations.push({
      lockfilePath: invalidPath,
      packageName: invalidPath,
      reasonCode: "LOCKFILE_UNSAFE",
      detail: "non-node_modules or unsafe lockfile path",
    });
  }

  for (const inst of lock.instances) {
    if (inst.link) {
      violations.push({
        lockfilePath: inst.lockfilePath,
        packageName: inst.name,
        reasonCode: "LOCKFILE_UNSAFE",
        detail: "symlink/link entry is forbidden",
      });
      continue;
    }
    if (inst.version === "" || UNSAFE_PROTOCOL_RE.test(inst.version)) {
      violations.push({
        lockfilePath: inst.lockfilePath,
        packageName: inst.name,
        reasonCode: "LOCKFILE_UNSAFE",
        detail: "missing or non-registry dependency version",
      });
      continue;
    }
    if (!inst.resolved || !isAllowedRegistryUrl(inst.resolved)) {
      violations.push({
        lockfilePath: inst.lockfilePath,
        packageName: inst.name,
        reasonCode: "LOCKFILE_UNSAFE",
        detail: "resolved URL must use https://registry.npmjs.org/",
      });
    }
    if (!inst.integrity || !SRI_INTEGRITY_RE.test(inst.integrity)) {
      violations.push({
        lockfilePath: inst.lockfilePath,
        packageName: inst.name,
        reasonCode: "LOCKFILE_UNSAFE",
        detail: "missing or invalid SRI integrity hash",
      });
    }
    if (inst.hasInstallScript && !allowedScripts.has(inst.name)) {
      violations.push({
        lockfilePath: inst.lockfilePath,
        packageName: inst.name,
        reasonCode: "INSTALL_SCRIPT_REQUIRED",
        detail: `package "${inst.name}" has install script outside allowlist`,
      });
    }
  }

  if (violations.length > 0) {
    const unsafe = violations.filter((v) => v.reasonCode === "LOCKFILE_UNSAFE");
    const reasonCode = unsafe.length > 0 ? "LOCKFILE_UNSAFE" : "INSTALL_SCRIPT_REQUIRED";
    const summary =
      reasonCode === "LOCKFILE_UNSAFE"
        ? `lockfile hygiene failed (${unsafe.length} unsafe entry violation(s))`
        : `install script required outside allowlist (${violations.length} package(s))`;
    return {
      name: "LOCKFILE_HYGIENE",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode,
      summary,
      evidence: {
        checkedPackages: lock.instances.length,
        violations: violations.slice(0, 50),
      },
    };
  }

  return {
    name: "LOCKFILE_HYGIENE",
    status: "PASS",
    durationMs: Math.max(0, Date.now() - start),
    summary: `lockfile hygiene passed (${lock.instances.length} package(s) verified)`,
    evidence: { checkedPackages: lock.instances.length },
  };
}

/** Resolve a dependency name from `fromLockfilePath` using npm ancestor node_modules hoisting. */
export function resolveDependencyInLockfile(
  lockfile: ParsedLockfile,
  fromLockfilePath: string,
  depName: string,
): string | null {
  let scope = fromLockfilePath;
  while (true) {
    const candidate = scope === "" ? `node_modules/${depName}` : `${scope}/node_modules/${depName}`;
    if (lockfile.byPath.has(candidate)) return candidate;
    if (scope === "") return null;
    const idx = scope.lastIndexOf("/node_modules/");
    scope = idx === -1 ? "" : scope.slice(0, idx);
  }
}

/**
 * Compute all lockfilePaths in `targetPackage` and its transitive dependency closure
 * (including nested instances of `targetPackage` and all reachable dependencies).
 */
export function computeTargetClosure(lockfile: ParsedLockfile, targetPackage: string): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const inst of findPackageInstances(lockfile, targetPackage)) {
    if (!visited.has(inst.lockfilePath)) {
      visited.add(inst.lockfilePath);
      queue.push(inst.lockfilePath);
    }
  }

  while (queue.length > 0) {
    const currentPath = queue.shift();
    if (currentPath === undefined) break;
    const inst = lockfile.byPath.get(currentPath);
    if (!inst) continue;

    const deps = new Set<string>([
      ...Object.keys(inst.entry.dependencies ?? {}),
      ...Object.keys(inst.entry.optionalDependencies ?? {}),
      ...Object.keys(inst.entry.peerDependencies ?? {}),
    ]);

    for (const depName of deps) {
      const resolvedPath = resolveDependencyInLockfile(lockfile, currentPath, depName);
      if (resolvedPath !== null && !visited.has(resolvedPath)) {
        visited.add(resolvedPath);
        queue.push(resolvedPath);
      }
    }
  }

  return visited;
}

/** Structural lockfile diff returning DependencyChange[] annotated with `inTargetClosure`. */
export function diffLockfiles(
  baselineLock: ParsedLockfile,
  candidateLock: ParsedLockfile,
  targetPackage: string,
): DependencyChange[] {
  const baselineClosure = computeTargetClosure(baselineLock, targetPackage);
  const candidateClosure = computeTargetClosure(candidateLock, targetPackage);
  const allPaths = [...new Set([...baselineLock.byPath.keys(), ...candidateLock.byPath.keys()])].sort();

  const changes: DependencyChange[] = [];
  for (const lockfilePath of allPaths) {
    const b = baselineLock.byPath.get(lockfilePath);
    const c = candidateLock.byPath.get(lockfilePath);
    const inTargetClosure = baselineClosure.has(lockfilePath) || candidateClosure.has(lockfilePath);

    if (!b && c) {
      changes.push({
        lockfilePath,
        name: c.name,
        from: null,
        to: c.version || null,
        kind: "added",
        inTargetClosure,
      });
    } else if (b && !c) {
      changes.push({
        lockfilePath,
        name: b.name,
        from: b.version || null,
        to: null,
        kind: "removed",
        inTargetClosure,
      });
    } else if (b && c && b.version !== c.version) {
      changes.push({
        lockfilePath,
        name: c.name,
        from: b.version || null,
        to: c.version || null,
        kind: "changed",
        inTargetClosure,
      });
    }
  }

  return changes;
}

function checkRootLockfileScope(
  baselineRoot: LockfilePackageEntry,
  candidateRoot: LockfilePackageEntry,
  targetPackage: string,
): string | null {
  for (const key of new Set([...Object.keys(baselineRoot), ...Object.keys(candidateRoot)])) {
    if ((DEP_SECTIONS as readonly string[]).includes(key)) continue;
    const bVal = (baselineRoot as Record<string, unknown>)[key];
    const cVal = (candidateRoot as Record<string, unknown>)[key];
    if (!sameJsonValue(bVal, cVal)) {
      return `root lockfile field "${key}" changed outside target spec`;
    }
  }

  for (const section of DEP_SECTIONS) {
    const bSec = baselineRoot[section];
    const cSec = candidateRoot[section];
    if ((bSec === undefined) !== (cSec === undefined)) {
      return `root lockfile section "${section}" was added or removed`;
    }
    if (!bSec || !cSec) continue;
    for (const dep of new Set([...Object.keys(bSec), ...Object.keys(cSec)])) {
      if (dep === targetPackage && dep in bSec && dep in cSec) continue;
      if (bSec[dep] !== cSec[dep]) {
        return `root lockfile dependency "${dep}" in ${section} changed`;
      }
    }
  }

  return null;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * Evaluate LOCKFILE_SCOPE per API_CONTRACTS §2:
 * Root "" only changes target spec; only target package and its dependency closure change.
 */
export function evaluateLockfileScope(
  baselineInput: ParsedLockfile | string | unknown,
  candidateInput: ParsedLockfile | string | unknown,
  targetPackage: string,
): { gate: GateResult; changes: DependencyChange[] } {
  const start = Date.now();
  const baseParsed = isParsedLockfile(baselineInput)
    ? { ok: true as const, lockfile: baselineInput }
    : parseLockfile(baselineInput);
  const candParsed = isParsedLockfile(candidateInput)
    ? { ok: true as const, lockfile: candidateInput }
    : parseLockfile(candidateInput);

  if (!baseParsed.ok || !candParsed.ok) {
    return {
      gate: {
        name: "LOCKFILE_SCOPE",
        status: "FAIL",
        durationMs: Math.max(0, Date.now() - start),
        reasonCode: "LOCKFILE_OUT_OF_SCOPE",
        summary: "cannot compute lockfile scope: invalid v2/v3 lockfile",
        evidence: {
          baselineOk: baseParsed.ok,
          candidateOk: candParsed.ok,
        },
      },
      changes: [],
    };
  }

  const baseline = baseParsed.lockfile;
  const candidate = candParsed.lockfile;
  const changes = diffLockfiles(baseline, candidate, targetPackage);
  const violations: string[] = [];

  if (baseline.raw.name !== candidate.raw.name || baseline.raw.version !== candidate.raw.version) {
    violations.push("top-level lockfile name or version changed");
  }
  if (candidate.invalidPaths.length > 0) {
    violations.push(`candidate contains invalid lockfile paths: ${candidate.invalidPaths.slice(0, 5).join(", ")}`);
  }

  const rootError = checkRootLockfileScope(baseline.root, candidate.root, targetPackage);
  if (rootError) violations.push(rootError);

  const baselineClosure = computeTargetClosure(baseline, targetPackage);
  const candidateClosure = computeTargetClosure(candidate, targetPackage);
  const allowedPaths = new Set([...baselineClosure, ...candidateClosure]);

  const outOfScopePaths = new Set<string>();
  for (const change of changes) {
    if (!change.inTargetClosure) {
      outOfScopePaths.add(change.lockfilePath);
    }
  }

  // Also catch structural tampering outside target closure even when `version` remained identical.
  for (const lockfilePath of new Set([...baseline.byPath.keys(), ...candidate.byPath.keys()])) {
    if (allowedPaths.has(lockfilePath)) continue;
    const b = baseline.byPath.get(lockfilePath)?.entry;
    const c = candidate.byPath.get(lockfilePath)?.entry;
    if (!b || !c || canonicalJson(b) !== canonicalJson(c)) {
      outOfScopePaths.add(lockfilePath);
    }
  }

  if (outOfScopePaths.size > 0) {
    violations.push(
      `entries changed outside target closure: ${[...outOfScopePaths].sort().slice(0, 10).join(", ")}`,
    );
  }

  if (violations.length > 0) {
    return {
      gate: {
        name: "LOCKFILE_SCOPE",
        status: "FAIL",
        durationMs: Math.max(0, Date.now() - start),
        reasonCode: "LOCKFILE_OUT_OF_SCOPE",
        summary: `lockfile changes exceeded target closure (${violations.length} violation(s))`,
        evidence: {
          violations: violations.slice(0, 20),
          outOfScopePaths: [...outOfScopePaths].sort().slice(0, 20),
          changeCount: changes.length,
        },
      },
      changes,
    };
  }

  return {
    gate: {
      name: "LOCKFILE_SCOPE",
      status: "PASS",
      durationMs: Math.max(0, Date.now() - start),
      summary: `lockfile changes confined to target closure (${changes.length} change(s))`,
      evidence: {
        changeCount: changes.length,
        closureSize: allowedPaths.size,
      },
    },
    changes,
  };
}

function isParsedLockfile(value: unknown): value is ParsedLockfile {
  return (
    typeof value === "object" &&
    value !== null &&
    "instances" in value &&
    "byPath" in value &&
    "raw" in value
  );
}
