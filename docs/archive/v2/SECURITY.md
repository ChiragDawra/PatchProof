# Security Architecture and Threat Model

## Assets

- GitHub App credentials.
- Installation tokens.
- Model API credentials.
- Private repository source.
- Verification evidence.
- Publication permissions.
- Host and worker integrity.

## Threat matrix

| Threat | Mitigation |
|---|---|
| Forged webhook | Raw-body HMAC SHA-256 validation |
| Webhook replay | Delivery and logical-run deduplication |
| Prompt injection in README | Treat repository text as data |
| Malicious model response | Typed edits and deterministic policy |
| Test deletion | Protected-file hashing |
| Test bypass via config edits | Immutable test/build configuration |
| Dependency install script | npm ci --ignore-scripts |
| Malicious build/test code | Isolated non-root offline worker |
| Path traversal | Canonical path validation |
| Symlink escape | Reject symlinks and special files |
| Secret exfiltration | No worker credentials, restricted network |
| Stale repository | Base SHA recheck |
| Duplicate publication | Deterministic branch and reconciliation |
| Resource exhaustion | Time, memory, CPU and PID limits |
| Log injection | Structured logging and safe rendering |
| Unauthorized stop/resume | Operator authentication |
| Uncertain API write | Read-only reconciliation |

## GitHub authentication

Use a GitHub App with repository-specific installation access.

Intended minimum permissions:
- Metadata: read.
- Dependabot alerts: read.
- Contents: read/write for PatchProof branch.
- Pull requests: read/write.

Confirm actual required permissions against current GitHub documentation.

Do not request Actions administration, organization administration,
secrets, deployment or merge capabilities.

Contents and PR write permissions are powerful; GitHub permissions
alone do not guarantee a token cannot merge. Enforce no-merge policy
in the adapter and use branch protection where available.

## Webhook validation

- Read original raw bytes.
- Compute HMAC SHA-256 using webhook secret.
- Compare equal-length signatures using timing-safe comparison.
- Reject invalid signatures before processing JSON.
- Validate event type and action.
- Enforce body size limits.
- Validate installation and repository allow-list.

## Model boundary

The model receives:
- Package and version metadata.
- Redacted build/test diagnostics.
- Small approved source excerpts.

The model never receives:
- GitHub tokens.
- Environment files.
- SSH keys.
- Database credentials.
- Unrestricted repository access.
- Arbitrary shell execution.

All model output is untrusted.

## Worker isolation

Use a dedicated disposable Linux runner for untrusted code.

Trusted launcher requirements:
- Non-root container user.
- Drop all Linux capabilities.
- no-new-privileges.
- Read-only root filesystem where feasible.
- Explicit temporary writable workspace.
- Memory, CPU, PID and time limits.
- No privileged containers.
- No host Docker socket inside worker.
- No host home-directory mounts.
- No cloud metadata access.
- Offline build and test execution.

Dependency acquisition is a separate constrained phase.
Only approved registry artifacts may enter the offline cache.
Do not allow arbitrary repository-defined registry destinations.

If network restrictions cannot be established, disable live
untrusted-repository mode and use controlled local fixtures.

## Patch policy

Allow:
- Target dependency version in package.json.
- Generated package-lock.json.
- Small compatibility edits to approved existing source files.

Deny:
- Tests and test configuration.
- CI workflows.
- Docker and deployment configuration.
- npm scripts.
- .npmrc.
- Authentication and security-policy files.
- Environment files.
- Binary files.
- Symlinks.
- New arbitrary files.
- Unrelated dependency changes.
- Absolute paths or parent traversal.

## Residual risks

A passing test suite does not prove semantic correctness.
Source changes can still weaken application behavior.
Container isolation can have vulnerabilities.
Vulnerability databases may be incomplete or stale.
Human review remains mandatory before merge.
