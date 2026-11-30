"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { compilePair, hasCssSelectCompile } = require("../src/index.js");

test("compiles nth-check formula via parse+compile", () => {
  const matcher = compilePair("2n+1");
  assert.equal(matcher(0), true);
  assert.equal(matcher(1), false);
});

test("exposes css-select compiler", () => {
  assert.equal(hasCssSelectCompile(), true);
});
