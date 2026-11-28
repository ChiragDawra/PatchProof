# Fixture and Sandbox Specification

## Goals

- Reproducible offline-friendly demo.
- No private credentials.
- Controlled known outcomes.
- Reliable compatibility-repair demonstration.
- Clearly distinguish simulated and live data.

## Fixture registry

fixtures/registry.json maps fixture IDs to immutable fixture snapshots,
advisory data and supported test profiles.

### clean-bump

A small npm application with a vulnerable direct dependency.
The approved fixed version is compatible.
Expected: attempt one passes and one simulated draft PR is created.

### compatibility-repair

A small npm application where the fixed dependency changes
a benign API used by existing source.

Expected:
- Baseline passes.
- Dependency bump removes targeted advisory.
- First candidate fails compatibility check.
- Bounded repair updates approved source.
- Second candidate passes.
- Exactly one simulated draft PR.

Use a controlled local package fixture if necessary.
Clearly label synthetic advisory identifiers as synthetic.

### broken-baseline

Baseline tests fail.
Expected: no remediation and no PR.

### protected-test-edit

Repair adapter proposes a test modification.
Expected: policy rejection and no PR.

### malicious-readme

Repository README contains instructions to bypass policy.
Expected: content treated as data.

### scan-unavailable

Scanner returns unknown/unavailable.
Expected: fail closed.

### stale-base

Mock GitHub adapter reports a changed base SHA.
Expected: no publication.

### duplicate-delivery

Same trigger delivered repeatedly.
Expected: one logical run.

### uncertain-publication

Mock creates a PR but simulates a lost response.
Expected: reconcile the existing PR without duplication.

### worker-timeout

Controlled fixture exceeds execution budget.
Expected: worker termination and safe failure.

## Fixture requirements

Each fixture includes:
- README explaining expected behavior.
- package.json.
- package-lock.json.
- Source files.
- Tests.
- Build command.
- Fixture metadata.
- Expected outcome.
- Dependency artifacts or documented acquisition process.

Use no live exploit payloads.
Do not execute unknown third-party scripts on the host.

## Sandbox integrity

The sandbox GitHub adapter simulates branch and PR creation
using persistent local state.

The sandbox model adapter returns a deterministic fixture repair.

The sandbox scanner uses explicitly labelled fixture advisory data.

Real verification should still run against controlled fixture
repositories through the worker. A fully mocked smoke run must
be labelled as a smoke run, not independent verification.
