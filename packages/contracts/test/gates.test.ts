import { describe, expect, it } from "vitest";
import { GATE_NAMES, GATE_SPECS, GATE_SPEC_BY_NAME, gatesForPhase } from "../src/index";

describe("gate specs", () => {
  it("cover every gate name exactly once", () => {
    const names = GATE_SPECS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...GATE_NAMES].sort());
  });

  it("make every gate mandatory except TARGET_EXERCISED", () => {
    const optional = GATE_SPECS.filter((s) => !s.mandatory).map((s) => s.name);
    expect(optional).toEqual(["TARGET_EXERCISED"]);
  });

  it("allow NOT_APPLICABLE only for build gates, TARGET_EXERCISED and sandbox alert state", () => {
    const naAllowed = GATE_SPECS.filter((s) => s.notApplicableAllowed !== false)
      .map((s) => `${s.name}:${String(s.notApplicableAllowed)}`)
      .sort();
    expect(naAllowed).toEqual(
      [
        "ALERT_STILL_OPEN:sandbox_only",
        "BASELINE_BUILD:true",
        "CANDIDATE_BUILD:true",
        "TARGET_EXERCISED:true",
      ].sort(),
    );
  });

  it("never allow NOT_APPLICABLE for test gates", () => {
    for (const name of ["BASELINE_TESTS", "CANDIDATE_TESTS", "TEST_SET_PRESERVED"] as const) {
      expect(GATE_SPEC_BY_NAME.get(name)?.notApplicableAllowed).toBe(false);
    }
  });

  it("runs lockfile hygiene in baseline and candidate phases", () => {
    expect(gatesForPhase("baseline").map((s) => s.name)).toContain("LOCKFILE_HYGIENE");
    expect(gatesForPhase("candidate").map((s) => s.name)).toContain("LOCKFILE_HYGIENE");
  });
});
