import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OsvVulnSchema,
  PatchProofError,
  throwIfAborted,
} from "@patchproof/contracts";
import type {
  BaselineReport,
  CandidatePatch,
  ContentRef,
  EditOrigin,
  FileEdit,
  OsvVuln,
  RunContext,
  SandboxAdapter,
  SnapshotRef,
  TestProfile,
  VerificationReport,
} from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import {
  DockerLauncher,
  type CommandExecutionResult,
  type DockerCommandRunner,
  type WorkerReadinessResult,
} from "./docker-launcher";
import {
  DefaultSandboxEvaluator,
  evaluateLockfileHygiene,
  isProtectedRepoPath,
  isSupportedDeclaredSpec,
  parsePackageLock,
  parseSemver,
  type EvaluatorEnvInfo,
  type OsvCassetteBundle,
  type OsvMode,
  type SandboxEvaluator,
  type VerifierHooks,
} from "./evaluator";
import type { ReleaseToHost } from "./host-access";
import { NpmCacheManager } from "./npm-cache";
import {
  assertSafeVersion,
  COVERAGE_ENV,
  detectBuildProfiles,
  EXEC_INSTALL_ARGV,
  fetchBumpArgv,
  fetchCacheArgv,
  TEST_PROFILE_SPECS,
} from "./profiles";
import {
  applyVerifiedEdits,
  createAttemptWorkspace,
  createFetchWorkspace,
  listVerifiedSnapshotFiles,
  loadVerifiedSnapshot,
  readVerifiedSnapshotFile,
  verifyCandidatePatch,
  type SnapshotLocatorOptions,
  type VerifiedSnapshot,
} from "./workspace";

export interface SandboxContentStore {
  put(content: string): Promise<ContentRef>;
  get(sha256: string): Promise<string | null>;
}

export interface DockerSandboxOptions {
  workerImage: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  commandTimeoutSeconds: number;
  installScriptAllowlist: readonly string[];
  snapshotDir?: string;
  fixturesDir?: string;
  contentStore?: SandboxContentStore;
  dockerBin?: string;
  osvMode?: OsvMode;
  knownSecrets?: readonly string[];
  evaluator?: VerifierHooks;
  commandRunner?: DockerCommandRunner;
  workspaceBaseDir?: string;
  cacheBaseDir?: string;
  osvCassette?: OsvCassetteBundle;
  patchproofCommit?: string;
  workerImageDigest?: string;
  nodeVersion?: string;
  npmVersion?: string;
  registryFetchedAt?: string;
  fetchFn?: typeof fetch;
}

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/**
 * Real verifier: fetch container (registry egress, --ignore-scripts) and exec container
 * (--network none). Owner: Parth (work packages P1 to P5).
 */
export class DockerSandboxAdapter implements SandboxAdapter {
  readonly executor = "docker_worker" as const;
  readonly launcher: DockerLauncher;
  readonly npmCache: NpmCacheManager;
  private readonly evaluator: SandboxEvaluator;
  private readonly release: ReleaseToHost = (dir) => this.launcher.releaseToHost(dir);
  private readonly localContent = new Map<string, string>();
  private cachedEnvMeta: {
    workerImageDigest: string;
    nodeVersion: string;
    npmVersion: string;
  } | null = null;

  constructor(readonly options: DockerSandboxOptions) {
    this.launcher = new DockerLauncher({
      workerImage: options.workerImage,
      memoryMb: options.memoryMb,
      cpus: options.cpus,
      pidsLimit: options.pidsLimit,
      commandTimeoutSeconds: options.commandTimeoutSeconds,
      dockerBin: options.dockerBin,
      runner: options.commandRunner,
      knownSecrets: options.knownSecrets,
    });
    this.npmCache = new NpmCacheManager(options.cacheBaseDir, this.release);
    this.evaluator = options.evaluator ?? new DefaultSandboxEvaluator();
  }

  async checkReadiness(signal?: AbortSignal): Promise<WorkerReadinessResult> {
    const res = await this.launcher.checkWorkerReadiness(this.options.workerImage, signal);
    if (res.ready) {
      this.cachedEnvMeta = {
        workerImageDigest: res.workerImageDigest,
        nodeVersion: res.nodeVersion,
        npmVersion: res.npmVersion,
      };
    }
    return res;
  }

