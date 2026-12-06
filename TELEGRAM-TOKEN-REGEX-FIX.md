# Telegram bot token format regression fix

## Change
- Hardened `isTelegramBotTokenFormat` to use the explicit ASCII digit class `[0-9]` instead of `\\d`.
- Trims accidental surrounding whitespace from a token pasted into the admin form.
- Added regression coverage for valid tokens, surrounding whitespace, malformed tokens, and a literal double-escaped `\\d` prefix.

## Scope
- No D1 schema or migration changes.
- `wrangler.toml` and the existing D1 database ID are unchanged.
- `ENC_KEY`, secrets, stored settings, and production resources are not touched.
- No deployment was performed.

## Important
The full project base used for this package is `Emoji-Rebrander-Pack-Fix-Reviewed-Merged.zip`, which already contains the reviewed TGS BLOB, multipart `name`, and status/progress fixes. This package adds the explicit token-format regression hardening on top.
