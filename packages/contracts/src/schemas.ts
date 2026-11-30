import { z } from "zod";
import { ErrorCodeSchema } from "./errors";
import { GateNameSchema, GateStatusSchema } from "./gates";
import { RunStateSchema } from "./states";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const MODES = ["sandbox", "github"] as const;
export const ModeSchema = z.enum(MODES);
export type Mode = z.infer<typeof ModeSchema>;

export const TRIGGER_TYPES = [
  "dependabot_alert",
  "dependabot_pr_failure",
  "poller",
  "sandbox",
  "manual_retry",
] as const;
export const TriggerTypeSchema = z.enum(TRIGGER_TYPES);
export type TriggerType = z.infer<typeof TriggerTypeSchema>;

export const SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL", "UNKNOWN"] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

export const ACTORS = [
  "intake",
  "orchestrator",
  "policy",
  "agent",
  "model",
  "verifier",
  "knowledge",
  "github",
  "operator",
  "system",
] as const;
export const ActorSchema = z.enum(ACTORS);
export type Actor = z.infer<typeof ActorSchema>;

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "expected lowercase hex sha256");
export const GitShaSchema = z.string().regex(/^[a-f0-9]{40}$/, "expected lowercase hex git sha");
export const UuidSchema = z.uuid();
export const TimestampSchema = z.iso.datetime();
const NonEmpty = z.string().min(1);
const NonNegInt = z.number().int().nonnegative();

export const NpmPackageNameSchema = z
  .string()
  .max(214)
  .regex(/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/, "invalid npm package name");

/** Normalized relative POSIX path: no absolute, no backslash, no NUL, no empty/./.. segments. */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 1024) return false;
  if (path.includes("\0") || path.includes("\\")) return false;
  if (path.startsWith("/")) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

export const RelativePathSchema = z
  .string()
  .refine(isSafeRelativePath, "path must be a normalized relative POSIX path");

export const AttemptNumberSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type AttemptNumber = z.infer<typeof AttemptNumberSchema>;

export const BranchNameSchema = z
  .string()
  .regex(/^patchproof\/[0-9a-f-]{36}$/, "branch must be patchproof/<runId>");

// ---------------------------------------------------------------------------
// Repository, alert, snapshot
// ---------------------------------------------------------------------------

export const RepoRefSchema = z.object({
  id: UuidSchema,
  providerRepoId: NonEmpty,
  owner: NonEmpty,
  name: NonEmpty,
  defaultBranch: NonEmpty,
  installationId: z.string().optional(),
  mode: ModeSchema,
});
export type RepoRef = z.infer<typeof RepoRefSchema>;

export const NormalizedAlertSchema = z.object({
  schemaVersion: z.literal(2),
  trigger: TriggerTypeSchema,
  deliveryId: NonEmpty,
  externalAlertId: NonEmpty,
  repo: RepoRefSchema,
  advisoryId: NonEmpty,
  aliases: z.array(z.string()),
  packageName: NpmPackageNameSchema,
  ecosystem: z.literal("npm"),
  vulnerableRange: NonEmpty,
  firstPatchedVersion: z.string().nullable(),
  severity: SeveritySchema,
  dependabotPrNumber: z.number().int().positive().optional(),
  synthetic: z.boolean(),
});
export type NormalizedAlert = z.infer<typeof NormalizedAlertSchema>;

export const SnapshotRefSchema = z.object({
  repoId: UuidSchema,
  baseSha: GitShaSchema,
  snapshotId: NonEmpty,
  sha256: Sha256Schema,
});
export type SnapshotRef = z.infer<typeof SnapshotRefSchema>;

export const RunContextSchema = z.object({
  runId: UuidSchema,
  generation: z.number().int().min(1),
  alert: NormalizedAlertSchema,
  snapshot: SnapshotRefSchema,
});
export type RunContext = z.infer<typeof RunContextSchema>;

// ---------------------------------------------------------------------------
// Patches
// ---------------------------------------------------------------------------

