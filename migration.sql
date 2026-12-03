-- OPTIONAL. The updated Worker runs this automatically on its first request, so you normally do NOT need to run it.
-- Use it only if you prefer to do it by hand: paste in D1 > emoji-db > Console and run.
-- If the two ALTER lines say "duplicate column name", the migration was already applied — that is fine, ignore it.
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, note TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, duration_sec INTEGER NOT NULL DEFAULT 2592000, expires_at INTEGER NOT NULL, pack_limit INTEGER NOT NULL DEFAULT 10, packs_used INTEGER NOT NULL DEFAULT 0, last_login INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
ALTER TABLE jobs ADD COLUMN user_id TEXT;
ALTER TABLE jobs ADD COLUMN counted INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, counted, status);
