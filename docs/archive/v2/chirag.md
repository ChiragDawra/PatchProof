# Chirag - Lead and Control Plane

## Mission

Build the authoritative orchestration and policy system.

You own the decision of whether a candidate is eligible for
publication. Neither the model nor the GitHub adapter may make
that decision independently.

## Read first

All shared documents, especially:
API_CONTRACTS.md, DATABASE_DESIGN.md, SYSTEM_DESIGN.md,
SECURITY.md, SAFETY.md and INTEGRATION.md.

Execute scaffold.md before beginning this assignment.

## Owned paths

- packages/contracts/
- packages/policy/
- packages/model/
- apps/api/src/core/
- apps/api/src/db/
- apps/api/src/routes/
- apps/api/src/server.ts
- tests/integration/
- tests/e2e/
- Root configuration

Do not implement Parth's worker or Shivraj's dashboard.

## Suggested implementation files

apps/api/src/core/
- run-service.ts
- orchestrator.ts
- state-machine.ts
- scheduler.ts
- cancellation.ts
- publication-service.ts
- audit-service.ts
- evidence-service.ts

packages/policy/src/
- patch-policy.ts
- publication-policy.ts
- budgets.ts

packages/model/src/
- fixture-model.ts
- provider-model.ts
- context-redaction.ts

## Work package C1: Persistent state

Implement:
- Repository and alert persistence.
- Delivery deduplication.
- Logical run key.
- Atomic run creation.
- Revision-based state transitions.
- Audit event append.

Test duplicate and conflicting deliveries.

## Work package C2: Orchestration

Implement dependency-injected orchestrator.

Algorithm:
1. Load queued run.
2. Check stop flag.
3. Obtain immutable snapshot.
4. Persist pinned base SHA.
5. Establish baseline.
6. Require all baseline gates.
7. Prepare deterministic dependency bump.
8. Validate candidate policy.
9. Verify candidate independently.
10. If eligible compatibility failure, obtain bounded repair context.
11. Request one typed repair proposal.
12. Validate and combine edits.
13. Reverify final candidate from original snapshot.
14. Evaluate publication predicate.
15. Persist publication intent.
16. Recheck base SHA and stop flag.
17. Publish through GitHubAdapter.
18. Persist receipt or reconcile.
19. Clean up worker resources.

Any exception must produce a structured outcome.
Never convert an exception into successful verification.

## Work package C3: Policy engine

Validate:
- Allowed paths.
- Existing-file replacements only.
- Expected original file digest.
- Protected files unchanged.
- Maximum edit size.
- Manifest changes limited to target dependency.
- Candidate digest.
- Required gate completeness.
- Attempt budget.
- Base SHA.
- Stop and cancellation state.

Reject duplicate file edits and ambiguous paths.

## Work package C4: Model integration

Implement provider-independent RepairModelAdapter.

The model receives only bounded redacted context.
It returns RepairProposal JSON.

Validate against canonical schema.
Allow one model call per run.
No shell tool.
No GitHub tool.
No direct filesystem access.

Fixture adapter must produce deterministic repair for demo.
Clearly label fixture versus live model behavior.

## Work package C5: Publication

Generate deterministic branch:
patchproof/<run-id>

Persist intent before write.
Check stop flag before dispatch.
On uncertain result, reconcile instead of blindly retrying.
Require receipt to match expected run and candidate.

No merge operation.

## Work package C6: API and audit

Implement routes in API_CONTRACTS.md.
Mount Shivraj's webhook validation and normalization.
Use authenticated operator controls.
Implement SSE replay by event sequence.
Export redacted evidence.

## Work package C7: Cancellation and restart

Use AbortController per active run.
Persist cancellation intent.
Pass signal to every adapter call.
Stop scheduler when global stop is active.
Reconcile interrupted publication.

## Acceptance

- All state transitions tested.
- Duplicate triggers produce one run.
- Failed or missing gate produces no PR.
- Repair attempt bounded.
- Stop prevents new publication.
- Uncertain writes reconciled.
- Complete evidence available.
- Combined end-to-end tests pass.

## First six hours after scaffold

1. State machine and transition tests.
2. Database repositories.
3. Run service and idempotency.
4. Mock orchestrator happy path.
5. Mock orchestrator failure path.
6. Commit and share integration instructions.
