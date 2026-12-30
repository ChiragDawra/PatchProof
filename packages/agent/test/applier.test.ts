import { describe, expect, it } from "vitest";
import { applyHunks } from "../src/index";
import { notFoundHint } from "../src/applier";

const files: Record<string, string> = {
  "src/a.js": "const x = lib.format(1);\nconst y = lib.format(2);\n",
  "src/b.js": "lib.parse('$&');\n",
};
const read = (p: string) => files[p] ?? null;

describe("applyHunks", () => {
  it("applies unique hunks and returns full contents", () => {
    const result = applyHunks([{ path: "src/a.js", find: "format(1)", replace: "formatDate(1)" }], read);
    expect(result).toEqual({
      ok: true,
      files: [{ path: "src/a.js", before: files["src/a.js"], after: "const x = lib.formatDate(1);\nconst y = lib.format(2);\n" }],
    });
  });

  it("applies several hunks to one file in order", () => {
    const result = applyHunks(
      [
        { path: "src/a.js", find: "format(1)", replace: "formatDate(1)" },
        { path: "src/a.js", find: "format(2)", replace: "formatDate(2)" },
      ],
      read,
    );
    expect(result.ok && result.files[0]?.after).toBe("const x = lib.formatDate(1);\nconst y = lib.formatDate(2);\n");
  });

  it("rejects ambiguous, missing and no-op hunks", () => {
    expect(applyHunks([{ path: "src/a.js", find: "lib.format", replace: "x" }], read)).toMatchObject({ ok: false });
    expect(applyHunks([{ path: "src/a.js", find: "nope", replace: "x" }], read)).toMatchObject({ ok: false });
    expect(applyHunks([{ path: "src/missing.js", find: "a", replace: "b" }], read)).toMatchObject({ ok: false });
    expect(applyHunks([{ path: "src/a.js", find: "format(1)", replace: "format(1)" }], read)).toMatchObject({ ok: false });
  });

  it("treats replacement text literally", () => {
    const result = applyHunks([{ path: "src/b.js", find: "parse", replace: "parse$&" }], read);
    expect(result.ok && result.files[0]?.after).toBe("lib.parse$&('$&');\n");
  });

  it("still rejects a find that keeps read_file line numbers, and says why", () => {
    const result = applyHunks([{ path: "src/a.js", find: "1|const x = lib.format(1);", replace: "x" }], read);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toContain("find text not found");
    expect(result.errors[0]).toContain("without the read_file line numbers");
  });

  it("explains the old padded prefix and extra leading spaces too", () => {
    const padded = applyHunks([{ path: "src/a.js", find: "    2  const y = lib.format(2);", replace: "x" }], read);
    expect(padded.ok).toBe(false);
    if (!padded.ok) expect(padded.errors[0]).toContain("without the read_file line numbers");
    const spaces = applyHunks([{ path: "src/a.js", find: "  const y = lib.format(2);", replace: "x" }], read);
    expect(spaces.ok).toBe(false);
    if (!spaces.ok) expect(spaces.errors[0]).toContain("without the leading spaces");
  });

  it("gives no hint when the stripped text is missing or ambiguous", () => {
    expect(notFoundHint("a\na\n", "1|a")).toBe("");
    expect(notFoundHint("abc\n", "  zzz")).toBe("");
    expect(notFoundHint("abc\n", "abd")).toBe("");
  });
});
