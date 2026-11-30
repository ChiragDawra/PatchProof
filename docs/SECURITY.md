# Security Architecture and Threat Model (v3)

## Assets

GitHub App private key and installation tokens, model API keys, operator token,
private repository source, verification evidence, publication permission,
host and worker integrity.

## Attackers considered

1. Malicious or compromised repository content (README, comments, tests, scripts).
2. Malicious dependency versions (install scripts, code run during tests).
3. Prompt injection via changelogs, advisories, test output, package READMEs.
4. A misbehaving or manipulated model producing harmful edits.
5. Forged or replayed webhooks.
6. A local attacker reaching the dashboard or API.

## Threat matrix

| Threat | Mitigation | Where |
|---|---|---|
| Forged webhook | Raw-body HMAC SHA-256, timing-safe compare, before JSON parse | packages/github/webhook.ts |
| Webhook replay | Delivery id + body digest; logical-run dedup | intake |
| Prompt injection (any untrusted text) | Closed read-only tool set; typed hunks; deterministic policy and verification; untrusted wrapping; detector for monitoring | packages/agent, packages/policy |
| Harmful model edit (backdoor, exfiltration) | Deny patterns, import restriction, edit scope, line budget, `ai-source-edits` label, full diff in PR | patch-policy.ts |
| Test gaming via source | Deny `process.env`/test-runner globals; test identity comparison; TARGET_EXERCISED | policy, verifier |
| Test deletion or skip | Protected paths; TEST_SET_PRESERVED | policy, verifier |
| Config bypass (package.json keys) | Structural JSON diff of package.json | patch-policy.ts |
| Lockfile tampering | LOCKFILE_SCOPE, LOCKFILE_HYGIENE, integrity required | verifier |
| Install scripts | `--ignore-scripts` everywhere; hasInstallScript gate | sandbox, verifier |
| Registry redirection via .npmrc | Project .npmrc stripped; `--registry` forced; `NPM_CONFIG_USERCONFIG=/dev/null` | sandbox |
| Malicious build/test code | Exec container: no network, non-root, read-only root, cap-drop ALL, no-new-privileges, limits | launcher |
| Forged test reports | Exit code, reporter and stdout cross-check; gates computed outside the container | evaluator |
| Path traversal / symlinks | Normalized relative paths; reject symlinks and special files in snapshots | snapshot, policy |
| Links or special files in container output | The host reads only regular files in real directories: symlinks are never followed and FIFOs never opened. Anything else ends the run as ABSTAINED UNSUPPORTED_REPO | sandbox/host-access.ts |
| Secret exfiltration | No secrets in containers; redaction before model; canary tests | launcher, redact.ts |
| Unauthorized GitHub action | Octokit request hook with method + route allowlist | http-allowlist.ts |
| Stale base / duplicate PR | BASE_SHA_CURRENT, marker search, deterministic branch | publication guard |
| Uncertain API write | Intent persisted first; read-only reconciliation | reconciliation.ts |
| Resource exhaustion | Time, memory, CPU, PID, output-size and model-spend budgets | budgets.ts |
| Log injection / XSS | Structured logs; dashboard renders text only, never HTML | apps/web |
| Unauthorized stop/resume | httpOnly SameSite=Strict session + CSRF header | API |
| ReDoS via agent search | RE2-compatible or literal search, time limit | agent tools |

## GitHub App

Permissions (verify against current GitHub docs before creating the App):
- Metadata: read
- Dependabot alerts: read
- Contents: read and write (branches `patchproof/*` only, enforced in code)
- Pull requests: read and write
- Issues: write (PR comments) if comments are enabled
- Checks: read (dependabot_pr_failure trigger)

Webhook events: `dependabot_alert`, `check_suite`.
Not requested: administration, actions, secrets, workflows, deployments.

The token can technically merge. The allowlist hook refuses merge routes in code
and branch protection on the demo repo is enabled as a second layer.

## Model boundary

Model receives: package and version metadata, redacted diagnostics, files it reads
through tools (redacted and wrapped), dependency docs (wrapped).
Model never receives: tokens, keys, environment files, `.git`, files outside
readable roots, other repositories. All model output is untrusted and parsed with
schemas before use.

Redaction removes: values matching common secret formats (GitHub tokens, AWS keys,
private key blocks, JWTs, `sk-` style keys, high-entropy assignments), the
configured canary, and absolute host paths.

## Worker isolation

Dedicated disposable machine or Docker Desktop VM for untrusted code. The trusted
launcher alone talks to Docker. Containers never get the Docker socket, host home
mounts, cloud metadata access, or credentials. If network isolation cannot be
established (`/ready` checks it), live repository mode is disabled and only
fixtures run.

## Residual risks

Passing tests do not prove correctness. Container escapes exist. Fetch has general
egress. Advisory data may lag. Human review remains mandatory before merge.
