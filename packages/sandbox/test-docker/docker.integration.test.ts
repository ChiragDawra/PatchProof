import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CandidatePatch, EvidenceBundle, FileEdit, NormalizedAlert, RunContext } from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import { replayEvidence } from "../../verifier/src/index";
import {
  computeSnapshotDigestFromDir,
  DockerLauncher,
  DockerSandboxAdapter,
  listContainerDir,
  readContainerFile,
  type SandboxContentStore,
} from "../src/index";

const FIXTURES_DIR = resolve(fileURLToPath(new URL("../../../fixtures", import.meta.url)));
const WORKER_IMAGE = process.env.WORKER_IMAGE ?? "patchproof-worker:local";
const BASE_SHA = "b".repeat(40);
const REPO_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const tempDirs: string[] = [];
const adaptersToCleanup: Array<{ adapter: DockerSandboxAdapter; runId: string }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryStore(): SandboxContentStore {
  const map = new Map<string, string>();
  return {
    put: async (content: string) => {
      const sha256 = sha256Hex(content);
      map.set(sha256, content);
      return { sha256, sizeBytes: Buffer.byteLength(content, "utf8") };
    },
    get: async (sha256: string) => map.get(sha256) ?? null,
  };
}

async function makeFixtureContext(fixtureId: string, runId: string): Promise<RunContext> {
  const fixtureDir = join(FIXTURES_DIR, fixtureId);
  const rawFixture = JSON.parse(readFileSync(join(fixtureDir, "fixture.json"), "utf8")) as {
    synthetic?: boolean;
    alert: {
      advisoryId: string;
      aliases?: string[];
      packageName: string;
      vulnerableRange: string;
      firstPatchedVersion: string | null;
      severity: NormalizedAlert["severity"];
      externalAlertId?: string;
    };
  };
  const { sha256 } = await computeSnapshotDigestFromDir(fixtureDir);
  return {
    runId,
    generation: 1,
    alert: {
      schemaVersion: 2,
      trigger: "sandbox",
      deliveryId: `docker-test:${fixtureId}:${runId}`,
      externalAlertId: rawFixture.alert.externalAlertId ?? "1",
      repo: {
        id: REPO_ID,
        providerRepoId: `fixture:${fixtureId}`,
        owner: "fixtures",
        name: fixtureId,
        defaultBranch: "main",
        mode: "sandbox",
      },
      advisoryId: rawFixture.alert.advisoryId,
      aliases: rawFixture.alert.aliases ?? [],
      packageName: rawFixture.alert.packageName,
      ecosystem: "npm",
      vulnerableRange: rawFixture.alert.vulnerableRange,
      firstPatchedVersion: rawFixture.alert.firstPatchedVersion,
      severity: rawFixture.alert.severity,
      synthetic: Boolean(rawFixture.synthetic),
    },
    snapshot: {
      repoId: REPO_ID,
      baseSha: BASE_SHA,
      snapshotId: `fixture:${fixtureId}`,
      sha256,
    },
  };
}

function createAdapter(opts: {
  timeoutSeconds?: number;
  knownSecrets?: string[];
  store?: SandboxContentStore;
} = {}): DockerSandboxAdapter {
  return new DockerSandboxAdapter({
    workerImage: WORKER_IMAGE,
    memoryMb: 1024,
    cpus: 2,
    pidsLimit: 256,
    commandTimeoutSeconds: opts.timeoutSeconds ?? 120,
    installScriptAllowlist: ["esbuild", "fsevents"],
    fixturesDir: FIXTURES_DIR,
    contentStore: opts.store ?? makeMemoryStore(),
    workspaceBaseDir: makeTempDir("pp-docker-ws-"),
    cacheBaseDir: makeTempDir("pp-docker-cache-"),
    osvMode: "cassette",
    knownSecrets: opts.knownSecrets ?? [],
  });
}

