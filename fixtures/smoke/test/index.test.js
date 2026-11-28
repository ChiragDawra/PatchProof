"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { greet } = require("../src/index.js");

test("greets by name", () => {
  assert.equal(greet("patchproof"), "hello, patchproof");
});

test("returns a string", () => {
  assert.equal(typeof greet("x"), "string");
});