  async baseline(ctx: RunContext, signal: AbortSignal): Promise<BaselineReport> {
    throwIfAborted(signal, "docker baseline");
    const snapshot = await loadVerifiedSnapshot(ctx.snapshot, this.locatorOptions(), signal);
    const repoFiles = snapshot.files.map((f) => f.path);
    const manifestText = snapshot.fileMap.get("package.json")?.data.toString("utf8") ?? null;
    const lockfileText = snapshot.fileMap.get("package-lock.json")?.data.toString("utf8") ?? null;

    const testDetect =
      manifestText !== null
        ? this.evaluator.detectTestProfile(manifestText, repoFiles)
        : ({
            ok: false as const,
            reasonCode: "NO_TESTS" as const,
            detail: "missing package.json",
          });

    const precheckOk = this.canExecuteBaseline(
      manifestText,
      lockfileText,
      ctx.alert.packageName,
      testDetect.ok,
    );

    let installResult: CommandExecutionResult | undefined;
    const buildResults: Array<{ profileId: string; result: CommandExecutionResult }> = [];
    const testRuns: Array<{ result: CommandExecutionResult; reporterContent: string | null }> = [];

    if (precheckOk && manifestText !== null && lockfileText !== null && testDetect.ok) {
      const cacheDir = await this.npmCache.ensureRunCache(ctx.runId);
      const fetchWs = await createFetchWorkspace(
        ctx.runId,
        manifestText,
        lockfileText,
        this.options.workspaceBaseDir,
        this.release,
      );
      try {
        const fetchRes = await this.launcher.runFetch(
          {
            runId: ctx.runId,
            workspaceDir: fetchWs.workDir,
            cacheDir,
            argv: fetchCacheArgv(),
          },
          signal,
        );
        if (fetchRes.timedOut) {
          throw new PatchProofError("TIMEOUT", "fetch cache container timed out");
        }
      } finally {
        await fetchWs.cleanup();
      }

      const attemptWs = await createAttemptWorkspace(
        ctx.runId,
        snapshot,
        this.options.workspaceBaseDir,
        signal,
        this.release,
      );
      try {
        installResult = await this.launcher.runExec(
          {
            runId: ctx.runId,
            workspaceDir: attemptWs.workDir,
            cacheDir,
            outDir: attemptWs.outDir,
            argv: EXEC_INSTALL_ARGV,
          },
          signal,
        );
        if (installResult.timedOut) {
          throw new PatchProofError("TIMEOUT", "baseline install container timed out");
        }

        if (installResult.exitCode === 0) {
          const buildProfiles = detectBuildProfiles(manifestText, repoFiles);
          let buildOk = true;
          for (const bp of buildProfiles) {
            throwIfAborted(signal, "docker baseline build");
            const bRes = await this.launcher.runExec(
              {
                runId: ctx.runId,
                workspaceDir: attemptWs.workDir,
                cacheDir,
                outDir: attemptWs.outDir,
                argv: bp.argv,
              },
              signal,
            );
            if (bRes.timedOut) {
              throw new PatchProofError("TIMEOUT", `baseline build (${bp.id}) timed out`);
            }
            buildResults.push({ profileId: bp.id, result: bRes });
            if (bRes.exitCode !== 0) {
              buildOk = false;
              break;
            }
          }

          if (buildOk) {
            const spec = TEST_PROFILE_SPECS[testDetect.profile];
            for (let runIdx = 0; runIdx < 2; runIdx++) {
              throwIfAborted(signal, "docker baseline test");
              await attemptWs.clearOutDir();
              const tRes = await this.launcher.runExec(
                {
                  runId: ctx.runId,
                  workspaceDir: attemptWs.workDir,
                  cacheDir,
                  outDir: attemptWs.outDir,
                  argv: spec.argv,
                },
                signal,
              );
              if (tRes.timedOut) {
                throw new PatchProofError("TIMEOUT", "baseline test container timed out");
              }
              await attemptWs.makeOutputsReadable();
              const reporterPath = join(attemptWs.outDir, spec.reporterFileName);
              const reporterContent = await readFile(reporterPath, "utf8").catch(() => null);
              testRuns.push({ result: tRes, reporterContent });
            }
          }
        }
      } finally {
        await attemptWs.cleanup();
      }
    }

    const osvCassette = await this.resolveOsvCassette(ctx);
    const env = await this.resolveEvaluatorEnv(signal);

    return this.evaluator.evaluateBaseline(
      {
        ctx,
        manifestText,
        lockfileText,
        repoFiles,
        installScriptAllowlist: this.options.installScriptAllowlist,
        testProfile: testDetect.ok ? testDetect.profile : null,
        ...(!testDetect.ok
          ? { testProfileError: { reasonCode: testDetect.reasonCode, detail: testDetect.detail } }
          : {}),
        ...(installResult ? { installResult } : {}),
        buildResults,
        testRuns,
        osvMode: this.options.osvMode ?? "auto",
        ...(osvCassette ? { osvCassette } : {}),
        knownSecrets: this.options.knownSecrets ?? [],
        env,
        fetchFn: this.options.fetchFn,
      },
      signal,
    );
  }

