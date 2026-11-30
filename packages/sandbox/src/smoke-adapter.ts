import { canonicalJson, gatesForPhase, throwIfAborted } from "@patchproof/contracts";
import type {
  BaselineReport,
  CandidatePatch,
  ContentStore,
  Diagnostic,
  EditOrigin,
  EnvFingerprint,
  ErrorCode,
  FileEdit,
  GateName,
  GatePhase,
  GateResult,
  GateStatus,
  RunContext,
  SandboxAdapter,
  ScanFinding,
  SnapshotRef,
  TestRunResult,
  VerificationReport,
} from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";

/**
 * SMOKE adapter: deterministic, simulated verification for wiring the control plane before the
 * real worker exists. Every gate summary and the env fingerprint say SMOKE. Smoke evidence must
 * never authorize a live publication (policy checks env.executor).
 */
export type SmokeScenario = "clean" | "repairable" | "broken_baseline";

export const SMOKE_SUMMARY = "SMOKE: simulated, not independent verification";

const FIXED_TIME = "2026-01-01T00:00:00.000Z";
const FROM_VERSION = "1.0.0";

export interface SmokeSandboxOptions {
  scenario: SmokeScenario;
  packageName: string;
  /** When given, edit contents are also written here (the control plane's content store). */
  store?: ContentStore;
}

export class SmokeSandboxAdapter implements SandboxAdapter {
  readonly executor = "smoke" as const;
  private readonly files: Record<string, string>;
  private readonly content = new Map<string, string>();

  constructor(private readonly options: SmokeSandboxOptions) {
    this.files = initialFiles(options.packageName);
  }

  async baseline(ctx: RunContext, signal: AbortSignal): Promise<BaselineReport> {
    throwIfAborted(signal, "smoke baseline");
    const broken = this.options.scenario === "broken_baseline";
    const gates = phaseGates("baseline", (name) =>
      broken && name === "BASELINE_TESTS" ? ["FAIL", "BASELINE_FAILED"] : ["PASS"],
    );
    const runs = broken ? [testRun(1), testRun(1)] : [testRun(0), testRun(0)];
    const findings: ScanFinding[] = [
      {
        advisoryId: ctx.alert.advisoryId,
        aliases: ctx.alert.aliases,
        packageName: this.options.packageName,
        version: FROM_VERSION,
        lockfilePath: `node_modules/${this.options.packageName}`,
      },
    ];
    const lockfile = this.files["package-lock.json"] ?? "";
    const report: Omit<BaselineReport, "evidenceDigest"> = {
      baseSha: ctx.snapshot.baseSha,
      snapshotSha256: ctx.snapshot.sha256,
      gates,
      findings,
      tests: runs,
      protectedPaths: ["package.json", "package-lock.json", "test/index.test.js"],
      lockfileSha256: sha256Hex(lockfile),
      env: smokeEnv(),
    };
    return { ...report, evidenceDigest: sha256Hex(canonicalJson(report)) };
  }

  async prepareBump(
    ctx: RunContext,
    _baseline: BaselineReport,
    toVersion: string,
    signal: AbortSignal,
  ): Promise<CandidatePatch> {
    throwIfAborted(signal, "smoke bump");
    const pkg = this.options.packageName;
    const edits = [
      await this.edit("package.json", packageJson(pkg, toVersion), "dependency_bump"),
      await this.edit("package-lock.json", lockfileFor(pkg, toVersion), "dependency_bump"),
    ];
    return {
      baseSha: ctx.snapshot.baseSha,
      attempt: 1,
      targetPackage: pkg,
      fromVersion: FROM_VERSION,
      toVersion,
      majorUpgrade: majorOf(toVersion) > majorOf(FROM_VERSION),
      edits,
      digest: computeCandidateDigest(ctx.snapshot.baseSha, edits),
    };
  }

  async verify(
    ctx: RunContext,
    candidate: CandidatePatch,
    baseline: BaselineReport,
    signal: AbortSignal,
  ): Promise<VerificationReport> {
    throwIfAborted(signal, "smoke verify");
    const digestOk =
      candidate.baseSha === ctx.snapshot.baseSha &&
      computeCandidateDigest(candidate.baseSha, candidate.edits) === candidate.digest;
    const hasRepair = candidate.edits.some((e) => e.origin === "repair_agent");
    const testsFail = this.options.scenario === "repairable" && !hasRepair;

    const gates = phaseGates("candidate", (name) => {
      if (name === "CANDIDATE_DIGEST_MATCH") return digestOk ? ["PASS"] : ["FAIL", "VERIFICATION_FAILED"];
      if (name === "TARGET_EXERCISED") return ["NOT_APPLICABLE"];
      if (testsFail && name === "CANDIDATE_TESTS") return ["FAIL", "VERIFICATION_FAILED"];
      if (testsFail && name === "TEST_SET_PRESERVED") return ["FAIL", "TEST_SET_REDUCED"];
      return ["PASS"];
    });
    const diagnostics: Diagnostic[] = testsFail
      ? [
          {
            kind: "test_failure",
            file: "test/index.test.js",
            testName: "smoke passes",
            message: "TypeError: lib.format is not a function (simulated)",
          },
        ]
      : [];
    const report: Omit<VerificationReport, "evidenceDigest"> = {
      baseSha: candidate.baseSha,
      candidateDigest: candidate.digest,
      attempt: candidate.attempt,
      gates,
      baselineFindings: baseline.findings,
      candidateFindings: [],
      tests: [testRun(testsFail ? 1 : 0)],
      dependencyChanges: [
        {
          lockfilePath: `node_modules/${candidate.targetPackage}`,
          name: candidate.targetPackage,
          from: candidate.fromVersion,
          to: candidate.toVersion,
          kind: "changed",
          inTargetClosure: true,
        },
      ],
      diagnostics,
      repairable: testsFail && digestOk,
      env: smokeEnv(),
    };
    return { ...report, evidenceDigest: sha256Hex(canonicalJson(report)) };
  }

