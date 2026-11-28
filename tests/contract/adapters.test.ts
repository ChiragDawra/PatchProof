import { describe, expect, it } from "vitest";
import {
  BaselineReportSchema,
  CandidatePatchSchema,
  GATE_SPECS,
  PublicationReceiptSchema,
  VerificationReportSchema,
  type PublicationRequest,
} from "@patchproof/contracts";
import { computeCandidateDigest } from "@patchproof/contracts/hash";
import { AnthropicRepairAgent, FixtureRepairAgent } from "@patchproof/agent";
import {
  buildMarker,
  OctokitGitHubAdapter,
  parseMarker,
  SandboxGitHubAdapter,
} from "@patchproof/github";
import { CassetteKnowledgeAdapter, LiveKnowledgeAdapter } from "@patchproof/knowledge";
import {
  evaluatePatchPolicy,
  evaluatePublicationPredicate,
  DEFAULT_AGENT_BUDGET,
} from "@patchproof/policy";
import { DockerSandboxAdapter, SMOKE_SUMMARY, SmokeSandboxAdapter } from "@patchproof/sandbox";
import { replayEvidence } from "@patchproof/verifier";
import { BASE_SHA, makeAlert, makeContext, makeRepo, RecordingToolHost } from "./helpers";

const signal = new AbortController().signal;
const PKG = "patchproof-synthetic-lib";