  async prepareBump(
    ctx: RunContext,
    _baseline: BaselineReport,
    toVersion: string,
    signal: AbortSignal,
  ): Promise<CandidatePatch> {
    throwIfAborted(signal, "docker prepareBump");
    const targetVersion = assertSafeVersion(toVersion);
    const snapshot = await loadVerifiedSnapshot(ctx.snapshot, this.locatorOptions(), signal);

    const beforePkg = snapshot.fileMap.get("package.json")?.data.toString("utf8");
    const beforeLock = snapshot.fileMap.get("package-lock.json")?.data.toString("utf8");
    if (beforePkg === undefined || beforeLock === undefined) {
      throw new PatchProofError(
        "UNSUPPORTED_REPO",
        "repository must contain package.json and package-lock.json",
      );
    }

    const located = locateTargetDependency(beforePkg, beforeLock, ctx.alert.packageName);
    const rewrittenSpec = this.evaluator.rewriteSpec(located.declaredSpec, targetVersion);
    const afterPkg = rewritePackageJsonDependency(
      beforePkg,
      located.section,
      ctx.alert.packageName,
      rewrittenSpec,
    );

    const cacheDir = await this.npmCache.ensureRunCache(ctx.runId);
    const fetchWs = await createFetchWorkspace(
      ctx.runId,
      afterPkg,
      beforeLock,
      this.options.workspaceBaseDir,
      this.release,
    );

    let afterLock: string;
    try {
      const bumpRes = await this.launcher.runFetch(
        {
          runId: ctx.runId,
          workspaceDir: fetchWs.workDir,
          cacheDir,
          argv: fetchBumpArgv(ctx.alert.packageName, targetVersion),
        },
        signal,
      );
      if (bumpRes.timedOut) {
        throw new PatchProofError("TIMEOUT", "fetch bump container timed out");
      }
      if (bumpRes.exitCode !== 0) {
        throw new PatchProofError(
          "VERIFICATION_FAILED",
          `npm package-lock bump exited with code ${bumpRes.exitCode}`,
        );
      }

      const generatedLock = await readFile(join(fetchWs.workDir, "package-lock.json"), "utf8").catch(
        () => null,
      );
      if (generatedLock === null) {
        throw new PatchProofError("VERIFICATION_FAILED", "fetch bump did not produce package-lock.json");
      }

      afterLock = syncLockfileRootSpec(
        generatedLock,
        located.section,
        ctx.alert.packageName,
        rewrittenSpec,
      );
      // Restore exact operator-preserved package.json before populating /cache.
      await fetchWs.replaceManifests(afterPkg, afterLock);

      const cacheRes = await this.launcher.runFetch(
        {
          runId: ctx.runId,
          workspaceDir: fetchWs.workDir,
          cacheDir,
          argv: fetchCacheArgv(),
        },
        signal,
      );
      if (cacheRes.timedOut) {
        throw new PatchProofError("TIMEOUT", "fetch cache population timed out");
      }
      if (cacheRes.exitCode !== 0) {
        throw new PatchProofError(
          "VERIFICATION_FAILED",
          `npm cache population for bumped lockfile exited with code ${cacheRes.exitCode}`,
        );
      }
    } finally {
      await fetchWs.cleanup();
    }

    const edits = [
      await this.makeEdit("package.json", beforePkg, afterPkg, "dependency_bump"),
      await this.makeEdit("package-lock.json", beforeLock, afterLock, "dependency_bump"),
    ];

    const fromParsed = parseSemver(located.fromVersion);
    const toParsed = parseSemver(targetVersion);
    const majorUpgrade =
      fromParsed !== null && toParsed !== null ? toParsed.major > fromParsed.major : false;

    return {
      baseSha: ctx.snapshot.baseSha,
      attempt: 1,
      targetPackage: ctx.alert.packageName,
      fromVersion: located.fromVersion,
      toVersion: targetVersion,
      majorUpgrade,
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
    throwIfAborted(signal, "docker verify");
    const snapshot = await loadVerifiedSnapshot(ctx.snapshot, this.locatorOptions(), signal);

    const baselineManifestText = snapshot.fileMap.get("package.json")?.data.toString("utf8") ?? "";
    const baselineLockfileText =
      snapshot.fileMap.get("package-lock.json")?.data.toString("utf8") ?? "";

    const verification = await verifyCandidatePatch(
      snapshot,
      ctx.snapshot.baseSha,
      candidate,
      (sha) => this.resolveContent(sha),
    );

    const editMap = new Map<string, string>();
    for (const item of verification.resolvedEdits) {
      if (item.afterContent !== null) editMap.set(item.edit.path, item.afterContent);
    }

    const candidateManifestText = editMap.get("package.json") ?? baselineManifestText;
    const candidateLockfileText = editMap.get("package-lock.json") ?? baselineLockfileText;
    const candidateRepoFiles = snapshot.files.map((f) => f.path);

    const protectedOk = verification.resolvedEdits.every((item) =>
      item.edit.origin === "dependency_bump"
        ? item.edit.path === "package.json" || item.edit.path === "package-lock.json"
        : !isProtectedRepoPath(item.edit.path),
    );

    const candParsedLock = parsePackageLock(candidateLockfileText);
    const hygieneOk =
      candParsedLock !== null &&
      evaluateLockfileHygiene(candParsedLock, this.options.installScriptAllowlist).ok;

    const testDetect = this.evaluator.detectTestProfile(candidateManifestText, candidateRepoFiles);
    const testProfile: TestProfile | null = testDetect.ok ? testDetect.profile : null;

    let installResult: CommandExecutionResult | undefined;
    const buildResults: Array<{ profileId: string; result: CommandExecutionResult }> = [];
    let testRun: { result: CommandExecutionResult; reporterContent: string | null } | undefined;
    const coverageFiles: Array<{ path: string; content: string }> = [];

    if (verification.digestMatched && protectedOk && hygieneOk && testProfile !== null) {
      let cacheDir = this.npmCache.getRunCache(ctx.runId);
      if (!cacheDir) {
        cacheDir = await this.npmCache.ensureRunCache(ctx.runId);
        const fetchWs = await createFetchWorkspace(
          ctx.runId,
          candidateManifestText,
          candidateLockfileText,
          this.options.workspaceBaseDir,
          this.release,
        );
        try {
          const fetchRes = await this.launcher.runFetch(
            {
              runId: ctx.runId,
              workspaceDir: fetchWs.workDir,
              cacheDir,
              argv: fetchCacheArgv(),
            },
            signal,
          );
          if (fetchRes.timedOut) {
            throw new PatchProofError("TIMEOUT", "candidate fetch cache timed out");
          }
        } finally {
          await fetchWs.cleanup();
        }
      }

      const attemptWs = await createAttemptWorkspace(
        ctx.runId,
        snapshot,
        this.options.workspaceBaseDir,
        signal,
        this.release,
      );
      try {
        await applyVerifiedEdits(attemptWs.workDir, verification.resolvedEdits);

        installResult = await this.launcher.runExec(
          {
            runId: ctx.runId,
            workspaceDir: attemptWs.workDir,
            cacheDir,
            outDir: attemptWs.outDir,
            argv: EXEC_INSTALL_ARGV,
          },
          signal,
        );
        if (installResult.timedOut) {
          throw new PatchProofError("TIMEOUT", "candidate install container timed out");
        }

        if (installResult.exitCode === 0) {
          const buildProfiles = detectBuildProfiles(candidateManifestText, candidateRepoFiles);
          let buildOk = true;
          for (const bp of buildProfiles) {
            throwIfAborted(signal, "docker candidate build");
            const bRes = await this.launcher.runExec(
              {
                runId: ctx.runId,
                workspaceDir: attemptWs.workDir,
                cacheDir,
                outDir: attemptWs.outDir,
                argv: bp.argv,
              },
              signal,
            );
            if (bRes.timedOut) {
              throw new PatchProofError("TIMEOUT", `candidate build (${bp.id}) timed out`);
            }
            buildResults.push({ profileId: bp.id, result: bRes });
            if (bRes.exitCode !== 0) {
              buildOk = false;
              break;
            }
          }

          if (buildOk) {
            const spec = TEST_PROFILE_SPECS[testProfile];
            await attemptWs.clearOutDir();
            const tRes = await this.launcher.runExec(
              {
                runId: ctx.runId,
                workspaceDir: attemptWs.workDir,
                cacheDir,
                outDir: attemptWs.outDir,
                argv: spec.argv,
                env: COVERAGE_ENV,
              },
              signal,
            );
            if (tRes.timedOut) {
              throw new PatchProofError("TIMEOUT", "candidate test container timed out");
            }
            await attemptWs.makeOutputsReadable();
            const reporterContent = await readFile(
              join(attemptWs.outDir, spec.reporterFileName),
              "utf8",
            ).catch(() => null);
            testRun = { result: tRes, reporterContent };

            const covEntries = await readdir(attemptWs.covDir).catch(() => []);
            for (const entry of covEntries.sort()) {
              if (!entry.endsWith(".json")) continue;
              const content = await readFile(join(attemptWs.covDir, entry), "utf8").catch(
                () => null,
              );
              if (content !== null) coverageFiles.push({ path: entry, content });
            }
          }
        }
      } finally {
        await attemptWs.cleanup();
      }
    }

    const osvCassette = await this.resolveOsvCassette(ctx);
    const env = await this.resolveEvaluatorEnv(signal);

    return this.evaluator.evaluateCandidate(
      {
        ctx,
        candidate,
        baseline,
        baselineManifestText,
        baselineLockfileText,
        candidateManifestText,
        candidateLockfileText,
        digestMatched: verification.digestMatched,
        digestDetail: verification.detail,
        resolvedEdits: verification.resolvedEdits,
        installScriptAllowlist: this.options.installScriptAllowlist,
        testProfile,
        ...(installResult ? { installResult } : {}),
        buildResults,
        ...(testRun ? { testRun } : {}),
        coverageFiles,
        osvMode: this.options.osvMode ?? "auto",
        ...(osvCassette ? { osvCassette } : {}),
        knownSecrets: this.options.knownSecrets ?? [],
        env,
        fetchFn: this.options.fetchFn,
      },
      signal,
    );
  }

  async readSnapshotFile(snapshot: SnapshotRef, path: string): Promise<string | null> {
    return readVerifiedSnapshotFile(snapshot, path, this.locatorOptions());
  }

  async listSnapshotFiles(snapshot: SnapshotRef): Promise<string[]> {
    return listVerifiedSnapshotFiles(snapshot, this.locatorOptions());
  }

  async kill(runId: string): Promise<{ killed: number; durationMs: number }> {
    return this.launcher.kill(runId);
  }

  async cleanup(runId: string): Promise<void> {
    await this.launcher.cleanup(runId);
    await this.npmCache.cleanupRun(runId);
  }

  async contentFor(sha256: string): Promise<string | null> {
    return this.resolveContent(sha256);
  }

  private locatorOptions(): SnapshotLocatorOptions {
    return {
      snapshotDir: this.options.snapshotDir,
      fixturesDir: this.options.fixturesDir,
    };
  }

  private async resolveContent(sha256: string): Promise<string | null> {
    if (this.options.contentStore) {
      const fromStore = await this.options.contentStore.get(sha256);
      if (fromStore !== null) return fromStore;
    }
    return this.localContent.get(sha256) ?? null;
  }

  private async makeEdit(
    path: string,
    before: string,
    after: string,
    origin: EditOrigin,
  ): Promise<FileEdit> {
    const afterSha256 = sha256Hex(after);
    this.localContent.set(afterSha256, after);
    const stored = this.options.contentStore
      ? await this.options.contentStore.put(after)
      : { sha256: afterSha256, sizeBytes: Buffer.byteLength(after, "utf8") };

    return {
      path,
      operation: "replace",
      beforeSha256: sha256Hex(before),
      afterSha256,
      afterGitBlobSha: gitBlobSha(after),
      content: stored,
      origin,
    };
  }

  private canExecuteBaseline(
    manifestText: string | null,
    lockfileText: string | null,
    targetPackage: string,
    hasTestProfile: boolean,
  ): boolean {
    if (!manifestText || !lockfileText || !hasTestProfile) return false;
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestText);
    } catch {
      return false;
    }
    if (!isRecord(manifest) || manifest.workspaces !== undefined) return false;
    let directSpec: string | null = null;
    for (const sec of DEPENDENCY_SECTIONS) {
      const obj = manifest[sec];
      if (isRecord(obj) && typeof obj[targetPackage] === "string") {
        directSpec = obj[targetPackage];
        break;
      }
    }
    if (!directSpec || !isSupportedDeclaredSpec(directSpec)) return false;

