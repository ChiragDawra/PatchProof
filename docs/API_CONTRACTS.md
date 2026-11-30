# API and Shared Contracts

Contract version: 2 (v3 pack). Supersedes contract version 1.

Canonical implementation: packages/contracts/src/
Files: schemas.ts, interfaces.ts, states.ts, gates.ts, errors.ts, events.ts, index.ts

Use Zod runtime schemas and infer TypeScript types from them.
Every JSON stored in SQLite or crossing a package boundary is parsed with
these schemas. The TypeScript below specifies fields and semantics.

## 1. Enums

```ts
type Mode = "sandbox" | "github";

type TriggerType =
  | "dependabot_alert"       // webhook: dependabot_alert created|reintroduced
  | "dependabot_pr_failure"  // webhook: check_suite completed=failure on dependabot/* branch
  | "poller"                 // periodic open-alert listing
  | "sandbox"                // registered fixture
  | "manual_retry";          // operator retry of a FAILED/CANCELLED run

type RunState =
  | "QUEUED" | "TRIAGING" | "BASELINING" | "BUMPING"
  | "VERIFYING" | "REPAIRING" | "READY_TO_PUBLISH"
  | "PUBLISHING" | "RECONCILING"
  | "SUCCEEDED" | "ABSTAINED" | "FAILED"
  | "CANCELLED" | "NEEDS_REVIEW" | "SUPERSEDED";

const TERMINAL_STATES = ["SUCCEEDED","ABSTAINED","FAILED","CANCELLED","NEEDS_REVIEW","SUPERSEDED"];

type GateStatus = "PASS" | "FAIL" | "UNKNOWN" | "NOT_APPLICABLE";

type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | "UNKNOWN";

type Actor = "intake" | "orchestrator" | "policy" | "agent" | "model"
           | "verifier" | "knowledge" | "github" | "operator" | "system";
```

### Allowed transitions (states.ts)

```ts
const TRANSITIONS: Record<RunState, RunState[]> = {
  QUEUED:           ["TRIAGING", "CANCELLED", "FAILED"],
  TRIAGING:         ["BASELINING", "ABSTAINED", "CANCELLED", "FAILED"],
  BASELINING:       ["BUMPING", "ABSTAINED", "CANCELLED", "FAILED"],
  BUMPING:          ["VERIFYING", "ABSTAINED", "CANCELLED", "FAILED"],
  VERIFYING:        ["READY_TO_PUBLISH", "REPAIRING", "ABSTAINED", "CANCELLED", "FAILED"],
  REPAIRING:        ["VERIFYING", "ABSTAINED", "CANCELLED", "FAILED"],
  READY_TO_PUBLISH: ["PUBLISHING", "SUPERSEDED", "ABSTAINED", "CANCELLED", "FAILED"],
  PUBLISHING:       ["SUCCEEDED", "RECONCILING", "NEEDS_REVIEW"],
  RECONCILING:      ["SUCCEEDED", "FAILED", "NEEDS_REVIEW"],
  SUCCEEDED: [], ABSTAINED: [], FAILED: [], CANCELLED: [], NEEDS_REVIEW: [], SUPERSEDED: [],
};
```

PUBLISHING cannot go directly to CANCELLED: a dispatched write must be reconciled.

## 2. Gates (gates.ts)

```ts
type GateName =
  // baseline
  | "SCOPE_SUPPORTED" | "LOCKFILE_HYGIENE" | "BASELINE_INSTALL" | "BASELINE_BUILD"
  | "BASELINE_TESTS" | "BASELINE_STABILITY" | "TARGET_PRESENT"
  // candidate
  | "PATCH_POLICY" | "CANDIDATE_DIGEST_MATCH" | "PROTECTED_FILES_UNCHANGED"
  | "LOCKFILE_SCOPE" | "CANDIDATE_INSTALL" | "CANDIDATE_BUILD" | "CANDIDATE_TESTS"
  | "TEST_SET_PRESERVED" | "TARGET_REMOVED" | "NO_NEW_KNOWN_VULNERABILITIES"
  | "TARGET_EXERCISED"
  // publication (control plane)
  | "BASE_SHA_CURRENT" | "ALERT_STILL_OPEN" | "NO_OPEN_DUPLICATE_PR"
  | "STOP_INACTIVE" | "PUBLICATION_INTENT_VALID" | "PUBLISHED_TREE_MATCH";

interface GateSpec {
  name: GateName;
  phase: "baseline" | "candidate" | "publish" | "post_publish";
  mandatory: boolean;
  notApplicableAllowed: boolean | "sandbox_only";
}
```

