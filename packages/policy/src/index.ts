// Owner: Chirag (work package C3). Rules: docs/API_CONTRACTS.md section 6, docs/SAFETY.md.
// Placeholders throw NOT_IMPLEMENTED, so callers fail closed until the policy exists.
import { notImplemented } from "@patchproof/contracts";
import type {
  AgentBudget,
  CandidatePatch,
  GateResult,
  Mode,
  PolicyResult,
  SnapshotRef,
} from "@patchproof/contracts";

export const DEFAULT_AGENT_BUDGET: Readonly<AgentBudget> = Object.freeze({
  maxToolCalls: 25,
  maxProposals: 2,
  maxWallClockMs: 300_000,
  maxEditedFiles: 5,
  maxChangedLines: 200,
});

export const DEFAULT_RUN_BUDGET = Object.freeze({
  maxAttempts: 3,
  maxRunSeconds: 900,
  maxModelUsdPerRun: 2,
});

export interface PatchPolicyInput {
  candidate: CandidatePatch;
  snapshot: SnapshotRef;
  editableRoots: readonly string[];
  /** sha256 of a snapshot file, or null when the path does not exist as a regular file. */
  snapshotFileSha256(path: string): string | null;
}

export function evaluatePatchPolicy(_input: PatchPolicyInput): PolicyResult {
  return notImplemented("policy.evaluatePatchPolicy (work package C3)");
}

export interface PublicationPredicateInput {
  mode: Mode;
  executor: "docker_worker" | "smoke";
  baselineGates: readonly GateResult[];
  candidateGates: readonly GateResult[];
  publishGates: readonly GateResult[];
}

export interface PublicationDecision {
  authorized: boolean;
  reasons: string[];
}

export function evaluatePublicationPredicate(_input: PublicationPredicateInput): PublicationDecision {
  return notImplemented("policy.evaluatePublicationPredicate (work package C3)");
}
