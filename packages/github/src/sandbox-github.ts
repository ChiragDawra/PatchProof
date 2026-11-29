import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, PatchProofError, throwIfAborted } from "@patchproof/contracts";
import type {
  AlertState,
  GitHubAdapter,
  NormalizedAlert,
  PublicationReceipt,
  PublicationRequest,
  ReconciliationResult,
  RepoRef,
  SnapshotRef,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { parseMarker } from "./marker";

export interface SandboxGitHubFaults {
  /** The default branch moves right after the next snapshot (stale-base fixture). */
  moveBaseAfterSnapshot?: boolean;
  /** The next publish stores the PR but "loses" the response (uncertain-publication fixture). */
  dropNextPublishResponse?: boolean;
  /** Someone else's branch already occupies the next publish's branch name. */
  conflictNextBranch?: boolean;
}

export interface SandboxGitHubOptions {
  baseSha: string;
  alerts?: NormalizedAlert[];
  faults?: SandboxGitHubFaults;
  /** Persists PRs, comments and the head across restarts. Defaults to memory only. */
  store?: SandboxGitHubStore;
}

export interface SandboxState {
  headSha: string;
  nextPrNumber: number;
  nextCommentId: number;
  prs: Array<[string, StoredPr]>;
  comments: Array<[string, number]>;
}

export interface SandboxGitHubStore {
  load(): SandboxState | null;
  save(state: SandboxState): void;
}

/** JSON file store with atomic replace. */
export function fileSandboxStore(path: string): SandboxGitHubStore {
  return {
    load: () =>
      existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as SandboxState) : null,
    save: (state) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify(state));
      renameSync(`${path}.tmp`, path);
    },
  };
}

interface StoredPr {
  repoId: string;
  marker: string;
  open: boolean;
  receipt: PublicationReceipt;
}

/**
 * Simulated GitHub with fault injection (work package S6). State is in memory unless a store is
 * given. Every receipt has simulated: true.
 */
export class SandboxGitHubAdapter implements GitHubAdapter {
  readonly simulated = true as const;
  private headSha: string;
  private readonly faults: SandboxGitHubFaults;
  private readonly alerts = new Map<string, { alert: NormalizedAlert; state: AlertState }>();
  private readonly prs = new Map<string, StoredPr>();
  private readonly comments = new Map<string, number>();
  private nextPrNumber = 1;
  private nextCommentId = 1;
  private readonly store: SandboxGitHubStore | undefined;

  constructor(options: SandboxGitHubOptions) {
    this.headSha = options.baseSha;
    this.store = options.store;
    const saved = this.store?.load();
    if (saved) {
      this.headSha = saved.headSha;
      this.nextPrNumber = saved.nextPrNumber;
      this.nextCommentId = saved.nextCommentId;
      for (const [branch, pr] of saved.prs) this.prs.set(branch, pr);
      for (const [marker, id] of saved.comments) this.comments.set(marker, id);
    }
    this.faults = { ...options.faults };
    for (const alert of options.alerts ?? []) {
      this.alerts.set(alertKey(alert.repo.id, alert.externalAlertId), { alert, state: "open" });
    }
  }

  /** Test helper: simulate a push to the default branch. */
  advanceBase(newSha: string): void {
    this.headSha = newSha;
    this.persist();
  }

  /** Test helper: simulate an alert being dismissed or fixed. */
  setAlertState(repoId: string, externalAlertId: string, state: AlertState): void {
    const entry = this.alerts.get(alertKey(repoId, externalAlertId));
    if (entry) entry.state = state;
  }

  async listOpenAlerts(repo: RepoRef, signal: AbortSignal): Promise<NormalizedAlert[]> {
    throwIfAborted(signal, "list alerts");
    return [...this.alerts.values()]
      .filter((e) => e.alert.repo.id === repo.id && e.state === "open")
      .map((e) => e.alert);
  }

  async alertState(
    repo: RepoRef,
    externalAlertId: string,
    signal: AbortSignal,
  ): Promise<AlertState> {
    throwIfAborted(signal, "alert state");
    const entry = this.alerts.get(alertKey(repo.id, externalAlertId));
    if (!entry) throw new PatchProofError("NOT_FOUND", `unknown alert ${externalAlertId}`);
    return entry.state;
  }