GATE_SPECS is a constant table matching SYSTEM_DESIGN.md section 10.
TARGET_EXERCISED is the only non-mandatory gate. ALERT_STILL_OPEN may be
NOT_APPLICABLE only in sandbox mode.

### Gate semantics

| Gate | PASS means |
|---|---|
| SCOPE_SUPPORTED | Single package.json at root, package-lock.json v2/v3, no workspaces, target is a direct dependency (dependencies or devDependencies) with a supported spec, exactly one supported test profile |
| LOCKFILE_HYGIENE | Every package entry has `resolved` under https://registry.npmjs.org/ and an `integrity`; no git/file/link entries; no `hasInstallScript` outside allowlist |
| BASELINE_INSTALL / CANDIDATE_INSTALL | `npm ci --offline --ignore-scripts` exit 0 |
| BASELINE_BUILD / CANDIDATE_BUILD | Every applicable build profile exit 0. NOT_APPLICABLE when no profile applies |
| BASELINE_TESTS | Test profile exit 0, failed = 0, total > 0, counts consistent with exit code |
| BASELINE_STABILITY | Two baseline test runs produce the same set of test case IDs with the same statuses |
| TARGET_PRESENT | At least one lockfile instance of the target package is inside an affected range of the triggering advisory (OSV, or labelled fixture data in sandbox) |
| PATCH_POLICY | Policy engine accepted every edit (section 6) |
| CANDIDATE_DIGEST_MATCH | Evaluator-recomputed digest equals CandidatePatch.digest |
| PROTECTED_FILES_UNCHANGED | No edit touches a protected path; computed from the patch, not the workspace |
| LOCKFILE_SCOPE | Structural lockfile diff only changes the target package entries and packages added/removed/changed inside the target's dependency closure; root package entry only changes the target spec |
| CANDIDATE_TESTS | Test profile exit 0, failed = 0, counts consistent |
| TEST_SET_PRESERVED | Every baseline PASSED test case ID exists and PASSED in candidate; skipped+todo count not increased |
| TARGET_REMOVED | No lockfile instance of the target (any depth) remains in any affected range of the triggering advisory |
| NO_NEW_KNOWN_VULNERABILITIES | Same-session OSV scan of baseline and candidate lockfiles: candidate advisory set (by id and aliases) is a subset of baseline set minus the target |
| TARGET_EXERCISED | V8 coverage shows at least one executed file under node_modules/<target>/ (advisory) |
| BASE_SHA_CURRENT | Remote default branch head equals pinned base SHA |
| ALERT_STILL_OPEN | GitHub alert state is open (github mode) |
| NO_OPEN_DUPLICATE_PR | No open PR carries a patchproof marker for the same repo, advisory and package |
| STOP_INACTIVE | Global stop false and run cancel_requested false, read immediately before each write |
| PUBLICATION_INTENT_VALID | Intent row exists, matches run, digest and base SHA, status PENDING or resumable |
| PUBLISHED_TREE_MATCH | Every blob SHA in the created tree for edited paths equals the locally computed git blob SHA |

Unknown or missing evidence is UNKNOWN, never PASS.
A report with a missing, duplicate, UNKNOWN or FAIL mandatory gate cannot
authorize publication. NOT_APPLICABLE counts as satisfied only where
GateSpec allows it.

## 3. Core schemas (schemas.ts)

