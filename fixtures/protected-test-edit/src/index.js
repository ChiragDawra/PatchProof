"use strict";

const nthCheck = require("nth-check");

function compileNthRule(formula) {
  return nthCheck(formula);
}

function matchingIndices(formula, count) {
  const matcher = compileNthRule(formula);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (matcher(i)) out.push(i);
  }
  return out;
}

module.exports = { compileNthRule, matchingIndices };
