# Fixture: uncertain-publication

Reconciliation fixture (T25 / IT11): sandbox GitHub stores the PR but drops the publish response (`dropNextPublishResponse: true`).
Expected: `PUBLISHING -> RECONCILING -> SUCCEEDED`, exactly one draft PR found and reconciled.