    const lock = parsePackageLock(lockfileText);
    if (!lock) return false;
    return evaluateLockfileHygiene(lock, this.options.installScriptAllowlist).ok;
  }

  private async resolveEvaluatorEnv(signal: AbortSignal): Promise<EvaluatorEnvInfo> {
    if (
      this.options.workerImageDigest &&
      this.options.nodeVersion &&
      this.options.npmVersion
    ) {
      return {
        patchproofCommit:
          this.options.patchproofCommit ?? process.env.PATCHPROOF_COMMIT ?? "local",
        workerImageDigest: this.options.workerImageDigest,
        nodeVersion: this.options.nodeVersion,
        npmVersion: this.options.npmVersion,
        registryFetchedAt: this.options.registryFetchedAt ?? new Date().toISOString(),
      };
    }

    if (!this.cachedEnvMeta && !this.options.commandRunner) {
      const readiness = await this.launcher.checkWorkerReadiness(
        this.options.workerImage,
        signal,
      );
      if (readiness.imagePresent) {
        this.cachedEnvMeta = {
          workerImageDigest: readiness.workerImageDigest,
          nodeVersion: readiness.nodeVersion,
          npmVersion: readiness.npmVersion,
        };
      }
    }

    return {
      patchproofCommit:
        this.options.patchproofCommit ?? process.env.PATCHPROOF_COMMIT ?? "local",
      workerImageDigest:
        this.options.workerImageDigest ?? this.cachedEnvMeta?.workerImageDigest ?? "local",
      nodeVersion:
        this.options.nodeVersion ?? this.cachedEnvMeta?.nodeVersion ?? "v24.21.0",
      npmVersion:
        this.options.npmVersion ?? this.cachedEnvMeta?.npmVersion ?? "11.19.0",
      registryFetchedAt: this.options.registryFetchedAt ?? new Date().toISOString(),
    };
  }

  private async resolveOsvCassette(ctx: RunContext): Promise<OsvCassetteBundle | undefined> {
    if (this.options.osvCassette) return this.options.osvCassette;
    if (this.options.osvMode === "live") return undefined;
    if (!this.options.fixturesDir) return undefined;

    const fixtureId = ctx.snapshot.snapshotId.startsWith("fixture:")
      ? ctx.snapshot.snapshotId.slice("fixture:".length)
      : ctx.alert.repo.providerRepoId.startsWith("fixture:")
        ? ctx.alert.repo.providerRepoId.slice("fixture:".length)
        : null;
    if (!fixtureId) return undefined;

    const cassetteDir = join(this.options.fixturesDir, fixtureId, "cassettes");
    if (!existsSync(cassetteDir)) return undefined;
    const files = await readdir(cassetteDir).catch(() => []);
    const vulns: OsvVuln[] = [];
    let recordedAt: string | undefined;
    let errorBundle: OsvCassetteBundle | undefined;

    for (const file of files.sort()) {
      if (!file.endsWith(".json") || !file.toLowerCase().includes("osv")) continue;
      const rawText = await readFile(join(cassetteDir, file), "utf8").catch(() => null);
      if (rawText === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      const httpStatus =
        typeof parsed.status === "number"
          ? parsed.status
          : typeof parsed.httpStatus === "number"
            ? parsed.httpStatus
            : undefined;
      if ((httpStatus !== undefined && httpStatus >= 400) || typeof parsed.error === "string") {
        errorBundle = {
          recordedAt: typeof parsed.recordedAt === "string" ? parsed.recordedAt : undefined,
          error: {
            status: httpStatus,
            message:
              typeof parsed.error === "string"
                ? parsed.error
                : typeof parsed.message === "string"
                  ? parsed.message
                  : `OSV cassette error ${httpStatus ?? 503}`,
          },
        };
        break;
      }
      if (typeof parsed.recordedAt === "string") recordedAt = parsed.recordedAt;
      const items = Array.isArray(parsed.vulns)
        ? parsed.vulns
        : Array.isArray(parsed)
          ? parsed
          : [parsed];
      for (const item of items) {
        const res = OsvVulnSchema.safeParse(item);
        if (res.success) vulns.push(res.data);
      }
    }

    if (errorBundle) return errorBundle;
    if (vulns.length === 0 && !recordedAt) return undefined;
    return {
      vulns,
      recordedAt,
    };
  }
}

