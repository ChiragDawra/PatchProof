# Technology Stack

## Core selections

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 LTS |
| Language | TypeScript 5.x, strict mode |
| Workspace | pnpm 10 |
| Backend | Fastify 5 |
| Frontend | React 19 + Vite |
| Database | SQLite |
| DB driver | better-sqlite3 |
| Validation | Zod |
| Unit tests | Vitest |
| UI tests | Playwright |
| GitHub | Octokit |
| Worker | Docker Engine + trusted launcher |
| Vulnerability data | OSV API |
| Target package manager | npm |
| Observability | Pino + structured audit events |
| Streaming | Server-Sent Events |
| Model | Provider-neutral typed repair adapter |
| CI | GitHub Actions |
| Formatting | Prettier |
| Lint | ESLint |

## Version policy

The scaffold agent selects compatible stable patch versions,
pins the runtime in .nvmrc, pins pnpm in packageManager,
uses exact direct dependency versions, and commits pnpm-lock.yaml.

Do not blindly install latest packages during later development.
All teammates must use the scaffold lockfile.

Node 24 and pnpm 10 are deliberate conservative choices for this
reconstructed pack, rather than the Node 26/pnpm 12 selection in
the earlier research summary.

## Why a monorepo

- Shared contracts without publishing internal packages.
- Atomic integration changes.
- One root lockfile.
- Consistent tests and CI.
- Clear ownership boundaries.

## Why SQLite

The MVP has a single control-plane instance and low concurrency.
SQLite simplifies local setup and credential-free demonstrations.

Enable WAL, foreign keys and a busy timeout.
Use transactions for state transitions and publication intent.
Do not deploy multiple control-plane replicas against the same file.

## Why SSE instead of WebSockets

Monitoring is primarily server-to-client.
SSE supports simple reconnects and ordered event cursors.
Control operations remain authenticated HTTP POST requests.

## Why a bounded model adapter

The model handles compatibility repair, not workflow control.
The adapter returns validated file-edit proposals.
It receives no credentials, arbitrary shell tools or publication tools.

## Why Docker

Build and test commands execute untrusted repository code.
Docker provides a practical hackathon isolation layer.

Use a dedicated disposable runner.
A trusted launcher controls Docker; untrusted containers never
receive the host Docker socket.

Production deployment would require stronger isolation,
network policy, tenant isolation and independent security review.
