# QA – Admin processing mode toggle

## رفتار
- Default is OFF (`settings.local_processing_mode` missing => false).
- Admin settings GET returns a boolean `local_processing_mode`.
- Admin settings POST accepts only JSON booleans and persists `1` / `0` in D1 `settings`.
- The user `/api/me` response includes the setting; no banner is shown when false.
- When true, the user panel displays the requested Persian notice.
- Each newly created job snapshots the server-side setting into `request.processing_mode` (`client_heavy` or `legacy`). Client-supplied mode values are ignored.
- Queue analysis selects the lightweight visual-detection prompt only for jobs snapshotted as `client_heavy`; old jobs without the field keep the legacy prompt.
- Existing heavy ZIP/Lottie parsing, vectorization, replacements, preview and ZIP output remain in the browser. The Worker does not receive source ZIPs or perform the heavy transformations.

## Tests performed
- Node syntax checks: `src/worker.js`, `public/admin.js`, `public/app.js`, `public/entry.js`.
- HTML parsing and duplicate ID checks for `public/admin.html` and `public/index.html`.
- Static contract checks for setting default, strict boolean validation, admin read/write, authenticated user response, server-side mode snapshot, mode-specific AI prompt selection, candidate-only AI image payload in local mode, and hidden/off notice.
- SQLite test of settings default and ON/OFF persistence semantics.
- `wrangler.toml` worker, queue and D1 database ID preservation.
- Existing theme CSS retained; only a small theme-token-based notice style was appended.

## Not covered
- No live Cloudflare deployment, production D1, real AI provider call, or visual Chromium browser session was available in this environment. Verify the toggle and one real pack after deployment.

## Database
No migration required. The setting uses the existing `settings(k,v)` table.
