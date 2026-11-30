import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  type BaselineReport,
  type CandidatePatch,
  type EvidenceBundle,
  type FileEdit,
  type NormalizedAlert,
  type OsvVuln,
  type RunContext,
} from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import {
  evaluateBaseline,
  evaluateBaselineStability,
  evaluateCandidate,
  evaluateLockfileHygiene,
  evaluateLockfileScope,
  evaluateTargetExercised,
  evaluateTestSetPreserved,
  extractDiagnostics,
  isSupportedSpec,
  parseJestReport,
  parseJunitReport,
  parseLockfile,
  parseVitestReport,
  reconstructAndVerifyDigest,
  redactSecrets,
  replayEvidence,
  rewriteSpecPreservingOperator,
  sameSessionOsvScan,
  satisfiesRange,
} from "../src/index";

const signal = new AbortController().signal;
const BASE_SHA = "a".repeat(40);
const RUN_ID = "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b";
const REPO_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function makeAlert(overrides: Partial<NormalizedAlert> = {}): NormalizedAlert {
  return {
    schemaVersion: 2,
    trigger: "sandbox",
    deliveryId: "sandbox-1",
    externalAlertId: "1",
    repo: {
      id: REPO_ID,
      providerRepoId: "fixture:clean-bump",
      owner: "fixtures",
      name: "clean-bump",
      defaultBranch: "main",
      mode: "sandbox",
    },
    advisoryId: "GHSA-35jh-r3h4-6jhm",
    aliases: ["CVE-2021-23337"],
    packageName: "lodash",
    ecosystem: "npm",
    vulnerableRange: "< 4.17.21",
    firstPatchedVersion: "4.17.21",
    severity: "HIGH",
    synthetic: false,
    ...overrides,
  };
}

function makeCtx(alert: NormalizedAlert = makeAlert()): RunContext {
  return {
    runId: RUN_ID,
    generation: 1,
    alert,
    snapshot: {
      repoId: REPO_ID,
      baseSha: BASE_SHA,
      snapshotId: "fixture:clean-bump",
      sha256: "b".repeat(64),
    },
  };
}

function makeEdit(path: string, before: string, after: string, origin: FileEdit["origin"]): FileEdit {
  const afterSha256 = sha256Hex(after);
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

const LODASH_VULN: OsvVuln = {
  id: "GHSA-35jh-r3h4-6jhm",
  aliases: ["CVE-2021-23337"],
  modified: "2026-01-01T00:00:00.000Z",
  affected: [
    {
      package: { name: "lodash", ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
    },
  ],
};

function makeLock(entries: Record<string, Record<string, unknown>>, deps: Record<string, string> = { lodash: "4.17.20" }): string {
  return JSON.stringify(
    {
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "app", version: "1.0.0", dependencies: deps },
        ...entries,
      },
    },
    null,
    2,
  );
}

const VALID_JUNIT = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="adds numbers" time="0.002" classname="test" file="test/index.test.js"/>
  <testcase name="formats text" time="0.001" classname="test" file="test/index.test.js"/>
</testsuites>`;

const VALID_STDOUT = `# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n`;

describe("semver and spec rewriting", () => {
  it("evaluates ranges and preserves spec operators while rejecting unsafe specs", () => {
    expect(satisfiesRange("4.17.20", ">= 4.0.0, < 4.17.21")).toBe(true);
    expect(satisfiesRange("4.17.21", ">= 4.0.0, < 4.17.21")).toBe(false);
    expect(rewriteSpecPreservingOperator("^1.0.2", "2.0.1")).toBe("^2.0.1");
    expect(rewriteSpecPreservingOperator("~1.0.2", "1.0.5")).toBe("~1.0.5");
    expect(rewriteSpecPreservingOperator("4.17.20", "4.17.21")).toBe("4.17.21");

    for (const bad of ["git+https://github.com/a/b.git", "file:../x", "link:../y", "*", "latest", "workspace:*", "npm:other@1.0.0"]) {
      expect(isSupportedSpec(bad)).toBe(false);
      expect(() => rewriteSpecPreservingOperator(bad, "1.0.0")).toThrow();
    }
  });
});