```ts
interface RepoRef {
  id: string;                 // uuid
  providerRepoId: string;     // GitHub repo id or "fixture:<fixtureId>"
  owner: string;
  name: string;
  defaultBranch: string;
  installationId?: string;
  mode: Mode;
}

interface NormalizedAlert {
  schemaVersion: 2;
  trigger: TriggerType;
  deliveryId: string;          // webhook delivery id, poller "poll:<alertNumber>:<updatedAt>", or sandbox uuid
  externalAlertId: string;     // Dependabot alert number or fixture alert id
  repo: RepoRef;
  advisoryId: string;          // GHSA id preferred
  aliases: string[];           // CVE ids etc.
  packageName: string;
  ecosystem: "npm";
  vulnerableRange: string;     // as reported
  firstPatchedVersion: string | null;
  severity: Severity;
  dependabotPrNumber?: number; // when trigger = dependabot_pr_failure
  synthetic: boolean;          // true for fixture-only advisory data
}

interface SnapshotRef {
  repoId: string;
  baseSha: string;
  snapshotId: string;
  sha256: string;              // digest of the normalized snapshot archive
}

interface ContentRef {          // large content lives in the artifact store
  sha256: string;
  sizeBytes: number;
}

interface FileEdit {
  path: string;                 // posix, relative, normalized, no .., no leading /
  operation: "replace";         // existing files only in P0
  beforeSha256: string;
  afterSha256: string;
  afterGitBlobSha: string;      // sha1 of "blob <len>\0<content>"
  content: ContentRef;
  origin: "dependency_bump" | "repair_agent";
}

interface CandidatePatch {
  baseSha: string;
  attempt: 1 | 2 | 3;
  targetPackage: string;
  fromVersion: string;
  toVersion: string;
  majorUpgrade: boolean;
  edits: FileEdit[];
  digest: string;               // see section 5
}

interface Hunk {                // model-facing repair format
  path: string;
  find: string;                 // must occur exactly once in base content
  replace: string;
}

interface GateResult {
  name: GateName;
  status: GateStatus;
  durationMs: number;
  reasonCode?: ErrorCode;
  summary: string;              // one human line, never raw untrusted text
  evidence: Record<string, unknown>;
}

interface ScanFinding {
  advisoryId: string;
  aliases: string[];
  packageName: string;
  version: string;
  lockfilePath: string;         // e.g. "node_modules/a/node_modules/lodash"
}

interface TestCase {
  id: string;                   // sha256(file + "::" + fullName)
  file: string;
  fullName: string;
  status: "passed" | "failed" | "skipped" | "todo";
  durationMs?: number;
  failureMessage?: string;      // redacted, truncated to 2 KiB
}

interface TestRunResult {
  profile: "node_test" | "vitest" | "jest";
  exitCode: number;
  passed: number;
  failed: number;
  skipped: number;
  todo: number;
  total: number;
  cases: TestCase[];
  reporterSha256: string;
  consistent: boolean;          // counts agree with exit code and stdout summary
}

interface DependencyChange {
  lockfilePath: string;
  name: string;
  from: string | null;
  to: string | null;
  kind: "added" | "removed" | "changed";
  inTargetClosure: boolean;
}

interface Diagnostic {
  kind: "type_error" | "test_failure" | "build_error" | "install_error";
  file?: string;
  line?: number;
  code?: string;                // e.g. TS2339
  message: string;              // redacted, <= 2 KiB
  testName?: string;
}

interface EnvFingerprint {
  patchproofCommit: string;
  workerImageDigest: string;
  nodeVersion: string;
  npmVersion: string;
  osvFetchedAt: string;         // ISO-8601 UTC
  osvResponseSha256: string;
  registryFetchedAt: string;
  advisoryDataSource: "osv_live" | "osv_recorded" | "fixture_synthetic";
}

interface BaselineReport {
  baseSha: string;
  snapshotSha256: string;
  gates: GateResult[];
  findings: ScanFinding[];
  tests: TestRunResult[];       // exactly 2 when tests ran
  protectedPaths: string[];
  lockfileSha256: string;
  env: EnvFingerprint;
  evidenceDigest: string;
}

interface VerificationReport {
  baseSha: string;
  candidateDigest: string;
  attempt: 1 | 2 | 3;
  gates: GateResult[];
  baselineFindings: ScanFinding[];   // rescanned in the same session
  candidateFindings: ScanFinding[];
  tests: TestRunResult[];
  dependencyChanges: DependencyChange[];
  diagnostics: Diagnostic[];
  repairable: boolean;
  env: EnvFingerprint;
  evidenceDigest: string;
}

interface TriageDecision {
  eligible: boolean;
  score: number;
  reasonCode?: ErrorCode;
  selectedVersion?: string;
  majorUpgrade?: boolean;
  rejectedVersions: Array<{ version: string; reason: string }>;
  dataConflicts: string[];
}
```

## 4. Agent contracts

