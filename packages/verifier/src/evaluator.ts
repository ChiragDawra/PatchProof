import { canonicalJson, isSafeRelativePath, throwIfAborted } from "@patchproof/contracts";
import type {
  BaselineReport,
  CandidatePatch,
  DependencyChange,
  Diagnostic,
  EnvFingerprint,
  ErrorCode,
  FileEdit,
  GateName,
  GateResult,
  RunContext,
  TestProfile,
  TestRunResult,
  VerificationReport,
} from "@patchproof/contracts";
import { computeCandidateDigest, sha256Hex } from "@patchproof/contracts/hash";
import { evaluateTargetExercised } from "./coverage";
import { extractDiagnostics, redactSecrets } from "./diagnostics";
import {
  collectProtectedPaths,
  reconstructAndVerifyDigest,
  type EditContentSource,
  type SnapshotFileSource,
} from "./digest";
import { evaluateLockfileHygiene, evaluateLockfileScope, parseLockfile } from "./lockfile";
import { sameSessionOsvScan, type OsvCassette, type OsvScanMode } from "./osv-scan";
import { isSupportedSpec } from "./semver";
import { evaluateBaselineStability, evaluateTestSetPreserved } from "./test-identity";
import { detectTestProfile, parseTestRun } from "./test-parsers";

export interface CommandRunInput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly durationMs?: number;
}

export interface EvaluatorEnvMetadata {
  readonly executor: "docker_worker" | "smoke";
  readonly patchproofCommit: string;
  readonly workerImageDigest: string;
  readonly nodeVersion: string;
  readonly npmVersion: string;
  readonly registryFetchedAt: string;
}

export interface EvaluateBaselineInput {
  readonly ctx: RunContext;
  readonly manifestText: string | null;
  readonly lockfileText: string | null;
  readonly repoFiles: readonly string[];
  readonly installScriptAllowlist: readonly string[];
  readonly installResult?: CommandRunInput;
  readonly buildResults: ReadonlyArray<{
    readonly profileId: string;
    readonly result: CommandRunInput;
  }>;
  readonly testRuns: ReadonlyArray<{
    readonly result: CommandRunInput;
    readonly reporterContent: string | null;
  }>;
  readonly osvMode: OsvScanMode;
  readonly osvCassettes?: OsvCassette;
  readonly knownSecrets?: readonly string[];
  readonly env: EvaluatorEnvMetadata;
  readonly fetchImpl?: typeof fetch;
  readonly workspaceRoot?: string;
}

export interface EvaluateCandidateInput {
  readonly ctx: RunContext;
  readonly candidate: CandidatePatch;
  readonly baseline: BaselineReport;
  readonly snapshotFiles: SnapshotFileSource;
  readonly contentForEdit: EditContentSource;
  readonly baselineManifestText: string;
  readonly baselineLockfileText: string;
  readonly candidateManifestText: string | null;
  readonly candidateLockfileText: string | null;
  readonly installScriptAllowlist: readonly string[];
  readonly installResult?: CommandRunInput;
  readonly buildResults: ReadonlyArray<{
    readonly profileId: string;
    readonly result: CommandRunInput;
  }>;
  readonly testRun?: {
    readonly result: CommandRunInput;
    readonly reporterContent: string | null;
  };
  readonly coverageFiles?: ReadonlyArray<Uint8Array | Buffer | string> | string | null;
  readonly osvMode: OsvScanMode;
  readonly osvCassettes?: OsvCassette;
  readonly knownSecrets?: readonly string[];
  readonly env: EvaluatorEnvMetadata;
  readonly fetchImpl?: typeof fetch;
  readonly workspaceRoot?: string;
}

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies"] as const;
const SOURCE_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function gate(
  name: GateName,
  status: GateResult["status"],
  summary: string,
  evidence: Record<string, unknown> = {},
  reasonCode?: ErrorCode,
  durationMs = 0,
): GateResult {
  return {
    name,
    status,
    durationMs: Math.max(0, Math.round(durationMs)),
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    summary: summary.slice(0, 500),
    evidence,
  };
}

