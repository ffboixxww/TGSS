# Fix: TGS upload file-name sanitiser (double-escaped regex)
- src/worker.js (upload route): `/[\\u0000-\\u001f]/` stripped digits, uppercase letters and symbols from names; `3.TGS` was rejected with 400, `AMIN_YTI_9_1.tgs` became `___.tgs`.
- Now uses `cleanUploadName` (src/telegram-pack-utils.js) with `/[\u0000-\u001f]/`.
- POST /api/admin/settings now returns a `reason` code when the post-save token check fails (token_not_in_db, username_invalid_in_db, decrypt_failed_enc_key, decrypted_token_format_invalid, db_read_failed). The token is never returned.
- Tests: tests/upload-name.test.mjs (13/13 pass). No schema, wrangler.toml or secret changes.
