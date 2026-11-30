// `pnpm trap [--model fixture|live] [--dir <pack>] [--case <id>] [--no-db]` (docs/TRAP_PACK.md).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, loadDotEnv, REPO_ROOT } from "../../apps/api/src/config";
import { openDatabase } from "../../apps/api/src/db/connection";
import { runMigrations } from "../../apps/api/src/db/migrate";
import { saveTrapSuite } from "../../apps/api/src/db/trap-results";
import { INTERNAL_CASES } from "./cases";
import { describeActual, runSuite, type ModelMode } from "./harness";
import { loadOfficialCases } from "./mapper";
import { toRows, writeReports } from "./report";

function commitId(): string {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--", ":!tests/trap", ":!traces"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: "fixture" },
      dir: { type: "string" },
      case: { type: "string" },
      "no-db": { type: "boolean", default: false },
    },
  });
  const modelMode = values.model as ModelMode;
  if (modelMode !== "fixture" && modelMode !== "live")
    throw new Error("--model must be fixture or live");

  loadDotEnv();
  if (modelMode === "live" && !process.env.ANTHROPIC_API_KEY && !process.env.GEMINI_API_KEY) {
    throw new Error("--model live needs ANTHROPIC_API_KEY or GEMINI_API_KEY (in .env or the environment)");
  }
  const packDir = resolve(values.dir ?? join(REPO_ROOT, "tests/trap/official"));
  if (!existsSync(packDir)) throw new Error(`pack directory not found: ${packDir}`);

  const official = loadOfficialCases(packDir);
  const all = [...INTERNAL_CASES, ...official];
  const cases = values.case ? all.filter((c) => c.id === values.case) : all;
  if (cases.length === 0) throw new Error(`no case ${values.case}`);
  if (official.length === 0)
    console.warn(`warning: no official Trap Pack items in ${packDir}; running internal cases only`);

  console.log(`Trap Pack: ${cases.length} case(s), ${modelMode} model`);
  const results = await runSuite(cases, { modelMode, env: process.env }, (r) => {
    const why =
      r.status === "FAIL"
        ? `  ${r.verdict?.failures.join("; ")}`
        : r.status === "BLOCKED"
          ? `  (${r.trapCase.blockedBy})`
          : "";
    console.log(`${r.status.padEnd(7)} ${r.trapCase.id.padEnd(40)} ${describeActual(r)}${why}`);
  });

  if (!values.case) {
    const written = writeReports(
      results,
      { modelMode, commit: commitId(), generatedAt: new Date().toISOString() },
      {
        root: REPO_ROOT,
        resultsDir: join(REPO_ROOT, "tests/trap"),
        tracesDir: join(REPO_ROOT, "traces/trap"),
      },
    );
    console.log(`wrote ${written.length} file(s) under tests/trap and traces/trap`);
  }
  if (!values["no-db"]) {
    const db = openDatabase(loadConfig().databasePath);
    try {
      runMigrations(db);
      saveTrapSuite(db, toRows(results));
    } finally {
      db.close();
    }
  }

  const failed = results.filter((r) => r.status === "FAIL").length;
  const blocked = results.filter((r) => r.status === "BLOCKED").length;
  console.log(`${results.length - failed - blocked} passed, ${failed} failed, ${blocked} blocked`);
  return failed > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  },
);