  async readSnapshotFile(_snapshot: SnapshotRef, path: string): Promise<string | null> {
    return this.files[path] ?? null;
  }

  async listSnapshotFiles(_snapshot: SnapshotRef): Promise<string[]> {
    return Object.keys(this.files).sort();
  }

  /** Content of an edit's ContentRef (smoke keeps it in memory). */
  contentFor(sha256: string): string | null {
    return this.content.get(sha256) ?? null;
  }

  async kill(_runId: string): Promise<{ killed: number; durationMs: number }> {
    return { killed: 0, durationMs: 0 };
  }

  async cleanup(_runId: string): Promise<void> {}

  private async edit(path: string, after: string, origin: EditOrigin): Promise<FileEdit> {
    const before = this.files[path] ?? "";
    const afterSha256 = sha256Hex(after);
    this.content.set(afterSha256, after);
    await this.options.store?.put(after);
    return {
      path,
      operation: "replace",
      beforeSha256: sha256Hex(before),
      afterSha256,
      afterGitBlobSha: gitBlobSha(after),
      content: { sha256: afterSha256, sizeBytes: Buffer.byteLength(after, "utf8") },
      origin,
    };
  }
}

function phaseGates(
  phase: GatePhase,
  decide: (name: GateName) => [GateStatus] | [GateStatus, ErrorCode],
): GateResult[] {
  return gatesForPhase(phase).map((spec) => {
    const [status, reasonCode] = decide(spec.name);
    const result: GateResult = {
      name: spec.name,
      status,
      durationMs: 0,
      summary: SMOKE_SUMMARY,
      evidence: { smoke: true },
    };
    if (reasonCode) result.reasonCode = reasonCode;
    return result;
  });
}

function testRun(failed: number): TestRunResult {
  const file = "test/index.test.js";
  const names = ["smoke passes", "smoke formats output"];
  const cases = names.map((fullName, i) => ({
    id: sha256Hex(`${file}::${fullName}`),
    file,
    fullName,
    status: i < failed ? ("failed" as const) : ("passed" as const),
  }));
  return {
    profile: "node_test",
    exitCode: failed > 0 ? 1 : 0,
    passed: names.length - failed,
    failed,
    skipped: 0,
    todo: 0,
    total: names.length,
    cases,
    reporterSha256: sha256Hex(canonicalJson(cases)),
    consistent: true,
  };
}

function smokeEnv(): EnvFingerprint {
  return {
    executor: "smoke",
    patchproofCommit: "smoke",
    workerImageDigest: "smoke",
    nodeVersion: "smoke",
    npmVersion: "smoke",
    osvFetchedAt: FIXED_TIME,
    osvResponseSha256: sha256Hex("smoke-osv"),
    registryFetchedAt: FIXED_TIME,
    advisoryDataSource: "fixture_synthetic",
  };
}

function majorOf(version: string): number {
  return Number.parseInt(version.split(".")[0] ?? "0", 10);
}

function packageJson(pkg: string, version: string): string {
  const manifest = { name: "smoke-app", version: "1.0.0", private: true, dependencies: { [pkg]: `^${version}` } };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function lockfileFor(pkg: string, version: string): string {
  const base = pkg.includes("/") ? pkg.split("/")[1] : pkg;
  const lock = {
    name: "smoke-app",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "smoke-app", version: "1.0.0", dependencies: { [pkg]: `^${version}` } },
      [`node_modules/${pkg}`]: {
        version,
        resolved: `https://registry.npmjs.org/${pkg}/-/${base}-${version}.tgz`,
        integrity: `sha512-SMOKE${version}`,
      },
    },
  };
  return `${JSON.stringify(lock, null, 2)}\n`;
}

function initialFiles(pkg: string): Record<string, string> {
  return {
    "package.json": packageJson(pkg, FROM_VERSION),
    "package-lock.json": lockfileFor(pkg, FROM_VERSION),
    "src/index.js": `const lib = require(${JSON.stringify(pkg)});\nmodule.exports = { run: () => lib.format("ok") };\n`,
    "test/index.test.js": [
      'const test = require("node:test");',
      'const assert = require("node:assert");',
      'const { run } = require("../src/index.js");',
      'test("smoke passes", () => assert.ok(run()));',
      'test("smoke formats output", () => assert.equal(typeof run(), "string"));',
      "",
    ].join("\n"),
  };
}