describe("SmokeSandboxAdapter (labelled SMOKE)", () => {
  it("produces schema-valid, clearly labelled baseline evidence", async () => {
    const sandbox = new SmokeSandboxAdapter({ scenario: "clean", packageName: PKG });
    const baseline = BaselineReportSchema.parse(await sandbox.baseline(makeContext(), signal));
    expect(baseline.env.executor).toBe("smoke");
    expect(baseline.gates.every((g) => g.summary === SMOKE_SUMMARY)).toBe(true);
    expect(baseline.tests).toHaveLength(2);
  });

  it("produces a candidate whose digest the contract helper reproduces", async () => {
    const sandbox = new SmokeSandboxAdapter({ scenario: "clean", packageName: PKG });
    const ctx = makeContext();
    const baseline = await sandbox.baseline(ctx, signal);
    const candidate = CandidatePatchSchema.parse(
      await sandbox.prepareBump(ctx, baseline, "1.1.0", signal),
    );
    expect(candidate.digest).toBe(computeCandidateDigest(BASE_SHA, candidate.edits));
    expect(candidate.edits.map((e) => e.origin)).toEqual(["dependency_bump", "dependency_bump"]);

    const report = VerificationReportSchema.parse(
      await sandbox.verify(ctx, candidate, baseline, signal),
    );
    const candidateGates = GATE_SPECS.filter((s) => s.phases.includes("candidate")).length;
    expect(report.gates).toHaveLength(candidateGates);
    expect(report.repairable).toBe(false);
  });

  it("fails the digest gate when a candidate is tampered with", async () => {
    const sandbox = new SmokeSandboxAdapter({ scenario: "clean", packageName: PKG });
    const ctx = makeContext();
    const baseline = await sandbox.baseline(ctx, signal);
    const candidate = await sandbox.prepareBump(ctx, baseline, "1.1.0", signal);
    const tampered = { ...candidate, digest: "f".repeat(64) };
    const report = await sandbox.verify(ctx, tampered, baseline, signal);
    expect(report.gates.find((g) => g.name === "CANDIDATE_DIGEST_MATCH")?.status).toBe("FAIL");
  });

  it("reports a repairable test failure in the repairable scenario", async () => {
    const sandbox = new SmokeSandboxAdapter({ scenario: "repairable", packageName: PKG });
    const ctx = makeContext();
    const baseline = await sandbox.baseline(ctx, signal);
    const candidate = await sandbox.prepareBump(ctx, baseline, "2.0.0", signal);
    expect(candidate.majorUpgrade).toBe(true);
    const report = await sandbox.verify(ctx, candidate, baseline, signal);
    expect(report.repairable).toBe(true);
    expect(report.gates.find((g) => g.name === "CANDIDATE_TESTS")?.status).toBe("FAIL");
    expect(report.diagnostics).toHaveLength(1);
  });

  it("honors cancellation", async () => {
    const sandbox = new SmokeSandboxAdapter({ scenario: "clean", packageName: PKG });
    const controller = new AbortController();
    controller.abort();
    await expect(sandbox.baseline(makeContext(), controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });
});

describe("SandboxGitHubAdapter (simulated)", () => {
  async function publicationRequest(): Promise<PublicationRequest> {
    const sandbox = new SmokeSandboxAdapter({ scenario: "clean", packageName: PKG });
    const ctx = makeContext();
    const baseline = await sandbox.baseline(ctx, signal);
    const candidate = await sandbox.prepareBump(ctx, baseline, "1.1.0", signal);
    const verification = await sandbox.verify(ctx, candidate, baseline, signal);
    return {
      runId: ctx.runId,
      repo: ctx.alert.repo,
      expectedBaseSha: BASE_SHA,
      candidate,
      verification,
      branchName: `patchproof/${ctx.runId}`,
      title: "fix(deps): bump patchproof-synthetic-lib",
      body: "sandbox",
      labels: ["security", "patchproof"],
      marker: buildMarker({
        runId: ctx.runId,
        advisoryId: ctx.alert.advisoryId,
        packageName: PKG,
        digest: candidate.digest,
      }),
    };
  }

  it("publishes simulated receipts with the verified blob SHAs", async () => {
    const github = new SandboxGitHubAdapter({ baseSha: BASE_SHA, alerts: [makeAlert()] });
    const request = await publicationRequest();
    const receipt = PublicationReceiptSchema.parse(await github.publish(request, signal));
    expect(receipt.simulated).toBe(true);
    for (const edit of request.candidate.edits) {
      expect(receipt.blobShas[edit.path]).toBe(edit.afterGitBlobSha);
    }
    expect(
      await github.findOpenPatchProofPr(makeRepo(), "GHSA-ppsm-0000-0000", PKG, signal),
    ).toEqual(receipt);
    expect(await github.findOpenPatchProofPr(makeRepo(), "GHSA-other", PKG, signal)).toBeNull();
  });

  it("refuses a second publish on the same branch", async () => {
    const github = new SandboxGitHubAdapter({ baseSha: BASE_SHA });
    const request = await publicationRequest();
    await github.publish(request, signal);
    await expect(github.publish(request, signal)).rejects.toMatchObject({
      code: "BRANCH_CONFLICT",
    });
  });

  it("refuses to publish on a moved base", async () => {
    const github = new SandboxGitHubAdapter({
      baseSha: BASE_SHA,
      faults: { moveBaseAfterSnapshot: true },
    });
    const snapshot = await github.snapshot(makeRepo(), signal);
    expect(snapshot.baseSha).toBe(BASE_SHA);
    expect(await github.currentBaseSha(makeRepo(), signal)).not.toBe(BASE_SHA);
    await expect(github.publish(await publicationRequest(), signal)).rejects.toMatchObject({
      code: "STALE_BASE",
    });
  });

  it("reconciles a lost publish response instead of publishing twice", async () => {
    const github = new SandboxGitHubAdapter({
      baseSha: BASE_SHA,
      faults: { dropNextPublishResponse: true },
    });
    const request = await publicationRequest();
    await expect(github.publish(request, signal)).rejects.toMatchObject({
      code: "PUBLICATION_UNKNOWN",
    });
    const result = await github.reconcile(request, signal);
    expect(result.status).toBe("FOUND");
    const conflict = await github.reconcile({ ...request, marker: "<!-- other -->" }, signal);
    expect(conflict.status).toBe("CONFLICT");
  });

  it("deduplicates comments by marker", async () => {
    const github = new SandboxGitHubAdapter({ baseSha: BASE_SHA });
    const first = await github.comment(makeRepo(), 1, "body", "m-1", signal);
    const again = await github.comment(makeRepo(), 1, "body", "m-1", signal);
    expect(again.commentId).toBe(first.commentId);
  });

  it("round-trips PR markers and rejects unsafe marker fields", () => {
    const marker = {
      runId: "r1",
      advisoryId: "GHSA-1",
      packageName: "@scope/pkg",
      digest: "c".repeat(64),
    };
    expect(parseMarker(`body\n${buildMarker(marker)}\n`)).toEqual(marker);
    expect(() => buildMarker({ ...marker, packageName: "x --> <script>" })).toThrow();
  });
});

describe("FixtureRepairAgent (labelled fixture model)", () => {
  const input = {
    runId: "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b",
    snapshot: makeContext().snapshot,
    packageName: PKG,
    fromVersion: "1.0.0",
    toVersion: "2.0.0",
    majorUpgrade: true,
    initialDiagnostics: [],
    editableRoots: ["src"],
    budget: { ...DEFAULT_AGENT_BUDGET },
  };

  it("runs its script through the tool host and the control plane's verifier", async () => {
    const tools = new RecordingToolHost();
    const models: string[] = [];
    const agent = new FixtureRepairAgent({
      steps: [
        { tool: "get_diagnostics", input: {} },
        { tool: "read_file", input: { path: "src/index.js" } },
      ],
      final: {
        kind: "propose",
        hunks: [{ path: "src/index.js", find: "a", replace: "b" }],
        rationale: "rename",
      },
    });
    const outcome = await agent.run(
      input,
      {
        tools,
        onModelCall: (call) => models.push(call.model),
        verifyProposal: async () => ({
          accepted: false,
          verified: false,
          violations: [],
          summary: "policy denied",
        }),
      },
      signal,
    );
    expect(tools.calls).toEqual(["get_diagnostics", "read_file"]);
    expect(models).toEqual(["fixture"]);
    expect(outcome).toEqual({
      kind: "abstained",
      reasonCode: "PATCH_REJECTED",
      diagnosis: "policy denied",
    });
  });

  it("stops at the tool-call budget", async () => {
    const agent = new FixtureRepairAgent({
      steps: [
        { tool: "get_diagnostics", input: {} },
        { tool: "get_diagnostics", input: {} },
      ],
      final: { kind: "abstain", diagnosis: "unused" },
    });
    const outcome = await agent.run(
      { ...input, budget: { ...input.budget, maxToolCalls: 1 } },
      {
        tools: new RecordingToolHost(),
        verifyProposal: async () => {
          throw new Error("must not be called");
        },
      },
      signal,
    );
    expect(outcome.kind).toBe("budget_exhausted");
  });
});

describe("CassetteKnowledgeAdapter", () => {
  it("filters recorded advisories by package", async () => {
    const knowledge = new CassetteKnowledgeAdapter({
      recordedAt: "2026-11-28T00:00:00.000Z",
      vulns: [
        {
          id: "GHSA-a",
          aliases: [],
          modified: "2026-01-01T00:00:00Z",
          affected: [{ package: { name: PKG, ecosystem: "npm" } }],
        },
        {
          id: "GHSA-b",
          aliases: [],
          modified: "2026-01-01T00:00:00Z",
          affected: [{ package: { name: "other", ecosystem: "npm" } }],
        },
      ],
      packuments: {},
      docs: {},
      changelogs: {},
      triage: { eligible: true, score: 10, rejectedVersions: [], dataConflicts: [] },
    });
    const result = await knowledge.advisoriesFor(PKG, signal);
    expect(result.vulns.map((v) => v.id)).toEqual(["GHSA-a"]);
    await expect(knowledge.packument("missing", signal)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("real adapters and policy fail closed until implemented", () => {
  const ctx = makeContext();
  const cases: Array<[string, () => unknown]> = [
    [
      "DockerSandboxAdapter.baseline",
      () =>
        new DockerSandboxAdapter({
          workerImage: "x",
          memoryMb: 1024,
          cpus: 2,
          pidsLimit: 256,
          commandTimeoutSeconds: 120,
          installScriptAllowlist: [],
        }).baseline(ctx, signal),
    ],
    ["OctokitGitHubAdapter.publish", () => new OctokitGitHubAdapter().snapshot(makeRepo(), signal)],
    [
      "LiveKnowledgeAdapter.advisoriesFor",
      () => new LiveKnowledgeAdapter().advisoriesFor(PKG, signal),
    ],
    [
      "AnthropicRepairAgent.run",
      () =>
        new AnthropicRepairAgent({ model: "claude-opus-5-5" }).run(
          {} as never,
          {
            tools: new RecordingToolHost(),
            verifyProposal: async () => {
              throw new Error("unused");
            },
          },
          signal,
        ),
    ],
    ["replayEvidence", () => replayEvidence({} as never, signal)],
  ];

  it.each(cases)("%s throws NOT_IMPLEMENTED", async (_name, call) => {
    await expect(Promise.resolve().then(call)).rejects.toMatchObject({ code: "NOT_IMPLEMENTED" });
  });

  it("policy placeholders throw instead of authorizing", () => {
    expect(() => evaluatePatchPolicy({} as never)).toThrow(
      expect.objectContaining({ code: "NOT_IMPLEMENTED" }),
    );
    expect(() => evaluatePublicationPredicate({} as never)).toThrow(
      expect.objectContaining({ code: "NOT_IMPLEMENTED" }),
    );
  });
});
