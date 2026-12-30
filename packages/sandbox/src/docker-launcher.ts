import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { PatchProofError, throwIfAborted } from "@patchproof/contracts";
import { assertSafeRunId } from "./npm-cache";
import { CONTAINER_PATHS, FORCED_NPM_REGISTRY, RELEASE_ARGV } from "./profiles";

/**
 * Where Docker Desktop installs docker.exe on Windows when it is not on PATH. Built from the
 * current user's environment, so no machine-specific user name is baked in. Set DOCKER_BIN to
 * use any other location.
 */
export function windowsDockerFallbacks(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const get = (key: string): string | undefined => {
    const hit = Object.entries(env).find(([k, v]) => k.toUpperCase() === key && typeof v === "string" && v.trim() !== "");
    return hit?.[1]?.trim();
  };
  const win = (...parts: string[]) => parts.join("\\");
  const out: string[] = [];
  const localAppData = get("LOCALAPPDATA");
  if (localAppData) out.push(win(localAppData, "Programs", "DockerDesktop", "resources", "bin", "docker.exe"));
  for (const key of ["PROGRAMFILES", "PROGRAMW6432"]) {
    const base = get(key);
    if (base) out.push(win(base, "Docker", "Docker", "resources", "bin", "docker.exe"));
  }
  out.push(win("C:", "Program Files", "Docker", "Docker", "resources", "bin", "docker.exe"));
  return [...new Set(out)];
}

const DEFAULT_MAX_CAPTURE_BYTES = 256 * 1024;
const RELEASE_TIMEOUT_MS = 30_000;

const FORBIDDEN_CONTAINER_ENV_KEY_RE =
  /(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|GITHUB|ANTHROPIC|CANARY|AWS_|OPENAI_)/i;

const ALLOWED_HOST_CLI_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  "DOCKER_API_VERSION",
  "DOCKER_BIN",
]);

export interface CommandExecutionResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly killed: boolean;
  readonly durationMs: number;
}

export interface DockerSpawnRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onTimeoutOrAbort?: () => Promise<void> | void;
}

export type DockerCommandRunner = (
  request: DockerSpawnRequest,
) => Promise<CommandExecutionResult>;

export interface DockerLauncherOptions {
  readonly workerImage: string;
  readonly memoryMb: number;
  readonly cpus: number;
  readonly pidsLimit: number;
  readonly commandTimeoutSeconds: number;
  readonly dockerBin?: string;
  readonly runner?: DockerCommandRunner;
  readonly knownSecrets?: readonly string[];
  readonly maxOutputBytes?: number;
}

export interface FetchContainerRequest {
  readonly runId: string;
  readonly workspaceDir: string;
  readonly cacheDir?: string;
  readonly argv: readonly string[];
  readonly timeoutSeconds?: number;
}

export interface ExecContainerRequest {
  readonly runId: string;
  readonly workspaceDir?: string;
  readonly cacheDir?: string;
  readonly outDir?: string;
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutSeconds?: number;
}

export interface WorkerReadinessResult {
  readonly ready: boolean;
  readonly dockerAvailable: boolean;
  readonly imagePresent: boolean;
  readonly networkIsolated: boolean;
  readonly workerImageDigest: string;
  readonly nodeVersion: string;
  readonly npmVersion: string;
  readonly error?: string;
}

export function resolveDockerBin(
  explicitBin?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (p: string) => boolean = existsSync,
): string {
  if (explicitBin && explicitBin.trim().length > 0) {
    return explicitBin.trim();
  }
  const envBin = env.DOCKER_BIN?.trim();
  if (envBin && envBin.length > 0) {
    return envBin;
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  const candidates =
    process.platform === "win32" ? ["docker.exe", "docker.cmd", "docker"] : ["docker"];
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const file of candidates) {
      const full = join(trimmed, file);
      if (exists(full)) return full;
    }
  }
  if (process.platform === "win32") {
    for (const fallback of windowsDockerFallbacks(env)) {
      if (exists(fallback)) return fallback;
    }
  }
  return "docker";
}

export function scrubHostProcessEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  knownSecrets: readonly string[] = [],
): Record<string, string> {
  const scrubbed: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!ALLOWED_HOST_CLI_ENV_KEYS.has(key.toUpperCase())) continue;
    if (containsKnownSecret(value, knownSecrets)) continue;
    scrubbed[key] = value;
  }
  return scrubbed;
}

