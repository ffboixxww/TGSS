// Emoji Rebrander – Cloudflare Worker (free plan friendly).
// Light work only: the heavy Lottie work happens in the user's browser.
// This Worker: user accounts (time + pack quota), stores jobs, runs the slow AI call in a Queue consumer, manages API keys.

const enc = new TextEncoder();
const dec = new TextDecoder();
const now = () => Math.floor(Date.now() / 1000);
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { ...JSON_HEADERS, ...extra } });
const uid = () => crypto.randomUUID().replace(/-/g, '');
const ip = (req) => req.headers.get('cf-connecting-ip') || '0.0.0.0';

// ---------- crypto helpers ----------
const b64 = (buf) => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function aesKey(env) {
  if (!env.ENC_KEY) throw new Error('ENC_KEY secret is not set');
  const h = await crypto.subtle.digest('SHA-256', enc.encode(env.ENC_KEY));
  return crypto.subtle.importKey('raw', h, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function encrypt(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(text));
  return b64(iv) + '.' + b64(ct);
}
async function decrypt(env, s) {
  const [iv, ct] = s.split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await aesKey(env), unb64(ct));
  return dec.decode(pt);
}
async function hmac(env, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode('sess:' + env.ENC_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function safeEq(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

// ---------- rate limiting (D1) ----------
// One atomic UPSERT per hit, so parallel requests cannot all read "0" and slip through.
async function rlHit(env, key, windowSec) {
  const t = now();
  const r = await env.DB.prepare(`INSERT INTO rl (k,n,reset_at) VALUES (?,1,?) ON CONFLICT(k) DO UPDATE SET n=CASE WHEN reset_at<=? THEN 1 ELSE n+1 END, reset_at=CASE WHEN reset_at<=? THEN ? ELSE reset_at END RETURNING n`)
    .bind(key, t + windowSec, t, t, t + windowSec).first();
  return Number(r?.n || 1);
}
const rlRefund = (env, key) => env.DB.prepare('UPDATE rl SET n=MAX(0,n-1) WHERE k=?').bind(key).run();
async function rateLimit(env, key, max, windowSec) { return (await rlHit(env, key, windowSec)) <= max; }
async function getSetting(env, k, d) {
  const r = await env.DB.prepare('SELECT v FROM settings WHERE k=?').bind(k).first();
  return r ? r.v : d;
}

// ---------- admin session ----------
const USR_COOKIE = '__Host-usr', ADM_COOKIE = '__Host-adm';
const sha256hex = async (t) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const secretEq = async (a, b) => safeEq(await sha256hex('c|' + a), await sha256hex('c|' + b));   // no length leak
const adminSig = async (env, exp) => hmac(env, `adm|${exp}|${(await sha256hex('pw|' + env.ADMIN_PASSWORD)).slice(0, 24)}`);
async function makeSession(env) {
  const exp = now() + 12 * 3600;
  return `${exp}.${await adminSig(env, exp)}`;
}
async function isAdmin(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const [exp, sig] = getCookie(req, ADM_COOKIE).split('.');
  if (!exp || !sig || Number(exp) < now()) return false;
  return safeEq(sig, await adminSig(env, exp));
}
function secretProblem(env) {
  if (!env.ENC_KEY || env.ENC_KEY.length < 20) return 'ENC_KEY secret must be at least 20 random characters';
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) return 'ADMIN_PASSWORD secret must be at least 10 characters';
  return '';
}

// ---------- AI providers ----------
// Every adapter: ({key, model, base_url}, {system, text, images:[dataURL]}) -> string
const dataUrlParts = (u) => { const m = /^data:([^;]+);base64,(.*)$/.exec(u); return m ? { mime: m[1], data: m[2] } : null; };

async function callAnthropic(k, { system, text, images }) {
  const content = [];
  for (const u of images) { const p = dataUrlParts(u); if (p) content.push({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }); }
  content.push({ type: 'text', text });
  const r = await fetch((k.base_url || 'https://api.anthropic.com') + '/v1/messages', {
    method: 'POST', signal: k.signal, redirect: 'manual',
    headers: { 'x-api-key': k.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: k.model, max_tokens: 4096, system, messages: [{ role: 'user', content }] }),
  });
  if (r.status >= 300 && r.status < 400) throw httpErr(r.status, 'Provider redirected the request; set the final API base URL (redirects are not followed).');
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw httpErr(r.status, j?.error?.message || JSON.stringify(j).slice(0, 300));
  return (j.content || []).map((c) => c.text || '').join('');
}
async function callOpenAI(k, { system, text, images }) {
  const content = [{ type: 'text', text }];
  for (const u of images) content.push({ type: 'image_url', image_url: { url: u } });
  const base = (k.base_url || 'https://api.openai.com/v1').replace(/\/$/, '');
  const r = await fetch(base + '/chat/completions', {
    method: 'POST', signal: k.signal, redirect: 'manual',
    headers: { authorization: 'Bearer ' + k.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: k.model, messages: [{ role: 'system', content: system }, { role: 'user', content }], response_format: { type: 'json_object' } }),
  });
  if (r.status >= 300 && r.status < 400) throw httpErr(r.status, 'Provider redirected the request; set the final API base URL (redirects are not followed).');
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw httpErr(r.status, j?.error?.message || JSON.stringify(j).slice(0, 300));
  return j.choices?.[0]?.message?.content || '';
}
async function callGemini(k, { system, text, images }) {
  const parts = [{ text }];
  for (const u of images) { const p = dataUrlParts(u); if (p) parts.push({ inline_data: { mime_type: p.mime, data: p.data } }); }
  const base = (k.base_url || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const r = await fetch(`${base}/v1beta/models/${encodeURIComponent(k.model)}:generateContent`, {
    method: 'POST', signal: k.signal, redirect: 'manual',
    headers: { 'x-goog-api-key': k.key, 'content-type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } }),
  });
  if (r.status >= 300 && r.status < 400) throw httpErr(r.status, 'Provider redirected the request; set the final API base URL (redirects are not followed).');
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw httpErr(r.status, j?.error?.message || JSON.stringify(j).slice(0, 300));
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}
const ADAPTERS = { anthropic: callAnthropic, openai: callOpenAI, gemini: callGemini };
function httpErr(status, msg) { const e = new Error(`HTTP ${status}: ${msg}`); e.status = status; return e; }

// Try keys by priority (then least recently used). Cooldown on failure. Returns {text, keyId} or throws NO_KEYS.
async function callModel(env, payload, timeoutMs = 120000) {
  const t = now();
  const { results } = await env.DB.prepare('SELECT * FROM keys WHERE enabled=1 AND cooldown_until<=? ORDER BY priority ASC, last_used ASC').bind(t).all();
  if (!results.length) { const e = new Error('no usable API key (none added, or all in cooldown)'); e.code = 'NO_KEYS'; throw e; }
  let lastErr = '';
  for (const row of results) {
    const adapter = ADAPTERS[row.provider];
    if (!adapter) continue;
    try {
      const key = await decrypt(env, row.key_enc);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let text;
      try {
        text = await adapter({ key, model: row.model, base_url: row.base_url, signal: ctrl.signal }, payload);
      } finally { clearTimeout(timer); }
      await env.DB.prepare('UPDATE keys SET ok=ok+1, fails_in_row=0, last_used=?, last_error=\'\' WHERE id=?').bind(now(), row.id).run();
      return { text, keyId: row.id, label: row.label };
    } catch (e) {
      lastErr = `${row.label}: ${e.message}`;
      const fatal = e.status === 401 || e.status === 403;     // bad key -> long cooldown
      const n = row.fails_in_row + 1;
      const cool = fatal ? 3600 : Math.min(1800, 30 * 2 ** Math.min(n, 6));
      await env.DB.prepare('UPDATE keys SET fail=fail+1, fails_in_row=?, cooldown_until=?, last_used=?, last_error=? WHERE id=?')
        .bind(n, now() + cool, now(), String(e.message).slice(0, 300), row.id).run();
    }
  }
  const e = new Error('all keys failed. last: ' + lastErr); e.code = 'NO_KEYS'; throw e;
}
// ---------- job analysis prompt ----------
const SYSTEM = `You help rebrand Telegram animated emoji packs (Lottie / .tgs).
You get small pictures of shape-groups ("candidates") extracted from the animation, each labelled with an id (the sig), plus a few frames of the animations and the user's request.
Classify EVERY candidate. Roles:
- "brand_text": the old shop/brand NAME written as text (to be replaced by the new name)
- "logo": the old brand LOGO/monogram/emblem (to be replaced by the new logo)
- "sold_text": a status phrase like "Sold" / "فروخته شد" / "Available" (replace only if the user gave new text, else keep)
- "other_text": any other text
- "keep": decorative shapes, borders, coins, backgrounds, or anything that is not text/logo
Answer with ONE JSON object only, no markdown:
{"roles":[{"sig":"<id>","role":"brand_text|logo|sold_text|other_text|keep","oldText":"<text you read, or ''>","confidence":0.0-1.0}],"notes":"<one short sentence, in the user's language if possible>"}
Include every candidate id exactly once.`;

function extractJson(s) {
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('model returned no JSON');
  return JSON.parse(s.slice(a, b + 1));
}
const ROLES = new Set(['brand_text', 'logo', 'sold_text', 'other_text', 'keep']);
function validatePlan(plan, sigs) {
  if (!plan || !Array.isArray(plan.roles)) throw new Error('plan has no roles array');
  const seen = new Map();
  for (const r of plan.roles) {
    if (r && sigs.has(String(r.sig)) && ROLES.has(r.role)) seen.set(String(r.sig), { sig: String(r.sig), role: r.role, oldText: String(r.oldText || '').slice(0, 120), confidence: Number(r.confidence) || 0 });
  }
  if (seen.size < sigs.size * 0.6) throw new Error(`plan covers only ${seen.size}/${sigs.size} candidates`);
  for (const s of sigs) if (!seen.has(s)) seen.set(s, { sig: s, role: 'keep', oldText: '', confidence: 0 });
  return { roles: [...seen.values()], notes: String(plan.notes || '').slice(0, 300) };
}

async function runJob(env, id) {
  // claim the job atomically: a duplicate queue delivery / retry spam cannot start a second paid AI call
  const claim = await env.DB.prepare("UPDATE jobs SET status='analyzing', progress='calling AI', attempts=attempts+1, updated_at=? WHERE id=? AND status IN ('queued','waiting_keys','failed')").bind(now(), id).run();
  if (!claim.meta?.changes) return;
  const job = await env.DB.prepare('SELECT * FROM jobs WHERE id=?').bind(id).first();
  if (!job) return;
  if (Number(job.created_at) <= now() - 86400) {
    await env.DB.prepare('DELETE FROM jobs WHERE id=? AND created_at<=?').bind(id, now() - 86400).run();
    return;
  }
  const request = JSON.parse(job.request || '{}');
  const summary = JSON.parse(job.summary || '{}');
  const images = JSON.parse(job.images || '[]');
  const sigs = new Set((summary.candidates || []).map((c) => String(c.sig)));
  const cand = (summary.candidates || []).map((c) => ({ id: c.sig, files: c.files, shapes: c.shapes, size: `${c.w}x${c.h}`, fill: c.fill, imageIndex: c.img }));
  const text = `User request: ${JSON.stringify({ newBrandName: request.brand || '', newLogoText: request.logoText || '', hasNewLogoImage: !!request.hasLogoImage, newSoldText: request.soldText || '', notes: request.notes || '' })}\n\nCandidates (image number refers to the order of attached pictures; the first ${summary.frameImages || 0} pictures are animation frames, then one picture per candidate in list order):\n${JSON.stringify(cand)}`;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { text: out, label } = await callModel(env, { system: SYSTEM, text: text + (attempt ? '\n\nYour previous answer was invalid JSON/incomplete. Reply with the JSON object only.' : ''), images });
      const plan = validatePlan(extractJson(out), sigs);
      plan.model = label;
      // A job is only reserved at plan_ready. The successful ZIP is counted later by
      // POST /api/jobs/:id/complete, after the browser has actually built and stored it.
      const t = now();
      await env.DB.prepare("UPDATE jobs SET status='plan_ready', plan=?, progress='plan ready', error=NULL, images=NULL, updated_at=? WHERE id=? AND counted=0 AND status='analyzing'")
        .bind(JSON.stringify(plan), t, id).run();
      return;
    } catch (e) {
      lastErr = e;
      if (e.code === 'NO_KEYS') break;
    }
  }
  if (lastErr?.code === 'NO_KEYS') {
    await env.DB.prepare("UPDATE jobs SET status='waiting_keys', progress='waiting for a working API key (auto retry)', error=?, updated_at=? WHERE id=?").bind(String(lastErr.message).slice(0, 400), now(), id).run();
  } else {
    await env.DB.prepare("UPDATE jobs SET status='failed', progress='failed', error=?, updated_at=? WHERE id=?").bind(String(lastErr?.message || 'unknown').slice(0, 400), now(), id).run();
  }
}

