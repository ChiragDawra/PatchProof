import { PatchProofError } from "@patchproof/contracts";
import { z } from "zod";
import { followCursor } from "./client";
import { get, parseResponse, post, PullSchema, type RepoSession } from "./git-objects";

const CommentListSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    body: z.string().nullish(),
    user: z.object({ type: z.string() }).nullish(),
  }),
);
const MAX_PAGES = 20;

/** One comment per marker, and only on PatchProof or Dependabot pull requests. */
export async function commentOnce(
  session: RepoSession,
  prNumber: number,
  body: string,
  marker: string,
): Promise<{ commentId: number }> {
  if (!marker) throw new PatchProofError("INVALID_INPUT", "a comment marker is required");
  const pull = parseResponse(
    PullSchema,
    (await get(session, `/pulls/${prNumber}`)).data,
    "pull request",
  );
  if (!pull.head.ref.startsWith("patchproof/") && !pull.head.ref.startsWith("dependabot/")) {
    throw new PatchProofError(
      "POLICY_DENIED_GITHUB_CALL",
      "comments are limited to PatchProof and Dependabot PRs",
    );
  }

  const first = `/issues/${prNumber}/comments?per_page=100`;
  let path: string | null = first;
  for (let page = 0; path !== null && page < MAX_PAGES; page++) {
    const response: Awaited<ReturnType<typeof get>> = await get(session, path);
    const existing = parseResponse(CommentListSchema, response.data, "comments").find(
      // Only the App's own comments count, so a person quoting the marker cannot suppress ours.
      (c) => c.user?.type === "Bot" && c.body?.includes(marker),
    );
    if (existing) return { commentId: existing.id };
    path = response.next ? followCursor(first, response.next) : null;
  }

  const text = body.includes(marker) ? body : `${body}\n${marker}`;
  const created = await post(session, `/issues/${prNumber}/comments`, {
    body: text.slice(0, 65_000),
  });
  return {
    commentId: parseResponse(z.object({ id: z.number().int().positive() }), created.data, "comment")
      .id,
  };
}