function evaluateScopeSupported(
  manifestText: string | null,
  lockfileText: string | null,
  repoFiles: readonly string[],
  targetPackage: string,
): { gate: GateResult; testProfile: TestProfile | null } {
  if (manifestText === null || lockfileText === null) {
    return {
      gate: gate(
        "SCOPE_SUPPORTED",
        "FAIL",
        "missing root package.json or package-lock.json",
        { hasManifest: manifestText !== null, hasLockfile: lockfileText !== null },
        "UNSUPPORTED_REPO",
      ),
      testProfile: null,
    };
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText) as unknown;
  } catch {
    return {
      gate: gate("SCOPE_SUPPORTED", "FAIL", "package.json is not valid JSON", {}, "UNSUPPORTED_REPO"),
      testProfile: null,
    };
  }
  if (!isRecord(manifest)) {
    return {
      gate: gate("SCOPE_SUPPORTED", "FAIL", "package.json must be an object", {}, "UNSUPPORTED_REPO"),
      testProfile: null,
    };
  }
  if (manifest.workspaces !== undefined) {
    return {
      gate: gate("SCOPE_SUPPORTED", "FAIL", "workspaces/monorepos are out of scope", {}, "UNSUPPORTED_REPO"),
      testProfile: null,
    };
  }

  const parsedLock = parseLockfile(lockfileText);
  if (!parsedLock.ok) {
    return {
      gate: gate("SCOPE_SUPPORTED", "FAIL", parsedLock.reason, {}, parsedLock.reasonCode),
      testProfile: null,
    };
  }

  let declaredSpec: string | null = null;
  for (const sec of DEPENDENCY_SECTIONS) {
    const obj = manifest[sec];
    if (isRecord(obj) && typeof obj[targetPackage] === "string") {
      declaredSpec = obj[targetPackage];
      break;
    }
  }
  if (declaredSpec === null) {
    return {
      gate: gate(
        "SCOPE_SUPPORTED",
        "FAIL",
        `${targetPackage} is not declared in dependencies or devDependencies`,
        {},
        "TARGET_NOT_PRESENT",
      ),
      testProfile: null,
    };
  }
  if (!isSupportedSpec(declaredSpec)) {
    return {
      gate: gate(
        "SCOPE_SUPPORTED",
        "FAIL",
        `unsupported dependency spec "${declaredSpec}" for ${targetPackage}`,
        { declaredSpec },
        "UNSUPPORTED_DEPENDENCY",
      ),
      testProfile: null,
    };
  }

  const testDetect = detectTestProfile(manifest, repoFiles);
  if (!testDetect.ok) {
    return {
      gate: gate("SCOPE_SUPPORTED", "FAIL", testDetect.reason, {}, testDetect.reasonCode),
      testProfile: null,
    };
  }

  return {
    gate: gate(
      "SCOPE_SUPPORTED",
      "PASS",
      `single-package npm project with ${testDetect.profile} test profile`,
      { lockfileVersion: parsedLock.lockfile.raw.lockfileVersion, testProfile: testDetect.profile },
    ),
    testProfile: testDetect.profile,
  };
}

function evaluateInstallGate(
  name: "BASELINE_INSTALL" | "CANDIDATE_INSTALL",
  result: CommandRunInput | undefined,
  failCode: ErrorCode,
): GateResult {
  if (!result) {
    return gate(name, "UNKNOWN", "install step was not executed", {}, failCode);
  }
  if (result.timedOut) {
    return gate(name, "FAIL", "offline install timed out", { exitCode: result.exitCode }, "TIMEOUT", result.durationMs ?? 0);
  }
  if (result.exitCode === 0) {
    return gate(name, "PASS", "offline npm ci --ignore-scripts succeeded", { exitCode: 0 }, undefined, result.durationMs ?? 0);
  }
  return gate(
    name,
    "FAIL",
    `offline install exited with code ${result.exitCode}`,
    { exitCode: result.exitCode },
    failCode,
    result.durationMs ?? 0,
  );
}

function evaluateBuildGate(
  name: "BASELINE_BUILD" | "CANDIDATE_BUILD",
  buildResults: ReadonlyArray<{ readonly profileId: string; readonly result: CommandRunInput }>,
  failCode: ErrorCode,
): GateResult {
  if (buildResults.length === 0) {
    return gate(name, "NOT_APPLICABLE", "no build profile applies");
  }
  const totalMs = buildResults.reduce((sum, b) => sum + (b.result.durationMs ?? 0), 0);
  for (const b of buildResults) {
    if (b.result.timedOut) {
      return gate(name, "FAIL", `build profile ${b.profileId} timed out`, { profileId: b.profileId }, "TIMEOUT", totalMs);
    }
    if (b.result.exitCode !== 0) {
      return gate(
        name,
        "FAIL",
        `build profile ${b.profileId} failed with exit code ${b.result.exitCode}`,
        { profileId: b.profileId, exitCode: b.result.exitCode },
        failCode,
        totalMs,
      );
    }
  }
  return gate(
    name,
    "PASS",
    `${buildResults.length} build profile(s) succeeded`,
    { profiles: buildResults.map((b) => b.profileId) },
    undefined,
    totalMs,
  );
}

