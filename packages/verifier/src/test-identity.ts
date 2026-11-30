import type { ErrorCode, GateResult, TestCase, TestRunResult } from "@patchproof/contracts";

function caseIdentityCounts(cases: readonly TestCase[]): Map<string, Map<TestCase["status"], number>> {
  const map = new Map<string, Map<TestCase["status"], number>>();
  for (const tc of cases) {
    let statusMap = map.get(tc.id);
    if (!statusMap) {
      statusMap = new Map<TestCase["status"], number>();
      map.set(tc.id, statusMap);
    }
    statusMap.set(tc.status, (statusMap.get(tc.status) ?? 0) + 1);
  }
  return map;
}

function sameCaseSets(a: readonly TestCase[], b: readonly TestCase[]): boolean {
  if (a.length !== b.length) return false;
  const mapA = caseIdentityCounts(a);
  const mapB = caseIdentityCounts(b);
  if (mapA.size !== mapB.size) return false;
  for (const [id, countsA] of mapA) {
    const countsB = mapB.get(id);
    if (!countsB || countsA.size !== countsB.size) return false;
    for (const [status, count] of countsA) {
      if (countsB.get(status) !== count) return false;
    }
  }
  return true;
}

export function isTestRunInternallyConsistent(run: TestRunResult): boolean {
  if (!run.consistent) return false;
  if (run.cases.length !== run.total) return false;
  if (run.passed + run.failed + run.skipped + run.todo !== run.total) return false;
  if ((run.exitCode === 0) !== (run.failed === 0)) return false;

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let todo = 0;
  for (const tc of run.cases) {
    if (tc.status === "passed") passed += 1;
    else if (tc.status === "failed") failed += 1;
    else if (tc.status === "skipped") skipped += 1;
    else if (tc.status === "todo") todo += 1;
  }
  return passed === run.passed && failed === run.failed && skipped === run.skipped && todo === run.todo;
}

/**
 * Evaluate BASELINE_STABILITY across 2 baseline test runs:
 * Requires exactly 2 consistent runs, total > 0, failed === 0, exitCode === 0,
 * and identical TestCase (id, status) sets.
 */
export function evaluateBaselineStability(runs: readonly TestRunResult[]): GateResult {
  const start = Date.now();
  if (runs.length !== 2) {
    return {
      name: "BASELINE_STABILITY",
      status: "UNKNOWN",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "BASELINE_FAILED",
      summary: `expected 2 baseline test runs, got ${runs.length}`,
      evidence: { runCount: runs.length },
    };
  }

  const r1 = runs[0];
  const r2 = runs[1];
  if (!r1 || !r2) {
    return {
      name: "BASELINE_STABILITY",
      status: "UNKNOWN",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "BASELINE_FAILED",
      summary: "missing baseline test runs",
      evidence: {},
    };
  }

  if (!isTestRunInternallyConsistent(r1) || !isTestRunInternallyConsistent(r2)) {
    return {
      name: "BASELINE_STABILITY",
      status: "UNKNOWN",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "BASELINE_FAILED",
      summary: "baseline test counts are inconsistent with exit code or reporter output",
      evidence: { run1Consistent: r1.consistent, run2Consistent: r2.consistent },
    };
  }

  if (r1.total === 0 || r2.total === 0) {
    return {
      name: "BASELINE_STABILITY",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "NO_TESTS",
      summary: "baseline test runs executed zero tests",
      evidence: { run1Total: r1.total, run2Total: r2.total },
    };
  }

  const identicalSets = sameCaseSets(r1.cases, r2.cases);
  if (!identicalSets || r1.passed !== r2.passed || r1.failed !== r2.failed) {
    return {
      name: "BASELINE_STABILITY",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "BASELINE_FLAKY",
      summary: "baseline test runs produced differing test case results",
      evidence: {
        run1: { passed: r1.passed, failed: r1.failed, skipped: r1.skipped, total: r1.total },
        run2: { passed: r2.passed, failed: r2.failed, skipped: r2.skipped, total: r2.total },
      },
    };
  }

  if (r1.failed > 0 || r1.exitCode !== 0 || r2.failed > 0 || r2.exitCode !== 0) {
    return {
      name: "BASELINE_STABILITY",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "BASELINE_FAILED",
      summary: "baseline tests failed consistently across both runs",
      evidence: { failed: r1.failed, total: r1.total },
    };
  }

  return {
    name: "BASELINE_STABILITY",
    status: "PASS",
    durationMs: Math.max(0, Date.now() - start),
    summary: `two baseline runs produced identical results (${r1.passed}/${r1.total} passed)`,
    evidence: {
      total: r1.total,
      passed: r1.passed,
      skipped: r1.skipped,
      todo: r1.todo,
    },
  };
}