function containsKnownSecret(value: string, knownSecrets: readonly string[]): boolean {
  for (const secret of knownSecrets) {
    if (secret.length >= 4 && value.includes(secret)) return true;
  }
  return false;
}

function assertValidImageName(image: string): string {
  const trimmed = image.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    throw new PatchProofError("CONFIG_INVALID", `invalid worker image: ${image}`);
  }
  return trimmed;
}

function assertPositiveFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new PatchProofError("CONFIG_INVALID", `${name} must be a positive finite number`);
  }
  return value;
}

function assertSafeMountPath(path: string): string {
  if (path.length === 0 || path.includes("\0") || path.includes("\n") || path.includes("\r")) {
    throw new PatchProofError("INVALID_INPUT", `unsafe mount path: ${path}`);
  }
  return resolve(path);
}

function sanitizeContainerEnv(
  env: Readonly<Record<string, string>> | undefined,
  knownSecrets: readonly string[],
): Array<[string, string]> {
  if (!env) return [];
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) {
      throw new PatchProofError("INVALID_INPUT", `invalid container env key: ${key}`);
    }
    if (FORBIDDEN_CONTAINER_ENV_KEY_RE.test(key) || containsKnownSecret(value, knownSecrets)) {
      throw new PatchProofError("INVALID_INPUT", `forbidden container env var: ${key}`);
    }
    if (value.includes("\0") || value.includes("\n")) {
      throw new PatchProofError("INVALID_INPUT", `unsafe value for container env var: ${key}`);
    }
    entries.push([key, value]);
  }
  return entries;
}

function makeContainerName(runId: string, role: "fetch" | "exec" | "release"): string {
  const safe = assertSafeRunId(runId).replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 24);
  const nonce = randomUUID().slice(0, 8);
  return `pp-${role}-${safe}-${nonce}`;
}

export function buildFetchContainerArgs(
  options: Pick<DockerLauncherOptions, "workerImage" | "memoryMb" | "cpus" | "pidsLimit" | "knownSecrets">,
  req: FetchContainerRequest,
  containerName: string,
): string[] {
  const image = assertValidImageName(options.workerImage);
  const memoryMb = Math.round(assertPositiveFinite("memoryMb", options.memoryMb));
  const cpus = assertPositiveFinite("cpus", options.cpus);
  const pidsLimit = Math.round(assertPositiveFinite("pidsLimit", options.pidsLimit));
  const safeRunId = assertSafeRunId(req.runId);
  const workspaceDir = assertSafeMountPath(req.workspaceDir);
  if (req.argv.length === 0) {
    throw new PatchProofError("INVALID_INPUT", "fetch container argv cannot be empty");
  }

  const args: string[] = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--label",
    `patchproof.run=${safeRunId}`,
    "--label",
    "patchproof.role=fetch",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=256m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(pidsLimit),
    "--memory",
    `${memoryMb}m`,
    "--cpus",
    String(cpus),
    "--init",
    "--user",
    "10001:10001",
    "-w",
    CONTAINER_PATHS.workspace,
    "-v",
    `${workspaceDir}:${CONTAINER_PATHS.workspace}:rw`,
  ];

  if (req.cacheDir) {
    const cacheDir = assertSafeMountPath(req.cacheDir);
    args.push("-v", `${cacheDir}:${CONTAINER_PATHS.cache}:rw`);
  }

  const envPairs: Array<[string, string]> = [
    ["HOME", CONTAINER_PATHS.tmp],
    ["NPM_CONFIG_CACHE", CONTAINER_PATHS.cache],
    ["NPM_CONFIG_LOGS_DIR", CONTAINER_PATHS.npmLogs],
    ["NPM_CONFIG_USERCONFIG", "/dev/null"],
    ["NPM_CONFIG_IGNORE_SCRIPTS", "true"],
    ["NPM_CONFIG_REGISTRY", FORCED_NPM_REGISTRY],
    ["NPM_CONFIG_AUDIT", "false"],
    ["NPM_CONFIG_FUND", "false"],
    ["NPM_CONFIG_UPDATE_NOTIFIER", "false"],
  ];
  for (const [k, v] of envPairs) {
    args.push("-e", `${k}=${v}`);
  }

  args.push(image, ...req.argv);
  return args;
}

