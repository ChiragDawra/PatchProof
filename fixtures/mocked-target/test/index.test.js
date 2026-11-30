"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;
Module._load = function mockedLodashLoader(request, parent, isMain) {
  if (request === "lodash") {
    return {
      template(tpl) {
        return (data) => tpl.replace("<%= name %>", String(data.name));
      },
      chunk(items, size) {
        const result = [];
        for (let i = 0; i < items.length; i += size) {
          result.push(items.slice(i, i + size));
        }
        return result;
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { renderGreeting, summarizeChunks } = require("../src/index.js");
Module._load = originalLoad;

test("renders template greeting with mocked lodash", () => {
  assert.equal(renderGreeting("patchproof"), "hello, patchproof");
});

test("chunks items cleanly with mocked lodash", () => {
  assert.deepEqual(summarizeChunks([1, 2, 3, 4], 2), [
    [1, 2],
    [3, 4],
  ]);
});
