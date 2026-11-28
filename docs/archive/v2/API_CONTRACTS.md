# API and Shared Contracts

Contract version: 1

Canonical implementation: packages/contracts/src/

Files:
- schemas.ts
- interfaces.ts
- states.ts
- errors.ts
- index.ts

Use Zod runtime schemas and infer TypeScript types from them.
The following interfaces specify required fields and semantics.

## Core types

```ts
type Mode = "sandbox" | "github";

type RunState =
  | "QUEUED" | "BASELINING" | "PLANNING"
  | "VERIFYING" | "REPAIRING" | "READY_TO_PUBLISH"
  | "PUBLISHING" | "RECONCILING" | "SUCCEEDED"
  | "FAILED" | "CANCELLED" | "NEEDS_REVIEW";

type GateStatus = "PASS" | "FAIL" | "UNKNOWN";

interface RepoRef {
  id: string;
  providerRepoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  installationId?: string;
  mode: Mode;
}

interface NormalizedAlert {
  schemaVersion: 1;
  deliveryId: string;
  externalAlertId: string;
  repo: RepoRef;
  advisoryId: string;
  aliases: string[];
  packageName: string;
  vulnerableVersion: string;
  fixedVersion: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | "UNKNOWN";
}

interface SnapshotRef {
  repoId: string;
  baseSha: string;
  snapshotId: string;
  sha256: string;
}

interface FileEdit {
  path: string;
  operation: "replace";
  expectedBeforeSha256: string;
  content: string;
}

interface CandidatePatch {
  baseSha: string;
  edits: FileEdit[];
  digest: string;
  attempt: 1 | 2;
}

interface GateResult {
  name: string;
  status: GateStatus;
  durationMs: number;
  evidence: Record<string, unknown>;
}

interface ScanFinding {
  advisoryId: string;
  aliases: string[];
  packageName: string;
  version: string;
}

interface TestResult {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  exitCode: number;
}

interface BaselineReport {
  baseSha: string;
  supported: boolean;
  gates: GateResult[];
  findings: ScanFinding[];
  tests: TestResult[];
  protectedHashes: Record<string, string>;
  evidenceDigest: string;
}

interface VerificationReport {
  baseSha: string;
  candidateDigest: string;
  attempt: 1 | 2;
  gates: GateResult[];
  findings: ScanFinding[];
  tests: TestResult[];
  protectedHashes: Record<string, string>;
  repairable: boolean;
  diagnostics: string[];
  evidenceDigest: string;
}

interface RunContext {
  runId: string;
  alert: NormalizedAlert;
  snapshot: SnapshotRef;
}

interface RepairContext {
  runId: string;
  packageName: string;
  oldVersion: string;
  newVersion: string;
  diagnostics: string[];
  files: Array<{
    path: string;
    sha256: string;
    content: string;
  }>;
}

interface RepairProposal {
  edits: FileEdit[];
  explanation: string;
}

interface PublicationRequest {
  runId: string;
  repo: RepoRef;
  expectedBaseSha: string;
  candidate: CandidatePatch;
  verification: VerificationReport;
  branchName: string;
  title: string;
  body: string;
}

interface PublicationReceipt {
  branchName: string;
  commitSha: string;
  prNumber: number;
  prUrl: string;
}

type ReconciliationResult =
  | { status: "FOUND"; receipt: PublicationReceipt }
  | { status: "ABSENT" }
  | { status: "CONFLICT" }
  | { status: "UNKNOWN" };
```

## Adapter contracts

```ts
interface SandboxAdapter {
  baseline(
    ctx: RunContext,
    signal: AbortSignal
  ): Promise<BaselineReport>;

  prepareBump(
    ctx: RunContext,
    baseline: BaselineReport,
    signal: AbortSignal
  ): Promise<CandidatePatch>;

  verify(
    ctx: RunContext,
    candidate: CandidatePatch,
    baseline: BaselineReport,
    signal: AbortSignal
  ): Promise<VerificationReport>;

  repairContext(
    ctx: RunContext,
    candidate: CandidatePatch,
    report: VerificationReport,
    signal: AbortSignal
  ): Promise<RepairContext>;

  cleanup(runId: string): Promise<void>;
}

interface RepairModelAdapter {
  propose(
    ctx: RepairContext,
    signal: AbortSignal
  ): Promise<RepairProposal>;
}

interface GitHubAdapter {
  snapshot(
    repo: RepoRef,
    signal: AbortSignal
  ): Promise<SnapshotRef>;

  currentBaseSha(
    repo: RepoRef,
    signal: AbortSignal
  ): Promise<string>;

  publish(
    request: PublicationRequest,
    signal: AbortSignal
  ): Promise<PublicationReceipt>;

  reconcile(
    request: PublicationRequest,
    signal: AbortSignal
  ): Promise<ReconciliationResult>;
}
```