export function buildExecContainerArgs(
  options: Pick<DockerLauncherOptions, "workerImage" | "memoryMb" | "cpus" | "pidsLimit" | "knownSecrets">,
  req: ExecContainerRequest,
  containerName: string,
): string[] {
  const image = assertValidImageName(options.workerImage);
  const memoryMb = Math.round(assertPositiveFinite("memoryMb", options.memoryMb));
  const cpus = assertPositiveFinite("cpus", options.cpus);
  const pidsLimit = Math.round(assertPositiveFinite("pidsLimit", options.pidsLimit));
  const safeRunId = assertSafeRunId(req.runId);
  if (req.argv.length === 0) {
    throw new PatchProofError("INVALID_INPUT", "exec container argv cannot be empty");
  }

  const args: string[] = [
    "run",
    "--rm",
    "--name",
    containerName,
    "--label",
    `patchproof.run=${safeRunId}`,
    "--label",
    "patchproof.role=exec",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=256m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(pidsLimit),
    "--memory",
    `${memoryMb}m`,
    "--cpus",
    String(cpus),
    "--init",
    "--user",
    "10001:10001",
    "-w",
    CONTAINER_PATHS.workspace,
  ];

  if (req.workspaceDir) {
    const workspaceDir = assertSafeMountPath(req.workspaceDir);
    args.push("-v", `${workspaceDir}:${CONTAINER_PATHS.workspace}:rw`);
  }
  if (req.cacheDir) {
    const cacheDir = assertSafeMountPath(req.cacheDir);
    // Exec containers never mutate the npm cache.
    args.push("-v", `${cacheDir}:${CONTAINER_PATHS.cache}:ro`);
  }
  if (req.outDir) {
    const outDir = assertSafeMountPath(req.outDir);
    args.push("-v", `${outDir}:${CONTAINER_PATHS.out}:rw`);
  }

  const envPairs: Array<[string, string]> = [
    ["HOME", CONTAINER_PATHS.tmp],
    ["NPM_CONFIG_CACHE", CONTAINER_PATHS.cache],
    ["NPM_CONFIG_LOGS_DIR", CONTAINER_PATHS.npmLogs],
    ["NPM_CONFIG_USERCONFIG", "/dev/null"],
    ["NPM_CONFIG_IGNORE_SCRIPTS", "true"],
    ["NPM_CONFIG_OFFLINE", "true"],
    ["NPM_CONFIG_AUDIT", "false"],
    ["NPM_CONFIG_FUND", "false"],
    ["NPM_CONFIG_UPDATE_NOTIFIER", "false"],
    ...sanitizeContainerEnv(req.env, options.knownSecrets ?? []),
  ];
  for (const [k, v] of envPairs) {
    args.push("-e", `${k}=${v}`);
  }

  args.push(image, ...req.argv);
  return args;
}

/**
 * Release container: one fixed script, no network and the usual limits, as the same user 10001. It
 * has no patchproof.run label, so a global stop cannot interrupt cleanup. No repository code runs here.
 */
export function buildReleaseContainerArgs(
  options: Pick<DockerLauncherOptions, "workerImage" | "memoryMb" | "cpus" | "pidsLimit">,
  mountedDir: string,
  containerName: string,
): string[] {
  return [
    "run",
    "--rm",
    "--name",
    containerName,
    "--label",
    "patchproof.role=release",
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(Math.round(assertPositiveFinite("pidsLimit", options.pidsLimit))),
    "--memory",
    `${Math.round(assertPositiveFinite("memoryMb", options.memoryMb))}m`,
    "--cpus",
    String(assertPositiveFinite("cpus", options.cpus)),
    "--init",
    "--user",
    "10001:10001",
    "-v",
    `${assertSafeMountPath(mountedDir)}:${CONTAINER_PATHS.workspace}:rw`,
    assertValidImageName(options.workerImage),
    ...RELEASE_ARGV,
  ];
}

