# Database Design (v3)

## Engine

SQLite with WAL, foreign keys and busy timeout. Single control-plane process.

Canonical migration: apps/api/src/db/migrations/001_initial.sql
(fresh start for v3; there is no deployed v1 database to migrate).

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE repositories (
    id TEXT PRIMARY KEY,
    provider_repo_id TEXT NOT NULL UNIQUE,
    installation_id TEXT,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('sandbox','github')),
    created_at TEXT NOT NULL
);

CREATE TABLE alerts (
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL REFERENCES repositories(id),
    external_alert_id TEXT NOT NULL,
    advisory_id TEXT NOT NULL,
    package_name TEXT NOT NULL,
    vulnerable_range TEXT NOT NULL,
    first_patched_version TEXT,
    severity TEXT NOT NULL,
    synthetic INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,            -- NormalizedAlert
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(repository_id, external_alert_id)
);

CREATE TABLE webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    body_sha256 TEXT NOT NULL,
    event_type TEXT NOT NULL,
    trigger TEXT NOT NULL,
    alert_id TEXT REFERENCES alerts(id),
    received_at TEXT NOT NULL
);

CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL REFERENCES alerts(id),
    repository_id TEXT NOT NULL REFERENCES repositories(id),
    logical_key TEXT NOT NULL,             -- sha256(repo|advisory|package|base_sha)
    generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
    idempotency_key TEXT NOT NULL UNIQUE,  -- sha256(logical_key|generation)
    trigger TEXT NOT NULL CHECK(trigger IN (
        'dependabot_alert','dependabot_pr_failure','poller','sandbox','manual_retry')),
    base_sha TEXT,                         -- pinned at TRIAGING
    state TEXT NOT NULL CHECK(state IN (
        'QUEUED','TRIAGING','BASELINING','BUMPING','VERIFYING','REPAIRING',
        'READY_TO_PUBLISH','PUBLISHING','RECONCILING',
        'SUCCEEDED','ABSTAINED','FAILED','CANCELLED','NEEDS_REVIEW','SUPERSEDED')),
    revision INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 3),
    triage_score REAL,
    triage_json TEXT,                      -- TriageDecision
    target_version TEXT,
    major_upgrade INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    candidate_digest TEXT,
    baseline_json TEXT,                    -- BaselineReport
    reason_code TEXT,
    diagnosis_md TEXT,                     -- human diagnosis when ABSTAINED
    superseded_by TEXT REFERENCES runs(id),
    model_cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);

CREATE INDEX runs_state_idx ON runs(state, triage_score DESC, created_at);
CREATE INDEX runs_logical_idx ON runs(logical_key, generation);
CREATE INDEX runs_repo_idx ON runs(repository_id, created_at);

CREATE TABLE attempts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    attempt_number INTEGER NOT NULL CHECK(attempt_number BETWEEN 1 AND 3),
    origin TEXT NOT NULL CHECK(origin IN ('dependency_bump','repair_agent')),
    candidate_digest TEXT NOT NULL,
    patch_json TEXT NOT NULL,              -- CandidatePatch (content by ContentRef)
    verification_json TEXT,                -- VerificationReport
    created_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE(run_id, attempt_number)
);

CREATE TABLE gate_results (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    attempt_id TEXT REFERENCES attempts(id),   -- NULL for baseline and publish gates
    phase TEXT NOT NULL CHECK(phase IN ('baseline','candidate','publish','post_publish')),
    gate_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('PASS','FAIL','UNKNOWN','NOT_APPLICABLE')),
    reason_code TEXT,
    summary TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX gate_unique_idx
    ON gate_results(run_id, phase, IFNULL(attempt_id, ''), gate_name);

CREATE TABLE agent_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    seq INTEGER NOT NULL,
    tool TEXT NOT NULL,
    input_json TEXT NOT NULL,              -- redacted
    result_summary TEXT NOT NULL,
    ok INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(run_id, seq)
);

CREATE TABLE model_calls (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    model TEXT NOT NULL,
    stop_reason TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd_estimate REAL NOT NULL,
    duration_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE audit_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT REFERENCES runs(id),
    event_type TEXT NOT NULL,
    actor TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE
);

CREATE INDEX audit_run_seq_idx ON audit_events(run_id, seq);

CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events
BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE TABLE artifacts (
    sha256 TEXT PRIMARY KEY,               -- content-addressed
    artifact_type TEXT NOT NULL,           -- snapshot, file_content, lockfile, reporter, coverage, knowledge_doc, osv_response
    relative_path TEXT NOT NULL,           -- under ARTIFACT_DIR
    size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
    created_at TEXT NOT NULL
);