SnapshotRef identifies an immutable artifact in a trusted shared
snapshot store. It is not a user-controlled arbitrary filesystem path.

## Required baseline gates

- SCOPE_SUPPORTED
- BASELINE_INSTALL
- BASELINE_BUILD
- BASELINE_TESTS
- BASELINE_STABILITY
- TARGET_PRESENT

## Required candidate gates

- PATCH_POLICY
- CANDIDATE_INSTALL
- LOCKFILE_CONSISTENCY
- CANDIDATE_BUILD
- CANDIDATE_TESTS
- TEST_COUNT_PRESERVED
- TARGET_REMOVED
- NO_NEW_KNOWN_VULNERABILITIES
- PROTECTED_FILES_UNCHANGED
- CANDIDATE_DIGEST_MATCH

A report with missing, duplicate, unknown or failing mandatory
gates cannot authorize publication.

Control plane additionally checks:
BASE_SHA_CURRENT, STOP_INACTIVE, PUBLICATION_INTENT_VALID.

## HTTP routes

Base path: /api/v1

| Method | Path | Behavior |
|---|---|---|
| GET | /health | Process liveness |
| GET | /ready | Dependency readiness |
| POST | /webhooks/github | Signed raw webhook intake |
| POST | /sandbox/runs | Start allow-listed fixture |
| GET | /runs | Paginated run summaries |
| GET | /runs/:id | Run and gate details |
| GET | /runs/:id/events | SSE event stream |
| GET | /runs/:id/evidence | Redacted evidence JSON |
| POST | /runs/:id/cancel | Request cancellation |
| GET | /system/status | Stop flag and worker status |
| POST | /system/stop | Enable global stop |
| POST | /system/resume | Explicit operator resume |

### Sandbox trigger

Request:

```json
{"fixtureId":"compatibility-repair"}
```

Response: HTTP 202

```json
{"runId":"uuid","state":"QUEUED","duplicate":false}
```

Only registered fixture IDs are accepted.
No arbitrary URL, repository path or shell command.

### Error envelope

```json
{
  "error": {
    "code": "BASELINE_FAILED",
    "message": "Baseline tests failed",
    "requestId": "uuid"
  }
}
```

Use:
- 400 invalid input.
- 401 authentication failure.
- 403 policy denial.
- 404 unknown run.
- 409 conflicting state.
- 429 rate limit.
- 503 global stop or unavailable dependency.

### Audit event

```json
{
  "schemaVersion": 1,
  "seq": 42,
  "runId": "uuid",
  "type": "GATE_COMPLETED",
  "actor": "verifier",
  "timestamp": "2026-11-28T00:00:00Z",
  "payload": {
    "gate": "TARGET_REMOVED",
    "status": "PASS"
  }
}
```

Event types:
RUN_CREATED, STATE_CHANGED, GATE_COMPLETED,
PATCH_PROPOSED, POLICY_DENIED, ATTEMPT_STARTED,
PUBLICATION_INTENT, PR_CREATED, RECONCILIATION,
CANCEL_REQUESTED, GLOBAL_STOP_CHANGED, RUN_FINISHED.

SSE uses seq as event ID and supports Last-Event-ID.

## Error codes

UNSUPPORTED_REPO
UNSUPPORTED_DEPENDENCY
INVALID_ALERT
TARGET_NOT_PRESENT
NO_SAFE_FIXED_VERSION
BASELINE_FAILED
BASELINE_FLAKY
INSTALL_SCRIPT_REQUIRED
SCAN_UNAVAILABLE
PATCH_REJECTED
VERIFICATION_FAILED
MODEL_OUTPUT_INVALID
ATTEMPT_LIMIT
STALE_BASE
STOP_ACTIVE
CANCELLED
TIMEOUT
INTERRUPTED
PUBLICATION_FAILED
PUBLICATION_UNKNOWN
BRANCH_CONFLICT
RATE_LIMITED
INTERNAL_ERROR

## Compatibility rules

No member may redefine these contracts locally.
Lead approval is required for breaking changes.
Additive fields require defaults and consumer tests.
