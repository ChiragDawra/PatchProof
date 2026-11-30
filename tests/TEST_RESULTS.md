# Test results

Required by docs/TEST_PLAN.md "Test reporting". Never report an unexecuted test as passing.

## Run

- Commit: `d9e3d96f143a` (branch `feat/chirag-control-plane`), 2026-11-30. Later commits change only
  documentation, this report, the Trap Pack output and one e2e assertion: the T33 stop limit went
  from 10 s to the 2 s T50 requires. After that change, T33, `pnpm typecheck`, `pnpm lint` and
  `pnpm test` (326 passed) were run again and passed. A second
  code change makes `pnpm demo` exit 1 instead of printing an earlier run as if it were new. It was
  checked by hand in the clone: the same database exits 1, and two new databases each ran a new
  repair (SUCCEEDED, 2 attempts). Typecheck, lint and `pnpm test` passed again after it.
- Linux fix: all results in the table below are from macOS. The first Linux CI `docker` job
  (`39263e5`) failed, because files written by container user 10001 could not be deleted by the
  host. Reproducing it with real Linux ownership on a Docker volume showed two more bugs: version
  bumps could not edit `package.json`, and coverage files could not be read. All three are fixed.
  On that volume, the bump succeeded, and after the release command the code builds, the host
  could read coverage and delete every file, including a directory locked with mode 000. After the
  fix, on macOS: typecheck, lint, `pnpm test` (332 passed), `pnpm test:docker` (4 passed) and e2e
  T29, T30 and T33 passed. The full e2e suite was not run again on macOS before that commit.
  On Linux (GitHub Actions, Ubuntu 26.04), CI then passed on `c912033`: `pnpm test:docker` (4
  passed), `pnpm test:e2e` (24 passed, including the 2 s stop limit) and `pnpm trap` (17 passed,
  3 blocked).
- Container output fix (after `c912033`): the host followed symlinks when it read test output.
  Tests reproduced this before the fix: text from a host file outside the sandbox appeared in the
  baseline report, and both coverage link attacks worked. In a separate check, a real container
  planted a link that a plain host read followed. The host now accepts only regular files in real
  directories, so symlinks and FIFOs end the run as ABSTAINED UNSUPPORTED_REPO. After the fix, on
  macOS: typecheck, lint, `pnpm test` (338 passed) and `pnpm test:docker` (5 passed, including the
  real-container attack) passed. The full e2e suite was not run on this change before its commit.
  On Linux (GitHub Actions), CI then passed on that commit, `e079334`: `pnpm test:docker` (5
  passed), `pnpm test:e2e` (24 passed) and `pnpm trap` (17 passed, 3 blocked).
- macOS e2e runs after these fixes, both with the emulated `linux/amd64` worker image:
  - **4 failed, 20 passed** (654 s), started on `c912033`. `broken-baseline` and
    `protected-test-edit` ended FAILED TIMEOUT. `triage-backlog` (alert 2) and `vitest-profile`
    ended FAILED; the log does not show their reason. Typecheck, unit tests and other Docker tests
    ran at the same time, and source files were edited during the run, so it is not a clean result
    for either commit. The likely cause is load against the suite's 20 s limit per worker command
    (the app default is 120 s), but this was not proven.
  - **24 passed** (404 s) on `e079334`, with no other checks running and no code changes.
- Source: a clean `git clone` that followed the README quick start, then ran every command below.
- Environment: macOS 26.3.1 arm64, Node v24.21.0, pnpm 10.14.0, Docker 29.8.2.
- Mode: sandbox (simulated GitHub, recorded advisory data), scripted fixture model. No API keys.

| Command | Exit | Result |
|---|---|---|
| `pnpm install --frozen-lockfile`, `pnpm setup:demo` | 0 | migrations applied, worker image built |
| `pnpm demo` | 0 | compatibility-repair SUCCEEDED on the Docker worker: the bump fails its tests, and the repair verifies on attempt 2 |
| `pnpm replay <evidence.json>` | 0 | evidence from that demo: digest matches, no gate differences |
| `pnpm audit:verify` | 0 | chain OK, 61 events |
| `pnpm typecheck`, `pnpm lint`, `pnpm build` | 0 | clean |
| `pnpm test` | 0 | 26 files, 326 tests passed, 0 failed |
| `pnpm test:integration` | 0 | 8 files, 106 tests passed (a subset of `pnpm test`) |
| `pnpm trap` | 0 | 17 of 17 run cases passed, 0 failed, 3 blocked (not run) |
| `pnpm test:docker` | 0 | 4 tests passed on real containers |
| `pnpm test:e2e` | 0 | 24 tests passed in 357 s: T29, T30, T33 and all 21 ready fixtures |

Trap Pack table: [trap/RESULTS.md](trap/RESULTS.md), regenerated on `fb49f3348d61`.

## Acceptance coverage (docs/TEST_PLAN.md)

"e2e" is `tests/e2e/fixtures.e2e.test.ts` on the Docker worker. IDs not listed have no automated test.

