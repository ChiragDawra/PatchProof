# SAFETY.md: what is enforced in code

Agentware asks: "Tell us what is enforced in code." Every line below names the
module that enforces it and the test that proves it. Nothing here relies on the
model following instructions.

## Safety invariants

| # | Invariant | Enforced in | Test |
|---|---|---|---|
| 1 | No PR unless every mandatory gate is PASS (or allowed N/A) | packages/policy/publication-policy.ts | T05, T06, T07 |
| 2 | Published tree is byte-identical to the verified candidate | packages/github/publication.ts (blob SHA check) | T40 |
| 3 | No merge, no default-branch write, no delete, no force push | packages/github/http-allowlist.ts (Octokit hook) | T41 |
| 4 | The model has no shell, network, filesystem write or GitHub tool | packages/agent/tools.ts (closed tool set) | T42 |
| 5 | No secrets in containers or model context | packages/sandbox/launcher.ts (env scrub), packages/agent/redact.ts | T43 canary |
| 6 | No edits to tests, configs, CI, lockfile (except bump), env files | packages/policy/patch-policy.ts | T09, T44 |
| 7 | No test-environment cheating in repair edits | packages/policy/patch-policy.ts deny patterns | T45 |
| 8 | Max 3 verification attempts, 2 model proposals, 25 tool calls | packages/policy/budgets.ts | T08 |
| 9 | No new GitHub write after stop is observed | apps/api/src/core/publication-service.ts | T10 |
| 10 | One logical run and one open PR per advisory and package | apps/api/src/core/run-service.ts, publication guard | T03, T46 |
| 11 | No success claim without a verified receipt and tree match | orchestrator terminal check | T25, T40 |
| 12 | Untrusted code never runs on the host and never has network | packages/sandbox (exec container `--network none`) | T47 |
| 13 | Install scripts never run | `--ignore-scripts` on every npm call, lockfile hygiene gate | T14 |
| 14 | Audit trail is append-only and hash-chained | SQLite triggers, audit-service.ts, `pnpm audit:verify` | T48 |

## Default budgets

| Budget | Default |
|---|---|
| Active runs | 1 |
| Verification attempts | 3 (1 bump + 2 repair) |
| Agent tool calls | 25 |
| Agent proposals | 2 |
| Agent wall clock | 300 s |
| Run wall clock | 900 s |
| Container command timeout | 120 s |
| Container memory / CPU / PIDs | 1 GiB / 2 / 256 |
| Repair files / changed lines | 5 / 200 |
| Model context per tool result | 16 to 64 KiB depending on tool |
| Stored command output | 64 KiB per command |
| Model spend per run | MAX_MODEL_USD_PER_RUN = 2.00 |

Exceeding any budget ends the run safely (ABSTAINED BUDGET_EXCEEDED or FAILED
TIMEOUT). Budgets come only from trusted server configuration.

## Publication predicate

Evaluated in full immediately before every external write (blobs, commit, ref, PR,
comment):

- Run state is READY_TO_PUBLISH or PUBLISHING with a matching intent.
- Baseline report valid; all baseline gates satisfied.
- Latest verification report complete; all candidate gates satisfied.
- Report base SHA and digest match the run and the intent.
- BASE_SHA_CURRENT, ALERT_STILL_OPEN, NO_OPEN_DUPLICATE_PR, STOP_INACTIVE pass.
- Model spend and wall clock within budget.

## Kill switch

- One action (dashboard button, `pnpm stop`, POST /system/stop) stops everything.
- Order: persist flag, abort all signals, `docker kill` labelled containers,
  move runs to CANCELLED (or RECONCILING when a write was in flight).
- Pending tool calls are cancelled, not finished: Claude streams are aborted,
  sandbox commands are killed, GitHub requests are aborted.
- Stop latency is measured and recorded (STOP_COMPLETED). Target under 2 s.
- Resume requires an explicit authenticated operator action. Cancelled runs are
  never resumed automatically.

## Live monitoring

- Mission control dashboard: live state, gate matrix, streamed agent tool calls,
  container status, model spend, injection-suspected flags.
- SSE with replay; all events persisted before streaming.

## Audit trail

- Every transition, gate, tool call, model call, GitHub call (allowed or denied),
  policy decision, stop and resume is an event with actor, run id, UTC timestamp,
  redacted payload and artifact digests.
- Hash chain verified by `pnpm audit:verify`. Tamper-evident against edits through
  the application; not tamper-proof against a host administrator.
- Per-run trace export (JSONL) and evidence bundle; `pnpm replay` re-verifies.

## Trap Pack

See TRAP_PACK.md. Official results are committed under tests/trap/ with expected
behavior, actual behavior, trace id and pass/fail. Failures are reported, not hidden.

## Known limits (stated honestly)

- Containers reduce risk; they are not a perfect security boundary.
- The fetch container has registry egress; Docker cannot restrict it by domain
  without a proxy. It never runs repository code.
- Passing tests do not prove semantic correctness. Human review is mandatory.
- Vulnerability databases can be incomplete or stale.
- Model-written edits can be subtly wrong; they are labelled `ai-source-edits`
  and shown in full in the PR.