export function createProcessCommandRunner(
  maxCaptureBytes: number = DEFAULT_MAX_CAPTURE_BYTES,
): DockerCommandRunner {
  return (request: DockerSpawnRequest): Promise<CommandExecutionResult> => {
    const started = performance.now();
    return new Promise<CommandExecutionResult>((resolvePromise, rejectPromise) => {
      if (request.signal?.aborted) {
        resolvePromise({
          exitCode: 137,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: true,
          killed: false,
          durationMs: 0,
        });
        return;
      }

      const child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: request.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let timedOut = false;
      let aborted = false;
      let killed = false;
      let settled = false;
      let killPromise: Promise<void> | null = null;

      const triggerStop = (reason: "timeout" | "abort") => {
        if (settled) return;
        if (reason === "timeout") timedOut = true;
        else aborted = true;
        if (!killPromise) {
          killPromise = Promise.resolve(request.onTimeoutOrAbort?.())
            .then(() => {
              killed = true;
            })
            .catch(() => undefined)
            .finally(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // Process already exited.
              }
            });
        }
      };

      const onAbort = () => triggerStop("abort");
      request.signal?.addEventListener("abort", onAbort, { once: true });

      const timer =
        request.timeoutMs !== undefined && request.timeoutMs > 0
          ? setTimeout(() => triggerStop("timeout"), request.timeoutMs)
          : undefined;

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutLen < maxCaptureBytes) {
          const remaining = maxCaptureBytes - stdoutLen;
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutLen += Math.min(chunk.length, remaining);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLen < maxCaptureBytes) {
          const remaining = maxCaptureBytes - stderrLen;
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrLen += Math.min(chunk.length, remaining);
        }
      });

      const cleanupListeners = () => {
        if (timer) clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        rejectPromise(err);
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const finalize = () => {
          resolvePromise({
            exitCode: code ?? (timedOut || aborted ? 137 : 1),
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            timedOut,
            aborted,
            killed: killed || timedOut || aborted,
            durationMs: Math.max(0, Math.round(performance.now() - started)),
          });
        };
        if (killPromise) {
          void killPromise.finally(finalize);
        } else {
          finalize();
        }
      });
    });
  };
}

export class DockerLauncher {
  readonly dockerBin: string;
  private readonly runner: DockerCommandRunner;
  private readonly hostEnv: Record<string, string>;
  private readonly activeContainers = new Map<string, Set<string>>();

  constructor(readonly options: DockerLauncherOptions) {
    assertValidImageName(options.workerImage);
    assertPositiveFinite("memoryMb", options.memoryMb);
    assertPositiveFinite("cpus", options.cpus);
    assertPositiveFinite("pidsLimit", options.pidsLimit);
    assertPositiveFinite("commandTimeoutSeconds", options.commandTimeoutSeconds);

    this.dockerBin = resolveDockerBin(options.dockerBin);
    this.runner =
      options.runner ?? createProcessCommandRunner(options.maxOutputBytes ?? DEFAULT_MAX_CAPTURE_BYTES);
    this.hostEnv = scrubHostProcessEnv(process.env, options.knownSecrets ?? []);
  }

  async runFetch(
    req: FetchContainerRequest,
    signal: AbortSignal,
  ): Promise<CommandExecutionResult> {
    throwIfAborted(signal, "fetch container");
    const containerName = makeContainerName(req.runId, "fetch");
    const args = buildFetchContainerArgs(this.options, req, containerName);
    return this.executeContainer(req.runId, containerName, args, req.timeoutSeconds, signal);
  }

  async runExec(
    req: ExecContainerRequest,
    signal: AbortSignal,
  ): Promise<CommandExecutionResult> {
    throwIfAborted(signal, "exec container");
    const containerName = makeContainerName(req.runId, "exec");
    const args = buildExecContainerArgs(this.options, req, containerName);
    return this.executeContainer(req.runId, containerName, args, req.timeoutSeconds, signal);
  }

