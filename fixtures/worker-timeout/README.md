# Fixture: worker-timeout

Negative fixture (T20 / IT14): test suite sleeps past `WORKER_TIMEOUT_SECONDS` inside `--network none` exec container.
Expected: launcher executes `docker kill`, cleans up container -> `FAILED TIMEOUT`.
