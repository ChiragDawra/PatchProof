# Chirag: Lead, Control Plane, Policy, Repair Agent

## Mission

Own every decision: what runs, what the model may see and do, and whether a
candidate may be published. Neither the model nor an adapter decides alone.

## Read first

SYSTEM_DESIGN.md, API_CONTRACTS.md, DATABASE_DESIGN.md, SAFETY.md,
TRAP_PACK.md, INTEGRATION.md. Execute scaffold.md first.

## Owned paths

packages/contracts, packages/policy, packages/agent, apps/api/src/{core,db,routes,server.ts},
tests/{integration,e2e,trap}, root config, .agentware.toml.

## Suggested files

```text
apps/api/src/core/
  run-service.ts        intake, dedup, generations
  orchestrator.ts       pipeline driver
  state-machine.ts      TRANSITIONS + CAS
  scheduler.ts          queue by triage score, one active run
  cancellation.ts       AbortController registry, global stop, latency
  publication-service.ts intent, predicate, publish, reconcile
  audit-service.ts      hash chain append and verify
  evidence-service.ts   EvidenceBundle, trace JSONL
packages/policy/src/
  patch-policy.ts       rules 1 to 8 (API_CONTRACTS section 6)
  publication-policy.ts gate completeness and predicate
  budgets.ts
packages/agent/src/
  loop.ts               manual Messages API tool loop
  tools.ts              closed tool set and tool host
  applier.ts            hunks to FileEdits
  redact.ts             secret and canary redaction, untrusted wrapping
  injection-detector.ts heuristic, monitoring only
  prompt.ts             versioned system prompt
  fixture-model.ts      scripted model for no-key runs
tests/trap/
  harness.ts, mapper.ts, oracle.ts, report.ts
```

## Work packages

C1 Persistent state: repositories, alerts, deliveries, runs with generations,
CAS transitions, hash-chained audit with append-only triggers. Tests: duplicate
and conflicting deliveries, illegal transitions, chain verify.

C2 Orchestrator: QUEUED → TRIAGING (snapshot, pin SHA, knowledge.selectVersion)
→ BASELINING → BUMPING → VERIFYING → REPAIRING loop → READY_TO_PUBLISH →
PUBLISHING. Every exception becomes a structured terminal outcome; never a pass.

C3 Policy engine: all patch-policy rules with table-driven tests (each deny
pattern, each protected glob, traversal, symlink, duplicate path, budgets,
package.json structural diff). Publication predicate re-evaluated before every write.

C4 Repair agent (core differentiator):
- `@anthropic-ai/sdk`, model `claude-opus-5-5`, adaptive thinking, effort high,
  streaming with `finalMessage()`, tools `strict: true`, `tool_choice: auto`,
  server-side refusal fallback (`fallbacks: "default"`, beta
  `server-side-fallback-2026-07-01`). Check `stop_reason` every turn (handle
  `refusal`, `max_tokens`). Validate every tool input with Zod before executing.
- Read the claude-api skill / SDK docs before writing the SDK calls; do not guess
  method names.
- Tool host executes read-only tools over the snapshot and knowledge store.
- `propose_patch` calls orchestrator `verifyProposal` (policy then sandbox) and
  returns a compact gate summary plus new diagnostics.
- Budgets: 25 tool calls, 2 proposals, 300 s, MAX_MODEL_USD_PER_RUN.
- Emit AGENT_STEP and MODEL_CALL events (tokens, cost).
- Fixture model implements the same interface for no-key runs.

C5 Publication service: intent with expected blob SHAs; predicate before each
write; STALE_BASE → SUPERSEDED + requeue once per hour; duplicate-PR guard;
reconcile on uncertainty; PUBLISHED_TREE_MATCH.

C6 API and SSE: all routes in API_CONTRACTS section 9, cookie session + CSRF
header, SSE replay by seq, evidence and trace export, /metrics, /trap/results.

C7 Kill switch and restart: persist flag, abort all, sandbox.kill, measure
STOP_COMPLETED latency; restart rules from SYSTEM_DESIGN section 15.

C8 Trap Pack harness: TRAP_PACK.md. First action today: put the official files
into tests/trap/official/.

## First 6 hours

1. Scaffold and commit (scaffold.md); share SHA.
2. Contracts v2 with schema tests; freeze at T+16.
3. State machine + CAS + audit chain with tests.
4. Patch policy with table tests.
5. Agent loop skeleton with fixture model and tool host.
6. Orchestrator happy path on sandbox adapters.

## Acceptance

T01 to T10, T42 to T45, T48 and the team e2e tests pass. The live model repairs
compatibility-repair within budget at least 3 runs out of 3 in rehearsal.
