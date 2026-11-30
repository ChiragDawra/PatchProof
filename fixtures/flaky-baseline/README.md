# Fixture: flaky-baseline

Negative fixture (T13): tests depend on clock parity (`hrtime.bigint()` + `Date.now()`), causing test statuses (`passed` vs `skipped`) to differ between the two baseline runs while `failed === 0`.
Expected: `BASELINE_TESTS` PASS, `BASELINE_STABILITY` FAIL -> `ABSTAINED BASELINE_FLAKY`.