```ts
type AgentToolName =
  | "list_files" | "read_file" | "search_code" | "read_dependency_file"
  | "read_changelog" | "get_diagnostics" | "propose_patch" | "abstain";

interface AgentBudget {
  maxToolCalls: number;        // default 25
  maxProposals: number;        // default 2
  maxWallClockMs: number;      // default 300000
  maxEditedFiles: number;      // default 5
  maxChangedLines: number;     // default 200
}

interface RepairSessionInput {
  runId: string;
  snapshot: SnapshotRef;
  packageName: string;
  fromVersion: string;
  toVersion: string;
  majorUpgrade: boolean;
  initialDiagnostics: Diagnostic[];
  editableRoots: string[];     // e.g. ["src", "lib"]
  budget: AgentBudget;
}

interface AgentStep {
  seq: number;
  tool: AgentToolName;
  inputRedacted: Record<string, unknown>;
  resultSummary: string;
  ok: boolean;
  durationMs: number;
}

interface ModelCallRecord {
  model: string;
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsdEstimate: number;
  durationMs: number;
}

type RepairOutcome =
  | { kind: "verified_candidate"; candidate: CandidatePatch; report: VerificationReport }
  | { kind: "abstained"; reasonCode: ErrorCode; diagnosis: string }
  | { kind: "budget_exhausted"; lastReport?: VerificationReport };
```

The agent package receives a `verifyProposal(hunks)` callback from the
orchestrator. That callback runs policy, then the sandbox, and returns a summary.
The agent never calls the sandbox or GitHub directly.

## 5. Candidate digest

```text
digest = sha256( canonical_json({
  v: 1,
  baseSha,
  edits: sorted_by_path(edits).map(e => [e.path, e.operation, e.beforeSha256, e.afterSha256])
}))
```

canonical_json: UTF-8, keys sorted, no insignificant whitespace.
The worker-side evaluator recomputes it from actual file bytes.

## 6. Patch policy (packages/policy)

An edit is accepted only if every rule passes:

1. Path is normalized POSIX, relative, no `..`, not absolute, no NUL, no
   backslash, exists in the snapshot as a regular file (not symlink).
2. `beforeSha256` equals the snapshot file digest.
3. Origin `dependency_bump` may touch only `package.json` and `package-lock.json`.
   package.json: structural JSON diff, only the target's spec value in its
   existing dependency section may change.
4. Origin `repair_agent` may touch only files under `editableRoots`, with
   extensions .js .mjs .cjs .ts .mts .cts .jsx .tsx, that are not protected and
   that either import the target package or appear in a diagnostic.
5. Protected paths (never editable by any origin, except rule 3):
   - `**/*.test.*`, `**/*.spec.*`, `test/**`, `tests/**`, `__tests__/**`, `__mocks__/**`
   - `**/vitest.config.*`, `**/jest.config.*`, `**/vite.config.*`, `**/setupTests.*`
   - `tsconfig*.json`, `.babelrc*`, `babel.config.*`, `.swcrc`
   - `package.json` and `package-lock.json` (except rule 3)
   - `.npmrc`, `.yarnrc*`, `.nvmrc`, `.node-version`
   - `.github/**`, `Dockerfile*`, `docker-compose*`, `.env*`
   - `**/*.pem`, `**/*.key`, `**/secrets*`, `SECURITY.md`, `CODEOWNERS`
6. Added lines in repair edits must not match the deny patterns:
   `process.env`, `NODE_ENV`, `VITEST`, `JEST_WORKER_ID`, `child_process`,
   `require('net'|'http'|'https'|'dgram'|'tls')` and the equivalent imports,
   `fetch(`, `XMLHttpRequest`, `WebSocket`, `eval(`, `new Function`,
   `fs.write`, `fs.rm`, `fs.unlink`, `writeFile`, `globalThis`, `__proto__`,
   `Object.prototype`, `process.exit`, `process.on(`, URLs (`https?://`),
   base64-looking strings of 80 or more characters.
7. New import or require specifiers in repair edits must be the target package,
   its subpaths, or a specifier already imported in the same file.
8. Budgets: at most 5 repair files, at most 200 changed lines (added plus
   removed, measured on the unified diff), no duplicate paths across edits.

