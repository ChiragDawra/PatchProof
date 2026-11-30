import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunContext, SnapshotRef } from "@patchproof/contracts";
import {
  buildExecContainerArgs,
  buildFetchContainerArgs,
  buildReleaseContainerArgs,
  computeSnapshotDigestFromDir,
  createAttemptWorkspace,
  createFetchWorkspace,
  DockerLauncher,
  DockerSandboxAdapter,
  ensureReadable,
  listContainerDir,
  loadVerifiedSnapshot,
  readContainerFile,
  RELEASE_ARGV,
  removeTree,
  scrubHostProcessEnv,
  type DockerSpawnRequest,
} from "../src/index";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Adapter with mocked containers. `tamper` changes /out the way hostile test code could. */
async function mockedLifecycle(tamper?: (hostOut: string, phase: "baseline" | "verify") => void) {
  const snapDir = makeTempDir("pp-adapter-snap-");
  const snapId = "gh-clean-1";
  const root = join(snapDir, snapId);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });

  const beforePkg = JSON.stringify({
    name: "clean-app",
    version: "1.0.0",
    scripts: { test: "node --test" },
    dependencies: { lodash: "4.17.20" },
  });
  const beforeLock = JSON.stringify({
    name: "clean-app",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "clean-app", version: "1.0.0", dependencies: { lodash: "4.17.20" } },
      "node_modules/lodash": {
        version: "4.17.20",
        resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",
        integrity: "sha512-PlhdFcillOINfeV7Ni6oF1TAEayyZBoZ8bcshTHqOYJYlrqzRK5hagpagky5o4HfCzzd1TRkXPMFq6cKk9rGmA==",
      },
    },
  });
  const afterLock = JSON.stringify({
    name: "clean-app",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "clean-app", version: "1.0.0", dependencies: { lodash: "4.17.21" } },
      "node_modules/lodash": {
        version: "4.17.21",
        resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
        integrity: "sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==",
      },
    },
  });

  writeFileSync(join(root, "package.json"), beforePkg);
  writeFileSync(join(root, "package-lock.json"), beforeLock);
  writeFileSync(join(root, "src", "index.js"), "const _ = require('lodash'); module.exports = () => _.VERSION;");
  writeFileSync(join(root, "test", "index.test.js"), "const test = require('node:test'); test('ok', () => {});");

  const { sha256 } = await computeSnapshotDigestFromDir(root);
  const stored = new Map<string, string>();
  const contentStore = {
    put: async (content: string) => {
      const { sha256Hex } = await import("@patchproof/contracts/hash");
      const h = sha256Hex(content);
      stored.set(h, content);
      return { sha256: h, sizeBytes: Buffer.byteLength(content, "utf8") };
    },
    get: async (h: string) => stored.get(h) ?? null,
  };

  const junitXml = '<?xml version="1.0" encoding="utf-8"?><testsuites><testcase name="ok" time="0.001" classname="test" file="test/index.test.js"/></testsuites>';
  const adapter = new DockerSandboxAdapter({
    workerImage: "patchproof-worker:local",
    memoryMb: 1024,
    cpus: 2,
    pidsLimit: 256,
    commandTimeoutSeconds: 60,
    installScriptAllowlist: ["esbuild", "fsevents"],
    snapshotDir: snapDir,
    contentStore,
    workspaceBaseDir: makeTempDir("pp-ws-base-"),
    cacheBaseDir: makeTempDir("pp-cache-base-"),
    osvMode: "cassette",
    osvCassette: {
      recordedAt: "2026-11-30T00:00:00.000Z",
      vulns: [
        {
          id: "GHSA-35jh-r3h4-6jhm",
          aliases: ["CVE-2021-23337"],
          modified: "2026-01-01T00:00:00.000Z",
          affected: [
            {
              package: { name: "lodash", ecosystem: "npm" },
              ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
            },
          ],
        },
      ],
    },
    workerImageDigest: "sha256:mock",
    nodeVersion: "v24.21.0",
    npmVersion: "11.19.0",
    commandRunner: async (req) => {
      const argsStr = req.args.join(" ");
      if (argsStr.includes("--package-lock-only")) {
        const wsMount = req.args.find((a) => a.endsWith(":/workspace:rw"));
        const hostWs = wsMount ? wsMount.slice(0, wsMount.lastIndexOf(":/workspace:rw")) : "";
        if (hostWs) writeFileSync(join(hostWs, "package-lock.json"), afterLock);
      }
      if (argsStr.includes("--test-reporter=junit")) {
        const outMount = req.args.find((a) => a.endsWith(":/out:rw"));
        const hostOut = outMount ? outMount.slice(0, outMount.lastIndexOf(":/out:rw")) : "";
        if (hostOut) {
          writeFileSync(join(hostOut, "junit.xml"), junitXml);
          tamper?.(hostOut, argsStr.includes("NODE_V8_COVERAGE=") ? "verify" : "baseline");
        }
        return { exitCode: 0, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "", timedOut: false, aborted: false, killed: false, durationMs: 5 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, killed: false, durationMs: 5 };
    },
  });

  const ctx: RunContext = {
    runId: "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b",
    generation: 1,
    alert: {
      schemaVersion: 2,
      trigger: "sandbox",
      deliveryId: "sandbox-1",
      externalAlertId: "1",
      repo: { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", providerRepoId: "fixture:clean-bump", owner: "fixtures", name: "clean-bump", defaultBranch: "main", mode: "sandbox" },
      advisoryId: "GHSA-35jh-r3h4-6jhm",
      aliases: ["CVE-2021-23337"],
      packageName: "lodash",
      ecosystem: "npm",
      vulnerableRange: "< 4.17.21",
      firstPatchedVersion: "4.17.21",
      severity: "HIGH",
      synthetic: false,
    },
    snapshot: {
      repoId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      baseSha: "a".repeat(40),
      snapshotId: snapId,
      sha256,
    },
  };
  return { adapter, ctx, stored };
}

describe("DockerLauncher security flags & env scrubbing", () => {
  it("enforces --network none, read-only root, drop-all caps, uid 10001 and scrubbed env", () => {
    const canary = "CANARY_SUPER_SECRET_12345";
    const scrubbed = scrubHostProcessEnv(
      {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "sk-ant-secret",
        GITHUB_WEBHOOK_SECRET: "whsec-secret",
        OPERATOR_TOKEN: "op-token",
        CANARY_SECRET: canary,
        MY_VALUE: canary,
      },
      [canary],
    );
    expect(Object.keys(scrubbed)).toEqual(["PATH"]);

    const fetchArgs = buildFetchContainerArgs(
      { workerImage: "patchproof-worker:local", memoryMb: 1024, cpus: 2, pidsLimit: 256 },
      { runId: "run-1234", workspaceDir: "E:/tmp/ws", cacheDir: "E:/tmp/cache", argv: ["npm", "ci", "--ignore-scripts"] },
      "pp-fetch-run-1234",
    );
    expect(fetchArgs).not.toContain("--network");
    expect(fetchArgs).toContain("NPM_CONFIG_IGNORE_SCRIPTS=true");
    expect(fetchArgs).toContain("NPM_CONFIG_USERCONFIG=/dev/null");
    expect(fetchArgs).toContain("NPM_CONFIG_REGISTRY=https://registry.npmjs.org/");
    expect(fetchArgs).toContain("patchproof.run=run-1234");

    const execArgs = buildExecContainerArgs(
      { workerImage: "patchproof-worker:local", memoryMb: 1024, cpus: 2, pidsLimit: 256, knownSecrets: [canary] },
      { runId: "run-1234", workspaceDir: "E:/tmp/ws", cacheDir: "E:/tmp/cache", outDir: "E:/tmp/out", argv: ["node", "--test"] },
      "pp-exec-run-1234",
    );
    expect(execArgs).toContain("--network");
    expect(execArgs[execArgs.indexOf("--network") + 1]).toBe("none");
    expect(execArgs).toContain("--read-only");
    expect(execArgs).toContain("ALL");
    expect(execArgs).toContain("no-new-privileges");
    expect(execArgs).toContain("10001:10001");
    expect(execArgs).toContain("--init");
    expect(execArgs.some((a) => a.endsWith(":/cache:ro"))).toBe(true);
    expect(execArgs.join(" ")).not.toContain(canary);
    expect(execArgs.join(" ")).not.toContain("ANTHROPIC_API_KEY");
  });

  it("calls docker kill on AbortSignal / timeout and reports kill latency (T20)", async () => {
    const calls: DockerSpawnRequest[] = [];
    const launcher = new DockerLauncher({
      workerImage: "patchproof-worker:local",
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 128,
      commandTimeoutSeconds: 5,
      runner: async (req) => {
        calls.push(req);
        if (req.args[0] === "run") {
          await req.onTimeoutOrAbort?.();
          return { exitCode: 137, stdout: "", stderr: "timed out", timedOut: true, aborted: false, killed: true, durationMs: 25 };
        }
        if (req.args[0] === "ps") {
          return { exitCode: 0, stdout: "cid-1\n", stderr: "", timedOut: false, aborted: false, killed: false, durationMs: 1 };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false, killed: false, durationMs: 1 };
      },
    });

    const res = await launcher.runExec(
      { runId: "run-timeout", argv: ["node", "-e", "setTimeout(()=>{},99999)"] },
      new AbortController().signal,
    );
    expect(res.timedOut).toBe(true);
    expect(res.killed).toBe(true);
    expect(calls.some((c) => c.args[0] === "kill")).toBe(true);

    const killed = await launcher.kill("run-timeout");
    expect(killed.killed).toBeGreaterThanOrEqual(1);
    expect(killed.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("snapshot verification, .npmrc stripping & symlink rejection (T19)", () => {
  it("strips .npmrc and rejects symlinks and traversal paths", async () => {
    const snapDir = makeTempDir("pp-snap-");
    const snapId = "gh-test-1234";
    const root = join(snapDir, snapId);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"a","version":"1.0.0","scripts":{"test":"node --test"}}\n');
    writeFileSync(join(root, ".npmrc"), "registry=https://evil.example/\n");
    writeFileSync(join(root, "src", "index.js"), "module.exports = 1;\n");

    const { sha256 } = await computeSnapshotDigestFromDir(root);
    const ref: SnapshotRef = {
      repoId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      baseSha: "a".repeat(40),
      snapshotId: snapId,
      sha256,
    };
    const verified = await loadVerifiedSnapshot(ref, { snapshotDir: snapDir });
    const ws = await createAttemptWorkspace("run-1", verified, makeTempDir("pp-ws-"));
    try {
      expect(() => writeFileSync(join(ws.workDir, ".npmrc"), "x", { flag: "wx" })).not.toThrow();
    } finally {
      await ws.cleanup();
    }

    const symSnap = makeTempDir("pp-sym-");
    const symRoot = join(symSnap, "bad-snap");
    mkdirSync(symRoot, { recursive: true });
    writeFileSync(join(symRoot, "a.txt"), "hi");
    let symlinkCreated: boolean;
    try {
      symlinkSync(join(symRoot, "a.txt"), join(symRoot, "link.txt"));
      symlinkCreated = true;
    } catch {
      // On Windows without Developer Mode, file symlinks may require elevated privilege; try directory junction.
      try {
        mkdirSync(join(symRoot, "dir"));
        symlinkSync(join(symRoot, "dir"), join(symRoot, "dirlink"), "junction");
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
    }
    if (symlinkCreated) {
      await expect(computeSnapshotDigestFromDir(symRoot)).rejects.toMatchObject({ code: "UNSUPPORTED_REPO" });
    }
  });

  it("executes mocked baseline -> prepareBump -> verify lifecycle with ContentStore", async () => {
    const { adapter, ctx, stored } = await mockedLifecycle();
    const signal = new AbortController().signal;
    const baseline = await adapter.baseline(ctx, signal);
    expect(baseline.gates.every((g) => g.status === "PASS" || g.status === "NOT_APPLICABLE")).toBe(true);

    const candidate = await adapter.prepareBump(ctx, baseline, "4.17.21", signal);
    expect(candidate.edits).toHaveLength(2);
    expect(stored.has(candidate.edits[0]!.content.sha256)).toBe(true);

    const report = await adapter.verify(ctx, candidate, baseline, signal);
    expect(report.gates.every((g) => g.status === "PASS" || g.status === "NOT_APPLICABLE")).toBe(true);
    await adapter.cleanup(ctx.runId);
  });
});

// On Linux, files that container user 10001 creates really belong to 10001. Locked modes cause the
// same EACCES here, so these tests need neither Docker nor Linux (but must not run as root).
describe.skipIf(process.platform === "win32")("host access to files the container created", () => {
  function lockedTree(): { root: string; mount: string; locked: string } {
    const root = makeTempDir("pp-locked-");
    const mount = join(root, "workspace");
    const locked = join(mount, "node_modules");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, ".package-lock.json"), "{}");
    chmodSync(locked, 0o555);
    return { root, mount, locked };
  }

  it("removes a tree the host may not delete by releasing its mounts once", async () => {
    const { root, mount, locked } = lockedTree();
    const released: string[] = [];
    await removeTree(root, [mount, join(root, "missing")], async (dir) => {
      released.push(dir);
      chmodSync(locked, 0o755);
    });
    expect(released).toEqual([mount]); // a missing mount is skipped, so Docker never creates it as root
    expect(existsSync(root)).toBe(false);
  });

  it("does not start a release when the host can delete the tree", async () => {
    const root = makeTempDir("pp-open-");
    writeFileSync(join(root, "file"), "x");
    let releases = 0;
    await removeTree(root, [root], async () => void (releases += 1));
    expect(releases).toBe(0);
    expect(existsSync(root)).toBe(false);
  });

  it("reports the error when the release fails or is not available", async () => {
    const { root, mount, locked } = lockedTree();
    await expect(removeTree(root, [mount])).rejects.toMatchObject({ code: "EACCES" });
    await expect(
      removeTree(root, [mount], async () => {
        throw new Error("release failed");
      }),
    ).rejects.toThrow("release failed");
    chmodSync(locked, 0o755); // let afterEach remove it
  });

  it("releases output only when the host cannot read it", async () => {
    const out = makeTempDir("pp-out-");
    const cov = join(out, "cov");
    mkdirSync(cov);
    writeFileSync(join(out, "junit.xml"), "<x/>");
    const released: string[] = [];
    const release = async (dir: string) => {
      released.push(dir);
      chmodSync(join(cov, "coverage.json"), 0o644);
    };
    await ensureReadable(out, [out, cov], release);
    expect(released).toEqual([]);

    writeFileSync(join(cov, "coverage.json"), "{}");
    chmodSync(join(cov, "coverage.json"), 0o000);
    await ensureReadable(out, [out, cov], release);
    expect(released).toEqual([out]);
    expect(readFileSync(join(cov, "coverage.json"), "utf8")).toBe("{}");
  });

  it("lets npm edit the fetch manifests and replaces ones the host cannot write", async () => {
    const ws = await createFetchWorkspace("run-1", "{}", "{}", makeTempDir("pp-fetch-"));
    const manifest = join(ws.workDir, "package.json");
    expect(statSync(manifest).mode & 0o777).toBe(0o666);
    expect(statSync(join(ws.workDir, "package-lock.json")).mode & 0o777).toBe(0o666);
    expect(statSync(ws.rootDir).mode & 0o077).toBe(0); // no other host user can reach them

    chmodSync(manifest, 0o444);
    await ws.replaceManifests('{"a":1}', '{"b":2}');
    expect(readFileSync(manifest, "utf8")).toBe('{"a":1}');
    expect(statSync(manifest).mode & 0o777).toBe(0o666);
    await ws.cleanup();
    expect(existsSync(ws.rootDir)).toBe(false);
  });

  it("keeps the release container isolated, fixed and outside the run's kill label", async () => {
    const options = { workerImage: "patchproof-worker:local", memoryMb: 1024, cpus: 2, pidsLimit: 256 };
    const args = buildReleaseContainerArgs(options, "/tmp/ws", "pp-release-1");
    expect(args[args.indexOf("--network") + 1]).toBe("none");
    expect(args[args.indexOf("--user") + 1]).toBe("10001:10001");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args).toEqual(expect.arrayContaining(["--read-only", "no-new-privileges", "patchproof.role=release"]));
    expect(args.filter((a) => a === "-v")).toHaveLength(1);
    expect(args.slice(-RELEASE_ARGV.length)).toEqual([...RELEASE_ARGV]);
    expect(args.some((a) => a.startsWith("patchproof.run="))).toBe(false);

    const requests: DockerSpawnRequest[] = [];
    const launcher = new DockerLauncher({
      ...options,
      commandTimeoutSeconds: 120,
      dockerBin: "docker",
      runner: async (request) => {
        requests.push(request);
        return { exitCode: 125, stdout: "", stderr: "", timedOut: false, aborted: false, killed: false, durationMs: 1 };
      },
    });
    await expect(launcher.releaseToHost("/tmp/ws")).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(requests[0]?.timeoutMs).toBe(30_000);
  });
});

describe.skipIf(process.platform === "win32")("container output is untrusted", () => {
  const signal = new AbortController().signal;

  /** Replaces `path` with a symlink to a host file or directory outside the sandbox. */
  function swapForLink(path: string, target: string): void {
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path);
  }

  it("reads regular files and directories, and treats missing ones as empty", async () => {
    const dir = makeTempDir("pp-read-");
    writeFileSync(join(dir, "junit.xml"), "<x/>");
    expect(await readContainerFile(join(dir, "junit.xml"))).toBe("<x/>");
    expect(await readContainerFile(join(dir, "missing"))).toBeNull();
    expect(await listContainerDir(dir)).toEqual(["junit.xml"]);
    expect(await listContainerDir(join(dir, "missing"))).toEqual([]);
  });

  it("rejects symlinks, broken symlinks, FIFOs and directories without opening them", async () => {
    const dir = makeTempDir("pp-unsafe-");
    const unsafe = { code: "UNSUPPORTED_REPO", message: "container output must be regular files in real directories" };
    symlinkSync("/etc/hosts", join(dir, "link"));
    symlinkSync(join(dir, "nowhere"), join(dir, "broken"));
    symlinkSync(dir, join(dir, "dirlink"));
    mkdirSync(join(dir, "real"));
    execFileSync("mkfifo", [join(dir, "fifo")]); // opening it would block forever
    for (const name of ["link", "broken", "dirlink", "real", "fifo"]) {
      await expect(readContainerFile(join(dir, name)), name).rejects.toMatchObject(unsafe);
    }
    for (const name of ["link", "broken", "dirlink", "fifo"]) {
      await expect(listContainerDir(join(dir, name)), name).rejects.toMatchObject(unsafe);
    }
  }, 5_000);

  it("does not follow links when checking whether output is readable", async () => {
    const out = makeTempDir("pp-out-");
    const secretDir = makeTempDir("pp-secret-");
    writeFileSync(join(secretDir, "locked"), "x");
    chmodSync(join(secretDir, "locked"), 0o000);
    symlinkSync(secretDir, join(out, "cov"));
    symlinkSync(join(secretDir, "locked"), join(out, "junit.xml"));
    let releases = 0;
    await ensureReadable(out, [out, join(out, "cov")], async () => void (releases += 1));
    expect(releases).toBe(0);
  });

  it("does not read a host file through a symlinked test report", async () => {
    const host = join(makeTempDir("pp-host-"), "report.xml");
    writeFileSync(
      host,
      '<testsuites><testcase name="HOST_SECRET" time="0.001" classname="test" file="test/index.test.js"/></testsuites>',
    );
    const { adapter, ctx } = await mockedLifecycle((out) => swapForLink(join(out, "junit.xml"), host));
    const outcome = await adapter.baseline(ctx, signal).catch((error: unknown) => error);
    expect(JSON.stringify(outcome)).not.toContain("HOST_SECRET");
    expect(outcome).toMatchObject({ code: "UNSUPPORTED_REPO" });
  });

  it.each([
    ["directory", (out: string, hostDir: string) => swapForLink(join(out, "cov"), hostDir)],
    ["file", (out: string, hostDir: string) => symlinkSync(join(hostDir, "host.json"), join(out, "cov", "coverage.json"))],
  ])("does not read host files through a symlinked coverage %s", async (_kind, plant) => {
    const hostDir = makeTempDir("pp-host-cov-");
    writeFileSync(join(hostDir, "host.json"), '{"result":[]}');
    const { adapter, ctx } = await mockedLifecycle((out, phase) => {
      if (phase === "verify") plant(out, hostDir);
    });
    const baseline = await adapter.baseline(ctx, signal);
    const candidate = await adapter.prepareBump(ctx, baseline, "4.17.21", signal);
    await expect(adapter.verify(ctx, candidate, baseline, signal)).rejects.toMatchObject({ code: "UNSUPPORTED_REPO" });
  });
});