describe("lockfile hygiene and scope (T14, T39)", () => {
  it("rejects non-registry, missing integrity, and unallowlisted install scripts (T14)", () => {
    const gitLock = makeLock({
      "node_modules/bad": { version: "1.0.0", resolved: "git+https://github.com/a/b.git" },
    });
    expect(evaluateLockfileHygiene(gitLock, [])).toMatchObject({ status: "FAIL", reasonCode: "LOCKFILE_UNSAFE" });

    const scriptLock = makeLock({
      "node_modules/evil": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz",
        integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        hasInstallScript: true,
      },
    });
    expect(evaluateLockfileHygiene(scriptLock, ["esbuild", "fsevents"])).toMatchObject({
      status: "FAIL",
      reasonCode: "INSTALL_SCRIPT_REQUIRED",
    });

    const allowlistedLock = makeLock({
      "node_modules/esbuild": {
        version: "0.28.2",
        resolved: "https://registry.npmjs.org/esbuild/-/esbuild-0.28.2.tgz",
        integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        hasInstallScript: true,
      },
    });
    expect(evaluateLockfileHygiene(allowlistedLock, ["esbuild", "fsevents"]).status).toBe("PASS");
  });

  it("fails LOCKFILE_SCOPE when packages outside target closure change (T39)", () => {
    const base = parseLockfile(
      makeLock(
        {
          "node_modules/lodash": {
            version: "4.17.20",
            resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",
            integrity: "sha512-AAA==",
          },
          "node_modules/unrelated": {
            version: "1.0.0",
            resolved: "https://registry.npmjs.org/unrelated/-/unrelated-1.0.0.tgz",
            integrity: "sha512-BBB==",
          },
        },
        { lodash: "4.17.20", unrelated: "1.0.0" },
      ),
    );
    const outOfScope = parseLockfile(
      makeLock(
        {
          "node_modules/lodash": {
            version: "4.17.21",
            resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
            integrity: "sha512-CCC==",
          },
          "node_modules/unrelated": {
            version: "2.0.0",
            resolved: "https://registry.npmjs.org/unrelated/-/unrelated-2.0.0.tgz",
            integrity: "sha512-DDD==",
          },
        },
        { lodash: "4.17.21", unrelated: "1.0.0" },
      ),
    );
    expect(base.ok && outOfScope.ok).toBe(true);
    if (!base.ok || !outOfScope.ok) return;

    const scopeRes = evaluateLockfileScope(base.lockfile, outOfScope.lockfile, "lodash");
    expect(scopeRes.gate).toMatchObject({ status: "FAIL", reasonCode: "LOCKFILE_OUT_OF_SCOPE" });
  });
});

