# Integration tests

Owner: Chirag. `pnpm test:integration` runs the suites that combine components (docs/TEST_PLAN.md
level 3): `apps/api/test` (database, API, control plane, sandbox GitHub and cassettes),
`tests/contract` (every adapter) and `tests/trap`. They need no Docker and also run in `pnpm test`.