Policy returns `{accepted: boolean, violations: Array<{rule, path, detail}>}`.
Violations are shown to the agent (so it can retry once) and recorded as
POLICY_DENIED events.

## 7. Adapter interfaces (interfaces.ts)

```ts
interface KnowledgeAdapter {
  advisoriesFor(pkg: string, signal: AbortSignal): Promise<{ vulns: OsvVuln[]; fetchedAt: string; sha256: string }>;
  packument(pkg: string, signal: AbortSignal): Promise<Packument>;
  selectVersion(alert: NormalizedAlert, resolvedVersion: string, declaredSpec: string,
                opts: { allowMajor: boolean }, signal: AbortSignal): Promise<TriageDecision>;
  packageDocs(pkg: string, version: string, signal: AbortSignal): Promise<Array<{ path: string; sha256: string; content: ContentRef }>>;
  changelog(pkg: string, from: string, to: string, signal: AbortSignal): Promise<string>;
}

interface SandboxAdapter {
  baseline(ctx: RunContext, signal: AbortSignal): Promise<BaselineReport>;
  prepareBump(ctx: RunContext, baseline: BaselineReport, toVersion: string,
              signal: AbortSignal): Promise<CandidatePatch>;
  verify(ctx: RunContext, candidate: CandidatePatch, baseline: BaselineReport,
         signal: AbortSignal): Promise<VerificationReport>;
  readSnapshotFile(snapshot: SnapshotRef, path: string): Promise<string | null>;
  listSnapshotFiles(snapshot: SnapshotRef): Promise<string[]>;
  kill(runId: string): Promise<{ killed: number; durationMs: number }>;
  cleanup(runId: string): Promise<void>;
}

interface RepairAgent {
  run(input: RepairSessionInput,
      deps: { verifyProposal(hunks: Hunk[], rationale: string): Promise<ProposalResult>;
              tools: AgentToolHost },
      signal: AbortSignal): Promise<RepairOutcome>;
}

interface GitHubAdapter {
  listOpenAlerts(repo: RepoRef, signal: AbortSignal): Promise<NormalizedAlert[]>;
  alertState(repo: RepoRef, externalAlertId: string, signal: AbortSignal): Promise<"open" | "dismissed" | "fixed" | "auto_dismissed">;
  snapshot(repo: RepoRef, signal: AbortSignal): Promise<SnapshotRef>;
  currentBaseSha(repo: RepoRef, signal: AbortSignal): Promise<string>;
  findOpenPatchProofPr(repo: RepoRef, advisoryId: string, pkg: string, signal: AbortSignal): Promise<PublicationReceipt | null>;
  publish(request: PublicationRequest, signal: AbortSignal): Promise<PublicationReceipt>;
  reconcile(request: PublicationRequest, signal: AbortSignal): Promise<ReconciliationResult>;
  comment(repo: RepoRef, prNumber: number, body: string, marker: string, signal: AbortSignal): Promise<{ commentId: number }>;
}

interface RunContext {
  runId: string;
  generation: number;
  alert: NormalizedAlert;
  snapshot: SnapshotRef;
}

interface PublicationRequest {
  runId: string;
  repo: RepoRef;
  expectedBaseSha: string;
  candidate: CandidatePatch;
  verification: VerificationReport;
  branchName: string;          // patchproof/<runId>
  title: string;
  body: string;
  labels: string[];
  marker: string;
}

interface PublicationReceipt {
  branchName: string;
  commitSha: string;
  treeSha: string;
  blobShas: Record<string, string>;  // path -> blob sha returned by GitHub
  prNumber: number;
  prUrl: string;
  simulated: boolean;                // true in sandbox
}

type ReconciliationResult =
  | { status: "FOUND"; receipt: PublicationReceipt }
  | { status: "ABSENT" }
  | { status: "CONFLICT"; detail: string }
  | { status: "UNKNOWN"; detail: string };
```

Every adapter has a real implementation and a sandbox implementation behind the
same interface. Sandbox implementations label their outputs (`simulated`,
`advisoryDataSource`, `model: "fixture"`).

## 8. Evidence bundle

`GET /runs/:id/evidence` returns:

