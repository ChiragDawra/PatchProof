-- Control plane additions (work package C1). Additive only.
ALTER TABLE runs ADD COLUMN snapshot_json TEXT;
ALTER TABLE publication_intents ADD COLUMN receipt_json TEXT;
CREATE INDEX runs_alert_idx ON runs(alert_id, created_at);
