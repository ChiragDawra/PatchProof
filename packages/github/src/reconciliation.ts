import {
  isPatchProofError,
  type PublicationReceipt,
  type PublicationRequest,
  type ReconciliationResult,
} from "@patchproof/contracts";
import { followCursor } from "./client";
import {
  branchSha,
  get,
  parseResponse,
  readCommit,
  readTree,
  type Pull,
  type RepoSession,
} from "./git-objects";
import { parseMarker } from "./marker";
import { PullListSchema } from "./publication";

const MAX_PAGES = 20;
const BRANCH = /^patchproof\/[0-9a-f-]{36}$/;

async function listPulls(session: RepoSession, query: string): Promise<Pull[]> {
  const first = `/pulls?${query}&per_page=100`;
  const pulls: Pull[] = [];
  let path: string | null = first;
  for (let page = 0; path !== null; page++) {
    // An incomplete listing must never read as "no duplicate".
    if (page >= MAX_PAGES) throw new Error("too many pull requests to search");
    const response: Awaited<ReturnType<typeof get>> = await get(session, path);
    pulls.push(...parseResponse(PullListSchema, response.data, "pull list"));
    path = response.next ? followCursor(first, response.next) : null;
  }
  return pulls;
}

/** Forks can copy a marker, so only branches inside the repository itself count. */
const ownBranch = (session: RepoSession, pull: Pull): boolean =>
  pull.head.repo?.full_name.toLowerCase() ===
    `${session.repo.owner}/${session.repo.name}`.toLowerCase() && BRANCH.test(pull.head.ref);

function receiptFor(
  pull: Pull,
  treeSha: string,
  blobShas: Record<string, string>,
): PublicationReceipt {
  return {
    branchName: pull.head.ref,
    commitSha: pull.head.sha,
    treeSha,
    blobShas,
    prNumber: pull.number,
    prUrl: pull.html_url,
    simulated: false,
  };
}

export async function findOpenPr(
  session: RepoSession,
  advisoryId: string,
  packageName: string,
): Promise<PublicationReceipt | null> {
  for (const pull of await listPulls(session, "state=open")) {
    const marker = parseMarker(pull.body ?? "");
    if (
      !ownBranch(session, pull) ||
      marker?.advisoryId !== advisoryId ||
      marker.packageName !== packageName
    )
      continue;
    const commit = await readCommit(session, pull.head.sha);
    return receiptFor(pull, commit.tree.sha, {});
  }
  return null;
}

/** Read-only discovery after an uncertain write (work package S5). Never writes, never guesses. */
export async function reconcilePublication(
  session: RepoSession,
  request: PublicationRequest,
): Promise<ReconciliationResult> {
  try {
    const head = `${session.repo.owner}:${request.branchName}`;
    const pulls = await listPulls(session, `state=all&head=${encodeURIComponent(head)}`);
    const pull = pulls.find((p) => p.head.ref === request.branchName && ownBranch(session, p));
    if (!pull) {
      return (await branchSha(session, request.branchName)) === null
        ? { status: "ABSENT" }
        : {
            status: "UNKNOWN",
            detail: `branch ${request.branchName} exists but no pull request was found`,
          };
    }
    if (!(pull.body ?? "").includes(request.marker)) {
      return {
        status: "CONFLICT",
        detail: "the pull request on this branch carries a different marker",
      };
    }
    const commit = await readCommit(session, pull.head.sha);
    if (commit.parents.length !== 1 || commit.parents[0]?.sha !== request.expectedBaseSha) {
      return {
        status: "CONFLICT",
        detail: "the branch head is not a single commit on the verified base",
      };
    }
    const tree = await readTree(session, commit.tree.sha);
    const blobShas = Object.fromEntries(
      request.candidate.edits.flatMap((e) => {
        const entry = tree.get(e.path);
        return entry ? [[e.path, entry.sha]] : [];
      }),
    );
    return { status: "FOUND", receipt: receiptFor(pull, commit.tree.sha, blobShas) };
  } catch (error) {
    return {
      status: "UNKNOWN",
      detail: isPatchProofError(error)
        ? error.message.slice(0, 200)
        : "reconciliation could not complete",
    };
  }
}
