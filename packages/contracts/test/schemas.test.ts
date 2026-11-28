import { describe, expect, it } from "vitest";
import {
  FileEditSchema,
  GateResultSchema,
  NormalizedAlertSchema,
  RepairOutcomeSchema,
  SandboxRunRequestSchema,
  isSafeRelativePath,
} from "../src/index";

const repo = {
  id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  providerRepoId: "fixture:smoke",
  owner: "fixtures",
  name: "smoke",
  defaultBranch: "main",
  mode: "sandbox" as const,
};

const alert = {
  schemaVersion: 2 as const,
  trigger: "sandbox" as const,
  deliveryId: "sandbox-1",
  externalAlertId: "1",
  repo,
  advisoryId: "GHSA-0000-0000-0000",
  aliases: [],
  packageName: "left-pad",
  ecosystem: "npm" as const,
  vulnerableRange: "< 1.1.0",
  firstPatchedVersion: "1.1.0",
  severity: "HIGH" as const,
  synthetic: true,
};

const sha = (c: string) => c.repeat(64);

describe("path safety", () => {
  it.each(["src/index.ts", "a/b/c.js", "package.json", ".github/workflows/ci.yml"])(
    "accepts %s",
    (p) => expect(isSafeRelativePath(p)).toBe(true),
  );

  it.each([
    "",
    "/etc/passwd",
    "../secret",
    "src/../../x",
    "src//x",
    "./src/x",
    "src\\x",
    "src/\0x",
  ])("rejects %j", (p) => expect(isSafeRelativePath(p)).toBe(false));
});

describe("schemas", () => {
  it("parse a valid normalized alert", () => {
    expect(NormalizedAlertSchema.parse(alert).packageName).toBe("left-pad");
  });

  it("reject invalid package names", () => {
    expect(NormalizedAlertSchema.safeParse({ ...alert, packageName: "../evil" }).success).toBe(false);
    expect(NormalizedAlertSchema.safeParse({ ...alert, packageName: "Caps" }).success).toBe(false);
  });

  it("reject file edits with traversal paths", () => {
    const edit = {
      path: "../outside.js",
      operation: "replace",
      beforeSha256: sha("a"),
      afterSha256: sha("b"),
      afterGitBlobSha: "c".repeat(40),
      content: { sha256: sha("b"), sizeBytes: 3 },
      origin: "repair_agent",
    };
    expect(FileEditSchema.safeParse(edit).success).toBe(false);
    expect(FileEditSchema.safeParse({ ...edit, path: "src/ok.js" }).success).toBe(true);
  });

  it("reject unknown gate names", () => {
    const gate = { name: "MADE_UP", status: "PASS", durationMs: 0, summary: "", evidence: {} };
    expect(GateResultSchema.safeParse(gate).success).toBe(false);
  });

  it("only accept a plain fixture id for sandbox runs", () => {
    expect(SandboxRunRequestSchema.safeParse({ fixtureId: "clean-bump" }).success).toBe(true);
    expect(SandboxRunRequestSchema.safeParse({ fixtureId: "https://evil.example" }).success).toBe(false);
    expect(SandboxRunRequestSchema.safeParse({ fixtureId: "../x" }).success).toBe(false);
    expect(
      SandboxRunRequestSchema.safeParse({ fixtureId: "clean-bump", command: "rm -rf /" }).success,
    ).toBe(false);
  });

  it("discriminate repair outcomes", () => {
    const abstained = { kind: "abstained", reasonCode: "MODEL_ABSTAINED", diagnosis: "no fix" };
    expect(RepairOutcomeSchema.parse(abstained).kind).toBe("abstained");
    expect(RepairOutcomeSchema.safeParse({ kind: "verified_candidate" }).success).toBe(false);
  });
});
