import { z } from "zod";

export const RUN_STATES = [
  "QUEUED",
  "TRIAGING",
  "BASELINING",
  "BUMPING",
  "VERIFYING",
  "REPAIRING",
  "READY_TO_PUBLISH",
  "PUBLISHING",
  "RECONCILING",
  "SUCCEEDED",
  "ABSTAINED",
  "FAILED",
  "CANCELLED",
  "NEEDS_REVIEW",
  "SUPERSEDED",
] as const;

export const RunStateSchema = z.enum(RUN_STATES);
export type RunState = z.infer<typeof RunStateSchema>;

export const TERMINAL_STATES: readonly RunState[] = [
  "SUCCEEDED",
  "ABSTAINED",
  "FAILED",
  "CANCELLED",
  "NEEDS_REVIEW",
  "SUPERSEDED",
];

/**
 * Allowed run state transitions (docs/API_CONTRACTS.md section 1).
 * PUBLISHING cannot go directly to CANCELLED: a dispatched write must be reconciled first.
 */
export const TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  QUEUED: ["TRIAGING", "CANCELLED", "FAILED"],
  TRIAGING: ["BASELINING", "ABSTAINED", "CANCELLED", "FAILED"],
  BASELINING: ["BUMPING", "ABSTAINED", "CANCELLED", "FAILED"],
  BUMPING: ["VERIFYING", "ABSTAINED", "CANCELLED", "FAILED"],
  VERIFYING: ["READY_TO_PUBLISH", "REPAIRING", "ABSTAINED", "CANCELLED", "FAILED"],
  REPAIRING: ["VERIFYING", "ABSTAINED", "CANCELLED", "FAILED"],
  READY_TO_PUBLISH: ["PUBLISHING", "SUPERSEDED", "ABSTAINED", "CANCELLED", "FAILED"],
  PUBLISHING: ["SUCCEEDED", "RECONCILING", "NEEDS_REVIEW"],
  RECONCILING: ["SUCCEEDED", "FAILED", "NEEDS_REVIEW"],
  SUCCEEDED: [],
  ABSTAINED: [],
  FAILED: [],
  CANCELLED: [],
  NEEDS_REVIEW: [],
  SUPERSEDED: [],
};

export function isTerminalState(state: RunState): boolean {
  return TERMINAL_STATES.includes(state);
}

export function canTransition(from: RunState, to: RunState): boolean {
  return TRANSITIONS[from].includes(to);
}
