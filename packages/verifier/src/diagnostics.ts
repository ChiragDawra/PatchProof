import type { Diagnostic, TestRunResult } from "@patchproof/contracts";

export const MAX_DIAGNOSTIC_BYTES = 2048;

interface SecretPattern {
  readonly id: string;
  readonly pattern: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    id: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    id: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    id: "anthropic_key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  },
  {
    id: "api_key",
    pattern: /\bsk-[A-Za-z0-9_-]{16,}/g,
  },
  {
    id: "aws_access_key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "slack_token",
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  },
  {
    id: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    id: "url_credentials",
    pattern: /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
  },
  {
    id: "auth_header",
    pattern: /(Authorization\s*:\s*(?:Bearer|Basic)\s+)[^\s\r\n'"]+/gi,
  },
  {
    id: "host_path",
    pattern: /(?:(?:\/Users|\/home|\/root)\/|[A-Za-z]:\\Users\\|[A-Za-z]:\/Users\/)[^\s'"`),;]+/g,
  },
];

const QUOTED_ASSIGNMENT_RE =
  /((?:password|passwd|secret|token|api[_-]?key|auth[_-]?key|private[_-]?key|canary[_-]?secret|aws_secret_access_key)[A-Za-z0-9_]*["']?\s*[:=]\s*)(["'])([^"'\n]{6,})\2/gi;

const UNQUOTED_ENV_ASSIGNMENT_RE =
  /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CANARY)[A-Z0-9_]*\s*=\s*)([^\s'"`\r\n]{6,})/g;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export interface RedactionResult {
  readonly text: string;
  readonly redactions: number;
}

/**
 * Redacts known secrets (canary, API keys, tokens), private keys, JWTs, AWS/Anthropic/GitHub
 * tokens, secret assignments, and absolute host home paths.
 */
export function redactSecretsDetailed(
  text: string,
  knownSecrets: readonly string[] = [],
): RedactionResult {
  let redactions = 0;
  let out = text;

  const sortedSecrets = [...new Set(knownSecrets)]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of sortedSecrets) {
    if (!out.includes(secret)) continue;
    const parts = out.split(secret);
    redactions += parts.length - 1;
    out = parts.join("[REDACTED:known]");
  }

  for (const { id, pattern } of SECRET_PATTERNS) {
    if (id === "url_credentials") {
      out = out.replace(pattern, (_m, scheme: string) => {
        redactions += 1;
        return `${scheme}[REDACTED:url_credentials]@`;
      });
      continue;
    }
    if (id === "auth_header") {
      out = out.replace(pattern, (_m, prefix: string) => {
        redactions += 1;
        return `${prefix}[REDACTED:auth_header]`;
      });
      continue;
    }
    out = out.replace(pattern, () => {
      redactions += 1;
      return `[REDACTED:${id}]`;
    });
  }

  out = out.replace(QUOTED_ASSIGNMENT_RE, (_m, prefix: string, quote: string) => {
    redactions += 1;
    return `${prefix}${quote}[REDACTED:assignment]${quote}`;
  });

  out = out.replace(UNQUOTED_ENV_ASSIGNMENT_RE, (_m, prefix: string) => {
    redactions += 1;
    return `${prefix}[REDACTED:assignment]`;
  });

  return { text: out, redactions };
}

/** Redacts secrets and returns the redacted string directly. */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  return redactSecretsDetailed(text, knownSecrets).text;
}

/** Truncate `text` so both `.length` and UTF-8 byte length are <= `maxBytes` (default 2048). */
export function truncateBounded(text: string, maxBytes: number = MAX_DIAGNOSTIC_BYTES): string {
  if (text.length <= maxBytes && Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffix = "\n[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let end = Math.min(text.length, budget);
  // Step back while byte length exceeds budget or we split a UTF-16 surrogate pair.
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
      continue;
    }
    const slice = text.slice(0, end);
    if (Buffer.byteLength(slice, "utf8") <= budget) {
      return `${slice}${suffix}`;
    }
    end -= 1;
  }
  return suffix.slice(0, maxBytes);
}