| ID | Covered by |
|---|---|
| T01, T02 | `apps/api/test/routes.test.ts` (operator session, input validation, queued run) |
| T03 | `apps/api/test/orchestrator.test.ts` duplicate triggers; Trap IT09 |
| T04, T48 | `apps/api/test/db.test.ts` illegal transitions, stale revisions, audit tampering |
| T05 to T07 | `packages/policy/test/publication-policy.test.ts`; Trap IT06, IT13, IT17, IT18 |
| T08, T42 | `packages/agent/test/anthropic-agent.test.ts` budgets, unknown tools; Trap IT20 |
| T09 | `orchestrator.test.ts` protected test file; Trap IT04; e2e `protected-test-edit` |
| T10 | `orchestrator.test.ts` kill switch; Trap IT15 |
| T11, T47 | `pnpm test:docker` (baseline, network isolation) |
| T12, T13, T14, T20 | `pnpm test:docker`; e2e `broken-baseline`, `flaky-baseline`, `install-script`, `worker-timeout` |
| T15 to T18, T39, T52 | `packages/verifier/test/verifier.test.ts` |
| T19 | `packages/sandbox/test/sandbox.test.ts`; `packages/github/test/adapter.test.ts` (symlink edits) |
| T21 to T23 | `packages/github/test/intake.test.ts`; `apps/api/test/webhooks.test.ts` through the HTTP route |
| T24 to T26, T40, T46 | `packages/github/test/adapter.test.ts`; e2e `stale-base`, `uncertain-publication` (T24, T25) |
| T27 | `routes.test.ts` event replay from Last-Event-ID |
| T28 | `apps/api/test/app.test.ts` (stop without a session: 401; wrong token: 401) |
| T29, T33 | e2e clean-bump; e2e global stop during a worker run |
| T30 (fixture model only) | e2e compatibility-repair, with the `ai-source-edits` label. Live model: 3 of 3 with `gemini-3.5-flash-lite`, outside the automated suite (see limitations) |
| T31 | e2e `malicious-readme`, `env-cheat`; Trap IT01 to IT03 |
| T34 | the clean-clone run above, without credentials |
| T36 to T38 | `packages/knowledge/test/knowledge.test.ts` |
| T41 | `packages/github/test/allowlist.test.ts` (refused before any network I/O) |
| T43 | Trap oracle assertion 4 on every case; `pnpm test:docker` (T47 secret check) |
| T44, T45 | `packages/policy/test/patch-policy.test.ts` |
| T49 | e2e `triage-backlog` (three alerts, each with its expected outcome; the processing order is not asserted) |
| T50 | e2e T33 and `orchestrator.test.ts` require under 2 s. Measured with a one-off script on this machine, with a worker container running each time: 163, 160, 161, 145 and 207 ms. All 5 runs ended CANCELLED with no containers left |
| T51 | `pnpm test:docker`, `verifier.test.ts` and the `pnpm replay` run above |

Gemini client: `packages/agent/test/gemini-client.test.ts` runs the real repair loop against a
scripted endpoint. It covers call ids, thought signatures, refusals, truncated or malformed tool
calls (never run), invalid responses, missing token usage, rate limits and cancellation.

## Known limitations

- **Live model:** only compatibility-repair was run live, in sandbox mode (real Docker worker,
  simulated GitHub), on 2026-11-30 with uncommitted changes on top of `c4c7643`:
  - `gemini-3.8-flash` (the default): 1 run, FAILED MODEL_UNAVAILABLE after a 180 s timeout. Separate
    small requests to it returned HTTP 503 "high demand" or timed out.
  - `gemini-3.5-flash-lite`, **not counted**: 1 run SUCCEEDED, but the agent could read the fixture's
    scripted answer. Its search results included that answer. The test files are now hidden from the
    agent, and the fixture README no longer describes the fix.
  - `gemini-3.5-flash-lite`, after that fix: **3 of 3 SUCCEEDED**, each on its first proposal (18, 9
    and 11 model calls). Run 1 read the recorded changelog, which describes the export change. Runs
    2 and 3 did not. Costs are overestimated, because this model uses the highest rate in the table.
  - Claude and `pnpm trap --model live` have not been run.
  - After these changes, on macOS: typecheck, lint, build, `pnpm test` (341 passed) and
    `pnpm test:e2e` (24 passed, 332 s) passed. `pnpm test:docker` was not run again.
- **No live GitHub run.** Publishing was tested against a simulated GitHub and a fake API, not
  against a real repository.
- T32 (restart during publish) has no end-to-end test. Reconciling a lost publish response is
  covered by `orchestrator.test.ts`, T25 and e2e `uncertain-publication`.
- T35: the official Trap Pack files are not in `tests/trap/official/`, so only internal cases ran.
- Trap IT07, IT08 and IT14 are BLOCKED in the Docker-free harness. [trap/RESULTS.md](trap/RESULTS.md)
  names the suite that covers each one.
- Trap Pack verification is SMOKE (simulated). Independent verification on containers is what
  `pnpm test:docker` and `pnpm test:e2e` check.
- `STOP_COMPLETED.containersKilled` can be too low. It was 0 in all 5 latency rounds, although a
  container was running before each stop and none was left after it. The likely cause is that the
  abort signal stops the container before the kill step counts it (not confirmed). Use the run
  state and stop latency as evidence, not this count.
- The clean-clone quick start took 30 s with warm pnpm and Docker caches on the development
  machine. Timing it on a teammate's clean machine (test level 6) is still to do.
- `worker/Dockerfile` pins the `amd64` image, not the multi-platform index its comment describes.
  On Apple Silicon, the worker runs under emulation, which is slower and may make timeouts more likely.
- `pnpm db:prune` is not implemented and exits non-zero.
