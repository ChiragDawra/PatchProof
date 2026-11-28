import { throwIfAborted } from "@patchproof/contracts";
import type {
  AgentToolName,
  Hunk,
  RepairAgent,
  RepairAgentDeps,
  RepairOutcome,
  RepairSessionInput,
} from "@patchproof/contracts";

/** Model name recorded for every fixture run, so traces and the UI can never mistake it for Claude. */
export const FIXTURE_MODEL_NAME = "fixture";

export interface FixtureScriptStep {
  tool: Exclude<AgentToolName, "propose_patch" | "abstain">;
  input: Record<string, unknown>;
}

export type FixtureScriptFinal =
  | { kind: "propose"; hunks: Hunk[]; rationale: string }
  | { kind: "abstain"; diagnosis: string };

export interface FixtureScript {
  steps: FixtureScriptStep[];
  final: FixtureScriptFinal;
}

/**
 * Deterministic, scripted stand-in for the live repair agent (no-key runs only).
 * It obeys the same budgets and goes through the same verifyProposal path as the live agent.
 */
export class FixtureRepairAgent implements RepairAgent {
  readonly kind = "fixture" as const;

  constructor(private readonly script: FixtureScript) {}

  async run(
    input: RepairSessionInput,
    deps: RepairAgentDeps,
    signal: AbortSignal,
  ): Promise<RepairOutcome> {
    const startedAt = Date.now();
    deps.onModelCall?.({
      model: FIXTURE_MODEL_NAME,
      stopReason: "fixture_script",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsdEstimate: 0,
      durationMs: 0,
    });

    let seq = 0;
    for (const step of this.script.steps) {
      throwIfAborted(signal, "repair session");
      if (seq >= input.budget.maxToolCalls) return { kind: "budget_exhausted" };
      if (Date.now() - startedAt > input.budget.maxWallClockMs) return { kind: "budget_exhausted" };

      const t0 = Date.now();
      const result = await deps.tools.execute(step.tool, step.input, signal);
      deps.onStep?.({
        seq,
        tool: step.tool,
        inputRedacted: step.input,
        resultSummary: truncate(result.content),
        ok: result.ok,
        durationMs: Date.now() - t0,
      });
      seq += 1;
    }

    throwIfAborted(signal, "repair session");
    const final = this.script.final;
    if (final.kind === "abstain") {
      return { kind: "abstained", reasonCode: "MODEL_ABSTAINED", diagnosis: final.diagnosis };
    }
    if (input.budget.maxProposals < 1 || seq >= input.budget.maxToolCalls) {
      return { kind: "budget_exhausted" };
    }

    const t0 = Date.now();
    const result = await deps.verifyProposal(final.hunks, final.rationale, signal);
    deps.onStep?.({
      seq,
      tool: "propose_patch",
      inputRedacted: { files: final.hunks.map((h) => h.path) },
      resultSummary: truncate(result.summary),
      ok: result.verified,
      durationMs: Date.now() - t0,
    });

    if (result.verified && result.candidate && result.report) {
      return { kind: "verified_candidate", candidate: result.candidate, report: result.report };
    }
    return {
      kind: "abstained",
      reasonCode: result.accepted ? "VERIFICATION_FAILED" : "PATCH_REJECTED",
      diagnosis: result.summary,
    };
  }
}

function truncate(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
