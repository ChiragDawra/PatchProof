import { isPatchProofError } from "@patchproof/contracts";
import { verifyAuditChain } from "../db/audit";
import { loadConfig, loadDotEnv } from "../config";
import { openDatabase } from "../db/connection";

try {
  loadDotEnv();
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  try {
    const result = verifyAuditChain(db);
    if (result.ok) {
      const pruned = result.prunedBefore ? `, continuing from the prune checkpoint before seq ${result.prunedBefore}` : "";
      console.log(`audit chain OK (${result.checked} events${pruned})`);
    } else {
      console.error(
        `audit chain BROKEN at seq ${result.brokenAtSeq}: ${result.reason} (${result.checked} events verified before it)`,
      );
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
} catch (error) {
  console.error(isPatchProofError(error) ? `${error.code}: ${error.message}` : error);
  process.exit(1);
}
