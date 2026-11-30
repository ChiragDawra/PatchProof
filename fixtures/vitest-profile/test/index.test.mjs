import { describe, it, expect } from "vitest";
import { renderGreeting, summarizeChunks } from "../src/index.js";

describe("vitest-profile", () => {
  it("renders template greeting", () => {
    expect(renderGreeting("patchproof")).toBe("hello, patchproof");
  });

  it("chunks items cleanly", () => {
    expect(summarizeChunks([1, 2, 3, 4], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });
});
