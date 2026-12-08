-- Emoji Rebrander – D1 schema (fresh install). The Worker also creates/updates these automatically on first request.
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued', progress TEXT DEFAULT '', request TEXT, summary TEXT, images TEXT, plan TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, user_id TEXT, counted INTEGER NOT NULL DEFAULT 0, counted_token TEXT);
CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, label TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT DEFAULT '', endpoint_path TEXT DEFAULT '', key_enc TEXT NOT NULL, key_tail TEXT DEFAULT '', priority INTEGER NOT NULL DEFAULT 10, enabled INTEGER NOT NULL DEFAULT 1, cooldown_until INTEGER NOT NULL DEFAULT 0, fails_in_row INTEGER NOT NULL DEFAULT 0, timeout_ms INTEGER NOT NULL DEFAULT 120000, retry_count INTEGER NOT NULL DEFAULT 1, json_mode INTEGER NOT NULL DEFAULT 1, ok INTEGER NOT NULL DEFAULT 0, fail INTEGER NOT NULL DEFAULT 0, last_error TEXT DEFAULT '', last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, note TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, duration_sec INTEGER NOT NULL DEFAULT 2592000, expires_at INTEGER NOT NULL, pack_limit INTEGER NOT NULL DEFAULT 10, packs_used INTEGER NOT NULL DEFAULT 0, last_login INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, counted, status);

CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);

CREATE TABLE IF NOT EXISTS user_colors (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', hex TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(user_id, hex));
CREATE INDEX IF NOT EXISTS idx_user_colors_user ON user_colors(user_id, created_at DESC);

-- Telegram custom-emoji pack builder. Bot tokens are stored encrypted in settings;
-- per-pack token_enc is encrypted and never returned by user-facing APIs.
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
  pace INTEGER NOT NULL DEFAULT 4,
  site_url TEXT DEFAULT '',
  finalize_chat_id TEXT DEFAULT '',
  finalize_message_id INTEGER,
  final_notice_sent INTEGER NOT NULL DEFAULT 0,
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

-- Security hardening (additive; the Worker also creates these automatically).
CREATE TABLE IF NOT EXISTS sessions (id_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(kind, user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS security_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, actor TEXT DEFAULT '', ip_tag TEXT DEFAULT '', detail TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_sec_events_ts ON security_events(ts);
