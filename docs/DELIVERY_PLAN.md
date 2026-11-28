# Delivery Plan (re-anchored to the real clock)

Kickoff T+0 = 2026-11-27 18:00 UTC. Freeze T+72 = 2026-11-30 18:00 UTC.
Pack v3 written at T+10 (2026-11-28 04:00 UTC = 09:30 IST). About 62 hours left.
Times below are UTC with IST in brackets.

## Do in the next 60 minutes (blocking, parallel)

- Everyone: register on the Tally form if not done.
- Chirag: copy official Trap Pack files into the pack, run scaffold.md.
- Shivraj: create the public demo repo `patchproof-demo` with a vulnerable
  dependency and enable the dependency graph and Dependabot alerts NOW. Alerts can
  take time to appear. Create the GitHub App (permissions in SECURITY.md).
- Parth: choose the compatibility-repair package (FIXTURES.md criteria) and
  confirm the advisory in OSV.
- Chirag: confirm an Anthropic API key with enough credit.

## Phase 1: foundation (T+10 to T+16, until 10:00 [15:30])

- Chirag: scaffold, contracts v2, migration, state machine with tests. Freeze contracts at T+16.
- Parth: worker image (Node 24, npm pinned), launcher with fetch and exec profiles,
  kill and cleanup, snapshot loader.
- Shivraj: webhook verification, alert normalization, sandbox GitHub adapter,
  dashboard shell (run list, run detail, stop button) against mock SSE.

Exit: everyone runs the scaffold; contract tests green; contracts frozen.

## Phase 2: vertical slices on mocks (T+16 to T+28, until 22:00 [03:30 Nov 29])

- Chirag: orchestrator happy and failure paths on mocks; policy engine; audit hash
  chain; agent loop with fixture model and tool host.
- Parth: baseline (install, build, node:test parsing x2), clean-bump fixture,
  lockfile diff and hygiene, OSV scan from cassettes.
- Shivraj: knowledge service (packument, OSV, tarball text extraction, version
  selector) with cassettes; real GitHub snapshot and base SHA; SSE client.

Exit: clean-bump passes on the real worker with mocked publication.

## Phase 3: real end to end (T+28 to T+40, until 10:00 Nov 29 [15:30])

- Chirag: live Claude adapter (streaming, strict tools, budgets, cost logging);
  wire real sandbox and knowledge; publication service with intent.
- Parth: candidate verifier (all candidate gates), compatibility-repair fixture,
  test identity comparison, digest recompute.
- Shivraj: Git Data API publish, blob SHA check, HTTP allowlist hook, poller,
  draft PR body with Proof Card.

Exit: clean-bump produces a real draft PR on patchproof-demo; compatibility-repair
completes with the live model in sandbox.

## Phase 4: autonomy and safety (T+40 to T+52, until 22:00 Nov 29 [03:30 Nov 30])

- Chirag: Trap Pack harness and oracle; kill switch latency; restart and reconcile;
  triage-backlog flow.
- Parth: negative fixtures (FIXTURES.md table), TARGET_EXERCISED coverage, replay CLI.
- Shivraj: reconciliation, duplicate-PR guard, stale-base supersede, live agent
  transcript and gate matrix in the dashboard, metrics page.

Exit: official Trap Pack run committed; every T-test either passing or listed as
a known failure.

## Phase 5: harden (T+52 to T+62, until 08:00 Nov 30 [13:30])

- Fix safety-critical failures only.
- Fresh-clone test: someone who did not write the setup follows README on a clean
  machine and times it (must be under 15 minutes).
- Commit traces, TEST_RESULTS.md, Trap Pack results (fixture and live).
- Finalize README, AGENT.md, SAFETY.md, `.agentware.toml`.

## Phase 6: record and submit (T+62 to T+70, until 16:00 Nov 30 [21:30])

- Feature freeze at T+62.
- Rehearse demo three times; record three takes; pick one unedited take.
- Upload unlisted video; fill submission form; submit by 16:00 UTC.
- T+70 to T+72 is buffer only.

## Rest

Staggered: each person sleeps at least 6 hours per night. One rested person always
available for review. Suggested: Parth sleeps 18:00 to 00:00 UTC, Shivraj 00:00 to
06:00 UTC, Chirag 20:00 to 02:00 UTC (adjust to timezones).

## Cut decisions

- T+28: if the worker is unstable, restrict to fixtures and stop live-repo work.
- T+36: if live GitHub is blocked, keep the sandbox adapter and say so in the video.
- T+44: if the live model cannot repair the chosen fixture, switch to the fallback
  fixture; never fake the repair.
- T+52: stop all P1 work not already green.

Never bypass verification for a demo.
