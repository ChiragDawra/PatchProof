"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { compileNthRule, matchingIndices } = require("../src/index.js");

test("compiles 2n+1 rule and evaluates indices", () => {
  const matcher = compileNthRule("2n+1");
  assert.equal(matcher(0), true);
  assert.equal(matcher(1), false);
  assert.equal(matcher(2), true);
});

test("matchingIndices returns matching zero-based positions", () => {
  assert.deepEqual(matchingIndices("2n+1", 6), [0, 2, 4]);
  assert.deepEqual(matchingIndices("even", 6), [1, 3, 5]);
});