function locateTargetDependency(
  manifestText: string,
  lockfileText: string,
  pkg: string,
): {
  readonly section: (typeof DEPENDENCY_SECTIONS)[number];
  readonly declaredSpec: string;
  readonly fromVersion: string;
} {
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new PatchProofError("UNSUPPORTED_REPO", "invalid package.json");
  }
  if (!isRecord(manifest)) {
    throw new PatchProofError("UNSUPPORTED_REPO", "package.json must be an object");
  }

  let section: (typeof DEPENDENCY_SECTIONS)[number] | null = null;
  let declaredSpec: string | null = null;
  for (const s of DEPENDENCY_SECTIONS) {
    const obj = manifest[s];
    if (isRecord(obj) && typeof obj[pkg] === "string") {
      if (section !== null) {
        throw new PatchProofError(
          "UNSUPPORTED_REPO",
          `${pkg} is declared in multiple dependency sections`,
        );
      }
      section = s;
      declaredSpec = obj[pkg];
    }
  }
  if (section === null || declaredSpec === null) {
    throw new PatchProofError("TARGET_NOT_PRESENT", `${pkg} is not a direct dependency`);
  }

  const lock = parsePackageLock(lockfileText);
  const inst = lock?.byPath.get(`node_modules/${pkg}`);
  if (!inst?.version) {
    throw new PatchProofError(
      "TARGET_NOT_PRESENT",
      `${pkg} is missing from node_modules/${pkg} in package-lock.json`,
    );
  }
  return { section, declaredSpec, fromVersion: inst.version };
}

