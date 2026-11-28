# Local Development Setup

## Prerequisites

- Git.
- Node.js 24 LTS.
- pnpm 10.
- Docker Engine or Docker Desktop.
- Dedicated Linux runner for live untrusted repository execution.

The scaffold agent must pin exact compatible versions.

## Setup

```bash
git clone <team-repository-url>
cd patchproof
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:migrate
pnpm dev
```

If Corepack is unavailable, install the pinned pnpm version
using its official installation instructions.

Expected services:
- API: http://127.0.0.1:3001
- Dashboard: http://127.0.0.1:5173

## Environment contract

```dotenv
APP_MODE=sandbox
HOST=127.0.0.1
PORT=3001
DATABASE_PATH=./data/patchproof.sqlite
ARTIFACT_DIR=./data/artifacts
SNAPSHOT_DIR=./data/snapshots
MAX_ACTIVE_RUNS=1
MAX_RUN_SECONDS=900
MAX_ATTEMPTS=2
WORKER_MEMORY_MB=1024
WORKER_CPU=2
WORKER_PIDS=128
WORKER_TIMEOUT_SECONDS=120
WORKER_IMAGE=patchproof-worker:local
ALLOW_LIVE_REPOS=false
GITHUB_APP_ID=
GITHUB_PRIVATE_KEY_PATH=
GITHUB_WEBHOOK_SECRET=
GITHUB_ALLOWED_REPOS=
MODEL_PROVIDER=fixture
MODEL_NAME=
MODEL_API_KEY=
OPERATOR_TOKEN=
LOG_LEVEL=info
```

Sandbox mode requires no GitHub or model credentials.
Live mode requires explicit allow-list, authentication,
runner readiness and lead approval.

Never expose MODEL_API_KEY or GitHub credentials to Vite.
Frontend variables are public to the browser.

Use a local authenticated operator session or protected
server-side mechanism for control endpoints.

## Commands

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration
pnpm test:e2e
pnpm build
pnpm db:migrate
pnpm worker:build
```

## Troubleshooting

Native SQLite build failure:
- Verify Node and dependency versions.
- Install documented native build prerequisites if needed.
- Do not change the database driver independently.

Docker unavailable:
- Run contract tests and clearly labelled mock smoke mode.
- Do not enable live execution.

GitHub unavailable:
- Use sandbox adapter.

Model unavailable:
- Use deterministic fixture adapter for sandbox.
- Live compatibility repair must fail safely.

OSV unavailable:
- Live runs fail closed.
- Sandbox uses labelled fixture advisory data.
