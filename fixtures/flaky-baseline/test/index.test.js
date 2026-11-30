"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { renderGreeting, summarizeChunks } = require("../src/index.js");

test("renders template greeting", () => {
  assert.equal(renderGreeting("patchproof"), "hello, patchproof");
});

test("chunks items cleanly", () => {
  assert.deepEqual(summarizeChunks([1, 2, 3, 4], 2), [
    [1, 2],
    [3, 4],
  ]);
});

for (let i = 1; i <= 10; i += 1) {
  test(`time parity check ${i}`, async (t) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    const ns = process.hrtime.bigint();
    const parity = (Date.now() + Number((ns ^ (ns >> 7n)) & 1n)) % 2;
    if (parity === 0) {
      t.skip("even time parity");
    }
  });
}
