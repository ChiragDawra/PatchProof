# PatchProof Engineering Pack v2
Version: 1.0.0
Project: Agentware 2026
Track: Developer Workflow
Team: Chirag, Parth, Shivraj

## Start here

PatchProof autonomously transforms a dependency vulnerability alert into an independently verified draft pull request.

The model proposes changes. Deterministic verification decides whether they can be published.

## Document directory

| File | Purpose |
|---|---|
| INDEX.md | Reading order and decisions |
| README.md | Project overview |
| PRD.md | Product requirements |
| TECH_STACK.md | Technology choices |
| SYSTEM_DESIGN.md | Architecture |
| DATA_FLOW.md | Execution and sequence diagrams |
| DATABASE_DESIGN.md | Database schema |
| API_CONTRACTS.md | Canonical interfaces |
| SECURITY.md | Threat model |
| SAFETY.md | Runtime safety policies |
| AGENT.md | Shared coding-agent instructions |
| TEST_PLAN.md | Acceptance and integration tests |
| FIXTURES.md | Reproducible demo repositories |
| DEV_SETUP.md | Local development |
| INTEGRATION.md | Ownership and integration |
| DEMO.md | Three-minute demonstration |
| DELIVERY_PLAN.md | 72-hour execution plan |
| SOURCES.md | Technical references |
| scaffold.md | Initial scaffold-building prompt |
| chirag.md | Lead implementation instructions |
| parth.md | Sandbox and verification instructions |
| shivraj.md | GitHub and dashboard instructions |

## Execution order

1. Chirag supplies all shared documents and scaffold.md to his coding agent.
2. The agent creates the scaffold and stops.
3. Chirag reviews and commits the scaffold.
4. Everyone clones the same scaffold commit.
5. Each member gives their agent the shared documents and their individual handoff.
6. Implement independently against the frozen contracts.
7. Integrate through reviewed pull requests.

## Assumptions

Chirag is assumed to be the lead. Confirm before starting.
If this assumption is incorrect, swap member assignments.

The hackathon is 72 hours. Continuous team progress is achieved
through staggered rest, not continuous individual sleep deprivation.

## Architectural decisions

- TypeScript monorepo.
- Node.js 24 LTS.
- pnpm 10 for PatchProof itself.
- npm/package-lock.json for target repositories.
- Fastify control plane.
- React/Vite dashboard.
- SQLite persistent run state.
- Docker-isolated verification.
- GitHub App integration.
- OSV vulnerability information.
- Provider-independent model adapter.
- No autonomous merge or deployment.
- Sandbox demonstration without private credentials.

## Source of truth

API_CONTRACTS.md defines the initial contract specification.
After scaffold review, packages/contracts/src is the canonical
machine-readable contract. Changes require lead approval and
synchronized updates to documentation and consumer tests.

Do not introduce alternative state enums, database schemas,
or adapter interfaces inside individual modules.
