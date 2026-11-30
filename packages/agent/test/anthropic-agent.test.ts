import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelCallRecord, ProposalResult, RepairAgentDeps, RepairSessionInput } from "@patchproof/contracts";
import { AnthropicRepairAgent, TOOL_DEFINITIONS, type ModelClient, type ModelTurnRequest } from "../src/index";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

function message(content: Block[], stop_reason = "tool_use"): Anthropic.Beta.BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as Anthropic.Beta.BetaMessage;
}

class ScriptedClient implements ModelClient {
  readonly model = "claude-opus-5-5";
  readonly requests: ModelTurnRequest[] = [];
  constructor(private readonly turns: Anthropic.Beta.BetaMessage[]) {}
  async createTurn(request: ModelTurnRequest): Promise<Anthropic.Beta.BetaMessage> {
    this.requests.push(structuredClone(request));
    const next = this.turns.shift();
    if (!next) throw new Error("script exhausted");
    return next;
  }
}

const input: RepairSessionInput = {
  runId: "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b",
  snapshot: { repoId: "7c9e6679-7425-40de-944b-e07fc1f90ae7", baseSha: "a".repeat(40), snapshotId: "s", sha256: "b".repeat(64) },
  packageName: "example-lib",
  fromVersion: "1.0.0",
  toVersion: "2.0.0",
  majorUpgrade: true,
  initialDiagnostics: [{ kind: "test_failure", message: "lib.format is not a function" }],
  editableRoots: ["src"],
  budget: { maxToolCalls: 25, maxProposals: 2, maxWallClockMs: 60_000, maxEditedFiles: 5, maxChangedLines: 200 },
};

const verified = { verified: true, accepted: true, violations: [], summary: "all gates PASS", candidate: {}, report: {} } as unknown as ProposalResult;
const rejected: ProposalResult = { verified: false, accepted: false, violations: [{ rule: "PROTECTED_PATH", detail: "tests" }], summary: "policy rejected" };

function deps(proposals: ProposalResult[] = [verified]) {
  const tools: string[] = [];
  const calls: ModelCallRecord[] = [];
  const value: RepairAgentDeps = {
    tools: { execute: async (tool) => (tools.push(tool), { ok: true, content: `<untrusted>${tool}</untrusted>` }) },
    verifyProposal: async () => proposals.shift() ?? rejected,
    onModelCall: (c) => calls.push(c),
  };
  return { value, tools, calls };
}

const use = (id: string, name: string, toolInput: unknown): Block => ({ type: "tool_use", id, name, input: toolInput });
const hunk = { path: "src/index.js", find: "lib.format(", replace: "lib.formatDate(" };
const signal = new AbortController().signal;

