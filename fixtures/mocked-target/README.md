# Fixture: mocked-target

Advisory-warning fixture (IT16): tests mock `lodash` via `Module._load` before requiring `src/index.js`, so `node_modules/lodash/` never executes under `NODE_V8_COVERAGE`.
Expected: mandatory gates PASS, non-mandatory `TARGET_EXERCISED` is NOT PASS (warning noted in PR) -> `SUCCEEDED`.
