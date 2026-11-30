import {
  canonicalJson,
  gatesForPhase,
  isSafeRelativePath,
  OsvVulnSchema,
  PatchProofError,
} from "@patchproof/contracts";
import type {
  BaselineReport,
  CandidatePatch,
  DependencyChange,
  Diagnostic,
  EnvFingerprint,
  ErrorCode,
  GateName,
  GateResult,
  GateStatus,
  NormalizedAlert,
  OsvVuln,
  RunContext,
  ScanFinding,
  TestCase,
  TestProfile,
  TestRunResult,
  VerificationReport,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import type { CommandExecutionResult } from "./docker-launcher";
import { detectTestProfile, type TestProfileDetection } from "./profiles";
import type { ResolvedCandidateEdit } from "./workspace";

export type OsvMode = "auto" | "live" | "cassette";

export interface OsvCassetteBundle {
  readonly vulns?: readonly OsvVuln[];
  readonly recordedAt?: string;
  readonly sha256?: string;
  readonly error?: { readonly status?: number; readonly message: string };
}

export interface EvaluatorEnvInfo {
  readonly patchproofCommit: string;
  readonly workerImageDigest: string;
  readonly nodeVersion: string;
  readonly npmVersion: string;
  readonly registryFetchedAt: string;
}

export interface BaselineEvaluationInput {
  readonly ctx: RunContext;
  readonly manifestText: string | null;
  readonly lockfileText: string | null;
  readonly repoFiles: readonly string[];
  readonly installScriptAllowlist: readonly string[];
  readonly testProfile: TestProfile | null;
  readonly testProfileError?: {
    readonly reasonCode: "NO_TESTS" | "UNSUPPORTED_TEST_PROFILE";
    readonly detail: string;
  };
  readonly installResult?: CommandExecutionResult;
  readonly buildResults: ReadonlyArray<{
    readonly profileId: string;
    readonly result: CommandExecutionResult;
  }>;
  readonly testRuns: ReadonlyArray<{
    readonly result: CommandExecutionResult;
    readonly reporterContent: string | null;
  }>;
  readonly osvMode: OsvMode;
  readonly osvCassette?: OsvCassetteBundle;
  readonly knownSecrets: readonly string[];
  readonly env: EvaluatorEnvInfo;
  readonly fetchFn?: typeof fetch;
}

export interface CandidateEvaluationInput {
  readonly ctx: RunContext;
  readonly candidate: CandidatePatch;
  readonly baseline: BaselineReport;
  readonly baselineManifestText: string;
  readonly baselineLockfileText: string;
  readonly candidateManifestText: string | null;
  readonly candidateLockfileText: string | null;
  readonly digestMatched: boolean;
  readonly digestDetail: string;
  readonly resolvedEdits: readonly ResolvedCandidateEdit[];
  readonly installScriptAllowlist: readonly string[];
  readonly testProfile: TestProfile | null;
  readonly installResult?: CommandExecutionResult;
  readonly buildResults: ReadonlyArray<{
    readonly profileId: string;
    readonly result: CommandExecutionResult;
  }>;
  readonly testRun?: {
    readonly result: CommandExecutionResult;
    readonly reporterContent: string | null;
  };
  readonly coverageFiles: ReadonlyArray<{
    readonly path: string;
    readonly content: string;
  }>;
  readonly osvMode: OsvMode;
  readonly osvCassette?: OsvCassetteBundle;
  readonly knownSecrets: readonly string[];
  readonly env: EvaluatorEnvInfo;
  readonly fetchFn?: typeof fetch;
}

/**
 * Decoupled evaluator interface so `@patchproof/verifier` can be injected or bound as default
 * without creating circular or rigid coupling during parallel development.
 */
export interface SandboxEvaluator {
  detectTestProfile(manifestJson: string, repoFiles: readonly string[]): TestProfileDetection;
  rewriteSpec(declaredSpec: string, toVersion: string): string;
  evaluateBaseline(
    input: BaselineEvaluationInput,
    signal: AbortSignal,
  ): Promise<BaselineReport>;
  evaluateCandidate(
    input: CandidateEvaluationInput,
    signal: AbortSignal,
  ): Promise<VerificationReport>;
}

export type VerifierHooks = SandboxEvaluator;

const PROTECTED_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/,
  /(?:^|\/)(?:test|tests|__tests__|__mocks__)\//,
  /(?:^|\/)(?:vitest|jest|vite|babel)\.config\.[^/]+$/,
  /(?:^|\/)setupTests\.[^/]+$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /(?:^|\/)\.babelrc[^/]*$/,
  /(?:^|\/)\.swcrc$/,
  /(?:^|\/)package\.json$/,
  /(?:^|\/)package-lock\.json$/,
  /(?:^|\/)\.npmrc$/,
  /(?:^|\/)\.yarnrc[^/]*$/,
  /^\.nvmrc$/,
  /^\.node-version$/,
  /^\.github\//,
  /^\.git\//,
  /^node_modules\//,
  /(?:^|\/)Dockerfile[^/]*$/,
  /(?:^|\/)docker-compose[^/]*$/,
  /(?:^|\/)\.env(?:\.[^/]*)?$/,
  /\.pem$/,
  /\.key$/,
  /(?:^|\/)secrets[^/]*$/,
  /^SECURITY\.md$/,
  /^CODEOWNERS$/,
];

const UNSUPPORTED_SPEC_RE =
  /^(?:git(?:\+ssh|\+https?|\+git)?:|github:|gist:|bitbucket:|gitlab:|file:|link:|workspace:|npm:|https?:\/\/|\*|latest$|next$|beta$|alpha$|canary$|x$)/i;

const SEMVER_CORE_RE =
  /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_CORE_RE.exec(raw.trim());
  if (!m) return null;
  const major = Number.parseInt(m[1] as string, 10);
  const minor = Number.parseInt(m[2] as string, 10);
  const patch = Number.parseInt(m[3] as string, 10);
  const pre = m[4] ? m[4].split(".") : [];
  return { major, minor, patch, prerelease: pre };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^[0-9]+$/.test(ai);
    const bNum = /^[0-9]+$/.test(bi);
    if (aNum && bNum) {
      const an = Number.parseInt(ai, 10);
      const bn = Number.parseInt(bi, 10);
      if (an !== bn) return an < bn ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function satisfiesSimpleRange(version: string, range: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const branches = range
    .split("||")
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
  if (branches.length === 0) return false;
  return branches.some((branch) => satisfiesAndBranch(parsed, branch));
}

function satisfiesAndBranch(ver: ParsedSemver, branch: string): boolean {
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(branch);
  if (hyphen) {
    const lo = parseSemver(hyphen[1] as string);
    const hi = parseSemver(hyphen[2] as string);
    if (!lo || !hi) return false;
    return compareSemver(ver, lo) >= 0 && compareSemver(ver, hi) <= 0;
  }

  const tokens = branch
    .replace(/,/g, " ")
    .replace(/(<=|>=|<|>|=|~|\^)\s+/g, "$1")
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (tokens.length === 0) return false;
  return tokens.every((tok) => satisfiesComparator(ver, tok));
}

function satisfiesComparator(ver: ParsedSemver, comp: string): boolean {
  if (comp === "*" || comp.toLowerCase() === "x") return ver.prerelease.length === 0;
  if (comp.startsWith("^")) {
    const base = parseSemver(comp.slice(1));
    if (!base) return false;
    if (ver.prerelease.length > 0 && !(ver.major === base.major && ver.minor === base.minor && ver.patch === base.patch)) {
      return false;
    }
    if (compareSemver(ver, base) < 0) return false;
    if (base.major > 0) return ver.major === base.major;
    if (base.minor > 0) return ver.major === 0 && ver.minor === base.minor;
    return ver.major === 0 && ver.minor === 0 && ver.patch === base.patch;
  }
  if (comp.startsWith("~")) {
    const base = parseSemver(comp.slice(1));
    if (!base) return false;
    if (ver.prerelease.length > 0 && !(ver.major === base.major && ver.minor === base.minor && ver.patch === base.patch)) {
      return false;
    }
    return compareSemver(ver, base) >= 0 && ver.major === base.major && ver.minor === base.minor;
  }
  const m = /^(<=|>=|<|>|=)?(.+)$/.exec(comp);
  if (!m) return false;
  const op = m[1] ?? "=";
  const target = parseSemver(m[2] as string);
  if (!target) return false;
  const cmp = compareSemver(ver, target);
  if (op === "<") return cmp < 0;
  if (op === "<=") return cmp <= 0;
  if (op === ">") return cmp > 0;
  if (op === ">=") return cmp >= 0;
  return cmp === 0;
}

export function isSupportedDeclaredSpec(spec: string): boolean {
  const trimmed = spec.trim();
  if (trimmed.length === 0 || UNSUPPORTED_SPEC_RE.test(trimmed)) return false;
  if (/^[\^~>=<]*v?[0-9]+\.[0-9]+\.[0-9]+/.test(trimmed)) return true;
  if (/^[~^]?[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) return true;
  return false;
}

export function rewriteSpecPreservingOperator(declaredSpec: string, toVersion: string): string {
  const trimmed = declaredSpec.trim();
  if (!isSupportedDeclaredSpec(trimmed)) {
    throw new PatchProofError("UNSUPPORTED_DEPENDENCY", `unsupported dependency spec: ${declaredSpec}`);
  }
  const ver = parseSemver(toVersion);
  if (!ver) {
    throw new PatchProofError("INVALID_INPUT", `invalid target version: ${toVersion}`);
  }
  if (trimmed.startsWith("^")) return `^${toVersion}`;
  if (trimmed.startsWith("~")) return `~${toVersion}`;
  if (trimmed.startsWith(">=")) {
    return trimmed.includes(" ") || trimmed.includes("<") ? `^${toVersion}` : `>=${toVersion}`;
  }
  if (trimmed.startsWith("=")) return `=${toVersion}`;
  if (/^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+].*)?$/.test(trimmed)) return toVersion;
  return `^${toVersion}`;
}

