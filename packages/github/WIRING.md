# Handoff: GitHub adapter, knowledge service, dashboard (Shivraj)

## Wiring needed in apps/api (Chirag's files, not edited)

1. `LiveAdapterResolver` needs the content store and one cached adapter instance (it holds the
   installation token cache):

   ```ts
   const github = new OctokitGitHubAdapter({
     appId: raw.GITHUB_APP_ID,
     privateKeyPath: raw.GITHUB_PRIVATE_KEY_PATH,
     allowedRepos: raw.GITHUB_ALLOWED_REPOS,
     snapshotDir: config.snapshotDir,
     contentStore,
     onCall,   // append a GITHUB_CALL audit event
     onDenied, // append a GITHUB_CALL_DENIED audit event
   });
   const knowledge = new LiveKnowledgeAdapter({ contentStore });
   ```

2. Replace the `/api/v1/webhooks/github` stub: raw-body parser, then
   `new WebhookIntake({ secret, isAllowedRepo, listOpenAlerts }).handle({ rawBody, headers }, signal)`,
   then `plane.runs.intake(alert)` for each alert. Call `forget(deliveryId)` if intake throws.
3. Start `new AlertPoller({ listRepos: github.allowedRepositories, onAlert: runs.intake,
   listOpenAlerts, isStopped, intervalMs })` when `POLLER_ENABLED`. Bind the adapter methods.
   Add `poller.status()` to `/system/status` so the dashboard can show it.
4. Link and diagnosis comments: call `github.comment(...)`. No comment text builder is written yet.

## For Parth: snapshot layout

`<SNAPSHOT_DIR>/<snapshotId>/<files>`, `snapshotId = gh-<sha12>-<digest12>`,
`sha256 = sha256(canonicalJson(sorted [[path, sha256(content), executable]]))`.
Archives with links or special files are rejected.

## Not tested yet

Nothing has run against real GitHub or api.osv.dev. Tests use fakes. The npm registry client was
smoke-tested once against registry.npmjs.org.

## Differences from the handoff and design docs

- `fetch` with a route allowlist instead of Octokit (class name unchanged).
- Sandbox persistence is an optional JSON file, not SQLite.
- Changelog comes from the package tarball only; no GitHub release-notes fallback.
- OSV uses `/v1/query`, and there are no recorded OSV cassettes.
- No `pr-body.ts`; `apps/api/src/core/pr-body.ts` already does this.
- The allowlist also permits the installation token routes and the `do-not-merge` label.
- Webhook dedup is held in memory.
- A change of major number counts as major, including 0.x.

## Changes outside owned paths

- `tests/contract/adapters.test.ts`: the two NOT_IMPLEMENTED cases became CONFIG_INVALID checks.
- `vitest.config.ts`: includes `apps/web/test`.
- `pnpm-lock.yaml`: new `zod`, `semver`, `@types/semver` entries for the two packages.

## Dashboard limits (API does not provide these yet)

- No file contents, so there is no diff viewer; changed paths and failures are shown.
- No poller status, no triage score in run lists, no full-chain audit check endpoint.
- Trap Pack tab shows "not available" until `/trap/results` is implemented.
