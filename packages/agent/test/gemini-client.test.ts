import { describe, expect, it } from "vitest";
import type { ProposalResult, RepairAgentDeps, RepairSessionInput } from "@patchproof/contracts";
import { AnthropicRepairAgent, GeminiModelClient, sanitizeSchema, TOOL_DEFINITIONS } from "../src/index";

const KEY = "gemini-test-key-0123456789";
const signal = new AbortController().signal;

type Body = {
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
};

/** Scripted Gemini endpoint: returns queued responses and records every request. */
function fakeGemini(responses: Array<{ status?: number; json?: unknown; text?: string }>) {
  const bodies: Body[] = [];
  const headers: Array<Record<string, string>> = [];
  const urls: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    urls.push(url);
    headers.push(init.headers as Record<string, string>);
    bodies.push(JSON.parse(String(init.body)) as Body);
    const next = responses.shift() ?? { status: 500, text: "script exhausted" };
    return new Response(next.json !== undefined ? JSON.stringify(next.json) : (next.text ?? ""), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, bodies, headers, urls };
}

const reply = (parts: unknown[], finishReason = "STOP") => ({
  json: {
    candidates: [{ content: { role: "model", parts }, finishReason }],
    usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 100, thoughtsTokenCount: 50, cachedContentTokenCount: 200 },
  },
});

