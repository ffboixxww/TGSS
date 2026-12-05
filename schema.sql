-- Emoji Rebrander – D1 schema (fresh install). The Worker also creates/updates these automatically on first request.
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued', progress TEXT DEFAULT '', request TEXT, summary TEXT, images TEXT, plan TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, user_id TEXT, counted INTEGER NOT NULL DEFAULT 0, counted_token TEXT);
CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, label TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT DEFAULT '', key_enc TEXT NOT NULL, key_tail TEXT DEFAULT '', priority INTEGER NOT NULL DEFAULT 10, enabled INTEGER NOT NULL DEFAULT 1, cooldown_until INTEGER NOT NULL DEFAULT 0, fails_in_row INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, fail INTEGER NOT NULL DEFAULT 0, last_error TEXT DEFAULT '', last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, note TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, duration_sec INTEGER NOT NULL DEFAULT 2592000, expires_at INTEGER NOT NULL, pack_limit INTEGER NOT NULL DEFAULT 10, packs_used INTEGER NOT NULL DEFAULT 0, last_login INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, counted, status);

CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);

CREATE TABLE IF NOT EXISTS user_colors (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', hex TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(user_id, hex));
CREATE INDEX IF NOT EXISTS idx_user_colors_user ON user_colors(user_id, created_at DESC);
