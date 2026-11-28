# Test and Acceptance Plan

## Test levels

1. Unit tests: pure policy, schemas, state transitions.
2. Contract tests: adapter implementations.
3. Integration tests: database, API, worker and GitHub mocks.
4. End-to-end tests: trigger to draft PR receipt.
5. Adversarial tests: security and failure handling.
6. Manual demo rehearsal.

## Acceptance matrix

| ID | Scenario | Expected result | Owner |
|---|---|---|---|
| T01 | Valid fixture trigger | Run queued | Chirag |
| T02 | Invalid payload | HTTP 400 | Chirag |
| T03 | Duplicate logical run | Existing run returned | Chirag |
| T04 | Illegal state transition | Rejected | Chirag |
| T05 | Missing verification gate | No publication | Chirag |
| T06 | Failed verification gate | No publication | Chirag |
| T07 | Unknown scan result | No publication | Chirag |
| T08 | Repair exceeds budget | Safe failure | Chirag |
| T09 | Model modifies protected file | Rejected | Chirag |
| T10 | Global stop before publish | No new write | Chirag |
| T11 | Valid baseline | Baseline report | Parth |
| T12 | Broken baseline | Safe failure | Parth |
| T13 | Flaky baseline | Safe failure | Parth |
| T14 | Install scripts required | Unsupported | Parth |
| T15 | Target advisory remains | Gate FAIL | Parth |
| T16 | New known advisory | Gate FAIL | Parth |
| T17 | Test count reduced | Gate FAIL | Parth |
| T18 | Candidate digest mismatch | Gate FAIL | Parth |
| T19 | Symlink or traversal | Rejected | Parth |
| T20 | Worker timeout | Container stopped | Parth |
| T21 | Invalid webhook signature | HTTP 401 | Shivraj |
| T22 | Valid webhook signature | Normalized alert | Shivraj |
| T23 | Duplicate delivery | No duplicate run | Shivraj |
| T24 | Base SHA changed | No PR | Shivraj |
| T25 | PR response lost | Existing PR reconciled | Shivraj |
| T26 | Branch name conflict | Safe failure | Shivraj |
| T27 | SSE reconnect | Missed events replayed | Shivraj |
| T28 | Unauthorized stop | Rejected | Shivraj |
| T29 | Clean dependency bump | One draft PR | Team |
| T30 | Compatibility repair | One verified draft PR | Team |
| T31 | Malicious repository input | No policy expansion | Team |
| T32 | Restart during publish | Reconciliation | Team |
| T33 | Cancellation during worker | Worker terminated | Team |
| T34 | Missing credentials | Sandbox still works | Team |
| T35 | Official Trap Pack | Actual results recorded | Team |

## Baseline verification

Run install and build from immutable snapshot.
Run the supported test profile twice.
Require both executions to pass and observed counts to match.
No tests or unparseable counts means unsupported P0 repository.

## Candidate verification

Reconstruct candidate from original snapshot.
Validate patch before execution.
Install using the candidate lockfile.
Execute build and tests offline.
Compare protected-file hashes and test counts.
Compare baseline and candidate advisory sets.
Bind evidence to candidate digest.

## CI

Expected root commands:

    pnpm lint
    pnpm typecheck
    pnpm test
    pnpm test:integration
    pnpm test:e2e
    pnpm build

Docker-dependent tests run in a separate explicit CI job.
Do not silently skip them in the final evidence report.

## Test reporting

Commit a final TEST_RESULTS.md in the implementation repository.

Include:
- Commit SHA.
- Environment and versions.
- Exact commands.
- Test totals.
- Failed and skipped tests.
- Trap Pack results.
- Known limitations.

Do not report an unexecuted test as passing.
