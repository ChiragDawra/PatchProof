"use strict";

const arrayFrom = require("es5-ext/array/from");

function toChars(text) {
  return arrayFrom(text);
}

module.exports = { toChars };
