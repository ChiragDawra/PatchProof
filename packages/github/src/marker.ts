import { PatchProofError } from "@patchproof/contracts";

/** Hidden marker in every PatchProof PR body and comment (docs/SYSTEM_DESIGN.md section 11). */
export interface PatchProofMarker {
  runId: string;
  advisoryId: string;
  packageName: string;
  digest: string;
}

const FIELD = /^[A-Za-z0-9@/._:-]+$/;
const MARKER = /<!-- patchproof:v1 run=(\S+) advisory=(\S+) pkg=(\S+) digest=([a-f0-9]{64}) -->/;

export function buildMarker(marker: PatchProofMarker): string {
  for (const [key, value] of Object.entries(marker)) {
    if (!FIELD.test(value)) {
      throw new PatchProofError("INVALID_INPUT", `marker field ${key} contains unsupported characters`);
    }
  }
  return `<!-- patchproof:v1 run=${marker.runId} advisory=${marker.advisoryId} pkg=${marker.packageName} digest=${marker.digest} -->`;
}

/** Finds the first marker anywhere in a PR body or comment. */
export function parseMarker(text: string): PatchProofMarker | null {
  const match = MARKER.exec(text);
  if (!match) return null;
  const [, runId, advisoryId, packageName, digest] = match;
  if (!runId || !advisoryId || !packageName || !digest) return null;
  return { runId, advisoryId, packageName, digest };
}
