// `pnpm demo [fixtureId]`: one registered fixture end to end through the real control plane
// (default compatibility-repair). Uses DATABASE_PATH, so the dashboard shows the run afterwards.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isPatchProofError } from "@patchproof/contracts";
import { loadConfig, loadDotEnv } from "../config";
import { createControlPlane } from "../core/control-plane";
import { buildEvidence } from "../core/evidence-service";
import { SANDBOX_SCENARIOS } from "../core/sandbox-scenarios";
import { listGateResults, loadRun } from "../core/run-store";
import { openDatabase } from "../db/connection";
import { pendingMigrations } from "../db/migrate";

async function main(): Promise<number> {
  loadDotEnv();
  const config = loadConfig();
  if (config.mode !== "sandbox") throw new Error("pnpm demo runs sandbox fixtures; set APP_MODE=sandbox");
  const fixtureId = process.argv[2] ?? "compatibility-repair";
  const db = openDatabase(config.databasePath);
  try {
    if (pendingMigrations(db).length > 0) throw new Error("pending migrations; run pnpm db:migrate");
    const plane = createControlPlane({ config, db });
    if (!(fixtureId in SANDBOX_SCENARIOS)) {
      const worker = await plane.checkWorker(AbortSignal.timeout(60_000));
      if (worker && !worker.ready) {
        throw new Error(`Docker worker not ready (${worker.error ?? "unknown"}); start Docker and run pnpm worker:build`);
      }
    }

    const { runIds, duplicate } = await plane.runs.createSandboxRun(fixtureId);
    if (duplicate) {
      // Never print an earlier run under the current model's name: it may have used another model.
      throw new Error(
        `${fixtureId} already ran on this database (run ${runIds[0]}), so nothing ran now. ` +
          "For a new run, set DATABASE_PATH to a new file, then run pnpm db:migrate and pnpm demo",
      );
    }
    const model = config.modelProvider === "fixture" ? "fixture (scripted)" : `${config.modelProvider} ${config.modelName}`;
    console.log(`fixture ${fixtureId} · model ${model}`);
    await plane.scheduler.drain();

    let failed = false;
    mkdirSync(config.artifactDir, { recursive: true });
    for (const runId of runIds) {
      const run = loadRun(db, runId);
      if (!run) continue;
      failed ||= run.state === "FAILED";
      console.log(`\nrun ${runId}: ${run.state}${run.reasonCode ? ` ${run.reasonCode}` : ""} (attempts: ${run.attemptCount})`);
      for (const { phase, attempt, gate } of listGateResults(db, runId)) {
        console.log(`  ${phase.padEnd(12)} ${attempt ? `#${attempt}` : "  "} ${gate.name.padEnd(28)} ${gate.status}`);
      }
      if (run.diagnosis) console.log(`  diagnosis: ${run.diagnosis.slice(0, 400)}`);
      const file = join(config.artifactDir, `${runId}.evidence.json`);
      writeFileSync(file, `${JSON.stringify(buildEvidence(db, config, runId), null, 2)}\n`);
      const shown = relative(config.repoRoot, file);
      console.log(`  evidence: ${file}\n  check it: pnpm replay ${shown.startsWith("..") ? file : shown}`);
    }
    return failed ? 1 : 0;
  } finally {
    db.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(isPatchProofError(error) ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
