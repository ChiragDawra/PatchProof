import { isPatchProofError } from "@patchproof/contracts";
import { buildApp } from "./app";
import { loadConfig, loadDotEnv } from "./config";
import { createControlPlane, recoverInterruptedRuns } from "./core/control-plane";
import { openDatabase } from "./db/connection";
import { pendingMigrations } from "./db/migrate";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const db = openDatabase(config.databasePath);

  const pending = pendingMigrations(db);
  if (pending.length > 0) {
    db.close();
    console.error(`Pending migrations: ${pending.join(", ")}. Run: pnpm db:migrate`);
    process.exit(1);
  }

  const plane = createControlPlane({ config, db });
  const recovered = recoverInterruptedRuns(db, plane.notifier);
  const app = await buildApp({ config, db, plane });
  if (recovered.failed + recovered.needsReview > 0) app.log.warn(recovered, "recovered interrupted runs");

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    plane.scheduler.stop();
    plane.poller?.stop();
    await app.close();
    db.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: config.host, port: config.port });
  plane.scheduler.start();
  plane.poller?.start();
  app.log.info({ mode: config.mode, modelProvider: config.modelProvider, model: config.modelName }, "PatchProof control plane ready");
}

main().catch((error: unknown) => {
  if (isPatchProofError(error)) {
    console.error(`${error.code}: ${error.message}`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
