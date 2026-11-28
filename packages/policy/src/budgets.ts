import type { AgentBudget } from "@patchproof/contracts";

/** docs/SAFETY.md default budgets. Only trusted server configuration may change them. */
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
