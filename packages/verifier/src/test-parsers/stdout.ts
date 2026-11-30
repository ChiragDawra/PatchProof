import type { TestProfile } from "@patchproof/contracts";
import { stripAnsi } from "../diagnostics";

export interface StdoutTestSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly todo: number;
  readonly cancelled: number;
  readonly ambiguous: boolean;
}

export interface ExpectedTestCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly todo: number;
  readonly casesCount: number;
}

function parseNodeTestStdout(clean: string): StdoutTestSummary | null {
  const lines = clean.split(/\r?\n/);
  const testsMatches: number[] = [];
  const passMatches: number[] = [];
  const failMatches: number[] = [];
  const cancelledMatches: number[] = [];
  const skippedMatches: number[] = [];
  const todoMatches: number[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const m = /^(?:ℹ|#)\s*(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)$/.exec(trimmed);
    if (!m) continue;
    const key = m[1];
    const val = Number(m[2]);
    if (key === "tests") testsMatches.push(val);
    else if (key === "pass") passMatches.push(val);
    else if (key === "fail") failMatches.push(val);
    else if (key === "cancelled") cancelledMatches.push(val);
    else if (key === "skipped") skippedMatches.push(val);
    else if (key === "todo") todoMatches.push(val);
  }

  if (testsMatches.length === 0) return null;

  const ambiguous =
    testsMatches.length > 1 ||
    passMatches.length > 1 ||
    failMatches.length > 1 ||
    cancelledMatches.length > 1 ||
    skippedMatches.length > 1 ||
    todoMatches.length > 1;

  return {
    total: testsMatches[0] ?? 0,
    passed: passMatches[0] ?? 0,
    failed: failMatches[0] ?? 0,
    skipped: skippedMatches[0] ?? 0,
    todo: todoMatches[0] ?? 0,
    cancelled: cancelledMatches[0] ?? 0,
    ambiguous,
  };
}

function parseVitestStdout(clean: string): StdoutTestSummary | null {
  const lines = clean.split(/\r?\n/);
  const testLines: string[] = [];
  for (const line of lines) {
    const m = /^\s*Tests\s+(.+\(\d+\))\s*$/.exec(line.trim());
    if (m && m[1]) testLines.push(m[1]);
  }
  if (testLines.length === 0) return null;
  const line = testLines[0] ?? "";
  const totalMatch = /\((\d+)\)\s*$/.exec(line);
  if (!totalMatch) return null;

  const extract = (label: string): number => {
    const m = new RegExp(`(\\d+)\\s+${label}\\b`).exec(line);
    return m ? Number(m[1]) : 0;
  };

  return {
    total: Number(totalMatch[1]),
    passed: extract("passed"),
    failed: extract("failed"),
    skipped: extract("skipped"),
    todo: extract("todo"),
    cancelled: 0,
    ambiguous: testLines.length > 1,
  };
}

function parseJestStdout(clean: string): StdoutTestSummary | null {
  const lines = clean.split(/\r?\n/);
  const testLines: string[] = [];
  for (const line of lines) {
    const m = /^\s*Tests:\s*(.+\d+\s+total)\s*$/.exec(line.trim());
    if (m && m[1]) testLines.push(m[1]);
  }
  if (testLines.length === 0) return null;
  const line = testLines[0] ?? "";
  const totalMatch = /(\d+)\s+total\b/.exec(line);
  if (!totalMatch) return null;

  const extract = (label: string): number => {
    const m = new RegExp(`(\\d+)\\s+${label}\\b`).exec(line);
    return m ? Number(m[1]) : 0;
  };

  return {
    total: Number(totalMatch[1]),
    passed: extract("passed"),
    failed: extract("failed"),
    skipped: extract("skipped") + extract("pending"),
    todo: extract("todo"),
    cancelled: 0,
    ambiguous: testLines.length > 1,
  };
}

/** Parse a stdout test summary if present for the given profile; returns null when absent. */
export function parseStdoutSummary(profile: TestProfile, stdout: string): StdoutTestSummary | null {
  if (!stdout || stdout.trim() === "") return null;
  const clean = stripAnsi(stdout);
  switch (profile) {
    case "node_test":
      return parseNodeTestStdout(clean);
    case "vitest":
      return parseVitestStdout(clean);
    case "jest":
      return parseJestStdout(clean);
  }
}

/**
 * Strict consistency check: counts must sum to total, agree with exitCode,
 * and agree with stdout summary when one is present.
 */
export function verifyCountsConsistency(
  counts: ExpectedTestCounts,
  exitCode: number,
  stdoutSummary: StdoutTestSummary | null,
): boolean {
  if (counts.casesCount !== counts.total) return false;
  if (counts.passed + counts.failed + counts.skipped + counts.todo !== counts.total) return false;
  if ((exitCode === 0) !== (counts.failed === 0)) return false;

  if (stdoutSummary !== null) {
    if (stdoutSummary.ambiguous) return false;
    if (stdoutSummary.cancelled > 0) return false;
    if (stdoutSummary.total !== counts.total) return false;
    if (stdoutSummary.passed !== counts.passed) return false;
    if (stdoutSummary.failed !== counts.failed) return false;
    if (stdoutSummary.skipped !== counts.skipped) return false;
    if (stdoutSummary.todo !== counts.todo) return false;
  }

  return true;
}
