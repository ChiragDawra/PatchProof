# 72-Hour Delivery Plan

## Objective

Deliver a narrow, reliable, independently verified autonomous
remediation system with strong safety evidence.

## Hours 0-6: Foundation

Chirag:
- Execute scaffold.md.
- Review contracts and migration.
- Commit scaffold and share SHA.

Parth:
- Review worker security and fixture strategy.
- Prepare local Docker environment.

Shivraj:
- Review GitHub App setup and dashboard design.
- Prepare webhook and mock adapter tests.

Exit: all members can install and run scaffold.

## Hours 6-12: Contract freeze

Chirag:
- Run creation, state machine and persistence.

Parth:
- Worker launcher and immutable snapshot loading.

Shivraj:
- Signature verification and alert normalization.

Exit: contract tests green and interfaces frozen.

## Hours 12-24: First vertical slices

Chirag:
- Orchestrator against mocks.
- Policy and audit events.

Parth:
- Baseline install/build/test.
- Advisory scan and dependency bump.

Shivraj:
- GitHub snapshot and base SHA.
- Dashboard run list and details.

Exit: baseline evidence and mock publication work.

## Hours 24-36: Core integration

Chirag:
- Real sandbox adapter wiring.
- Attempt and failure handling.

Parth:
- Candidate reconstruction and independent gates.

Shivraj:
- Branch and draft PR creation.
- SSE event handling.

Exit: clean-bump fixture reaches one verified PR.

## Hours 36-48: Differentiation

Chirag:
- Bounded model repair.
- Publication intent and reconciliation.

Parth:
- Compatibility fixture and test-tampering checks.

Shivraj:
- Reconciliation implementation.
- Evidence-rich dashboard.

Exit: compatibility-repair fixture completes unattended.

## Hours 48-60: Reliability and safety

All:
- Official Trap Pack when available.
- Adversarial tests.
- Kill switch.
- Cancellation.
- Restart and duplicate handling.
- Evidence export.

Exit: no known failing safety-critical acceptance test.

## Hours 60-68: Freeze and polish

- Reproduce fresh setup.
- Finalize README, AGENT.md and SAFETY.md.
- Commit test results.
- Rehearse demo.
- Fix only critical issues.

## Hours 68-72: Submission buffer

- Record final demo.
- Check repository visibility and license.
- Verify required submission materials.
- Submit before official deadline.

## Work and rest

Maintain staggered rest periods.
No individual should attempt 72 hours without sleep.
Keep one rested engineer available for integration and review.

## Cut decisions

Hour 24: if baseline is unstable, restrict to controlled fixtures.
Hour 36: if live GitHub is blocked, retain persistent sandbox adapter.
Hour 48: if model integration is unstable, retain fixture repair
and disclose its simulated nature.
Hour 60: stop all optional feature development.

Never bypass failed verification for the sake of a demo.
