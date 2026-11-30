# Verification worker

Owner: Parth. Design: [docs/SYSTEM_DESIGN.md](../docs/SYSTEM_DESIGN.md) section 9, [SAFETY.md](../SAFETY.md), [docs/SECURITY.md](../docs/SECURITY.md).

## Build and verify

```bash
pnpm worker:build     # docker build -t patchproof-worker:local worker
docker run --rm --network none patchproof-worker:local sh -c "node -v && npm -v && id"
```

Expected output:

```text
v24.21.0
11.19.0
uid=10001(runner) gid=10001(runner) groups=10001(runner)
```

## Pinned image specification

| Property | Value |
|---|---|
| Base image | `node:24.21.0-bookworm-slim@sha256:51b1100cc2a83d370c6a60952e3f2989c8a43159d0e38586e090f3b3326efefd` |
| Node.js | `v24.21.0` (asserted offline during build; fails closed on drift) |
| Bundled npm | `11.19.0` (asserted offline during build; fails closed on drift) |
| User / group | `10001:10001` (`runner`, `/usr/sbin/nologin`) |
| Directories | `/workspace` (`WORKDIR`), `/out`, `/cache` (owned by `runner:runner`) |
| Labels | `org.opencontainers.image.title=patchproof-worker`, `patchproof.node.version=v24.21.0`, `patchproof.npm.version=11.19.0` |

## Security flags

### Image defaults (`ENV` in `worker/Dockerfile`)

- `NPM_CONFIG_IGNORE_SCRIPTS=true`: disables npm lifecycle scripts (`preinstall`, `install`, `postinstall`, etc.).
- `NPM_CONFIG_UPDATE_NOTIFIER=false`: disables npm update checks.
- `NPM_CONFIG_FUND=false`: disables funding notices.
- `NPM_CONFIG_AUDIT=false`: disables automatic npm audit network calls.
- `NPM_CONFIG_USERCONFIG=/dev/null`: prevents reading any user `.npmrc` file.

### Runtime isolation (`docker run` flags applied by `packages/sandbox`)

All container isolation flags are enforced by the trusted launcher in `packages/sandbox` at `docker run` time:

| Container | Network | Runs repository code | Security and resource flags | Purpose |
|---|---|---|---|---|
| `fetch` | registry egress | no (`--ignore-scripts`, project `.npmrc` stripped) | `--ignore-scripts`, `--registry=https://registry.npmjs.org/`, `NPM_CONFIG_USERCONFIG=/dev/null`, scrubbed env (no host secrets), label `patchproof.run=<runId>` | lockfile regeneration, npm cache population |
| `exec` | `--network none` | yes | `--network none`, `--read-only`, `--tmpfs /tmp`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 256`, `--memory 1024m`, `--cpus 2`, `--init`, `--user 10001:10001`, `/workspace` rw, `/cache` ro, `/out` rw, scrubbed env (no host secrets), label `patchproof.run=<runId>` | `npm ci --offline`, build, tests, V8 coverage |
| `release` | `--network none` | no (one fixed script, `RELEASE_ARGV`) | `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, pids/memory/CPU limits, `--init`, `--user 10001:10001`, one rw mount, 30 s deadline, label `patchproof.role=release` (no run label, so a global stop cannot interrupt cleanup) | opens one mounted directory so the host can read or delete what `10001` wrote; skips symlinks; runs only when the host is refused access, as happens on Linux |

## Status

- Built and verified `patchproof-worker:local` with `docker build -t patchproof-worker:local worker` (and verified offline build with `--network=none`).
- Verified `node -v` (`v24.21.0`), `npm -v` (`11.19.0`), `id` (`uid=10001(runner) gid=10001(runner) groups=10001(runner)`), and `--network none` isolation under hardened exec flags (`--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 1024m --cpus 2 --init --user 10001:10001`), where outbound requests fail (`EAI_AGAIN` / `ENETUNREACH`).
- Launcher, command profiles, and container `kill` live in `packages/sandbox` (work package P1).