function evaluateSingleTestGate(
  name: "BASELINE_TESTS" | "CANDIDATE_TESTS",
  parsedRuns: readonly TestRunResult[],
  failCode: ErrorCode,
  totalDurationMs: number,
): GateResult {
  if (parsedRuns.length === 0) {
    return gate(name, "UNKNOWN", "no test execution results available", {}, failCode, totalDurationMs);
  }
  for (const run of parsedRuns) {
    if (!run.consistent) {
      return gate(
        name,
        "UNKNOWN",
        "test reporter counts disagree with exit code or stdout summary",
        { exitCode: run.exitCode, total: run.total, passed: run.passed, failed: run.failed },
        failCode,
        totalDurationMs,
      );
    }
    if (run.total === 0) {
      return gate(name, "FAIL", "test profile ran zero tests", { total: 0 }, "NO_TESTS", totalDurationMs);
    }
    if (run.exitCode !== 0 || run.failed > 0) {
      return gate(
        name,
        "FAIL",
        `${run.failed}/${run.total} test(s) failed (exit code ${run.exitCode})`,
        { exitCode: run.exitCode, passed: run.passed, failed: run.failed, skipped: run.skipped, total: run.total },
        failCode,
        totalDurationMs,
      );
    }
  }
  const first = parsedRuns[0] as TestRunResult;
  return gate(
    name,
    "PASS",
    `${first.passed}/${first.total} test(s) passed`,
    { passed: first.passed, failed: first.failed, skipped: first.skipped, todo: first.todo, total: first.total },
    undefined,
    totalDurationMs,
  );
}

/**
 * Computes all 7 mandatory baseline gates on the trusted host and builds a sealed BaselineReport.
 */
export async function evaluateBaseline(
  input: EvaluateBaselineInput,
  signal: AbortSignal,
): Promise<BaselineReport> {
  throwIfAborted(signal, "evaluate baseline");
  const knownSecrets = input.knownSecrets ?? [];
  const workspaceRoot = input.workspaceRoot ?? "/workspace";

  const scope = evaluateScopeSupported(
    input.manifestText,
    input.lockfileText,
    input.repoFiles,
    input.ctx.alert.packageName,
  );

  const hygieneGate =
    input.lockfileText !== null
      ? evaluateLockfileHygiene(input.lockfileText, input.installScriptAllowlist)
      : gate("LOCKFILE_HYGIENE", "FAIL", "missing package-lock.json", {}, "LOCKFILE_UNSAFE");

  const installGate = evaluateInstallGate("BASELINE_INSTALL", input.installResult, "BASELINE_FAILED");
  const buildGate = evaluateBuildGate("BASELINE_BUILD", input.buildResults, "BASELINE_FAILED");

  const parsedRuns: TestRunResult[] = [];
  let testDurationMs = 0;
  if (scope.testProfile !== null) {
    for (const run of input.testRuns) {
      testDurationMs += run.result.durationMs ?? 0;
      parsedRuns.push(
        parseTestRun({
          profile: scope.testProfile,
          reporterContent: run.reporterContent ?? "",
          exitCode: run.result.exitCode,
          stdout: run.result.stdout,
          stderr: run.result.stderr,
          knownSecrets,
          workspaceRoot,
        }),
      );
    }
  }

  const testsGate = evaluateSingleTestGate("BASELINE_TESTS", parsedRuns, "BASELINE_FAILED", testDurationMs);
  const stabilityGate = evaluateBaselineStability(parsedRuns);

  const osvScan = await sameSessionOsvScan({
    baselineLockfile: input.lockfileText ?? "",
    targetPackage: input.ctx.alert.packageName,
    alert: input.ctx.alert,
    mode: input.osvMode,
    ...(input.osvCassettes ? { cassettes: input.osvCassettes } : {}),
    signal,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });

  const env: EnvFingerprint = {
    executor: input.env.executor,
    patchproofCommit: input.env.patchproofCommit,
    workerImageDigest: input.env.workerImageDigest,
    nodeVersion: input.env.nodeVersion,
    npmVersion: input.env.npmVersion,
    osvFetchedAt: osvScan.osvFetchedAt,
    osvResponseSha256: osvScan.osvResponseSha256,
    registryFetchedAt: input.env.registryFetchedAt,
    advisoryDataSource: osvScan.advisoryDataSource,
  };

  const body: Omit<BaselineReport, "evidenceDigest"> = {
    baseSha: input.ctx.snapshot.baseSha,
    snapshotSha256: input.ctx.snapshot.sha256,
    gates: [
      scope.gate,
      hygieneGate,
      installGate,
      buildGate,
      testsGate,
      stabilityGate,
      osvScan.targetPresentGate,
    ],
    findings: osvScan.baselineFindings,
    tests: parsedRuns,
    protectedPaths: collectProtectedPaths(input.repoFiles),
    lockfileSha256: sha256Hex(input.lockfileText ?? ""),
    env,
  };

  return {
    ...body,
    evidenceDigest: sha256Hex(canonicalJson(body)),
  };
}

