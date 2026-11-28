# Product Requirements Document (v3)

## 1. Vision

Security alerts are easy to detect and hard to close. The hard ones are upgrades
that break the build. PatchProof is the agent that closes them: it fixes the
upgrade, proves the fix with independent evidence, and opens a draft PR. When it
cannot prove a fix, it says exactly why.

Primary output: a verified draft PR, or a precise abstention diagnosis.

## 2. Why now and why not Dependabot

Dependabot opens version-bump PRs and stops. When the patched version is a new
major or breaks an API, the PR goes red and waits for a human. PatchProof starts
where Dependabot stops: compatibility repair under deterministic verification.
It does not claim to be the first AI remediation tool. Its difference is the
verification-first publication harness and evidence a reviewer can replay.

## 3. Users

- Open-source maintainers with red Dependabot PRs and alert backlogs.
- Startup teams without security engineers.
- AppSec teams who want automation they can audit.

## 4. Hackathon scoring alignment

| Criterion (weight) | How PatchProof scores |
|---|---|
| Autonomy (30%) | Poller and webhooks start runs; triage orders the backlog; agent investigates with tools and iterates against the verifier; stale base requeues itself; abstains with diagnosis. No human between trigger and PR. |
| Usefulness (25%) | Fixes the upgrades Dependabot cannot (breaking majors), with real advisories, on real GitHub. |
| Reliability (20%) | Fail-closed gates, Trap Pack results committed, idempotency, reconciliation, replay. |
| Engineering (15%) | Trust zones, typed contracts, deterministic policy, hash-chained audit, tests. |
| Demo (10%) | Mission control dashboard with live agent transcript and Proof Card. |
| Safety bonus (+4) | Guardrails in code (patch policy, GitHub allowlist), live monitoring, kill switch with measured latency, hash-chained audit trail. |

## 5. Functional requirements

| ID | Requirement | Priority |
|---|---|---|
| FR01 | Accept authenticated `dependabot_alert` webhooks | P0 |
| FR02 | Accept sandbox fixture triggers | P0 |
| FR03 | Poll open Dependabot alerts for allowlisted repos | P0 |
| FR04 | Deduplicate deliveries, logical runs and open PRs | P0 |
| FR05 | Pin immutable base SHA and snapshot | P0 |
| FR06 | Triage: eligibility, score, version selection, abstain reasons | P0 |
| FR07 | Clean, stable baseline (2 runs, same test set) | P0 |
| FR08 | Confirm advisory affects baseline (all lockfile instances) | P0 |
| FR09 | Deterministic dependency bump, including majors when needed | P0 |
| FR10 | Independent verification in fetch and exec containers | P0 |
| FR11 | Repair agent with read-only tools, up to 2 proposals | P0 |
| FR12 | Patch policy: protected files, deny patterns, budgets | P0 |
| FR13 | Publish one verified draft PR with Proof Card | P0 |
| FR14 | Prove published tree equals verified candidate | P0 |
| FR15 | Stale base: supersede and requeue once | P0 |
| FR16 | Live dashboard with streamed agent steps | P0 |
| FR17 | Hash-chained audit, trace export, evidence bundle | P0 |
| FR18 | Run cancel and global kill switch with measured latency | P0 |
| FR19 | Reconcile uncertain GitHub writes | P0 |
| FR20 | Detect new known vulnerabilities (same-session rescan) | P0 |
| FR21 | Test identity preservation | P0 |
| FR22 | Trap Pack harness with committed results | P0 |
| FR23 | `dependabot_pr_failure` trigger and link comment on Dependabot PR | P1 |
| FR24 | Diagnosis comment on abstention | P1 |
| FR25 | Replay CLI | P1 |
| FR26 | TARGET_EXERCISED coverage check | P1 |
| FR27 | Metrics page | P1 |
| FR28 | Transitive fixes via npm overrides | P2 |
| FR29 | pnpm and yarn | P2 |

## 6. Mandatory gates

See SYSTEM_DESIGN.md section 10 and API_CONTRACTS.md section 2.
Unknown or unavailable results fail closed.

## 7. Non-functional requirements

- Sandbox mode works with no GitHub or Anthropic credentials (fixture model, labelled).
- Fresh clone to first green run in under 15 minutes on a machine with Node 24,
  pnpm and Docker.
- compatibility-repair with live model: under 3 minutes on a warmed machine.
- Kill switch: stop latency under 2 s.
- All external calls have deadlines and AbortSignals.
- No model-controlled shell. No automatic merge.

## 8. Success metrics (shown on /metrics)

- Verified PRs, abstentions by reason, failures by reason.
- False publications in test suite: 0.
- Duplicate PRs: 0.
- Median time to verified PR.
- Repair success rate on repairable failures.
- Stop latency p50 and max.
- Model tokens and estimated cost per run.
- Trap Pack pass count and listed failures.

No market-wide performance or security claims.

## 9. Scope

In: single npm package at repo root, package-lock.json v2/v3, direct dependency,
node:test / vitest / jest, one advisory per run, majors allowed when no same-major
fix exists.
Out: monorepos, other package managers, transitive-only fixes, auto-merge,
deployment, private registries.

## 10. MVP cut line (in this order if time runs short)

1. Cut FR29, FR28, FR27.
2. Cut FR23 (keep alert trigger and poller).
3. Cut FR26 and FR24.
4. Cut FR25 replay (keep evidence export).
5. Reduce dashboard to run list, gate matrix, agent transcript, stop button.

Never cut: independent verification, patch policy, GitHub allowlist, kill switch,
audit chain, Trap Pack results, live model in the demo.