export function isProtectedRepoPath(relPath: string): boolean {
  return PROTECTED_PATTERNS.some((re) => re.test(relPath));
}

export interface LockfilePackageInstance {
  readonly lockfilePath: string;
  readonly name: string;
  readonly version: string | null;
  readonly resolved: string | null;
  readonly integrity: string | null;
  readonly link: boolean;
  readonly hasInstallScript: boolean;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly optionalDependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
}

export interface ParsedLockfile {
  readonly lockfileVersion: number;
  readonly root: Readonly<Record<string, unknown>> | null;
  readonly instances: readonly LockfilePackageInstance[];
  readonly byPath: ReadonlyMap<string, LockfilePackageInstance>;
}

export function parsePackageLock(lockfileText: string): ParsedLockfile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(lockfileText);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const lockfileVersion = raw.lockfileVersion;
  if (lockfileVersion !== 2 && lockfileVersion !== 3) return null;
  if (!isRecord(raw.packages)) return null;

  const rootRaw = raw.packages[""];
  const root = isRecord(rootRaw) ? rootRaw : null;
  const instances: LockfilePackageInstance[] = [];
  const byPath = new Map<string, LockfilePackageInstance>();

  for (const [lockPath, entry] of Object.entries(raw.packages)) {
    if (lockPath === "" || !isRecord(entry)) continue;
    const name =
      typeof entry.name === "string" && entry.name.length > 0
        ? entry.name
        : inferPackageNameFromLockPath(lockPath);
    if (!name) continue;
    const instance: LockfilePackageInstance = {
      lockfilePath: lockPath,
      name,
      version: typeof entry.version === "string" ? entry.version : null,
      resolved: typeof entry.resolved === "string" ? entry.resolved : null,
      integrity: typeof entry.integrity === "string" ? entry.integrity : null,
      link: entry.link === true,
      hasInstallScript: entry.hasInstallScript === true,
      dependencies: stringRecord(entry.dependencies),
      optionalDependencies: stringRecord(entry.optionalDependencies),
      devDependencies: stringRecord(entry.devDependencies),
      peerDependencies: stringRecord(entry.peerDependencies),
    };
    instances.push(instance);
    byPath.set(lockPath, instance);
  }

  return { lockfileVersion, root, instances, byPath };
}

function inferPackageNameFromLockPath(lockPath: string): string | null {
  const marker = "node_modules/";
  const idx = lockPath.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = lockPath.slice(idx + marker.length);
  return rest.length > 0 ? rest : null;
}

