import { describe, expect, it } from "vitest";
import { gatesForPhase, type GateName, type GatePhase, type GateResult, type GateStatus } from "@patchproof/contracts";
import { blockingReason, evaluateGateSet, evaluatePublicationPredicate } from "../src/index";

const gate = (name: GateName, status: GateStatus = "PASS", extra: Partial<GateResult> = {}): GateResult => ({
  name,
  status,
  durationMs: 0,
  summary: "",
  evidence: {},
  ...extra,
});

const allPass = (phase: GatePhase): GateResult[] => gatesForPhase(phase).map((s) => gate(s.name));
const replace = (gates: GateResult[], name: GateName, status: GateStatus, extra: Partial<GateResult> = {}) =>
  gates.map((g) => (g.name === name ? gate(name, status, extra) : g));

const input = (overrides: Partial<Parameters<typeof evaluatePublicationPredicate>[0]> = {}) => ({
  mode: "sandbox" as const,
  executor: "docker_worker" as const,
  baselineGates: allPass("baseline"),
  candidateGates: allPass("candidate"),
  publishGates: allPass("publish"),
  ...overrides,
});

describe("gate sets", () => {
  it("are satisfied only when every mandatory gate passes", () => {
    expect(evaluateGateSet(allPass("candidate"), "candidate", "sandbox").satisfied).toBe(true);
  });

  it("fail closed on missing, duplicate, unknown and unexpected gates", () => {
    const candidate = allPass("candidate");
    expect(evaluateGateSet(candidate.slice(1), "candidate", "sandbox").missing).toHaveLength(1);
    expect(evaluateGateSet([...candidate, gate("CANDIDATE_TESTS")], "candidate", "sandbox").duplicates).toEqual([
      "CANDIDATE_TESTS",
    ]);
    expect(evaluateGateSet(replace(candidate, "TARGET_REMOVED", "UNKNOWN"), "candidate", "sandbox").satisfied).toBe(false);
    expect(evaluateGateSet([...candidate, gate("BASE_SHA_CURRENT")], "candidate", "sandbox").unexpected).toEqual([
      "BASE_SHA_CURRENT",
    ]);
  });

  it("allow NOT_APPLICABLE only where the spec permits it", () => {
    const candidate = allPass("candidate");
    expect(evaluateGateSet(replace(candidate, "CANDIDATE_BUILD", "NOT_APPLICABLE"), "candidate", "sandbox").satisfied).toBe(true);
    expect(evaluateGateSet(replace(candidate, "CANDIDATE_TESTS", "NOT_APPLICABLE"), "candidate", "sandbox").satisfied).toBe(false);

    const publish = replace(allPass("publish"), "ALERT_STILL_OPEN", "NOT_APPLICABLE");
    expect(evaluateGateSet(publish, "publish", "sandbox").satisfied).toBe(true);
    expect(evaluateGateSet(publish, "publish", "github").satisfied).toBe(false);
  });

  it("treat TARGET_EXERCISED as advisory", () => {
    const result = evaluateGateSet(replace(allPass("candidate"), "TARGET_EXERCISED", "FAIL"), "candidate", "sandbox");
    expect(result.satisfied).toBe(true);
    expect(result.warnings).toEqual(["TARGET_EXERCISED"]);
  });

  it("explain the blocking reason", () => {
    const flaky = evaluateGateSet(replace(allPass("baseline"), "BASELINE_STABILITY", "FAIL"), "baseline", "sandbox");
    expect(blockingReason(flaky)).toBe("BASELINE_FLAKY");
    const scan = evaluateGateSet(replace(allPass("candidate"), "TARGET_REMOVED", "UNKNOWN"), "candidate", "sandbox");
    expect(blockingReason(scan)).toBe("SCAN_UNAVAILABLE");
    const explicit = evaluateGateSet(
      replace(allPass("candidate"), "CANDIDATE_TESTS", "FAIL", { reasonCode: "TIMEOUT" }),
      "candidate",
      "sandbox",
    );
    expect(blockingReason(explicit)).toBe("TIMEOUT");
  });
});

describe("publication predicate", () => {
  it("authorizes a fully verified candidate", () => {
    expect(evaluatePublicationPredicate(input())).toEqual({ authorized: true, reasons: [] });
  });

  it("never authorizes smoke evidence in github mode", () => {
    const decision = evaluatePublicationPredicate(input({ mode: "github", executor: "smoke" }));
    expect(decision.authorized).toBe(false);
  });

  it("refuses when any phase fails", () => {
    expect(
      evaluatePublicationPredicate(input({ publishGates: replace(allPass("publish"), "STOP_INACTIVE", "FAIL") })).authorized,
    ).toBe(false);
    expect(evaluatePublicationPredicate(input({ baselineGates: [] })).authorized).toBe(false);
  });
});
