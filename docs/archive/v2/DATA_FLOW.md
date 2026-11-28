# Data Flow and Execution

## Trigger-to-result sequence

```mermaid
sequenceDiagram
    participant G as GitHub or Fixture
    participant C as Control Plane
    participant D as Database
    participant S as Sandbox
    participant M as Repair Model
    participant P as GitHub Adapter

    G->>C: Authenticated normalized alert
    C->>D: Deduplicate and create run
    C->>P: Resolve immutable base snapshot
    C->>S: Establish baseline
    S-->>C: Baseline evidence
    C->>S: Prepare dependency bump
    S-->>C: Candidate patch
    C->>S: Verify fresh candidate
    S-->>C: Verification report
    alt Repairable compatibility failure
        C->>M: Redacted diagnostic context
        M-->>C: Typed source edits
        C->>C: Validate edits and budget
        C->>S: Verify final candidate
        S-->>C: Independent evidence
    end
    alt All mandatory gates pass
        C->>P: Check current base SHA
        C->>D: Persist publication intent
        C->>P: Publish exact verified candidate
        P-->>C: Draft PR receipt
        C->>D: Persist terminal success
    else Gate fails
        C->>D: Persist failure and reason
    end
```

## Baseline data

Inputs:
- Repository snapshot reference.
- Immutable base SHA.
- Target package and installed version.
- Advisory identifiers and aliases.
- Approved test profile.

Outputs:
- Manifest and lockfile digests.
- Protected-file hashes.
- Installed dependency graph.
- Advisory scan results.
- Build result.
- Two test results and observed counts.
- Baseline evidence digest.

## Remediation data

Attempt one:
- Choose an allowed fixed version.
- Update the target direct dependency.
- Regenerate package-lock.json using trusted npm commands.
- Reject unrelated or excessive dependency changes.

Attempt two:
- Only for eligible build/test compatibility failures.
- Send bounded redacted diagnostics and relevant source files.
- Accept typed edits to existing approved source files.
- Combine edits with the original dependency bump.
- Reconstruct and verify from the original immutable base.

## Publication data

The PR contains:
- Advisory identifier.
- Package and old/new versions.
- Base SHA.
- Candidate digest.
- Verification gate summary.
- Test counts.
- Evidence identifier.
- Run identifier.
- Known limitations.

Never include credentials, raw private source dumps or unredacted logs.

## Kill-switch sequence

```mermaid
sequenceDiagram
    participant U as Operator
    participant C as Control Plane
    participant D as Database
    participant W as Worker

    U->>C: Enable global stop
    C->>D: Persist stop flag
    C->>W: Abort active worker
    W-->>C: Termination result
    C->>D: Record cancellation evidence
    C-->>U: Stop status
```

An in-flight GitHub API operation cannot always be recalled.
Record and reconcile its outcome instead of claiming it was undone.

## Audit event flow

Every transition and gate decision produces a typed event.
Events are stored before streaming to the dashboard.

Event cursor = database event sequence.
SSE reconnect uses Last-Event-ID to replay missed events.

Logs are redacted before persistence and before model submission.
