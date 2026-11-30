import type { TestCase, TestProfile, TestRunResult } from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { normalizeRepoFilePath, redactSecrets, truncateBounded } from "../diagnostics";
import { parseStdoutSummary, verifyCountsConsistency } from "./stdout";

interface AssertionResult {
  readonly ancestorTitles?: readonly string[];
  readonly title?: string;
  readonly fullName?: string;
  readonly status: string;
  readonly duration?: number | null;
  readonly failureMessages?: readonly string[];
}

interface TestSuiteResult {
  readonly name: string;
  readonly status?: string;
  readonly message?: string;
  readonly assertionResults?: readonly AssertionResult[];
}

interface JsonReporterOutput {
  readonly numTotalTests: number;
  readonly numPassedTests: number;
  readonly numFailedTests: number;
  readonly numPendingTests?: number;
  readonly numTodoTests?: number;
  readonly numFailedTestSuites?: number;
  readonly success?: boolean;
  readonly testResults: readonly TestSuiteResult[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === "string");
}

function parseJsonReporterOutput(raw: unknown): JsonReporterOutput | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonNegInt(raw.numTotalTests) ||
    !isNonNegInt(raw.numPassedTests) ||
    !isNonNegInt(raw.numFailedTests) ||
    !Array.isArray(raw.testResults)
  ) {
    return null;
  }
  if (raw.numPendingTests !== undefined && !isNonNegInt(raw.numPendingTests)) return null;
  if (raw.numTodoTests !== undefined && !isNonNegInt(raw.numTodoTests)) return null;
  if (raw.numFailedTestSuites !== undefined && !isNonNegInt(raw.numFailedTestSuites)) return null;
  if (raw.success !== undefined && typeof raw.success !== "boolean") return null;

  for (const suite of raw.testResults) {
    if (!isRecord(suite) || typeof suite.name !== "string") return null;
    if (suite.status !== undefined && typeof suite.status !== "string") return null;
    if (suite.message !== undefined && typeof suite.message !== "string") return null;
    if (suite.assertionResults !== undefined) {
      if (!Array.isArray(suite.assertionResults)) return null;
      for (const ar of suite.assertionResults) {
        if (!isRecord(ar) || typeof ar.status !== "string") return null;
        if (ar.ancestorTitles !== undefined && !isStringArray(ar.ancestorTitles)) return null;
        if (ar.title !== undefined && typeof ar.title !== "string") return null;
        if (ar.fullName !== undefined && typeof ar.fullName !== "string") return null;
        if (ar.duration !== undefined && ar.duration !== null && typeof ar.duration !== "number") return null;
        if (ar.failureMessages !== undefined && !isStringArray(ar.failureMessages)) return null;
      }
    }
  }
  return raw as unknown as JsonReporterOutput;
}

export interface JsonTestParseOptions {
  readonly reporterContent: string;
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly knownSecrets?: readonly string[];
  readonly workspaceRoot?: string;
}

export function parseJsonTestReport(
  profile: Extract<TestProfile, "vitest" | "jest">,
  opts: JsonTestParseOptions,
): TestRunResult {
  const reporterSha256 = sha256Hex(opts.reporterContent);
  const knownSecrets = opts.knownSecrets ?? [];
  const workspaceRoot = opts.workspaceRoot ?? "/workspace";
  const stdoutSummary = parseStdoutSummary(profile, opts.stdout ?? "");

  const invalidResult = (): TestRunResult => ({
    profile,
    exitCode: opts.exitCode,
    passed: 0,
    failed: 0,
    skipped: 0,
    todo: 0,
    total: 0,
    cases: [],
    reporterSha256,
    consistent: false,
  });

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(opts.reporterContent) as unknown;
  } catch {
    return invalidResult();
  }

  const data = parseJsonReporterOutput(parsedJson);
  if (!data) {
    return invalidResult();
  }
  const cases: TestCase[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let todo = 0;
  let statusKnown = true;

  for (const suite of data.testResults) {
    const file = normalizeRepoFilePath(suite.name, workspaceRoot) || "unknown";
    for (const assertion of suite.assertionResults ?? []) {
      const joined = [...(assertion.ancestorTitles ?? []), assertion.title ?? ""]
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" ");
      const fullName = assertion.fullName?.trim() || joined || "unnamed";
      const id = sha256Hex(`${file}::${fullName}`);

      let status: TestCase["status"];
      switch (assertion.status) {
        case "passed":
          status = "passed";
          passed += 1;
          break;
        case "failed":
          status = "failed";
          failed += 1;
          break;
        case "todo":
          status = "todo";
          todo += 1;
          break;
        case "skipped":
        case "pending":
        case "disabled":
          status = "skipped";
          skipped += 1;
          break;
        default:
          status = "failed";
          failed += 1;
          statusKnown = false;
          break;
      }

      const durationMs =
        typeof assertion.duration === "number" &&
        Number.isFinite(assertion.duration) &&
        assertion.duration >= 0
          ? Math.round(assertion.duration)
          : undefined;

      const rawFailure = (assertion.failureMessages ?? []).filter(Boolean).join("\n");
      const failureMessage =
        status === "failed" && rawFailure.length > 0
          ? truncateBounded(redactSecrets(rawFailure, knownSecrets), 2048)
          : undefined;

      cases.push({
        id,
        file,
        fullName,
        status,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(failureMessage !== undefined ? { failureMessage } : {}),
      });
    }
  }

  const total = cases.length;
  const pendingMatches =
    data.numTodoTests !== undefined
      ? (data.numPendingTests ?? 0) === skipped && data.numTodoTests === todo
      : (data.numPendingTests ?? 0) === skipped + todo;

  const summaryMatches =
    data.numTotalTests === total &&
    data.numPassedTests === passed &&
    data.numFailedTests === failed &&
    pendingMatches &&
    (data.success === undefined || data.success === (opts.exitCode === 0)) &&
    (data.numFailedTestSuites === undefined || (data.numFailedTestSuites > 0) === (opts.exitCode !== 0 && (failed > 0 || data.numFailedTestSuites > 0)));

  const suiteMismatch =
    data.numFailedTestSuites !== undefined &&
    ((data.numFailedTestSuites === 0 && failed > 0) ||
      (data.numFailedTestSuites > 0 && opts.exitCode === 0));

  const consistent =
    statusKnown &&
    summaryMatches &&
    !suiteMismatch &&
    verifyCountsConsistency(
      { total, passed, failed, skipped, todo, casesCount: cases.length },
      opts.exitCode,
      stdoutSummary,
    );

  return {
    profile,
    exitCode: opts.exitCode,
    passed,
    failed,
    skipped,
    todo,
    total,
    cases,
    reporterSha256,
    consistent,
  };
}
