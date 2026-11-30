# Live Gemini runs

Audit events from `compatibility-repair` runs on 2026-11-30, exported from each run's database. They
used the real Docker worker and simulated GitHub, with uncommitted changes on top of `c4c7643`.

| Trace | Result |
|---|---|
| [gemini-3.5-flash-lite-run-1.jsonl](gemini-3.5-flash-lite-run-1.jsonl) | SUCCEEDED, 18 model calls |
| [gemini-3.5-flash-lite-run-2.jsonl](gemini-3.5-flash-lite-run-2.jsonl) | SUCCEEDED, 9 model calls |
| [gemini-3.5-flash-lite-run-3.jsonl](gemini-3.5-flash-lite-run-3.jsonl) | SUCCEEDED, 11 model calls |
| [gemini-3.8-flash-failed.jsonl](gemini-3.8-flash-failed.jsonl) | FAILED MODEL_UNAVAILABLE |

Another successful run is not included because the agent could read the fixture's answer. See
[tests/TEST_RESULTS.md](../../tests/TEST_RESULTS.md). Live Trap Pack traces are in `traces/trap/live/`.
