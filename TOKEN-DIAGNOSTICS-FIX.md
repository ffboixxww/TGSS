# Telegram pack bot: single state check + diagnostics (BUILD_ID tgpack-2026-12-06.2)
- `packBotLocalState` is now the only "is the bot configured?" check (used by publicInfo, GET/POST settings). Offline: token row, ENC_KEY decrypt, token format, username.
- GET /api/admin/settings returns `build_id`, precise status (not_configured, enc_key_missing, enc_key_mismatch, token_format_invalid, username_invalid, telegram_network_error, telegram_401_token_revoked, telegram_error, connected) and `telegram_pack_bot_detail` {error_code, description}. The token is never returned.
- POST verifies directly against D1 after saving (stored token must equal the submitted one) and returns `reason` + `build_id` on failure. publicInfo no longer calls Telegram.
- Admin panel shows Persian messages, the reason code and the deployed build id. A missing build id means old code is deployed.
- Tests: tests/pack-bot-state.test.mjs (18/18 total). No schema, wrangler.toml or secret changes.
- Pack dialog: X/Esc/cancel close the window; warning to press Start; bot sends final pack link to the user via sendMessage (best effort); link also shown in dialog.
