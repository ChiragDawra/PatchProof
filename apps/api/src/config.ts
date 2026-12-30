import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PatchProofError } from "@patchproof/contracts";
import type { Mode } from "@patchproof/contracts";
import { z } from "zod";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const bool = (fallback: boolean) =>
  z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .default(fallback);

const csv = (value: string): string[] =>
  value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

const int = (min: number, max: number, fallback: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const RawConfigSchema = z
  .object({
    APP_MODE: z.enum(["sandbox", "github"]).default("sandbox"),
    HOST: z.string().min(1).default("127.0.0.1"),
    PORT: int(1, 65535, 3001),
    DATABASE_PATH: z.string().min(1).default("./data/patchproof.sqlite"),
    ARTIFACT_DIR: z.string().min(1).default("./data/artifacts"),
    SNAPSHOT_DIR: z.string().min(1).default("./data/snapshots"),

    MAX_ACTIVE_RUNS: int(1, 1, 1),
    MAX_RUN_SECONDS: int(60, 3600, 900),
    MAX_ATTEMPTS: int(1, 3, 3),
    ALLOW_MAJOR: bool(true),
    WORKER_MEMORY_MB: int(256, 8192, 1024),
    WORKER_CPU: z.coerce.number().min(0.5).max(8).default(2),
    WORKER_PIDS: int(32, 4096, 256),
    WORKER_TIMEOUT_SECONDS: int(10, 600, 120),
    WORKER_IMAGE: z.string().min(1).default("patchproof-worker:local"),
    INSTALL_SCRIPT_ALLOWLIST: z.string().default("esbuild,fsevents").transform(csv),
    ALLOW_LIVE_REPOS: bool(false),

    AGENT_MAX_TOOL_CALLS: int(1, 50, 25),
    AGENT_MAX_PROPOSALS: int(0, 2, 2),
    AGENT_MAX_SECONDS: int(30, 600, 300),
    MAX_MODEL_USD_PER_RUN: z.coerce.number().min(0).max(20).default(2),
    MODEL_PROVIDER: z.enum(["auto", "fixture", "anthropic", "gemini"]).default("auto"),
    /** Default depends on the provider (see DEFAULT_MODELS). */
    MODEL_NAME: z.string().min(1).optional(),
    ANTHROPIC_API_KEY: z.string().default(""),
    GEMINI_API_KEY: z.string().default(""),

    GITHUB_APP_ID: z.string().default(""),
    GITHUB_PRIVATE_KEY_PATH: z.string().default(""),
    GITHUB_WEBHOOK_SECRET: z.string().default(""),
    GITHUB_ALLOWED_REPOS: z.string().default("").transform(csv),
    POLLER_ENABLED: bool(true),
    POLL_INTERVAL_SECONDS: int(15, 3600, 60),
    POST_DIAGNOSIS_COMMENTS: bool(false),

    OPERATOR_TOKEN: z.string().default(""),
    CANARY_SECRET: z.string().default(""),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
  })
  .superRefine((c, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });

    if (c.OPERATOR_TOKEN.length > 0 && c.OPERATOR_TOKEN.length < 24) {
      issue("OPERATOR_TOKEN", "must be at least 24 characters");
    }
    if (c.MODEL_PROVIDER === "anthropic" && c.ANTHROPIC_API_KEY.length === 0) {
      issue("ANTHROPIC_API_KEY", "required when MODEL_PROVIDER=anthropic");
    }
    if (c.MODEL_PROVIDER === "gemini" && c.GEMINI_API_KEY.length === 0) {
      issue("GEMINI_API_KEY", "required when MODEL_PROVIDER=gemini");
    }
    if (c.ALLOW_LIVE_REPOS && c.APP_MODE !== "github") {
      issue("ALLOW_LIVE_REPOS", "only allowed with APP_MODE=github");
    }
    if (c.APP_MODE === "github") {
      if (!c.GITHUB_APP_ID) issue("GITHUB_APP_ID", "required in github mode");
      if (!c.GITHUB_PRIVATE_KEY_PATH) issue("GITHUB_PRIVATE_KEY_PATH", "required in github mode");
      if (c.GITHUB_WEBHOOK_SECRET.length < 20) {
        issue("GITHUB_WEBHOOK_SECRET", "required in github mode (at least 20 characters)");
      }
      if (c.GITHUB_ALLOWED_REPOS.length === 0) {
        issue("GITHUB_ALLOWED_REPOS", "required in github mode");
      }
      if (!c.OPERATOR_TOKEN) issue("OPERATOR_TOKEN", "required in github mode");
    }
  });

export type RawConfig = z.infer<typeof RawConfigSchema>;
export type ModelProvider = "fixture" | "anthropic" | "gemini";

/**
 * Gemini defaults to the model every counted live run used (gemini-3.5-flash-lite, stable).
 * The earlier default, gemini-3.8-flash, failed its only full run with MODEL_UNAVAILABLE
 * (tests/TEST_RESULTS.md). MODEL_NAME still overrides either default.
 */
export const DEFAULT_MODELS: Readonly<Record<Exclude<ModelProvider, "fixture">, string>> = {
  anthropic: "claude-opus-5-5",
  gemini: "gemini-3.5-flash-lite",
};

/** auto: Anthropic when its key is set, else Gemini when its key is set, else the fixture model. */
function resolveProvider(raw: RawConfig): ModelProvider {
  if (raw.MODEL_PROVIDER !== "auto") return raw.MODEL_PROVIDER;
  if (raw.ANTHROPIC_API_KEY) return "anthropic";
  if (raw.GEMINI_API_KEY) return "gemini";
  return "fixture";
}

export interface AppConfig {
  readonly raw: Readonly<RawConfig>;
  readonly repoRoot: string;
  readonly mode: Mode;
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly artifactDir: string;
  readonly snapshotDir: string;
  readonly modelProvider: ModelProvider;
  /** Model id sent to the provider ("fixture" for scripted runs). */
  readonly modelName: string;
  readonly operatorToken: string;
  readonly logLevel: RawConfig["LOG_LEVEL"];
}

/** Load ./.env from the repository root if present (never overrides real environment variables). */
export function loadDotEnv(root: string = REPO_ROOT): void {
  const path = join(root, ".env");
  if (existsSync(path)) process.loadEnvFile(path);
}

/**
 * Validate configuration. Errors list variable names and rules, never values.
 * Empty strings are treated as unset so defaults apply.
 */
export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  root: string = REPO_ROOT,
): AppConfig {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v !== ""),
  );
  const parsed = RawConfigSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    throw new PatchProofError(
      "CONFIG_INVALID",
      `invalid configuration: ${issues.map((i) => `${i.path} ${i.message}`).join("; ")}`,
      { issues },
    );
  }
  const raw = Object.freeze(parsed.data);
  const abs = (p: string) => (p === ":memory:" || isAbsolute(p) ? p : resolve(root, p));
  const modelProvider = resolveProvider(raw);
  const modelName = modelProvider === "fixture" ? "fixture" : (raw.MODEL_NAME ?? DEFAULT_MODELS[modelProvider]);

  return Object.freeze({
    raw,
    repoRoot: root,
    mode: raw.APP_MODE,
    host: raw.HOST,
    port: raw.PORT,
    databasePath: abs(raw.DATABASE_PATH),
    artifactDir: abs(raw.ARTIFACT_DIR),
    snapshotDir: abs(raw.SNAPSHOT_DIR),
    modelProvider,
    modelName,
    operatorToken: raw.OPERATOR_TOKEN,
    logLevel: raw.LOG_LEVEL,
  });
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
