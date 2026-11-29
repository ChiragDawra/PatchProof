import {
  PatchProofError,
  PublicationRequestSchema,
  RepoRefSchema,
  SnapshotRefSchema,
  throwIfAborted,
} from "@patchproof/contracts";
import type {
  AlertState,
  ContentStore,
  GitHubAdapter,
  NormalizedAlert,
  PublicationReceipt,
  PublicationRequest,
  ReconciliationResult,
  RepoRef,
  SnapshotRef,
} from "@patchproof/contracts";
import {
  gitBlobSha,
  sha256Hex,
} from "@patchproof/contracts/hash";
import { parseMarker } from "./marker";

const API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "PatchProof/3.0";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 10;

type JsonObject = Record<string, unknown>;

export interface GitHubTokenProvider {
  getInstallationToken(
    installationId: string,
    signal: AbortSignal,
  ): Promise<string>;
}

export interface OctokitGitHubAdapterOptions {
  tokenProvider: GitHubTokenProvider;
  contentStore: ContentStore;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  userAgent?: string;
}

interface GitHubResponse<T> {
  data: T;
  response: Response;
}

interface GitHubRepository {
  id: number;
  default_branch: string;
  full_name: string;
}

interface GitHubDependabotAlert {
  number: number;
  state: string;
  html_url?: string;
  updated_at?: string;
  security_advisory?: {
    ghsa_id?: string | null;
    cve_id?: string | null;
    summary?: string | null;
    severity?: string | null;
    identifiers?: Array<{ type?: string; value?: string }>;
  };
  security_vulnerability?: {
    package?: {
      name?: string;
      ecosystem?: string;
    };
    vulnerable_version_range?: string;
    first_patched_version?: {
      identifier?: string;
    } | null;
    severity?: string;
  };
  dependency?: {
    package?: {
      name?: string;
      ecosystem?: string;
    };
  };
}

interface GitHubPullRequest {
  number: number;
  state: string;
  draft: boolean;
  html_url: string;
  body: string | null;
  head: {
    ref: string;
    sha: string;
  };
}

interface GitHubCommit {
  sha: string;
  tree: {
    sha: string;
  };
}

interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

interface GitHubTree {
  sha: string;
  tree: GitHubTreeEntry[];
  truncated?: boolean;
}

interface GitHubIssueComment {
  id: number;
  body: string | null;
}

interface GitHubBlob {
  sha: string;
  size: number;
}

interface GitHubCreatedPullRequest {
  number: number;
  html_url: string;
  draft: boolean;
  head: {
    ref: string;
    sha: string;
  };
}

interface GitHubCreatedCommit {
  sha: string;
  tree: {
    sha: string;
  };
}

interface GitHubCreatedTree {
  sha: string;
  tree: GitHubTreeEntry[];
}

interface GitHubCreatedRef {
  ref: string;
  object: {
    sha: string;
  };
}

interface GitHubLabel {
  name: string;
}

interface GitHubErrorBody {
  message?: string;
  errors?: unknown;
  documentation_url?: string;
}

interface RequestOptions {
  installationId: string;
  method?: "GET" | "POST";
  body?: unknown;
  signal: AbortSignal;
  allowNotFound?: boolean;
}

const ALERT_STATES = new Set<AlertState>([
  "open",
  "dismissed",
  "fixed",
  "auto_dismissed",
]);

const SEVERITY_MAP: Record<string, NormalizedAlert["severity"]> = {
  low: "LOW",
  moderate: "MEDIUM",
  medium: "MEDIUM",
  high: "HIGH",
  critical: "CRITICAL",
};

const SAFE_LABEL = /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,49}$/;
const SHA40 = /^[a-f0-9]{40}$/;

const REQUIRED_CANDIDATE_GATES = [
  "PATCH_POLICY",
  "CANDIDATE_DIGEST_MATCH",
  "PROTECTED_FILES_UNCHANGED",
  "LOCKFILE_SCOPE",
  "CANDIDATE_INSTALL",
  "CANDIDATE_TESTS",
  "TEST_SET_PRESERVED",
  "TARGET_REMOVED",
  "NO_NEW_KNOWN_VULNERABILITIES",
] as const;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown, description: string): JsonObject {
  if (!isObject(value)) {
    throw new PatchProofError(
      "INTERNAL_ERROR",
      `GitHub returned an invalid ${description} response`,
    );
  }
  return value;
}

function validateSha(value: string, description: string): string {
  if (!SHA40.test(value)) {
    throw new PatchProofError("INVALID_INPUT", `${description} must be a Git SHA`);
  }
  return value;
}

