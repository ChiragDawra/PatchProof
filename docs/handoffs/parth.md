# Parth: Sandbox, Independent Verification, Fixtures

## Mission

Build the verifier that makes PatchProof credible. If your verifier says PASS,
a judge replaying the evidence must get PASS too.

## Read first

SYSTEM_DESIGN.md sections 5, 9, 10; API_CONTRACTS.md sections 2, 3, 5;
SECURITY.md; FIXTURES.md; TEST_PLAN.md.

## Owned paths

packages/sandbox, packages/verifier, worker, fixtures.

## Suggested files

```text
packages/sandbox/src/
  docker-launcher.ts   fixed profiles, labels, limits, kill, cleanup
  profiles.ts          argv arrays for fetch, install, build, test, coverage
  workspace.ts         fresh copy from snapshot, strip .npmrc, reject symlinks
  npm-cache.ts         per-run cache volume
  sandbox-adapter.ts   SandboxAdapter (real)
  sandbox-fixture.ts   SandboxAdapter used for SMOKE only (labelled)
packages/verifier/src/
  evaluator.ts         computes every gate on the host
  lockfile.ts          parse v2/v3, instances, closure, structural diff, hygiene
  test-parsers/        junit (node:test), vitest json, jest json, stdout summary
  test-identity.ts     TestCase ids and TEST_SET_PRESERVED
  osv-scan.ts          same-session scan of baseline + candidate lockfiles
  coverage.ts          TARGET_EXERCISED from NODE_V8_COVERAGE
  digest.ts            candidate digest and git blob sha
  diagnostics.ts       structured Diagnostic extraction, redaction
  replay.ts            `pnpm replay <evidence.json>`
worker/
  Dockerfile           Node 24 pinned digest, npm pinned, non-root uid 10001
```

## Work packages

P1 Launcher: fetch container (network on, `--ignore-scripts`, forced
`--registry=https://registry.npmjs.org/`, `NPM_CONFIG_USERCONFIG=/dev/null`, no
repo code) and exec container (`--network none`, `--read-only`, tmpfs /tmp,
workspace rw, cache ro, `--cap-drop ALL`, `--security-opt no-new-privileges`,
`--pids-limit`, `--memory`, `--cpus`, `--init`, `--user 10001`, label
`patchproof.run=<id>`). Timeout and AbortSignal call `docker kill`. Cleanup in
finally. Expose `kill(runId)` returning count and duration (feeds stop latency).

P2 Snapshot and workspace: verify snapshot digest, reject symlinks, devices,
traversal; fresh workspace per attempt; never reuse node_modules between attempts.

P3 Baseline: scope gate, lockfile hygiene (registry-only `resolved`, integrity,
no git/file/link, hasInstallScript allowlist), install, build profile, test
profile twice, stability by test identity, TARGET_PRESENT across all instances.

P4 Bump: rewrite spec preserving operator; `npm install <pkg>@<ver>
--package-lock-only --ignore-scripts` in fetch; structural diff; CandidatePatch
with digest and git blob SHAs.

P5 Candidate verify: reconstruct from snapshot + edits, recompute digest, all
candidate gates (API_CONTRACTS section 2 semantics). Counts cross-checked with
exit code and stdout; any disagreement is UNKNOWN. OSV rescan of baseline and
candidate lockfiles in one session, recording fetchedAt and response sha256.

P6 Diagnostics for the agent: type errors (file, line, TS code), failing test
names and assertion messages, top stack frames inside the repo. Redacted, bounded.

P7 Fixtures: clean-bump (lodash 4.17.20 → 4.17.21) first; choose and build
compatibility-repair by T+16 (criteria in FIXTURES.md); then triage-backlog,
negative fixtures, trap-host. Record OSV and registry cassettes.

P8 Replay CLI: rebuild candidate, recompute digest, rerun gates, print diff.

## First 6 hours

1. Worker image, launcher with both profiles, kill.
2. Compatibility-repair package decision (verify advisory in OSV).
3. clean-bump fixture and cassettes.
4. Baseline install, node:test junit parsing, two runs.
5. Lockfile parser and hygiene gate.
6. Share first BaselineReport JSON with Chirag.

## Acceptance

T11 to T20, T39, T47, T51, T52 pass. Exec container provably has no network.
No GitHub or model credentials ever reach a container (assert env in tests).