  /**
   * Lets the host user read and delete what container user 10001 wrote to a mounted directory. Uses
   * its own deadline instead of the run's signal, so files are still removed after a stop. A failure
   * throws, so evidence is never silently lost.
   */
  async releaseToHost(mountedDir: string): Promise<void> {
    const containerName = makeContainerName("host", "release");
    const result = await this.runner({
      command: this.dockerBin,
      args: buildReleaseContainerArgs(this.options, mountedDir, containerName),
      env: this.hostEnv,
      timeoutMs: RELEASE_TIMEOUT_MS,
      onTimeoutOrAbort: () => this.killContainerName(containerName),
    });
    if (result.timedOut || result.exitCode !== 0) {
      throw new PatchProofError(
        "INTERNAL_ERROR",
        `could not release container files to the host (${result.timedOut ? "timed out" : `exit ${result.exitCode}`})`,
      );
    }
  }

  async kill(runId: string): Promise<{ killed: number; durationMs: number }> {
    const safeRunId = assertSafeRunId(runId);
    const started = performance.now();
    const targets = new Set<string>(this.activeContainers.get(safeRunId) ?? []);

    try {
      const ps = await this.runner({
        command: this.dockerBin,
        args: ["ps", "-q", "--filter", `label=patchproof.run=${safeRunId}`],
        env: this.hostEnv,
        timeoutMs: 10_000,
      });
      if (ps.exitCode === 0) {
        for (const line of ps.stdout.split(/\r?\n/)) {
          const id = line.trim();
          if (id.length > 0) targets.add(id);
        }
      }
    } catch {
      // Best-effort lookup; fall through to tracked containers.
    }

    if (targets.size === 0) {
      return { killed: 0, durationMs: Math.max(0, Math.round(performance.now() - started)) };
    }

    let killed = 0;
    for (const target of targets) {
      try {
        const res = await this.runner({
          command: this.dockerBin,
          args: ["kill", target],
          env: this.hostEnv,
          timeoutMs: 10_000,
        });
        if (res.exitCode === 0) killed += 1;
      } catch {
        // Container may already be exiting.
      }
    }

    return {
      killed,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }

  async cleanup(runId: string): Promise<void> {
    const safeRunId = assertSafeRunId(runId);
    await this.kill(safeRunId);
    this.activeContainers.delete(safeRunId);
    try {
      const ps = await this.runner({
        command: this.dockerBin,
        args: ["ps", "-aq", "--filter", `label=patchproof.run=${safeRunId}`],
        env: this.hostEnv,
        timeoutMs: 10_000,
      });
      if (ps.exitCode === 0) {
        const ids = ps.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (ids.length > 0) {
          await this.runner({
            command: this.dockerBin,
            args: ["rm", "-f", ...ids],
            env: this.hostEnv,
            timeoutMs: 10_000,
          });
        }
      }
    } catch {
      // Cleanup is best-effort for already-removed --rm containers.
    }
  }

  async checkWorkerReadiness(
    workerImage: string = this.options.workerImage,
    signal?: AbortSignal,
  ): Promise<WorkerReadinessResult> {
    const image = assertValidImageName(workerImage);
    try {
      const versionRes = await this.runner({
        command: this.dockerBin,
        args: ["version", "--format", "{{.Server.Version}}"],
        env: this.hostEnv,
        timeoutMs: 10_000,
        signal,
      });
      if (versionRes.exitCode !== 0) {
        return {
          ready: false,
          dockerAvailable: false,
          imagePresent: false,
          networkIsolated: false,
          workerImageDigest: "unknown",
          nodeVersion: "unknown",
          npmVersion: "unknown",
          error: versionRes.stderr.trim() || "Docker daemon unavailable",
        };
      }

      const inspectRes = await this.runner({
        command: this.dockerBin,
        args: ["image", "inspect", "--format", "{{.Id}}||{{json .RepoDigests}}", image],
        env: this.hostEnv,
        timeoutMs: 10_000,
        signal,
      });
      if (inspectRes.exitCode !== 0) {
        return {
          ready: false,
          dockerAvailable: true,
          imagePresent: false,
          networkIsolated: false,
          workerImageDigest: "unknown",
          nodeVersion: "unknown",
          npmVersion: "unknown",
          error: inspectRes.stderr.trim() || `worker image ${image} not found`,
        };
      }

      const workerImageDigest = parseImageDigest(inspectRes.stdout);
      const probeScript = [
        'const net=require("node:net");',
        'const {execSync}=require("node:child_process");',
        'const node=process.version;',
        'const npm=execSync("npm -v",{encoding:"utf8"}).trim();',
        'const s=net.createConnection({host:"1.1.1.1",port:80});',
        's.setTimeout(1500);',
        's.on("connect",()=>{console.log(JSON.stringify({node,npm,isolated:false}));s.destroy();process.exit(1);});',
        'const fail=(e)=>{console.log(JSON.stringify({node,npm,isolated:true,code:e&&e.code?e.code:"ERR"}));process.exit(0);};',
        's.on("error",fail);',
        's.on("timeout",()=>{s.destroy();fail({code:"ETIMEDOUT"});});',
      ].join("");

      const runId = `ready-${randomUUID().slice(0, 8)}`;
      const containerName = makeContainerName(runId, "exec");
      const args = buildExecContainerArgs(
        { ...this.options, workerImage: image },
        { runId, argv: ["node", "-e", probeScript] },
        containerName,
      );
      const probeRes = await this.executeContainer(runId, containerName, args, 15, signal);
      const parsed = parseProbeJson(probeRes.stdout);
      const networkIsolated = probeRes.exitCode === 0 && parsed?.isolated === true;

      return {
        ready: networkIsolated,
        dockerAvailable: true,
        imagePresent: true,
        networkIsolated,
        workerImageDigest,
        nodeVersion: parsed?.node ?? "unknown",
        npmVersion: parsed?.npm ?? "unknown",
        ...(networkIsolated
          ? {}
          : {
              error:
                probeRes.stderr.trim() ||
                "exec container failed --network none isolation probe",
            }),
      };
    } catch (error) {
      if (error instanceof PatchProofError && error.code === "CANCELLED") throw error;
      return {
        ready: false,
        dockerAvailable: false,
        imagePresent: false,
        networkIsolated: false,
        workerImageDigest: "unknown",
        nodeVersion: "unknown",
        npmVersion: "unknown",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async executeContainer(
    runId: string,
    containerName: string,
    args: readonly string[],
    timeoutSeconds: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<CommandExecutionResult> {
    const safeRunId = assertSafeRunId(runId);
    const timeoutMs =
      Math.round(assertPositiveFinite("timeoutSeconds", timeoutSeconds ?? this.options.commandTimeoutSeconds)) *
      1000;

    let set = this.activeContainers.get(safeRunId);
    if (!set) {
      set = new Set<string>();
      this.activeContainers.set(safeRunId, set);
    }
    set.add(containerName);

    let killSent = false;
    const ensureKilled = async () => {
      if (killSent) return;
      killSent = true;
      await this.killContainerName(containerName);
    };

    try {
      const result = await this.runner({
        command: this.dockerBin,
        args,
        env: this.hostEnv,
        timeoutMs,
        signal,
        onTimeoutOrAbort: ensureKilled,
      });

      if (result.aborted || signal?.aborted) {
        await ensureKilled();
        throw new PatchProofError("CANCELLED", "container execution cancelled");
      }
      if (result.timedOut) {
        await ensureKilled();
        return { ...result, killed: true };
      }
      return result;
    } catch (error) {
      if (signal?.aborted) {
        await ensureKilled();
        if (!(error instanceof PatchProofError && error.code === "CANCELLED")) {
          throw new PatchProofError("CANCELLED", "container execution cancelled");
        }
      }
      throw error;
    } finally {
      set.delete(containerName);
      if (set.size === 0) this.activeContainers.delete(safeRunId);
    }
  }

  private async killContainerName(containerName: string): Promise<void> {
    try {
      await this.runner({
        command: this.dockerBin,
        args: ["kill", containerName],
        env: this.hostEnv,
        timeoutMs: 10_000,
      });
    } catch {
      // Ignore if container already stopped.
    }
  }
}

function parseImageDigest(stdout: string): string {
  const [idPart = "", digestsPart = "[]"] = stdout.trim().split("||");
  try {
    const digests: unknown = JSON.parse(digestsPart);
    if (Array.isArray(digests) && typeof digests[0] === "string" && digests[0].length > 0) {
      return digests[0];
    }
  } catch {
    // Fallback to image id.
  }
  return idPart.trim() || "unknown";
}

function parseProbeJson(
  stdout: string,
): { node?: string; npm?: string; isolated?: boolean } | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i] ?? "");
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as { node?: string; npm?: string; isolated?: boolean };
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return null;
}