const input: RepairSessionInput = {
  runId: "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b",
  snapshot: { repoId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", baseSha: "a".repeat(40), snapshotId: "s", sha256: "b".repeat(64) },
  packageName: "nth-check",
  fromVersion: "1.0.2",
  toVersion: "2.0.1",
  majorUpgrade: true,
  initialDiagnostics: [{ kind: "test_failure", message: "nthCheck is not a function" }],
  editableRoots: ["src"],
  budget: { maxToolCalls: 25, maxProposals: 2, maxWallClockMs: 60_000, maxEditedFiles: 5, maxChangedLines: 200 },
};

function deps(result: ProposalResult) {
  const executed: string[] = [];
  const value: RepairAgentDeps = {
    tools: { execute: async (tool) => (executed.push(tool), { ok: true, content: `<untrusted>${tool} output</untrusted>` }) },
    verifyProposal: async () => result,
  };
  return { value, executed };
}

const verified = { verified: true, accepted: true, violations: [], summary: "all gates PASS", candidate: {}, report: {} } as unknown as ProposalResult;
const hunk = { path: "src/index.js", find: 'require("nth-check")', replace: 'require("nth-check").default' };
const turn = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

describe("GeminiModelClient through the real repair loop", () => {
  it("translates tools, results and thought signatures, and returns the verified candidate", async () => {
    const api = fakeGemini([
      reply([
        { text: "thinking about it", thought: true },
        { functionCall: { id: "call-a", name: "read_file", args: { path: "src/index.js" } }, thoughtSignature: "sig-1" },
        { functionCall: { id: "call-b", name: "get_diagnostics", args: {} } },
      ]),
      reply([{ functionCall: { name: "propose_patch", args: { hunks: [hunk], rationale: "2.0.1 moved the export to .default" } } }]),
    ]);
    const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: api.fetchFn });
    const d = deps(verified);
    const outcome = await new AnthropicRepairAgent({ model: client.model, client }).run(input, d.value, signal);

    expect(outcome.kind).toBe("verified_candidate");
    expect(d.executed).toEqual(["read_file", "get_diagnostics"]);
    expect(api.urls[0]).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
    expect(api.headers[0]?.["x-goog-api-key"]).toBe(KEY);

    const first = api.bodies[0] as Body;
    expect(first.systemInstruction.parts[0]?.text).toContain("<untrusted>");
    const declarations = first.tools[0]?.functionDeclarations ?? [];
    expect(declarations.map((d) => d.name)).toEqual(TOOL_DEFINITIONS.map((t) => t.name));
    expect(declarations.find((d) => d.name === "get_diagnostics")).not.toHaveProperty("parameters");
    expect(JSON.stringify(declarations)).not.toMatch(/additionalProperties|maxLength|strict/);

    // Second turn: the model turn is replayed verbatim (signature kept), results carry tool names.
    const second = api.bodies[1] as Body;
    const modelTurn = second.contents[1];
    expect(modelTurn?.role).toBe("model");
    expect(modelTurn?.parts[0]).toMatchObject({ functionCall: { name: "read_file" }, thoughtSignature: "sig-1" });
    const results = second.contents[2];
    expect(results?.role).toBe("user");
    // Gemini 3+ matches each result to its call by the echoed id.
    expect(results?.parts.map((p) => p.functionResponse)).toMatchObject([
      { id: "call-a", name: "read_file" },
      { id: "call-b", name: "get_diagnostics" },
    ]);
    expect(JSON.stringify(results)).toContain("read_file output");
  });

  it("maps safety blocks to a refusal and truncation to invalid output", async () => {
    const blocked = fakeGemini([{ json: { promptFeedback: { blockReason: "SAFETY" } } }]);
    const refusal = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: blocked.fetchFn });
    expect(await new AnthropicRepairAgent({ model: "gemini-3.8-flash", client: refusal }).run(input, deps(verified).value, signal)).toMatchObject({
      kind: "abstained",
      reasonCode: "MODEL_REFUSAL",
    });

    const cut = fakeGemini([reply([{ text: "partial" }], "MAX_TOKENS")]);
    const truncated = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: cut.fetchFn });
    expect(await new AnthropicRepairAgent({ model: "gemini-3.8-flash", client: truncated }).run(input, deps(verified).value, signal)).toMatchObject({
      kind: "abstained",
      reasonCode: "MODEL_OUTPUT_INVALID",
    });
  });

  it("reports usage for cost tracking", async () => {
    const api = fakeGemini([reply([{ text: "no tool" }])]);
    const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: api.fetchFn });
    const message = await client.createTurn({ ...turn, tools: TOOL_DEFINITIONS }, signal);
    expect(message.stop_reason).toBe("end_turn");
    expect(message.usage).toMatchObject({ input_tokens: 1000, output_tokens: 150, cache_read_input_tokens: 200 });
  });

  it("fails with structured errors and never echoes the key", async () => {
    const api = fakeGemini([{ status: 403, text: `bad key ${KEY}` }]);
    const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: api.fetchFn });
    const error = await client.createTurn(turn, signal).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "MODEL_UNAVAILABLE" });
    expect(String((error as Error).message)).not.toContain(KEY);
    expect(() => new GeminiModelClient({ model: "m", apiKey: "" })).toThrow(/GEMINI_API_KEY/);
  });

  it("retries a transient failure, and stops at once when cancelled", async () => {
    const api = fakeGemini([{ status: 503, text: "busy" }, reply([{ text: "ok" }])]);
    const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: api.fetchFn });
    const ok = await client.createTurn(turn, signal);
    expect(ok.content).toHaveLength(1);
    expect(api.bodies).toHaveLength(2);

    const controller = new AbortController();
    controller.abort();
    await expect(client.createTurn(turn, controller.signal)).rejects.toMatchObject({ code: "CANCELLED" });
  }, 10_000);

  it.each(["MAX_TOKENS", "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "SOMETHING_NEW", undefined])(
    "never runs a tool call from a turn that ended with %s",
    async (finishReason) => {
      const propose = { functionCall: { name: "propose_patch", args: { hunks: [hunk], rationale: "cut off" } } };
      const turnWith = () => ({
        json: { candidates: [{ content: { parts: [propose] }, finishReason }], usageMetadata: { promptTokenCount: 10 } },
      });
      const api = fakeGemini([turnWith(), turnWith()]);
      const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: api.fetchFn });
      const d = deps(verified);
      let verifications = 0;
      d.value.verifyProposal = async () => {
        verifications += 1;
        return verified;
      };
      const outcome = await new AnthropicRepairAgent({ model: client.model, client }).run(input, d.value, signal);
      expect(outcome).toMatchObject({ kind: "abstained", reasonCode: "MODEL_OUTPUT_INVALID" });
      expect(verifications).toBe(0);
    },
  );

  it("keeps each session's thought signatures when another session starts on the same client", async () => {
    const call = (sig: string) => reply([{ functionCall: { id: sig, name: "get_diagnostics", args: {} }, thoughtSignature: sig }]);
    const api = fakeGemini([call("sig-A"), call("sig-B"), reply([{ text: "done" }])]);
    const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: api.fetchFn });
    const a = await client.createTurn(turn, signal);
    await client.createTurn(turn, signal); // session B starts
    const use = a.content[0] as { id: string };
    await client.createTurn(
      {
        ...turn,
        messages: [
          ...turn.messages,
          { role: "assistant", content: a.content },
          { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "r" }] },
        ],
      },
      signal,
    );
    expect(api.bodies[2]?.contents[1]?.parts[0]).toMatchObject({ thoughtSignature: "sig-A" });
    expect(api.bodies[2]?.contents[2]?.parts[0]).toMatchObject({ functionResponse: { id: "sig-A", name: "get_diagnostics" } });
  });

  it.each([
    ["a body that is not JSON", { text: "<html>" }],
    ["a body with the wrong shape", { json: { candidates: "nope" } }],
    ["a turn without token usage, which would bypass the spend ceiling", { json: { candidates: [{ finishReason: "STOP" }] } }],
  ])("fails closed on %s", async (_name, response) => {
    const client = new GeminiModelClient({ model: "gemini-3.8-flash", apiKey: KEY, fetchFn: fakeGemini([response]).fetchFn });
    await expect(client.createTurn(turn, signal)).rejects.toMatchObject({ code: "MODEL_OUTPUT_INVALID" });
  });

  it("waits as long as a rate limit asks, but never longer than its cap", async () => {
    const limited = (retryDelay: string) => ({
      status: 429,
      json: { error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] } },
    });
    const brief = fakeGemini([limited("0.02s"), reply([{ text: "ok" }])]);
    const t0 = Date.now();
    await new GeminiModelClient({ model: "m", apiKey: KEY, fetchFn: brief.fetchFn }).createTurn(turn, signal);
    expect(brief.bodies).toHaveLength(2);
    expect(Date.now() - t0).toBeLessThan(900); // the server's 20 ms, not the 1 s default

    const daily = fakeGemini([limited("3600s")]);
    const client = new GeminiModelClient({ model: "m", apiKey: KEY, fetchFn: daily.fetchFn });
    await expect(client.createTurn(turn, signal)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(daily.bodies).toHaveLength(1);
  });

  it("a stop during retry backoff cancels at once", async () => {
    const controller = new AbortController();
    const api = fakeGemini([{ status: 503, text: "busy" }, reply([{ text: "too late" }])]);
    const client = new GeminiModelClient({ model: "m", apiKey: KEY, fetchFn: api.fetchFn });
    const t0 = Date.now();
    const pending = client.createTurn(turn, controller.signal);
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(api.bodies).toHaveLength(1);
  });

  it("sanitizes nested schemas but keeps property names", () => {
    expect(
      sanitizeSchema({
        type: "object",
        additionalProperties: false,
        properties: { type: { type: "string", maxLength: 5 }, items: { type: "array", items: { type: "string", minLength: 1 } } },
        required: ["type"],
      }),
    ).toEqual({
      type: "object",
      properties: { type: { type: "string" }, items: { type: "array", items: { type: "string" } } },
      required: ["type"],
    });
  });
});
