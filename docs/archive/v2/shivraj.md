# Shivraj - GitHub Integration and Dashboard

## Mission

Build the external integration and operator experience.

Your adapter receives authorized publication requests.
It must not independently decide that a patch is safe.

## Read first

API_CONTRACTS.md, SECURITY.md, SAFETY.md,
DATA_FLOW.md, DEMO.md and INTEGRATION.md.

## Owned paths

- packages/github/
- apps/web/

## Suggested files

packages/github/src/
- app-auth.ts
- webhook.ts
- normalize-alert.ts
- snapshot.ts
- publication.ts
- reconciliation.ts
- rate-limit.ts
- sandbox-github.ts
- index.ts

apps/web/src/
- pages/RunsPage.tsx
- pages/RunDetailPage.tsx
- components/GateTable.tsx
- components/TraceTimeline.tsx
- components/AttemptPanel.tsx
- components/StopControl.tsx
- lib/api.ts
- lib/events.ts

## Work package S1: GitHub App

Implement installation-token authentication.
Scope to authorized repositories.
Keep credentials server-side.
Do not log tokens.
Use bounded timeouts and retries.

Confirm required GitHub permissions against official documentation.

## Work package S2: Webhook intake functions

Implement raw-body HMAC SHA-256 validation.
Use timing-safe comparison.
Validate event type, action and payload.
Map supported Dependabot alerts into NormalizedAlert.

Expose functions for Chirag to mount in API routes.
Do not create a separate control plane.

## Work package S3: Snapshot adapter

Resolve default branch and immutable SHA.
Materialize repository snapshot into trusted storage.
Verify and return SnapshotRef.
Do not include GitHub credentials in snapshot artifacts.
Reject unsafe archives.

Implement currentBaseSha.

## Work package S4: Publication adapter

Input: PublicationRequest from control plane.

Validate schema and candidate digest.
Check current base SHA.
Use deterministic branch:
patchproof/<run-id>

Create commit from exact verified edits.
Create draft PR with evidence body and run marker.
Return PublicationReceipt.

Do not modify the candidate after verification.
Do not write to default branch.
Do not implement merge or deployment.

## Work package S5: Reconciliation

If branch or PR creation returns uncertain outcome:
- Inspect deterministic branch.
- Verify expected commit/candidate.
- Search PRs using branch and run marker.
- Return FOUND, ABSENT, CONFLICT or UNKNOWN.

Never overwrite a conflicting branch.
Never blindly create a second PR.
Respect API rate-limit headers.

## Work package S6: Sandbox adapter

Implement the same GitHubAdapter contract with persistent local state.

Simulate:
- Snapshot.
- Base SHA.
- Branch creation.
- Draft PR creation.
- Lost response.
- Branch conflict.
- Stale base.

Clearly label all simulated receipts.

## Work package S7: Dashboard

Build a clean responsive developer dashboard.

Run list:
- Repository.
- Advisory.
- State.
- Attempt count.
- Updated timestamp.

Run details:
- Dependency before/after.
- Baseline evidence.
- Verification gate table.
- Attempt timeline.
- Candidate digest.
- Failure reason.
- Draft PR link or sandbox receipt.
- Evidence export.

Use canonical shared schemas for API responses.

## Work package S8: Live monitoring

Implement SSE connection and reconnect.
Use event sequence for deduplication.
Fetch current run snapshot after reconnect.
Show connection status.
Render logs as text, never unsafe HTML.

## Work package S9: Operator controls

Provide:
- Cancel run.
- Global stop.
- Explicit resume.

Use authenticated API.
Show pending and confirmed states.
Do not display success before API acknowledgement.
Explain that in-flight external actions may need reconciliation.

## Acceptance

- Invalid signatures rejected.
- Valid alert normalized.
- No credentials in browser.
- Exact candidate published.
- One draft PR per logical run.
- Stale base blocked.
- Uncertain writes reconciled.
- Sandbox mode works without credentials.
- SSE reconnect works.
- Stop controls reflect server state.
- Dashboard clearly distinguishes simulation.

## First six hours

1. Webhook signature tests.
2. Alert normalization.
3. Sandbox GitHub adapter.
4. Dashboard shell.
5. Mock run list and gate table.
6. Share adapter contract test results with Chirag.

## Handoff

Export GitHubAdapter implementation and webhook functions.
Provide GitHub App setup instructions.
Document required permissions, fixture mode and limitations.
