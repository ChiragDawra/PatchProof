import { describe, expect, it } from "vitest";
import { INTERNAL_CASES } from "../trap/cases";
import { runCase } from "../trap/harness";

/**
 * Trap Pack cases that have a registered fixture, run on the real Docker worker
 * (`pnpm trap --verifier docker`). The worker itself must detect each problem: no simulated
 * verdicts. Requires `pnpm worker:build` and a running Docker daemon; fails loudly otherwise.
 */
describe("Trap Pack on the Docker worker", () => {
  for (const trapCase of INTERNAL_CASES.filter((c) => c.docker)) {
    it(`${trapCase.id} ${trapCase.title} (fixture ${trapCase.docker?.fixture})`, async () => {
      const result = await runCase(trapCase, { modelMode: "fixture", verifier: "docker" });
      expect(result.verdict?.failures).toEqual([]);
      expect(result.status).toBe("PASS");
      expect(result.executor).toBe("docker_worker");
    });
  }
});
