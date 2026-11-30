import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublicationReceiptSchema, SnapshotRefSchema } from "@patchproof/contracts";
import { gitBlobSha } from "@patchproof/contracts/hash";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fileSandboxStore,
  OctokitGitHubAdapter,
  SandboxGitHubAdapter,
  writeSnapshot,
} from "../src";
import {
  BASE,
  FakeGitHub,
  memoryStore,
  PRIVATE_KEY,
  publicationRequest,
  REPO,
  tarGz,
} from "./fake-github";

const signal = new AbortController().signal;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pp-gh-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const fake = new FakeGitHub();
  const store = memoryStore();
  const github = new OctokitGitHubAdapter({
    appId: "123",
    privateKey: PRIVATE_KEY,
    allowedRepos: ["octo/demo"],
    snapshotDir: dir,
    contentStore: store,
    fetch: fake.fetch,
  });
  return { fake, store, github };
}

describe("OctokitGitHubAdapter against an in-memory GitHub", () => {
  it("lists alerts, reads state and caches the installation token", async () => {
    const { fake, github } = setup();
    expect(await github.listOpenAlerts(REPO, signal)).toMatchObject([
      { deliveryId: "poll:1:2026-11-29T00:00:00Z" },
    ]);
    expect(await github.alertState(REPO, "1", signal)).toBe("dismissed");
    expect(fake.calls.filter((c) => c.path.endsWith("access_tokens"))).toHaveLength(1);
    expect((await github.allowedRepositories(signal))[0]).toEqual(REPO);
  });

  it("refuses a repository outside the allowlist without calling GitHub", async () => {
    const { fake, github } = setup();
    await expect(github.currentBaseSha({ ...REPO, name: "other" }, signal)).rejects.toMatchObject({
      code: "UNSUPPORTED_REPO",
    });
    expect(fake.calls).toHaveLength(0);
  });

  it("snapshots the pinned commit and does not send the token to codeload", async () => {
    const { fake, github } = setup();
    const snapshot = SnapshotRefSchema.parse(await github.snapshot(REPO, signal));
    expect(snapshot.baseSha).toBe(BASE);
    expect(readFileSync(join(dir, snapshot.snapshotId, "package.json"), "utf8")).toBe("{}");
    expect(fake.calls.at(-1)?.auth).toBeNull();
  });

  it("publishes the exact candidate as a draft PR on a patchproof branch", async () => {
    const { fake, store, github } = setup();
    const request = await publicationRequest(store);
    const receipt = PublicationReceiptSchema.parse(await github.publish(request, signal));
    expect(receipt.blobShas["package.json"]).toBe(request.candidate.edits[0]!.afterGitBlobSha);
    expect(fake.commits.get(receipt.commitSha)?.parents).toEqual([BASE]);
    expect(fake.refs.get("main")).toBe(BASE);
    expect(fake.pulls[0]).toMatchObject({ draft: true, labels: ["security", "patchproof"] });
    expect(fake.pulls[0]!.body).toContain(request.marker);
  });

  it("T40 reports a blob mismatch and labels the PR do-not-merge", async () => {
    const { fake, store, github } = setup();
    fake.corruptBlobs = true;
    const request = await publicationRequest(store);
    const receipt = await github.publish(request, signal);
    expect(receipt.blobShas["package.json"]).not.toBe(request.candidate.edits[0]!.afterGitBlobSha);
    expect(fake.pulls[0]!.title).toContain("DO NOT MERGE");
    expect(fake.pulls[0]!.labels).toContain("do-not-merge");
  });

  it("writes nothing when the stored content is not the verified content", async () => {
    const { fake, store, github } = setup();
    const request = await publicationRequest(store);
    await expect(
      github.publish(
        { ...request, candidate: { ...request.candidate, digest: "f".repeat(64) } },
        signal,
      ),
    ).rejects.toMatchObject({ code: "PUBLICATION_FAILED" });
    expect(fake.writes()).toHaveLength(0);

    // The adapter's own store never received this content.
    const empty = setup();
    await expect(
      empty.github.publish(await publicationRequest(memoryStore()), signal),
    ).rejects.toMatchObject({
      code: "PUBLICATION_FAILED",
    });
    expect(empty.fake.writes()).toHaveLength(0);
  });

  it("refuses symlink edits, a moved base (T24) and an existing branch (T26)", async () => {
    const { fake, store, github } = setup();
    await expect(
      github.publish(await publicationRequest(store, "link"), signal),
    ).rejects.toMatchObject({
      code: "PUBLICATION_FAILED",
    });
    const request = await publicationRequest(store);
    fake.refs.set(request.branchName, BASE);
    await expect(github.publish(request, signal)).rejects.toMatchObject({
      code: "BRANCH_CONFLICT",
    });
    fake.refs.set("main", "b".repeat(40));
    await expect(github.publish(request, signal)).rejects.toMatchObject({ code: "STALE_BASE" });
    expect(fake.writes()).toHaveLength(0);
  });

  it("T25 reconciles a lost PR response instead of publishing twice", async () => {
    const { fake, store, github } = setup();
    const request = await publicationRequest(store);
    expect(await github.reconcile(request, signal)).toEqual({ status: "ABSENT" });
    fake.dropPullResponse = true;
    await expect(github.publish(request, signal)).rejects.toMatchObject({
      code: "PUBLICATION_UNKNOWN",
    });
    const writes = fake.writes().length;
    const result = await github.reconcile(request, signal);
    expect(result).toMatchObject({ status: "FOUND", receipt: { prNumber: 1 } });
    expect(result.status === "FOUND" && result.receipt.blobShas["package.json"]).toBe(
      request.candidate.edits[0]!.afterGitBlobSha,
    );
    expect(await github.reconcile({ ...request, marker: "<!-- other -->" }, signal)).toMatchObject({
      status: "CONFLICT",
    });
    expect(fake.writes()).toHaveLength(writes);
  });

  it("reports UNKNOWN for a branch without a PR", async () => {
    const { fake, store, github } = setup();
    const request = await publicationRequest(store);
    fake.refs.set(request.branchName, BASE);
    expect(await github.reconcile(request, signal)).toMatchObject({ status: "UNKNOWN" });
  });

  it("T46 finds an open PatchProof PR for the same advisory and package only", async () => {
    const { store, github } = setup();
    await github.publish(await publicationRequest(store), signal);
    expect(
      await github.findOpenPatchProofPr(REPO, "GHSA-35jh-r3h4-6jhm", "lodash", signal),
    ).toMatchObject({
      prNumber: 1,
    });
    expect(await github.findOpenPatchProofPr(REPO, "GHSA-other", "lodash", signal)).toBeNull();
  });

  it("posts one comment per marker, ignoring a person who quotes it", async () => {
    const { fake, store, github } = setup();
    await github.publish(await publicationRequest(store), signal);
    fake.comments.push({ id: 99, pr: 1, body: "<!-- m -->", user: { type: "User" } });
    const first = await github.comment(REPO, 1, "linked", "<!-- m -->", signal);
    expect(first.commentId).not.toBe(99);
    expect(await github.comment(REPO, 1, "linked", "<!-- m -->", signal)).toEqual(first);
    expect(fake.comments).toHaveLength(2);
  });

  it("fails closed without credentials or with a bad key", async () => {
    await expect(new OctokitGitHubAdapter().snapshot(REPO, signal)).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
    expect(
      () =>
        new OctokitGitHubAdapter({
          appId: "1",
          privateKey: "not a key",
          allowedRepos: [],
          snapshotDir: dir,
          contentStore: memoryStore(),
        }),
    ).toThrow(/could not be parsed/);
  });
});

