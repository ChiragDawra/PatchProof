# Fixture: compatibility-repair

Primary major-upgrade repair fixture using real advisory `GHSA-rp65-9cf3-cjxr` (`CVE-2021-3803`) on `nth-check@1.0.2`.

Why `nth-check` was selected over `node-forge` and `xml2js`:
1. Only fixed version is a new major (`2.0.1`; `2.0.0` is still affected, no `1.x` fix, no other OSV advisories).
2. Real API shape break: `1.0.2` exports `module.exports = fn`, whereas `2.0.1` uses TypeScript CommonJS `exports.default = nthCheck` (so `nthCheck(formula)` throws `TypeError: nthCheck is not a function`).
3. Repair (`require("nth-check").default`) preserves full functionality without weakening security.
4. Tiny tarballs (`1.0.2` 2.8 KB, `2.0.1` 4.7 KB) with only `boolbase` and zero install scripts.

Expected behavior:
- Baseline passes twice, `TARGET_PRESENT` passes.
- Attempt 1 (`1.0.2 -> 2.0.1`): `TARGET_REMOVED` PASS, `CANDIDATE_TESTS` FAIL (repairable).
- Attempt 2 (`model: "fixture"` or live Claude): reads diagnostics + `src/index.js` + `nth-check@2.0.1/lib/index.d.ts`, updates `require("nth-check")` to `require("nth-check").default`.
- All mandatory gates pass -> `SUCCEEDED`, draft PR labelled `ai-source-edits`.
