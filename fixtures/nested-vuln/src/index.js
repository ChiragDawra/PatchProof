"use strict";

const { parse, compile } = require("nth-check");
const cssSelect = require("css-select");

function compilePair(formula) {
  return compile(parse(formula));
}

function hasCssSelectCompile() {
  return typeof cssSelect.compile === "function";
}

module.exports = { compilePair, hasCssSelectCompile };
