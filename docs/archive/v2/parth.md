# Parth - Sandbox and Independent Verification

## Mission

Build the component that independently establishes whether a
dependency remediation actually passes the required checks.

Your verifier is the technical credibility of PatchProof.

## Read first

API_CONTRACTS.md, SECURITY.md, SAFETY.md,
FIXTURES.md, TEST_PLAN.md and INTEGRATION.md.

## Owned paths

- packages/sandbox/
- packages/verifier/
- worker/
- fixtures/

## Suggested files

packages/sandbox/src/
- docker-launcher.ts
- workspace.ts
- command-runner.ts
- dependency-cache.ts
- sandbox-adapter.ts

packages/verifier/src/
- baseline.ts
- candidate.ts
- osv-client.ts
- lockfile.ts
- test-parser.ts
- protected-files.ts
- evidence.ts

worker/
- Dockerfile
- runner.ts
- README.md

## Work package P1: Worker boundary

Implement a trusted Docker launcher.

Requirements:
- Fixed command profiles, not arbitrary model commands.
- Non-root user.
- Dropped capabilities.
- no-new-privileges.
- Resource limits.
- Explicit timeout.
- Cancellation.
- No host Docker socket in untrusted container.
- No credentials.
- Offline build and test.
- Cleanup in finally block.

Use a disposable dedicated runner for live untrusted repositories.

## Work package P2: Snapshot handling

Resolve SnapshotRef through trusted snapshot storage.
Verify snapshot digest.
Reject symlinks, special files, traversal and unsafe archive entries.
Create fresh workspace for each verification attempt.

Never reuse a candidate's modified node_modules as independent proof.

## Work package P3: Baseline

Support a single npm repository with package-lock.json.

Validate scope:
- Direct dependency.
- Supported lockfile.
- Supported test profile.
- No unsupported install scripts.
- No monorepo.

Install using:

    npm ci --ignore-scripts

Use controlled dependency acquisition and offline execution.
Run build and tests using approved profiles.
Run tests twice and compare counts.
Record protected-file hashes.
Confirm target advisory exists.

Return BaselineReport.

## Work package P4: Deterministic bump

Validate fixed version against advisory information.
Reject unsupported major upgrades.
Modify only the target dependency version.
Regenerate lockfile using trusted npm operations.
Check unrelated dependency changes.
Return CandidatePatch with canonical digest.

Do not execute arbitrary package-defined install hooks.

## Work package P5: Candidate verifier

For each attempt:
1. Reconstruct from immutable base.
2. Validate patch paths and digests.
3. Apply approved edits.
4. Recompute candidate digest.
5. Install from candidate lockfile.
6. Build offline.
7. Run tests offline.
8. Parse observed test counts.
9. Scan resolved dependencies.
10. Compare target advisory aliases.
11. Compare new known vulnerabilities.
12. Compare protected-file hashes.
13. Return VerificationReport.

Missing evidence means UNKNOWN or FAIL, never PASS.

## Work package P6: Repair context

Return only:
- Relevant source files.
- Their hashes.
- Bounded redacted diagnostics.
- Package old/new versions.

No secrets.
No environment files.
No unrestricted repository dump.

## Work package P7: Fixtures

Implement clean-bump and compatibility-repair first.
Then implement broken-baseline, protected-test-edit,
malicious-readme and timeout fixtures.

Coordinate stale-base and uncertain-publication fixtures with Shivraj.

Use clearly labelled synthetic advisory data when needed.

## Acceptance

- Worker executes only inside isolation boundary.
- Baseline and candidate are independently reconstructed.
- Target advisory detection is reliable for supported fixtures.
- Missing scan result fails closed.
- Test reduction detected.
- Protected-file modifications detected.
- Candidate digest bound to evidence.
- Timeout and cancellation terminate worker.
- No GitHub or model credentials in worker.
- Contract tests pass.

## First six hours

1. Worker image and trusted launcher.
2. Immutable fixture snapshot.
3. Command profiles and timeout.
4. Baseline installation.
5. Baseline build/test parsing.
6. Share first BaselineReport with Chirag.

## Handoff

Export one SandboxAdapter implementation.
Do not modify control-plane orchestration.
Provide exact setup commands and worker limitations.
