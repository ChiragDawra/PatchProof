import Anthropic from "@anthropic-ai/sdk";

export interface ModelTurnRequest {
  system: string;
  messages: Anthropic.Beta.BetaMessageParam[];
  tools: Anthropic.Beta.BetaTool[];
}

/** One model turn. Injected so the agent loop is testable without network access. */
export interface ModelClient {
  readonly model: string;
  createTurn(request: ModelTurnRequest, signal: AbortSignal): Promise<Anthropic.Beta.BetaMessage>;
}

export interface AnthropicModelClientOptions {
  model: string;
  apiKey?: string;
  maxTokens?: number;
}

/**
 * Claude Messages API, streamed (long turns), adaptive thinking at effort "high", strict tools,
 * tool_choice auto (forced tool choice is rejected by this model), and server-side refusal
 * fallback. The AbortSignal cancels the HTTP stream (kill switch).
 */
export class AnthropicModelClient implements ModelClient {
  readonly model: string;
  private readonly client: Anthropic;
  private readonly maxTokens: number;

  constructor(options: AnthropicModelClientOptions) {
    this.model = options.model;
    this.maxTokens = options.maxTokens ?? 32_000;
    this.client = options.apiKey ? new Anthropic({ apiKey: options.apiKey }) : new Anthropic();
  }

  async createTurn(request: ModelTurnRequest, signal: AbortSignal): Promise<Anthropic.Beta.BetaMessage> {
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: this.maxTokens,
        system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
        messages: request.messages,
        tools: request.tools,
        tool_choice: { type: "auto" },
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { signal },
    );
    return stream.finalMessage();
  }
}

/** USD per million tokens: [input, output, cache read]. */
const PRICING: Record<string, readonly [number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  // Gemini: the rate after launch promotions end (3.8 Flash on 2027-01-01, Carbon on 2026-12-01), so
  // the estimate never falls below the bill. Unknown models use the Opus row, the highest Gemini rate here.
  "gemini-3.8-flash": [1.5, 7.5, 0.15],
  "gemini-4-hydrogen": [1.5, 7.5, 0.075],
  "gemini-4-neon": [3, 15, 0.15],
  "gemini-4-carbon": [4, 20, 0.2],
};

export function estimateCostUsd(
  model: string,
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null },
): number {
  const [input, output, cacheRead] = PRICING[model] ?? PRICING["claude-opus-5-5"] ?? [4, 20, 0.2];
  const cacheWrite = (usage.cache_creation_input_tokens ?? 0) * input * 1.25;
  return (
    (usage.input_tokens * input + usage.output_tokens * output + (usage.cache_read_input_tokens ?? 0) * cacheRead + cacheWrite) /
    1_000_000
  );
}
