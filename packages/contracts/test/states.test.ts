import { describe, expect, it } from "vitest";
import {
  RUN_STATES,
  TERMINAL_STATES,
  TRANSITIONS,
  canTransition,
  isTerminalState,
  type RunState,
} from "../src/index";

describe("run state machine", () => {
  it("defines transitions for exactly the known states", () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...RUN_STATES].sort());
  });

  it("only targets known states", () => {
    for (const from of RUN_STATES) {
      for (const to of TRANSITIONS[from]) {
        expect(RUN_STATES).toContain(to);
      }
    }
  });

  it("terminal states have no outgoing transitions", () => {
    for (const state of TERMINAL_STATES) {
      expect(TRANSITIONS[state]).toEqual([]);
      expect(isTerminalState(state)).toBe(true);
    }
  });

  it("allows cancellation from every non-terminal state before publication", () => {
    for (const state of RUN_STATES) {
      if (isTerminalState(state) || state === "PUBLISHING" || state === "RECONCILING") continue;
      expect(canTransition(state, "CANCELLED")).toBe(true);
    }
  });

  it("forces reconciliation once a publication was dispatched", () => {
    expect(canTransition("PUBLISHING", "CANCELLED")).toBe(false);
    expect(canTransition("PUBLISHING", "RECONCILING")).toBe(true);
  });

  it("cannot skip verification", () => {
    expect(canTransition("QUEUED", "SUCCEEDED")).toBe(false);
    expect(canTransition("BUMPING", "READY_TO_PUBLISH")).toBe(false);
    expect(canTransition("REPAIRING", "READY_TO_PUBLISH")).toBe(false);
    expect(canTransition("BASELINING", "PUBLISHING")).toBe(false);
  });

  it("every non-terminal state can reach a terminal state", () => {
    for (const start of RUN_STATES) {
      const seen = new Set<RunState>([start]);
      const queue: RunState[] = [start];
      let reachesTerminal = isTerminalState(start);
      while (queue.length > 0 && !reachesTerminal) {
        const current = queue.shift() as RunState;
        for (const next of TRANSITIONS[current]) {
          if (isTerminalState(next)) reachesTerminal = true;
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect(reachesTerminal, `${start} must reach a terminal state`).toBe(true);
    }
  });
});