export const ContentRefSchema = z.object({
  sha256: Sha256Schema,
  sizeBytes: NonNegInt,
});
export type ContentRef = z.infer<typeof ContentRefSchema>;

export const EditOriginSchema = z.enum(["dependency_bump", "repair_agent"]);
export type EditOrigin = z.infer<typeof EditOriginSchema>;

export const FileEditSchema = z.object({
  path: RelativePathSchema,
  operation: z.literal("replace"),
  beforeSha256: Sha256Schema,
  afterSha256: Sha256Schema,
  afterGitBlobSha: GitShaSchema,
  content: ContentRefSchema,
  origin: EditOriginSchema,
});
export type FileEdit = z.infer<typeof FileEditSchema>;

export const CandidatePatchSchema = z.object({
  baseSha: GitShaSchema,
  attempt: AttemptNumberSchema,
  targetPackage: NpmPackageNameSchema,
  fromVersion: NonEmpty,
  toVersion: NonEmpty,
  majorUpgrade: z.boolean(),
  edits: z.array(FileEditSchema).min(1),
  digest: Sha256Schema,
});
export type CandidatePatch = z.infer<typeof CandidatePatchSchema>;

/** Model-facing repair format. `find` must occur exactly once in the base content. */
export const HunkSchema = z.object({
  path: RelativePathSchema,
  find: z.string().min(1).max(20_000),
  replace: z.string().max(20_000),
});
export type Hunk = z.infer<typeof HunkSchema>;

// ---------------------------------------------------------------------------
// Verification evidence
// ---------------------------------------------------------------------------

export const GateResultSchema = z.object({
  name: GateNameSchema,
  status: GateStatusSchema,
  durationMs: NonNegInt,
  reasonCode: ErrorCodeSchema.optional(),
  /** One human line. Never raw untrusted text. */
  summary: z.string().max(500),
  evidence: z.record(z.string(), z.unknown()),
});
export type GateResult = z.infer<typeof GateResultSchema>;

export const ScanFindingSchema = z.object({
  advisoryId: NonEmpty,
  aliases: z.array(z.string()),
  packageName: NpmPackageNameSchema,
  version: NonEmpty,
  lockfilePath: NonEmpty,
});
export type ScanFinding = z.infer<typeof ScanFindingSchema>;

export const TestCaseSchema = z.object({
  id: Sha256Schema,
  file: NonEmpty,
  fullName: NonEmpty,
  status: z.enum(["passed", "failed", "skipped", "todo"]),
  durationMs: NonNegInt.optional(),
  failureMessage: z.string().max(2048).optional(),
});
export type TestCase = z.infer<typeof TestCaseSchema>;

export const TestProfileSchema = z.enum(["node_test", "vitest", "jest"]);
export type TestProfile = z.infer<typeof TestProfileSchema>;

export const TestRunResultSchema = z.object({
  profile: TestProfileSchema,
  exitCode: z.number().int(),
  passed: NonNegInt,
  failed: NonNegInt,
  skipped: NonNegInt,
  todo: NonNegInt,
  total: NonNegInt,
  cases: z.array(TestCaseSchema),
  reporterSha256: Sha256Schema,
  consistent: z.boolean(),
});
export type TestRunResult = z.infer<typeof TestRunResultSchema>;

export const DependencyChangeSchema = z.object({
  lockfilePath: NonEmpty,
  name: NpmPackageNameSchema,
  from: z.string().nullable(),
  to: z.string().nullable(),
  kind: z.enum(["added", "removed", "changed"]),
  inTargetClosure: z.boolean(),
});
export type DependencyChange = z.infer<typeof DependencyChangeSchema>;

export const DiagnosticSchema = z.object({
  kind: z.enum(["type_error", "test_failure", "build_error", "install_error"]),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  code: z.string().optional(),
  message: z.string().max(2048),
  testName: z.string().optional(),
});
export type Diagnostic = z.infer<typeof DiagnosticSchema>;

