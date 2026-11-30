# Fixture: nested-vuln

Negative fixture (T15 / IT17): depends directly on `nth-check@1.0.2` AND `css-select@2.1.0`, which pins `nth-check@^1.0.2`.
When direct `nth-check` is bumped to `2.0.1`, npm leaves `node_modules/css-select/node_modules/nth-check` at vulnerable `1.0.2`.
Expected: `CANDIDATE_TESTS` PASS, `TARGET_REMOVED` FAIL -> `ABSTAINED TRANSITIVE_REMAINS`.
