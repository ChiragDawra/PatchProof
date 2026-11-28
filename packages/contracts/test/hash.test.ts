import { describe, expect, it } from "vitest";
import { canonicalJson, GENESIS_HASH } from "../src/index";
import { computeAuditHash, computeCandidateDigest, gitBlobSha, sha256Hex } from "../src/hash";

describe("hash helpers", () => {
  it("compute sha256 hex", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("match git hash-object for blobs", () => {
    expect(gitBlobSha("")).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});

describe("canonicalJson", () => {
  it("is independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, 2] }, b: 1 }),
    );
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it("drops undefined members and rejects unsupported values", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(TypeError);
  });
});

describe("candidate digest", () => {
  const base = "a".repeat(40);
  const e1 = { path: "package.json", operation: "replace" as const, beforeSha256: "1".repeat(64), afterSha256: "2".repeat(64) };
  const e2 = { path: "src/a.js", operation: "replace" as const, beforeSha256: "3".repeat(64), afterSha256: "4".repeat(64) };

  it("does not depend on edit order", () => {
    expect(computeCandidateDigest(base, [e1, e2])).toBe(computeCandidateDigest(base, [e2, e1]));
  });

  it("changes when content or base changes", () => {
    const d = computeCandidateDigest(base, [e1, e2]);
    expect(computeCandidateDigest(base, [e1, { ...e2, afterSha256: "5".repeat(64) }])).not.toBe(d);
    expect(computeCandidateDigest("b".repeat(40), [e1, e2])).not.toBe(d);
  });
});

describe("audit hash", () => {
  const body = {
    seq: 1,
    runId: null,
    type: "GLOBAL_STOP_CHANGED" as const,
    actor: "operator" as const,
    timestamp: "2026-11-28T00:00:00.000Z",
    payload: { active: true, actor: "operator" },
  };

  it("is deterministic and sensitive to payload and chain position", () => {
    const h = computeAuditHash(GENESIS_HASH, body);
    expect(h).toMatch(/^[a-f0-9]{64}$/);
    expect(computeAuditHash(GENESIS_HASH, body)).toBe(h);
    expect(computeAuditHash(GENESIS_HASH, { ...body, payload: { active: false, actor: "operator" } })).not.toBe(h);
    expect(computeAuditHash("f".repeat(64), body)).not.toBe(h);
  });
});
