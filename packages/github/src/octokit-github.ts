import { notImplemented } from "@patchproof/contracts";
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

/**
 * Real GitHub App adapter with the HTTP allowlist hook (merge, delete and default-branch writes
 * are refused in code). Owner: Shivraj (work packages S1 to S5). Placeholder until implemented.
 */
export class OctokitGitHubAdapter implements GitHubAdapter {
  readonly simulated = false as const;

  async listOpenAlerts(_repo: RepoRef, _signal: AbortSignal): Promise<NormalizedAlert[]> {
    return notImplemented("OctokitGitHubAdapter.listOpenAlerts (work package S2)");
  }

  async alertState(_repo: RepoRef, _id: string, _signal: AbortSignal): Promise<AlertState> {
    return notImplemented("OctokitGitHubAdapter.alertState (work package S3)");
  }

  async snapshot(_repo: RepoRef, _signal: AbortSignal): Promise<SnapshotRef> {
    return notImplemented("OctokitGitHubAdapter.snapshot (work package S3)");
  }

  async currentBaseSha(_repo: RepoRef, _signal: AbortSignal): Promise<string> {
    return notImplemented("OctokitGitHubAdapter.currentBaseSha (work package S3)");
  }

  async findOpenPatchProofPr(
    _repo: RepoRef,
    _advisoryId: string,
    _pkg: string,
    _signal: AbortSignal,
  ): Promise<PublicationReceipt | null> {
    return notImplemented("OctokitGitHubAdapter.findOpenPatchProofPr (work package S3)");
  }

  async publish(_request: PublicationRequest, _signal: AbortSignal): Promise<PublicationReceipt> {
    return notImplemented("OctokitGitHubAdapter.publish (work package S4)");
  }

  async reconcile(_request: PublicationRequest, _signal: AbortSignal): Promise<ReconciliationResult> {
    return notImplemented("OctokitGitHubAdapter.reconcile (work package S5)");
  }

  async comment(
    _repo: RepoRef,
    _prNumber: number,
    _body: string,
    _marker: string,
    _signal: AbortSignal,
  ): Promise<{ commentId: number }> {
    return notImplemented("OctokitGitHubAdapter.comment (work package S5)");
  }
}