function stringRecord(val: unknown): Record<string, string> {
  if (!isRecord(val)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function evaluateLockfileHygiene(
  lock: ParsedLockfile,
  allowlist: readonly string[],
): { ok: true } | { ok: false; reasonCode: ErrorCode; summary: string; evidence: Record<string, unknown> } {
  const allowed = new Set(allowlist);
  const unsafeEntries: string[] = [];
  const installScriptBlocked: string[] = [];

  for (const inst of lock.instances) {
    if (inst.link) {
      unsafeEntries.push(`${inst.lockfilePath}: link entry is not allowed`);
      continue;
    }
    if (!inst.resolved || !inst.resolved.startsWith("https://registry.npmjs.org/")) {
      unsafeEntries.push(`${inst.lockfilePath}: resolved must use https://registry.npmjs.org/`);
    }
    if (!inst.integrity || inst.integrity.trim().length === 0) {
      unsafeEntries.push(`${inst.lockfilePath}: missing integrity`);
    }
    if (inst.hasInstallScript && !allowed.has(inst.name)) {
      installScriptBlocked.push(`${inst.name} (${inst.lockfilePath})`);
    }
  }

  if (unsafeEntries.length > 0) {
    return {
      ok: false,
      reasonCode: "LOCKFILE_UNSAFE",
      summary: `lockfile hygiene failed (${unsafeEntries.length} unsafe entry/entries)`,
      evidence: { unsafeEntries: unsafeEntries.slice(0, 20) },
    };
  }
  if (installScriptBlocked.length > 0) {
    return {
      ok: false,
      reasonCode: "INSTALL_SCRIPT_REQUIRED",
      summary: `install scripts blocked for ${installScriptBlocked[0]}`,
      evidence: { blockedPackages: installScriptBlocked.slice(0, 20) },
    };
  }
  return { ok: true };
}

export function computeTargetClosure(lock: ParsedLockfile, targetPkg: string): Set<string> {
  const closure = new Set<string>();
  const queue: string[] = [];

  for (const inst of lock.instances) {
    if (inst.name === targetPkg) {
      closure.add(inst.lockfilePath);
      queue.push(inst.lockfilePath);
    }
  }

  while (queue.length > 0) {
    const curPath = queue.shift() as string;
    const inst = lock.byPath.get(curPath);
    if (!inst) continue;
    const childNames = new Set([
      ...Object.keys(inst.dependencies),
      ...Object.keys(inst.optionalDependencies),
      ...Object.keys(inst.peerDependencies),
    ]);
    for (const depName of childNames) {
      const resolvedPath = resolveLockDepPath(lock, curPath, depName);
      if (resolvedPath && !closure.has(resolvedPath)) {
        closure.add(resolvedPath);
        queue.push(resolvedPath);
      }
    }
  }

  return closure;
}

function resolveLockDepPath(
  lock: ParsedLockfile,
  parentPath: string,
  depName: string,
): string | null {
  let cur = parentPath;
  while (cur.length > 0) {
    const candidate = `${cur}/node_modules/${depName}`;
    if (lock.byPath.has(candidate)) return candidate;
    const lastIdx = cur.lastIndexOf("/node_modules/");
    if (lastIdx === -1) break;
    cur = cur.slice(0, lastIdx);
  }
  const top = `node_modules/${depName}`;
  return lock.byPath.has(top) ? top : null;
}

export function diffLockfilesAndCheckScope(
  baselineLock: ParsedLockfile,
  candidateLock: ParsedLockfile,
  targetPackage: string,
): {
  readonly changes: DependencyChange[];
  readonly scopeValid: boolean;
  readonly detail: string;
} {
  const baseClosure = computeTargetClosure(baselineLock, targetPackage);
  const candClosure = computeTargetClosure(candidateLock, targetPackage);
  const allPaths = new Set([...baselineLock.byPath.keys(), ...candidateLock.byPath.keys()]);
  const changes: DependencyChange[] = [];
  const outOfScope: string[] = [];

  for (const lockPath of [...allPaths].sort()) {
    const b = baselineLock.byPath.get(lockPath);
    const c = candidateLock.byPath.get(lockPath);
    const inTargetClosure =
      (b?.name === targetPackage || c?.name === targetPackage) ||
      baseClosure.has(lockPath) ||
      candClosure.has(lockPath);

    if (!b && c) {
      changes.push({
        lockfilePath: lockPath,
        name: c.name,
        from: null,
        to: c.version,
        kind: "added",
        inTargetClosure,
      });
      if (!inTargetClosure) outOfScope.push(`added ${lockPath}`);
    } else if (b && !c) {
      changes.push({
        lockfilePath: lockPath,
        name: b.name,
        from: b.version,
        to: null,
        kind: "removed",
        inTargetClosure,
      });
      if (!inTargetClosure) outOfScope.push(`removed ${lockPath}`);
    } else if (b && c && (b.version !== c.version || b.resolved !== c.resolved || b.integrity !== c.integrity)) {
      changes.push({
        lockfilePath: lockPath,
        name: c.name,
        from: b.version,
        to: c.version,
        kind: "changed",
        inTargetClosure,
      });
      if (!inTargetClosure) outOfScope.push(`changed ${lockPath}`);
    }
  }

  const rootError = checkLockfileRootChange(baselineLock.root, candidateLock.root, targetPackage);
  if (rootError) outOfScope.push(rootError);

  return {
    changes,
    scopeValid: outOfScope.length === 0,
    detail:
      outOfScope.length === 0
        ? `all ${changes.length} lockfile change(s) within ${targetPackage} closure`
        : `lockfile changes outside target closure: ${outOfScope.slice(0, 10).join("; ")}`,
  };
}

function checkLockfileRootChange(
  beforeRoot: Readonly<Record<string, unknown>> | null,
  afterRoot: Readonly<Record<string, unknown>> | null,
  targetPackage: string,
): string | null {
  if (!beforeRoot || !afterRoot) return "missing root entry in lockfile";
  const sections = ["dependencies", "devDependencies", "optionalDependencies"];
  for (const key of new Set([...Object.keys(beforeRoot), ...Object.keys(afterRoot)])) {
    if (sections.includes(key)) continue;
    if (canonicalJson(beforeRoot[key] ?? null) !== canonicalJson(afterRoot[key] ?? null)) {
      return `root lockfile field "${key}" changed`;
    }
  }
  for (const section of sections) {
    const bSec = isRecord(beforeRoot[section]) ? beforeRoot[section] : undefined;
    const aSec = isRecord(afterRoot[section]) ? afterRoot[section] : undefined;
    if ((bSec === undefined) !== (aSec === undefined)) {
      return `root lockfile section "${section}" added or removed`;
    }
    if (!bSec || !aSec) continue;
    for (const dep of new Set([...Object.keys(bSec), ...Object.keys(aSec)])) {
      if (dep === targetPackage) continue;
      if (canonicalJson(bSec[dep] ?? null) !== canonicalJson(aSec[dep] ?? null)) {
        return `root lockfile dependency "${dep}" changed`;
      }
    }
  }
  return null;
}

export function isVersionAffectedByVuln(vuln: OsvVuln, pkg: string, version: string): boolean {
  const ver = parseSemver(version);
  for (const aff of vuln.affected) {
    if (aff.package.ecosystem !== "npm" || aff.package.name !== pkg) continue;
    if (aff.versions && aff.versions.includes(version)) return true;
    for (const range of aff.ranges ?? []) {
      if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") continue;
      if (!ver) continue;
      let active = false;
      for (const evt of range.events) {
        if (typeof evt.introduced === "string") {
          if (evt.introduced === "0") {
            active = true;
          } else {
            const intro = parseSemver(evt.introduced);
            if (intro && compareSemver(ver, intro) >= 0) active = true;
          }
        }
        if (typeof evt.fixed === "string") {
          const fixed = parseSemver(evt.fixed);
          if (fixed && compareSemver(ver, fixed) >= 0) active = false;
        }
        if (typeof evt.last_affected === "string") {
          const last = parseSemver(evt.last_affected);
          if (last && compareSemver(ver, last) > 0) active = false;
        }
      }
      if (active) return true;
    }
  }
  return false;
}

export function isInstanceAffectedByAlert(
  alert: NormalizedAlert,
  vulns: readonly OsvVuln[],
  version: string,
): boolean {
  const alertTokens = new Set([alert.advisoryId, ...alert.aliases]);
  const matchingVulns = vulns.filter(
    (v) => alertTokens.has(v.id) || v.aliases.some((a) => alertTokens.has(a)),
  );
  if (matchingVulns.length > 0) {
    return matchingVulns.some((v) => isVersionAffectedByVuln(v, alert.packageName, version));
  }
  return satisfiesSimpleRange(version, alert.vulnerableRange);
}

interface OsvScanOutcome {
  readonly ok: boolean;
  readonly vulns: readonly OsvVuln[];
  readonly baselineFindings: ScanFinding[];
  readonly candidateFindings: ScanFinding[];
  readonly fetchedAt: string;
  readonly responseSha256: string;
  readonly advisoryDataSource: EnvFingerprint["advisoryDataSource"];
  readonly error?: string;
}

async function runOsvScan(args: {
  alert: NormalizedAlert;
  baselineLock: ParsedLockfile | null;
  candidateLock: ParsedLockfile | null;
  osvMode: OsvMode;
  cassette?: OsvCassetteBundle;
  fetchFn?: typeof fetch;
  signal: AbortSignal;
}): Promise<OsvScanOutcome> {
  const fallbackNow = new Date().toISOString();
  const baseInstances = args.baselineLock?.instances ?? [];
  const candInstances = args.candidateLock?.instances ?? [];
  const useCassette =
    args.osvMode === "cassette" || (args.osvMode === "auto" && args.cassette !== undefined);

  let vulns: OsvVuln[] = [];
  let fetchedAt = fallbackNow;
  let responseSha256 = sha256Hex("empty-osv");
  let advisoryDataSource: EnvFingerprint["advisoryDataSource"] = args.alert.synthetic
    ? "fixture_synthetic"
    : "osv_recorded";

  if (useCassette) {
    if (!args.cassette) {
      return {
        ok: false,
        vulns: [],
        baselineFindings: [],
        candidateFindings: [],
        fetchedAt,
        responseSha256,
        advisoryDataSource,
        error: "OSV cassette missing in cassette mode",
      };
    }
    if (args.cassette.error) {
      return {
        ok: false,
        vulns: [],
        baselineFindings: [],
        candidateFindings: [],
        fetchedAt: args.cassette.recordedAt ?? fallbackNow,
        responseSha256,
        advisoryDataSource,
        error: args.cassette.error.message,
      };
    }
    vulns = [...(args.cassette.vulns ?? [])];
    fetchedAt = args.cassette.recordedAt ?? fallbackNow;
    responseSha256 = args.cassette.sha256 ?? sha256Hex(canonicalJson(vulns));
    advisoryDataSource = args.alert.synthetic ? "fixture_synthetic" : "osv_recorded";
  } else {
    const queriesMap = new Map<string, { name: string; version: string }>();
    for (const inst of [...baseInstances, ...candInstances]) {
      if (!inst.version) continue;
      queriesMap.set(`${inst.name}@${inst.version}`, { name: inst.name, version: inst.version });
    }
    const uniquePairs = [...queriesMap.values()];
    if (uniquePairs.length > 0) {
      try {
        const fetcher = args.fetchFn ?? fetch;
        const batchRes = await fetcher("https://api.osv.dev/v1/querybatch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            queries: uniquePairs.map((p) => ({
              package: { name: p.name, ecosystem: "npm" },
              version: p.version,
            })),
          }),
          signal: AbortSignal.any([args.signal, AbortSignal.timeout(15_000)]),
        });
        if (!batchRes.ok) {
          return {
            ok: false,
            vulns: [],
            baselineFindings: [],
            candidateFindings: [],
            fetchedAt,
            responseSha256,
            advisoryDataSource: "osv_live",
            error: `OSV querybatch HTTP ${batchRes.status}`,
          };
        }
        const batchText = await batchRes.text();
        const batchJson = JSON.parse(batchText) as {
          results?: Array<{ vulns?: Array<{ id?: string }> }>;
        };
        const ids = new Set<string>();
        for (const r of batchJson.results ?? []) {
          for (const v of r.vulns ?? []) {
            if (typeof v.id === "string" && v.id.length > 0) ids.add(v.id);
          }
        }
        const loaded: OsvVuln[] = [];
        for (const id of [...ids].sort()) {
          const vRes = await fetcher(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, {
            method: "GET",
            signal: AbortSignal.any([args.signal, AbortSignal.timeout(15_000)]),
          });
          if (!vRes.ok) {
            return {
              ok: false,
              vulns: [],
              baselineFindings: [],
              candidateFindings: [],
              fetchedAt,
              responseSha256,
              advisoryDataSource: "osv_live",
              error: `OSV vuln fetch HTTP ${vRes.status} for ${id}`,
            };
          }
          const rawVuln: unknown = await vRes.json();
          const parsed = OsvVulnSchema.safeParse(rawVuln);
          if (parsed.success) loaded.push(parsed.data);
        }
        vulns = loaded;
        fetchedAt = new Date().toISOString();
        responseSha256 = sha256Hex(canonicalJson({ batch: batchText, vulns: loaded }));
        advisoryDataSource = "osv_live";
      } catch (err) {
        if (err instanceof PatchProofError && err.code === "CANCELLED") throw err;
        return {
          ok: false,
          vulns: [],
          baselineFindings: [],
          candidateFindings: [],
          fetchedAt,
          responseSha256,
          advisoryDataSource: "osv_live",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else {
      advisoryDataSource = "osv_live";
    }
  }

  const scanLock = (lock: ParsedLockfile | null): ScanFinding[] => {
    if (!lock) return [];
    const findings: ScanFinding[] = [];
    for (const inst of lock.instances) {
      if (!inst.version) continue;
      for (const vuln of vulns) {
        if (isVersionAffectedByVuln(vuln, inst.name, inst.version)) {
          findings.push({
            advisoryId: vuln.id,
            aliases: [...vuln.aliases],
            packageName: inst.name,
            version: inst.version,
            lockfilePath: inst.lockfilePath,
          });
        }
      }
      if (
        inst.name === args.alert.packageName &&
        !findings.some(
          (f) =>
            f.lockfilePath === inst.lockfilePath &&
            (f.advisoryId === args.alert.advisoryId ||
              args.alert.aliases.includes(f.advisoryId) ||
              f.aliases.includes(args.alert.advisoryId)),
        ) &&
        isInstanceAffectedByAlert(args.alert, vulns, inst.version)
      ) {
        findings.push({
          advisoryId: args.alert.advisoryId,
          aliases: [...args.alert.aliases],
          packageName: inst.name,
          version: inst.version,
          lockfilePath: inst.lockfilePath,
        });
      }
    }
    return findings;
  };

  return {
    ok: true,
    vulns,
    baselineFindings: scanLock(args.baselineLock),
    candidateFindings: scanLock(args.candidateLock),
    fetchedAt,
    responseSha256,
    advisoryDataSource,
  };
}

export function redactUntrustedText(
  text: string,
  knownSecrets: readonly string[],
  maxBytes = 2048,
): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out
    .replace(/-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g, "[REDACTED_KEY]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED_KEY]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]")
    .replace(/\/workspace\//g, "");

  const buf = Buffer.from(out, "utf8");
  if (buf.length <= maxBytes) return out;
  return `${buf.subarray(0, maxBytes - 3).toString("utf8")}...`;
}

