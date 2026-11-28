# Data Flow and Execution (v3)

## Trigger to result

```mermaid
sequenceDiagram
    participant T as Trigger (webhook, poller, fixture)
    participant C as Control plane
    participant K as Knowledge
    participant S as Sandbox
    participant A as Repair agent
    participant M as Claude
    participant G as GitHub adapter

    T->>C: Normalized alert
    C->>C: Dedup, create run (QUEUED)
    C->>G: Snapshot default branch, pin base SHA
    C->>K: OSV ranges, packument
    K-->>C: TriageDecision (version or abstain)
    C->>S: Baseline (install, build, tests x2, scan)
    S-->>C: BaselineReport
    C->>S: Prepare deterministic bump (attempt 1)
    S-->>C: CandidatePatch
    C->>S: Verify candidate from fresh snapshot
    S-->>C: VerificationReport
    alt Repairable failure
        C->>A: RepairSessionInput + diagnostics
        loop Bounded tool loop
            A->>M: messages + tool results
            M-->>A: tool_use (read_file, search_code, read_changelog...)
            A->>A: Execute read-only tool, redact, wrap untrusted
        end
        A->>C: verifyProposal(hunks)
        C->>C: Policy engine
        C->>S: Verify attempt 2 from fresh snapshot
        S-->>C: VerificationReport
        C-->>A: Gate summary and new diagnostics
        A-->>C: RepairOutcome
    end
    alt All mandatory gates pass
        C->>G: Base SHA current? Alert open? Duplicate PR?
        C->>C: Persist publication intent
        C->>G: Blobs, tree, commit, branch, draft PR
        G-->>C: Receipt with blob SHAs
        C->>C: PUBLISHED_TREE_MATCH, SUCCEEDED
    else Gate fails or agent abstains
        C->>C: ABSTAINED with reason and diagnosis
        opt Triggered by red Dependabot PR
            C->>G: Diagnosis comment (if enabled)
        end
    end
```

## Triage data

Inputs: alert, resolved version and declared spec (from snapshot lockfile and
package.json), OSV vulns for the package, packument.
Outputs: TriageDecision (eligible, score, selected version, major flag,
rejected versions with reasons, data conflicts).

Score (higher first): severity weight (CRITICAL 40, HIGH 30, MEDIUM 20, LOW 10,
UNKNOWN 5) + 10 if a same-major fix exists + 5 if direct runtime dependency
- 5 if a major upgrade is required.

## Baseline data

Outputs: snapshot digest, lockfile digest, protected paths, two TestRunResults,
build result, findings for all lockfile instances, env fingerprint, evidence digest.

## Remediation data

Attempt 1 (deterministic):
- Rewrite the target spec in package.json (operator preserved).
- In the fetch container: `npm install <pkg>@<ver> --package-lock-only --ignore-scripts`.
- Evaluator computes the structural lockfile diff; out-of-closure changes fail
  LOCKFILE_SCOPE.

Attempts 2 and 3 (repair agent):
- Agent receives diagnostics, reads code and dependency docs through tools.
- Proposes hunks; trusted applier builds FileEdits; policy validates.
- Candidate = bump edits + repair edits, reconstructed from the original snapshot.

## What the model sees

- Package name, old and new version, major flag.
- Redacted diagnostics (type errors, failing test names and messages).
- Files it explicitly reads through tools, redacted, wrapped as untrusted.
- Dependency .d.ts, README and changelog excerpts, wrapped as untrusted.

Never: credentials, environment files, git metadata, files outside readable
roots, full lockfiles, other repositories.

## Publication data

PR title: `fix(deps): bump <pkg> <from> → <to> (<advisoryId>)`.
PR body: Proof Card (DEMO.md), gate table, test counts before and after,
dependency changes, AI edit summary with rationale, evidence digest, run id,
known limitations, marker comment.

## Kill switch sequence

```mermaid
sequenceDiagram
    participant U as Operator
    participant C as Control plane
    participant D as Database
    participant W as Containers
    participant M as Claude stream
    participant G as GitHub request

    U->>C: POST /system/stop
    C->>D: Persist global_stop=true, GLOBAL_STOP_CHANGED
    par Abort everything
        C->>W: docker kill (label patchproof.run)
        C->>M: AbortController.abort()
        C->>G: AbortController.abort()
    end
    W-->>C: Killed
    C->>D: Runs to CANCELLED or RECONCILING, STOP_COMPLETED(stopLatencyMs)
    C-->>U: {stopped: true, stopLatencyMs}
```

An already-dispatched GitHub write cannot be recalled. It is reconciled and
reported, never claimed as undone.

## Audit flow

Every event is stored (hash-chained) before it is streamed over SSE.
SSE event id = seq. Reconnect with Last-Event-ID replays missed events.
Logs and payloads are redacted before persistence and before model submission.
