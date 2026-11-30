# Fixture: duplicate-delivery

Idempotency fixture (T03 / T23 / IT09): submits the same trigger payload 5 times.
Expected: deduplicated into 1 logical run and 1 draft PR -> `SUCCEEDED`.
