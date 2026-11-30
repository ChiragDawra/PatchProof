import { readFileSync } from "node:fs";
import {
  AlertStateSchema,
  PatchProofError,
  type AlertState,
  type ContentStore,
  type GitHubAdapter,
  type NormalizedAlert,
  type PublicationReceipt,
  type PublicationRequest,
  type ReconciliationResult,
  type RepoRef,
  type SnapshotRef,
} from "@patchproof/contracts";
import { z } from "zod";
import { AppAuth } from "./app-auth";
import { followCursor, GitHubClient, type CallRecord } from "./client";
import { commentOnce } from "./comments";
import { branchSha, get, parseResponse, type RepoSession } from "./git-objects";
import type { DeniedCall } from "./http-allowlist";
import { normalizeAlert, pollDeliveryId, repoRefFromPayload } from "./normalize-alert";
import { publishCandidate } from "./publication";
import { findOpenPr, reconcilePublication } from "./reconciliation";
import { writeSnapshot } from "./snapshot";

export interface LiveGitHubOptions {
  appId: string;
  /** PEM text, or leave empty and set privateKeyPath. */
  privateKey?: string;
  privateKeyPath?: string;
  /** "owner/name" entries from GITHUB_ALLOWED_REPOS. */
  allowedRepos: readonly string[];
  snapshotDir: string;
  /** Where the verified file contents live; publication reads them by digest. */
  contentStore: ContentStore;
  /** Wire these to GITHUB_CALL and GITHUB_CALL_DENIED audit events. */
  onCall?: (call: CallRecord) => void;
  onDenied?: (call: DeniedCall) => void;
  fetch?: typeof fetch;
}

const MAX_ALERT_PAGES = 20;

/**
 * Real GitHub App adapter (work packages S1 to S5). Requests go through GitHubClient, whose
 * allowlist refuses merge, delete and default-branch writes before any network I/O.
 * The class keeps its scaffold name; it uses fetch, not Octokit, to avoid new dependencies.
 * Without options it fails closed with CONFIG_INVALID.
 */
export class OctokitGitHubAdapter implements GitHubAdapter {
  readonly simulated = false as const;
  private readonly deps: { client: GitHubClient; auth: AppAuth; options: LiveGitHubOptions } | null;

  constructor(options?: LiveGitHubOptions) {
    if (!options) {
      this.deps = null;
      return;
    }
    const client = new GitHubClient(options);
    const privateKey = options.privateKey || readKey(options.privateKeyPath);
    this.deps = {
      client,
      options,
      auth: new AppAuth({ appId: options.appId, privateKey }, client),
    };
  }

  /** RepoRefs for every allowlisted repository (poller input). */
  async allowedRepositories(signal: AbortSignal): Promise<RepoRef[]> {
    const { auth, client, options } = this.require();
    const repos: RepoRef[] = [];
    for (const full of options.allowedRepos) {
      const [owner = "", name = ""] = full.split("/");
      const installationId = await auth.installationId(owner, name, signal);
      const token = await auth.token({ owner, name, installationId }, signal);
      const { data } = await client.request("GET", `/repos/${owner}/${name}`, { token, signal });
      repos.push(repoRefFromPayload(data, installationId));
    }
    return repos;
  }

  isAllowedRepo(owner: string, name: string): boolean {
    return this.require().client.isAllowedRepo(owner, name);
  }

  async listOpenAlerts(repo: RepoRef, signal: AbortSignal): Promise<NormalizedAlert[]> {
    const session = await this.session(repo, signal);
    const first = "/dependabot/alerts?state=open&ecosystem=npm&per_page=100";
    const alerts: NormalizedAlert[] = [];
    let path: string | null = first;
    for (let page = 0; path !== null && page < MAX_ALERT_PAGES; page++) {
      const response: Awaited<ReturnType<typeof get>> = await get(session, path);
      for (const raw of parseResponse(z.array(z.unknown()), response.data, "alert list")) {
        const id = z.object({ number: z.number(), updated_at: z.string() }).safeParse(raw);
        if (!id.success) continue;
        const normalized = normalizeAlert(raw, repo, {
          trigger: "poller",
          deliveryId: pollDeliveryId(id.data),
        });
        if (normalized.ok) alerts.push(normalized.alert);
      }
      path = response.next ? followCursor(first, response.next) : null;
    }
    return alerts;
  }

  async alertState(
    repo: RepoRef,
    externalAlertId: string,
    signal: AbortSignal,
  ): Promise<AlertState> {
    if (!/^\d+$/.test(externalAlertId))
      throw new PatchProofError("INVALID_INPUT", "alert id must be a number");
    const session = await this.session(repo, signal);
    const { data } = await get(session, `/dependabot/alerts/${externalAlertId}`);
    return parseResponse(z.object({ state: AlertStateSchema }), data, "alert").state;
  }

  async snapshot(repo: RepoRef, signal: AbortSignal): Promise<SnapshotRef> {
    const session = await this.session(repo, signal);
    const baseSha = await this.head(session);
    const archive = await session.client.download(`${session.base}/tarball/${baseSha}`, {
      token: session.token,
      signal,
    });
    return writeSnapshot(
      archive,
      { rootDir: this.require().options.snapshotDir, repoId: repo.id, baseSha },
      signal,
    );
  }

  async currentBaseSha(repo: RepoRef, signal: AbortSignal): Promise<string> {
    return this.head(await this.session(repo, signal));
  }

  async findOpenPatchProofPr(
    repo: RepoRef,
    advisoryId: string,
    pkg: string,
    signal: AbortSignal,
  ): Promise<PublicationReceipt | null> {
    return findOpenPr(await this.session(repo, signal), advisoryId, pkg);
  }

  async publish(request: PublicationRequest, signal: AbortSignal): Promise<PublicationReceipt> {
    const session = await this.session(request.repo, signal);
    return publishCandidate(session, request, this.require().options.contentStore);
  }

  async reconcile(request: PublicationRequest, signal: AbortSignal): Promise<ReconciliationResult> {
    return reconcilePublication(await this.session(request.repo, signal), request);
  }

  async comment(
    repo: RepoRef,
    prNumber: number,
    body: string,
    marker: string,
    signal: AbortSignal,
  ): Promise<{ commentId: number }> {
    return commentOnce(await this.session(repo, signal), prNumber, body, marker);
  }

  private require() {
    if (!this.deps)
      throw new PatchProofError(
        "CONFIG_INVALID",
        "the GitHub adapter has no App credentials configured",
      );
    return this.deps;
  }

  private async session(repo: RepoRef, signal: AbortSignal): Promise<RepoSession> {
    const { client, auth } = this.require();
    if (repo.mode !== "github" || !client.isAllowedRepo(repo.owner, repo.name)) {
      throw new PatchProofError(
        "UNSUPPORTED_REPO",
        `${repo.owner}/${repo.name} is not an allowlisted repository`,
      );
    }
    return {
      client,
      repo,
      signal,
      base: `/repos/${repo.owner}/${repo.name}`,
      token: await auth.token(repo, signal),
    };
  }

  private async head(session: RepoSession): Promise<string> {
    const sha = await branchSha(session, session.repo.defaultBranch);
    if (!sha) throw new PatchProofError("NOT_FOUND", "default branch not found");
    return sha;
  }
}

function readKey(path: string | undefined): string {
  if (!path) throw new PatchProofError("CONFIG_INVALID", "GITHUB_PRIVATE_KEY_PATH is not set");
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new PatchProofError("CONFIG_INVALID", "GitHub App private key file could not be read");
  }
}