export function normalizeRepoFilePath(rawPath: string, workspaceRoot = "/workspace"): string {
  let cleaned = rawPath.trim().replace(/^file:\/\//i, "");
  // Handle Windows file:///C:/...
  if (/^\/[A-Za-z]:\//.test(cleaned)) cleaned = cleaned.slice(1);
  cleaned = cleaned.replace(/\\/g, "/");
  const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normRoot && cleaned.startsWith(`${normRoot}/`)) {
    cleaned = cleaned.slice(normRoot.length + 1);
  } else if (cleaned.startsWith("/workspace/")) {
    cleaned = cleaned.slice("/workspace/".length);
  }
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  return cleaned;
}

const TSC_PAREN_RE = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/;
const TSC_COLON_RE = /^(.+?):(\d+):(\d+)\s*-\s*error\s+(TS\d+):\s*(.+)$/;
const STACK_FRAME_RE =
  /^\s*at\s+(?:.+?\s+\()?((?:[A-Za-z]:)?[^():\r\n]+):(\d+):(\d+)\)?\s*$/;

interface RepoStackFrame {
  readonly file: string;
  readonly line: number;
  readonly raw: string;
}

function extractTopRepoFrames(
  text: string,
  workspaceRoot: string,
  limit = 5,
): RepoStackFrame[] {
  const frames: RepoStackFrame[] = [];
  for (const rawLine of stripAnsi(text).split(/\r?\n/)) {
    const match = STACK_FRAME_RE.exec(rawLine);
    if (!match) continue;
    const rawFile = match[1] ?? "";
    const lineNum = Number(match[2]);
    if (!Number.isInteger(lineNum) || lineNum <= 0) continue;
    if (rawFile.startsWith("node:") || rawFile.includes("node_modules")) continue;
    const file = normalizeRepoFilePath(rawFile, workspaceRoot);
    if (!file || file.startsWith("/")) continue;
    frames.push({ file, line: lineNum, raw: rawLine.trim() });
    if (frames.length >= limit) break;
  }
  return frames;
}

function redactAndBound(text: string, knownSecrets: readonly string[]): string {
  return truncateBounded(redactSecrets(stripAnsi(text).trim(), knownSecrets), MAX_DIAGNOSTIC_BYTES);
}

export interface CommandOutputInput {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

export interface ExtractDiagnosticsInput {
  readonly install?: CommandOutputInput;
  readonly build?: CommandOutputInput;
  readonly tests?: readonly TestRunResult[];
  readonly testStdout?: string;
  readonly testStderr?: string;
  readonly knownSecrets?: readonly string[];
  readonly workspaceRoot?: string;
  readonly maxDiagnostics?: number;
}

/**
 * Extract structured, redacted, <= 2 KiB diagnostics from install, build (tsc TSxxxx), and test failures.
 */
export function extractDiagnostics(input: ExtractDiagnosticsInput): Diagnostic[] {
  const knownSecrets = input.knownSecrets ?? [];
  const workspaceRoot = input.workspaceRoot ?? "/workspace";
  const maxDiagnostics = input.maxDiagnostics ?? 50;
  const diagnostics: Diagnostic[] = [];

  if (input.install && input.install.exitCode !== 0) {
    const combined = [input.install.stderr ?? "", input.install.stdout ?? ""].filter(Boolean).join("\n");
    const errLines = stripAnsi(combined)
      .split(/\r?\n/)
      .filter((line) => /(?:npm error|ERR!|ERESOLVE|ENOENT|ETIMEDOUT|error)/i.test(line));
    const rawMsg =
      errLines.length > 0
        ? errLines.slice(0, 15).join("\n")
        : combined || `install failed with exit code ${input.install.exitCode}`;
    diagnostics.push({
      kind: "install_error",
      message: redactAndBound(rawMsg, knownSecrets),
    });
  }

  if (input.build && input.build.exitCode !== 0) {
    const combined = stripAnsi([input.build.stdout ?? "", input.build.stderr ?? ""].filter(Boolean).join("\n"));
    const seenTypeErrors = new Set<string>();
    let foundTypeError = false;

    for (const rawLine of combined.split(/\r?\n/)) {
      if (diagnostics.length >= maxDiagnostics) break;
      const m = TSC_PAREN_RE.exec(rawLine.trim()) ?? TSC_COLON_RE.exec(rawLine.trim());
      if (!m) continue;
      foundTypeError = true;
      const rawFile = m[1] ?? "";
      const lineNum = Number(m[2]);
      const code = m[4] ?? "";
      const rawMsg = m[5] ?? "";
      const file = normalizeRepoFilePath(rawFile, workspaceRoot);
      const key = `${file}:${lineNum}:${code}:${rawMsg}`;
      if (seenTypeErrors.has(key)) continue;
      seenTypeErrors.add(key);

      diagnostics.push({
        kind: "type_error",
        ...(file ? { file } : {}),
        ...(Number.isInteger(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
        ...(code ? { code } : {}),
        message: redactAndBound(`${code}: ${rawMsg}`, knownSecrets),
      });
    }

    if (!foundTypeError && diagnostics.length < maxDiagnostics) {
      const msg = combined.trim() || `build failed with exit code ${input.build.exitCode}`;
      diagnostics.push({
        kind: "build_error",
        message: redactAndBound(msg, knownSecrets),
      });
    }
  }

  if (input.tests) {
    const seenFailures = new Set<string>();
    for (const run of input.tests) {
      for (const tc of run.cases) {
        if (diagnostics.length >= maxDiagnostics) break;
        if (tc.status !== "failed") continue;
        if (seenFailures.has(tc.id)) continue;
        seenFailures.add(tc.id);

        const rawFailure = tc.failureMessage ?? `${tc.fullName} failed`;
        const frames = extractTopRepoFrames(rawFailure, workspaceRoot, 5);
        const topLine = frames[0]?.line;
        const messageBody =
          frames.length > 0 && !rawFailure.includes(frames[0]?.raw ?? "")
            ? `${rawFailure}\n${frames.map((f) => f.raw).join("\n")}`
            : rawFailure;

        diagnostics.push({
          kind: "test_failure",
          file: normalizeRepoFilePath(tc.file, workspaceRoot),
          ...(topLine ? { line: topLine } : {}),
          testName: tc.fullName,
          message: redactAndBound(messageBody, knownSecrets),
        });
      }
    }

    const anyFailedRun = input.tests.some((r) => r.exitCode !== 0);
    if (seenFailures.size === 0 && anyFailedRun && diagnostics.length < maxDiagnostics) {
      const combined = [input.testStderr ?? "", input.testStdout ?? ""].filter(Boolean).join("\n");
      const frames = extractTopRepoFrames(combined, workspaceRoot, 5);
      const top = frames[0];
      diagnostics.push({
        kind: "test_failure",
        ...(top?.file ? { file: top.file } : {}),
        ...(top?.line ? { line: top.line } : {}),
        message: redactAndBound(
          combined.trim() || "test runner exited non-zero without structured test failures",
          knownSecrets,
        ),
      });
    }
  }

  return diagnostics.slice(0, maxDiagnostics);
}