// ---------- schema (self-migrating: no manual SQL needed) ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued', progress TEXT DEFAULT '', request TEXT, summary TEXT, images TEXT, plan TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, user_id TEXT, counted INTEGER NOT NULL DEFAULT 0, counted_token TEXT)`,
  `CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, label TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT DEFAULT '', key_enc TEXT NOT NULL, key_tail TEXT DEFAULT '', priority INTEGER NOT NULL DEFAULT 10, enabled INTEGER NOT NULL DEFAULT 1, cooldown_until INTEGER NOT NULL DEFAULT 0, fails_in_row INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, fail INTEGER NOT NULL DEFAULT 0, last_error TEXT DEFAULT '', last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, note TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, duration_sec INTEGER NOT NULL DEFAULT 2592000, expires_at INTEGER NOT NULL, pack_limit INTEGER NOT NULL DEFAULT 10, packs_used INTEGER NOT NULL DEFAULT 0, last_login INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
];
let schemaP = null;
function ensureSchema(env) {
  return (schemaP ||= (async () => {
    await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    const { results } = await env.DB.prepare('PRAGMA table_info(jobs)').all();
    const cols = new Set((results || []).map((r) => r.name));
    const alters = [];
    if (!cols.has('user_id')) alters.push(env.DB.prepare('ALTER TABLE jobs ADD COLUMN user_id TEXT'));
    if (!cols.has('counted')) alters.push(env.DB.prepare('ALTER TABLE jobs ADD COLUMN counted INTEGER NOT NULL DEFAULT 0'));
    if (!cols.has('counted_token')) alters.push(env.DB.prepare('ALTER TABLE jobs ADD COLUMN counted_token TEXT'));
    if (alters.length) await env.DB.batch(alters);
    await env.DB.batch([env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, counted, status)')]);
  })().catch((e) => { schemaP = null; throw e; }));
}

// ---------- cookies ----------
const getCookie = (req, name) => {
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(req.headers.get('cookie') || '');
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch { return ''; }
};
const setCookie = (name, val, maxAge) => `${name}=${encodeURIComponent(val)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

// ---------- user passwords + sessions ----------
// PBKDF2-SHA256 with a per-user salt, peppered with ENC_KEY. Iterations are kept moderate on purpose:
// the free plan allows only ~10ms CPU per request and login is the only place this runs.
// Stored as p1$<iterations>$<salt>$<hash> so the cost can be raised later without breaking old hashes.
const PBKDF2_ITER = 10000;
const DUMMY_SALT = 'AAAAAAAAAAAAAAAAAAAAAA==';
async function hashPassword(env, password, saltB64, iter = PBKDF2_ITER) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const km = await crypto.subtle.importKey('raw', enc.encode(env.ENC_KEY + '|' + password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, km, 256);
  return `p1$${iter}$${b64(salt)}$${b64(bits)}`;
}
async function verifyPassword(env, password, stored) {
  const [v, it, salt] = String(stored).split('$');
  if (v !== 'p1' || !Number(it)) return false;
  return safeEq(await hashPassword(env, password, salt, Number(it)), stored);
}
const USER_SESSION_SEC = 7 * 86400;
async function makeUserSession(env, u) {
  const exp = now() + USER_SESSION_SEC;
  return `${u.id}.${exp}.${await hmac(env, `u|${u.id}|${exp}|${u.pass_hash.slice(-12)}`)}`;
}
// Returns the user row for a valid session (and an enabled account), else null.
async function getUser(req, env) {
  const tok = getCookie(req, USR_COOKIE);
  const [id, exp, sig] = tok.split('.');
  if (!id || !exp || !sig || Number(exp) < now() || !/^[a-f0-9]{32}$/.test(id)) return null;
  const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
  if (!u || !u.enabled) return null;
  if (!safeEq(sig, await hmac(env, `u|${u.id}|${exp}|${u.pass_hash.slice(-12)}`))) return null;
  return u;
}
const userStatus = (u, t) => (!u.enabled ? 'disabled' : u.expires_at <= t ? 'expired' : u.packs_used >= u.pack_limit ? 'exhausted' : 'active');
const RESERVING = "('queued','analyzing','waiting_keys','plan_ready')";
const inProgressOf = async (env, uid_) => Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE user_id=? AND counted=0 AND status IN ${RESERVING}`).bind(uid_).first())?.n || 0);
const userView = (u, t, inProg = 0) => ({
  id: u.id, username: u.username, note: u.note || '', enabled: !!u.enabled, status: userStatus(u, t),
  expires_at: u.expires_at, remaining: Math.max(0, u.expires_at - t), duration_sec: u.duration_sec,
  pack_limit: u.pack_limit, packs_used: u.packs_used, in_progress: inProg,
  last_login: u.last_login, last_used: u.last_used, created_at: u.created_at,
});
const STATUS_MSG = {
  expired: 'اشتراک شما تمام شده است. برای تمدید با ما در ارتباط باش.',
  exhausted: 'سهمیه‌ی پک شما تمام شده است. برای تمدید با ما در ارتباط باش.',
  disabled: 'حساب شما غیرفعال شده است.',
};

// ---------- public contact info (Telegram) ----------
async function publicInfo(env) {
  const id = String(await getSetting(env, 'telegram_id', '')).trim();
  let link = String(await getSetting(env, 'telegram_link', '')).trim();
  if (!link && /^@?[A-Za-z0-9_]{4,32}$/.test(id)) link = 'https://t.me/' + id.replace(/^@/, '');
  const training_url = String(await getSetting(env, 'training_url', '')).trim();
  return { telegram_id: id, telegram_link: link, training_url };
}
const okBase = (v) => !v || /^https:\/\/[^\s<>"']{3,200}$/i.test(String(v));
const LINK_RE = /^(https?:\/\/|tg:\/\/)[^\s<>"']{3,300}$/i;
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
function genPassword(n = 10) {
  const al = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const r = crypto.getRandomValues(new Uint8Array(n));
  return [...r].map((x) => al[x % al.length]).join('');
}
const clampInt = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

// ---------- HTTP ----------
async function readJson(req, maxBytes) {
  const bad = (m, status) => Object.assign(new Error(m), { status });
  if (Number(req.headers.get('content-length') || 0) > maxBytes) throw bad('payload too large', 413);
  const reader = req.body?.getReader();
  if (!reader) throw bad('empty body', 400);
  const parts = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > maxBytes) { reader.cancel().catch(() => {}); throw bad('payload too large', 413); }
    parts.push(value);
  }
  const buf = new Uint8Array(n); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  let j; try { j = JSON.parse(dec.decode(buf)); } catch { throw bad('invalid JSON', 400); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw bad('JSON object expected', 400);
  return j;
}
const str = (v, n) => String(v ?? '').slice(0, n);
const GATED = [/^\/app\.js$/, /^\/lib\//, /^\/vendor\//];
const AUTH_ERR = () => json({ error: 'ابتدا وارد شو', code: 'auth' }, 401);

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;
  const m = req.method;
  await ensureSchema(env);

  // CSRF defence in depth (cookies are already SameSite=Strict + __Host-)
  if (!['GET', 'HEAD', 'OPTIONS'].includes(m)) {
    const site = req.headers.get('sec-fetch-site'), origin = req.headers.get('origin');
    let bad = !!site && !['same-origin', 'none'].includes(site);
    if (!bad && origin) { try { bad = new URL(origin).host !== url.host; } catch { bad = true; } }
    if (bad) return json({ error: 'forbidden' }, 403);
  }
  const gated = GATED.some((re) => re.test(path));
  if ((path.startsWith('/api/') && path !== '/api/public') || gated) {
    const problem = secretProblem(env);
    if (problem) return json({ error: problem }, 500);
  }
  // The application code (not the login page) is only served to logged-in users.
  if (gated) {
    if (!(await getUser(req, env))) return new Response('login required', { status: 401, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    const r = await env.ASSETS.fetch(req);
    const h = new Headers(r.headers); h.set('cache-control', 'private, no-store');
    return new Response(r.body, { status: r.status, headers: h });
  }
  if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);

  // ---- public ----
  if (path === '/api/public' && m === 'GET') return json(await publicInfo(env));

  // ---- user auth ----
  if (path === '/api/auth/login' && m === 'POST') {
    const b = await readJson(req, 2000).catch(() => ({}));
    const name = str(b.username, 40).trim().toLowerCase();
    const pass = str(b.password, 200);
    if (!name || !pass) return json({ error: 'نام کاربری و رمز را وارد کن' }, 400);
    // every attempt is counted first (atomically); a correct login gives its attempt back
    const kIp = 'ulf:' + ip(req), kName = 'ulf:u:' + name;
    if ((await rlHit(env, kIp, 900)) > 40 || (await rlHit(env, kName, 900)) > 8) return json({ error: 'تلاش‌های زیاد؛ چند دقیقه بعد دوباره امتحان کن' }, 429);
    const u = await env.DB.prepare('SELECT * FROM users WHERE username=?').bind(name).first();
    const good = u ? await verifyPassword(env, pass, u.pass_hash) : (await hashPassword(env, pass, DUMMY_SALT), false);
    if (!good) return json({ error: 'نام کاربری یا رمز اشتباه است' }, 401);
    await rlRefund(env, kIp); await rlRefund(env, kName);
    if (!u.enabled) return json({ error: STATUS_MSG.disabled, code: 'disabled' }, 403);
    await env.DB.prepare('UPDATE users SET last_login=? WHERE id=?').bind(now(), u.id).run();
    return json({ ok: true }, 200, { 'set-cookie': setCookie(USR_COOKIE, await makeUserSession(env, u), USER_SESSION_SEC) });
  }
  if (path === '/api/auth/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': setCookie(USR_COOKIE, '', 0) });
  if (path === '/api/me' && m === 'GET') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    return json({ user: userView(u, now(), await inProgressOf(env, u.id)), now: now(), ...(await publicInfo(env)) });
  }

  // ---- jobs (login required) ----
  if (path === '/api/jobs' && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const t0 = now(), st = userStatus(u, t0);
    if (st !== 'active') return json({ error: STATUS_MSG[st] || 'اجازه‌ی استفاده نداری', code: st }, 403);
    if (!(await rateLimit(env, 'job:' + u.id, 30, 3600))) return json({ error: 'تعداد درخواست زیاد است؛ کمی بعد امتحان کن' }, 429);
    const maxPerDay = Number(await getSetting(env, 'max_jobs_per_day', '200'));
    const day = 'day:' + new Date().toISOString().slice(0, 10);
    if (!(await rateLimit(env, day, maxPerDay, 86400))) return json({ error: 'سقف روزانه‌ی سایت پر شده؛ فردا دوباره امتحان کن' }, 429);
    const b = await readJson(req, 1_500_000);
    const cands = Array.isArray(b?.summary?.candidates) ? b.summary.candidates.slice(0, 40) : [];
    if (!cands.length) return json({ error: 'no candidates in summary' }, 400);
    const images = (Array.isArray(b.images) ? b.images : []).filter((x) => typeof x === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(x)).slice(0, 48);
    const summary = { frameImages: Number(b.summary.frameImages) || 0, candidates: cands.map((c) => ({ sig: str(c?.sig, 20), files: Number(c?.files) || 0, shapes: Number(c?.shapes) || 0, w: Math.round(c?.w) || 0, h: Math.round(c?.h) || 0, fill: str(c?.fill, 30), img: Number(c?.img) })) };
    const request = { brand: str(b.request?.brand, 80), logoText: str(b.request?.logoText, 30), hasLogoImage: !!b.request?.hasLogoImage, soldText: str(b.request?.soldText, 120), notes: str(b.request?.notes, 400) };
    const id = uid(), t = now();
    // One atomic statement: only inserts while (used + in-progress) < limit, so parallel requests can't overshoot.
    const r = await env.DB.prepare(`INSERT INTO jobs (id,status,progress,request,summary,images,created_at,updated_at,user_id,counted)
      SELECT ?,?,?,?,?,?,?,?,?,0 WHERE (SELECT packs_used FROM users WHERE id=?) + (SELECT COUNT(*) FROM jobs WHERE user_id=? AND counted=0 AND status IN ${RESERVING}) < (SELECT pack_limit FROM users WHERE id=?)`)
      .bind(id, 'queued', 'queued', JSON.stringify(request), JSON.stringify(summary), JSON.stringify(images), t, t, u.id, u.id, u.id, u.id).run();
    if (!r.meta?.changes) return json({ error: STATUS_MSG.exhausted, code: 'exhausted' }, 403);
    await env.QUEUE.send({ id });
    return json({ id, created_at: t, expires_at: t + 86400 });
  }
  // Count a pack only after the browser has built and stored the final ZIP.
  // A random per-request token makes the two-statement D1 batch idempotent under retries/races.
  const completeMatch = /^\/api\/jobs\/([a-f0-9]{32})\/complete$/.exec(path);
  if (completeMatch && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const id = completeMatch[1];
    const job = await env.DB.prepare('SELECT id,status,counted,created_at FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
    if (!job || Number(job.created_at) <= now() - 86400) return json({ error: 'کار پیدا نشد یا بیش از ۲۴ ساعت از ساخت آن گذشته است', code: 'not_found' }, 404);
    if (job.counted) return json({ ok: true, already_counted: true });
    if (job.status !== 'plan_ready') return json({ error: 'تحلیل پک هنوز آماده نیست', code: 'not_ready' }, 409);
    const token = uid(), t = now();
    await env.DB.batch([
      env.DB.prepare("UPDATE jobs SET counted=1, counted_token=?, updated_at=? WHERE id=? AND user_id=? AND status='plan_ready' AND counted=0")
        .bind(token, t, id, u.id),
      env.DB.prepare("UPDATE users SET packs_used=packs_used+1, last_used=? WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND user_id=? AND counted=1 AND counted_token=?)")
        .bind(t, u.id, id, u.id, token),
    ]);
    const fresh = await env.DB.prepare('SELECT counted,counted_token FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
    if (!fresh?.counted) return json({ error: 'ثبت تکمیل پک انجام نشد؛ دوباره تلاش کن', code: 'complete_failed' }, 409);
    return json({ ok: true, already_counted: fresh.counted_token !== token });
  }

  let mm = /^\/api\/jobs\/([a-f0-9]{32})(\/retry)?$/.exec(path);
  if (mm) {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const id = mm[1], sub = mm[2];
    const j = await env.DB.prepare('SELECT id,status,progress,plan,error,attempts,created_at,updated_at,counted FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
    if (!j || Number(j.created_at) <= now() - 86400) return json({ error: 'کار پیدا نشد یا بیش از ۲۴ ساعت از ساخت آن گذشته است', code: 'not_found' }, 404);
    if (!sub && m === 'GET') return json({ ...j, plan: j.plan ? JSON.parse(j.plan) : null });
    if (!sub && m === 'DELETE') {
      // a running analysis can't be deleted: otherwise "start, then delete before it finishes" would burn AI credit for free
      if (['queued', 'analyzing'].includes(j.status)) return json({ error: 'کار در حال تحلیل است؛ بعد از پایان می‌توانی حذفش کنی', code: 'busy' }, 409);
      await env.DB.prepare('DELETE FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).run();
      return json({ ok: true });
    }
    if (sub && m === 'POST') {
      if (!(await rateLimit(env, 'retry:' + u.id, 30, 3600))) return json({ error: 'تعداد درخواست زیاد است؛ کمی بعد امتحان کن' }, 429);
      if (!['failed', 'waiting_keys'].includes(j.status)) return json({ ok: true });   // finished or already running
      if (j.status === 'failed') {
        const st = userStatus(u, now());
        if (st !== 'active') return json({ error: STATUS_MSG[st], code: st }, 403);
        const r = await env.DB.prepare(`UPDATE jobs SET status='queued', progress='queued', error=NULL, updated_at=? WHERE id=? AND user_id=? AND status='failed'
          AND (SELECT packs_used FROM users WHERE id=?) + (SELECT COUNT(*) FROM jobs WHERE user_id=? AND counted=0 AND status IN ${RESERVING}) < (SELECT pack_limit FROM users WHERE id=?)`)
          .bind(now(), id, u.id, u.id, u.id, u.id).run();
        if (!r.meta?.changes) return json({ error: STATUS_MSG.exhausted, code: 'exhausted' }, 403);
      } else {
        await env.DB.prepare("UPDATE jobs SET status='queued', progress='queued', error=NULL, updated_at=? WHERE id=? AND user_id=? AND status='waiting_keys'").bind(now(), id, u.id).run();
      }
      await env.QUEUE.send({ id });
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  }

  // ---- admin ----
  if (path === '/api/admin/login' && m === 'POST') {
    const kIp = 'alf:' + ip(req);
    if ((await rlHit(env, kIp, 900)) > 8) return json({ error: 'too many attempts' }, 429);
    const b = await readJson(req, 2000).catch(() => ({}));
    if (!(await secretEq(String(b.password || ''), env.ADMIN_PASSWORD))) return json({ error: 'wrong password' }, 401);
    await rlRefund(env, kIp);
    return json({ ok: true }, 200, { 'set-cookie': setCookie(ADM_COOKIE, await makeSession(env), 12 * 3600) });
  }
  if (path.startsWith('/api/admin/')) {
    if (!(await isAdmin(req, env))) return json({ error: 'unauthorized' }, 401);
    if (path === '/api/admin/logout') return json({ ok: true }, 200, { 'set-cookie': setCookie(ADM_COOKIE, '', 0) });

    // -- settings --
    if (path === '/api/admin/settings' && m === 'GET') {
      const pi = await publicInfo(env);
      return json({ max_jobs_per_day: Number(await getSetting(env, 'max_jobs_per_day', '200')), telegram_id: await getSetting(env, 'telegram_id', ''), telegram_link: await getSetting(env, 'telegram_link', ''), training_url: pi.training_url, effective_link: pi.telegram_link });
    }
    if (path === '/api/admin/settings' && m === 'POST') {
      const b = await readJson(req, 3000);
      const put = (k, v) => env.DB.prepare('INSERT OR REPLACE INTO settings (k,v) VALUES (?,?)').bind(k, v);
      const stmts = [];
      if (b.max_jobs_per_day !== undefined) stmts.push(put('max_jobs_per_day', String(clampInt(b.max_jobs_per_day, 1, 100000, 200))));
      if (b.telegram_id !== undefined) {
        let id = str(b.telegram_id, 64).trim();
        if (/^[A-Za-z0-9_]{4,32}$/.test(id)) id = '@' + id;
        stmts.push(put('telegram_id', id));
      }
      if (b.telegram_link !== undefined) {
        const link = str(b.telegram_link, 300).trim();
        if (link && !LINK_RE.test(link)) return json({ error: 'لینک باید با https:// یا tg:// شروع شود (مثلاً https://t.me/نام)' }, 400);
        stmts.push(put('telegram_link', link));
      }
      if (b.training_url !== undefined) {
        const training = str(b.training_url, 500).trim();
        if (training) {
          try {
            const u = new URL(training);
            if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) throw new Error('invalid');
          } catch {
            return json({ error: 'لینک آموزش باید یک نشانی معتبر با https:// باشد.' }, 400);
          }
        }
        stmts.push(put('training_url', training));
      }
      if (stmts.length) await env.DB.batch(stmts);
      return json({ ok: true, ...(await publicInfo(env)) });
    }

    // -- users --
    if (path === '/api/admin/users' && m === 'GET') {
      const t = now();
      const { results } = await env.DB.prepare(`SELECT u.*, (SELECT COUNT(*) FROM jobs j WHERE j.user_id=u.id AND j.counted=0 AND j.status IN ${RESERVING}) AS in_progress FROM users u ORDER BY u.created_at DESC`).all();
      return json({ now: t, users: results.map((u) => userView(u, t, u.in_progress)) });
    }
    if (path === '/api/admin/users' && m === 'POST') {
      if (!env.ENC_KEY) return json({ error: 'ENC_KEY secret is not set' }, 500);
      const b = await readJson(req, 3000);
      const name = str(b.username, 40).trim().toLowerCase();
      if (!USERNAME_RE.test(name)) return json({ error: 'نام کاربری باید ۳ تا ۳۲ حرف انگلیسی، عدد یا ._- باشد' }, 400);
      const password = str(b.password, 100).trim() || genPassword();
      if (password.length < 8) return json({ error: 'رمز حداقل ۸ حرف باشد' }, 400);
      const duration = clampInt(b.duration_sec, 3600, 3650 * 86400, 30 * 86400);
      const limit = clampInt(b.pack_limit, 0, 100000, 10);
      const id = uid(), t = now();
      try {
        await env.DB.prepare('INSERT INTO users (id,username,pass_hash,note,enabled,duration_sec,expires_at,pack_limit,packs_used,created_at) VALUES (?,?,?,?,1,?,?,?,0,?)')
          .bind(id, name, await hashPassword(env, password), str(b.note, 200), duration, t + duration, limit, t).run();
      } catch (e) {
        if (/UNIQUE|constraint/i.test(String(e.message))) return json({ error: 'این نام کاربری قبلاً وجود دارد' }, 409);
        throw e;
      }
      return json({ ok: true, id, username: name, password });
    }
    mm = /^\/api\/admin\/users\/([a-f0-9]{32})(\/renew)?$/.exec(path);
    if (mm) {
      const id = mm[1];
      const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
      if (!u) return json({ error: 'not found' }, 404);
      if (mm[2] && m === 'POST') {
        const t = now();
        const exp = Math.max(t, u.expires_at) + u.duration_sec;
        await env.DB.prepare('UPDATE users SET expires_at=?, packs_used=0 WHERE id=?').bind(exp, id).run();
        return json({ ok: true, expires_at: exp });
      }
      if (m === 'PUT') {
        const b = await readJson(req, 3000);
        const t = now();
        const sets = [], vals = [];
        const set = (f, v) => { sets.push(f + '=?'); vals.push(v); };
        let password = null;
        if (b.enabled !== undefined) set('enabled', b.enabled ? 1 : 0);
        if (b.pack_limit !== undefined) set('pack_limit', clampInt(b.pack_limit, 0, 100000, u.pack_limit));
        if (b.packs_used !== undefined) set('packs_used', clampInt(b.packs_used, 0, 1000000, u.packs_used));
        if (b.note !== undefined) set('note', str(b.note, 200));
        if (b.duration_sec !== undefined) set('duration_sec', clampInt(b.duration_sec, 3600, 3650 * 86400, u.duration_sec));
        if (b.set_remaining_sec !== undefined) set('expires_at', t + clampInt(b.set_remaining_sec, 0, 3650 * 86400, 0));
        else if (b.add_seconds !== undefined) set('expires_at', Math.max(0, u.expires_at + clampInt(b.add_seconds, -3650 * 86400, 3650 * 86400, 0)));
        if (b.password !== undefined && String(b.password).trim()) {
          password = str(b.password, 100).trim();
          if (password.length < 8) return json({ error: 'رمز حداقل ۸ حرف باشد' }, 400);
          set('pass_hash', await hashPassword(env, password));
        }
        if (sets.length) await env.DB.prepare(`UPDATE users SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
        const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
        return json({ ok: true, password, user: userView(fresh, now(), await inProgressOf(env, id)) });
      }
      if (m === 'DELETE') {
        await env.DB.batch([env.DB.prepare('DELETE FROM jobs WHERE user_id=?').bind(id), env.DB.prepare('DELETE FROM users WHERE id=?').bind(id)]);
        return json({ ok: true });
      }
    }

    // -- API keys --
    if (path === '/api/admin/keys' && m === 'GET') {
      const { results } = await env.DB.prepare('SELECT id,label,provider,model,base_url,key_tail,priority,enabled,cooldown_until,ok,fail,last_error,last_used FROM keys ORDER BY priority ASC, created_at ASC').all();
      return json({ keys: results, now: now(), max_jobs_per_day: Number(await getSetting(env, 'max_jobs_per_day', '200')) });
    }
    if (path === '/api/admin/keys' && m === 'POST') {
      const b = await readJson(req, 5000);
      if (!ADAPTERS[b.provider]) return json({ error: 'provider must be anthropic|openai|gemini' }, 400);
      if (!b.key || !b.model) return json({ error: 'key and model are required' }, 400);
      if (String(b.key).length > 500) return json({ error: 'key too long' }, 400);
      if (!okBase(b.base_url)) return json({ error: 'آدرس پایه باید با https:// شروع شود' }, 400);
      const id = uid();
      await env.DB.prepare('INSERT INTO keys (id,label,provider,model,base_url,key_enc,key_tail,priority,enabled,created_at) VALUES (?,?,?,?,?,?,?,?,1,?)')
        .bind(id, str(b.label || b.provider, 60), b.provider, str(b.model, 100), str(b.base_url, 200), await encrypt(env, String(b.key)), String(b.key).slice(-4), Number(b.priority) || 10, now()).run();
      return json({ id });
    }
    mm = /^\/api\/admin\/keys\/([a-f0-9]{32})(\/test)?$/.exec(path);
    if (mm) {
      const id = mm[1];
      if (mm[2] && m === 'POST') {
        const row = await env.DB.prepare('SELECT * FROM keys WHERE id=?').bind(id).first();
        if (!row) return json({ error: 'not found' }, 404);
        try {
          const key = await decrypt(env, row.key_enc);
          const out = await ADAPTERS[row.provider]({ key, model: row.model, base_url: row.base_url }, { system: 'Reply with the JSON {"ok":true} only.', text: 'ping', images: [] });
          await env.DB.prepare("UPDATE keys SET cooldown_until=0, fails_in_row=0, last_error='' WHERE id=?").bind(id).run();
          return json({ ok: true, reply: out.slice(0, 80) });
        } catch (e) { return json({ ok: false, error: String(e.message).slice(0, 300) }); }
      }
      if (m === 'PUT') {
        const b = await readJson(req, 5000);
        if (b.base_url !== undefined && !okBase(b.base_url)) return json({ error: 'آدرس پایه باید با https:// شروع شود' }, 400);
        if (b.key && String(b.key).length > 500) return json({ error: 'key too long' }, 400);
        const sets = [], vals = [];
        for (const [f, v] of [['label', b.label], ['model', b.model], ['base_url', b.base_url], ['priority', b.priority], ['enabled', b.enabled === undefined ? undefined : (b.enabled ? 1 : 0)]]) {
          if (v !== undefined) { sets.push(f + '=?'); vals.push(typeof v === 'number' ? v : str(v, 200)); }
        }
        if (b.key) { sets.push('key_enc=?', 'key_tail=?', 'cooldown_until=0', 'fails_in_row=0'); vals.push(await encrypt(env, String(b.key)), String(b.key).slice(-4)); }
        if (sets.length) await env.DB.prepare(`UPDATE keys SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
        return json({ ok: true });
      }
      if (m === 'DELETE') { await env.DB.prepare('DELETE FROM keys WHERE id=?').bind(id).run(); return json({ ok: true }); }
    }
    return json({ error: 'not found' }, 404);
  }
  return json({ error: 'not found' }, 404);
}

const SEC_HEADERS = {
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin', 'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'strict-transport-security': 'max-age=31536000',
};
export default {
  async fetch(req, env) {
    let res;
    try { res = await handle(req, env); }
    catch (e) {
      if (!e.status) console.error('server error:', e && e.stack || e);
      res = json({ error: e.status ? e.message : 'server error' }, e.status || 500);
    }
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(SEC_HEADERS)) h.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
  async queue(batch, env) {
    await ensureSchema(env);
    for (const msg of batch.messages) {
      try { await runJob(env, msg.body.id); msg.ack(); }
      catch (e) { console.log('job error', e.message); msg.retry(); }
    }
  },
  async scheduled(_evt, env) {
    await ensureSchema(env);
    const t = now();
    // retry jobs that were waiting for keys (also stuck 'queued'/'analyzing' > 10 min), only for enabled users
    const { results } = await env.DB.prepare("SELECT id FROM jobs WHERE (status='waiting_keys' OR (status IN ('queued','analyzing') AND updated_at<?)) AND created_at>? AND user_id IN (SELECT id FROM users WHERE enabled=1) LIMIT 20").bind(t - 600, t - 86400).all();
    for (const r of results) {
      await env.DB.prepare("UPDATE jobs SET status='queued', updated_at=? WHERE id=?").bind(t, r.id).run();
      await env.QUEUE.send({ id: r.id });
    }
    // Privacy/retention: remove each user's job metadata and AI plan after 24 hours.
    // The browser separately removes the original ZIP and generated output from IndexedDB.
    await env.DB.prepare('DELETE FROM jobs WHERE created_at<=?').bind(t - 86400).run();
    await env.DB.prepare('DELETE FROM rl WHERE reset_at<?').bind(t).run();
  },
};
