-- No manual ALTER is required for this release.
-- On first request the Worker checks PRAGMA table_info(jobs) and adds counted_token
-- only when it is missing, avoiding SQLite duplicate-column errors.
SELECT 'Worker will apply the required D1 schema update automatically' AS migration_status;
