import {
  PatchProofError,
  PublicationRequestSchema,
  throwIfAborted,
  type ContentStore,
  type PublicationReceipt,
  type PublicationRequest,
} from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import { z } from "zod";
import {
  branchSha,
  parseResponse,
  post,
  PullSchema,
  readCommit,
  readTree,
  ShaObjectSchema,
  type RepoSession,
} from "./git-objects";

/** Everything is checked before the first write: the content must be exactly what was verified. */
async function loadVerifiedContent(request: PublicationRequest, store: ContentStore) {
  const { candidate } = request;
  const refuse = (message: string): never => {
    throw new PatchProofError("PUBLICATION_FAILED", message);
  };
  if (request.branchName !== `patchproof/${request.runId}`)
    refuse("branch name does not match the run");
  if (candidate.baseSha !== request.expectedBaseSha)
    refuse("candidate was built on a different base");
  if (request.verification.candidateDigest !== candidate.digest)
    refuse("verification belongs to a different candidate");
  if (computeCandidateDigest(candidate.baseSha, candidate.edits) !== candidate.digest)
    refuse("candidate digest mismatch");
  if (new Set(candidate.edits.map((e) => e.path)).size !== candidate.edits.length)
    refuse("candidate edits a path twice");

  const files: Array<{ path: string; content: string; blobSha: string }> = [];
  for (const edit of candidate.edits) {
    const content = await store.get(edit.content.sha256);
    if (content === null) return refuse(`verified content for ${edit.path} is missing`);
    if (sha256Hex(content) !== edit.afterSha256 || gitBlobSha(content) !== edit.afterGitBlobSha) {
      return refuse(`stored content for ${edit.path} is not the verified content`);
    }
    files.push({ path: edit.path, content, blobSha: edit.afterGitBlobSha });
  }
  return files;
}

/**
 * Git Data API publication (docs/SYSTEM_DESIGN.md section 11): blobs, tree on the base tree,
 * commit whose parent is the pinned SHA, ref, draft PR, labels. The candidate is never modified.
 */
export async function publishCandidate(
  session: RepoSession,
  input: PublicationRequest,
  store: ContentStore,
): Promise<PublicationReceipt> {
  const request = PublicationRequestSchema.parse(input);
  const files = await loadVerifiedContent(request, store);
  const { repo, signal } = session;

  const assertBaseUnmoved = async () => {
    if ((await branchSha(session, repo.defaultBranch)) !== request.expectedBaseSha) {
      throw new PatchProofError("STALE_BASE", "default branch moved since the snapshot");
    }
  };
  await assertBaseUnmoved();
  if ((await branchSha(session, request.branchName)) !== null) {
    throw new PatchProofError("BRANCH_CONFLICT", `branch ${request.branchName} already exists`);
  }

  const baseCommit = await readCommit(session, request.expectedBaseSha);
  const baseTree = await readTree(session, baseCommit.tree.sha);
  const entries = files.map((file) => {
    const existing = baseTree.get(file.path);
    if (!existing || (existing.mode !== "100644" && existing.mode !== "100755")) {
      throw new PatchProofError(
        "PUBLICATION_FAILED",
        `${file.path} is not a regular file on the base commit`,
      );
    }
    return { ...file, mode: existing.mode };
  });

  const treeEntries: Array<{ path: string; mode: string; type: "blob"; sha: string }> = [];
  for (const entry of entries) {
    throwIfAborted(signal, "publish");
    const { data } = await post(session, "/git/blobs", {
      content: Buffer.from(entry.content, "utf8").toString("base64"),
      encoding: "base64",
    });
    const { sha } = parseResponse(ShaObjectSchema, data, "blob");
    treeEntries.push({ path: entry.path, mode: entry.mode, type: "blob", sha });
  }
  const tree = parseResponse(
    ShaObjectSchema,
    (await post(session, "/git/trees", { base_tree: baseCommit.tree.sha, tree: treeEntries })).data,
    "tree",
  );

  // Read the tree back: the receipt reports what GitHub stored, not what we meant to send.
  const published = await readTree(session, tree.sha);
  const edited = new Set(files.map((f) => f.path));
  const unexpected = [...new Set([...baseTree.keys(), ...published.keys()])].filter(
    (path) => !edited.has(path) && baseTree.get(path)?.sha !== published.get(path)?.sha,
  );
  if (unexpected.length > 0) {
    throw new PatchProofError(
      "TREE_MISMATCH",
      "the created tree changes files outside the candidate",
    );
  }
  const blobShas: Record<string, string> = {};
  for (const path of edited) {
    const entry = published.get(path);
    if (!entry) throw new PatchProofError("TREE_MISMATCH", `the created tree is missing ${path}`);
    blobShas[path] = entry.sha;
  }
  const mismatched = files.some((f) => blobShas[f.path] !== f.blobSha);

  const commit = parseResponse(
    ShaObjectSchema,
    (
      await post(session, "/git/commits", {
        message: `${request.title}\n\nPatchProof run ${request.runId}\nCandidate sha256:${request.candidate.digest}`,
        tree: tree.sha,
        parents: [request.expectedBaseSha],
      })
    ).data,
    "commit",
  );

  await assertBaseUnmoved();
  const ref = await post(
    session,
    "/git/refs",
    { ref: `refs/heads/${request.branchName}`, sha: commit.sha },
    [422],
  );
  if (ref.status === 422)
    throw new PatchProofError("BRANCH_CONFLICT", `branch ${request.branchName} already exists`);

  throwIfAborted(signal, "publish");
  const body = request.body.includes(request.marker)
    ? request.body
    : `${request.body}\n${request.marker}`;
  const pull = parseResponse(
    PullSchema,
    (
      await post(session, "/pulls", {
        title: mismatched ? `DO NOT MERGE: ${request.title}`.slice(0, 256) : request.title,
        head: request.branchName,
        base: repo.defaultBranch,
        body,
        draft: true,
      })
    ).data,
    "pull request",
  );

  // The PR exists now. A failed label must not turn a published result into an unknown one.
  const labels = [...request.labels, ...(mismatched ? ["do-not-merge"] : [])];
  if (labels.length > 0) {
    await post(session, `/issues/${pull.number}/labels`, { labels }).catch(() => undefined);
  }

  return {
    branchName: request.branchName,
    commitSha: commit.sha,
    treeSha: tree.sha,
    blobShas,
    prNumber: pull.number,
    prUrl: pull.html_url,
    simulated: false,
  };
}

export const PullListSchema = z.array(PullSchema);
