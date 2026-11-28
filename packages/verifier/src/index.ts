// Owner: Parth (work packages P3, P5, P6, P8). Gate semantics: docs/API_CONTRACTS.md section 2.
// The evaluator runs on the host and computes every gate except raw execution results.
import { notImplemented } from "@patchproof/contracts";
import type { EvidenceBundle, GateName, GateStatus } from "@patchproof/contracts";

export interface ReplayResult {
  digestMatches: boolean;
  gateDiffs: Array<{ gate: GateName; recorded: GateStatus; replayed: GateStatus }>;
}

/** `pnpm replay <evidence.json>`: rebuild the candidate, recompute the digest, re-run gates. */
export async function replayEvidence(
  _bundle: EvidenceBundle,
  _signal: AbortSignal,
): Promise<ReplayResult> {
  return notImplemented("verifier.replayEvidence (work package P8)");
}