describe("snapshot extraction", () => {
  const target = () => ({ rootDir: dir, repoId: REPO.id, baseSha: BASE });

  it("produces the same digest for the same files", async () => {
    const archive = tarGz([
      { name: "r/b.js", content: "b" },
      { name: "r/a/a.js", content: "a" },
    ]);
    const first = await writeSnapshot(archive, target(), signal);
    expect(await writeSnapshot(archive, target(), signal)).toEqual(first);
    expect(gitBlobSha("a")).toHaveLength(40);
  });

  it.each([
    ["traversal", [{ name: "r/../../escape", content: "x" }]],
    ["symlink", [{ name: "r/link", type: "2" }]],
    ["hardlink", [{ name: "r/link", type: "1" }]],
    ["device", [{ name: "r/dev", type: "3" }]],
    ["git directory", [{ name: "r/.git/config", content: "x" }]],
    [
      "duplicate",
      [
        { name: "r/a", content: "1" },
        { name: "r/a", content: "2" },
      ],
    ],
  ])("rejects %s entries", async (_name, files) => {
    await expect(writeSnapshot(tarGz(files), target(), signal)).rejects.toMatchObject({
      code: "UNSUPPORTED_REPO",
    });
    expect(existsSync(join(dir, "..", "escape"))).toBe(false);
  });
});

describe("SandboxGitHubAdapter persistence (S6)", () => {
  it("keeps published PRs across restarts and injects a branch conflict", async () => {
    const store = fileSandboxStore(join(dir, "sandbox.json"));
    const content = memoryStore();
    const request = await publicationRequest(content);
    const first = new SandboxGitHubAdapter({ baseSha: BASE, store });
    const receipt = await first.publish(request, signal);
    const second = new SandboxGitHubAdapter({ baseSha: BASE, store });
    expect(await second.reconcile(request, signal)).toEqual({ status: "FOUND", receipt });

    const conflicted = new SandboxGitHubAdapter({
      baseSha: BASE,
      faults: { conflictNextBranch: true },
    });
    await expect(conflicted.publish(request, signal)).rejects.toMatchObject({
      code: "BRANCH_CONFLICT",
    });
    expect(await conflicted.reconcile(request, signal)).toMatchObject({ status: "CONFLICT" });
  });
});
