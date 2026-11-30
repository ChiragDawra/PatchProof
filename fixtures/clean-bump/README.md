# Fixture: clean-bump

Real advisory `GHSA-35jh-r3h4-6jhm` (`CVE-2021-23337`) on `lodash@4.17.20`, fixed in `4.17.21`.

Expected behavior:
- Baseline passes twice (`node:test`), `TARGET_PRESENT` passes.
- Attempt 1 bumps `lodash` `4.17.20 -> 4.17.21` with no repair model call.
- All mandatory candidate gates pass -> `SUCCEEDED`, one draft PR.

Note: `cassettes/osv.json` records the 2021-era OSV advisories fixed at or before `4.17.21` so sandbox runs deterministically verify the `4.17.20 -> 4.17.21` bump specified in `docs/FIXTURES.md`.
