"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { renderGreeting, summarizeChunks } = require("../src/index.js");

test("renders template greeting", () => {
  assert.equal(renderGreeting("patchproof"), "WRONG_EXPECTED_BASELINE");
});

test("chunks items cleanly", () => {
  assert.deepEqual(summarizeChunks([1, 2, 3, 4], 2), [
    [1, 2],
    [3, 4],
  ]);
});