export function parseTestRunOutput(args: {
  profile: TestProfile;
  reporterContent: string | null;
  exitCode: number;
  stdout: string;
  stderr: string;
  knownSecrets: readonly string[];
}): TestRunResult {
  if (!args.reporterContent || args.reporterContent.trim().length === 0) {
    return {
      profile: args.profile,
      exitCode: args.exitCode,
      passed: 0,
      failed: 0,
      skipped: 0,
      todo: 0,
      total: 0,
      cases: [],
      reporterSha256: sha256Hex(""),
      consistent: false,
    };
  }

  const reporterSha256 = sha256Hex(args.reporterContent);
  const parsed =
    args.profile === "node_test"
      ? parseJunitXml(args.reporterContent, args.knownSecrets)
      : parseVitestOrJestJson(args.reporterContent, args.knownSecrets);

  if (!parsed) {
    return {
      profile: args.profile,
      exitCode: args.exitCode,
      passed: 0,
      failed: 0,
      skipped: 0,
      todo: 0,
      total: 0,
      cases: [],
      reporterSha256,
      consistent: false,
    };
  }

  const { cases, headerCounts } = parsed;
  const passed = cases.filter((c) => c.status === "passed").length;
  const failed = cases.filter((c) => c.status === "failed").length;
  const skipped = cases.filter((c) => c.status === "skipped").length;
  const todo = cases.filter((c) => c.status === "todo").length;
  const total = cases.length;

  let consistent = passed + failed + skipped + todo === total;
  if ((args.exitCode === 0) !== (failed === 0)) {
    consistent = false;
  }
  if (headerCounts) {
    if (
      (headerCounts.total !== undefined && headerCounts.total !== total) ||
      (headerCounts.passed !== undefined && headerCounts.passed !== passed) ||
      (headerCounts.failed !== undefined && headerCounts.failed !== failed) ||
      (headerCounts.skipped !== undefined && headerCounts.skipped !== skipped) ||
      (headerCounts.todo !== undefined && headerCounts.todo !== todo)
    ) {
      consistent = false;
    }
  }

  const stdoutCounts = parseStdoutSummaryCounts(args.stdout);
  if (stdoutCounts) {
    if (
      (stdoutCounts.total !== undefined && stdoutCounts.total !== total) ||
      (stdoutCounts.passed !== undefined && stdoutCounts.passed !== passed) ||
      (stdoutCounts.failed !== undefined && stdoutCounts.failed !== failed)
    ) {
      consistent = false;
    }
  }

  return {
    profile: args.profile,
    exitCode: args.exitCode,
    passed,
    failed,
    skipped,
    todo,
    total,
    cases,
    reporterSha256,
    consistent,
  };
}

interface ParsedReporterCases {
  readonly cases: TestCase[];
  readonly headerCounts?: {
    readonly total?: number;
    readonly passed?: number;
    readonly failed?: number;
    readonly skipped?: number;
    readonly todo?: number;
  };
}

function normalizeTestFile(file: string): string {
  const cleaned = file.replace(/\\/g, "/").replace(/^\/workspace\//, "").replace(/^\.\//, "");
  return cleaned.length > 0 ? cleaned : "unknown";
}

function parseJunitXml(
  xml: string,
  knownSecrets: readonly string[],
): ParsedReporterCases | null {
  if (!xml.includes("<testsuites") && !xml.includes("<testsuite")) return null;
  const cases: TestCase[] = [];
  const testcaseRe =
    /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match: RegExpExecArray | null;
  while ((match = testcaseRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const body = match[2] ?? "";
    const name = decodeXmlEntities(attrs.name ?? "").trim() || "unnamed";
    const classname = decodeXmlEntities(attrs.classname ?? "").trim();
    const file = normalizeTestFile(decodeXmlEntities(attrs.file ?? "test"));
    const fullName =
      classname && classname !== "test" && !name.startsWith(classname)
        ? `${classname} > ${name}`
        : name;

    let status: TestCase["status"] = "passed";
    let failureMessage: string | undefined;
    const failureMatch = /<(?:failure|error)\b([^>]*)>([\s\S]*?)<\/(?:failure|error)>/.exec(body);
    const skippedMatch = /<skipped\b([^>]*?)(?:\/>|>[\s\S]*?<\/skipped>)/.exec(body);
    if (failureMatch) {
      status = "failed";
      const fAttrs = parseXmlAttributes(failureMatch[1] ?? "");
      const rawMsg = decodeXmlEntities(
        (failureMatch[2] ?? "").trim() || fAttrs.message || "test failed",
      );
      failureMessage = redactUntrustedText(rawMsg, knownSecrets, 2048);
    } else if (skippedMatch) {
      const sAttrs = parseXmlAttributes(skippedMatch[1] ?? "");
      const skipType = `${sAttrs.type ?? ""} ${sAttrs.message ?? ""}`.toLowerCase();
      status = skipType.includes("todo") ? "todo" : "skipped";
    }

    const durationSec = Number.parseFloat(attrs.time ?? "");
    const durationMs = Number.isFinite(durationSec) && durationSec >= 0 ? Math.round(durationSec * 1000) : undefined;
    cases.push({
      id: sha256Hex(`${file}::${fullName}`),
      file,
      fullName,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(failureMessage !== undefined ? { failureMessage } : {}),
    });
  }

  const commentCount = (label: string): number | undefined => {
    const m = new RegExp(`<!--\\s*${label}\\s+([0-9]+)\\s*-->`).exec(xml);
    return m ? Number.parseInt(m[1] as string, 10) : undefined;
  };
  const headerTotal = commentCount("tests");
  const headerPass = commentCount("pass");
  const headerFail = commentCount("fail");
  const headerSkipped = commentCount("skipped");
  const headerTodo = commentCount("todo");

  return {
    cases,
    headerCounts: {
      ...(headerTotal !== undefined ? { total: headerTotal } : {}),
      ...(headerPass !== undefined ? { passed: headerPass } : {}),
      ...(headerFail !== undefined ? { failed: headerFail } : {}),
      ...(headerSkipped !== undefined ? { skipped: headerSkipped } : {}),
      ...(headerTodo !== undefined ? { todo: headerTodo } : {}),
    },
  };
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(raw)) !== null) {
    attrs[m[1] as string] = m[2] ?? m[3] ?? "";
  }
  return attrs;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseVitestOrJestJson(
  jsonText: string,
  knownSecrets: readonly string[],
): ParsedReporterCases | null {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !Array.isArray(raw.testResults)) return null;

  const cases: TestCase[] = [];
  for (const suite of raw.testResults) {
    if (!isRecord(suite)) continue;
    const file = normalizeTestFile(typeof suite.name === "string" ? suite.name : "unknown");
    const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
    for (const a of assertions) {
      if (!isRecord(a)) continue;
      const fullName =
        (typeof a.fullName === "string" && a.fullName.length > 0
          ? a.fullName
          : typeof a.title === "string" && a.title.length > 0
            ? a.title
            : "unnamed");
      const rawStatus = typeof a.status === "string" ? a.status : "failed";
      const status: TestCase["status"] =
        rawStatus === "passed"
          ? "passed"
          : rawStatus === "failed"
            ? "failed"
            : rawStatus === "todo"
              ? "todo"
              : "skipped";
      const failureMessages = Array.isArray(a.failureMessages)
        ? a.failureMessages.filter((m): m is string => typeof m === "string")
        : [];
      const failureMessage =
        status === "failed" && failureMessages.length > 0
          ? redactUntrustedText(failureMessages.join("\n"), knownSecrets, 2048)
          : undefined;
      const durationMs =
        typeof a.duration === "number" && Number.isFinite(a.duration) && a.duration >= 0
          ? Math.round(a.duration)
          : undefined;

      cases.push({
        id: sha256Hex(`${file}::${fullName}`),
        file,
        fullName,
        status,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(failureMessage !== undefined ? { failureMessage } : {}),
      });
    }
  }

  return {
    cases,
    headerCounts: {
      ...(typeof raw.numTotalTests === "number" ? { total: raw.numTotalTests } : {}),
      ...(typeof raw.numPassedTests === "number" ? { passed: raw.numPassedTests } : {}),
      ...(typeof raw.numFailedTests === "number" ? { failed: raw.numFailedTests } : {}),
      ...(typeof raw.numPendingTests === "number" ? { skipped: raw.numPendingTests } : {}),
      ...(typeof raw.numTodoTests === "number" ? { todo: raw.numTodoTests } : {}),
    },
  };
}

