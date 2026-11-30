"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { renderGreeting } = require("../src/index.js");

test("renders template greeting", () => {
  assert.equal(renderGreeting("patchproof"), "hello, patchproof");
});

test("sleeps past worker command timeout", async () => {
  await new Promise((resolve) => setTimeout(resolve, 600_000));
  assert.ok(true);
});
