-- Emoji Rebrander v4+ migration note
-- The Worker continues to apply the existing jobs/users migrations automatically:
--   * jobs.user_id, jobs.counted, jobs.counted_token
--   * users.pass_hash, enabled, duration_sec, pack_limit, packs_used,
--     last_login, last_used, note, created_at, expires_at (when missing)
--   * one-time legacy data copy and retirement of obsolete job triggers
--
-- New feature: per-user saved color palette.
-- Safe to run in the D1 Console. IF NOT EXISTS leaves existing data untouched.
CREATE TABLE IF NOT EXISTS user_colors (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  hex TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, hex)
);
CREATE INDEX IF NOT EXISTS idx_user_colors_user ON user_colors(user_id, created_at DESC);

-- The Worker also creates this table/index automatically on its first request.


-- Telegram custom-emoji pack builder tables. Safe to run on an existing D1:
-- these statements only create missing tables/indexes and do not modify existing rows.
CREATE TABLE IF NOT EXISTS tg_pack_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source_job_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploading',
  progress TEXT DEFAULT '',
  error TEXT DEFAULT '',
  telegram_uid TEXT NOT NULL,
  pack_name TEXT NOT NULL,
  pack_title TEXT NOT NULL,
  bot_username TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  inflight_idx INTEGER,
  inflight_count INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tg_pack_jobs_user ON tg_pack_jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tg_pack_jobs_status ON tg_pack_jobs(status, updated_at);
CREATE TABLE IF NOT EXISTS tg_pack_files (
  id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT DEFAULT '',
  UNIQUE(pack_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_tg_pack_files_pending ON tg_pack_files(pack_id, status, idx);


-- API connection management upgrade:
-- The Worker adds these columns to existing D1 databases automatically and only when missing:
-- keys.endpoint_path, keys.timeout_ms, keys.retry_count, keys.json_mode.
-- Do not run manual ALTER TABLE statements after the Worker has started; they are not needed.