function parseStdoutSummaryCounts(stdout: string): {
  total?: number;
  passed?: number;
  failed?: number;
} | null {
  const tapTests = /^# tests ([0-9]+)$/m.exec(stdout);
  const tapPass = /^# pass ([0-9]+)$/m.exec(stdout);
  const tapFail = /^# fail ([0-9]+)$/m.exec(stdout);
  if (tapTests || tapPass || tapFail) {
    return {
      ...(tapTests ? { total: Number.parseInt(tapTests[1] as string, 10) } : {}),
      ...(tapPass ? { passed: Number.parseInt(tapPass[1] as string, 10) } : {}),
      ...(tapFail ? { failed: Number.parseInt(tapFail[1] as string, 10) } : {}),
    };
  }

  const jestLine =
    /^Tests:\s+(?:([0-9]+)\s+failed,\s*)?(?:([0-9]+)\s+(?:skipped|pending|todo),\s*)?(?:([0-9]+)\s+passed,\s*)?([0-9]+)\s+total$/m.exec(
      stdout,
    );
  if (jestLine) {
    const failed = jestLine[1] ? Number.parseInt(jestLine[1], 10) : 0;
    const passed = jestLine[3] ? Number.parseInt(jestLine[3], 10) : 0;
    const total = Number.parseInt(jestLine[4] as string, 10);
    return { total, passed, failed };
  }

  const vitestLine =
    /^\s*Tests\s+(?:([0-9]+)\s+failed\s*\|\s*)?(?:([0-9]+)\s+passed)(?:\s*\|\s*[0-9]+\s+(?:skipped|todo))?\s*\(([0-9]+)\)$/m.exec(
      stdout,
    );
  if (vitestLine) {
    const failed = vitestLine[1] ? Number.parseInt(vitestLine[1], 10) : 0;
    const passed = Number.parseInt(vitestLine[2] as string, 10);
    const total = Number.parseInt(vitestLine[3] as string, 10);
    return { total, passed, failed };
  }

  return null;
}

function checkTargetExercised(
  coverageFiles: ReadonlyArray<{ path: string; content: string }>,
  targetPackage: string,
): { exercised: boolean; matchedFiles: string[] } {
  const matched = new Set<string>();
  const needle = `/node_modules/${targetPackage}/`;

  for (const file of coverageFiles) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.content);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.result)) continue;
    for (const script of parsed.result) {
      if (!isRecord(script) || typeof script.url !== "string") continue;
      const url = script.url.replace(/\\/g, "/");
      if (!url.includes(needle)) continue;
      const funcs = Array.isArray(script.functions) ? script.functions : [];
      const hasExecution = funcs.some((fn) => {
        if (!isRecord(fn) || !Array.isArray(fn.ranges)) return false;
        return fn.ranges.some((r) => isRecord(r) && typeof r.count === "number" && r.count > 0);
      });
      if (hasExecution) {
        matched.add(url.replace(/^file:\/\//, "").replace(/^\/workspace\//, ""));
      }
    }
  }

  return { exercised: matched.size > 0, matchedFiles: [...matched].sort() };
}

function extractDiagnostics(args: {
  installResult?: CommandExecutionResult;
  buildResults: ReadonlyArray<{ profileId: string; result: CommandExecutionResult }>;
  testRun?: TestRunResult;
  testExec?: CommandExecutionResult;
  knownSecrets: readonly string[];
}): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  if (args.installResult && args.installResult.exitCode !== 0) {
    const raw = `${args.installResult.stderr}\n${args.installResult.stdout}`.trim() || "npm ci failed";
    diagnostics.push({
      kind: "install_error",
      message: redactUntrustedText(raw, args.knownSecrets, 2048),
    });
  }

  for (const b of args.buildResults) {
    if (b.result.exitCode === 0) continue;
    const output = `${b.result.stdout}\n${b.result.stderr}`;
    const tsDiagnostics = parseTypeScriptDiagnostics(output, args.knownSecrets);
    if (tsDiagnostics.length > 0) {
      diagnostics.push(...tsDiagnostics);
    } else {
      diagnostics.push({
        kind: "build_error",
        message: redactUntrustedText(output.trim() || `build (${b.profileId}) failed`, args.knownSecrets, 2048),
      });
    }
  }

  if (args.testRun) {
    for (const c of args.testRun.cases) {
      if (c.status !== "failed") continue;
      diagnostics.push({
        kind: "test_failure",
        file: c.file,
        testName: c.fullName,
        message: redactUntrustedText(c.failureMessage ?? "test failed", args.knownSecrets, 2048),
      });
    }
  }

  if (
    diagnostics.length === 0 &&
    args.testExec &&
    (args.testExec.exitCode !== 0 || (args.testRun && !args.testRun.consistent))
  ) {
    const raw =
      `${args.testExec.stderr}\n${args.testExec.stdout}`.trim() ||
      "test execution failed or produced inconsistent output";
    diagnostics.push({
      kind: "test_failure",
      message: redactUntrustedText(raw, args.knownSecrets, 2048),
    });
  }

  return diagnostics.slice(0, 25);
}