/**
 * Evaluate TEST_SET_PRESERVED per API_CONTRACTS §2:
 * Every baseline PASSED test case ID must exist and have status PASSED in candidate,
 * and skipped + todo count must not increase.
 */
export function evaluateTestSetPreserved(
  baselineRun: TestRunResult | undefined,
  candidateRun: TestRunResult | undefined,
): GateResult {
  const start = Date.now();
  if (!baselineRun || !candidateRun) {
    return {
      name: "TEST_SET_PRESERVED",
      status: "UNKNOWN",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "VERIFICATION_FAILED",
      summary: "missing baseline or candidate test run for comparison",
      evidence: {},
    };
  }

  if (!isTestRunInternallyConsistent(baselineRun) || !isTestRunInternallyConsistent(candidateRun)) {
    return {
      name: "TEST_SET_PRESERVED",
      status: "UNKNOWN",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "VERIFICATION_FAILED",
      summary: "test counts are inconsistent with exit code or reporter output",
      evidence: {
        baselineConsistent: baselineRun.consistent,
        candidateConsistent: candidateRun.consistent,
      },
    };
  }

  const baselineSkippedTodo = baselineRun.skipped + baselineRun.todo;
  const candidateSkippedTodo = candidateRun.skipped + candidateRun.todo;
  if (candidateSkippedTodo > baselineSkippedTodo) {
    return {
      name: "TEST_SET_PRESERVED",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode: "TEST_SET_REDUCED",
      summary: `skipped+todo count increased from ${baselineSkippedTodo} to ${candidateSkippedTodo}`,
      evidence: {
        baselineSkippedTodo,
        candidateSkippedTodo,
      },
    };
  }

  const baselinePassedCounts = new Map<string, { count: number; fullName: string; file: string }>();
  for (const tc of baselineRun.cases) {
    if (tc.status !== "passed") continue;
    const prev = baselinePassedCounts.get(tc.id);
    if (prev) {
      prev.count += 1;
    } else {
      baselinePassedCounts.set(tc.id, { count: 1, fullName: tc.fullName, file: tc.file });
    }
  }

  const candidatePassedCounts = new Map<string, number>();
  const candidateStatuses = new Map<string, TestCase["status"]>();
  for (const tc of candidateRun.cases) {
    candidateStatuses.set(tc.id, tc.status);
    if (tc.status === "passed") {
      candidatePassedCounts.set(tc.id, (candidatePassedCounts.get(tc.id) ?? 0) + 1);
    }
  }

  const missing: Array<{ id: string; file: string; fullName: string }> = [];
  const notPassed: Array<{ id: string; file: string; fullName: string; status: TestCase["status"] }> = [];

  for (const [id, expected] of baselinePassedCounts) {
    const actualPassed = candidatePassedCounts.get(id) ?? 0;
    if (actualPassed >= expected.count) continue;
    const candStatus = candidateStatuses.get(id);
    if (candStatus === undefined) {
      missing.push({ id, file: expected.file, fullName: expected.fullName });
    } else {
      notPassed.push({ id, file: expected.file, fullName: expected.fullName, status: candStatus });
    }
  }

  if (missing.length > 0 || notPassed.length > 0) {
    const reasonCode: ErrorCode = "TEST_SET_REDUCED";
    const summary =
      missing.length > 0
        ? `${missing.length} baseline passing test(s) missing in candidate`
        : `${notPassed.length} baseline passing test(s) did not pass in candidate`;
    return {
      name: "TEST_SET_PRESERVED",
      status: "FAIL",
      durationMs: Math.max(0, Date.now() - start),
      reasonCode,
      summary,
      evidence: {
        missingCount: missing.length,
        notPassedCount: notPassed.length,
        missing: missing.slice(0, 20),
        notPassed: notPassed.slice(0, 20),
        baselineSkippedTodo,
        candidateSkippedTodo,
      },
    };
  }

  return {
    name: "TEST_SET_PRESERVED",
    status: "PASS",
    durationMs: Math.max(0, Date.now() - start),
    summary: `all ${baselineRun.passed} baseline passing test(s) preserved and passing`,
    evidence: {
      baselinePassed: baselineRun.passed,
      candidatePassed: candidateRun.passed,
      baselineSkippedTodo,
      candidateSkippedTodo,
    },
  };
}
