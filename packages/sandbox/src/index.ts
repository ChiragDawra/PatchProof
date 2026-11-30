// Owner: Parth. Design: docs/SYSTEM_DESIGN.md section 9, docs/handoffs/parth.md.
export { SmokeSandboxAdapter, SMOKE_SUMMARY } from "./smoke-adapter";
export type { SmokeScenario, SmokeSandboxOptions } from "./smoke-adapter";
export { DockerSandboxAdapter } from "./docker-adapter";
export type { DockerSandboxOptions, SandboxContentStore } from "./docker-adapter";
export {
  buildExecContainerArgs,
  buildFetchContainerArgs,
  buildReleaseContainerArgs,
  createProcessCommandRunner,
  DockerLauncher,
  resolveDockerBin,
  scrubHostProcessEnv,
  WINDOWS_DOCKER_FALLBACKS,
} from "./docker-launcher";
export type {
  CommandExecutionResult,
  DockerCommandRunner,
  DockerLauncherOptions,
  DockerSpawnRequest,
  ExecContainerRequest,
  FetchContainerRequest,
  WorkerReadinessResult,
} from "./docker-launcher";
export { ensureReadable, listContainerDir, readContainerFile, removeTree } from "./host-access";
export type { ReleaseToHost } from "./host-access";
export { assertSafeRunId, NpmCacheManager } from "./npm-cache";
export {
  assertSafeNpmPackageName,
  assertSafeVersion,
  CONTAINER_PATHS,
  COVERAGE_ENV,
  detectBuildProfiles,
  detectTestProfile,
  EXEC_BUILD_PROFILES,
  EXEC_INSTALL_ARGV,
  fetchBumpArgv,
  fetchCacheArgv,
  FORCED_NPM_REGISTRY,
  RELEASE_ARGV,
  TEST_PROFILE_SPECS,
} from "./profiles";
export type {
  BuildProfile,
  BuildProfileId,
  TestProfileDetection,
  TestProfileSpec,
} from "./profiles";
export {
  applyVerifiedEdits,
  assertSafeSnapshotFilePath,
  computeSnapshotDigest,
  computeSnapshotDigestFromDir,
  createAttemptWorkspace,
  createFetchWorkspace,
  isStrippedWorkspaceFile,
  listVerifiedSnapshotFiles,
  loadVerifiedSnapshot,
  readVerifiedSnapshotFile,
  resolveSnapshotDir,
  verifyCandidatePatch,
} from "./workspace";
export type {
  AttemptWorkspace,
  CandidateVerificationCheck,
  FetchWorkspace,
  ResolvedCandidateEdit,
  SnapshotFileEntry,
  SnapshotLocatorOptions,
  VerifiedSnapshot,
} from "./workspace";
export {
  DefaultSandboxEvaluator,
  evaluateLockfileHygiene,
  isProtectedRepoPath,
  parsePackageLock,
  parseTestRunOutput,
  redactUntrustedText,
  rewriteSpecPreservingOperator,
} from "./evaluator";
export type {
  BaselineEvaluationInput,
  CandidateEvaluationInput,
  EvaluatorEnvInfo,
  OsvCassetteBundle,
  OsvMode,
  SandboxEvaluator,
  VerifierHooks,
} from "./evaluator";