export const EnvFingerprintSchema = z.object({
  /** "smoke" marks simulated evidence. Smoke evidence must never authorize a live publication. */
  executor: z.enum(["docker_worker", "smoke"]),
  patchproofCommit: NonEmpty,
  workerImageDigest: NonEmpty,
  nodeVersion: NonEmpty,
  npmVersion: NonEmpty,
  osvFetchedAt: TimestampSchema,
  osvResponseSha256: Sha256Schema,
  registryFetchedAt: TimestampSchema,
  advisoryDataSource: z.enum(["osv_live", "osv_recorded", "fixture_synthetic"]),
});
export type EnvFingerprint = z.infer<typeof EnvFingerprintSchema>;

export const BaselineReportSchema = z.object({
  baseSha: GitShaSchema,
  snapshotSha256: Sha256Schema,
  gates: z.array(GateResultSchema),
  findings: z.array(ScanFindingSchema),
  tests: z.array(TestRunResultSchema),
  protectedPaths: z.array(RelativePathSchema),
  lockfileSha256: Sha256Schema,
  env: EnvFingerprintSchema,
  evidenceDigest: Sha256Schema,
});
export type BaselineReport = z.infer<typeof BaselineReportSchema>;

export const VerificationReportSchema = z.object({
  baseSha: GitShaSchema,
  candidateDigest: Sha256Schema,
  attempt: AttemptNumberSchema,
  gates: z.array(GateResultSchema),
  baselineFindings: z.array(ScanFindingSchema),
  candidateFindings: z.array(ScanFindingSchema),
  tests: z.array(TestRunResultSchema),
  dependencyChanges: z.array(DependencyChangeSchema),
  diagnostics: z.array(DiagnosticSchema),
  repairable: z.boolean(),
  env: EnvFingerprintSchema,
  evidenceDigest: Sha256Schema,
});
export type VerificationReport = z.infer<typeof VerificationReportSchema>;

export const TriageDecisionSchema = z.object({
  eligible: z.boolean(),
  score: z.number(),
  reasonCode: ErrorCodeSchema.optional(),
  selectedVersion: z.string().optional(),
  majorUpgrade: z.boolean().optional(),
  rejectedVersions: z.array(z.object({ version: NonEmpty, reason: NonEmpty })),
  dataConflicts: z.array(z.string()),
});
export type TriageDecision = z.infer<typeof TriageDecisionSchema>;

// ---------------------------------------------------------------------------
// Knowledge (minimal shapes; extended by packages/knowledge)
// ---------------------------------------------------------------------------

export const OsvVulnSchema = z.object({
  id: NonEmpty,
  aliases: z.array(z.string()).default([]),
  modified: z.string(),
  summary: z.string().optional(),
  affected: z.array(
    z.object({
      package: z.object({ name: NonEmpty, ecosystem: NonEmpty }),
      ranges: z
        .array(
          z.object({
            type: NonEmpty,
            events: z.array(z.record(z.string(), z.string())),
          }),
        )
        .optional(),
      versions: z.array(z.string()).optional(),
    }),
  ),
});
export type OsvVuln = z.infer<typeof OsvVulnSchema>;

export const PackumentSchema = z.object({
  name: NpmPackageNameSchema,
  versions: z.record(
    z.string(),
    z.object({
      version: NonEmpty,
      deprecated: z.string().optional(),
      dist: z.object({ tarball: NonEmpty, integrity: z.string().optional() }),
    }),
  ),
  time: z.record(z.string(), z.string()).optional(),
});
export type Packument = z.infer<typeof PackumentSchema>;

export const AdvisoryLookupSchema = z.object({
  vulns: z.array(OsvVulnSchema),
  fetchedAt: TimestampSchema,
  sha256: Sha256Schema,
});
export type AdvisoryLookup = z.infer<typeof AdvisoryLookupSchema>;

export const PackageDocSchema = z.object({
  path: RelativePathSchema,
  sha256: Sha256Schema,
  content: ContentRefSchema,
});
export type PackageDoc = z.infer<typeof PackageDocSchema>;

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