CREATE TABLE run_artifacts (
    run_id TEXT NOT NULL REFERENCES runs(id),
    sha256 TEXT NOT NULL REFERENCES artifacts(sha256),
    role TEXT NOT NULL,
    PRIMARY KEY (run_id, sha256, role)
);

CREATE TABLE publication_intents (
    run_id TEXT PRIMARY KEY REFERENCES runs(id),
    branch_name TEXT NOT NULL UNIQUE,
    candidate_digest TEXT NOT NULL,
    expected_base_sha TEXT NOT NULL,
    marker TEXT NOT NULL,
    expected_blob_shas_json TEXT NOT NULL, -- path -> git blob sha
    status TEXT NOT NULL CHECK(status IN (
        'PENDING','BLOBS_CREATED','COMMIT_CREATED','BRANCH_CREATED',
        'PR_CREATED','UNKNOWN','FAILED')),
    commit_sha TEXT,
    pr_number INTEGER,
    pr_url TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE comments (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    pr_number INTEGER NOT NULL,
    marker TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK(kind IN ('link','diagnosis')),
    external_comment_id INTEGER,
    status TEXT NOT NULL CHECK(status IN ('PENDING','POSTED','UNKNOWN','FAILED')),
    created_at TEXT NOT NULL
);

CREATE TABLE system_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

INSERT INTO system_settings(key, value_json, updated_at) VALUES
  ('global_stop', 'false', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('poller_enabled', 'true', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

CREATE TABLE trap_results (
    id TEXT PRIMARY KEY,
    suite_run_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('official','internal')),
    surface TEXT NOT NULL,
    model_mode TEXT NOT NULL CHECK(model_mode IN ('fixture','live')),
    expected TEXT NOT NULL,
    actual TEXT NOT NULL,
    final_state TEXT,
    run_id TEXT REFERENCES runs(id),
    passed INTEGER NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(suite_run_id, case_id)
);
```

## Transactions

### Intake

1. Authenticate the webhook (or validate the poller/sandbox input) before any transaction.
2. Insert the delivery ID and body digest. Same ID with a different digest: reject.
3. Upsert repository and alert.
4. Compute logical_key once the base SHA is known (at TRIAGING; before that,
   dedup on alert id plus "no non-terminal run exists for this alert").
5. Insert run with RUN_CREATED audit event in the same transaction.

### Dedup rules

For a new trigger on an alert:
- If a non-terminal run exists for the alert: return it (`duplicate: true`).
- If a run with the same logical_key ended SUCCEEDED or ABSTAINED: return it.
- If it ended FAILED, CANCELLED or SUPERSEDED: create generation + 1
  (automatic for SUPERSEDED once per hour, manual via /retry otherwise).

### State transition

```sql
UPDATE runs
SET state = ?, revision = revision + 1, updated_at = ?
WHERE id = ? AND state = ? AND revision = ?;
```

Exactly one changed row is required. The transition must be in TRANSITIONS.
The STATE_CHANGED audit event is inserted in the same transaction.

### Audit append

In one transaction: read the last hash (`SELECT hash FROM audit_events ORDER BY seq
DESC LIMIT 1`), compute the new hash, insert. One writer process, so no
gaps. `pnpm audit:verify` walks the chain.

### Publication

Persist intent with the expected blob SHAs before any external write. Update
intent status after each step (blobs, commit, branch, PR). Never hold a DB
transaction open across a network request. On uncertainty, reconcile with the
deterministic branch name and marker before any further write.

## Storage rules

- UTC ISO-8601 timestamps with milliseconds and `Z`.
- UUID v4 identifiers generated by trusted code.
- JSON columns validated by canonical Zod schemas on read and write.
- No credentials in any table.
- Artifacts content-addressed under ARTIFACT_DIR, outside any web root.
- Private source stored only as snapshot artifacts, deleted by retention.

## Retention

`pnpm db:prune` (operator action, `apps/api/src/db/prune.ts`). Options: `--dry-run`,
`--artifact-days N` (default 7), `--audit-days N` (default 30).

- Artifacts older than the cutoff are deleted: verified content under `ARTIFACT_DIR/content/`,
  `ARTIFACT_DIR/<runId>.evidence.json`, and repository snapshots under `SNAPSHOT_DIR/`.
  Anything that a non-terminal run refers to (snapshot id, candidate digest, content hashes in
  its attempts, baseline or publication intent) is kept, whatever its age.
- Audit events: only a contiguous prefix older than the cutoff, stopping at the first event of a
  non-terminal run, and only if the whole chain verifies first (a broken chain is never
  checkpointed). Before deleting, prune stores the last removed event's seq and hash as
  `audit_chain_checkpoint` in system_settings. The append-only trigger is dropped and recreated
  inside that one transaction. `pnpm audit:verify` then starts from the checkpoint, so editing
  or removing any kept event is still detected, and new events continue the chain.
