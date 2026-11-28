# Team Integration and Ownership

## Team assumption

Chirag: lead.
Parth: sandbox and verification.
Shivraj: GitHub integration and dashboard.

Confirm this assignment before implementation.

## Repository ownership

| Path | Owner |
|---|---|
| packages/contracts/ | Chirag |
| packages/policy/ | Chirag |
| packages/model/ | Chirag |
| apps/api/src/core/ | Chirag |
| apps/api/src/db/ | Chirag |
| apps/api/src/routes/ | Chirag |
| apps/api/src/server.ts | Chirag |
| packages/sandbox/ | Parth |
| packages/verifier/ | Parth |
| worker/ | Parth |
| fixtures/ | Parth |
| packages/github/ | Shivraj |
| apps/web/ | Shivraj |
| tests/integration/ | Chirag |
| tests/e2e/ | Chirag, with reviewed contributions |
| Root configuration | Chirag |

Shivraj supplies webhook validation and normalization functions
inside packages/github. Chirag mounts them in the API routes.

Parth supplies sandbox implementation through SandboxAdapter.
Chirag wires it into the control plane.

## Branches

- main: stable integration.
- feat/chirag-control-plane
- feat/parth-verifier
- feat/shivraj-github-ui

Create branches from the same scaffold commit.

Do not force-push shared branches.
Do not commit directly to main after scaffold approval.
Use small reviewed PRs.

## Contract freeze

By Hour 8:
- Core schemas.
- State enums.
- Adapter interfaces.
- Error codes.
- API routes.
- Fixture IDs.
- Event format.

Any change requires:
1. Written proposed change.
2. Lead approval.
3. Contract update PR.
4. Consumer updates.
5. Passing contract tests.

## Parallel development

Chirag uses mock SandboxAdapter and GitHubAdapter.
Parth uses synthetic RunContext and immutable fixture snapshots.
Shivraj uses mock API responses and sample SSE events.

Mocks implement the same canonical interfaces.
Do not introduce a separate mock-only data model.

## Integration checkpoints

Hour 12: scaffold and contract tests.
Hour 24: baseline and signed intake.
Hour 36: first full mock-to-real adapter integration.
Hour 48: verified PR and compatibility repair.
Hour 60: adversarial tests and kill switch.
Hour 68: frozen demo build.

## Merge order

1. Scaffold.
2. Shared contract corrections.
3. Sandbox/verifier vertical slice.
4. GitHub adapter vertical slice.
5. Control-plane integration.
6. Dashboard integration.
7. End-to-end and security fixes.

Member PRs may be merged earlier when independent and green.

## Handoff template

- Branch and commit SHA.
- Implemented functionality.
- Changed files.
- Test commands and results.
- Contract changes.
- Known limitations.
- Required environment variables.
- Remaining tasks.
- Integration instructions.

## Integration rule

A passing isolated module is not sufficient.
Every P0 feature must pass the combined end-to-end workflow.