function evaluateStandalonePatchPolicy(
  candidate: CandidatePatch,
  digestMatched: boolean,
  protectedOk: boolean,
  edits: readonly FileEdit[],
): GateResult {
  if (!digestMatched) {
    return gate("PATCH_POLICY", "FAIL", "candidate digest mismatch", {}, "PATCH_REJECTED");
  }
  if (!protectedOk) {
    return gate("PATCH_POLICY", "FAIL", "candidate modifies a protected path", {}, "PATCH_REJECTED");
  }
  for (const edit of edits) {
    if (!isSafeRelativePath(edit.path)) {
      return gate("PATCH_POLICY", "FAIL", `unsafe edit path ${edit.path}`, { path: edit.path }, "PATCH_REJECTED");
    }
    if (edit.origin === "repair_agent" && !SOURCE_EXT_RE.test(edit.path)) {
      return gate("PATCH_POLICY", "FAIL", `disallowed repair file extension: ${edit.path}`, { path: edit.path }, "PATCH_REJECTED");
    }
  }
  if (computeCandidateDigest(candidate.baseSha, candidate.edits) !== candidate.digest) {
    return gate("PATCH_POLICY", "FAIL", "candidate digest mismatch", {}, "PATCH_REJECTED");
  }
  return gate("PATCH_POLICY", "PASS", `structural checks passed for ${candidate.edits.length} edit(s)`);
}

function isBaselineSatisfied(baseline: BaselineReport): boolean {
  for (const g of baseline.gates) {
    if (g.status === "PASS") continue;
    if (g.status === "NOT_APPLICABLE" && g.name === "BASELINE_BUILD") continue;
    return false;
  }
  return true;
}

/**
 * Computes all candidate gates on the trusted host per SYSTEM_DESIGN §10 & API_CONTRACTS §2.
 */
