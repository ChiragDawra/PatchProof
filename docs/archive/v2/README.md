# PatchProof

## From vulnerability alert to verified pull request

Dependabot identifies vulnerable dependencies.
PatchProof attempts to remediate them, verifies the result independently,
and opens a draft pull request only when all required checks pass.

## Problem

Dependency upgrades can break application APIs, dependency resolution,
builds, and tests. Maintainers must investigate alerts, evaluate versions,
make compatibility changes, and establish confidence in the result.

PatchProof automates this workflow while retaining human review.

## Core workflow

1. Receive an authenticated security alert.
2. Pin the target repository to an immutable commit.
3. Establish a clean baseline.
4. Confirm the targeted vulnerability.
5. Generate a minimal dependency upgrade.
6. Verify the candidate in a fresh isolated environment.
7. If necessary, attempt one bounded compatibility repair.
8. Reverify all mandatory gates.
9. Check the current base commit and publication policy.
10. Create one evidence-rich draft PR or stop safely.

## What makes it different

- Independent deterministic verification.
- Evidence-backed publication policy.
- Explicit failure and abstention states.
- Bounded model-generated source repair.
- Protected test and configuration files.
- Reconstructable audit trail.
- Live monitoring and emergency stop.
- Credential-free sandbox mode.

## Supported scope

Single npm package repository, package-lock.json, direct runtime
dependency, supported JavaScript/TypeScript test configuration,
one advisory and one repository per run.

Monorepos, major upgrades, unsupported install scripts, arbitrary
package managers, and automatic merges are outside the P0 scope.

## Quick start

Follow DEV_SETUP.md after the scaffold has been implemented.

Expected commands:

    corepack enable
    pnpm install --frozen-lockfile
    pnpm db:migrate
    pnpm dev

Sandbox mode must be the default.

## Security notice

PatchProof is a hackathon prototype, not a production security boundary.
Containers reduce risk but do not provide absolute isolation.
Use a disposable dedicated runner for untrusted repository execution.
Never expose production credentials to a verification worker.

A successful run verifies the targeted advisory and configured checks.
It does not establish that a repository is entirely secure.

## License

MIT, subject to review of all third-party dependencies and fixtures.