describe("test parsers, stability and preservation (T13, T17, T52)", () => {
  it("flags reporter counts inconsistent with exit code or stdout summary (T52)", () => {
    const ok = parseJunitReport({ reporterContent: VALID_JUNIT, exitCode: 0, stdout: VALID_STDOUT });
    expect(ok.consistent).toBe(true);
    expect(ok.total).toBe(2);

    const exitMismatch = parseJunitReport({ reporterContent: VALID_JUNIT, exitCode: 1, stdout: VALID_STDOUT });
    expect(exitMismatch.consistent).toBe(false);

    const stdoutMismatch = parseJunitReport({
      reporterContent: VALID_JUNIT,
      exitCode: 0,
      stdout: "# tests 3\n# pass 3\n# fail 0\n",
    });
    expect(stdoutMismatch.consistent).toBe(false);

    const vitestMismatch = parseVitestReport({
      reporterContent: JSON.stringify({
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        testResults: [{ name: "a.test.ts", assertionResults: [{ title: "t1", status: "passed" }] }],
      }),
      exitCode: 1,
    });
    expect(vitestMismatch.consistent).toBe(false);

    const jestOk = parseJestReport({
      reporterContent: JSON.stringify({
        numTotalTests: 1,
        numPassedTests: 1,
        numFailedTests: 0,
        testResults: [{ name: "a.test.js", assertionResults: [{ title: "t1", status: "passed" }] }],
      }),
      exitCode: 0,
    });
    expect(jestOk.consistent).toBe(true);
  });

  it("detects flaky baseline runs (T13) and reduced/skipped candidate test sets (T17)", () => {
    const r1 = parseJunitReport({ reporterContent: VALID_JUNIT, exitCode: 0, stdout: VALID_STDOUT });
    const r2 = parseJunitReport({ reporterContent: VALID_JUNIT, exitCode: 0, stdout: VALID_STDOUT });
    expect(evaluateBaselineStability([r1, r2]).status).toBe("PASS");

    const flipped = parseJunitReport({
      reporterContent: VALID_JUNIT.replace('name="formats text"', 'name="formats text"><failure message="boom"/></testcase><!--'),
      exitCode: 1,
    });
    expect(evaluateBaselineStability([r1, flipped]).status).not.toBe("PASS");

    const reducedJunit = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="adds numbers" time="0.002" classname="test" file="test/index.test.js"/>
  <testcase name="formats text" time="0.001" classname="test" file="test/index.test.js"><skipped/></testcase>
</testsuites>`;
    const candSkipped = parseJunitReport({ reporterContent: reducedJunit, exitCode: 0 });
    expect(evaluateTestSetPreserved(r1, candSkipped)).toMatchObject({
      status: "FAIL",
      reasonCode: "TEST_SET_REDUCED",
    });
  });
});

describe("same-session OSV scan (T15, T16)", () => {
  it("fails TARGET_REMOVED when a nested vulnerable copy remains (T15) and fails on new vulns (T16)", async () => {
    const baseLock = makeLock({
      "node_modules/lodash": { version: "4.17.20", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz", integrity: "sha512-AA==" },
    });
    const candNestedVuln = makeLock({
      "node_modules/lodash": { version: "4.17.21", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz", integrity: "sha512-BB==" },
      "node_modules/other/node_modules/lodash": { version: "4.17.20", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz", integrity: "sha512-AA==" },
    });
    const resNested = await sameSessionOsvScan({
      baselineLockfile: baseLock,
      candidateLockfile: candNestedVuln,
      targetPackage: "lodash",
      alert: makeAlert(),
      mode: "osv_recorded",
      cassettes: [LODASH_VULN],
      signal,
    });
    expect(resNested.targetRemovedGate).toMatchObject({ status: "FAIL", reasonCode: "TRANSITIVE_REMAINS" });

    const newVuln: OsvVuln = {
      id: "GHSA-new-0000-0001",
      aliases: [],
      modified: "2026-01-01T00:00:00.000Z",
      affected: [{ package: { name: "lodash", ecosystem: "npm" }, versions: ["4.17.21"] }],
    };
    const candCleanLock = makeLock({
      "node_modules/lodash": { version: "4.17.21", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz", integrity: "sha512-BB==" },
    });
    const resNewVuln = await sameSessionOsvScan({
      baselineLockfile: baseLock,
      candidateLockfile: candCleanLock,
      targetPackage: "lodash",
      alert: makeAlert(),
      mode: "osv_recorded",
      cassettes: [LODASH_VULN, newVuln],
      signal,
    });
    expect(resNewVuln.noNewVulnerabilitiesGate).toMatchObject({ status: "FAIL", reasonCode: "NEW_VULNERABILITY" });

    const res503 = await sameSessionOsvScan({
      baselineLockfile: baseLock,
      targetPackage: "lodash",
      alert: makeAlert(),
      mode: "osv_recorded",
      cassettes: { status: 503, error: "upstream 503", vulns: [] },
      signal,
    });
    expect(res503.targetPresentGate).toMatchObject({ status: "UNKNOWN", reasonCode: "SCAN_UNAVAILABLE" });
  });
});

describe("digest verification, diagnostics, coverage and replay (T18, T51)", () => {
  it("redacts canary secrets and host paths from diagnostics", () => {
    const canary = "CANARY_SECRET_XYZ_987654";
    const diags = extractDiagnostics({
      build: {
        exitCode: 2,
        stdout: `src/index.ts(4,12): error TS2339: Property 'format' does not exist with ${canary} at C:\\Users\\Parth\\secret.txt`,
        stderr: "",
      },
      knownSecrets: [canary],
    });
    expect(diags[0]).toMatchObject({ kind: "type_error", file: "src/index.ts", line: 4, code: "TS2339" });
    expect(diags[0]?.message).not.toContain(canary);
    expect(diags[0]?.message).not.toContain("Parth");
    expect(redactSecrets(`token=ghp_${"a".repeat(24)} ${canary}`, [canary])).not.toContain(canary);
  });

  it("evaluates TARGET_EXERCISED from NODE_V8_COVERAGE", () => {
    const covPass = JSON.stringify({
      result: [{ url: "file:///workspace/node_modules/lodash/lodash.js", functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] }],
    });
    expect(evaluateTargetExercised([covPass], "lodash").status).toBe("PASS");

    const covMocked = JSON.stringify({
      result: [{ url: "file:///workspace/src/index.js", functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] }],
    });
    expect(evaluateTargetExercised([covMocked], "lodash").status).toBe("FAIL");
  });

  it("replays a valid evidence bundle and detects tampering (T18, T51)", async () => {
    const beforePkg = JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node --test" }, dependencies: { lodash: "4.17.20" } });
    const afterPkg = JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node --test" }, dependencies: { lodash: "4.17.21" } });
    const beforeLock = makeLock({
      "node_modules/lodash": { version: "4.17.20", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz", integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" },
    });
    const afterLock = makeLock(
      {
        "node_modules/lodash": { version: "4.17.21", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz", integrity: "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==" },
      },
      { lodash: "4.17.21" },
    );

    const ctx = makeCtx();
    const env = {
      executor: "docker_worker" as const,
      patchproofCommit: "test",
      workerImageDigest: "sha256:test",
      nodeVersion: "v24.21.0",
      npmVersion: "11.19.0",
      registryFetchedAt: "2026-11-30T00:00:00.000Z",
    };

    const baseline: BaselineReport = await evaluateBaseline(
      {
        ctx,
        manifestText: beforePkg,
        lockfileText: beforeLock,
        repoFiles: ["package.json", "package-lock.json", "src/index.js", "test/index.test.js"],
        installScriptAllowlist: ["esbuild", "fsevents"],
        installResult: { exitCode: 0, stdout: "", stderr: "" },
        buildResults: [],
        testRuns: [
          { result: { exitCode: 0, stdout: VALID_STDOUT, stderr: "" }, reporterContent: VALID_JUNIT },
          { result: { exitCode: 0, stdout: VALID_STDOUT, stderr: "" }, reporterContent: VALID_JUNIT },
        ],
        osvMode: "osv_recorded",
        osvCassettes: { recordedAt: "2026-11-30T00:00:00.000Z", vulns: [LODASH_VULN] },
        env,
      },
      signal,
    );
    expect(baseline.gates.every((g) => g.status === "PASS" || g.status === "NOT_APPLICABLE")).toBe(true);

    const edits = [
      makeEdit("package.json", beforePkg, afterPkg, "dependency_bump"),
      makeEdit("package-lock.json", beforeLock, afterLock, "dependency_bump"),
    ];
    const candidate: CandidatePatch = {
      baseSha: BASE_SHA,
      attempt: 1,
      targetPackage: "lodash",
      fromVersion: "4.17.20",
      toVersion: "4.17.21",
      majorUpgrade: false,
      edits,
      digest: computeCandidateDigest(BASE_SHA, edits),
    };
    const snapshotFiles = new Map([
      ["package.json", beforePkg],
      ["package-lock.json", beforeLock],
      ["src/index.js", "module.exports = {};"],
      ["test/index.test.js", "test('x', () => {});"],
    ]);
    const contentMap = new Map(edits.map((e, i) => [e.content.sha256, i === 0 ? afterPkg : afterLock]));

    const report = await evaluateCandidate(
      {
        ctx,
        candidate,
        baseline,
        snapshotFiles,
        contentForEdit: contentMap,
        baselineManifestText: beforePkg,
        baselineLockfileText: beforeLock,
        candidateManifestText: afterPkg,
        candidateLockfileText: afterLock,
        installScriptAllowlist: ["esbuild", "fsevents"],
        installResult: { exitCode: 0, stdout: "", stderr: "" },
        buildResults: [],
        testRun: { result: { exitCode: 0, stdout: VALID_STDOUT, stderr: "" }, reporterContent: VALID_JUNIT },
        coverageFiles: null,
        osvMode: "osv_recorded",
        osvCassettes: { recordedAt: "2026-11-30T00:00:00.000Z", vulns: [LODASH_VULN] },
        env,
      },
      signal,
    );
    expect(report.gates.find((g) => g.name === "CANDIDATE_DIGEST_MATCH")?.status).toBe("PASS");

    const bundle: EvidenceBundle = {
      schemaVersion: 2,
      runId: RUN_ID,
      generation: 1,
      mode: "sandbox",
      alert: ctx.alert,
      triage: { eligible: true, score: 100, selectedVersion: "4.17.21", majorUpgrade: false, rejectedVersions: [], dataConflicts: [] },
      snapshot: ctx.snapshot,
      baseline,
      attempts: [{ candidate, report }],
      publicationGates: [],
      finalState: "SUCCEEDED",
      auditHeadHash: "c".repeat(64),
      generatedAt: "2026-11-30T00:00:00.000Z",
    };

    const replayed = await replayEvidence(bundle, signal, { snapshotFiles, contentForEdit: contentMap });
    expect(replayed).toEqual({ digestMatches: true, gateDiffs: [] });

    const tampered: EvidenceBundle = {
      ...bundle,
      attempts: [{ candidate: { ...candidate, digest: "f".repeat(64) }, report }],
    };
    const tamperedReplay = await replayEvidence(tampered, signal);
    expect(tamperedReplay.digestMatches).toBe(false);
    expect(tamperedReplay.gateDiffs).toContainEqual({
      gate: "CANDIDATE_DIGEST_MATCH",
      recorded: "PASS",
      replayed: "FAIL",
    });

    await expect(replayEvidence({} as EvidenceBundle, signal)).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Direct digest check on tampered candidate (T18).
    const badDigest = reconstructAndVerifyDigest({
      snapshotFiles,
      candidate: { ...candidate, digest: "f".repeat(64) },
      contentForEdit: contentMap,
      expectedBaseSha: BASE_SHA,
    });
    expect(badDigest.digestGate.status).toBe("FAIL");

    // Verify canonicalJson import stays consistent with hash digest.
    expect(sha256Hex(canonicalJson({ ok: true }))).toHaveLength(64);
  });
});