function requireInstallationId(repo: RepoRef): string {
  const parsed = RepoRefSchema.safeParse(repo);

  if (!parsed.success) {
    throw new PatchProofError("INVALID_INPUT", "Invalid repository reference");
  }

  if (repo.mode !== "github") {
    throw new PatchProofError(
      "INVALID_INPUT",
      "The live GitHub adapter cannot operate on a sandbox repository",
    );
  }

  if (!/^[A-Za-z0-9_.-]+$/.test(repo.owner) || !/^[A-Za-z0-9_.-]+$/.test(repo.name)) {
    throw new PatchProofError("INVALID_INPUT", "Invalid GitHub repository owner or name");
  }

  if (!repo.installationId || repo.installationId.length > 128) {
    throw new PatchProofError(
      "CONFIG_INVALID",
      "A GitHub App installation ID is required",
    );
  }

  if (repo.providerRepoId.startsWith("fixture:")) {
    throw new PatchProofError(
      "INVALID_INPUT",
      "Fixture repositories cannot be accessed by the live GitHub adapter",
    );
  }

  return repo.installationId;
}

function repositoryPath(repo: RepoRef): string {
  return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
}

function mapAlertState(value: string): AlertState {
  if (ALERT_STATES.has(value as AlertState)) {
    return value as AlertState;
  }
  throw new PatchProofError(
    "INTERNAL_ERROR",
    `GitHub returned an unsupported Dependabot alert state: ${value}`,
  );
}

function mapSeverity(value: string | undefined): NormalizedAlert["severity"] {
  if (!value) return "UNKNOWN";
  return SEVERITY_MAP[value.toLowerCase()] ?? "UNKNOWN";
}

function normalizeDependabotAlert(
  raw: GitHubDependabotAlert,
  repo: RepoRef,
): NormalizedAlert {
  if (!Number.isSafeInteger(raw.number) || raw.number <= 0) {
    throw new PatchProofError("INVALID_ALERT", "Dependabot returned an invalid alert number");
  }

  const advisory = raw.security_advisory;
  const vulnerability = raw.security_vulnerability;
  const dependencyPackage = vulnerability?.package ?? raw.dependency?.package;
  const packageName = dependencyPackage?.name;
  const ecosystem = dependencyPackage?.ecosystem;

  if (
    typeof packageName !== "string" ||
    packageName.length === 0 ||
    ecosystem?.toLowerCase() !== "npm"
  ) {
    throw new PatchProofError(
      "INVALID_ALERT",
      `Dependabot alert ${raw.number} is not a supported npm alert`,
    );
  }

  const advisoryId = advisory?.ghsa_id ?? advisory?.cve_id;

  if (typeof advisoryId !== "string" || advisoryId.length === 0) {
    throw new PatchProofError(
      "INVALID_ALERT",
      `Dependabot alert ${raw.number} has no supported advisory identifier`,
    );
  }

  const aliases = new Set<string>();
  if (advisory?.ghsa_id) aliases.add(advisory.ghsa_id);
  if (advisory?.cve_id) aliases.add(advisory.cve_id);

  for (const identifier of advisory?.identifiers ?? []) {
    if (
      typeof identifier.value === "string" &&
      identifier.value.length > 0 &&
      identifier.value.length <= 128
    ) {
      aliases.add(identifier.value);
    }
  }

  const vulnerableRange = vulnerability?.vulnerable_version_range;
  if (typeof vulnerableRange !== "string" || vulnerableRange.length === 0) {
    throw new PatchProofError(
      "INVALID_ALERT",
      `Dependabot alert ${raw.number} has no vulnerable version range`,
    );
  }

  const firstPatchedVersion =
    vulnerability?.first_patched_version?.identifier ?? null;

  return {
    schemaVersion: 2,
    trigger: "poller",
    deliveryId: `poll:${raw.number}:${raw.updated_at ?? "unknown"}`,
    externalAlertId: String(raw.number),
    repo,
    advisoryId,
    aliases: [...aliases].filter((alias) => alias !== advisoryId),
    packageName,
    ecosystem: "npm",
    vulnerableRange,
    firstPatchedVersion,
    severity: mapSeverity(vulnerability?.severity ?? advisory?.severity ?? undefined),
    synthetic: false,
  };
}

function ensureAllowedLabel(label: string): void {
  if (!SAFE_LABEL.test(label)) {
    throw new PatchProofError(
      "INVALID_INPUT",
      `Invalid GitHub label: ${label.slice(0, 50)}`,
    );
  }
}

function isRateLimited(response: Response, body: GitHubErrorBody): boolean {
  return (
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        body.message?.toLowerCase().includes("rate limit") === true))
  );
}

function statusToErrorCode(status: number): ConstructorParameters<typeof PatchProofError>[0] {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 422) return "INVALID_INPUT";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "PUBLICATION_UNKNOWN";
  return "INTERNAL_ERROR";
}

function parseGitHubErrorBody(value: unknown): GitHubErrorBody {
  if (!isObject(value)) return {};
  return {
    message: typeof value.message === "string" ? value.message : undefined,
    errors: value.errors,
    documentation_url:
      typeof value.documentation_url === "string"
        ? value.documentation_url
        : undefined,
  };
}