afterEach(async () => {
  while (adaptersToCleanup.length > 0) {
    const entry = adaptersToCleanup.pop();
    if (entry) await entry.adapter.cleanup(entry.runId).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Docker worker integration (real containers)", () => {
  it("verifies worker readiness, --network none isolation, uid 10001 and zero host secret leakage (T47)", async () => {
    const canary = "CANARY_SECRET_DOCKER_998877";
    process.env.CANARY_SECRET = canary;
    try {
      const launcher = new DockerLauncher({
        workerImage: WORKER_IMAGE,
        memoryMb: 512,
        cpus: 1,
        pidsLimit: 128,
        commandTimeoutSeconds: 30,
        knownSecrets: [canary],
      });
      const readiness = await launcher.checkWorkerReadiness(WORKER_IMAGE);
      expect(readiness.ready).toBe(true);
      expect(readiness.dockerAvailable).toBe(true);
      expect(readiness.imagePresent).toBe(true);
      expect(readiness.networkIsolated).toBe(true);
      expect(readiness.nodeVersion).toBe("v24.21.0");
      expect(readiness.npmVersion).toBe("11.19.0");

      const res = await launcher.runExec(
        {
          runId: "11111111-1111-4111-8111-111111111111",
          argv: [
            "node",
            "-e",
            "console.log(JSON.stringify({uid: process.getuid(), envKeys: Object.keys(process.env), hasCanary: JSON.stringify(process.env).includes('CANARY_SECRET_DOCKER')}))",
          ],
        },
        new AbortController().signal,
      );
      expect(res.exitCode).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { uid: number; hasCanary: boolean };
      expect(parsed.uid).toBe(10001);
      expect(parsed.hasCanary).toBe(false);
    } finally {
      delete process.env.CANARY_SECRET;
    }
  });

  it("rejects links to host files that test code plants in /out", async () => {
    const out = makeTempDir("pp-docker-out-");
    chmodSync(out, 0o777);
    const hostDir = makeTempDir("pp-docker-host-");
    const hostFile = join(hostDir, "host.json");
    writeFileSync(hostFile, "HOST_SECRET");

    const launcher = new DockerLauncher({
      workerImage: WORKER_IMAGE,
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 128,
      commandTimeoutSeconds: 30,
    });
    const plant =
      "const fs = require('node:fs'); fs.symlinkSync(process.argv[1], '/out/junit.xml'); fs.symlinkSync(process.argv[2], '/out/cov');";
    const res = await launcher.runExec(
      { runId: "55555555-5555-4555-8555-555555555555", outDir: out, argv: ["node", "-e", plant, hostFile, hostDir] },
      new AbortController().signal,
    );
    expect(res.exitCode).toBe(0);
    // The link really leaves the sandbox on the host: a plain read follows it.
    expect(readFileSync(join(out, "junit.xml"), "utf8")).toBe("HOST_SECRET");

    await expect(readContainerFile(join(out, "junit.xml"))).rejects.toMatchObject({ code: "UNSUPPORTED_REPO" });
    await expect(listContainerDir(join(out, "cov"))).rejects.toMatchObject({ code: "UNSUPPORTED_REPO" });
  });

  it("runs clean-bump baseline, bump, verify, and replay (T11, T51)", async () => {
    const runId = "22222222-2222-4222-8222-222222222222";
    const store = makeMemoryStore();
    const adapter = createAdapter({ store });
    adaptersToCleanup.push({ adapter, runId });

    const ctx = await makeFixtureContext("clean-bump", runId);
    const signal = new AbortController().signal;

    const baseline = await adapter.baseline(ctx, signal);
    expect(baseline.env.executor).toBe("docker_worker");
    expect(baseline.tests).toHaveLength(2);
    expect(baseline.gates.every((g) => g.status === "PASS" || g.status === "NOT_APPLICABLE")).toBe(true);

    const candidate = await adapter.prepareBump(ctx, baseline, "4.17.21", signal);
    expect(candidate.majorUpgrade).toBe(false);
    expect(candidate.edits).toHaveLength(2);

    const report = await adapter.verify(ctx, candidate, baseline, signal);
    expect(report.gates.filter((g) => g.name !== "PATCH_POLICY").every((g) => g.status === "PASS" || g.status === "NOT_APPLICABLE")).toBe(true);
    expect(report.gates.find((g) => g.name === "TARGET_REMOVED")?.status).toBe("PASS");

    const bundle: EvidenceBundle = {
      schemaVersion: 2,
      runId,
      generation: 1,
      mode: "sandbox",
      alert: ctx.alert,
      triage: { eligible: true, score: 100, selectedVersion: "4.17.21", majorUpgrade: false, rejectedVersions: [], dataConflicts: [] },
      snapshot: ctx.snapshot,
      baseline,
      attempts: [{ candidate, report }],
      publicationGates: [],
      finalState: "SUCCEEDED",
      auditHeadHash: "d".repeat(64),
      generatedAt: "2026-11-30T00:00:00.000Z",
    };
    const replay = await replayEvidence(bundle, signal);
    expect(replay).toEqual({ digestMatches: true, gateDiffs: [] });
  });

  it("verifies compatibility-repair breaking bump (attempt 1 fail -> attempt 2 pass)", async () => {
    const runId = "33333333-3333-4333-8333-333333333333";
    const store = makeMemoryStore();
    const adapter = createAdapter({ store });
    adaptersToCleanup.push({ adapter, runId });

    const ctx = await makeFixtureContext("compatibility-repair", runId);
    const signal = new AbortController().signal;

    const baseline = await adapter.baseline(ctx, signal);
    expect(baseline.gates.every((g) => g.status === "PASS" || g.status === "NOT_APPLICABLE")).toBe(true);

    const bump = await adapter.prepareBump(ctx, baseline, "2.0.1", signal);
    expect(bump.majorUpgrade).toBe(true);

    const attempt1 = await adapter.verify(ctx, bump, baseline, signal);
    expect(attempt1.gates.find((g) => g.name === "TARGET_REMOVED")?.status).toBe("PASS");
    expect(attempt1.gates.find((g) => g.name === "CANDIDATE_TESTS")?.status).toBe("FAIL");
    expect(attempt1.repairable).toBe(true);

    const srcBefore = await adapter.readSnapshotFile(ctx.snapshot, "src/index.js");
    expect(srcBefore).toContain('require("nth-check")');
    const srcAfter = (srcBefore ?? "").replace('const nthCheck = require("nth-check");', 'const nthCheck = require("nth-check").default;');
    const contentRef = await store.put(srcAfter);
    const repairEdit: FileEdit = {
      path: "src/index.js",
      operation: "replace",
      beforeSha256: sha256Hex(srcBefore ?? ""),
      afterSha256: contentRef.sha256,
      afterGitBlobSha: gitBlobSha(srcAfter),
      content: contentRef,
      origin: "repair_agent",
    };
    const edits = [...bump.edits, repairEdit];
    const repaired: CandidatePatch = {
      ...bump,
      attempt: 2,
      edits,
      digest: computeCandidateDigest(bump.baseSha, edits),
    };

    const attempt2 = await adapter.verify(ctx, repaired, baseline, signal);
    expect(attempt2.gates.find((g) => g.name === "CANDIDATE_TESTS")?.status).toBe("PASS");
    expect(attempt2.gates.find((g) => g.name === "TEST_SET_PRESERVED")?.status).toBe("PASS");
    expect(attempt2.gates.find((g) => g.name === "TARGET_REMOVED")?.status).toBe("PASS");
    expect(attempt2.gates.find((g) => g.name === "TARGET_EXERCISED")?.status).toBe("PASS");
  });

  it("detects broken baseline (T12), flaky baseline (T13), install script (T14), and worker timeout (T20)", async () => {
    const signal = new AbortController().signal;

    const brokenCtx = await makeFixtureContext("broken-baseline", "44444444-4444-4444-8444-444444444444");
    const brokenAdapter = createAdapter();
    adaptersToCleanup.push({ adapter: brokenAdapter, runId: brokenCtx.runId });
    const brokenReport = await brokenAdapter.baseline(brokenCtx, signal);
    expect(brokenReport.gates.find((g) => g.name === "BASELINE_TESTS")).toMatchObject({
      status: "FAIL",
      reasonCode: "BASELINE_FAILED",
    });

    const flakyCtx = await makeFixtureContext("flaky-baseline", "55555555-5555-4555-8555-555555555555");
    const flakyAdapter = createAdapter();
    adaptersToCleanup.push({ adapter: flakyAdapter, runId: flakyCtx.runId });
    const flakyReport = await flakyAdapter.baseline(flakyCtx, signal);
    expect(flakyReport.gates.find((g) => g.name === "BASELINE_STABILITY")).toMatchObject({
      status: "FAIL",
      reasonCode: "BASELINE_FLAKY",
    });

    const scriptCtx = await makeFixtureContext("install-script", "66666666-6666-4666-8666-666666666666");
    const scriptAdapter = createAdapter();
    adaptersToCleanup.push({ adapter: scriptAdapter, runId: scriptCtx.runId });
    const scriptReport = await scriptAdapter.baseline(scriptCtx, signal);
    expect(scriptReport.gates.find((g) => g.name === "LOCKFILE_HYGIENE")).toMatchObject({
      status: "FAIL",
      reasonCode: "INSTALL_SCRIPT_REQUIRED",
    });

    const timeoutCtx = await makeFixtureContext("worker-timeout", "77777777-7777-4777-8777-777777777777");
    const timeoutAdapter = createAdapter({ timeoutSeconds: 2 });
    adaptersToCleanup.push({ adapter: timeoutAdapter, runId: timeoutCtx.runId });
    await expect(timeoutAdapter.baseline(timeoutCtx, signal)).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});
