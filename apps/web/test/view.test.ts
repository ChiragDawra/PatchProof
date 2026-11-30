import type { AuditEvent, GateResult } from "@patchproof/contracts";
import { computeAuditHash } from "@patchproof/contracts/hash";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, postControl } from "../src/lib/api";
import type { RunDetail } from "../src/lib/types";
import {
  checkTrace,
  gateMatrix,
  injectionFlags,
  mergeEvents,
  pipelineSteps,
  runSummary,
  safePrLink,
} from "../src/lib/view";

function event(
  seq: number,
  type: AuditEvent["type"] = "STATE_CHANGED",
  payload: Record<string, unknown> = {},
  prevHash = "0".repeat(64),
): AuditEvent {
  const body = {
    seq,
    runId: null,
    type,
    actor: "system" as const,
    timestamp: "2026-11-29T00:00:00.000Z",
    payload,
  };
  return { schemaVersion: 2, ...body, prevHash, hash: computeAuditHash(prevHash, body) };
}

const gate = (name: GateResult["name"], status: GateResult["status"]): GateResult => ({
  name,
  status,
  durationMs: 1,
  summary: "s",
  evidence: {},
});

describe("runSummary", () => {
  const detail = (over: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    ({
      run: { state: "SUCCEEDED", reasonCode: null, attemptCount: 2, modelCostUsd: 0.01, ...over },
      attempts: [
        {
          edits: [{ path: "src/index.js", origin: "repair_agent" }],
          gates: [gate("TARGET_REMOVED", "PASS"), gate("CANDIDATE_BUILD", "NOT_APPLICABLE")],
        },
      ],
      modelCalls: [{ model: "gemini-x" }, { model: "gemini-x" }],
      publication: { simulated: true },
      ...rest,
    }) as unknown as RunDetail;

  it("never presents a simulated publication as a real PR", () => {
    const s = runSummary(detail({}));
    expect(s).toMatchObject({ tone: "good", model: "gemini-x" });
    expect(s.headline).toContain("simulated");
    expect(s.facts).toContainEqual(["Latest attempt gates", "1 of 1 passed"]);
    expect(runSummary(detail({}, { publication: null })).headline).toContain("simulated");
    expect(runSummary(detail({}, { publication: { simulated: false } })).headline).toContain("draft PR opened");
  });

  it("shows failures plainly and never guesses the model", () => {
    const s = runSummary(detail({ state: "FAILED", reasonCode: "MODEL_UNAVAILABLE" }, { modelCalls: [] }));
    expect(s).toMatchObject({ tone: "bad", model: "no completed model calls" });
    expect(s.headline).toContain("MODEL_UNAVAILABLE");
  });
});

describe("dashboard view logic", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("T27 replayed events after a reconnect are not duplicated and stay ordered", () => {
    const first = mergeEvents([], [event(1), event(2)]);
    expect(mergeEvents(first, [event(2), event(4), event(3)]).map((e) => e.seq)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("builds one gate column per attempt and keeps missing gates empty", () => {
    const detail = {
      baselineGates: [gate("BASELINE_TESTS", "PASS")],
      attempts: [
        { attempt: 1, gates: [gate("CANDIDATE_TESTS", "FAIL")] },
        { attempt: 2, gates: [gate("CANDIDATE_TESTS", "PASS")] },
      ],
      publishGates: [],
    } as unknown as RunDetail;
    const matrix = gateMatrix(detail);
    expect(matrix.columns).toEqual(["Baseline", "Attempt 1 (bump)", "Attempt 2 (repair)"]);
    expect(matrix.rows.map((r) => [r.gate, r.cells.map((c) => c?.status)])).toEqual([
      ["BASELINE_TESTS", ["PASS", undefined, undefined]],
      ["CANDIDATE_TESTS", [undefined, "FAIL", "PASS"]],
    ]);
  });

  it("shows stages a finished run never reached as skipped", () => {
    const steps = pipelineSteps("ABSTAINED", [event(1, "STATE_CHANGED", { to: "TRIAGING" })]);
    expect(steps.find((s) => s.step === "TRIAGING")?.status).toBe("done");
    expect(steps.find((s) => s.step === "PUBLISHING")?.status).toBe("skipped");
  });

  it("links only real GitHub pull requests", () => {
    expect(safePrLink("https://github.com/o/r/pull/1")).not.toBeNull();
    for (const url of [
      "javascript:alert(1)",
      "sandbox://github/o/r/pull/1",
      "https://github.com.evil.example/o/r/pull/1",
    ]) {
      expect(safePrLink(url)).toBeNull();
    }
  });

  it("verifies event hashes and spots tampering", async () => {
    const a = event(1);
    const b = event(2, "AGENT_STEP", { x: 1 }, a.hash);
    expect(await checkTrace([a, b])).toEqual({ checked: 2, badSeqs: [] });
    expect((await checkTrace([a, { ...b, payload: { x: 2 } }])).badSeqs).toEqual([2]);
    expect(injectionFlags([event(3, "INJECTION_SUSPECTED", { source: "README.md" })])).toEqual([
      { seq: 3, source: "README.md" },
    ]);
  });

  it("T28 sends the CSRF header and reports a rejected stop as a failure", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json(
        { error: { code: "UNAUTHORIZED", message: "operator session required" } },
        { status: 401 },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    expect(await postControl("/api/v1/system/stop")).toMatchObject({
      ok: false,
      code: "UNAUTHORIZED",
    });
    expect(fetch.mock.calls[0]![1].headers).toMatchObject({ [CSRF_HEADER]: "1" });
  });
});