function compareBlobMaps(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): boolean {
  const expectedPaths = Object.keys(expected).sort();
  const actualPaths = Object.keys(actual).sort();

  if (expectedPaths.length !== actualPaths.length) return false;

  return expectedPaths.every(
    (path, index) =>
      path === actualPaths[index] && expected[path] === actual[path],
  );
}

function parsePrMarker(body: string | null): ReturnType<typeof parseMarker> {
  return typeof body === "string" ? parseMarker(body) : null;
}

export class OctokitGitHubAdapter implements GitHubAdapter {
  readonly simulated = false as const;

  private readonly tokenProvider: GitHubTokenProvider;
  private readonly contentStore: ContentStore;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly userAgent: string;

  constructor(options: OctokitGitHubAdapterOptions) {
    if (!options.tokenProvider || !options.contentStore) {
      throw new PatchProofError(
        "CONFIG_INVALID",
        "GitHub token provider and content store are required",
      );
    }

    this.tokenProvider = options.tokenProvider;
    this.contentStore = options.contentStore;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.userAgent = options.userAgent ?? USER_AGENT;

    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1000 || this.timeoutMs > 120_000) {
      throw new PatchProofError("CONFIG_INVALID", "GitHub timeout must be 1–120 seconds");
    }
  }

  async listOpenAlerts(
    repo: RepoRef,
    signal: AbortSignal,
  ): Promise<NormalizedAlert[]> {
    const installationId = requireInstallationId(repo);
    const alerts: NormalizedAlert[] = [];

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      throwIfAborted(signal, "list Dependabot alerts");

      const response = await this.request<unknown>(
        `${repositoryPath(repo)}/dependabot/alerts?state=open&per_page=100&page=${page}`,
        { installationId, signal },
      );

      if (!Array.isArray(response.data)) {
        throw new PatchProofError(
          "INTERNAL_ERROR",
          "GitHub returned an invalid Dependabot alerts collection",
        );
      }

      for (const item of response.data) {
        throwIfAborted(signal, "normalize Dependabot alerts");
        const alert = item as GitHubDependabotAlert;

        try {
          if (mapAlertState(alert.state) !== "open") continue;
          alerts.push(normalizeDependabotAlert(alert, repo));
        } catch (error) {
          if (
            error instanceof PatchProofError &&
            error.code === "INVALID_ALERT"
          ) {
            continue;
          }
          throw error;
        }
      }

      if (response.data.length < 100) return alerts;
    }

    throw new PatchProofError(
      "RATE_LIMITED",
      `Dependabot alert pagination exceeded ${MAX_PAGES} pages`,
    );
  }

  async alertState(
    repo: RepoRef,
    externalAlertId: string,
    signal: AbortSignal,
  ): Promise<AlertState> {
    const installationId = requireInstallationId(repo);

    if (!/^[1-9][0-9]{0,14}$/.test(externalAlertId)) {
      throw new PatchProofError("INVALID_INPUT", "Invalid Dependabot alert number");
    }

    const response = await this.request<unknown>(
      `${repositoryPath(repo)}/dependabot/alerts/${externalAlertId}`,
      { installationId, signal },
    );

    const body = asObject(response.data, "Dependabot alert");
    if (typeof body.state !== "string") {
      throw new PatchProofError(
        "INTERNAL_ERROR",
        "GitHub alert response did not contain a state",
      );
    }

    return mapAlertState(body.state);
  }

  async snapshot(
    repo: RepoRef,
    signal: AbortSignal,
  ): Promise<SnapshotRef> {
    const installationId = requireInstallationId(repo);
    const baseSha = await this.currentBaseSha(repo, signal);
    const archivePath =
      `${repositoryPath(repo)}/tarball/${encodeURIComponent(baseSha)}`;

    const response = await this.request<ArrayBuffer>(archivePath, {
      installationId,
      signal,
      responseType: "arrayBuffer",
    });

    const bytes = new Uint8Array(response.data);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new PatchProofError(
        "INVALID_INPUT",
        "Repository snapshot archive is empty or exceeds the size limit",
      );
    }

    const snapshot: SnapshotRef = {
      repoId: repo.id,
      baseSha,
      snapshotId: `github-tarball:${repo.owner}/${repo.name}@${baseSha}`,
      sha256: sha256Hex(bytes),
    };

    return SnapshotRefSchema.parse(snapshot);
  }

  async currentBaseSha(
    repo: RepoRef,
    signal: AbortSignal,
  ): Promise<string> {
    const installationId = requireInstallationId(repo);

    const response = await this.request<GitHubRepository>(
      repositoryPath(repo),
      { installationId, signal },
    );

    const data = asObject(response.data, "repository");
    if (
      typeof data.default_branch !== "string" ||
      data.default_branch !== repo.defaultBranch
    ) {
      throw new PatchProofError(
        "CONFLICT",
        "The configured default branch no longer matches GitHub",
      );
    }

    const branch = await this.request<unknown>(
      `${repositoryPath(repo)}/git/ref/heads/${encodeURIComponent(repo.defaultBranch)}`,
      { installationId, signal },
    );

    const ref = asObject(branch.data, "default branch ref");
    const object = asObject(ref.object, "default branch object");
    if (typeof object.sha !== "string") {
      throw new PatchProofError(
        "INTERNAL_ERROR",
        "GitHub did not return a default branch SHA",
      );
    }

    return validateSha(object.sha, "Default branch SHA");
  }

  async findOpenPatchProofPr(
    repo: RepoRef,
    advisoryId: string,
    pkg: string,
    signal: AbortSignal,
  ): Promise<PublicationReceipt | null> {
    const installationId = requireInstallationId(repo);

    if (!advisoryId || advisoryId.length > 128 || !pkg || pkg.length > 214) {
      throw new PatchProofError("INVALID_INPUT", "Invalid duplicate PR lookup key");
    }

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      throwIfAborted(signal, "find duplicate PatchProof PR");

      const response = await this.request<unknown>(
        `${repositoryPath(repo)}/pulls?state=open&per_page=100&page=${page}`,
        { installationId, signal },
      );

      if (!Array.isArray(response.data)) {
        throw new PatchProofError(
          "INTERNAL_ERROR",
          "GitHub returned an invalid pull request collection",
        );
      }

      for (const value of response.data) {
        const pr = value as GitHubPullRequest;
        const marker = parsePrMarker(pr.body);

        if (
          pr.state === "open" &&
          marker?.advisoryId === advisoryId &&
          marker.packageName === pkg
        ) {
          return this.receiptFromPullRequest(repo, pr, installationId, signal);
        }
      }

      if (response.data.length < 100) return null;
    }

    throw new PatchProofError(
      "RATE_LIMITED",
      `Pull request pagination exceeded ${MAX_PAGES} pages`,
    );
  }

  async publish(
    untrustedRequest: PublicationRequest,
    signal: AbortSignal,
  ): Promise<PublicationReceipt> {
    const parsed = PublicationRequestSchema.safeParse(untrustedRequest);

    if (!parsed.success) {
      throw new PatchProofError(
        "INVALID_INPUT",
        "Publication request failed contract validation",
        { issues: parsed.error.issues.map((issue) => issue.path.join(".")) },
      );
    }

    const request = parsed.data;
    const repo = request.repo;
    const installationId = requireInstallationId(repo);

    if (request.candidate.baseSha !== request.expectedBaseSha) {
      throw new PatchProofError(
        "STALE_BASE",
        "Candidate base SHA does not match the publication base SHA",
      );
    }

    validateSha(request.expectedBaseSha, "Expected base SHA");

    if (request.verification.baseSha !== request.expectedBaseSha) {
      throw new PatchProofError(
        "STALE_BASE",
        "Verification report was produced against a different base SHA",
      );
    }

    if (request.verification.env.executor !== "docker_worker") {
      throw new PatchProofError(
        "PUBLICATION_FAILED",
        "Smoke verification cannot authorize a live GitHub publication",
      );
    }

    this.assertVerificationPassed(request);

    const marker = parseMarker(request.marker);

    if (
      !marker ||
      marker.runId !== request.runId ||
      marker.digest !== request.candidate.digest ||
      marker.packageName !== request.candidate.targetPackage
    ) {
      throw new PatchProofError(
        "INVALID_INPUT",
        "Publication marker does not match the verified candidate",
      );
    }

    const currentHead = await this.currentBaseSha(repo, signal);

    if (currentHead !== request.expectedBaseSha) {
      throw new PatchProofError(
        "STALE_BASE",
        "Default branch moved after verification; refusing publication",
      );
    }

    const alertNumber = this.optionalAlertNumberFromRequest(request);
    if (alertNumber) {
      const state = await this.alertState(repo, alertNumber, signal);
      if (state !== "open") {
        throw new PatchProofError(
          "ALERT_CLOSED",
          "Dependabot alert is no longer open",
        );
      }
    }

    const duplicate = await this.findOpenPatchProofPr(
      repo,
      marker.advisoryId,
      marker.packageName,
      signal,
    );

    if (duplicate) {
      throw new PatchProofError(
        "DUPLICATE_OPEN_PR",
        `An open PatchProof PR already exists: ${duplicate.prUrl}`,
      );
    }

    const existingRef = await this.request<unknown>(
      `${repositoryPath(repo)}/git/ref/heads/${encodeURIComponent(request.branchName)}`,
      { installationId, signal, allowNotFound: true },
    );

    if (existingRef.data !== null) {
      throw new PatchProofError(
        "BRANCH_CONFLICT",
        `Publication branch ${request.branchName} already exists`,
      );
    }

    const baseCommitResponse = await this.request<GitHubCommit>(
      `${repositoryPath(repo)}/git/commits/${request.expectedBaseSha}`,
      { installationId, signal },
    );

    const baseCommit = baseCommitResponse.data;
    const treeEntries: Array<{
      path: string;
      mode: "100644" | "100755";
      type: "blob";
      sha: string;
    }> = [];

    const expectedBlobShas: Record<string, string> = {};

    for (const edit of request.candidate.edits) {
      throwIfAborted(signal, "prepare GitHub publication");

      const content = await this.contentStore.get(edit.content.sha256);

      if (content === null) {
        throw new PatchProofError(
          "NOT_FOUND",
          `Verified content is missing for ${edit.path}`,
        );
      }

      const contentBytes = Buffer.from(content, "utf8");
      const actualSha256 = sha256Hex(contentBytes);
      const actualGitBlobSha = gitBlobSha(contentBytes);

      if (
        actualSha256 !== edit.afterSha256 ||
        actualSha256 !== edit.content.sha256 ||
        actualGitBlobSha !== edit.afterGitBlobSha
      ) {
        throw new PatchProofError(
          "TREE_MISMATCH",
          `Content-address verification failed for ${edit.path}`,
        );
      }

      const blobResponse = await this.request<GitHubBlob>(
        `${repositoryPath(repo)}/git/blobs`,
        {
          installationId,
          method: "POST",
          signal,
          body: {
            content,
            encoding: "utf-8",
          },
        },
      );

      if (blobResponse.data.sha !== edit.afterGitBlobSha) {
        throw new PatchProofError(
          "TREE_MISMATCH",
          `GitHub computed a different blob SHA for ${edit.path}`,
        );
      }

      expectedBlobShas[edit.path] = edit.afterGitBlobSha;

      treeEntries.push({
        path: edit.path,
        mode: "100644",
        type: "blob",
        sha: blobResponse.data.sha,
      });
    }

    throwIfAborted(signal, "create Git tree");

    const treeResponse = await this.request<GitHubCreatedTree>(
      `${repositoryPath(repo)}/git/trees`,
      {
        installationId,
        method: "POST",
        signal,
        body: {
          base_tree: baseCommit.tree.sha,
          tree: treeEntries,
        },
      },
    );

    const commitResponse = await this.request<GitHubCreatedCommit>(
      `${repositoryPath(repo)}/git/commits`,
      {
        installationId,
        method: "POST",
        signal,
        body: {
          message: request.title,
          tree: treeResponse.data.sha,
          parents: [request.expectedBaseSha],
        },
      },
    );

    throwIfAborted(signal, "create publication branch");

    try {
      await this.request<GitHubCreatedRef>(
        `${repositoryPath(repo)}/git/refs`,
        {
          installationId,
          method: "POST",
          signal,
          body: {
            ref: `refs/heads/${request.branchName}`,
            sha: commitResponse.data.sha,
          },
        },
      );
    } catch (error) {
      if (error instanceof PatchProofError && error.code === "CONFLICT") {
        throw new PatchProofError(
          "BRANCH_CONFLICT",
          "Publication branch was created concurrently",
        );
      }
      throw error;
    }

    throwIfAborted(signal, "create draft pull request");

    const prResponse = await this.request<GitHubCreatedPullRequest>(
      `${repositoryPath(repo)}/pulls`,
      {
        installationId,
        method: "POST",
        signal,
        body: {
          title: request.title,
          head: request.branchName,
          base: repo.defaultBranch,
          body: request.body,
          draft: true,
        },
      },
    );

    if (!prResponse.data.draft) {
      throw new PatchProofError(
        "PUBLICATION_FAILED",
        "GitHub did not create the pull request as a draft",
      );
    }

    const labels = new Set(["security", "patchproof", ...request.labels]);

    for (const label of labels) {
      ensureAllowedLabel(label);
    }

    await this.request<GitHubLabel[]>(
      `${repositoryPath(repo)}/issues/${prResponse.data.number}/labels`,
      {
        installationId,
        method: "POST",
        signal,
        body: { labels: [...labels] },
      },
    );

    const receipt = await this.receiptFromPullRequest(
      repo,
      {
        number: prResponse.data.number,
        state: "open",
        draft: true,
        html_url: prResponse.data.html_url,
        body: request.body,
        head: {
          ref: request.branchName,
          sha: prResponse.data.head.sha,
        },
      },
      installationId,
      signal,
    );

    if (!compareBlobMaps(expectedBlobShas, receipt.blobShas)) {
      await this.markDoNotMerge(repo, receipt.prNumber, installationId, signal);

      throw new PatchProofError(
        "TREE_MISMATCH",
        "Published Git tree differs from the verified candidate",
      );
    }

    return receipt;
  }

  async reconcile(
    request: PublicationRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    const parsed = PublicationRequestSchema.safeParse(request);

    if (!parsed.success) {
      return {
        status: "CONFLICT",
        detail: "Publication request failed contract validation",
      };
    }

    const value = parsed.data;
    const repo = value.repo;

    try {
      const installationId = requireInstallationId(repo);
      throwIfAborted(signal, "reconcile publication");

      const branchResponse = await this.request<unknown>(
        `${repositoryPath(repo)}/git/ref/heads/${encodeURIComponent(value.branchName)}`,
        { installationId, signal, allowNotFound: true },
      );

      if (branchResponse.data === null) {
        return { status: "ABSENT" };
      }

      const branch = asObject(branchResponse.data, "publication branch");
      const object = asObject(branch.object, "publication branch object");

      if (typeof object.sha !== "string" || !SHA40.test(object.sha)) {
        return {
          status: "UNKNOWN",
          detail: "GitHub returned an invalid publication branch SHA",
        };
      }

      const pullRequest = await this.findPullRequestByBranch(
        repo,
        value.branchName,
        installationId,
        signal,
      );

      if (!pullRequest) {
        return {
          status: "UNKNOWN",
          detail: "Publication branch exists but no matching pull request was found",
        };
      }

      const marker = parsePrMarker(pullRequest.body);

      if (
        !marker ||
        marker.runId !== value.runId ||
        marker.advisoryId !== parseMarker(value.marker)?.advisoryId ||
        marker.packageName !== value.candidate.targetPackage ||
        marker.digest !== value.candidate.digest
      ) {
        return {
          status: "CONFLICT",
          detail: "Pull request marker does not match the publication intent",
        };
      }

      if (pullRequest.head.sha !== object.sha) {
        return {
          status: "CONFLICT",
          detail: "Pull request head does not match the publication branch",
        };
      }

      const receipt = await this.receiptFromPullRequest(
        repo,
        pullRequest,
        installationId,
        signal,
      );

      const expected: Record<string, string> = {};
      for (const edit of value.candidate.edits) {
        expected[edit.path] = edit.afterGitBlobSha;
      }

      if (!compareBlobMaps(expected, receipt.blobShas)) {
        return {
          status: "CONFLICT",
          detail: "Published tree does not match the verified candidate",
        };
      }

      return { status: "FOUND", receipt };
    } catch (error) {
      if (signal.aborted) {
        throw new PatchProofError("CANCELLED", "Publication reconciliation cancelled");
      }

      if (error instanceof PatchProofError) {
        if (error.code === "NOT_FOUND") return { status: "ABSENT" };
        if (error.code === "CONFLICT" || error.code === "BRANCH_CONFLICT") {
          return { status: "CONFLICT", detail: error.message };
        }
        return { status: "UNKNOWN", detail: error.message };
      }

      return {
        status: "UNKNOWN",
        detail: "GitHub publication outcome could not be determined",
      };
    }
  }

  async comment(
    repo: RepoRef,
    prNumber: number,
    body: string,
    marker: string,
    signal: AbortSignal,
  ): Promise<{ commentId: number }> {
    const installationId = requireInstallationId(repo);

    if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
      throw new PatchProofError("INVALID_INPUT", "Invalid pull request number");
    }

    if (typeof body !== "string" || body.length === 0 || body.length > 65_000) {
      throw new PatchProofError("INVALID_INPUT", "Invalid pull request comment body");
    }

    const parsedMarker = parseMarker(marker);
    if (!parsedMarker) {
      throw new PatchProofError("INVALID_INPUT", "A valid PatchProof marker is required");
    }

    const pullResponse = await this.request<unknown>(
      `${repositoryPath(repo)}/pulls/${prNumber}`,
      { installationId, signal },
    );

    const pull = asObject(pullResponse.data, "pull request");
    if (pull.state !== "open") {
      throw new PatchProofError(
        "CONFLICT",
        "Comments may only be posted to an open pull request",
      );
    }

    const comments = await this.listIssueComments(
      repo,
      prNumber,
      installationId,
      signal,
    );

    for (const existing of comments) {
      if (
        typeof existing.body === "string" &&
        existing.body.includes(marker)
      ) {
        return { commentId: existing.id };
      }
    }

    const response = await this.request<unknown>(
      `${repositoryPath(repo)}/issues/${prNumber}/comments`,
      {
        installationId,
        method: "POST",
        signal,
        body: {
          body: `${body.trim()}\n\n${marker}`,
        },
      },
    );

    const result = asObject(response.data, "created issue comment");
    if (typeof result.id !== "number" || !Number.isSafeInteger(result.id)) {
      throw new PatchProofError(
        "PUBLICATION_UNKNOWN",
        "GitHub created a comment but returned no valid comment ID",
      );
    }

    return { commentId: result.id };
  }

  private assertVerificationPassed(request: PublicationRequest): void {
    const report = request.verification;
    const byName = new Map<string, string>();

    for (const gate of report.gates) {
      if (byName.has(gate.name)) {
        throw new PatchProofError(
          "PUBLICATION_FAILED",
          `Verification report contains duplicate gate ${gate.name}`,
        );
      }
      byName.set(gate.name, gate.status);
    }

    for (const gateName of REQUIRED_CANDIDATE_GATES) {
      if (byName.get(gateName) !== "PASS") {
        throw new PatchProofError(
          "PUBLICATION_FAILED",
          `Mandatory verification gate ${gateName} did not pass`,
        );
      }
    }

    for (const [name, status] of byName) {
      if (status === "FAIL" || status === "UNKNOWN") {
        throw new PatchProofError(
          "PUBLICATION_FAILED",
          `Verification gate ${name} is ${status}`,
        );
      }
    }

    if (
      report.candidateDigest !== request.candidate.digest ||
      report.baseSha !== request.expectedBaseSha
    ) {
      throw new PatchProofError(
        "TREE_MISMATCH",
        "Verification report does not match the publication candidate",
      );
    }
  }

  private optionalAlertNumberFromRequest(request: PublicationRequest): string | null {
    const matchingAlertId = request.verification.diagnostics.find(
      (diagnostic) => diagnostic.code === "PATCHPROOF_ALERT_NUMBER",
    )?.message;

    if (matchingAlertId && /^[1-9][0-9]{0,14}$/.test(matchingAlertId)) {
      return matchingAlertId;
    }

    return null;
  }

  private async findPullRequestByBranch(
    repo: RepoRef,
    branchName: string,
    installationId: string,
    signal: AbortSignal,
  ): Promise<GitHubPullRequest | null> {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await this.request<unknown>(
        `${repositoryPath(repo)}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:${branchName}`)}&per_page=100&page=${page}`,
        { installationId, signal },
      );

      if (!Array.isArray(response.data)) {
        throw new PatchProofError(
          "INTERNAL_ERROR",
          "GitHub returned an invalid pull request collection",
        );
      }

      const found = response.data.find((item: unknown) => {
        if (!isObject(item)) return false;
        return isObject(item.head) && item.head.ref === branchName;
      });

      if (found) return found as GitHubPullRequest;
      if (response.data.length < 100) return null;
    }

    throw new PatchProofError(
      "RATE_LIMITED",
      "Pull request reconciliation exceeded the page limit",
    );
  }

  private async receiptFromPullRequest(
    repo: RepoRef,
    pullRequest: GitHubPullRequest,
    installationId: string,
    signal: AbortSignal,
  ): Promise<PublicationReceipt> {
    const commitResponse = await this.request<GitHubCommit>(
      `${repositoryPath(repo)}/git/commits/${pullRequest.head.sha}`,
      { installationId, signal },
    );

    const treeResponse = await this.request<GitHubTree>(
      `${repositoryPath(repo)}/git/trees/${commitResponse.data.tree.sha}?recursive=1`,
      { installationId, signal },
    );

    const marker = parsePrMarker(pullRequest.body);

    if (!marker) {
      throw new PatchProofError(
        "CONFLICT",
        "Pull request does not contain a PatchProof marker",
      );
    }

    const treeEntries = treeResponse.data.tree;

    if (!Array.isArray(treeEntries) || treeResponse.data.truncated) {
      throw new PatchProofError(
        "PUBLICATION_UNKNOWN",
        "GitHub returned an incomplete commit tree",
      );
    }

    const blobShas: Record<string, string> = {};

    for (const entry of treeEntries) {
      if (entry.type === "blob" && SHA40.test(entry.sha)) {
        blobShas[entry.path] = entry.sha;
      }
    }

    return {
      branchName: pullRequest.head.ref,
      commitSha: validateSha(pullRequest.head.sha, "Pull request head SHA"),
      treeSha: validateSha(commitResponse.data.tree.sha, "Pull request tree SHA"),
      blobShas,
      prNumber: pullRequest.number,
      prUrl: pullRequest.html_url,
      simulated: false,
    };
  }

  private async listIssueComments(
    repo: RepoRef,
    issueNumber: number,
    installationId: string,
    signal: AbortSignal,
  ): Promise<GitHubIssueComment[]> {
    const comments: GitHubIssueComment[] = [];

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await this.request<unknown>(
        `${repositoryPath(repo)}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
        { installationId, signal },
      );

      if (!Array.isArray(response.data)) {
        throw new PatchProofError(
          "INTERNAL_ERROR",
          "GitHub returned an invalid comments collection",
        );
      }

      comments.push(...(response.data as GitHubIssueComment[]));

      if (response.data.length < 100) return comments;
    }

    throw new PatchProofError(
      "RATE_LIMITED",
      "Comment pagination exceeded the page limit",
    );
  }

  private async markDoNotMerge(
    repo: RepoRef,
    prNumber: number,
    installationId: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.request<GitHubLabel[]>(
      `${repositoryPath(repo)}/issues/${prNumber}/labels`,
      {
        installationId,
        method: "POST",
        signal,
        body: {
          labels: ["do-not-merge"],
        },
      },
    );
  }

  private async request<T>(
    path: string,
    options: RequestOptions & { responseType?: "json" | "arrayBuffer" },
  ): Promise<GitHubResponse<T>> {
    throwIfAborted(options.signal, "GitHub request");

    const method = options.method ?? "GET";
    this.assertAllowedRoute(method, path);

    const token = await this.tokenProvider.getInstallationToken(
      options.installationId,
      options.signal,
    );

    if (!token || token.length < 20 || token.length > 4096) {
      throw new PatchProofError(
        "CONFIG_INVALID",
        "GitHub token provider returned an invalid installation token",
      );
    }

    const timeoutController = new AbortController();
    const timeout = setTimeout(
      () => timeoutController.abort(),
      this.timeoutMs,
    );

    const combinedSignal = AbortSignal.any([
      options.signal,
      timeoutController.signal,
    ]);

    try {
      const headers = new Headers({
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": this.userAgent,
      });

      if (options.body !== undefined) {
        headers.set("Content-Type", "application/json");
      }

      let response: Response;

      try {
        response = await this.fetchImpl(`${API_BASE}${path}`, {
          method,
          headers,
          body:
            options.body === undefined
              ? undefined
              : JSON.stringify(options.body),
          signal: combinedSignal,
          redirect: "error",
        });
      } catch (error) {
        if (options.signal.aborted) {
          throw new PatchProofError("CANCELLED", "GitHub request cancelled");
        }

        if (timeoutController.signal.aborted) {
          throw new PatchProofError(
            "TIMEOUT",
            "GitHub request exceeded its deadline",
          );
        }

        throw new PatchProofError(
          "PUBLICATION_UNKNOWN",
          "GitHub request failed before a response was received",
          { cause: error instanceof Error ? error.name : "unknown" },
        );
      }

      if (response.status === 404 && options.allowNotFound) {
        return {
          data: null as T,
          response,
        };
      }

      const raw =
        options.responseType === "arrayBuffer"
          ? await response.arrayBuffer()
          : await response.text();

      if (raw instanceof ArrayBuffer) {
        if (raw.byteLength > MAX_RESPONSE_BYTES) {
          throw new PatchProofError(
            "INVALID_INPUT",
            "GitHub response exceeded the configured size limit",
          );
        }

        if (!response.ok) {
          throw new PatchProofError(
            statusToErrorCode(response.status),
            `GitHub request failed with HTTP ${response.status}`,
          );
        }

        return {
          data: raw as T,
          response,
        };
      }

      if (Buffer.byteLength(raw, "utf8") > MAX_RESPONSE_BYTES) {
        throw new PatchProofError(
          "INVALID_INPUT",
          "GitHub response exceeded the configured size limit",
        );
      }

      let parsed: unknown = null;

      if (raw.length > 0) {
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          throw new PatchProofError(
            "INTERNAL_ERROR",
            "GitHub returned invalid JSON",
          );
        }
      }

      if (!response.ok) {
        const body = parseGitHubErrorBody(parsed);

        if (isRateLimited(response, body)) {
          throw new PatchProofError(
            "RATE_LIMITED",
            "GitHub API rate limit exceeded",
            {
              retryAfter: response.headers.get("retry-after"),
              resetAt: response.headers.get("x-ratelimit-reset"),
            },
          );
        }

        const message =
          body.message && body.message.length <= 300
            ? body.message
            : `GitHub request failed with HTTP ${response.status}`;

        throw new PatchProofError(
          statusToErrorCode(response.status),
          message,
        );
      }

      return {
        data: parsed as T,
        response,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private assertAllowedRoute(method: "GET" | "POST", path: string): void {
    const route = path.split("?")[0] ?? "";

    if (method === "GET") {
      const allowed =
        /^\/repos\/[^/]+\/[^/]+$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/git\/ref\/heads\/[^/]+$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/git\/commits\/[a-f0-9]{40}$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/git\/trees\/[a-f0-9]{40}$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/tarball\/[a-f0-9]{40}$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/dependabot\/alerts(?:\/[1-9][0-9]*)?$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/pulls$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/pulls\/[1-9][0-9]*$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*\/comments$/.test(route);

      if (allowed) return;
    }

    if (method === "POST") {
      const allowed =
        /^\/repos\/[^/]+\/[^/]+\/git\/blobs$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/git\/trees$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/git\/commits$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/git\/refs$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/pulls$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*\/comments$/.test(route) ||
        /^\/repos\/[^/]+\/[^/]+\/issues\/[1-9][0-9]*\/labels$/.test(route);

      if (allowed) return;
    }

    throw new PatchProofError(
      "POLICY_DENIED_GITHUB_CALL",
      `GitHub ${method} route is not allowlisted`,
      { route },
    );
  }
}