export async function evaluateCandidate(
  input: EvaluateCandidateInput,
  signal: AbortSignal,
): Promise<VerificationReport> {
  throwIfAborted(signal, "evaluate candidate");
  const knownSecrets = input.knownSecrets ?? [];
  const workspaceRoot = input.workspaceRoot ?? "/workspace";

  const digestCheck = reconstructAndVerifyDigest({
    snapshotFiles: input.snapshotFiles,
    candidate: input.candidate,
    contentForEdit: input.contentForEdit,
    expectedBaseSha: input.ctx.snapshot.baseSha,
  });

  const patchPolicyGate = evaluateStandalonePatchPolicy(
    input.candidate,
    digestCheck.valid,
    digestCheck.protectedFilesGate.status === "PASS",
    input.candidate.edits,
  );

  const lockHygieneGate =
    input.candidateLockfileText !== null
      ? evaluateLockfileHygiene(input.candidateLockfileText, input.installScriptAllowlist)
      : gate("LOCKFILE_HYGIENE", "FAIL", "missing candidate package-lock.json", {}, "LOCKFILE_UNSAFE");

  const lockScope = evaluateLockfileScope(
    input.baselineLockfileText,
    input.candidateLockfileText ?? "",
    input.ctx.alert.packageName,
  );
  const dependencyChanges: DependencyChange[] = lockScope.changes;

  const installGate = evaluateInstallGate("CANDIDATE_INSTALL", input.installResult, "VERIFICATION_FAILED");
  const buildGate = evaluateBuildGate("CANDIDATE_BUILD", input.buildResults, "VERIFICATION_FAILED");

  const testDetect =
    input.candidateManifestText !== null
      ? detectTestProfile(input.candidateManifestText, [...digestCheck.reconstructedFiles.keys()])
      : { ok: false as const, reasonCode: "UNSUPPORTED_TEST_PROFILE" as const, reason: "missing manifest" };
  const activeProfile: TestProfile | null = testDetect.ok
    ? testDetect.profile
    : input.baseline.tests[0]?.profile ?? null;

  const candidateRuns: TestRunResult[] = [];
  let testDurationMs = 0;
  if (input.testRun && activeProfile !== null) {
    testDurationMs = input.testRun.result.durationMs ?? 0;
    candidateRuns.push(
      parseTestRun({
        profile: activeProfile,
        reporterContent: input.testRun.reporterContent ?? "",
        exitCode: input.testRun.result.exitCode,
        stdout: input.testRun.result.stdout,
        stderr: input.testRun.result.stderr,
        knownSecrets,
        workspaceRoot,
      }),
    );
  }

  const testsGate = evaluateSingleTestGate("CANDIDATE_TESTS", candidateRuns, "VERIFICATION_FAILED", testDurationMs);
  const testSetGate = evaluateTestSetPreserved(input.baseline.tests[0], candidateRuns[0]);

  const osvScan = await sameSessionOsvScan({
    baselineLockfile: input.baselineLockfileText,
    candidateLockfile: input.candidateLockfileText ?? "",
    targetPackage: input.ctx.alert.packageName,
    alert: input.ctx.alert,
    mode: input.osvMode,
    ...(input.osvCassettes ? { cassettes: input.osvCassettes } : {}),
    signal,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });

  const targetRemovedGate =
    osvScan.targetRemovedGate ??
    gate("TARGET_REMOVED", "UNKNOWN", "target removal scan unavailable", {}, "SCAN_UNAVAILABLE");
  const noNewVulnsGate =
    osvScan.noNewVulnerabilitiesGate ??
    gate("NO_NEW_KNOWN_VULNERABILITIES", "UNKNOWN", "new vulnerability scan unavailable", {}, "SCAN_UNAVAILABLE");

  const exercisedGate = evaluateTargetExercised(input.coverageFiles, input.ctx.alert.packageName);

  const failingBuild = input.buildResults.find((b) => b.result.exitCode !== 0)?.result;
  const diagnostics: Diagnostic[] = extractDiagnostics({
    ...(input.installResult && input.installResult.exitCode !== 0 ? { install: input.installResult } : {}),
    ...(failingBuild ? { build: failingBuild } : {}),
    ...(candidateRuns.length > 0 ? { tests: candidateRuns } : {}),
    ...(input.testRun ? { testStdout: input.testRun.result.stdout, testStderr: input.testRun.result.stderr } : {}),
    knownSecrets,
    workspaceRoot,
  }).map((d) => ({
    ...d,
    message: redactSecrets(d.message, knownSecrets),
  }));

  // SYSTEM_DESIGN §6 repairability predicate.
  const repairable =
    isBaselineSatisfied(input.baseline) &&
    installGate.status === "PASS" &&
    targetRemovedGate.status === "PASS" &&
    noNewVulnsGate.status === "PASS" &&
    patchPolicyGate.status === "PASS" &&
    lockScope.gate.status === "PASS" &&
    digestCheck.protectedFilesGate.status === "PASS" &&
    lockHygieneGate.status === "PASS" &&
    digestCheck.digestGate.status === "PASS" &&
    (buildGate.status === "FAIL" || testsGate.status === "FAIL" || testSetGate.status === "FAIL");

  const env: EnvFingerprint = {
    executor: input.env.executor,
    patchproofCommit: input.env.patchproofCommit,
    workerImageDigest: input.env.workerImageDigest,
    nodeVersion: input.env.nodeVersion,
    npmVersion: input.env.npmVersion,
    osvFetchedAt: osvScan.osvFetchedAt,
    osvResponseSha256: osvScan.osvResponseSha256,
    registryFetchedAt: input.env.registryFetchedAt,
    advisoryDataSource: osvScan.advisoryDataSource,
  };

  const body: Omit<VerificationReport, "evidenceDigest"> = {
    baseSha: input.candidate.baseSha,
    candidateDigest: input.candidate.digest,
    attempt: input.candidate.attempt,
    gates: [
      patchPolicyGate,
      digestCheck.digestGate,
      digestCheck.protectedFilesGate,
      lockScope.gate,
      lockHygieneGate,
      installGate,
      buildGate,
      testsGate,
      testSetGate,
      targetRemovedGate,
      noNewVulnsGate,
      exercisedGate,
    ],
    baselineFindings: osvScan.baselineFindings,
    candidateFindings: osvScan.candidateFindings,
    tests: candidateRuns,
    dependencyChanges,
    diagnostics,
    repairable,
    env,
  };

  return {
    ...body,
    evidenceDigest: sha256Hex(canonicalJson(body)),
  };
}
