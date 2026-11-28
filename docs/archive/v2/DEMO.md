# Three-Minute Demo Plan

## Story

A dependency alert is easy to detect.
Producing a trustworthy fix is the hard part.

PatchProof performs the remediation autonomously,
but independent verification controls publication.

## Primary demo timeline

00:00-00:20
Introduce the problem and show the vulnerable fixture repository.

00:20-00:35
Trigger one security alert.
No further approval or interaction is needed for this authorized run.

00:35-01:00
Show baseline installation, build, tests and targeted advisory.

01:00-01:25
Show deterministic dependency bump and compatibility failure.

01:25-01:50
Show bounded source repair and fresh independent verification.

01:50-02:10
Show all mandatory gates passing and candidate digest matching.

02:10-02:30
Show one evidence-rich draft PR or clearly labelled sandbox PR.

02:30-02:50
Show a separate adversarial fixture being rejected.
Show global stop and audit trace.

02:50-03:00
Summarize the product and human-review boundary.

## Dashboard layout

- Run list with current state.
- Active run timeline.
- Baseline versus candidate dependency versions.
- Verification gate table.
- Attempt counter.
- Candidate digest.
- Evidence export.
- PR link or sandbox receipt.
- Visible global stop control.

## PR body

```markdown
## Security remediation

Advisory: ...
Package: ...
Before: ...
After: ...

## Independent verification

- Installation: PASS
- Build: PASS
- Tests: PASS
- Target advisory removed: PASS
- No new known vulnerabilities: PASS
- Protected files unchanged: PASS

Base SHA: ...
Candidate digest: ...
PatchProof run: ...

This draft PR requires human review before merge.
```

## Rehearsal

Warm approved images and dependency caches.
Reset fixture state.
Run the complete workflow three times.
Measure actual duration.
Keep a recorded successful run as backup.

Do not splice separate executions to imply a single unattended run.
Do not present simulated GitHub or advisory data as live.
