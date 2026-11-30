import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isPatchProofError, type EvidenceBundle } from "@patchproof/contracts";
import { replayEvidence } from "./replay";

async function main(): Promise<void> {
  const fileArg = process.argv[2];
  if (!fileArg) {
    console.error("Usage: pnpm --filter @patchproof/verifier replay <evidence.json>");
    process.exit(1);
  }

  const absPath = resolve(process.cwd(), fileArg);
  const raw = readFileSync(absPath, "utf8");
  const bundle = JSON.parse(raw) as EvidenceBundle;
  const result = await replayEvidence(bundle, AbortSignal.timeout(30_000));

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.digestMatches || result.gateDiffs.length > 0) {
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  if (isPatchProofError(err)) {
    console.error(`${err.code}: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
