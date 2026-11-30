import { PatchProofError, type RepoRef } from "@patchproof/contracts";
import { z } from "zod";
import type { GitHubClient } from "./client";

/** Authenticated access to one repository for the duration of one operation. */
export interface RepoSession {
  client: GitHubClient;
  repo: RepoRef;
  /** "/repos/{owner}/{name}" */
  base: string;
  token: string;
  signal: AbortSignal;
}

export function parseResponse<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success)
    throw new PatchProofError("INTERNAL_ERROR", `unexpected GitHub response for ${what}`);
  return parsed.data;
}

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
export const ShaObjectSchema = z.object({ sha: Sha });
export const RefSchema = z.object({ object: z.object({ sha: Sha }) });
export const CommitSchema = z.object({
  sha: Sha,
  tree: z.object({ sha: Sha }),
  parents: z.array(z.object({ sha: Sha })),
});
const TreeSchema = z.object({
  truncated: z.boolean().optional(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: Sha })),
});
export const PullSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().min(1),
  state: z.string(),
  body: z.string().nullable(),
  head: z.object({
    ref: z.string(),
    sha: Sha,
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
});
export type Pull = z.infer<typeof PullSchema>;

export async function get(session: RepoSession, path: string, accept: readonly number[] = []) {
  return session.client.request(
    "GET",
    `${session.base}${path}`,
    { token: session.token, signal: session.signal },
    accept,
  );
}

export async function post(
  session: RepoSession,
  path: string,
  body: unknown,
  accept: readonly number[] = [],
) {
  return session.client.request(
    "POST",
    `${session.base}${path}`,
    { token: session.token, signal: session.signal, body },
    accept,
  );
}

export const encodeRef = (branch: string): string =>
  branch.split("/").map(encodeURIComponent).join("/");

/** Head of a branch, or null when it does not exist. */
export async function branchSha(session: RepoSession, branch: string): Promise<string | null> {
  const response = await get(session, `/git/ref/heads/${encodeRef(branch)}`, [404]);
  return response.status === 404 ? null : parseResponse(RefSchema, response.data, "ref").object.sha;
}

export async function readCommit(session: RepoSession, sha: string) {
  return parseResponse(CommitSchema, (await get(session, `/git/commits/${sha}`)).data, "commit");
}

/** Every non-directory entry of a tree, keyed by path. */
export async function readTree(session: RepoSession, sha: string) {
  const data = parseResponse(
    TreeSchema,
    (await get(session, `/git/trees/${sha}?recursive=1`)).data,
    "tree",
  );
  if (data.truncated)
    throw new PatchProofError("UNSUPPORTED_REPO", "repository tree is too large to verify");
  return new Map(data.tree.filter((e) => e.type !== "tree").map((e) => [e.path, e]));
}