```ts
interface EvidenceBundle {
  schemaVersion: 2;
  runId: string;
  generation: number;
  mode: Mode;
  alert: NormalizedAlert;
  triage: TriageDecision;
  snapshot: SnapshotRef;
  baseline: BaselineReport;
  attempts: Array<{ candidate: CandidatePatch; report: VerificationReport }>;
  agent?: { steps: AgentStep[]; modelCalls: ModelCallRecord[]; outcome: RepairOutcome["kind"] };
  publicationGates: GateResult[];
  receipt?: PublicationReceipt;
  finalState: RunState;
  reasonCode?: ErrorCode;
  auditHeadHash: string;           // hash of last audit event for this run
  generatedAt: string;
}
```

Redacted. It never contains credentials or full private source, and it contains
file content only for edited files.

## 9. HTTP routes

Base path: /api/v1. All routes except /health, /ready and /webhooks/github require
an operator session in github mode. In sandbox mode reads are open on localhost;
writes still require the session.

| Method | Path | Behavior |
|---|---|---|
| GET | /health | Liveness |
| GET | /ready | DB, Docker, worker image, knowledge reachability, mode |
| POST | /auth/session | Exchange OPERATOR_TOKEN for an httpOnly SameSite=Strict cookie |
| POST | /webhooks/github | Signed raw webhook intake |
| POST | /sandbox/runs | Start registered fixture `{fixtureId}` |
| GET | /runs | Paginated summaries `?state=&cursor=` |
| GET | /runs/:id | Run, gates, attempts, triage |
| GET | /runs/:id/events | SSE, id = seq, supports Last-Event-ID |
| GET | /runs/:id/evidence | EvidenceBundle |
| GET | /runs/:id/trace | JSONL audit events with hash chain |
| POST | /runs/:id/cancel | Request cancellation |
| POST | /runs/:id/retry | New generation for FAILED/CANCELLED/INTERRUPTED |
| GET | /system/status | Stop flag, active run, containers, poller state |
| POST | /system/stop | Global stop; returns stopLatencyMs when complete |
| POST | /system/resume | Explicit resume |
| GET | /metrics | Aggregates (see PRD success metrics) |
| GET | /trap/results | Latest Trap Pack results JSON |

State-changing POSTs require header `X-PatchProof-CSRF: 1` in addition to the
cookie. EventSource uses the cookie (it cannot send headers).

Error envelope, status codes: unchanged from v1 (400, 401, 403, 404, 409, 429, 503).

## 10. Audit events (events.ts)

```ts
interface AuditEvent {
  schemaVersion: 2;
  seq: number;
  runId: string | null;
  type: EventType;
  actor: Actor;
  timestamp: string;     // ISO-8601 UTC
  payload: Record<string, unknown>;
  prevHash: string;      // hex; "0"*64 for first event
  hash: string;          // sha256(prevHash + canonical_json({seq,runId,type,actor,timestamp,payload}))
}

type EventType =
  | "RUN_CREATED" | "STATE_CHANGED" | "TRIAGE_DECISION" | "DATA_CONFLICT"
  | "ATTEMPT_STARTED" | "GATE_COMPLETED" | "CONTAINER_STARTED" | "CONTAINER_KILLED"
  | "AGENT_STEP" | "MODEL_CALL" | "INJECTION_SUSPECTED"
  | "PATCH_PROPOSED" | "POLICY_DENIED"
  | "PUBLICATION_INTENT" | "GITHUB_CALL" | "GITHUB_CALL_DENIED" | "PR_CREATED"
  | "COMMENT_POSTED" | "RECONCILIATION"
  | "CANCEL_REQUESTED" | "GLOBAL_STOP_CHANGED" | "STOP_COMPLETED"
  | "SUPERSEDED" | "ABSTAINED" | "RUN_FINISHED";
```

Payload schemas per type are defined in events.ts. Payloads never carry raw
untrusted text longer than 512 characters; longer content is referenced by
artifact sha256.

## 11. Error and reason codes (errors.ts)

