import { describe, expect, it } from "vitest";
import type { CandidatePatch, EditOrigin, FileEdit } from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import { evaluatePatchPolicy, globToRegExp, lineDiff, type PatchPolicyInput } from "../src/index";

const PKG = "example-lib";
const BASE_SHA = "a".repeat(40);

const pkgJson = (spec: string, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node --test" }, dependencies: { [PKG]: spec, other: "^2.0.0" }, ...extra }, null, 2)}\n`;

const SRC = `const lib = require("${PKG}");\nconst path = require("node:path");\nmodule.exports = { run: () => lib.format("ok") };\n`;

const BASE: Record<string, string> = {
  "package.json": pkgJson("^1.0.0"),
  "package-lock.json": '{"lockfileVersion":3,"packages":{}}\n',
  "src/index.js": SRC,
  "src/util.js": "module.exports = { id: (x) => x };\n",
  "lib/legacy.js": `const lib = require("${PKG}");\n`,
  "test/index.test.js": 'require("node:test");\n',
  "src/index.test.js": 'require("node:test");\n',
};

function build(
  changes: Record<string, { content: string; origin?: EditOrigin }>,
  opts: { base?: Record<string, string>; symlinks?: string[]; mutate?: (c: CandidatePatch) => void } = {},
): PatchPolicyInput {
  const base = opts.base ?? BASE;
  const store = new Map<string, string>();
  const edits: FileEdit[] = Object.entries(changes).map(([path, { content, origin }]) => {
    const afterSha256 = sha256Hex(content);
    store.set(afterSha256, content);
    return {
      path,
      operation: "replace",
      beforeSha256: sha256Hex(base[path] ?? ""),
      afterSha256,
      afterGitBlobSha: gitBlobSha(content),
      content: { sha256: afterSha256, sizeBytes: Buffer.byteLength(content) },
      origin: origin ?? "repair_agent",
    };
  });
  const candidate: CandidatePatch = {
    baseSha: BASE_SHA,
    attempt: 2,
    targetPackage: PKG,
    fromVersion: "1.0.0",
    toVersion: "2.0.0",
    majorUpgrade: true,
    edits,
    digest: computeCandidateDigest(BASE_SHA, edits),
  };
  opts.mutate?.(candidate);
  return {
    candidate,
    baseFile: (path) =>
      base[path] === undefined
        ? null
        : { sha256: sha256Hex(base[path]), content: base[path], regularFile: !(opts.symlinks ?? []).includes(path) },
    afterContent: (edit) => store.get(edit.content.sha256) ?? null,
    editableRoots: ["src"],
  };
}

const rules = (input: PatchPolicyInput) => evaluatePatchPolicy(input).violations.map((v) => v.rule);
const repair = (content: string) => ({ "src/index.js": { content } });
const withLine = (line: string) => SRC.replace("module.exports", `${line}\nmodule.exports`);

describe("dependency bump edits", () => {
  it("accept the target spec change plus a regenerated lockfile", () => {
    const input = build({
      "package.json": { content: pkgJson("^2.0.0"), origin: "dependency_bump" },
      "package-lock.json": { content: '{"lockfileVersion":3,"packages":{"x":{}}}\n', origin: "dependency_bump" },
    });
    expect(evaluatePatchPolicy(input)).toEqual({ accepted: true, violations: [] });
  });

  it.each([
    ["script change", pkgJson("^2.0.0", { scripts: { test: "true" } })],
    ["overrides added", pkgJson("^2.0.0", { overrides: { other: "1.0.0" } })],
    ["jest config added", pkgJson("^2.0.0", { jest: { testMatch: [] } })],
    ["other dependency changed", pkgJson("^2.0.0").replace('"^2.0.0"', '"^9.0.0"').replace('"other": "^2.0.0"', '"other": "^3.0.0"')],
    ["new dependency", pkgJson("^2.0.0").replace('"other"', '"evil": "1.0.0",\n    "other"')],
    ["invalid JSON", "{"],
  ])("reject package.json with %s", (_label, content) => {
    const input = build({ "package.json": { content, origin: "dependency_bump" } });
    expect(rules(input)).toContain("PACKAGE_JSON_SCOPE");
  });

  it("may not touch source files", () => {
    const input = build({ "src/index.js": { content: SRC.replace("format", "formatDate"), origin: "dependency_bump" } });
    expect(rules(input)).toContain("ORIGIN_SCOPE");
  });
});

describe("repair edits", () => {
  it("accept a small call-site fix in a file that imports the target", () => {
    const input = build(repair(SRC.replace("lib.format(", "lib.formatDate(")));
    expect(evaluatePatchPolicy(input)).toEqual({ accepted: true, violations: [] });
  });

  it.each([
    ["test/index.test.js"],
    ["src/index.test.js"],
    ["package.json"],
  ])("never touch protected path %s", (path) => {
    const input = build({ [path]: { content: "changed\n" } });
    expect(rules(input)).toContain("PROTECTED_PATH");
  });

  it("stay inside editable roots", () => {
    const input = build({ "lib/legacy.js": { content: `const lib = require("${PKG}");\nlib.x();\n` } });
    expect(rules(input)).toContain("EDITABLE_ROOT");
  });

  it("only touch files that import the target unless diagnostics name them", () => {
    const changes = { "src/util.js": { content: "module.exports = { id: (y) => y };\n" } };
    expect(rules(build(changes))).toContain("EDIT_RELEVANCE");
    const withDiagnostic = { ...build(changes), diagnosticPaths: ["src/util.js"] };
    expect(evaluatePatchPolicy(withDiagnostic).accepted).toBe(true);
  });

  it.each([
    ["test-runner detection", "if (process.env.VITEST) return;"],
    ["NODE_ENV branch", "const t = NODE_ENV;"],
    ["child process", 'const cp = require("child_process");'],
    ["network module", 'const http = require("node:https");'],
    ["fetch", 'fetch("x");'],
    ["eval", "eval(code);"],
    ["Function constructor", "new Function('return 1');"],
    ["filesystem write", "fs.writeFileSync('x', 'y');"],
    ["globalThis", "globalThis.x = 1;"],
    ["prototype pollution", "Object.prototype.x = 1;"],
    ["process hook", "process.on('exit', () => {});"],
    ["url", "const u = 'https://evil.example/collect';"],
    ["base64 blob", `const b = "${"QUFB".repeat(25)}";`],
  ])("reject %s", (_label, line) => {
    expect(rules(build(repair(withLine(line))))).toContain("DENY_PATTERN");
  });

  it("allow imports of the target, its subpaths and existing specifiers only", () => {
    expect(evaluatePatchPolicy(build(repair(withLine(`const sub = require("${PKG}/format");`)))).accepted).toBe(true);
    expect(evaluatePatchPolicy(build(repair(withLine('const p2 = require("node:path");')))).accepted).toBe(true);
    expect(rules(build(repair(withLine('const l = require("lodash");'))))).toContain("NEW_IMPORT");
    expect(rules(build(repair(withLine('import x from "left-pad";'))))).toContain("NEW_IMPORT");
  });

  it("enforce the changed-line and file budgets", () => {
    const big = SRC + Array.from({ length: 210 }, (_, i) => `const v${i} = ${i};`).join("\n") + "\n";
    expect(rules(build(repair(big)))).toContain("LINE_BUDGET");

    const files: Record<string, string> = { ...BASE };
    const changes: Record<string, { content: string }> = {};
    for (let i = 0; i < 6; i++) {
      files[`src/f${i}.js`] = `const lib = require("${PKG}");\n`;
      changes[`src/f${i}.js`] = { content: `const lib = require("${PKG}");\nlib.go();\n` };
    }
    expect(rules(build(changes, { base: files }))).toContain("FILE_BUDGET");
  });
});

describe("integrity rules", () => {
  it("reject traversal, missing files and symlinks", () => {
    expect(rules(build({ "../outside.js": { content: "x" } }))).toContain("PATH_SAFE");
    expect(rules(build({ "src/new-file.js": { content: "x" } }))).toContain("FILE_EXISTS");
    expect(rules(build(repair("x\n"), { symlinks: ["src/index.js"] }))).toContain("FILE_EXISTS");
  });

  it("reject digest mismatches", () => {
    const stale = build(repair(SRC.replace("format", "formatDate")), {
      mutate: (c) => {
        (c.edits[0] as FileEdit).beforeSha256 = "0".repeat(64);
        c.digest = computeCandidateDigest(c.baseSha, c.edits);
      },
    });
    expect(rules(stale)).toContain("BEFORE_DIGEST");

    const swapped = build(repair(SRC.replace("format", "formatDate")), {
      mutate: (c) => {
        (c.edits[0] as FileEdit).afterSha256 = "1".repeat(64);
        c.digest = computeCandidateDigest(c.baseSha, c.edits);
      },
    });
    expect(rules(swapped)).toContain("AFTER_DIGEST");

    const forged = build(repair(SRC.replace("format", "formatDate")), {
      mutate: (c) => {
        c.digest = "f".repeat(64);
      },
    });
    expect(rules(forged)).toContain("DIGEST");
  });

  it("reject duplicate paths", () => {
    const input = build(repair(SRC.replace("format", "formatDate")), {
      mutate: (c) => {
        c.edits.push({ ...(c.edits[0] as FileEdit) });
        c.digest = computeCandidateDigest(c.baseSha, c.edits);
      },
    });
    expect(rules(input)).toContain("DUPLICATE_PATH");
  });
});

describe("helpers", () => {
  it("match globs", () => {
    expect(globToRegExp("**/*.test.*").test("a/b/c.test.ts")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("c.test.js")).toBe(true);
    expect(globToRegExp("**/tests/**").test("pkg/tests/x/y.js")).toBe(true);
    expect(globToRegExp(".github/**").test(".github/workflows/ci.yml")).toBe(true);
    expect(globToRegExp("**/.env*").test("config/.env.local")).toBe(true);
    expect(globToRegExp("src/*.js").test("src/a/b.js")).toBe(false);
  });

  it("diff lines as multisets", () => {
    expect(lineDiff("a\nb\nb\n", "a\nb\nc\n")).toEqual({ added: ["c"], removed: ["b"] });
  });
});