describe("AnthropicRepairAgent loop", () => {
  it("investigates with tools, proposes, and returns the verified candidate", async () => {
    const client = new ScriptedClient([
      message([use("t1", "get_diagnostics", {}), use("t2", "read_file", { path: "src/index.js" })]),
      message([use("t3", "propose_patch", { hunks: [hunk], rationale: "renamed API" })]),
    ]);
    const d = deps();
    const outcome = await new AnthropicRepairAgent({ model: "claude-opus-5-5", client }).run(input, d.value, signal);
    expect(outcome.kind).toBe("verified_candidate");
    expect(d.tools).toEqual(["get_diagnostics", "read_file"]);
    expect(d.calls).toHaveLength(2);
    expect(d.calls[0]?.costUsdEstimate).toBeCloseTo(0.008);

    // Both tool results went back in one user message, and the tool set is the closed set.
    const second = client.requests[1];
    const last = second?.messages.at(-1);
    expect(last?.role).toBe("user");
    expect(Array.isArray(last?.content) && last.content.length).toBe(2);
    expect(second?.tools.map((t) => t.name)).toEqual(TOOL_DEFINITIONS.map((t) => t.name));
  });

  it("feeds a rejected proposal back and lets the model try again", async () => {
    const client = new ScriptedClient([
      message([use("t1", "propose_patch", { hunks: [hunk], rationale: "first" })]),
      message([use("t2", "propose_patch", { hunks: [hunk], rationale: "second" })]),
    ]);
    const outcome = await new AnthropicRepairAgent({ model: "claude-opus-5-5", client }).run(input, deps([rejected, verified]).value, signal);
    expect(outcome.kind).toBe("verified_candidate");
    const feedback = JSON.stringify(client.requests[1]?.messages.at(-1));
    expect(feedback).toContain("PROTECTED_PATH");
  });

  it("stops after the proposal budget", async () => {
    const client = new ScriptedClient([
      message([use("t1", "propose_patch", { hunks: [hunk], rationale: "a" })]),
      message([use("t2", "propose_patch", { hunks: [hunk], rationale: "b" })]),
      message([use("t3", "propose_patch", { hunks: [hunk], rationale: "c" })]),
    ]);
    const outcome = await new AnthropicRepairAgent({ model: "claude-opus-5-5", client }).run(input, deps([rejected, rejected]).value, signal);
    expect(outcome.kind).toBe("budget_exhausted");
  });

  it("abstains with the model's diagnosis", async () => {
    const client = new ScriptedClient([
      message([use("t1", "abstain", { reason_code: "NOT_REPAIRABLE", diagnosis: "API removed with no replacement" })]),
    ]);
    const outcome = await new AnthropicRepairAgent({ model: "claude-opus-5-5", client }).run(input, deps().value, signal);
    expect(outcome).toEqual({ kind: "abstained", reasonCode: "NOT_REPAIRABLE", diagnosis: "API removed with no replacement" });
  });

  it("rejects unknown tools and invalid inputs without executing them", async () => {
    const client = new ScriptedClient([
      message([use("t1", "bash", { cmd: "rm -rf /" }), use("t2", "read_file", { path: 7 })]),
      message([use("t3", "abstain", { reason_code: "MODEL_ABSTAINED", diagnosis: "done" })]),
    ]);
    const d = deps();
    await new AnthropicRepairAgent({ model: "claude-opus-5-5", client }).run(input, d.value, signal);
    expect(d.tools).toEqual([]);
    const results = JSON.stringify(client.requests[1]?.messages.at(-1));
    expect(results).toContain("unknown tool bash");
    expect(results).toContain("invalid input for read_file");
  });

  it("handles refusals, truncation and silent endings safely", async () => {
    const refusal = new ScriptedClient([message([], "refusal")]);
    expect((await new AnthropicRepairAgent({ model: "claude-opus-5-5", client: refusal }).run(input, deps().value, signal)).kind).toBe("abstained");

    const truncated = new ScriptedClient([message([use("t1", "propose_patch", { hunks: [hunk] })], "max_tokens")]);
    const d = deps();
    const outcome = await new AnthropicRepairAgent({ model: "claude-opus-5-5", client: truncated }).run(input, d.value, signal);
    expect(outcome).toMatchObject({ kind: "abstained", reasonCode: "MODEL_OUTPUT_INVALID" });

    const silent = new ScriptedClient([message([{ type: "text", text: "hmm" }], "end_turn"), message([{ type: "text", text: "still no" }], "end_turn")]);
    expect(await new AnthropicRepairAgent({ model: "claude-opus-5-5", client: silent }).run(input, deps().value, signal)).toMatchObject({
      kind: "abstained",
      reasonCode: "MODEL_OUTPUT_INVALID",
    });
  });

  it("enforces the spend and tool-call budgets", async () => {
    const spend = new ScriptedClient([message([use("t1", "get_diagnostics", {})]), message([use("t2", "get_diagnostics", {})])]);
    expect(
      (await new AnthropicRepairAgent({ model: "claude-opus-5-5", client: spend, maxUsd: 0.005 }).run(input, deps().value, signal)).kind,
    ).toBe("budget_exhausted");

    const calls = new ScriptedClient([message([use("t1", "get_diagnostics", {}), use("t2", "get_diagnostics", {})])]);
    const d = deps();
    const outcome = await new AnthropicRepairAgent({ model: "claude-opus-5-5", client: calls }).run(
      { ...input, budget: { ...input.budget, maxToolCalls: 1 } },
      d.value,
      signal,
    );
    expect(outcome.kind).toBe("budget_exhausted");
    expect(d.tools).toHaveLength(1);
  });

  it("stops on cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new ScriptedClient([]);
    await expect(new AnthropicRepairAgent({ model: "claude-opus-5-5", client }).run(input, deps().value, controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });
});
