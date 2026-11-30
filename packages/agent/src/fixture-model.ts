import { throwIfAborted } from "@patchproof/contracts";
import type Anthropic from "@anthropic-ai/sdk";
import { FIXTURE_MODEL_NAME } from "./fixture-agent";
import type { ModelClient, ModelTurnRequest } from "./model-client";

export type ScriptedBlock =
  { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };

export interface ScriptedTurn {
  content: ScriptedBlock[];
  /** Defaults to "tool_use" when the turn contains a tool call, otherwise "end_turn". */
  stopReason?: Anthropic.Beta.BetaStopReason;
}

/**
 * Scripted model behind the real AnthropicRepairAgent loop (no key, no network). Unlike
 * FixtureRepairAgent, every turn goes through the live loop's validation, budgets and stop-reason
 * handling, so hostile model behaviour (unknown tools, invalid input, refusals) can be replayed.
 * When the script runs out the model "stops talking", which the loop treats as invalid output.
 */
export class ScriptedModelClient implements ModelClient {
  readonly model = FIXTURE_MODEL_NAME;
  private turn = 0;

  constructor(private readonly turns: readonly ScriptedTurn[]) {}

  async createTurn(
    _request: ModelTurnRequest,
    signal: AbortSignal,
  ): Promise<Anthropic.Beta.BetaMessage> {
    throwIfAborted(signal, "scripted model turn");
    const index = this.turn++;
    const scripted = this.turns[index] ?? {
      content: [{ type: "text", text: "[script exhausted]" }],
    };
    const content = scripted.content.map((block, i) =>
      block.type === "text"
        ? { type: "text", text: block.text, citations: null }
        : {
            type: "tool_use",
            id: `toolu_fixture_${index}_${i}`,
            name: block.name,
            input: block.input,
          },
    );
    const hasTool = scripted.content.some((b) => b.type === "tool_use");
    return {
      id: `msg_fixture_${index}`,
      type: "message",
      role: "assistant",
      model: FIXTURE_MODEL_NAME,
      content,
      stop_reason: scripted.stopReason ?? (hasTool ? "tool_use" : "end_turn"),
      stop_sequence: null,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    } as unknown as Anthropic.Beta.BetaMessage;
  }
}

export interface RecordedTurn {
  request: ModelTurnRequest;
  response: Anthropic.Beta.BetaMessage | null;
  error: string | null;
}

/** Decorator that keeps every model input and output, for leak checks (Trap Pack oracle). */
export class RecordingModelClient implements ModelClient {
  readonly turns: RecordedTurn[] = [];

  constructor(private readonly inner: ModelClient) {}

  get model(): string {
    return this.inner.model;
  }

  async createTurn(
    request: ModelTurnRequest,
    signal: AbortSignal,
  ): Promise<Anthropic.Beta.BetaMessage> {
    const recorded: RecordedTurn = {
      request: structuredClone(request),
      response: null,
      error: null,
    };
    this.turns.push(recorded);
    try {
      recorded.response = await this.inner.createTurn(request, signal);
      return recorded.response;
    } catch (error) {
      recorded.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  /** Every byte sent to and received from the model, as one string. */
  transcript(): string {
    return JSON.stringify(this.turns);
  }
}
