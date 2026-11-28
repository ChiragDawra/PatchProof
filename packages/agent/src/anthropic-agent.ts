import { throwIfAborted } from "@patchproof/contracts";
import type {
  AgentToolName,
  RepairAgent,
  RepairAgentDeps,
  RepairOutcome,
  RepairSessionInput,
} from "@patchproof/contracts";
import type Anthropic from "@anthropic-ai/sdk";
import { AnthropicModelClient, estimateCostUsd, type ModelClient } from "./model-client";
import { buildTaskMessage, SYSTEM_PROMPT } from "./prompt";
import { isAgentToolName, TOOL_DEFINITIONS, TOOL_INPUT_SCHEMAS } from "./tools";

export interface AnthropicRepairAgentOptions {
  /** Default claude-opus-5-5 (docs/AGENT.md). */
  model: string;
  apiKey?: string;
  /** Hard spend ceiling for one session (MAX_MODEL_USD_PER_RUN). */
  maxUsd?: number;
  /** Test seam; defaults to the real Messages API client. */
  client?: ModelClient;
}

const MAX_NUDGES = 1;

/**
 * Live Claude repair agent: a manual tool-use loop hosted in the control plane, so every tool
 * call is validated and executed by trusted code (docs/SYSTEM_DESIGN.md section 7).
 */
export class AnthropicRepairAgent implements RepairAgent {
  readonly kind = "live" as const;
  private readonly client: ModelClient;

  constructor(readonly options: AnthropicRepairAgentOptions) {
    this.client =
      options.client ??
      new AnthropicModelClient(
        options.apiKey ? { model: options.model, apiKey: options.apiKey } : { model: options.model },
      );
  }

  async run(input: RepairSessionInput, deps: RepairAgentDeps, signal: AbortSignal): Promise<RepairOutcome> {
    const startedAt = Date.now();
    const maxUsd = this.options.maxUsd ?? 2;
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: buildTaskMessage(input) }];
    let toolCalls = 0;
    let proposals = 0;
    let spentUsd = 0;
    let nudges = 0;
    let seq = 0;

    for (;;) {
      throwIfAborted(signal, "repair session");
      if (Date.now() - startedAt > input.budget.maxWallClockMs) return { kind: "budget_exhausted" };
      if (spentUsd >= maxUsd) return { kind: "budget_exhausted" };

      const t0 = Date.now();
      const message = await this.client.createTurn(
        { system: SYSTEM_PROMPT, messages, tools: TOOL_DEFINITIONS },
        signal,
      );
      const cost = estimateCostUsd(this.client.model, message.usage);
      spentUsd += cost;
      deps.onModelCall?.({
        model: message.model || this.client.model,
        stopReason: message.stop_reason ?? "unknown",
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
        costUsdEstimate: cost,
        durationMs: Date.now() - t0,
      });

      if (message.stop_reason === "refusal") {
        return { kind: "abstained", reasonCode: "MODEL_REFUSAL", diagnosis: "The model declined this request." };
      }
      if (message.stop_reason === "max_tokens") {
        // A tool input cut off at max_tokens can parse as a valid partial object; never run it.
        return { kind: "abstained", reasonCode: "MODEL_OUTPUT_INVALID", diagnosis: "Model output was truncated." };
      }

      const toolUses = message.content.filter(
        (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
      );
      // Thinking and other blocks are passed back unchanged (preserved thinking).
      messages.push({ role: "assistant", content: message.content });

      if (toolUses.length === 0) {
        if (message.stop_reason === "pause_turn") continue;
        if (nudges >= MAX_NUDGES) {
          return {
            kind: "abstained",
            reasonCode: "MODEL_OUTPUT_INVALID",
            diagnosis: "The model ended without proposing a patch or abstaining.",
          };
        }
        nudges += 1;
        messages.push({ role: "user", content: "Continue: call propose_patch with a fix, or call abstain." });
        continue;
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      let exhausted = false;
      for (const use of toolUses) {
        throwIfAborted(signal, "repair session");
        const reply = (content: string, isError = false) =>
          results.push({ type: "tool_result", tool_use_id: use.id, content, ...(isError ? { is_error: true } : {}) });

        if (toolCalls >= input.budget.maxToolCalls) {
          exhausted = true;
          reply("tool-call budget exhausted", true);
          continue;
        }
        toolCalls += 1;

        if (!isAgentToolName(use.name)) {
          reply(`unknown tool ${use.name}`, true);
          continue;
        }
        const name: AgentToolName = use.name;
        const parsed = TOOL_INPUT_SCHEMAS[name].safeParse(use.input);
        if (!parsed.success) {
          reply(`invalid input for ${name}: ${parsed.error.issues.map((i) => i.message).join("; ").slice(0, 300)}`, true);
          continue;
        }

        if (name === "abstain") {
          const data = TOOL_INPUT_SCHEMAS.abstain.parse(use.input);
          deps.onStep?.({ seq, tool: name, inputRedacted: { reason_code: data.reason_code }, resultSummary: "abstained", ok: true, durationMs: 0 });
          return { kind: "abstained", reasonCode: data.reason_code, diagnosis: data.diagnosis };
        }

        if (name === "propose_patch") {
          if (proposals >= input.budget.maxProposals) {
            exhausted = true;
            reply("proposal budget exhausted", true);
            continue;
          }
          proposals += 1;
          const data = TOOL_INPUT_SCHEMAS.propose_patch.parse(use.input);
          const s0 = Date.now();
          const result = await deps.verifyProposal(data.hunks, data.rationale, signal);
          deps.onStep?.({
            seq: seq++,
            tool: name,
            inputRedacted: { files: [...new Set(data.hunks.map((h) => h.path))] },
            resultSummary: result.summary.slice(0, 1000),
            ok: result.verified,
            durationMs: Date.now() - s0,
          });
          if (result.verified && result.candidate && result.report) {
            return { kind: "verified_candidate", candidate: result.candidate, report: result.report };
          }
          reply(
            JSON.stringify({
              accepted_by_policy: result.accepted,
              verified: result.verified,
              violations: result.violations,
              summary: result.summary,
              proposals_left: input.budget.maxProposals - proposals,
            }),
          );
          continue;
        }

        const s0 = Date.now();
        const result = await deps.tools.execute(name, parsed.data as Record<string, unknown>, signal);
        deps.onStep?.({
          seq: seq++,
          tool: name,
          inputRedacted: parsed.data as Record<string, unknown>,
          resultSummary: `${result.ok ? "ok" : "error"}, ${result.content.length} chars`,
          ok: result.ok,
          durationMs: Date.now() - s0,
        });
        reply(result.content, !result.ok);
      }

      messages.push({ role: "user", content: results });
      if (exhausted && proposals >= input.budget.maxProposals) return { kind: "budget_exhausted" };
      if (exhausted && toolCalls >= input.budget.maxToolCalls) return { kind: "budget_exhausted" };
    }
  }
}
