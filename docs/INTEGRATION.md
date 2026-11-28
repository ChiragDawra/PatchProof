# Team Integration and Ownership (v3)

## Roles

- Chirag: lead, control plane, policy, repair agent, Trap Pack harness, e2e.
- Parth: sandbox, verifier, fixtures, replay.
- Shivraj: GitHub adapter, knowledge service, dashboard.

## Repository ownership

| Path | Owner |
|---|---|
| packages/contracts/ | Chirag |
| packages/policy/ | Chirag |
| packages/agent/ | Chirag |
| apps/api/src/core/ | Chirag |
| apps/api/src/db/ | Chirag |
| apps/api/src/routes/ | Chirag |
| apps/api/src/server.ts | Chirag |
| tests/integration/, tests/e2e/, tests/trap/ | Chirag (fixtures input from Parth) |
| packages/sandbox/ | Parth |
| packages/verifier/ | Parth |
| worker/ | Parth |
| fixtures/ | Parth |
| packages/github/ | Shivraj |
| packages/knowledge/ | Shivraj |
| apps/web/ | Shivraj |
| traces/ | Generated; committed by Chirag at freeze |
| Root configuration, .agentware.toml | Chirag |

Shivraj supplies webhook verification, normalization and the poller in
packages/github; Chirag mounts them. Parth supplies SandboxAdapter; Shivraj
supplies GitHubAdapter and KnowledgeAdapter; Chirag wires all three.

## Branches

main (stable), feat/chirag-*, feat/parth-*, feat/shivraj-*. Small reviewed PRs.
No force-push to shared branches. No direct commits to main after scaffold.

## Contract freeze

At T+16 (2026-11-28 10:00 UTC): schemas, enums, gates, adapter interfaces,
error codes, routes, events, fixture ids. Changes after freeze: written proposal,
lead approval, contract PR, consumer updates, green contract tests.

## Parallel development

Everyone codes against the sandbox implementations of the other adapters from
hour one. Sandbox implementations use the canonical contracts; no mock-only models.

## Integration checkpoints

| Time (UTC) | Checkpoint |
|---|---|
| T+16, Nov 28 10:00 | Scaffold, contracts frozen, worker image builds |
| T+28, Nov 28 22:00 | clean-bump on real worker, mocked publication |
| T+40, Nov 29 10:00 | Real draft PR on patchproof-demo; repair with live model in sandbox |
| T+52, Nov 29 22:00 | Trap Pack results committed; kill switch latency measured |
| T+62, Nov 30 08:00 | Feature freeze; fresh-clone test passed |
| T+70, Nov 30 16:00 | Submitted |

## Handoff template

Branch and SHA, what works, changed files, test commands and results, contract
changes, known limitations, env vars needed, remaining tasks.

## Integration rule

A passing isolated module is not done. Every P0 feature must pass in the combined
end-to-end flow.
