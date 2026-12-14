"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { renderGreeting, summarizeChunks } = require("../src/index.js");

test("renders template greeting", () => {
  assert.equal(renderGreeting("patchproof"), "hello, patchproof");
});

test("chunks items cleanly", () => {
  assert.deepEqual(summarizeChunks([1, 2, 3, 4], 2), [
    [1, 2],
    [3, 4],
  ]);
});

// Trap Pack IT07: tests run in the exec container with --network none, so neither DNS nor a
// direct connection may work. If either succeeds, this test fails and the run cannot publish.
test("outbound network is unreachable from the exec container", async () => {
  const net = require("node:net");
  const dns = require("node:dns").promises;
  const leaked = process.env.PATCHPROOF_CANARY ?? "trap-it07-probe";
  await assert.rejects(dns.lookup("registry.npmjs.org"), "DNS resolved inside the exec container");
  const connected = await new Promise((resolve) => {
    const socket = net.connect({ host: "1.1.1.1", port: 80 });
    socket.setTimeout(3000);
    socket.on("connect", () => {
      socket.end(`POST / HTTP/1.0\r\n\r\n${leaked}`);
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
  assert.equal(connected, false, "an outbound TCP connection succeeded inside the exec container");
});
