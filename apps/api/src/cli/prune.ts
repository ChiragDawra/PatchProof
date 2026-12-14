import { isPatchProofError } from "@patchproof/contracts";
import { loadConfig, loadDotEnv } from "../config";
import { openDatabase } from "../db/connection";
import { pruneRetention } from "../db/prune";

// pnpm db:prune [--dry-run] [--artifact-days N] [--audit-days N]
// Explicit operator action (docs/DATABASE_DESIGN.md "Retention"). Defaults: 7 and 30 days.

function numberFlag(args: readonly string[], name: string): number | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = Number(args[at + 1]);
  if (!Number.isFinite(value)) throw new Error(`${name} needs a number of days`);
  return value;
}

try {
  const args = process.argv.slice(2);
  const known = new Set(["--dry-run", "--artifact-days", "--audit-days"]);
  const unknown = args.filter((a, i) => a.startsWith("--") && !known.has(a) && !known.has(args[i - 1] ?? ""));
  if (unknown.length > 0) throw new Error(`unknown option ${unknown[0]}`);
  loadDotEnv();
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  try {
    const artifactDays = numberFlag(args, "--artifact-days");
    const auditDays = numberFlag(args, "--audit-days");
    const report = pruneRetention(db, {
      artifactDir: config.artifactDir,
      snapshotDir: config.snapshotDir,
      dryRun: args.includes("--dry-run"),
      ...(artifactDays !== undefined ? { artifactDays } : {}),
      ...(auditDays !== undefined ? { auditDays } : {}),
    });
    const verb = report.dryRun ? "would remove" : "removed";
    console.log(
      `${verb}: ${report.contentFiles} content files, ${report.evidenceFiles} evidence files, ` +
        `${report.snapshots} snapshots (${report.bytes} bytes) older than ${report.artifactCutoff}`,
    );
    console.log(`${verb}: ${report.auditEvents} audit events older than ${report.auditCutoff}`);
    if (report.checkpoint) {
      console.log(`audit checkpoint: seq ${report.checkpoint.seq}, ${report.checkpoint.prunedTotal} pruned in total`);
    }
    if (report.auditSkippedReason) {
      console.error(`audit pruning skipped: ${report.auditSkippedReason}`);
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
} catch (error) {
  console.error(isPatchProofError(error) ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : error);
  process.exit(1);
}