export const AGENT_TOOL_NAMES = [
  "list_files",
  "read_file",
  "search_code",
  "read_dependency_file",
  "read_changelog",
  "get_diagnostics",
  "propose_patch",
  "abstain",
] as const;
export const AgentToolNameSchema = z.enum(AGENT_TOOL_NAMES);
export type AgentToolName = z.infer<typeof AgentToolNameSchema>;

export const AgentBudgetSchema = z.object({
  maxToolCalls: z.number().int().positive(),
  maxProposals: z.number().int().nonnegative(),
  maxWallClockMs: z.number().int().positive(),
  maxEditedFiles: z.number().int().positive(),
  maxChangedLines: z.number().int().positive(),
});
export type AgentBudget = z.infer<typeof AgentBudgetSchema>;

export const RepairSessionInputSchema = z.object({
  runId: UuidSchema,
  snapshot: SnapshotRefSchema,
  packageName: NpmPackageNameSchema,
  fromVersion: NonEmpty,
  toVersion: NonEmpty,
  majorUpgrade: z.boolean(),
  initialDiagnostics: z.array(DiagnosticSchema),
  editableRoots: z.array(RelativePathSchema).min(1),
  budget: AgentBudgetSchema,
});
export type RepairSessionInput = z.infer<typeof RepairSessionInputSchema>;

export const AgentToolResultSchema = z.object({
  ok: z.boolean(),
  content: z.string(),
});
export type AgentToolResult = z.infer<typeof AgentToolResultSchema>;

export const AgentStepSchema = z.object({
  seq: NonNegInt,
  tool: AgentToolNameSchema,
  inputRedacted: z.record(z.string(), z.unknown()),
  resultSummary: z.string().max(1000),
  ok: z.boolean(),
  durationMs: NonNegInt,
});
export type AgentStep = z.infer<typeof AgentStepSchema>;

export const ModelCallRecordSchema = z.object({
  model: NonEmpty,
  stopReason: NonEmpty,
  inputTokens: NonNegInt,
  outputTokens: NonNegInt,
  cacheReadTokens: NonNegInt,
  costUsdEstimate: z.number().nonnegative(),
  durationMs: NonNegInt,
});
export type ModelCallRecord = z.infer<typeof ModelCallRecordSchema>;

export const PolicyViolationSchema = z.object({
  rule: NonEmpty,
  path: z.string().optional(),
  detail: z.string().max(500),
});
export type PolicyViolation = z.infer<typeof PolicyViolationSchema>;

export const PolicyResultSchema = z.object({
  accepted: z.boolean(),
  violations: z.array(PolicyViolationSchema),
});
export type PolicyResult = z.infer<typeof PolicyResultSchema>;

/**
 * Result of the orchestrator's verifyProposal callback. `verified` is decided by the
 * control plane's publication policy, never by the agent.
 */
export const ProposalResultSchema = z.object({
  accepted: z.boolean(),
  verified: z.boolean(),
  violations: z.array(PolicyViolationSchema),
  candidate: CandidatePatchSchema.optional(),
  report: VerificationReportSchema.optional(),
  summary: z.string().max(4000),
});
export type ProposalResult = z.infer<typeof ProposalResultSchema>;

export const RepairOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("verified_candidate"),
    candidate: CandidatePatchSchema,
    report: VerificationReportSchema,
  }),
  z.object({
    kind: z.literal("abstained"),
    reasonCode: ErrorCodeSchema,
    diagnosis: z.string().max(8000),
  }),
  z.object({
    kind: z.literal("budget_exhausted"),
    lastReport: VerificationReportSchema.optional(),
  }),
]);
export type RepairOutcome = z.infer<typeof RepairOutcomeSchema>;

// ---------------------------------------------------------------------------
// Publication
// ---------------------------------------------------------------------------

