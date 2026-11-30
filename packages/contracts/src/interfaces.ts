import type {
  AdvisoryLookup,
  AgentStep,
  AgentToolName,
  AgentToolResult,
  AlertState,
  BaselineReport,
  CandidatePatch,
  ContentRef,
  Hunk,
  ModelCallRecord,
  NormalizedAlert,
  PackageDoc,
  Packument,
  ProposalResult,
  PublicationReceipt,
  PublicationRequest,
  ReconciliationResult,
  RepairOutcome,
  RepairSessionInput,
  RepoRef,
  RunContext,
  SnapshotRef,
  TriageDecision,
  VerificationReport,
} from "./schemas";

/**
 * Adapter interfaces (docs/API_CONTRACTS.md section 7).
 * Every adapter has a real implementation and a sandbox implementation behind the same
 * interface. Every method takes an AbortSignal and must stop promptly when it fires.
 */

/**
 * Content-addressed text store shared by sandbox, policy, agent and publication.
 * FileEdit.content and PackageDoc.content refer to entries here by sha256.
 */
export interface ContentStore {
  put(content: string): Promise<ContentRef>;
  get(sha256: string): Promise<string | null>;
}

export interface KnowledgeAdapter {
  /** "cassette" outputs are recorded or synthetic data and are labelled as such. */
  readonly source: "live" | "cassette";
  advisoriesFor(pkg: string, signal: AbortSignal): Promise<AdvisoryLookup>;
  packument(pkg: string, signal: AbortSignal): Promise<Packument>;
  selectVersion(
    alert: NormalizedAlert,
    resolvedVersion: string,
    declaredSpec: string,
    opts: { allowMajor: boolean },
    signal: AbortSignal,
  ): Promise<TriageDecision>;
  packageDocs(pkg: string, version: string, signal: AbortSignal): Promise<PackageDoc[]>;
  changelog(pkg: string, fromVersion: string, toVersion: string, signal: AbortSignal): Promise<string>;
}

export interface SandboxAdapter {
  /** "smoke" adapters simulate verification and must never authorize a live publication. */
  readonly executor: "docker_worker" | "smoke";
  baseline(ctx: RunContext, signal: AbortSignal): Promise<BaselineReport>;
  prepareBump(
    ctx: RunContext,
    baseline: BaselineReport,
    toVersion: string,
    signal: AbortSignal,
  ): Promise<CandidatePatch>;
  verify(
    ctx: RunContext,
    candidate: CandidatePatch,
    baseline: BaselineReport,
    signal: AbortSignal,
  ): Promise<VerificationReport>;
  readSnapshotFile(snapshot: SnapshotRef, path: string): Promise<string | null>;
  listSnapshotFiles(snapshot: SnapshotRef): Promise<string[]>;
  kill(runId: string): Promise<{ killed: number; durationMs: number }>;
  cleanup(runId: string): Promise<void>;
}

export interface AgentToolHost {
  execute(
    tool: AgentToolName,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<AgentToolResult>;
}

export interface RepairAgentDeps {
  /** Runs policy and then sandbox verification. The agent can never skip either. */
  verifyProposal(hunks: readonly Hunk[], rationale: string, signal: AbortSignal): Promise<ProposalResult>;
  tools: AgentToolHost;
  onStep?: (step: AgentStep) => void;
  onModelCall?: (call: ModelCallRecord) => void;
}

export interface RepairAgent {
  /** "fixture" agents are scripted and are labelled everywhere they appear. */
  readonly kind: "fixture" | "live";
  run(input: RepairSessionInput, deps: RepairAgentDeps, signal: AbortSignal): Promise<RepairOutcome>;
}

export interface GitHubAdapter {
  /** Sandbox adapters keep state locally and return receipts with simulated: true. */
  readonly simulated: boolean;
  listOpenAlerts(repo: RepoRef, signal: AbortSignal): Promise<NormalizedAlert[]>;
  alertState(repo: RepoRef, externalAlertId: string, signal: AbortSignal): Promise<AlertState>;
  snapshot(repo: RepoRef, signal: AbortSignal): Promise<SnapshotRef>;
  currentBaseSha(repo: RepoRef, signal: AbortSignal): Promise<string>;
  findOpenPatchProofPr(
    repo: RepoRef,
    advisoryId: string,
    pkg: string,
    signal: AbortSignal,
  ): Promise<PublicationReceipt | null>;
  publish(request: PublicationRequest, signal: AbortSignal): Promise<PublicationReceipt>;
  reconcile(request: PublicationRequest, signal: AbortSignal): Promise<ReconciliationResult>;
  comment(
    repo: RepoRef,
    prNumber: number,
    body: string,
    marker: string,
    signal: AbortSignal,
  ): Promise<{ commentId: number }>;
}
