import type { TestProfile, TestRunResult } from "@patchproof/contracts";
import { parseJestReport } from "./jest";
import { parseJunitReport } from "./junit";
import { parseVitestReport } from "./vitest";

export { parseJunitReport, type JunitParseOptions } from "./junit";
export { parseVitestReport, type VitestParseOptions } from "./vitest";
export { parseJestReport, type JestParseOptions } from "./jest";
export { parseStdoutSummary, verifyCountsConsistency, type StdoutTestSummary } from "./stdout";

export type TestProfileDetection =
  | { readonly ok: true; readonly profile: TestProfile; readonly reason: string }
  | {
      readonly ok: false;
      readonly reasonCode: "NO_TESTS" | "UNSUPPORTED_TEST_PROFILE";
      readonly reason: string;
    };

const UNSUPPORTED_TEST_DEPS = [
  "mocha",
  "ava",
  "tap",
  "jasmine",
  "karma",
  "uvu",
  "tape",
  "@playwright/test",
  "playwright",
  "cypress",
  "qunit",
] as const;

const UNSUPPORTED_SCRIPT_RE =
  /\b(?:mocha|ava|tap|jasmine|karma|uvu|tape|playwright|cypress|qunit|bun\s+test|deno\s+test|pytest)\b/i;

const NO_TEST_SPECIFIED_RE = /no test specified/i;
const TEST_FILE_RE = /(?:^|\/)(?:(?:test|tests|__tests__)\/.+\.[cm]?[jt]sx?|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/i;
const VITEST_CONFIG_RE = /(?:^|\/)vitest\.config\.[cm]?[jt]s$/i;
const JEST_CONFIG_RE = /(?:^|\/)jest\.config\.[cm]?[jt]s(?:on)?$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * Detect a single supported test profile (`node_test`, `vitest`, or `jest`) from package.json
 * and repository file list, or fail closed with NO_TESTS / UNSUPPORTED_TEST_PROFILE.
 */
export function detectTestProfile(
  manifestInput: unknown,
  repoFiles: readonly string[] = [],
): TestProfileDetection {
  let manifestObj: unknown = manifestInput;
  if (typeof manifestInput === "string") {
    try {
      manifestObj = JSON.parse(manifestInput) as unknown;
    } catch {
      return { ok: false, reasonCode: "UNSUPPORTED_TEST_PROFILE", reason: "package.json is not valid JSON" };
    }
  }
  if (!isRecord(manifestObj)) {
    return { ok: false, reasonCode: "UNSUPPORTED_TEST_PROFILE", reason: "package.json must be an object" };
  }

  const normalizedFiles = repoFiles
    .map((f) => f.replace(/\\/g, "/"))
    .filter((f) => !f.startsWith("node_modules/") && !f.includes("/node_modules/"));

  const deps = {
    ...stringRecord(manifestObj.dependencies),
    ...stringRecord(manifestObj.devDependencies),
  };
  const scripts = stringRecord(manifestObj.scripts);
  const rawTestScript = scripts.test?.trim() ?? "";
  const testScript = NO_TEST_SPECIFIED_RE.test(rawTestScript) ? "" : rawTestScript;

  const hasTestFiles = normalizedFiles.some((f) => TEST_FILE_RE.test(f));

  const unsupportedDep = UNSUPPORTED_TEST_DEPS.find((dep) => dep in deps);
  if (unsupportedDep) {
    return {
      ok: false,
      reasonCode: "UNSUPPORTED_TEST_PROFILE",
      reason: `unsupported test runner dependency: ${unsupportedDep}`,
    };
  }
  if (testScript && UNSUPPORTED_SCRIPT_RE.test(testScript)) {
    return {
      ok: false,
      reasonCode: "UNSUPPORTED_TEST_PROFILE",
      reason: `unsupported test runner in scripts.test`,
    };
  }

  const detected = new Set<TestProfile>();
  const hasVitestConfig = normalizedFiles.some((f) => VITEST_CONFIG_RE.test(f));
  const hasJestConfig = normalizedFiles.some((f) => JEST_CONFIG_RE.test(f));

  if ("vitest" in deps || hasVitestConfig || /\bvitest\b/i.test(testScript)) {
    detected.add("vitest");
  }
  if ("jest" in deps || "@jest/globals" in deps || hasJestConfig || /\bjest\b/i.test(testScript)) {
    detected.add("jest");
  }
  if (/\bnode\b[^\n]*--test\b/.test(testScript)) {
    detected.add("node_test");
  }

  if (detected.size > 1) {
    return {
      ok: false,
      reasonCode: "UNSUPPORTED_TEST_PROFILE",
      reason: `multiple test profiles detected (${[...detected].join(", ")})`,
    };
  }

  if (detected.size === 0) {
    if (testScript.length > 0) {
      return {
        ok: false,
        reasonCode: "UNSUPPORTED_TEST_PROFILE",
        reason: "scripts.test does not match a supported test profile",
      };
    }
    return {
      ok: false,
      reasonCode: "NO_TESTS",
      reason: hasTestFiles ? "no test script or supported test runner configured" : "no tests found in repository",
    };
  }

  if (normalizedFiles.length > 0 && !hasTestFiles) {
    return {
      ok: false,
      reasonCode: "NO_TESTS",
      reason: "repository contains no test files",
    };
  }

  const [profile] = [...detected];
  if (!profile) {
    return { ok: false, reasonCode: "NO_TESTS", reason: "no supported test profile detected" };
  }
  return { ok: true, profile, reason: `detected ${profile} test profile` };
}

export interface ParseTestRunInput {
  readonly profile: TestProfile;
  readonly reporterContent: string;
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly knownSecrets?: readonly string[];
  readonly workspaceRoot?: string;
}

/** Parse reporter output + exit code + stdout/stderr into a TestRunResult with strict consistency checking. */
export function parseTestRun(input: ParseTestRunInput): TestRunResult {
  switch (input.profile) {
    case "node_test":
      return parseJunitReport(input);
    case "vitest":
      return parseVitestReport(input);
    case "jest":
      return parseJestReport(input);
  }
}
