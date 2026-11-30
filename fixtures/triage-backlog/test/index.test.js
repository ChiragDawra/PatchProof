"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseCli, matchingPositions, encodeSummary } = require("../src/index.js");

test("parses CLI arguments", () => {
  const parsed = parseCli(["--mode", "fast", "a", "b"]);
  assert.equal(parsed.mode, "fast");
  assert.deepEqual(parsed._, ["a", "b"]);
});

test("evaluates nth-check positions", () => {
  assert.deepEqual(matchingPositions("2n+1", 6), [0, 2, 4]);
});

test("serializes summary metadata", () => {
  const raw = encodeSummary(["--mode", "strict", "x"]);
  assert.equal(typeof raw, "string");
  assert.ok(raw.includes("strict"));
});