export const PublicationRequestSchema = z.object({
  runId: UuidSchema,
  repo: RepoRefSchema,
  expectedBaseSha: GitShaSchema,
  candidate: CandidatePatchSchema,
  verification: VerificationReportSchema,
  branchName: BranchNameSchema,
  title: z.string().min(1).max(256),
  body: z.string().max(65_000),
  labels: z.array(z.string().min(1).max(50)),
  marker: NonEmpty,
});
export type PublicationRequest = z.infer<typeof PublicationRequestSchema>;

export const PublicationReceiptSchema = z.object({
  branchName: BranchNameSchema,
  commitSha: GitShaSchema,
  treeSha: GitShaSchema,
  blobShas: z.record(z.string(), GitShaSchema),
  prNumber: z.number().int().positive(),
  prUrl: NonEmpty,
  simulated: z.boolean(),
});
export type PublicationReceipt = z.infer<typeof PublicationReceiptSchema>;

export const ReconciliationResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("FOUND"), receipt: PublicationReceiptSchema }),
  z.object({ status: z.literal("ABSENT") }),
  z.object({ status: z.literal("CONFLICT"), detail: z.string() }),
  z.object({ status: z.literal("UNKNOWN"), detail: z.string() }),
]);
export type ReconciliationResult = z.infer<typeof ReconciliationResultSchema>;

export const AlertStateSchema = z.enum(["open", "dismissed", "fixed", "auto_dismissed"]);
export type AlertState = z.infer<typeof AlertStateSchema>;

// ---------------------------------------------------------------------------
// Evidence bundle
// ---------------------------------------------------------------------------

export const EvidenceBundleSchema = z.object({
  schemaVersion: z.literal(2),
  runId: UuidSchema,
  generation: z.number().int().min(1),
  mode: ModeSchema,
  alert: NormalizedAlertSchema,
  /** Absent when the run ended before the stage that produces it (for example an early abstention). */
  triage: TriageDecisionSchema.optional(),
  snapshot: SnapshotRefSchema.optional(),
  baseline: BaselineReportSchema.optional(),
  attempts: z.array(
    z.object({ candidate: CandidatePatchSchema, report: VerificationReportSchema }),
  ),
  agent: z
    .object({
      steps: z.array(AgentStepSchema),
      modelCalls: z.array(ModelCallRecordSchema),
      outcome: z.enum(["verified_candidate", "abstained", "budget_exhausted"]),
    })
    .optional(),
  publicationGates: z.array(GateResultSchema),
  receipt: PublicationReceiptSchema.optional(),
  finalState: RunStateSchema,
  reasonCode: ErrorCodeSchema.optional(),
  auditHeadHash: Sha256Schema,
  generatedAt: TimestampSchema,
});
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;

// ---------------------------------------------------------------------------
// HTTP API shapes
// ---------------------------------------------------------------------------

export const SandboxRunRequestSchema = z
  .object({ fixtureId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "unknown fixture id") })
  .strict();
export type SandboxRunRequest = z.infer<typeof SandboxRunRequestSchema>;

export const SandboxRunResponseSchema = z.object({
  runId: UuidSchema,
  state: RunStateSchema,
  duplicate: z.boolean(),
  /** Additive: every run the fixture queued (several for multi-alert fixtures). First is runId. */
  runIds: z.array(UuidSchema).default([]),
});
export type SandboxRunResponse = z.infer<typeof SandboxRunResponseSchema>;

export const SessionRequestSchema = z.object({ token: z.string().min(1).max(512) }).strict();
export type SessionRequest = z.infer<typeof SessionRequestSchema>;

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    requestId: z.string(),
  }),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

export const RunSummarySchema = z.object({
  id: UuidSchema,
  repo: NonEmpty,
  advisoryId: NonEmpty,
  packageName: NpmPackageNameSchema,
  severity: SeveritySchema,
  state: RunStateSchema,
  attemptCount: z.number().int().min(0).max(3),
  mode: ModeSchema,
  trigger: TriggerTypeSchema,
  reasonCode: ErrorCodeSchema.optional(),
  updatedAt: TimestampSchema,
});
export type RunSummary = z.infer<typeof RunSummarySchema>;
