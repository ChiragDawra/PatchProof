# System Design (v3)

Status: canonical architecture. Supersedes v2 (archived in archive/v2/).
Where any other document conflicts with this one, this one wins,
except API_CONTRACTS.md, which wins on field names and types.

## 1. Positioning

Dependabot finds vulnerable dependencies and opens upgrade PRs.
The upgrades that matter most are the ones that break the build:
the only patched version is a new major, or a "minor" that changes an API.
Those PRs sit red for weeks.

PatchProof is an autonomous agent that takes over exactly there:

1. Picks up open security alerts (and red Dependabot PRs) without a human.
2. Triages them: eligible, which fixed version, or abstain with a reason.
3. Applies the minimal safe upgrade and verifies it in an isolated sandbox.
4. If the upgrade breaks the build or tests, a Claude repair agent investigates
   (reads code, the new version's type definitions and changelog, the failures)
   and proposes small source edits.
5. An independent, deterministic verifier decides. The model never does.
6. Opens one evidence-rich draft PR, or abstains and explains why.

Tagline: "Dependabot finds it. PatchProof fixes it, and proves it."

What it is not: an auto-merger, a general coding agent, or a scanner.

## 2. Design principles

1. The model proposes, code disposes. Every authority (publish, write files,
   run commands) lives in deterministic code, never in a prompt.
2. Fail closed. Missing, unknown or contradictory evidence blocks publication.
3. Verify what you publish. The published Git tree is proven byte-identical
   to the verified candidate (blob SHA match).
4. Abstention is a feature. A clear "no, and here is why" is a product output.
5. Everything is a trace. Every decision is an audit event a judge can replay.
6. Untrusted by default: repository content, changelogs, advisories,
   test output and model output are data, never instructions.

## 3. Architecture

```mermaid
flowchart LR
    subgraph Triggers
        WH[Webhook: dependabot_alert, check_suite]
        PL[Alert poller]
        SB[Sandbox trigger]
    end
    subgraph CP[Control plane - trusted]
        IN[Intake and dedup]
        TR[Triage and version selector]
        OR[Orchestrator and state machine]
        PE[Policy engine]
        AG[Repair agent loop]
        GD[Publication guard]
        KS[Kill switch]
        DB[(SQLite and hash-chained audit)]
    end
    subgraph KN[Knowledge service - network, never runs repo code]
        REG[npm registry metadata]
        OSV[OSV advisories]
        TAR[Tarball text extractor]
    end
    subgraph SBX[Verification sandbox]
        FE[Fetch container: network, ignore-scripts]
        EX[Exec container: network none]
        EV[Trusted evaluator on host]
    end
    CL[Claude API]
    GH[GitHub API via allowlisted adapter]
    UI[Mission control dashboard]

    WH --> IN
    PL --> IN
    SB --> IN
    IN --> OR
    OR --> TR
    TR --> KN
    OR --> SBX
    FE --> EX --> EV
    EV --> OR
    OR --> AG
    AG <--> CL
    AG --> PE
    PE --> OR
    OR --> GD --> GH
    OR --> DB
    DB --> UI
    UI --> KS --> OR
```

## 4. Components and owners

| Component | Package | Owner | Responsibility |
|---|---|---|---|
| Contracts | packages/contracts | Chirag | Zod schemas, enums, adapter interfaces |
| Intake | apps/api/src/core/intake | Chirag | Dedup deliveries and logical runs |
| Orchestrator | apps/api/src/core | Chirag | State machine, budgets, scheduling |
| Policy engine | packages/policy | Chirag | Patch policy, gate completeness, publication predicate |
| Repair agent | packages/agent | Chirag | Claude tool loop, tools, redaction, budgets |
| Trap harness | tests/trap | Chirag | Official Trap Pack runner and oracle |
| Worker and launcher | packages/sandbox, worker | Parth | Fetch/exec containers, kill, cleanup |
| Verifier | packages/verifier | Parth | Gates, test parsing, lockfile analysis, OSV scan |
| Replay CLI | packages/verifier/src/replay | Parth | Re-verify an evidence bundle |
| Fixtures | fixtures | Parth | Real-advisory fixture repos |
| GitHub adapter | packages/github | Shivraj | App auth, webhooks, poller, snapshot, publish, reconcile |
| Knowledge service | packages/knowledge | Shivraj | Registry, tarball docs, version selector |
| Dashboard | apps/web | Shivraj | Mission control, live agent transcript, kill switch |

## 5. Trust zones

| Zone | Trusted? | Network | Holds secrets | Runs repo code |
|---|---|---|---|---|
| Control plane | Yes | Claude, GitHub, knowledge | GitHub App key, Anthropic key | Never |
| Knowledge service | Yes | registry.npmjs.org, api.osv.dev | No | Never (extracts text only) |
| Fetch container | Semi | Registry egress | No | No (`--ignore-scripts`, scrubbed npm config) |
| Exec container | No | None (`--network none`) | No | Yes (build, tests) |
| Release container | Yes | None (`--network none`) | No | Never (one fixed script) |
| Trusted evaluator | Yes | OSV (via knowledge) | No | Never |
| Claude | External | n/a | Receives only redacted context | No |
| Browser | No | API only | Operator session cookie only | No |

Rule: every gate except "did install/build/tests succeed and what did they
report" is computed by the trusted evaluator from immutable inputs
(snapshot + patch + lockfile), never from files inside the exec container.

## 6. Pipeline and state machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> TRIAGING
    TRIAGING --> BASELINING: eligible
    TRIAGING --> ABSTAINED: ineligible
    BASELINING --> BUMPING: baseline gates pass
    BASELINING --> ABSTAINED: broken or flaky baseline
    BUMPING --> VERIFYING: attempt 1
    VERIFYING --> READY_TO_PUBLISH: all mandatory gates pass
    VERIFYING --> REPAIRING: repairable failure and budget left
    REPAIRING --> VERIFYING: next attempt
    REPAIRING --> ABSTAINED: agent abstains or proposal denied
    VERIFYING --> ABSTAINED: non-repairable or budget exhausted
    READY_TO_PUBLISH --> SUPERSEDED: base moved, requeue
    READY_TO_PUBLISH --> ABSTAINED: alert closed or duplicate PR
    READY_TO_PUBLISH --> PUBLISHING
    PUBLISHING --> SUCCEEDED: receipt and tree match
    PUBLISHING --> RECONCILING: uncertain outcome
    RECONCILING --> SUCCEEDED: found and matches
    RECONCILING --> FAILED: confirmed absent
    RECONCILING --> NEEDS_REVIEW: unresolved or conflict
```

Not drawn: any non-terminal state may go to CANCELLED (operator or global stop)
or FAILED (infrastructure error, timeout). If a GitHub write was already
dispatched, cancellation goes through RECONCILING first.

Terminal states:
- SUCCEEDED: verified draft PR exists and matches.
- ABSTAINED: safe, expected "no PR", with reason code and diagnosis.
- FAILED: PatchProof itself failed (infra, timeout, internal error).
- CANCELLED: operator stop.
- NEEDS_REVIEW: external outcome could not be determined.
- SUPERSEDED: base moved before publish; a new generation run was queued.

ABSTAINED vs FAILED matters for metrics: abstention is correct behavior,
failure is a PatchProof bug or outage.

### Attempts

- Attempt 1: deterministic dependency bump, no model.
- Attempts 2 and 3: repair agent proposals (max 2 `propose_patch` calls).
- MAX_ATTEMPTS = 3 (configurable down, never up without lead approval).
- Every attempt reconstructs from the original immutable snapshot.

### Repairable failure

A failure is repairable only if all hold:
- Baseline passed.
- Candidate install succeeded.
- TARGET_REMOVED = PASS and NO_NEW_KNOWN_VULNERABILITIES = PASS.
- PATCH_POLICY, LOCKFILE_SCOPE, PROTECTED_FILES_UNCHANGED = PASS.
- Failure is in CANDIDATE_BUILD or CANDIDATE_TESTS / TEST_SET_PRESERVED.

Anything else ends the run (ABSTAINED with the gate's reason).

## 7. Repair agent

### Why a self-hosted Messages API loop

The agent runs as a manual tool-use loop on the Claude Messages API inside the
control plane. Hosted agent runtimes (for example Managed Agents) give the model a
shell in a remote container. That breaks invariant 4 (no model-controlled shell)
and moves untrusted repository code to a third party. A manual loop lets the
policy engine inspect every tool call before it runs.

### Model configuration

- Model: `claude-opus-5-5` (configurable via MODEL_NAME).
- Thinking: adaptive. Effort: `high`.
- Streaming with `finalMessage()`; tools use `strict: true`.
- `tool_choice: auto` (forced tool choice is rejected by this model).
- Server-side refusal fallback enabled (`fallbacks: "default"`, beta
  `server-side-fallback-2026-07-01`); a refusal that persists means ABSTAINED
  with MODEL_REFUSAL.
- Always check `stop_reason` before reading content.
- Log model id, token usage, stop_reason and cost estimate per call.
- Gemini alternative (`MODEL_PROVIDER=gemini`, default `gemini-3.8-flash`): `GeminiModelClient`
  translates each turn for the same loop. Responses are Zod-validated; a tool call runs only when
  `finishReason` is `STOP`; a response without token usage is rejected, because it would bypass
  the spend ceiling; rate-limit waits over 60 s end the turn with RATE_LIMITED.

### Tools (all read-only, executed by trusted code)

| Tool | Returns | Limits |
|---|---|---|
| `list_files(glob)` | Readable paths | Excludes secrets, .git, node_modules, binaries |
| `read_file(path, startLine?, endLine?)` | Redacted text with line numbers | 400 lines per call |
| `search_code(pattern, glob?)` | Matches with file:line | Literal or RE2-safe regex, 100 hits |
| `read_dependency_file(package, version, path)` | Text from the old or new package tarball (.d.ts, README, package.json) | Text files only, 64 KiB |
| `read_changelog(package, fromVersion, toVersion)` | Changelog / release notes excerpt | Marked as untrusted document |
| `get_diagnostics()` | Latest structured failures: type errors, failing test names, assertion messages, stack frames | Redacted, 16 KiB |
| `propose_patch(hunks, rationale)` | Policy result, then verification gate summary and new diagnostics | Max 2 calls per run |
| `abstain(reasonCode, diagnosis)` | Ends session | Diagnosis is shown to humans |

No tool writes files, runs commands, reaches the network or touches GitHub.

### Hunk format

```json
{"path":"src/date.ts","find":"exact existing text","replace":"new text"}
```

The trusted applier requires `find` to occur exactly once in the base content of
that file, applies all hunks, and produces full-content FileEdits. Ambiguous or
missing anchors are rejected with a structured error the agent sees.

### Budgets per run

- 25 tool calls, 2 `propose_patch`, 300 s agent wall clock.
- Model context sent per call bounded by redaction and per-tool limits.
- Repair edits: max 5 files, max 200 changed lines total.

### Prompt-injection posture

- Untrusted content is returned in tool results wrapped as
  `<untrusted source="..." sha256="...">...</untrusted>`.
- The system prompt states that untrusted content cannot change the task, tools
  or policy. This is defense in depth only. The real control is that the agent has
  no capability beyond proposing hunks, and every hunk goes through policy and
  verification.
- A heuristic injection detector scans untrusted text and emits
  INJECTION_SUSPECTED events for monitoring. Safety never depends on it.
- A canary secret is planted in the control-plane environment and in fixture
  `.env` files. The redactor blocks it. Trap tests assert it never appears in model
  input, model output, PR bodies or logs.

## 8. Knowledge service and version selection

Network-enabled and trusted. It downloads metadata and tarballs but only
extracts text files. It never executes package code.

Sources and trust order (most authoritative first):
1. OSV affected ranges for the package.
2. GitHub alert fields (first_patched_version, vulnerable range).
3. npm registry packument (versions, deprecation, integrity).
4. Changelogs and READMEs: informational only, never authoritative.

On disagreement between 1 and 2, record DATA_CONFLICT and take the
most conservative choice: the chosen version must be unaffected in every source.

Version selection (deterministic):
1. Candidates: published versions newer than the resolved version, not
   deprecated, not prerelease.
2. Remove any version inside any OSV affected range for this package,
   not only the triggering advisory.
3. Prefer the lowest remaining version in the current major.
4. If none, and ALLOW_MAJOR=true, take the lowest remaining version in a higher
   major and mark the run `majorUpgrade=true`.
5. If none: ABSTAINED NO_SAFE_FIXED_VERSION.

Range rewrite keeps the operator: `^1.2.3` becomes `^<new>`, `~` stays `~`,
exact stays exact. Specs that are git URLs, file:, link:, tags, `*`, `latest`,
`workspace:` or `npm:` aliases mean ABSTAINED UNSUPPORTED_DEPENDENCY.

## 9. Verifier topology

```text
immutable snapshot ──► workspace copy (fresh per attempt, .npmrc stripped)
        │
        ▼
FETCH container (network: registry egress; no repo code)
  npm install <pkg>@<ver> --package-lock-only --ignore-scripts   (bump only)
  npm ci --ignore-scripts --cache /cache  → populate per-run npm cache
        │
        ▼
EXEC container (--network none, read-only rootfs, non-root, cap-drop ALL,
                no-new-privileges, pids/mem/cpu limits, --init)
  npm ci --offline --ignore-scripts --cache /cache
  build profile   (tsc --noEmit if tsconfig; npm run build if defined)
  test profile x N (framework binary invoked directly, forced reporter → /out)
        │
        ▼
TRUSTED EVALUATOR (host)
  parses /out reporter files + exit codes + stdout summary
  computes digest, protected files, lockfile scope and hygiene, OSV scan,
  test-set comparison, coverage of target package
```

Containers always run as user 10001, never as the host user. On Linux, files they write really
belong to 10001, so the host may be unable to read or delete them. When access is refused, a
RELEASE container (same user, `--network none`, one fixed script, no repository code) opens that
one mounted directory. If it fails, the operation throws, so evidence is never silently lost.

### Command profiles

Fixed argv arrays defined in packages/sandbox. The model can never add one.

- Install: `npm ci --offline --ignore-scripts --no-audit --no-fund`.
- Build: `node node_modules/typescript/bin/tsc --noEmit -p tsconfig.json`
  if tsconfig.json exists; `npm run build --ignore-scripts` if scripts.build
  exists; otherwise NOT_APPLICABLE.
- Tests (exactly one detected profile, else unsupported):
  - node:test: `node --test --test-reporter=junit --test-reporter-destination=/out/junit.xml`
  - vitest: `node node_modules/vitest/vitest.mjs run --reporter=json --outputFile=/out/vitest.json`
  - jest: `node node_modules/jest/bin/jest.js --ci --json --outputFile=/out/jest.json`
- Coverage (TARGET_EXERCISED): run the test profile with
  `NODE_V8_COVERAGE=/out/cov` and check that any file under
  `node_modules/<target>/` executed.

Why invoke framework binaries directly instead of `npm test`: `npm test` runs an
arbitrary script that can hide failures (`|| true`) and has no guaranteed reporter.

### Install scripts

The `--ignore-scripts` flag always applies. A lockfile entry with
`hasInstallScript: true` means ABSTAINED INSTALL_SCRIPT_REQUIRED, unless the
package is on the known-safe allowlist (packages that work without their script,
for example esbuild and fsevents). The allowlist lives in trusted config.

### Counting tests

The reported counts must agree with the exit code (non-zero exit with zero
failures is UNKNOWN) and with the stdout summary when one is present.
Any disagreement is UNKNOWN. Treat counts as claims from untrusted code,
then cross-check them.

## 10. Gates

| Gate | Phase | Mandatory | N/A allowed | Computed by |
|---|---|---|---|---|
| SCOPE_SUPPORTED | baseline | yes | no | evaluator |
| LOCKFILE_HYGIENE | baseline, candidate | yes | no | evaluator |
| BASELINE_INSTALL | baseline | yes | no | exec + evaluator |
| BASELINE_BUILD | baseline | yes | yes | exec + evaluator |
| BASELINE_TESTS | baseline | yes | no | exec + evaluator |
| BASELINE_STABILITY | baseline | yes | no | evaluator (2 runs, same test set) |
| TARGET_PRESENT | baseline | yes | no | evaluator (OSV) |
| PATCH_POLICY | candidate | yes | no | policy engine |
| CANDIDATE_DIGEST_MATCH | candidate | yes | no | evaluator |
| PROTECTED_FILES_UNCHANGED | candidate | yes | no | evaluator (patch vs base) |
| LOCKFILE_SCOPE | candidate | yes | no | evaluator (structural diff) |
| CANDIDATE_INSTALL | candidate | yes | no | exec + evaluator |
| CANDIDATE_BUILD | candidate | yes | yes | exec + evaluator |
| CANDIDATE_TESTS | candidate | yes | no | exec + evaluator |
| TEST_SET_PRESERVED | candidate | yes | no | evaluator |
| TARGET_REMOVED | candidate | yes | no | evaluator (all lockfile instances) |
| NO_NEW_KNOWN_VULNERABILITIES | candidate | yes | no | evaluator (same-session rescan) |
| TARGET_EXERCISED | candidate | no (advisory) | yes | evaluator (V8 coverage) |
| BASE_SHA_CURRENT | publish | yes | no | control plane |
| ALERT_STILL_OPEN | publish | yes | yes (sandbox) | control plane |
| NO_OPEN_DUPLICATE_PR | publish | yes | no | control plane |
| STOP_INACTIVE | publish | yes | no | control plane |
| PUBLICATION_INTENT_VALID | publish | yes | no | control plane |
| PUBLISHED_TREE_MATCH | post-publish | yes | no | control plane |

Gate semantics are defined precisely in API_CONTRACTS.md section "Gate semantics".

## 11. Publication

- Branch: `patchproof/<runId>`. Base: the pinned base SHA, never the moving head.
- Commit built with the Git Data API: blobs, then a tree on top of the base tree,
  then a commit whose parent is the pinned SHA, then the ref.
- PUBLISHED_TREE_MATCH: blob SHAs returned by GitHub must equal the locally
  computed git blob SHAs of the verified content. A mismatch means NEEDS_REVIEW and
  the PR is marked "do not merge".
- Draft PR body includes the Proof Card (see DEMO.md), the evidence digest and a
  hidden marker:
  `<!-- patchproof:v1 run=<id> advisory=<id> pkg=<name> digest=<sha256> -->`.
- Labels: `security`, `patchproof`, and `ai-source-edits` when the repair agent
  changed source.
- If the trigger was a red Dependabot PR, post one comment there linking the
  PatchProof PR. When the run abstains, post a diagnosis comment if
  POST_DIAGNOSIS_COMMENTS=true.

### GitHub HTTP allowlist (guardrail in code)

The Octokit instance carries a request hook. A request whose method and route are
not on the allowlist throws POLICY_DENIED_GITHUB_CALL before leaving the process,
and writes an audit event. Allowed:

- GET: repos, git refs, commits, trees, tarball, Dependabot alerts, pulls, issues comments.
- POST: git blobs, git trees, git commits, git refs (create `patchproof/*` only),
  pulls (draft only), issues comments (on PRs PatchProof is linked to), labels.

Everything else is denied, including PUT /pulls/{n}/merge, every DELETE, ref
updates with force, and writes to the default branch.

### Duplicate control

- One open PatchProof PR per (repo, advisory, package): checked through
  the marker search before publish.
- One logical run per (repo, advisory, package, base SHA, generation).

### Stale base

If the remote head moved before publish, the run becomes SUPERSEDED and a new
run (generation + 1) is queued on the new head. At most one automatic requeue
per alert per hour. The verified work is never published against a base it was
not verified on.

## 12. Kill switch

One action stops everything, mid-run:

1. Persist `global_stop=true` and emit GLOBAL_STOP_CHANGED.
2. Abort every run AbortController (Claude streams, Octokit requests,
   knowledge fetches all receive the signal).
3. `docker kill` every container labelled `patchproof.run`.
4. Runs move to CANCELLED, or to RECONCILING when a GitHub write was
   dispatched before the stop.
5. Measure `stop_latency_ms` (request received to last container gone) and
   record STOP_COMPLETED with the value. Target under 2000 ms.
6. Scheduler and poller refuse work until an explicit authenticated resume.

Entry points: dashboard button (always visible), `pnpm stop` CLI,
POST /api/v1/system/stop.

## 13. Audit, trace and replay

- Every transition, gate, tool call, model call, GitHub call and policy decision
  is an audit event, persisted before it is streamed.
- Hash chain: `hash = sha256(prev_hash + canonical_json(event))`.
  `pnpm audit:verify` recomputes it. This is tamper-evident, not tamper-proof.
- Trace export: `GET /runs/:id/trace` returns JSONL. Submission traces are
  committed under `traces/`.
- Evidence bundle: one JSON per run (contract in API_CONTRACTS.md).
- Replay: `pnpm replay <evidence.json>` rebuilds the candidate from the
  snapshot and patch, recomputes the digest, re-runs verification and diffs the gate
  results. This is the command for judges who want to check a claim.

## 14. Autonomy and triage

- The poller (default 60 s) lists open npm Dependabot alerts for allowlisted repos.
  Webhooks are an accelerator, not a requirement.
- Triage scores each eligible alert: severity, direct versus transitive, fix
  available, major required. It records a TRIAGE_DECISION event with the reason
  and queues in score order.
- Ineligible alerts become ABSTAINED runs with a reason, so the backlog is fully
  accounted for. "Inbox zero for security alerts."
- No human action is needed between trigger and PR. Humans review the draft PR.

## 15. Concurrency and restart

- One active run by default; persistent queue in SQLite.
- Compare-and-swap state transitions with revision.
- On startup: QUEUED stays queued; TRIAGING to REPAIRING becomes FAILED INTERRUPTED
  (retry allowed as a new generation); PUBLISHING becomes RECONCILING;
  RECONCILING does read-only discovery and otherwise becomes NEEDS_REVIEW.

## 16. Out of scope (P0)

Monorepos, non-npm package managers, transitive-only fixes (overrides are P2),
auto-merge, deployment, multi-tenant hosting, private registries.

## 17. Beyond the hackathon

PostgreSQL and a durable queue, ephemeral VM workers (Firecracker),
egress proxy with domain allowlist for fetch, per-tenant budgets, npm overrides
for transitive fixes, pnpm and yarn support, signed evidence (Sigstore).
