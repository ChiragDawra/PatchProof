# MASTER SCAFFOLD PROMPT

## Role

You are the principal software architect and repository scaffold
engineer for PatchProof.

Read every shared specification before making changes.

Your assignment is to build the foundation that three independent
coding agents will use. Do not implement their complete work packages.

## Step 1: Inspect

Inspect:
- Current directory.
- Existing files.
- Git status.
- Node and pnpm versions.
- Docker availability.

Do not overwrite unrelated existing work.

## Step 2: Create repository structure

```text
patchproof/
  apps/
    api/
      src/
        core/
        db/
          migrations/
        routes/
        server.ts
      package.json
      tsconfig.json
    web/
      src/
        components/
        pages/
        lib/
        App.tsx
      package.json
      tsconfig.json
  packages/
    contracts/
      src/
        schemas.ts
        interfaces.ts
        states.ts
        errors.ts
        index.ts
      package.json
    policy/
      src/index.ts
      package.json
    model/
      src/index.ts
      package.json
    sandbox/
      src/index.ts
      package.json
    verifier/
      src/index.ts
      package.json
    github/
      src/index.ts
      package.json
  worker/
    Dockerfile
    README.md
  fixtures/
    registry.json
    README.md
  tests/
    integration/
    e2e/
  docs/
    [shared specification files]
    handoffs/
      chirag.md
      parth.md
      shivraj.md
      scaffold.md
  data/
    .gitkeep
  .github/
    workflows/
      ci.yml
  .env.example
  .gitignore
  .nvmrc
  package.json
  pnpm-workspace.yaml
  pnpm-lock.yaml
  tsconfig.base.json
  eslint.config.js
  README.md
  AGENT.md
  SAFETY.md
  LICENSE
```

Use the ownership paths exactly.

## Step 3: Tooling

- Node 24 LTS.
- Select exact compatible patch version.
- Pin pnpm 10 in packageManager.
- TypeScript strict mode.
- Workspace dependencies use workspace:*.
- Exact direct dependency versions.
- Commit generated lockfile.

Configure root scripts:
- dev
- build
- lint
- typecheck
- test
- test:integration
- test:e2e
- db:migrate
- worker:build

Use shared package exports consistently.
Ensure workspace packages resolve during local development and builds.

## Step 4: Canonical contracts

Implement API_CONTRACTS.md using Zod schemas and inferred types.

Export:
- NormalizedAlert.
- RepoRef.
- SnapshotRef.
- RunContext.
- CandidatePatch.
- BaselineReport.
- VerificationReport.
- RepairContext.
- RepairProposal.
- PublicationRequest.
- PublicationReceipt.
- ReconciliationResult.
- Adapter interfaces.
- Run states.
- Required gate names.
- Error codes.
- Audit event schema.

Add schema tests for valid and invalid examples.

Do not create duplicate interfaces in consumers.

## Step 5: Database foundation

Implement DATABASE_DESIGN.md migration.

Create:
- Database connection.
- Migration runner.
- WAL and foreign key configuration.
- Basic repository access layer.
- Test database helper.

Do not implement full orchestration.

## Step 6: Adapter placeholders

Create typed mock implementations for:
- SandboxAdapter.
- GitHubAdapter.
- RepairModelAdapter.

Mock outputs must be deterministic and clearly labelled.

Production adapter placeholders must throw a structured
NOT_IMPLEMENTED error or equivalent safe failure.
They must never report fake successful live verification.

## Step 7: API skeleton

Implement:
- GET /api/v1/health.
- GET /api/v1/ready.
- Basic server startup.
- Shared error envelope.
- Configuration validation.
- Request IDs.
- Structured logging.

Add route stubs for remaining API contracts.
Unimplemented routes return an explicit safe error.

Do not pretend the complete remediation workflow exists.

## Step 8: Dashboard skeleton

Create a React/Vite shell with:
- Run list placeholder.
- Run detail placeholder.
- Gate table using sample data.
- Trace timeline using sample data.
- Clear MOCK DATA indicator.

Do not implement final GitHub or monitoring integration.

## Step 9: Fixtures

Create registry skeleton and a minimal deterministic smoke fixture.

Document expected fixture IDs from FIXTURES.md.
Leave real worker and advanced fixtures to Parth.

## Step 10: Safety defaults

- APP_MODE=sandbox.
- Bind localhost.
- No real credentials.
- Live repository mode disabled.
- .env excluded from git.
- data artifacts excluded from git.
- No host execution of target repository scripts.
- No automatic merge.
- No privileged Docker container.

## Step 11: CI

Create GitHub Actions workflow:
- Install pinned Node and pnpm.
- pnpm install --frozen-lockfile.
- pnpm lint.
- pnpm typecheck.
- pnpm test.
- pnpm build.

Add a separate worker test job when worker implementation exists.

## Step 12: Validate

Run all implemented scaffold checks.

Confirm:
- Workspace installs.
- TypeScript builds.
- Database migration runs.
- API health endpoint responds.
- Dashboard starts.
- Mock adapter contract tests pass.
- No credentials are required.
- Git status contains only intended changes.

## Step 13: Commit

After successful checks, commit:

chore: scaffold PatchProof contracts, control plane, mocks and CI

Do not push without team authorization.

## Mandatory stop

Stop after scaffold completion.

Report:
- Commit SHA.
- Exact runtime versions.
- Repository tree.
- Commands executed.
- Test results.
- Unimplemented placeholders.
- Known blockers.
- Commands for teammates to start.

Do not implement Chirag, Parth or Shivraj's complete modules.
Their agents will continue from this common scaffold.
