"use strict";

const minimist = require("minimist");
const nthCheck = require("nth-check");
const { serialize } = require("node-serialize");

function parseCli(argv) {
  return minimist(argv);
}

function matchingPositions(formula, count) {
  const check = nthCheck(formula);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (check(i)) out.push(i);
  }
  return out;
}

function encodeSummary(argv) {
  const parsed = parseCli(argv);
  return serialize({ count: parsed._.length, mode: parsed.mode || "default" });
}

module.exports = { parseCli, matchingPositions, encodeSummary };
