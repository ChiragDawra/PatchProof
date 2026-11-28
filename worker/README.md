# Verification worker

Owner: Parth. Design: [docs/SYSTEM_DESIGN.md](../docs/SYSTEM_DESIGN.md) section 9.

```bash
pnpm worker:build     # docker build -t patchproof-worker:local worker
```

The image is a plain Node 24 runtime with a non-root user (uid 10001) and npm configured to never
run lifecycle scripts. All isolation flags are applied by the trusted launcher in
`packages/sandbox` at `docker run` time, not by the image:

| Container | Network | Runs repository code | Purpose |
|---|---|---|---|
| fetch | registry egress | no (`--ignore-scripts`, project `.npmrc` stripped) | lockfile regeneration, npm cache |
| exec | `--network none` | yes | `npm ci --offline`, build, tests |

Status: image builds; launcher, profiles and kill are work package P1.
