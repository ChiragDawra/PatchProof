# Technology Stack (v3)

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 LTS |
| Language | TypeScript 5.x, strict |
| Workspace | pnpm 10 |
| Backend | Fastify 5 |
| Frontend | React 19 + Vite, Tailwind + a component library |
| Database | SQLite via better-sqlite3 |
| Validation | Zod |
| Unit / UI tests | Vitest / Playwright |
| GitHub | Octokit with a GitHub App, request-hook allowlist |
| Model | Claude `claude-opus-5-5` via `@anthropic-ai/sdk` (Messages API), or Gemini `gemini-3.8-flash` via REST; one manual tool loop |
| Worker | Docker Engine, trusted launcher, fetch + exec containers |
| Vulnerability data | OSV API (live) and recorded cassettes (sandbox) |
| Package metadata | npm registry packuments and tarballs (text extraction only) |
| Target package manager | npm, package-lock.json v2/v3 |
| Fixture tests | Node built-in test runner with JUnit reporter |
| Observability | Pino, hash-chained audit events, SSE |
| CI | GitHub Actions |
| Formatting / lint | Prettier / ESLint |

## Version policy

The scaffold pins exact versions, Node in .nvmrc, pnpm in packageManager, and
commits pnpm-lock.yaml. No blind "latest" installs later. The worker image pins
its base image by digest and its npm version; fixture lockfiles are generated
with that npm version.

## Why these choices

- Monorepo: shared contracts, atomic integration, one lockfile.
- SQLite: single process, zero setup for judges. WAL, foreign keys, busy timeout.
  One control-plane process only.
- SSE: server-to-client monitoring with ordered replay; controls stay as POST.
- Manual Messages API loop instead of a hosted agent runtime: the model must not
  get a shell, and the policy engine must see every tool call.
- `claude-opus-5-5` with adaptive thinking at effort `high`: repair is multi-step
  code reasoning over unfamiliar APIs; cost is bounded by per-run budgets.
- Docker: practical isolation for a hackathon; production needs VMs.
- node:test for fixtures: no test-framework dependencies, so fixtures install
  offline from a tiny cache and judges' setup stays fast.
