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
