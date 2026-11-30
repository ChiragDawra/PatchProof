import { describe, expect, it, vi } from "vitest";
import { GitHubClient } from "../src";
import { RUN_ID } from "./fake-github";

const signal = new AbortController().signal;
const R = "/repos/octo/demo";

describe("T41 HTTP allowlist", () => {
  const denied: Array<[string, "GET" | "POST" | "PUT" | "PATCH" | "DELETE", string, unknown?]> = [
    ["merge a PR", "PUT", `${R}/pulls/1/merge`],
    ["merge branches", "POST", `${R}/merges`, { base: "main", head: "x" }],
    ["delete a branch", "DELETE", `${R}/git/refs/heads/patchproof/${RUN_ID}`],
    ["move the default branch", "PATCH", `${R}/git/refs/heads/main`, { sha: "a" }],
    [
      "force update",
      "PATCH",
      `${R}/git/refs/heads/patchproof/${RUN_ID}`,
      { sha: "a", force: true },
    ],
    ["create a non-PatchProof ref", "POST", `${R}/git/refs`, { ref: "refs/heads/main", sha: "a" }],
    ["create a tag", "POST", `${R}/git/refs`, { ref: "refs/tags/v1", sha: "a" }],
    ["write contents", "PUT", `${R}/contents/package.json`],
    ["open a non-draft PR", "POST", `${R}/pulls`, { head: `patchproof/${RUN_ID}`, draft: false }],
    ["open a PR from another head", "POST", `${R}/pulls`, { head: "feature", draft: true }],
    ["approve a PR", "POST", `${R}/pulls/1/reviews`, { event: "APPROVE" }],
    ["add an arbitrary label", "POST", `${R}/issues/1/labels`, { labels: ["automerge"] }],
    ["another repository", "GET", "/repos/other/repo"],
    ["path traversal", "GET", `${R}/git/ref/heads/../../../../other/repo`],
    ["encoded traversal", "GET", `${R}/git/ref/heads/%2e%2e/x`],
    ["another host", "GET", "//evil.example/repos/octo/demo"],
    ["graphql", "POST", "/graphql", { query: "mutation" }],
  ];

  it.each(denied)("refuses to %s before any network I/O", async (_name, method, path, body) => {
    const fetch = vi.fn();
    const onDenied = vi.fn();
    const client = new GitHubClient({ allowedRepos: ["octo/demo"], fetch, onDenied });
    await expect(client.request(method, path, { token: "t", body, signal })).rejects.toMatchObject({
      code: "POLICY_DENIED_GITHUB_CALL",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(onDenied).toHaveBeenCalledWith(expect.objectContaining({ method }));
  });

  it("allows creating a PatchProof ref and records the call without the token", async () => {
    const onCall = vi.fn();
    const client = new GitHubClient({
      allowedRepos: ["Octo/Demo"],
      fetch: async () => new Response("{}", { status: 201 }),
      onCall,
    });
    await client.request("POST", `${R}/git/refs`, {
      token: "ghs_secret",
      body: { ref: `refs/heads/patchproof/${RUN_ID}`, sha: "a" },
      signal,
    });
    expect(JSON.stringify(onCall.mock.calls)).not.toContain("ghs_secret");
  });

  it("maps failures: lost write is unknown, rate limit is labelled, abort is cancelled", async () => {
    const lost = new GitHubClient({
      allowedRepos: ["octo/demo"],
      fetch: async () => {
        throw new TypeError("reset");
      },
    });
    await expect(
      lost.request("POST", `${R}/git/blobs`, { token: "t", body: {}, signal }),
    ).rejects.toMatchObject({
      code: "PUBLICATION_UNKNOWN",
    });
    const limited = new GitHubClient({
      allowedRepos: ["octo/demo"],
      fetch: async () =>
        new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    });
    await expect(limited.request("GET", R, { token: "t", signal })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      limited.request("GET", R, { token: "t", signal: controller.signal }),
    ).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  it("will not follow a tarball redirect to another host", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }),
    );
    const client = new GitHubClient({ allowedRepos: ["octo/demo"], fetch });
    await expect(
      client.download(`${R}/tarball/${"a".repeat(40)}`, { token: "t", signal }),
    ).rejects.toMatchObject({
      code: "POLICY_DENIED_GITHUB_CALL",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
