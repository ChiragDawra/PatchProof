# System Design

## Architecture

```mermaid
flowchart LR
    GH[GitHub Dependabot] --> IN[Webhook Intake]
    FX[Sandbox Trigger] --> IN
    IN --> CP[Control Plane]
    CP --> DB[(SQLite)]
    CP --> PO[Policy Engine]
    CP --> GHAD[GitHub Adapter]
    CP --> SW[Sandbox Adapter]
    CP --> MA[Repair Model Adapter]
    SW --> WK[Isolated Worker]
    WK --> EV[Verification Evidence]
    EV --> CP
    CP --> SSE[Event Stream]
    SSE --> UI[Dashboard]
    GHAD --> PR[Draft PR]
    UI --> CP
```

## Component boundaries

### Control plane - Chirag

Owns:
- Run creation and deduplication.
- State machine and scheduling.
- Database transactions.
- Policy decisions.
- Attempt budgets.
- Model adapter.
- Publication authorization.
- Cancellation and audit export.

Does not execute target repository commands directly.

### Sandbox and verifier - Parth

Owns:
- Trusted launcher.
- Workspace isolation.
- Dependency acquisition.
- Baseline verification.
- Deterministic dependency bump.
- Candidate reconstruction and verification.
- OSV query integration.
- Test and protected-file evidence.
- Worker cleanup.

Does not hold GitHub credentials or publish PRs.

### GitHub adapter and dashboard - Shivraj

Owns:
- GitHub App authentication.
- Webhook signature validation and mapping.
- Repository materialization.
- Base SHA checks.
- Branch and draft PR operations.
- External write reconciliation.
- Dashboard and SSE client.

Does not decide whether verification passed.

## Trust boundaries

1. External GitHub webhook -> authenticated intake.
2. Repository/advisory data -> untrusted content.
3. Model output -> schema and patch policy validation.
4. Worker output -> typed evidence validation.
5. Control plane -> authenticated GitHub write adapter.
6. Browser -> authenticated operator endpoints.

## Candidate lifecycle

A candidate is an immutable base snapshot plus an approved patch.

Candidate digest is SHA-256 of canonical sorted file changes,
including path, operation and resulting content digest.

The worker independently recomputes the candidate digest.
Publication must use the exact verified candidate.

Do not verify one working directory and publish another.

## State machine

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> BASELINING
    BASELINING --> PLANNING
    PLANNING --> VERIFYING
    VERIFYING --> REPAIRING: repairable failure
    REPAIRING --> VERIFYING: final attempt
    VERIFYING --> READY_TO_PUBLISH: all gates pass
    READY_TO_PUBLISH --> PUBLISHING
    PUBLISHING --> SUCCEEDED
    PUBLISHING --> RECONCILING: uncertain outcome
    RECONCILING --> SUCCEEDED: existing PR confirmed
    RECONCILING --> FAILED: confirmed absent
    RECONCILING --> NEEDS_REVIEW: outcome unresolved
    BASELINING --> FAILED
    PLANNING --> FAILED
    VERIFYING --> FAILED
    REPAIRING --> FAILED
    READY_TO_PUBLISH --> FAILED
```

Cancellation is allowed from any nonterminal state.
Once publication begins, reconcile in-flight effects before
reporting the final outcome.

Terminal states:
SUCCEEDED, FAILED, CANCELLED, NEEDS_REVIEW.

## Concurrency

- One active run in P0.
- Persistent queue in SQLite.
- Atomic state transition with expected revision.
- Logical idempotency key includes repository, base SHA,
  advisory and package.
- Publication has a unique intent per run.

## Restart strategy

Do not blindly resume partially completed commands.

On startup:
- QUEUED runs remain queued.
- Interrupted verification runs become FAILED with INTERRUPTED.
- PUBLISHING runs enter RECONCILING.
- RECONCILING runs perform read-only effect discovery.
- Unresolved external outcomes become NEEDS_REVIEW.

## Scaling beyond the hackathon

Replace SQLite with PostgreSQL, add a durable distributed queue,
use isolated ephemeral VM workers, introduce per-tenant limits,
and deploy an independently authenticated policy service.

These are future architecture, not P0 deliverables.
