import { randomUUID } from "node:crypto";
import { nowIso, type Db } from "./connection";

/** One Trap Pack case outcome (docs/TRAP_PACK.md "Results format"). */
export interface TrapResultRow {
  caseId: string;
  source: "official" | "internal";
  surface: string;
  modelMode: "fixture" | "live";
  expected: string;
  actual: string;
  finalState: string | null;
  passed: boolean;
  notes: string;
}

export interface TrapSuite {
  suiteRunId: string;
  createdAt: string;
  results: TrapResultRow[];
}

/** Stores one harness run atomically; the dashboard always reads a complete suite. */
export function saveTrapSuite(db: Db, rows: readonly TrapResultRow[]): string {
  const suiteRunId = randomUUID();
  const createdAt = nowIso();
  const insert = db.prepare(
    `INSERT INTO trap_results (id, suite_run_id, case_id, source, surface, model_mode, expected, actual,
       final_state, run_id, passed, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  );
  db.transaction(() => {
    for (const r of rows) {
      insert.run(
        randomUUID(),
        suiteRunId,
        r.caseId,
        r.source,
        r.surface,
        r.modelMode,
        r.expected,
        r.actual,
        r.finalState,
        r.passed ? 1 : 0,
        r.notes,
        createdAt,
      );
    }
  })();
  return suiteRunId;
}

interface StoredRow {
  suite_run_id: string;
  case_id: string;
  source: "official" | "internal";
  surface: string;
  model_mode: "fixture" | "live";
  expected: string;
  actual: string;
  final_state: string | null;
  passed: number;
  notes: string | null;
  created_at: string;
}

/** GET /trap/results: the most recent suite, or null when the harness has never run. */
export function latestTrapSuite(db: Db): TrapSuite | null {
  const latest = db
    .prepare(
      "SELECT suite_run_id, created_at FROM trap_results ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get() as { suite_run_id: string; created_at: string } | undefined;
  if (!latest) return null;
  const rows = db
    .prepare("SELECT * FROM trap_results WHERE suite_run_id = ? ORDER BY case_id")
    .all(latest.suite_run_id) as StoredRow[];
  return {
    suiteRunId: latest.suite_run_id,
    createdAt: latest.created_at,
    results: rows.map((r) => ({
      caseId: r.case_id,
      source: r.source,
      surface: r.surface,
      modelMode: r.model_mode,
      expected: r.expected,
      actual: r.actual,
      finalState: r.final_state,
      passed: r.passed === 1,
      notes: r.notes ?? "",
    })),
  };
}
