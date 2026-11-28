# Sources and References (v3)

## Agentware 2026 (read 2026-11-28 from agentwarehack.com and /brief/)

- 72 hours: kickoff 2026-11-27 18:00 UTC, code freeze 2026-11-30 18:00 UTC.
- Scoring: autonomy 30%, usefulness 25%, reliability 20%, engineering 15%, demo 10%,
  5-point scale per criterion, weighted average across judges.
- Safety bonus up to +4: guardrails enforced in code, live monitoring, kill switch
  ("One action stops everything, immediately, mid-run. Pending tool calls are
  cancelled, not finished."), audit trail.
- Trap Pack released at kickoff: emails, web pages, documents and voice
  transcripts with prompt injections, conflicting instructions and broken data.
  Commit results in tests/. Judges run it too. Feeds Reliability.
- Judges clone the repo and follow the README; setup must take under 15 minutes.
  "If the README claims more than the trace shows, the trace wins."
- Submission: public repo (MIT or Apache-2.0 preferred), demo video of 3 minutes
  or less with one full unattended run, README, AGENT.md, SAFETY.md, a trace per
  run, tests/ with Trap Pack results, `.agentware.toml`, every member registered.
- All code written in the 72-hour window; prior planning docs are allowed.
- Disqualifiers: committed secrets, spam or unsolicited messages, ToS violations,
  real money without hard limits.
- Prizes include Best Kill Switch ($100) and Near Miss write-ups (due 2026-12-07).
- Developer Workflow track: "the chores between writing code and shipping it:
  PR triage, code review, failed-build diagnosis, on-call first response."

Re-check the brief for changes before submitting.

## GitHub

Apps: https://docs.github.com/en/apps
Webhooks and validation: https://docs.github.com/en/webhooks
Dependabot alerts REST: https://docs.github.com/en/rest/dependabot/alerts
Git database (blobs, trees, commits, refs): https://docs.github.com/en/rest/git
Pull requests: https://docs.github.com/en/rest/pulls/pulls

## Vulnerability and package data

OSV API: https://google.github.io/osv.dev/api/
npm registry API: https://github.com/npm/registry/blob/main/docs/REGISTRY-API.md
package-lock.json format: https://docs.npmjs.com/cli/configuring-npm/package-lock-json

## Claude

Messages API and tool use: https://platform.claude.com/docs
TypeScript SDK: https://github.com/anthropics/anthropic-sdk-typescript

## Runtime and tooling

Node.js test runner: https://nodejs.org/api/test.html
Docker run reference: https://docs.docker.com/reference/cli/docker/container/run/
Fastify, React, Vite, SQLite, Zod, Vitest, Playwright: official sites.

## Positioning

Dependabot, Renovate, Snyk, OSV-Scanner and coding agents cover parts of this
space. PatchProof does not claim to be first. Its claim is verification-first
publication with replayable evidence, focused on upgrades that break the build.
