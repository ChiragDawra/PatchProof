import { describe, expect, it } from "vitest";
import { applyHunks } from "../src/index";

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
});
