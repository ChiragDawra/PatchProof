"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { toChars } = require("../src/index.js");

test("converts string to character array", () => {
  assert.deepEqual(toChars("abc"), ["a", "b", "c"]);
});
