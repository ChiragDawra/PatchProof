# PatchProof Engineering Pack v3

Version: 3.0.0 (2026-11-28). v2 archived in archive/v2/.
Event: Agentware 2026, Developer Workflow track.
Kickoff: 2026-11-27 18:00 UTC. Code freeze: 2026-11-30 18:00 UTC (23:30 IST).
Team: Chirag (lead), Parth, Shivraj.

## One line

An autonomous agent that turns security upgrades that break the build into
independently verified draft PRs, and abstains with a diagnosis when it cannot
prove a fix.

## What changed from v2 (read this first)

1. Repositioned on breaking upgrades: majors allowed when no same-major fix exists.
2. Repair is now an agent with read-only investigation tools and up to 2
   proposals, using live Claude (`claude-opus-5-5`). The fixture model exists only
   for no-key runs and is labelled everywhere.
3. New knowledge service: OSV, registry, tarball docs, changelogs, version selector.
4. Verifier split into fetch container, exec container (no network) and a trusted
   evaluator on the host that computes all non-execution gates.
5. New gates: LOCKFILE_HYGIENE, LOCKFILE_SCOPE, TEST_SET_PRESERVED,
   TARGET_EXERCISED, ALERT_STILL_OPEN, NO_OPEN_DUPLICATE_PR, PUBLISHED_TREE_MATCH.
   GateStatus gains NOT_APPLICABLE.
6. New states: TRIAGING, BUMPING, ABSTAINED, SUPERSEDED.
7. Dedup fixed: generations, plus one open PR per advisory and package.
8. GitHub HTTP allowlist in code (merge, delete, default-branch writes impossible).
9. Kill switch measures stop latency; audit trail is hash-chained.
10. Trap Pack harness (TRAP_PACK.md); official pack goes into tests/trap/official/.
11. Poller trigger so no inbound webhook is required.
12. AGENT.md is now the submission document (models, tools, loop). Coding-agent
    rules moved to CODING_AGENT_RULES.md.

## Reading order

| File | Purpose |
|---|---|
| INDEX.md | This file |
| README.md | Pitch and quick start (submission README) |
| PRD.md | Requirements, scoring alignment, cut line |
| SYSTEM_DESIGN.md | Canonical architecture |
| API_CONTRACTS.md | Canonical types, gates, policy, routes, events |
| DATABASE_DESIGN.md | Schema and transactions |
| DATA_FLOW.md | Sequences |
| SAFETY.md | What is enforced in code (submission) |
| SECURITY.md | Threat model |
| TRAP_PACK.md | Trap Pack harness |
| AGENT.md | The PatchProof agent: models, tools, loop (submission) |
| CODING_AGENT_RULES.md | Rules for the team's coding agents |
| TECH_STACK.md | Technology choices |
| FIXTURES.md | Fixture repositories |
| TEST_PLAN.md | Acceptance tests |
| DEV_SETUP.md | Local setup and environment |
| INTEGRATION.md | Ownership and integration checkpoints |
| DELIVERY_PLAN.md | Plan re-anchored to the real clock |
| DEMO.md | 3-minute video and Proof Card |
| SOURCES.md | References and event facts |
| scaffold.md | Scaffold prompt |
| chirag.md, parth.md, shivraj.md | Individual handoffs |

## Precedence

1. API_CONTRACTS.md for names and types (later: packages/contracts/src).
2. SYSTEM_DESIGN.md for behavior.
3. SAFETY.md for invariants.
4. Everything else.

Do not introduce alternative enums, schemas or adapter interfaces in modules.

## Submission checklist (from the official brief)

- [ ] Public repo, MIT license, no secrets committed.
- [ ] README with setup under 15 minutes, keys and tiers named.
- [ ] AGENT.md (models and stack), SAFETY.md (what is enforced in code).
- [ ] `.agentware.toml` with track and one-line pitch.
- [ ] Trace of each run (traces/).
- [ ] tests/ with Trap Pack results.
- [ ] Demo video under 3 minutes: one full unattended run, trigger to result.
- [ ] Every member registered on the Tally form; one person submits.
- [ ] Submit before 2026-11-30 16:00 UTC (2 h buffer).
