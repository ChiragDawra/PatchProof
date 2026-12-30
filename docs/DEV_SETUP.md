# Local Development Setup (v3)

## Prerequisites

Git, Node 24 LTS, pnpm 10 (corepack), Docker Desktop or Docker Engine.
A disposable machine for live untrusted repositories (not needed for fixtures).

## Setup

```bash
git clone <team-repository-url>
cd patchproof
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env
pnpm setup:demo     # db:migrate + worker:build
pnpm dev
```

API http://127.0.0.1:3001, dashboard http://127.0.0.1:5173.

## Environment

```dotenv
APP_MODE=sandbox                 # sandbox | github
HOST=127.0.0.1
PORT=3001
DATABASE_PATH=./data/patchproof.sqlite
ARTIFACT_DIR=./data/artifacts
SNAPSHOT_DIR=./data/snapshots

MAX_ACTIVE_RUNS=1
MAX_RUN_SECONDS=900
MAX_ATTEMPTS=3
ALLOW_MAJOR=true
WORKER_MEMORY_MB=1024
WORKER_CPU=2
WORKER_PIDS=256
WORKER_TIMEOUT_SECONDS=120
WORKER_IMAGE=patchproof-worker:local
INSTALL_SCRIPT_ALLOWLIST=esbuild,fsevents
ALLOW_LIVE_REPOS=false

AGENT_MAX_TOOL_CALLS=25
AGENT_MAX_PROPOSALS=2
AGENT_MAX_SECONDS=300
MAX_MODEL_USD_PER_RUN=2.00
MODEL_PROVIDER=auto              # auto | fixture | anthropic | gemini (auto: first key set, else fixture)
MODEL_NAME=                      # empty = provider default (claude-opus-5-5 / gemini-3.8-flash)
ANTHROPIC_API_KEY=
GEMINI_API_KEY=

GITHUB_APP_ID=
GITHUB_PRIVATE_KEY_PATH=
GITHUB_WEBHOOK_SECRET=
GITHUB_ALLOWED_REPOS=            # owner/name,owner/name
POLLER_ENABLED=true
POLL_INTERVAL_SECONDS=60
POST_DIAGNOSIS_COMMENTS=false

OPERATOR_TOKEN=                  # required for state-changing routes
CANARY_SECRET=                   # random; used by trap tests
LOG_LEVEL=info
```

Sandbox mode needs no GitHub or model credentials. Live mode needs an
allowlist, the App credentials, `/ready` green (including exec-container network
isolation) and lead approval.

Never expose model API keys or GitHub credentials to Vite. Frontend env vars are
public.

## Webhooks in development

Not required: the poller covers alerts. For the check_suite trigger, forward
webhooks with a tunnel (for example smee.io or cloudflared) to
`http://127.0.0.1:3001/api/v1/webhooks/github`.

## Commands

```bash
pnpm lint | typecheck | test | test:integration | test:docker | test:e2e | build
pnpm db:migrate                # pnpm db:prune --dry-run shows what retention would delete
pnpm worker:build | setup:demo
pnpm demo [fixture-id]         # default: compatibility-repair end to end
pnpm trap [--model live] [--dir path]
pnpm replay <evidence.json>
pnpm stop                      # global kill switch
pnpm audit:verify
```

## Troubleshooting

- SQLite native build fails: check Node version; install build tools; do not
  swap the driver.
- Docker unavailable: contract tests and labelled SMOKE mode only.
- GitHub unavailable: sandbox adapter.
- No API key: fixture model, labelled; live repair fails safely.
- OSV unavailable: live runs abstain with SCAN_UNAVAILABLE; sandbox uses cassettes.
- Apple Silicon: the worker image is linux/arm64 there; fixture lockfiles include
  all platforms' optional dependencies, so they install on both.