  async snapshot(repo: RepoRef, signal: AbortSignal): Promise<SnapshotRef> {
    throwIfAborted(signal, "snapshot");
    const baseSha = this.headSha;
    if (this.faults.moveBaseAfterSnapshot) {
      this.faults.moveBaseAfterSnapshot = false;
      this.headSha = fakeGitSha(`moved:${baseSha}`);
      this.persist();
    }
    return {
      repoId: repo.id,
      baseSha,
      snapshotId: `sandbox-${baseSha.slice(0, 12)}`,
      sha256: sha256Hex(`sandbox-snapshot:${repo.id}:${baseSha}`),
    };
  }

  async currentBaseSha(_repo: RepoRef, signal: AbortSignal): Promise<string> {
    throwIfAborted(signal, "current base sha");
    return this.headSha;
  }

  async findOpenPatchProofPr(
    repo: RepoRef,
    advisoryId: string,
    pkg: string,
    signal: AbortSignal,
  ): Promise<PublicationReceipt | null> {
    throwIfAborted(signal, "find open PR");
    for (const pr of this.prs.values()) {
      const marker = parseMarker(pr.marker);
      if (
        pr.open &&
        pr.repoId === repo.id &&
        marker?.advisoryId === advisoryId &&
        marker.packageName === pkg
      ) {
        return pr.receipt;
      }
    }
    return null;
  }

  async publish(request: PublicationRequest, signal: AbortSignal): Promise<PublicationReceipt> {
    throwIfAborted(signal, "publish");
    if (this.headSha !== request.expectedBaseSha) {
      throw new PatchProofError("STALE_BASE", "default branch moved since the snapshot");
    }
    if (this.faults.conflictNextBranch) {
      this.faults.conflictNextBranch = false;
      this.prs.set(request.branchName, {
        repoId: request.repo.id,
        marker: "<!-- someone-else -->",
        open: false,
        receipt: {
          branchName: request.branchName,
          commitSha: fakeGitSha("other"),
          treeSha: fakeGitSha("other-tree"),
          blobShas: {},
          prNumber: this.nextPrNumber++,
          prUrl: "sandbox://github/conflict",
          simulated: true,
        },
      });
    }
    if (this.prs.has(request.branchName)) {
      throw new PatchProofError("BRANCH_CONFLICT", `branch ${request.branchName} already exists`);
    }
    const blobShas = Object.fromEntries(
      request.candidate.edits.map((e) => [e.path, e.afterGitBlobSha]),
    );
    const treeSha = fakeGitSha(`tree:${request.expectedBaseSha}:${canonicalJson(blobShas)}`);
    const prNumber = this.nextPrNumber++;
    const receipt: PublicationReceipt = {
      branchName: request.branchName,
      commitSha: fakeGitSha(`commit:${treeSha}:${request.runId}`),
      treeSha,
      blobShas,
      prNumber,
      prUrl: `sandbox://github/${request.repo.owner}/${request.repo.name}/pull/${prNumber}`,
      simulated: true,
    };
    this.prs.set(request.branchName, {
      repoId: request.repo.id,
      marker: request.marker,
      open: true,
      receipt,
    });
    this.persist();
    if (this.faults.dropNextPublishResponse) {
      this.faults.dropNextPublishResponse = false;
      throw new PatchProofError("PUBLICATION_UNKNOWN", "simulated lost publish response");
    }
    return receipt;
  }

  async reconcile(request: PublicationRequest, signal: AbortSignal): Promise<ReconciliationResult> {
    throwIfAborted(signal, "reconcile");
    const pr = this.prs.get(request.branchName);
    if (!pr) return { status: "ABSENT" };
    if (pr.marker !== request.marker) {
      return { status: "CONFLICT", detail: "branch exists with a different marker" };
    }
    return { status: "FOUND", receipt: pr.receipt };
  }

  async comment(
    _repo: RepoRef,
    _prNumber: number,
    _body: string,
    marker: string,
    signal: AbortSignal,
  ): Promise<{ commentId: number }> {
    throwIfAborted(signal, "comment");
    const existing = this.comments.get(marker);
    if (existing !== undefined) return { commentId: existing };
    const commentId = this.nextCommentId++;
    this.comments.set(marker, commentId);
    this.persist();
    return { commentId };
  }

  private persist(): void {
    this.store?.save({
      headSha: this.headSha,
      nextPrNumber: this.nextPrNumber,
      nextCommentId: this.nextCommentId,
      prs: [...this.prs],
      comments: [...this.comments],
    });
  }
}

function alertKey(repoId: string, externalAlertId: string): string {
  return `${repoId}:${externalAlertId}`;
}

function fakeGitSha(seed: string): string {
  return sha256Hex(seed).slice(0, 40);
}
