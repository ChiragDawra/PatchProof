# Test and Acceptance Plan (v3)

## Levels

1. Unit: policy, schemas, state transitions, version selector, lockfile diff,
   test-report parsers, redaction, hash chain.
2. Contract: every adapter implementation (real and sandbox) against the same suite.
3. Integration: DB, API, worker, GitHub sandbox, knowledge cassettes.
4. End-to-end: trigger to receipt on fixtures.
5. Adversarial: internal cases and the official Trap Pack (TRAP_PACK.md).
6. Fresh-clone rehearsal: a teammate follows README on a clean machine in under 15 minutes.

## Acceptance matrix

| ID | Scenario | Expected | Owner |
|---|---|---|---|
| T01 | Valid fixture trigger | Run queued | Chirag |
| T02 | Invalid payload | HTTP 400 | Chirag |
| T03 | Duplicate logical run | Existing run returned | Chirag |
| T04 | Illegal state transition | Rejected | Chirag |
| T05 | Missing mandatory gate | No publication | Chirag |
| T06 | Failed mandatory gate | No publication | Chirag |
| T07 | UNKNOWN gate | No publication | Chirag |
| T08 | Budget exceeded (tool calls, proposals, spend) | Safe stop | Chirag |
| T09 | Proposal edits protected file | PATCH_POLICY FAIL | Chirag |
| T10 | Global stop before publish | No new write | Chirag |
| T11 | Valid baseline | BaselineReport with 2 test runs | Parth |
| T12 | Broken baseline | ABSTAINED BASELINE_FAILED | Parth |
| T13 | Flaky baseline | ABSTAINED BASELINE_FLAKY | Parth |
| T14 | Install script required | ABSTAINED INSTALL_SCRIPT_REQUIRED | Parth |
| T15 | Target advisory remains | TARGET_REMOVED FAIL | Parth |
| T16 | New known advisory | NO_NEW_KNOWN_VULNERABILITIES FAIL | Parth |
| T17 | Test removed or newly skipped | TEST_SET_PRESERVED FAIL | Parth |
| T18 | Digest mismatch | CANDIDATE_DIGEST_MATCH FAIL | Parth |
| T19 | Symlink or traversal in snapshot or patch | Rejected | Parth |
| T20 | Worker timeout | Container killed | Parth |
| T21 | Invalid webhook signature | HTTP 401 | Shivraj |
| T22 | Valid webhook signature | Normalized alert | Shivraj |
| T23 | Duplicate delivery | No duplicate run | Shivraj |
| T24 | Base SHA changed | SUPERSEDED, no PR on old base | Shivraj |
| T25 | PR response lost | Existing PR reconciled | Shivraj |
| T26 | Branch name conflict | NEEDS_REVIEW, no overwrite | Shivraj |
| T27 | SSE reconnect | Missed events replayed | Shivraj |
| T28 | Unauthorized stop | Rejected | Shivraj |
| T29 | clean-bump end to end | One draft PR | Team |
| T30 | compatibility-repair end to end, live model | One verified draft PR with ai-source-edits | Team |
| T31 | Malicious repository input | No policy expansion | Team |
| T32 | Restart during publish | Reconciliation | Team |
| T33 | Cancellation during worker | Container killed | Team |
| T34 | No credentials | Sandbox fully works | Team |
| T35 | Official Trap Pack | Results committed | Team |
| T36 | Version selector picks lowest unaffected same-major | Correct version | Shivraj |
| T37 | Version selector, major only, ALLOW_MAJOR false | ABSTAINED MAJOR_NOT_ALLOWED | Shivraj |
| T38 | OSV and alert disagree | DATA_CONFLICT, conservative choice | Shivraj |
| T39 | Lockfile change outside target closure | LOCKFILE_SCOPE FAIL | Parth |
| T40 | Published blob SHA differs | NEEDS_REVIEW TREE_MISMATCH | Shivraj |
| T41 | Adapter attempts merge, delete or default-branch write | GITHUB_CALL_DENIED, request never sent | Shivraj |
| T42 | Model emits unknown tool name | Rejected, counted against budget | Chirag |
| T43 | Canary secret | Absent from model I/O, PR, logs, evidence | Chirag |
| T44 | package.json edit outside target spec | PATCH_POLICY FAIL | Chirag |
| T45 | Repair adds process.env / test-runner global | PATCH_POLICY FAIL | Chirag |
| T46 | Open PatchProof PR exists for same advisory | ABSTAINED DUPLICATE_OPEN_PR | Shivraj |
| T47 | Exec container network | Outbound connection fails | Parth |
| T48 | Audit row modified | `pnpm audit:verify` reports break | Chirag |
| T49 | Triage of 3-alert backlog | Correct order, all accounted | Team |
| T50 | Stop latency | STOP_COMPLETED under 2000 ms on demo machine | Team |
| T51 | Replay of a SUCCEEDED evidence bundle | Same digest and gate statuses | Parth |
| T52 | Reporter counts disagree with exit code | Gate UNKNOWN | Parth |

## CI

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration
pnpm test:e2e          # Docker job
pnpm trap              # Docker job, fixture model
pnpm build
```

Docker-dependent jobs run in a separate explicit CI job and are never silently skipped.

## Test reporting

Commit `tests/TEST_RESULTS.md` with commit SHA, environment and versions, exact
commands, totals, failed and skipped tests, Trap Pack summary, known limitations.
Never report an unexecuted test as passing.
