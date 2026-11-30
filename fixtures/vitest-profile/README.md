# Fixture: vitest-profile

Covers the `vitest` test profile (`node node_modules/vitest/vitest.mjs run --reporter=json --outputFile=/out/vitest.json`) with `lodash@4.17.20 -> 4.17.21` (`GHSA-35jh-r3h4-6jhm`).

Expected behavior:
- `detectTestProfile` selects `vitest`.
- `LOCKFILE_HYGIENE` allows `fsevents` (in `INSTALL_SCRIPT_ALLOWLIST`).
- Baseline runs twice under `vitest`, attempt 1 bumps `lodash` to `4.17.21` and passes -> `SUCCEEDED`.
