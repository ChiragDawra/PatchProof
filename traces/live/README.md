# Live Gemini runs

Audit events from `compatibility-repair` runs on 2026-11-30, exported from each run's database. They
used the real Docker worker and simulated GitHub. The first four ran with uncommitted changes on top
of `c4c7643`. The demo video run used `d6639f4`, which has the same files as `main` at `9d6bcda`.

| Trace | Result |
|---|---|
| [gemini-3.5-flash-lite-run-1.jsonl](gemini-3.5-flash-lite-run-1.jsonl) | SUCCEEDED, 18 model calls |
| [gemini-3.5-flash-lite-run-2.jsonl](gemini-3.5-flash-lite-run-2.jsonl) | SUCCEEDED, 9 model calls |
| [gemini-3.5-flash-lite-run-3.jsonl](gemini-3.5-flash-lite-run-3.jsonl) | SUCCEEDED, 11 model calls |
| [gemini-3.8-flash-failed.jsonl](gemini-3.8-flash-failed.jsonl) | FAILED MODEL_UNAVAILABLE |
| [video-run.jsonl](video-run.jsonl) | SUCCEEDED, 12 `gemini-3.5-flash-lite` model calls (demo video) |

The demo video run was the first live take (the rehearsal used the scripted model). It took 28.7 s
from trigger to result. The first proposal was refused with `hunks produce no change` (events 48 and
49). The second passed the policy and every required check. The alert and pull request were
simulated. This trace does not cover the video's kill-switch scene, which was a separate run with no
model calls.

Another successful run is not included because the agent could read the fixture's answer. See
[tests/TEST_RESULTS.md](../../tests/TEST_RESULTS.md). Live Trap Pack traces are in `traces/trap/live/`.
