# End-to-end tests

Owner: Chirag, with reviewed contributions. Trigger to receipt through the real Docker worker
(T29 to T34 in docs/TEST_PLAN.md), with the fixture model and simulated GitHub: clean-bump,
compatibility-repair, a global stop mid-run, and every ready fixture ending as its `fixture.json`
expects. Run `pnpm worker:build`, then `pnpm test:e2e`. Without a ready worker the suite fails; it
never skips. It also runs in the CI `docker` job.