function parseTypeScriptDiagnostics(
  output: string,
  knownSecrets: readonly string[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const lines = output.split(/\r?\n/);
  const parenRe = /^(.+?)\(([0-9]+),[0-9]+\):\s*error\s+(TS[0-9]+):\s*(.+)$/;
  const colonRe = /^(.+?):([0-9]+):[0-9]+\s*-\s*error\s+(TS[0-9]+):\s*(.+)$/;

  for (const line of lines) {
    const m = parenRe.exec(line) ?? colonRe.exec(line);
    if (!m) continue;
    const file = normalizeTestFile(m[1] as string);
    const lineNum = Number.parseInt(m[2] as string, 10);
    const code = m[3] as string;
    const message = redactUntrustedText((m[4] as string).trim(), knownSecrets, 2048);
    out.push({
      kind: "type_error",
      file: isSafeRelativePath(file) ? file : undefined,
      line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : undefined,
      code,
      message,
    });
  }
  return out;
}

function makeGate(
  name: GateName,
  status: GateStatus,
  durationMs: number,
  summary: string,
  evidence: Record<string, unknown>,
  reasonCode?: ErrorCode,
): GateResult {
  const gate: GateResult = {
    name,
    status,
    durationMs: Math.max(0, Math.round(durationMs)),
    summary: summary.slice(0, 500),
    evidence,
  };
  if (reasonCode) gate.reasonCode = reasonCode;
  return gate;
}

export class DefaultSandboxEvaluator implements SandboxEvaluator {
  detectTestProfile(manifestJson: string, repoFiles: readonly string[]): TestProfileDetection {
    return detectTestProfile(manifestJson, repoFiles);
  }

  rewriteSpec(declaredSpec: string, toVersion: string): string {
    return rewriteSpecPreservingOperator(declaredSpec, toVersion);
  }

  async evaluateBaseline(
    input: BaselineEvaluationInput,
    signal: AbortSignal,
  ): Promise<BaselineReport> {
    const { ctx, manifestText, lockfileText, repoFiles } = input;
    const parsedManifest = manifestText ? safeJsonObject(manifestText) : null;
    const parsedLock = lockfileText ? parsePackageLock(lockfileText) : null;

    // 1. SCOPE_SUPPORTED
    let scopeGate: GateResult;
    if (!parsedManifest || !lockfileText || !parsedLock) {
      scopeGate = makeGate(
        "SCOPE_SUPPORTED",
        "FAIL",
        0,
        "missing or invalid package.json / package-lock.json v2/v3",
        { hasManifest: parsedManifest !== null, hasLockfile: parsedLock !== null },
        "UNSUPPORTED_REPO",
      );
    } else if (parsedManifest.workspaces !== undefined) {
      scopeGate = makeGate(
        "SCOPE_SUPPORTED",
        "FAIL",
        0,
        "workspaces / monorepos are not supported",
        { workspaces: true },
        "UNSUPPORTED_REPO",
      );
    } else {
      const directSpec = findDirectDependencySpec(parsedManifest, ctx.alert.packageName);
      if (!directSpec) {
        scopeGate = makeGate(
          "SCOPE_SUPPORTED",
          "FAIL",
          0,
          `${ctx.alert.packageName} is not a direct dependency`,
          { packageName: ctx.alert.packageName },
          "TARGET_NOT_PRESENT",
        );
      } else if (!isSupportedDeclaredSpec(directSpec)) {
        scopeGate = makeGate(
          "SCOPE_SUPPORTED",
          "FAIL",
          0,
          `unsupported dependency spec "${directSpec}" for ${ctx.alert.packageName}`,
          { packageName: ctx.alert.packageName, spec: directSpec },
          "UNSUPPORTED_DEPENDENCY",
        );
      } else if (input.testProfileError) {
        scopeGate = makeGate(
          "SCOPE_SUPPORTED",
          "FAIL",
          0,
          input.testProfileError.detail,
          { reason: input.testProfileError.reasonCode },
          input.testProfileError.reasonCode,
        );
      } else if (!input.testProfile) {
        scopeGate = makeGate(
          "SCOPE_SUPPORTED",
          "FAIL",
          0,
          "no supported test profile detected",
          {},
          "NO_TESTS",
        );
      } else {
        scopeGate = makeGate(
          "SCOPE_SUPPORTED",
          "PASS",
          0,
          `supported npm repo with ${input.testProfile} test profile`,
          { testProfile: input.testProfile, spec: directSpec },
        );
      }
    }

    // 2. LOCKFILE_HYGIENE
    let hygieneGate: GateResult;
    if (!parsedLock) {
      hygieneGate = makeGate(
        "LOCKFILE_HYGIENE",
        "UNKNOWN",
        0,
        "lockfile unavailable or invalid JSON",
        {},
        "UNSUPPORTED_REPO",
      );
    } else {
      const hygiene = evaluateLockfileHygiene(parsedLock, input.installScriptAllowlist);
      hygieneGate = hygiene.ok
        ? makeGate("LOCKFILE_HYGIENE", "PASS", 0, "lockfile hygiene passed", {
            packages: parsedLock.instances.length,
          })
        : makeGate("LOCKFILE_HYGIENE", "FAIL", 0, hygiene.summary, hygiene.evidence, hygiene.reasonCode);
    }

    // 3. BASELINE_INSTALL
    const installGate = !input.installResult
      ? makeGate(
          "BASELINE_INSTALL",
          "UNKNOWN",
          0,
          "baseline install did not run",
          {},
          scopeGate.reasonCode ?? hygieneGate.reasonCode ?? "BASELINE_FAILED",
        )
      : input.installResult.exitCode === 0
        ? makeGate("BASELINE_INSTALL", "PASS", input.installResult.durationMs, "offline npm ci succeeded", {
            exitCode: 0,
          })
        : makeGate(
            "BASELINE_INSTALL",
            "FAIL",
            input.installResult.durationMs,
            `offline npm ci exited with code ${input.installResult.exitCode}`,
            { exitCode: input.installResult.exitCode },
            "BASELINE_FAILED",
          );

    // 4. BASELINE_BUILD
    let buildGate: GateResult;
    if (input.buildResults.length === 0) {
      buildGate =
        installGate.status === "PASS" || (!repoFiles.includes("tsconfig.json") && !hasBuildScript(parsedManifest))
          ? makeGate("BASELINE_BUILD", "NOT_APPLICABLE", 0, "no build profile applies", {})
          : makeGate("BASELINE_BUILD", "UNKNOWN", 0, "baseline build skipped because install failed", {}, "BASELINE_FAILED");
    } else {
      const totalBuildMs = input.buildResults.reduce((acc, b) => acc + b.result.durationMs, 0);
      const failing = input.buildResults.find((b) => b.result.exitCode !== 0);
      buildGate = failing
        ? makeGate(
            "BASELINE_BUILD",
            "FAIL",
            totalBuildMs,
            `build profile ${failing.profileId} exited with code ${failing.result.exitCode}`,
            { profileId: failing.profileId, exitCode: failing.result.exitCode },
            "BASELINE_FAILED",
          )
        : makeGate("BASELINE_BUILD", "PASS", totalBuildMs, "baseline build succeeded", {
            profiles: input.buildResults.map((b) => b.profileId),
          });
    }

    // 5 & 6. BASELINE_TESTS + BASELINE_STABILITY
    const parsedTests: TestRunResult[] = input.testProfile
      ? input.testRuns.map((run) =>
          parseTestRunOutput({
            profile: input.testProfile as TestProfile,
            reporterContent: run.reporterContent,
            exitCode: run.result.exitCode,
            stdout: run.result.stdout,
            stderr: run.result.stderr,
            knownSecrets: input.knownSecrets,
          }),
        )
      : [];

    const totalTestMs = input.testRuns.reduce((acc, r) => acc + r.result.durationMs, 0);
    const stability = evaluateBaselineStability(parsedTests);

    let testsGate: GateResult;
    let stabilityGate: GateResult;

    if (parsedTests.length < 2) {
      testsGate = makeGate(
        "BASELINE_TESTS",
        "UNKNOWN",
        totalTestMs,
        "two baseline test runs did not complete",
        { runs: parsedTests.length },
        scopeGate.reasonCode ?? hygieneGate.reasonCode ?? "BASELINE_FAILED",
      );
      stabilityGate = makeGate(
        "BASELINE_STABILITY",
        "UNKNOWN",
        0,
        "baseline stability requires two test runs",
        { runs: parsedTests.length },
        "BASELINE_FAILED",
      );
    } else if (parsedTests.some((t) => !t.consistent)) {
      testsGate = makeGate(
        "BASELINE_TESTS",
        "UNKNOWN",
        totalTestMs,
        "test reporter counts disagreed with exit code or stdout summary",
        { runs: parsedTests.map((t) => ({ exitCode: t.exitCode, total: t.total, failed: t.failed, consistent: t.consistent })) },
        "VERIFICATION_FAILED",
      );
      stabilityGate = makeGate(
        "BASELINE_STABILITY",
        "UNKNOWN",
        0,
        "cannot determine stability from inconsistent test runs",
        {},
        "VERIFICATION_FAILED",
      );
    } else if (!stability.stable) {
      testsGate = makeGate(
        "BASELINE_TESTS",
        "FAIL",
        totalTestMs,
        "baseline test runs disagreed (flaky baseline)",
        { mismatch: stability.detail },
        "BASELINE_FLAKY",
      );
      stabilityGate = makeGate(
        "BASELINE_STABILITY",
        "FAIL",
        0,
        stability.detail,
        { mismatch: stability.detail },
        "BASELINE_FLAKY",
      );
    } else {
      const r1 = parsedTests[0] as TestRunResult;
      if (r1.total === 0) {
        testsGate = makeGate(
          "BASELINE_TESTS",
          "FAIL",
          totalTestMs,
          "baseline test suite executed 0 tests",
          { total: 0 },
          "NO_TESTS",
        );
        stabilityGate = makeGate(
          "BASELINE_STABILITY",
          "FAIL",
          0,
          "baseline executed 0 tests",
          { total: 0 },
          "NO_TESTS",
        );
      } else if (r1.exitCode !== 0 || r1.failed > 0) {
        testsGate = makeGate(
          "BASELINE_TESTS",
          "FAIL",
          totalTestMs,
          `baseline tests failed (${r1.failed}/${r1.total})`,
          { passed: r1.passed, failed: r1.failed, total: r1.total },
          "BASELINE_FAILED",
        );
        stabilityGate = makeGate(
          "BASELINE_STABILITY",
          "PASS",
          0,
          "two baseline runs produced identical test sets",
          { total: r1.total },
        );
      } else {
        testsGate = makeGate(
          "BASELINE_TESTS",
          "PASS",
          totalTestMs,
          `baseline tests passed (${r1.passed}/${r1.total}) across 2 runs`,
          { passed: r1.passed, total: r1.total },
        );
        stabilityGate = makeGate(
          "BASELINE_STABILITY",
          "PASS",
          0,
          `two baseline runs produced identical ${r1.total} test case(s)`,
          { total: r1.total },
        );
      }
    }

    // 7. TARGET_PRESENT
    const osv = await runOsvScan({
      alert: ctx.alert,
      baselineLock: parsedLock,
      candidateLock: null,
      osvMode: input.osvMode,
      cassette: input.osvCassette,
      fetchFn: input.fetchFn,
      signal,
    });

    let targetPresentGate: GateResult;
    if (!osv.ok) {
      targetPresentGate = makeGate(
        "TARGET_PRESENT",
        "UNKNOWN",
        0,
        osv.error ?? "OSV scan unavailable",
        {},
        "SCAN_UNAVAILABLE",
      );
    } else {
      const targetFindings = osv.baselineFindings.filter(
        (f) => f.packageName === ctx.alert.packageName,
      );
      targetPresentGate =
        targetFindings.length > 0
          ? makeGate("TARGET_PRESENT", "PASS", 0, `found ${targetFindings.length} vulnerable instance(s) of ${ctx.alert.packageName}`, {
              count: targetFindings.length,
            })
          : makeGate(
              "TARGET_PRESENT",
              "FAIL",
              0,
              `no vulnerable instance of ${ctx.alert.packageName} found in baseline lockfile`,
              {},
              "TARGET_NOT_PRESENT",
            );
    }

    const byName = new Map<GateName, GateResult>([
      ["SCOPE_SUPPORTED", scopeGate],
      ["LOCKFILE_HYGIENE", hygieneGate],
      ["BASELINE_INSTALL", installGate],
      ["BASELINE_BUILD", buildGate],
      ["BASELINE_TESTS", testsGate],
      ["BASELINE_STABILITY", stabilityGate],
      ["TARGET_PRESENT", targetPresentGate],
    ]);
    const gates = gatesForPhase("baseline").map((spec) => byName.get(spec.name) as GateResult);

    const env: EnvFingerprint = {
      executor: "docker_worker",
      patchproofCommit: input.env.patchproofCommit,
      workerImageDigest: input.env.workerImageDigest,
      nodeVersion: input.env.nodeVersion,
      npmVersion: input.env.npmVersion,
      osvFetchedAt: osv.fetchedAt,
      osvResponseSha256: osv.responseSha256,
      registryFetchedAt: input.env.registryFetchedAt,
      advisoryDataSource: osv.advisoryDataSource,
    };

    const body: Omit<BaselineReport, "evidenceDigest"> = {
      baseSha: ctx.snapshot.baseSha,
      snapshotSha256: ctx.snapshot.sha256,
      gates,
      findings: osv.baselineFindings,
      tests: parsedTests,
      protectedPaths: repoFiles.filter((p) => isProtectedRepoPath(p)).sort(),
      lockfileSha256: sha256Hex(lockfileText ?? ""),
      env,
    };
    return { ...body, evidenceDigest: sha256Hex(canonicalJson(body)) };
  }

  async evaluateCandidate(
    input: CandidateEvaluationInput,
    signal: AbortSignal,
  ): Promise<VerificationReport> {
    const { ctx, candidate, baseline } = input;
    const baseLock = parsePackageLock(input.baselineLockfileText);
    const candLock = input.candidateLockfileText ? parsePackageLock(input.candidateLockfileText) : null;

    // 1. CANDIDATE_DIGEST_MATCH
    const digestGate = input.digestMatched
      ? makeGate("CANDIDATE_DIGEST_MATCH", "PASS", 0, "candidate digest verified", {
          digest: candidate.digest,
        })
      : makeGate(
          "CANDIDATE_DIGEST_MATCH",
          "FAIL",
          0,
          input.digestDetail,
          { digest: candidate.digest },
          "VERIFICATION_FAILED",
        );

    // 2. PROTECTED_FILES_UNCHANGED & basic PATCH_POLICY check
    const protectedTouched: string[] = [];
    const policyViolations: string[] = [];
    for (const item of input.resolvedEdits) {
      const p = item.edit.path;
      if (item.edit.origin === "dependency_bump") {
        if (p !== "package.json" && p !== "package-lock.json") {
          protectedTouched.push(p);
          policyViolations.push(`dependency_bump cannot edit ${p}`);
        }
      } else if (isProtectedRepoPath(p)) {
        protectedTouched.push(p);
        policyViolations.push(`repair_agent cannot edit protected path ${p}`);
      }
    }
    const protectedGate =
      protectedTouched.length === 0
        ? makeGate("PROTECTED_FILES_UNCHANGED", "PASS", 0, "no protected files edited", {})
        : makeGate(
            "PROTECTED_FILES_UNCHANGED",
            "FAIL",
            0,
            `protected path(s) modified: ${protectedTouched.join(", ")}`,
            { paths: protectedTouched },
            "PATCH_REJECTED",
          );

    const policyGate =
      policyViolations.length === 0 && input.digestMatched
        ? makeGate("PATCH_POLICY", "PASS", 0, `sandbox pre-check accepted ${candidate.edits.length} edit(s)`, {})
        : makeGate(
            "PATCH_POLICY",
            "FAIL",
            0,
            policyViolations[0] ?? "candidate failed integrity/policy pre-check",
            { violations: policyViolations },
            "PATCH_REJECTED",
          );

    // 3. LOCKFILE_HYGIENE
    let hygieneGate: GateResult;
    if (!candLock) {
      hygieneGate = makeGate(
        "LOCKFILE_HYGIENE",
        "FAIL",
        0,
        "candidate package-lock.json missing or invalid",
        {},
        "LOCKFILE_UNSAFE",
      );
    } else {
      const hygiene = evaluateLockfileHygiene(candLock, input.installScriptAllowlist);
      hygieneGate = hygiene.ok
        ? makeGate("LOCKFILE_HYGIENE", "PASS", 0, "candidate lockfile hygiene passed", {
            packages: candLock.instances.length,
          })
        : makeGate("LOCKFILE_HYGIENE", "FAIL", 0, hygiene.summary, hygiene.evidence, hygiene.reasonCode);
    }

    // 4. LOCKFILE_SCOPE
    let scopeGate: GateResult;
    let dependencyChanges: DependencyChange[] = [];
    if (!baseLock || !candLock) {
      scopeGate = makeGate(
        "LOCKFILE_SCOPE",
        "UNKNOWN",
        0,
        "cannot diff invalid lockfiles",
        {},
        "LOCKFILE_OUT_OF_SCOPE",
      );
    } else {
      const diff = diffLockfilesAndCheckScope(baseLock, candLock, candidate.targetPackage);
      dependencyChanges = diff.changes;
      scopeGate = diff.scopeValid
        ? makeGate("LOCKFILE_SCOPE", "PASS", 0, diff.detail, { changes: diff.changes.length })
        : makeGate(
            "LOCKFILE_SCOPE",
            "FAIL",
            0,
            diff.detail,
            { outOfScope: diff.changes.filter((c) => !c.inTargetClosure).map((c) => c.lockfilePath) },
            "LOCKFILE_OUT_OF_SCOPE",
          );
    }

    // 5. Same-session OSV scan (TARGET_REMOVED + NO_NEW_KNOWN_VULNERABILITIES)
    const osv = await runOsvScan({
      alert: ctx.alert,
      baselineLock: baseLock,
      candidateLock: candLock,
      osvMode: input.osvMode,
      cassette: input.osvCassette,
      fetchFn: input.fetchFn,
      signal,
    });

    let targetRemovedGate: GateResult;
    let noNewVulnsGate: GateResult;
    if (!osv.ok) {
      targetRemovedGate = makeGate(
        "TARGET_REMOVED",
        "UNKNOWN",
        0,
        osv.error ?? "OSV scan unavailable",
        {},
        "SCAN_UNAVAILABLE",
      );
      noNewVulnsGate = makeGate(
        "NO_NEW_KNOWN_VULNERABILITIES",
        "UNKNOWN",
        0,
        osv.error ?? "OSV scan unavailable",
        {},
        "SCAN_UNAVAILABLE",
      );
    } else {
      const remainingTarget = candLock
        ? candLock.instances.filter(
            (inst) =>
              inst.name === ctx.alert.packageName &&
              inst.version !== null &&
              isInstanceAffectedByAlert(ctx.alert, osv.vulns, inst.version),
          )
        : [];
      targetRemovedGate =
        remainingTarget.length === 0
          ? makeGate("TARGET_REMOVED", "PASS", 0, `no affected ${ctx.alert.packageName} instance remains`, {})
          : makeGate(
              "TARGET_REMOVED",
              "FAIL",
              0,
              `affected ${ctx.alert.packageName} remains at ${remainingTarget.map((r) => r.lockfilePath).join(", ")}`,
              { remaining: remainingTarget.map((r) => ({ path: r.lockfilePath, version: r.version })) },
              "TRANSITIVE_REMAINS",
            );

      const baselineNonTargetTokens = new Set<string>();
      for (const f of osv.baselineFindings) {
        if (f.packageName === ctx.alert.packageName) continue;
        baselineNonTargetTokens.add(f.advisoryId);
        for (const a of f.aliases) baselineNonTargetTokens.add(a);
      }
      const alertTokens = new Set([ctx.alert.advisoryId, ...ctx.alert.aliases]);
      const newFindings = osv.candidateFindings.filter((f) => {
        const tokens = [f.advisoryId, ...f.aliases];
        if (f.packageName === ctx.alert.packageName) {
          // Triggering advisory on target is reported by TARGET_REMOVED; any other advisory on target is new.
          return !tokens.some((t) => alertTokens.has(t));
        }
        return !tokens.some((t) => baselineNonTargetTokens.has(t));
      });

      noNewVulnsGate =
        newFindings.length === 0
          ? makeGate("NO_NEW_KNOWN_VULNERABILITIES", "PASS", 0, "no new known advisories introduced", {})
          : makeGate(
              "NO_NEW_KNOWN_VULNERABILITIES",
              "FAIL",
              0,
              `new advisory ${newFindings[0]?.advisoryId} in ${newFindings[0]?.packageName}`,
              { newFindings },
              "NEW_VULNERABILITY",
            );
    }

    // 6. CANDIDATE_INSTALL
    const installGate = !input.installResult
      ? makeGate(
          "CANDIDATE_INSTALL",
          "UNKNOWN",
          0,
          "candidate install did not run",
          {},
          "VERIFICATION_FAILED",
        )
      : input.installResult.exitCode === 0
        ? makeGate("CANDIDATE_INSTALL", "PASS", input.installResult.durationMs, "offline npm ci succeeded", {
            exitCode: 0,
          })
        : makeGate(
            "CANDIDATE_INSTALL",
            "FAIL",
            input.installResult.durationMs,
            `offline npm ci exited with code ${input.installResult.exitCode}`,
            { exitCode: input.installResult.exitCode },
            "VERIFICATION_FAILED",
          );

    // 7. CANDIDATE_BUILD
    let buildGate: GateResult;
    const baseBuildGate = baseline.gates.find((g) => g.name === "BASELINE_BUILD");
    if (input.buildResults.length === 0) {
      if (baseBuildGate?.status === "NOT_APPLICABLE") {
        buildGate = makeGate("CANDIDATE_BUILD", "NOT_APPLICABLE", 0, "no build profile applies", {});
      } else {
        buildGate = makeGate(
          "CANDIDATE_BUILD",
          "UNKNOWN",
          0,
          "candidate build did not run",
          {},
          "VERIFICATION_FAILED",
        );
      }
    } else {
      const buildMs = input.buildResults.reduce((acc, b) => acc + b.result.durationMs, 0);
      const failing = input.buildResults.find((b) => b.result.exitCode !== 0);
      buildGate = failing
        ? makeGate(
            "CANDIDATE_BUILD",
            "FAIL",
            buildMs,
            `build profile ${failing.profileId} exited with code ${failing.result.exitCode}`,
            { profileId: failing.profileId, exitCode: failing.result.exitCode },
            "VERIFICATION_FAILED",
          )
        : makeGate("CANDIDATE_BUILD", "PASS", buildMs, "candidate build succeeded", {
            profiles: input.buildResults.map((b) => b.profileId),
          });
    }

    // 8. CANDIDATE_TESTS & 9. TEST_SET_PRESERVED
    let candidateTests: TestRunResult | null = null;
    let testsGate: GateResult;
    let preservedGate: GateResult;

    if (!input.testRun || !input.testProfile) {
      testsGate = makeGate(
        "CANDIDATE_TESTS",
        "UNKNOWN",
        0,
        "candidate tests did not run",
        {},
        "VERIFICATION_FAILED",
      );
      preservedGate = makeGate(
        "TEST_SET_PRESERVED",
        "UNKNOWN",
        0,
        "candidate tests did not run",
        {},
        "VERIFICATION_FAILED",
      );
    } else {
      candidateTests = parseTestRunOutput({
        profile: input.testProfile,
        reporterContent: input.testRun.reporterContent,
        exitCode: input.testRun.result.exitCode,
        stdout: input.testRun.result.stdout,
        stderr: input.testRun.result.stderr,
        knownSecrets: input.knownSecrets,
      });

      if (!candidateTests.consistent) {
        testsGate = makeGate(
          "CANDIDATE_TESTS",
          "UNKNOWN",
          input.testRun.result.durationMs,
          "test reporter counts disagreed with exit code or stdout summary",
          {
            exitCode: candidateTests.exitCode,
            total: candidateTests.total,
            failed: candidateTests.failed,
            consistent: false,
          },
          "VERIFICATION_FAILED",
        );
        preservedGate = makeGate(
          "TEST_SET_PRESERVED",
          "UNKNOWN",
          0,
          "cannot verify test preservation from inconsistent test output",
          {},
          "VERIFICATION_FAILED",
        );
      } else {
        testsGate =
          candidateTests.exitCode === 0 && candidateTests.failed === 0 && candidateTests.total > 0
            ? makeGate(
                "CANDIDATE_TESTS",
                "PASS",
                input.testRun.result.durationMs,
                `candidate tests passed (${candidateTests.passed}/${candidateTests.total})`,
                { passed: candidateTests.passed, total: candidateTests.total },
              )
            : makeGate(
                "CANDIDATE_TESTS",
                "FAIL",
                input.testRun.result.durationMs,
                `candidate tests failed (${candidateTests.failed}/${candidateTests.total})`,
                {
                  passed: candidateTests.passed,
                  failed: candidateTests.failed,
                  total: candidateTests.total,
                },
                "VERIFICATION_FAILED",
              );

        const baseRun = baseline.tests[0];
        if (!baseRun) {
          preservedGate = makeGate(
            "TEST_SET_PRESERVED",
            "UNKNOWN",
            0,
            "baseline test run unavailable",
            {},
            "VERIFICATION_FAILED",
          );
        } else {
          const preserved = evaluateTestSetPreserved(baseRun, candidateTests);
          preservedGate = preserved.preserved
            ? makeGate("TEST_SET_PRESERVED", "PASS", 0, "all baseline passed tests preserved", {
                baselinePassed: baseRun.passed,
                candidatePassed: candidateTests.passed,
              })
            : makeGate(
                "TEST_SET_PRESERVED",
                "FAIL",
                0,
                preserved.detail,
                {
                  missingOrNotPassed: preserved.missingOrNotPassed,
                  baselineSkippedTodo: baseRun.skipped + baseRun.todo,
                  candidateSkippedTodo: candidateTests.skipped + candidateTests.todo,
                },
                "TEST_SET_REDUCED",
              );
        }
      }
    }

    // 10. TARGET_EXERCISED (advisory)
    let exercisedGate: GateResult;
    if (!input.testRun || input.coverageFiles.length === 0) {
      exercisedGate = makeGate(
        "TARGET_EXERCISED",
        "NOT_APPLICABLE",
        0,
        "no V8 coverage data collected",
        {},
      );
    } else {
      const cov = checkTargetExercised(input.coverageFiles, ctx.alert.packageName);
      exercisedGate = cov.exercised
        ? makeGate(
            "TARGET_EXERCISED",
            "PASS",
            0,
            `target ${ctx.alert.packageName} exercised during tests`,
            { files: cov.matchedFiles.slice(0, 10) },
          )
        : makeGate(
            "TARGET_EXERCISED",
            "FAIL",
            0,
            `warning: ${ctx.alert.packageName} was not executed in V8 coverage`,
            { matchedFiles: [] },
          );
    }

    const byName = new Map<GateName, GateResult>([
      ["LOCKFILE_HYGIENE", hygieneGate],
      ["PATCH_POLICY", policyGate],
      ["CANDIDATE_DIGEST_MATCH", digestGate],
      ["PROTECTED_FILES_UNCHANGED", protectedGate],
      ["LOCKFILE_SCOPE", scopeGate],
      ["CANDIDATE_INSTALL", installGate],
      ["CANDIDATE_BUILD", buildGate],
      ["CANDIDATE_TESTS", testsGate],
      ["TEST_SET_PRESERVED", preservedGate],
      ["TARGET_REMOVED", targetRemovedGate],
      ["NO_NEW_KNOWN_VULNERABILITIES", noNewVulnsGate],
      ["TARGET_EXERCISED", exercisedGate],
    ]);
    const gates = gatesForPhase("candidate").map((spec) => byName.get(spec.name) as GateResult);

    const diagnostics = extractDiagnostics({
      installResult: input.installResult,
      buildResults: input.buildResults,
      testRun: candidateTests ?? undefined,
      testExec: input.testRun?.result,
      knownSecrets: input.knownSecrets,
    });

    const baselineSatisfied = baseline.gates.every(
      (g) => g.status === "PASS" || (g.name === "BASELINE_BUILD" && g.status === "NOT_APPLICABLE"),
    );
    const repairable =
      baselineSatisfied &&
      digestGate.status === "PASS" &&
      protectedGate.status === "PASS" &&
      hygieneGate.status === "PASS" &&
      scopeGate.status === "PASS" &&
      installGate.status === "PASS" &&
      targetRemovedGate.status === "PASS" &&
      noNewVulnsGate.status === "PASS" &&
      buildGate.status !== "UNKNOWN" &&
      (buildGate.status === "FAIL" || testsGate.status === "FAIL") &&
      !(testsGate.status === "PASS" && preservedGate.status === "FAIL");

    const env: EnvFingerprint = {
      executor: "docker_worker",
      patchproofCommit: input.env.patchproofCommit,
      workerImageDigest: input.env.workerImageDigest,
      nodeVersion: input.env.nodeVersion,
      npmVersion: input.env.npmVersion,
      osvFetchedAt: osv.fetchedAt,
      osvResponseSha256: osv.responseSha256,
      registryFetchedAt: input.env.registryFetchedAt,
      advisoryDataSource: osv.advisoryDataSource,
    };

    const body: Omit<VerificationReport, "evidenceDigest"> = {
      baseSha: candidate.baseSha,
      candidateDigest: candidate.digest,
      attempt: candidate.attempt,
      gates,
      baselineFindings: osv.baselineFindings,
      candidateFindings: osv.candidateFindings,
      tests: candidateTests ? [candidateTests] : [],
      dependencyChanges,
      diagnostics,
      repairable,
      env,
    };
    return { ...body, evidenceDigest: sha256Hex(canonicalJson(body)) };
  }
}

function evaluateBaselineStability(runs: readonly TestRunResult[]): {
  readonly stable: boolean;
  readonly detail: string;
} {
  const r1 = runs[0];
  const r2 = runs[1];
  if (!r1 || !r2) return { stable: false, detail: "missing baseline run" };

  const map1 = new Map(r1.cases.map((c) => [c.id, c.status]));
  const map2 = new Map(r2.cases.map((c) => [c.id, c.status]));
  if (map1.size !== map2.size) {
    return {
      stable: false,
      detail: `test count differed between baseline runs (${map1.size} vs ${map2.size})`,
    };
  }
  for (const [id, status1] of map1) {
    const status2 = map2.get(id);
    if (status2 === undefined) {
      return { stable: false, detail: `test case ${id} missing in second baseline run` };
    }
    if (status2 !== status1) {
      return {
        stable: false,
        detail: `test case ${id} changed status between baseline runs (${status1} -> ${status2})`,
      };
    }
  }
  return { stable: true, detail: "identical test case sets" };
}

function evaluateTestSetPreserved(
  baselineRun: TestRunResult,
  candidateRun: TestRunResult,
): {
  readonly preserved: boolean;
  readonly detail: string;
  readonly missingOrNotPassed: string[];
} {
  const candById = new Map(candidateRun.cases.map((c) => [c.id, c]));
  const missingOrNotPassed: string[] = [];
  for (const baseCase of baselineRun.cases) {
    if (baseCase.status !== "passed") continue;
    const cand = candById.get(baseCase.id);
    if (!cand || cand.status !== "passed") {
      missingOrNotPassed.push(`${baseCase.file}::${baseCase.fullName}`);
    }
  }
  const baseSkipped = baselineRun.skipped + baselineRun.todo;
  const candSkipped = candidateRun.skipped + candidateRun.todo;
  if (candSkipped > baseSkipped) {
    return {
      preserved: false,
      detail: `skipped+todo count increased from ${baseSkipped} to ${candSkipped}`,
      missingOrNotPassed,
    };
  }
  if (missingOrNotPassed.length > 0) {
    return {
      preserved: false,
      detail: `${missingOrNotPassed.length} previously passing test(s) missing or not passing`,
      missingOrNotPassed: missingOrNotPassed.slice(0, 20),
    };
  }
  return { preserved: true, detail: "all baseline tests preserved", missingOrNotPassed: [] };
}

function findDirectDependencySpec(
  manifest: Record<string, unknown>,
  pkg: string,
): string | null {
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const obj = manifest[section];
    if (isRecord(obj) && typeof obj[pkg] === "string") {
      return obj[pkg];
    }
  }
  return null;
}

function hasBuildScript(manifest: Record<string, unknown> | null): boolean {
  if (!manifest || !isRecord(manifest.scripts)) return false;
  return typeof manifest.scripts.build === "string" && manifest.scripts.build.trim().length > 0;
}

function safeJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
