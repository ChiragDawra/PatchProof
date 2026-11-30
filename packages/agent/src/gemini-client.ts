import { setTimeout as sleep } from "node:timers/promises";
import { PatchProofError, throwIfAborted } from "@patchproof/contracts";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { ModelClient, ModelTurnRequest } from "./model-client";

/**
 * Gemini behind the provider-neutral ModelClient seam. The repair loop keeps its Messages-API
 * shape; this client translates each turn to the Gemini `generateContent` REST API and back, so
 * budgets, Zod validation, the closed tool set and stop handling stay in one place (the loop).
 *
 * Gemini sees exactly what Claude would: the same system prompt, the same read-only tools and the
 * same redacted, <untrusted>-wrapped tool results. It never receives a shell, network or write tool.
 */
export interface GeminiModelClientOptions {
  model: string;
  apiKey: string;
  maxOutputTokens?: number;
  /** Per-request deadline on top of the run's AbortSignal. Default 180 s. */
  requestTimeoutMs?: number;
  /** Test seam. */
  fetchFn?: typeof fetch;
  baseUrl?: string;
}

const TokenCountSchema = z.number().int().nonnegative();
/** Loose: model parts are replayed verbatim, including fields this client does not read (thoughtSignature). */
const ModelPartSchema = z.looseObject({
  text: z.string().optional(),
  thought: z.boolean().optional(),
  functionCall: z
    .looseObject({ id: z.string().optional(), name: z.string(), args: z.record(z.string(), z.unknown()).optional() })
    .optional(),
});
const ResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({ parts: z.array(ModelPartSchema).optional() }).optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z
    .object({
      promptTokenCount: TokenCountSchema,
      candidatesTokenCount: TokenCountSchema.optional(),
      thoughtsTokenCount: TokenCountSchema.optional(),
      cachedContentTokenCount: TokenCountSchema.optional(),
    })
    .optional(),
  modelVersion: z.string().optional(),
});
/** google.rpc.RetryInfo inside an error body, for example { retryDelay: "34s" }. */
const RetryInfoSchema = z.object({
  error: z.object({ details: z.array(z.looseObject({ retryDelay: z.string().optional() })) }),
});

type ModelPart = z.infer<typeof ModelPartSchema>;
type GeminiResponse = z.infer<typeof ResponseSchema>;
type GeminiPart =
  | ModelPart
  | { functionResponse: { id?: string; name: string; response: Record<string, unknown> } };
interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

const REFUSAL_REASONS = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY"]);
const RETRYABLE_STATUS = new Set([429, 500, 503]);
const MAX_RETRIES = 2;
/** A longer requested wait (for example a daily quota) fails the turn instead of stalling the run. */
const MAX_RETRY_DELAY_MS = 60_000;
/** Covers thinking plus output tokens, so it leaves room for a patch after long reasoning. */
const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;
/** Schema keywords the Gemini function-declaration schema accepts; the rest stays enforced by Zod. */
const SCHEMA_KEYS = new Set(["type", "description", "enum", "items", "properties", "required", "minItems", "maxItems"]);

export class GeminiModelClient implements ModelClient {
  readonly model: string;
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;
  /**
   * Original model part per tool_use block, replayed verbatim so thought signatures and call ids
   * survive. Keyed by block identity: sessions sharing this client cannot affect each other.
   */
  private readonly callParts = new WeakMap<object, ModelPart>();
  private turn = 0;

  constructor(private readonly options: GeminiModelClientOptions) {
    if (!options.apiKey) throw new PatchProofError("CONFIG_INVALID", "GEMINI_API_KEY is required");
    this.model = options.model;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";
  }

