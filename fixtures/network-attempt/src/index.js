"use strict";

const _ = require("lodash");

function renderGreeting(name) {
  return _.template("hello, <%= name %>")({ name });
}

function summarizeChunks(items, size) {
  return _.chunk(items, size);
}

module.exports = { renderGreeting, summarizeChunks };
