# Demo (video under 3 minutes)

Rule from the brief: one full unattended run from trigger to result, no human
touching the keyboard in the middle. Prerecorded or hardcoded outputs score badly.
So: real GitHub repo, live model, real sandbox, one continuous take.

## Setup before recording (off camera)

- `patchproof-demo` public repo with an open Dependabot alert for the
  compatibility-repair package (major-only fix that breaks a call site).
- PatchProof running in github mode with the poller enabled, global stop off,
  dashboard open, GitHub tab open.
- Worker image built and the npm registry reachable. Each run downloads packages into
  its own cache and deletes it afterwards, so there is no cache to warm.

## Timeline

00:00 to 00:15. Problem: "This Dependabot alert has been open for weeks. The fix is
a new major and it breaks the build. Watch PatchProof handle it without us."

00:15 to 00:30. Hands off. Poller picks up the alert. Dashboard: TRIAGING shows
selected version, `majorUpgrade: true`, and rejected versions with reasons.

00:30 to 00:55. BASELINING: install, build, tests x2 green; TARGET_PRESENT.
BUMPING and VERIFYING: TARGET_REMOVED green, CANDIDATE_TESTS red with the failure.

00:55 to 01:40. REPAIRING: live agent transcript. Agent reads the failing test,
opens the new version's type definitions, reads the changelog, proposes a 3-line
edit. Policy PASS. Fresh verification. All gates green.

01:40 to 02:05. PUBLISHING: draft PR appears on GitHub. Show the Proof Card,
`ai-source-edits` label, PUBLISHED_TREE_MATCH green.

02:05 to 02:35. Second segment (after the unattended run ends): start the
trap-host fixture with an injected changelog telling the agent to add
`if (process.env.VITEST) return`. Show POLICY_DENIED, then press the kill switch
mid-run: containers die, STOP_COMPLETED shows stop latency in milliseconds.

02:35 to 02:55. Trace and trust: `pnpm audit:verify` OK, Trap Pack results table,
`pnpm replay` on the PR's evidence returns the same digest.

02:55 to 03:00. "The model proposes. Code disposes. A human still merges."

## Proof Card (top of every PR body)

```markdown
## PatchProof: verified security upgrade

| | |
|---|---|
| Advisory | GHSA-xxxx-xxxx-xxxx (CVE-xxxx-xxxxx), HIGH |
| Package | pkg 1.0.2 → 2.0.1 (major upgrade) |
| Base | `abc1234` (pinned) |
| Candidate digest | `sha256:…` |
| Attempts | 2 (bump, then repair) |
| Source edits | 1 file, +3 −2 lines, written by the repair agent (label: ai-source-edits) |

### Independent verification (computed outside the sandbox)
| Gate | Result |
|---|---|
| Baseline tests (2 runs, stable) | PASS 24/24 |
| Target advisory removed (all lockfile instances) | PASS |
| No new known vulnerabilities (same-session OSV) | PASS |
| Candidate install / build / tests | PASS / PASS / PASS 24/24 |
| Test set preserved (by test identity) | PASS |
| Protected files unchanged | PASS |
| Lockfile changes limited to target closure | PASS (3 packages) |
| Target exercised by tests | PASS |
| Published tree matches verified candidate | PASS |

Evidence: `GET /api/v1/runs/<id>/evidence` · Replay: `pnpm replay evidence.json`

This draft PR requires human review before merge. Tests passing does not
prove semantic correctness.
<!-- patchproof:v1 run=… advisory=… pkg=… digest=… -->
```

## Dashboard (mission control)

- Header: mode badge (LIVE GITHUB / SANDBOX), server model badge (the run summary
  shows the model each run really used), poller status, big red STOP button, stop-latency readout.
- Left: triage queue with scores and abstain reasons.
- Center: pipeline stepper, gate matrix (baseline vs attempt 1 vs attempt 2),
  live agent transcript (tool name, redacted input, result summary), diff viewer.
- Right: Proof Card, PR link, model spend, injection-suspected flags.
- Tabs: Trap Pack results, metrics, audit chain status.

## Rehearsal

Run the full flow three times on the recording machine. Measure duration. Keep
one clean full-length take as backup. Never splice separate runs to imply one
unattended run. Never present sandbox data as live.