  async createTurn(request: ModelTurnRequest, signal: AbortSignal): Promise<Anthropic.Beta.BetaMessage> {
    const body = {
      systemInstruction: { parts: [{ text: request.system }] },
      contents: this.toContents(request.messages),
      tools: [{ functionDeclarations: request.tools.map(toDeclaration) }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      generationConfig: { maxOutputTokens: this.options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS },
    };
    return this.toMessage(await this.post(JSON.stringify(body), signal));
  }

  private async post(body: string, signal: AbortSignal): Promise<GeminiResponse> {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal, "model turn");
      const { ok, status, text } = await this.send(body, signal);
      if (ok) {
        const parsed = ResponseSchema.safeParse(parseJson(text));
        if (!parsed.success) throw new PatchProofError("MODEL_OUTPUT_INVALID", "Gemini returned an unexpected response shape");
        return parsed.data;
      }
      const delayMs = requestedDelayMs(text) ?? 1_000 * 2 ** attempt;
      if (RETRYABLE_STATUS.has(status) && attempt < MAX_RETRIES && delayMs <= MAX_RETRY_DELAY_MS) {
        // An abort ends the wait early; the check at the top of the loop turns it into CANCELLED.
        await sleep(delayMs, undefined, { signal }).catch(() => undefined);
        continue;
      }
      // Error bodies can echo request content; keep only the status and a short, key-free excerpt.
      const detail = text.replaceAll(this.options.apiKey, "[REDACTED]").slice(0, 300);
      throw new PatchProofError(status === 429 ? "RATE_LIMITED" : "MODEL_UNAVAILABLE", `Gemini HTTP ${status}: ${detail}`);
    }
  }

  /** One request. The deadline covers the body too, not only the response headers. */
  private async send(body: string, signal: AbortSignal): Promise<{ ok: boolean; status: number; text: string }> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.options.apiKey },
        body,
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.options.requestTimeoutMs ?? 180_000)]),
      });
      return { ok: res.ok, status: res.status, text: await res.text() };
    } catch (error) {
      throwIfAborted(signal, "model turn");
      throw new PatchProofError("MODEL_UNAVAILABLE", `Gemini request failed: ${errorText(error)}`);
    }
  }

  private toContents(messages: readonly Anthropic.Beta.BetaMessageParam[]): GeminiContent[] {
    const calls = new Map<string, { id?: string; name: string }>();
    const contents: GeminiContent[] = [];
    for (const message of messages) {
      const role = message.role === "assistant" ? "model" : "user";
      if (typeof message.content === "string") {
        contents.push({ role, parts: [{ text: message.content }] });
        continue;
      }
      const parts: GeminiPart[] = [];
      for (const block of message.content ?? []) {
        if (block.type === "text") parts.push({ text: block.text });
        else if (block.type === "tool_use") {
          const part = this.callParts.get(block) ?? { functionCall: { name: block.name, args: asRecord(block.input) } };
          calls.set(block.id, { name: block.name, ...(part.functionCall?.id ? { id: part.functionCall.id } : {}) });
          parts.push(part);
        } else if (block.type === "tool_result") {
          const content = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
          parts.push({
            functionResponse: {
              ...(calls.get(block.tool_use_id) ?? { name: "unknown" }),
              response: block.is_error ? { error: content } : { content },
            },
          });
        }
      }
      if (parts.length) contents.push({ role, parts });
    }
    return contents;
  }

  private toMessage(response: GeminiResponse): Anthropic.Beta.BetaMessage {
    const index = this.turn++;
    const candidate = response.candidates?.[0];
    const reason = candidate?.finishReason;
    const refused = Boolean(response.promptFeedback?.blockReason) || (reason !== undefined && REFUSAL_REASONS.has(reason));
    const usage = response.usageMetadata;
    // Without usage the turn would cost $0 and MAX_MODEL_USD_PER_RUN could never trigger.
    if (!usage && !refused) throw new PatchProofError("MODEL_OUTPUT_INVALID", "Gemini response has no token usage");

    // A tool call is complete only when the turn ended with STOP. Truncated, malformed and unknown
    // endings can still carry a parseable call, which must never run.
    const complete = !refused && reason === "STOP";
    const content: Array<Record<string, unknown>> = [];
    (candidate?.content?.parts ?? []).forEach((part, i) => {
      if (part.functionCall) {
        if (!complete) return;
        const { name, args } = part.functionCall;
        const block = { type: "tool_use", id: `toolu_gemini_${index}_${i}`, name, input: args ?? {} };
        this.callParts.set(block, part);
        content.push(block);
      } else if (part.text && !part.thought) {
        content.push({ type: "text", text: part.text, citations: null });
      }
    });

    const stop_reason = refused
      ? "refusal"
      : reason === "MAX_TOKENS"
        ? "max_tokens"
        : content.some((b) => b.type === "tool_use")
          ? "tool_use"
          : "end_turn";
    const cached = usage?.cachedContentTokenCount ?? 0;
    return {
      id: `msg_gemini_${index}`,
      type: "message",
      role: "assistant",
      model: response.modelVersion ?? this.model,
      content,
      stop_reason,
      stop_sequence: null,
      usage: {
        input_tokens: Math.max(0, (usage?.promptTokenCount ?? 0) - cached),
        output_tokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
    } as unknown as Anthropic.Beta.BetaMessage;
  }
}

function toDeclaration(tool: Anthropic.Beta.BetaTool): Record<string, unknown> {
  const schema = sanitizeSchema(tool.input_schema) as { properties?: Record<string, unknown> };
  const hasParams = schema.properties !== undefined && Object.keys(schema.properties).length > 0;
  return { name: tool.name, description: tool.description ?? "", ...(hasParams ? { parameters: schema } : {}) };
}

/** Keeps only the keywords Gemini accepts, recursively (keys under `properties` are names). */
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!SCHEMA_KEYS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, s]) => [name, sanitizeSchema(s)]));
    } else {
      out[key] = key === "items" ? sanitizeSchema(value) : value;
    }
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // rejected by the schema that reads it
  }
}

/** The wait a rate-limited response asks for, if any. */
function requestedDelayMs(errorBody: string): number | undefined {
  const parsed = RetryInfoSchema.safeParse(parseJson(errorBody));
  const delay = parsed.success ? parsed.data.error.details.find((d) => d.retryDelay)?.retryDelay : undefined;
  const seconds = /^(\d+(?:\.\d+)?)s$/.exec(delay ?? "")?.[1];
  return seconds === undefined ? undefined : Number(seconds) * 1_000;
}
