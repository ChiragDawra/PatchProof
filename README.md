# PatchProof

**Dependabot finds it. PatchProof fixes it, and proves it.**

PatchProof is an autonomous agent for the security upgrades that break your build.
It picks up open Dependabot alerts, applies the minimal safe upgrade, and when
the new version breaks your code, an AI repair agent (Claude or Gemini) investigates
and proposes a small fix. An independent, deterministic verifier then decides whether the
result may be published. You get one evidence-rich draft PR, or a clear
explanation of why it abstained.

Agentware 2026, Developer Workflow track. Team: Chirag, Parth, Shivraj.

## How it works

1. Trigger: webhook or poller sees an open alert. No human needed.
2. Triage: pick the lowest safe version (majors only when necessary) or abstain.
3. Baseline: install, build and test twice in an offline sandbox.
4. Bump: deterministic upgrade, verified from a fresh snapshot.
5. Repair: if it breaks, the agent reads code, type definitions, changelog and
   failures through read-only tools, then proposes edits.
6. Verify: policy, then a fresh sandbox run, then 18 gates computed outside the sandbox.
7. Publish: one draft PR whose Git tree is proven identical to what was verified.

The model proposes. Code disposes.

## Quick start (sandbox, no credentials, under 15 minutes)

Prerequisites: Node 24, pnpm 10 (via corepack), Docker running.

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env   # set OPERATOR_TOKEN (24+ characters) to use the dashboard controls
pnpm setup:demo        # migrate DB, build worker image
pnpm demo              # runs compatibility-repair end to end on the Docker worker
pnpm trap              # runs the Trap Pack, writes tests/trap/RESULTS.md
pnpm dev               # API on :3001, dashboard on :5173 (keeps running)
```

Open http://127.0.0.1:5173 to see the demo run. Without an API key, the repair agent
uses a scripted fixture model and every screen says so. Each run first downloads
its npm packages, so it needs registry access; install, build and tests then run in
containers without network access.

`pnpm demo <fixture-id>` runs any ready fixture from `fixtures/registry.json` and
prints the `pnpm replay <evidence.json>` command that re-checks its evidence. A fixture
runs once per database. To run it again (for example with a live model), use a new one:

```bash
export DATABASE_PATH=./data/demo-2.sqlite
pnpm db:migrate && pnpm demo
```

To put a public showcase online (one VM with Docker, Caddy and HTTPS), see
[docs/DEPLOY.md](docs/DEPLOY.md).

Tests: `pnpm test` (unit, contract, API and Trap Pack; no Docker), `pnpm test:docker`
(container isolation) and `pnpm test:e2e` (every ready fixture end to end). The last
two need Docker and `pnpm worker:build`. Latest run: [tests/TEST_RESULTS.md](tests/TEST_RESULTS.md).

## API keys and tiers

| Key | Needed for | Tier |
|---|---|---|
| `ANTHROPIC_API_KEY` | Live repair agent on Claude (`claude-opus-5-5`) | Any paid tier; about $0.10 to $1.00 per repaired run |
| `GEMINI_API_KEY` | Live repair agent on Gemini (`gemini-3.8-flash`) | Free or paid tier. The free tier has lower rate limits, and Google may use its inputs to improve its products: use a paid key for private code |
| GitHub App (id, private key, webhook secret) | Live GitHub mode | Free GitHub account |

None is needed for sandbox mode. Set one model key; with both, Claude is used unless
`MODEL_PROVIDER=gemini`. `MODEL_NAME` overrides the model. Our successful live runs used
`MODEL_NAME=gemini-3.5-flash-lite`. Our one full run on the default `gemini-3.8-flash` failed because
the model was unavailable, so set that name if you see `MODEL_UNAVAILABLE`. Both providers run behind the
same loop, tools, budgets and verification.

## Safety (enforced in code)

Guardrails in code, live monitoring, a kill switch with measured stop latency,
and a hash-chained audit trail. Details: [SAFETY.md](SAFETY.md).
Trap Pack results: [scripted model](tests/trap/RESULTS.md) and
[live Gemini](tests/trap/RESULTS.live.md) (56 of 57 run cases passed). The failure and limits are
explained in [tests/TEST_RESULTS.md](tests/TEST_RESULTS.md).
Run traces: [traces/](traces/), including [live Gemini runs](traces/live/).

## Docs

[SYSTEM_DESIGN.md](docs/SYSTEM_DESIGN.md) (architecture),
[AGENT.md](AGENT.md) (models, tools, loop),
[SECURITY.md](docs/SECURITY.md), [TRAP_PACK.md](docs/TRAP_PACK.md), [INDEX.md](docs/INDEX.md).

## Honest limits

A successful run verifies the targeted advisory and the repository's own checks.
It does not prove the repository is secure or that the change is semantically
correct. Human review is required before merge. Containers reduce risk but are
not a perfect boundary.

## License

MIT.
