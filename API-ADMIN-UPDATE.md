# API Admin Update — 2026-12-08

## What changed

The admin panel now manages multiple AI API connections independently. The existing user, job, Telegram pack, D1, Queue, and Cron flows remain in place.

### Connection types

- OpenAI
- Anthropic / Claude
- Google Gemini
- OpenAI Compatible gateways (for example OpenRouter, Groq, DeepSeek, and other services that implement the OpenAI Chat Completions request/response format)

### Per-connection controls

- Display label and provider/protocol
- Custom HTTPS Base URL
- Custom relative API endpoint path
- Manual model ID
- Encrypted API key (masked by default; explicit reveal and copy for the administrator)
- Priority (lower number runs first)
- Timeout (10–180 seconds)
- Retries for transient failures (0–3)
- JSON Mode toggle for gateways that do not support `response_format`
- Test, edit, enable/disable, and delete actions
- Success/failure counters, last error, last-used time, and cooldown status

### Routing behavior

Connections are tried by ascending priority, then least-recently-used order. Each connection gets its configured retry count for transient errors. If it still fails, the Worker applies cooldown and moves to the next enabled connection. HTTP 401/403 failures receive a longer cooldown.

### Security and migration

- API keys remain encrypted server-side with `ENC_KEY`. The selected plaintext key is returned only by the dedicated same-origin POST reveal route after administrator session and password verification. Responses are not cacheable. Reveal attempts are rate limited and successful reveals are recorded without the key. The panel clears the display after 30 seconds or on closing/switching away. Clipboard contents are not automatically erased.
- Custom URLs must be public HTTPS URLs. Private/local addresses, IP literals, redirects, query strings, fragments, and host-changing endpoint paths are rejected.
- Four columns are added to the existing `keys` table: `endpoint_path`, `timeout_ms`, `retry_count`, and `json_mode`.
- The Worker applies these columns automatically and additively on its first request. Existing key IDs and encrypted values are preserved. No D1 reset or manual migration is required.
- The update has not been deployed to Cloudflare. Review the ZIP and deploy only when ready.

## Test results

`npm test` — 103 tests passed, 0 failed.

These tests use synthetic API responses and an in-memory SQLite database. They verify application behavior and security checks; they do not prove credentials or a live third-party provider are valid.

## V2 deployment

No new database columns or secret changes are required beyond V1. Previously stored keys remain readable only with the matching encryption secret. The reveal feature does not expose Telegram bot tokens or Cloudflare environment secrets. Live deployment and browser interaction have not been tested.