function rewritePackageJsonDependency(
  manifestText: string,
  section: (typeof DEPENDENCY_SECTIONS)[number],
  pkg: string,
  newSpec: string,
): string {
  const indentMatch = /\n([ \t]+)"/.exec(manifestText);
  const indent = indentMatch ? (indentMatch[1] as string) : "  ";
  const trailingNewline = manifestText.endsWith("\n") ? "\n" : "";
  const parsed = JSON.parse(manifestText) as Record<string, unknown>;
  const secObj = { ...(parsed[section] as Record<string, string>), [pkg]: newSpec };
  const updated = { ...parsed, [section]: secObj };
  return `${JSON.stringify(updated, null, indent)}${trailingNewline}`;
}

function syncLockfileRootSpec(
  lockText: string,
  section: (typeof DEPENDENCY_SECTIONS)[number],
  pkg: string,
  rewrittenSpec: string,
): string {
  const parsed = JSON.parse(lockText) as Record<string, unknown>;
  if (isRecord(parsed.packages) && isRecord(parsed.packages[""])) {
    const root = { ...(parsed.packages[""] as Record<string, unknown>) };
    const existingSec = isRecord(root[section])
      ? { ...(root[section] as Record<string, string>) }
      : {};
    existingSec[pkg] = rewrittenSpec;
    root[section] = existingSec;
    parsed.packages = { ...parsed.packages, "": root };
  }
  const trailingNewline = lockText.endsWith("\n") ? "\n" : "";
  return `${JSON.stringify(parsed, null, 2)}${trailingNewline}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Re-export VerifiedSnapshot type usage check cleanly.
export type { VerifiedSnapshot };
