-- PatchProof schema v3 (docs/DATABASE_DESIGN.md).
-- Connection pragmas (foreign_keys, WAL, busy_timeout) are set in db/connection.ts,
-- because journal_mode cannot change inside the migration transaction.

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
    payload_json TEXT NOT NULL,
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
    logical_key TEXT NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
    idempotency_key TEXT NOT NULL UNIQUE,
    trigger TEXT NOT NULL CHECK(trigger IN (
        'dependabot_alert','dependabot_pr_failure','poller','sandbox','manual_retry')),
    base_sha TEXT,
    state TEXT NOT NULL CHECK(state IN (
        'QUEUED','TRIAGING','BASELINING','BUMPING','VERIFYING','REPAIRING',
        'READY_TO_PUBLISH','PUBLISHING','RECONCILING',
        'SUCCEEDED','ABSTAINED','FAILED','CANCELLED','NEEDS_REVIEW','SUPERSEDED')),
    revision INTEGER NOT NULL DEFAULT 0,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 3),
    triage_score REAL,
    triage_json TEXT,
    target_version TEXT,
    major_upgrade INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    candidate_digest TEXT,
    baseline_json TEXT,
    reason_code TEXT,
    diagnosis_md TEXT,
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
    patch_json TEXT NOT NULL,
    verification_json TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    UNIQUE(run_id, attempt_number)
);

CREATE TABLE gate_results (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    attempt_id TEXT REFERENCES attempts(id),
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
    input_json TEXT NOT NULL,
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
    sha256 TEXT PRIMARY KEY,
    artifact_type TEXT NOT NULL,
    relative_path TEXT NOT NULL,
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
    expected_blob_shas_json TEXT NOT NULL,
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