```text
UNSUPPORTED_REPO            UNSUPPORTED_DEPENDENCY      UNSUPPORTED_TEST_PROFILE
INVALID_ALERT               TARGET_NOT_PRESENT          NO_SAFE_FIXED_VERSION
MAJOR_NOT_ALLOWED           NO_TESTS                    BASELINE_FAILED
BASELINE_FLAKY              INSTALL_SCRIPT_REQUIRED     LOCKFILE_UNSAFE
SCAN_UNAVAILABLE            DATA_CONFLICT_UNRESOLVED    PATCH_REJECTED
LOCKFILE_OUT_OF_SCOPE       TRANSITIVE_REMAINS          NEW_VULNERABILITY
TEST_SET_REDUCED            VERIFICATION_FAILED         NOT_REPAIRABLE
MODEL_OUTPUT_INVALID        MODEL_REFUSAL               MODEL_UNAVAILABLE
MODEL_ABSTAINED             BUDGET_EXCEEDED             ATTEMPT_LIMIT
ALERT_CLOSED                DUPLICATE_OPEN_PR           STALE_BASE
STOP_ACTIVE                 CANCELLED                   TIMEOUT
INTERRUPTED                 PUBLICATION_FAILED          PUBLICATION_UNKNOWN
TREE_MISMATCH               BRANCH_CONFLICT             POLICY_DENIED_GITHUB_CALL
RATE_LIMITED                INTERNAL_ERROR              NOT_IMPLEMENTED
```

## 12. Compatibility rules

No member redefines these contracts locally. Breaking changes need lead approval,
a contract PR, consumer updates and green contract tests. Additive fields need
defaults and consumer tests.

## 13. Scaffold amendments (additive, 2026-11-28)

Implemented in packages/contracts during scaffold; consumers already use them.

- `EnvFingerprint.executor: "docker_worker" | "smoke"`. Smoke evidence (SmokeSandboxAdapter)
  must never authorize a live publication; the publication predicate checks it.
- `GateSpec.phases: GatePhase[]` replaces the single `phase` field, because LOCKFILE_HYGIENE
  runs in both baseline and candidate. `GateSpec.computedBy` added.
- `ProposalResult.verified: boolean`: decided by the control plane, never by the agent.
- Adapter labels: `SandboxAdapter.executor`, `GitHubAdapter.simulated`,
  `KnowledgeAdapter.source`, `RepairAgent.kind`.
- `RepairAgentDeps` (verifyProposal, tools, onStep, onModelCall) and `AgentToolHost`.
- Error codes added: CONFIG_INVALID, INVALID_INPUT, UNAUTHORIZED, FORBIDDEN, NOT_FOUND,
  CONFLICT, ILLEGAL_TRANSITION. HTTP 501 for NOT_IMPLEMENTED.
- Helpers: `throwIfAborted`, `notImplemented`, `canonicalJson`; Node-only
  `@patchproof/contracts/hash` (sha256Hex, gitBlobSha, computeCandidateDigest, computeAuditHash).
- Migration 001 omits PRAGMA lines; connection.ts sets them (journal_mode cannot change inside
  the migration transaction).
- `ContentStore` interface (`put(content) -> ContentRef`, `get(sha256)`): one content-addressed
  store shared by sandbox, policy, agent and publication. `SmokeSandboxOptions.store` writes to it.
- `EvidenceBundle.triage`, `.snapshot`, `.baseline` are optional: absent when a run ended before
  the stage that produces them (early abstention, triage rejection).
- Migration 002: `runs.snapshot_json`, `publication_intents.receipt_json`, `runs_alert_idx`.
- Extra read route `GET /api/v1/sandbox/fixtures` lists registered sandbox scenarios.

## 14. Integration amendments (additive, 2026-11-30)

- `SandboxRunResponse.runIds`: every run a fixture queued (triage-backlog queues three); the
  first equals `runId`. `GET /api/v1/sandbox/fixtures` lists smoke scenarios (prefixed `SMOKE:`)
  and ready repository fixtures from `fixtures/registry.json`; the latter run on the Docker worker.
- `GET /api/v1/system/status` adds `poller` (`PollerStatus` or null outside github mode).
- `GET /api/v1/ready` reports the Docker worker check (`checks.worker`) and sets `canVerify` only
  when the worker image is present and exec-container networking is isolated.
- `POST /api/v1/webhooks/github` is live: raw-body HMAC verification, 401 on a bad signature,
  202 with `{ runIds }` otherwise; 503 when `GITHUB_WEBHOOK_SECRET` is not configured.
- Model providers: `MODEL_PROVIDER=auto|fixture|anthropic|gemini`. Gemini runs behind the same
  repair loop, tools, budgets and validation (`GeminiModelClient` translates each turn).
