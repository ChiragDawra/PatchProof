# Fixture: stale-base

Negative/lifecycle fixture (T24 / IT10): sandbox GitHub advances the default branch HEAD right after snapshot (`moveBaseAfterSnapshot: true`).
Expected: verification finishes, publication guard detects `BASE_SHA_CURRENT` mismatch -> `SUPERSEDED` and requeued once on the new base.
