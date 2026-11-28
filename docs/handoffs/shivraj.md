# Shivraj: GitHub, Knowledge Service, Dashboard

## Mission

Own every connection to the outside world and the operator's view of the agent.
Your adapters carry out authorized requests; they never decide a patch is safe.

## Read first

SYSTEM_DESIGN.md sections 8, 11, 12, 14; API_CONTRACTS.md sections 3, 7, 9, 10;
SECURITY.md GitHub App; DEMO.md dashboard and Proof Card.

## Owned paths

packages/github, packages/knowledge, apps/web.

## Do right now (blocking)

1. Create public repo `patchproof-demo` with the compatibility-repair vulnerable
   dependency (coordinate package with Parth) plus a lodash 4.17.20 dependency.
   Enable dependency graph and Dependabot alerts. Alerts may take time to appear.
2. Enable branch protection on main (require PR review).
3. Create the GitHub App with the permissions and events in SECURITY.md; install it
   only on patchproof-demo. Keep the private key out of the repo.

## Suggested files

```text
packages/github/src/
  app-auth.ts         installation tokens, cached, never logged
  http-allowlist.ts   Octokit request hook: method + route allowlist
  webhook.ts          raw-body HMAC SHA-256, timing-safe
  normalize-alert.ts  dependabot_alert and check_suite to NormalizedAlert
  poller.ts           list open npm alerts every POLL_INTERVAL_SECONDS
  snapshot.ts         tarball at SHA, safe extraction, digest
  publication.ts      Git Data API: blobs, tree, commit, ref, draft PR, labels
  pr-body.ts          Proof Card and marker
  reconciliation.ts   branch + marker discovery
  comments.ts         link and diagnosis comments, marker dedup
  sandbox-github.ts   same interface, SQLite state, simulated receipts, fault injection
packages/knowledge/src/
  osv.ts              querybatch + vuln detail, cassettes
  registry.ts         packument
  tarball-docs.ts     download, verify integrity, extract text files only
  changelog.ts        CHANGELOG from tarball, else GitHub release notes
  version-selector.ts SYSTEM_DESIGN section 8
  sandbox-knowledge.ts cassette-backed implementation
apps/web/src/
  pages/MissionControl.tsx, pages/RunDetail.tsx, pages/TrapResults.tsx, pages/Metrics.tsx
  components/StopButton.tsx, GateMatrix.tsx, AgentTranscript.tsx, DiffView.tsx,
             ProofCard.tsx, TriageQueue.tsx, ModeBadges.tsx
  lib/api.ts, lib/events.ts (EventSource with cookie, Last-Event-ID, dedup by seq)
```

## Work packages

S1 App auth and allowlist hook (test: merge, DELETE, default-branch ref update and
force update are refused before any network I/O and emit GITHUB_CALL_DENIED).

S2 Intake: webhook verification and normalization; poller with dedup ids
`poll:<number>:<updated_at>`; check_suite failure on `dependabot/npm_and_yarn/*`
mapped to a matching open alert (P1).

S3 Snapshot and currentBaseSha; alertState; findOpenPatchProofPr.

S4 Publication: Git Data API commit on the pinned base, blob SHAs in the receipt,
draft PR with Proof Card, labels, marker. No modification of the candidate.

S5 Reconciliation and comments with marker dedup.

S6 Sandbox GitHub with fault injection: stale base, lost response, branch conflict.

S7 Knowledge service and version selector with unit tests (T36 to T38).

S8 Dashboard (DEMO.md layout). Text-only rendering of untrusted strings. Stop
button always visible; shows pending and confirmed states and stop latency. Mode
and model badges impossible to miss. Use a component library to move fast.

## First 6 hours

1. Demo repo and GitHub App (above).
2. Webhook verification and normalization tests.
3. Allowlist hook with tests.
4. Sandbox GitHub adapter.
5. Dashboard shell with mock SSE.
6. Version selector with tests.

## Acceptance

T21 to T28, T36 to T38, T40, T41, T46 pass. No credentials reach the browser.
Dashboard clearly separates live from simulated data.
