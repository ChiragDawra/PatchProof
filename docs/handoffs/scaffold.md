# Master Scaffold Prompt (v3)

## Role

You are the scaffold engineer for PatchProof. Read INDEX.md, SYSTEM_DESIGN.md,
API_CONTRACTS.md, DATABASE_DESIGN.md, SAFETY.md and CODING_AGENT_RULES.md first.
Build the foundation three coding agents will extend. Do not implement their modules.

All code is written now (after kickoff 2026-11-27 18:00 UTC). Do not import any
pre-existing project code.

## Step 1: Inspect

Current directory, git status, Node and pnpm versions, Docker availability.
Do not overwrite unrelated work.

## Step 2: Structure

```text
patchproof/
  apps/
    api/src/{core,db/migrations,routes}/ + server.ts
    web/src/{components,pages,lib}/ + App.tsx
  packages/
    contracts/src/{schemas,interfaces,states,gates,errors,events,index}.ts
    policy/src/index.ts
    agent/src/index.ts
    sandbox/src/index.ts
    verifier/src/index.ts
    knowledge/src/index.ts
    github/src/index.ts
  worker/{Dockerfile,README.md}
  fixtures/{registry.json,README.md}
  tests/{integration,e2e,trap/official,trap/internal}/
  traces/.gitkeep
  docs/ (all pack documents) and docs/handoffs/
  data/.gitkeep
  .github/workflows/ci.yml
  .agentware.toml
  CLAUDE.md          (copy of CODING_AGENT_RULES.md)
  README.md AGENT.md SAFETY.md LICENSE (MIT)
  .env.example .gitignore .nvmrc package.json pnpm-workspace.yaml
  tsconfig.base.json eslint.config.js
```

`.agentware.toml`:

```toml
track = "developer-workflow"
pitch = "An autonomous agent that turns security upgrades that break the build into independently verified draft PRs, and abstains with a diagnosis when it cannot prove a fix."
```

(Check the field names against the official brief/FAQ before submission.)

## Step 3: Tooling

Node 24 LTS exact patch in .nvmrc; pnpm 10 in packageManager; TypeScript strict;
`workspace:*`; exact direct versions; committed lockfile.

Root scripts: dev, build, lint, typecheck, test, test:integration, test:e2e,
db:migrate, db:prune, worker:build, setup:demo, demo, trap, replay, stop,
audit:verify.

Placeholder scripts print "NOT_IMPLEMENTED: <script>" and exit 1.

## Step 4: Contracts

Implement API_CONTRACTS.md in Zod with inferred types: all enums, TRANSITIONS,
GATE_SPECS, schemas, adapter interfaces, EvidenceBundle, AuditEvent with hash
fields, error codes, canonical_json and digest helpers. Schema tests for valid
and invalid examples, and a test that TRANSITIONS covers every state.

## Step 5: Database

Migration from DATABASE_DESIGN.md, connection with pragmas, migration runner,
repository helpers, test DB helper, audit append with hash chain and verify.

## Step 6: Adapters

Sandbox implementations (deterministic, labelled) for SandboxAdapter,
GitHubAdapter, KnowledgeAdapter and RepairAgent (fixture model).
Real implementations are placeholders that throw NOT_IMPLEMENTED; they never
report fake success.

## Step 7: API skeleton

/health, /ready, config validation (Zod over env), request ids, Pino logging with
redaction, error envelope, cookie session + CSRF middleware, route stubs that
return NOT_IMPLEMENTED for everything else.

## Step 8: Dashboard skeleton

Vite + React: mission control layout from DEMO.md with sample data, a visible
STOP button wired to a stub, MOCK DATA banner, mode and model badges.

## Step 9: Fixtures and worker

Registry skeleton with the fixture ids from FIXTURES.md; one smoke fixture.
Worker Dockerfile (Node 24 pinned, non-root) that builds.

## Step 10: Safety defaults

APP_MODE=sandbox, bind 127.0.0.1, ALLOW_LIVE_REPOS=false, .env and data/ ignored,
no host execution of target code, no merge capability, no privileged containers.

## Step 11: CI

Install pinned Node and pnpm, frozen install, lint, typecheck, test, build.
Separate job placeholder for Docker tests (test:e2e, trap).

## Step 12: Validate

Workspace installs, typecheck passes, migration runs, /health responds,
dashboard starts, contract tests pass, no credentials needed, git status clean
apart from intended files.

## Step 13: Commit and stop

Commit: `chore: scaffold PatchProof v3 contracts, control plane, adapters and CI`.
Do not push without team authorization.

Report: commit SHA, runtime versions, tree, commands run, test results,
placeholders, blockers, commands for teammates. Then stop.
