import { isPatchProofError } from "@patchproof/contracts";
import { loadConfig, loadDotEnv } from "../config";
import { openDatabase } from "../db/connection";
import { runMigrations } from "../db/migrate";

try {
  loadDotEnv();
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  try {
    const applied = runMigrations(db);
    console.log(applied.length > 0 ? `applied: ${applied.join(", ")}` : "database is up to date");
  } finally {
    db.close();
  }
} catch (error) {
  console.error(isPatchProofError(error) ? `${error.code}: ${error.message}` : error);
  process.exit(1);
}
