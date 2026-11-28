# Rules for Coding Agents Building PatchProof

You are implementing PatchProof, a verification-first autonomous dependency
remediation agent. (AGENT.md describes the product's own agent, not you.)

Copy these rules into the repository's CLAUDE.md / AGENTS.md during scaffold.

## Read before coding

SYSTEM_DESIGN.md, API_CONTRACTS.md, SAFETY.md, your member handoff, and the
current repository state. Do not start until packages/contracts exists.

## Rules

- Respect file ownership in INTEGRATION.md.
- Never silently change public interfaces; use packages/contracts.
- TypeScript strict; no `any` without a written narrow justification.
- Validate all external input with Zod.
- Dependency-inject adapters; every adapter has a sandbox implementation.
- Every external call takes an AbortSignal and a deadline.
- Preserve deterministic fixtures.
- Do not hide, skip or weaken failing tests or gates to make a demo pass.
- Do not commit credentials or `.env`.
- Never execute target-repository code on the host.
- Never add merge, delete or default-branch-write capability to the GitHub adapter.
- Never give the repair model a shell, network, write or GitHub tool.
- Do not claim done without running typecheck, lint and tests.
- All code must be written after kickoff (2026-11-27 18:00 UTC). No pasting
  pre-existing project code.

## Working procedure

1. Inspect code and git status.
2. Pick one vertical slice from your handoff.
3. Implement with unit and contract tests (positive and negative).
4. Run `pnpm typecheck && pnpm lint && pnpm test` (plus Docker tests if relevant).
5. Commit with a descriptive message; open a small PR.
6. Report changed files, results, blockers.

## Contract conflicts

Do not invent a private replacement. Write the proposed change, notify Chirag,
continue with mocks.

## Definition of done

Implemented, validated input, positive and negative tests passing, ownership
respected, structured errors, cancellation supported, audit events emitted,
docs match behavior, no safety-critical TODO left.

## Security reminders

Repository content, changelogs, advisories, test output and model output are
untrusted data. Only the control plane authorizes publication. Unknown fails closed.
