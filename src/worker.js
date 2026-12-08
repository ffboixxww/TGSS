import { cleanTelegramId, parseTelegramPackName, parseAnyPackName, cleanUploadName } from './telegram-pack-utils.js';
// Emoji Rebrander – Cloudflare Worker (free plan friendly).
// Light work only: the heavy Lottie work happens in the user's browser.
// This Worker: user accounts (time + pack quota), stores jobs, runs the slow AI call in a Queue consumer, manages API keys.

const enc = new TextEncoder();
const dec = new TextDecoder();
const now = () => Math.floor(Date.now() / 1000);
// Older builds may have stored created_at in milliseconds. Normalize both formats
// before applying the 24-hour retention rule.
const epochSeconds = (value) => {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
};
const jobExpired = (createdAt, current = now()) => {
  const created = epochSeconds(createdAt);
  return created > 0 && created <= current - 86400;
};
const JOB_CREATED_SECONDS_SQL = "(CASE WHEN created_at > 1000000000000 THEN CAST(created_at / 1000 AS INTEGER) ELSE created_at END)";
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { ...JSON_HEADERS, ...extra } });
const uid = () => crypto.randomUUID().replace(/-/g, '');
const ip = (req) => req.headers.get('cf-connecting-ip') || '0.0.0.0';

// ---------- crypto helpers ----------
const b64 = (buf) => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
// Ciphertext formats (both stay readable forever; no stored value is ever deleted or rewritten automatically):
//   legacy:  <iv>.<ct>              AES-GCM, key = SHA-256(ENC_KEY)                      (written by all earlier releases)
//   v2:      v2.<iv>.<ct>           AES-GCM, key = HKDF-SHA256(ENC_KEY, info = purpose), purpose bound as AAD
// New values are written as v2 only when the plain (non-secret) variable ENC_WRITE_V2=1 is set, so the first
// deploy stays rollback-safe. ENC_KEY_PREVIOUS (optional secret) is only used to READ values during a key rotation.
const legacyAesKey = async (master) => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode(master)), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function v2AesKey(master, purpose) {
  const base = await crypto.subtle.importKey('raw', enc.encode(master), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('emoji-rebrander/v2'), info: enc.encode('enc|' + purpose) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const masterKeys = (env) => [env.ENC_KEY, env.ENC_KEY_PREVIOUS].filter((k) => typeof k === 'string' && k.length >= 20);
async function encrypt(env, text, purpose = 'generic', forceV2 = false) {
  if (!env.ENC_KEY) throw new Error('ENC_KEY secret is not set');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  if (forceV2 || String(env.ENC_WRITE_V2 || '') === '1') {
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(purpose) }, await v2AesKey(env.ENC_KEY, purpose), enc.encode(text));
    return 'v2.' + b64(iv) + '.' + b64(ct);
  }
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await legacyAesKey(env.ENC_KEY), enc.encode(text));
  return b64(iv) + '.' + b64(ct);
}
async function decrypt(env, s, purpose = 'generic') {
  if (!env.ENC_KEY) throw new Error('ENC_KEY secret is not set');
  const parts = String(s || '').split('.');
  const isV2 = parts.length === 3 && parts[0] === 'v2';
  if (!isV2 && parts.length !== 2) throw new Error('unsupported ciphertext');
  const iv = unb64(isV2 ? parts[1] : parts[0]), ct = unb64(isV2 ? parts[2] : parts[1]);
  let lastErr;
  for (const master of masterKeys(env)) {
    try {
      const pt = isV2
        ? await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(purpose) }, await v2AesKey(master, purpose), ct)
        : await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await legacyAesKey(master), ct);
      return dec.decode(pt);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('decrypt failed');
}
// Remove anything that looks like a credential from text that may be stored, logged or shown to a person.
function redact(env, value, extra = []) {
  let out = String(value ?? '');
  for (const secret of [env?.ENC_KEY, env?.ENC_KEY_PREVIOUS, env?.ADMIN_PASSWORD, ...extra]) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('[redacted]');
  }
  return out
    .replace(/\b[0-9]{5,}:[A-Za-z0-9_-]{20,}/g, '[redacted-token]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]{10,}/gi, 'Bearer [redacted]');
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
// Sessions live in D1 (table `sessions`) and the cookie only carries a random 256-bit token; D1 stores just its SHA-256.
// That makes every session revocable server-side (logout, password change, disabling/deleting a user, "revoke all").
// A fresh token is issued at every login, so a token planted by an attacker before login (fixation) is never promoted.
// Cookies issued by older releases (stateless HMAC format) are rejected: everyone logs in once after this deploy.
const SESSION_RE = /^s1\.[A-Za-z0-9_-]{43}$/;
const ADMIN_SESSION_SEC = 12 * 3600, ADMIN_IDLE_SEC = 2 * 3600;
const b64url = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sessionHash = (token) => sha256hex('sess|' + token);
// Admin sessions are bound to the current ADMIN_PASSWORD: changing that secret invalidates them all.
const adminOwner = async (env) => 'admin:' + (await sha256hex('pw|' + env.ADMIN_PASSWORD)).slice(0, 24);
async function createSession(env, kind, owner, ttl, keep) {
  const token = 's1.' + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions (id_hash,kind,user_id,created_at,expires_at,last_seen) VALUES (?,?,?,?,?,?)').bind(await sessionHash(token), kind, owner, t, t + ttl, t),
    env.DB.prepare('DELETE FROM sessions WHERE kind=? AND user_id=? AND id_hash NOT IN (SELECT id_hash FROM sessions WHERE kind=? AND user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)').bind(kind, owner, kind, owner, keep),
  ]);
  return token;
}
async function revokeSessionCookie(req, env, cookieName) {
  const tok = getCookie(req, cookieName);
  if (SESSION_RE.test(tok)) await env.DB.prepare('DELETE FROM sessions WHERE id_hash=?').bind(await sessionHash(tok)).run();
}
const revokeUserSessions = (env, userId) => env.DB.prepare("DELETE FROM sessions WHERE kind='user' AND user_id=?").bind(userId).run();
async function isAdmin(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const tok = getCookie(req, ADM_COOKIE);
  if (!SESSION_RE.test(tok)) return false;
  const t = now(), h = await sessionHash(tok);
  const row = await env.DB.prepare("SELECT last_seen FROM sessions WHERE id_hash=? AND kind='admin' AND user_id=? AND expires_at>? AND last_seen>?")
    .bind(h, await adminOwner(env), t, t - ADMIN_IDLE_SEC).first();
  if (!row) return false;
  if (t - Number(row.last_seen) > 60) await env.DB.prepare('UPDATE sessions SET last_seen=? WHERE id_hash=?').bind(t, h).run();
  return true;
}

// ---------- security event log (no secrets, bounded, retained 90 days) ----------
const ipTag = async (env, req) => (await sha256hex('ip|' + env.ENC_KEY + '|' + ip(req))).slice(0, 12);
async function secEvent(env, req, type, actor = '', detail = '') {
  try {
    const tag = req ? await ipTag(env, req) : '';
    if ((await rlHit(env, `sev:${type}:${tag}`, 3600)) > 30) return;   // a flood of one event type cannot flood the table
    await env.DB.prepare('INSERT INTO security_events (ts,type,actor,ip_tag,detail) VALUES (?,?,?,?,?)')
      .bind(now(), String(type).slice(0, 40), String(actor).slice(0, 40), tag, redact(env, detail).slice(0, 300)).run();
  } catch { /* logging must never break a request */ }
}

// ---------- optional Cloudflare Access (Zero Trust) gate for /api/admin/* ----------
// Disabled while neither CF_ACCESS_TEAM_DOMAIN nor CF_ACCESS_AUD is set. Once either is set the gate FAILS CLOSED:
// a half-configured, unreachable-JWKS, expired, wrong-audience or badly signed token all deny access.
let jwksCache = { at: 0, team: '', keys: null };
const b64urlToBytes = (v) => { const p = String(v).replace(/-/g, '+').replace(/_/g, '/'); return unb64(p + '='.repeat((4 - (p.length % 4)) % 4)); };
async function accessAllows(req, env) {
  const team = String(env.CF_ACCESS_TEAM_DOMAIN || '').trim().toLowerCase(), aud = String(env.CF_ACCESS_AUD || '').trim();
  if (!team && !aud) return true;
  if (!/^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/.test(team) || !/^[A-Za-z0-9]{16,128}$/.test(aud)) return false;
  try {
    const jwt = String(req.headers.get('cf-access-jwt-assertion') || '');
    const parts = jwt.split('.');
    if (parts.length !== 3 || jwt.length > 8000) return false;
    const header = JSON.parse(dec.decode(b64urlToBytes(parts[0])));
    const payload = JSON.parse(dec.decode(b64urlToBytes(parts[1])));
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return false;
    const t = now();
    if (jwksCache.team !== team || !jwksCache.keys || t - jwksCache.at > 600) {
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (!r.ok) return false;
      const j = await r.json();
      if (!Array.isArray(j?.keys)) return false;
      jwksCache = { at: t, team, keys: j.keys };
    }
    const jwk = jwksCache.keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), enc.encode(parts[0] + '.' + parts[1])))) return false;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const claimsOk = payload.iss === `https://${team}` && auds.includes(aud) && Number(payload.exp) > t && (!payload.nbf || Number(payload.nbf) <= t + 60);
    return claimsOk && (typeof payload.email === 'string' || typeof payload.sub === 'string');
  } catch { return false; }
}
function secretProblem(env) {
  if (!env.ENC_KEY || env.ENC_KEY.trim().length < 20) return 'ENC_KEY secret must be at least 20 random characters';
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.trim().length < 10) return 'ADMIN_PASSWORD secret must be at least 10 characters';
  return '';
}

// ---------- AI providers ----------
// Every adapter: ({key, model, base_url}, {system, text, images:[dataURL]}) -> string
const dataUrlParts = (u) => { const m = /^data:([^;]+);base64,(.*)$/.exec(u); return m ? { mime: m[1], data: m[2] } : null; };

async function callAnthropic(k, { system, text, images }) {
  const content = [];
  for (const u of images) { const p = dataUrlParts(u); if (p) content.push({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }); }
  content.push({ type: 'text', text });
  const base = (k.base_url || 'https://api.anthropic.com').replace(/\/+$/, '');
  const endpoint = k.endpoint_path || '/v1/messages';
  const r = await fetch(base + endpoint, {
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
  const base = (k.base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = k.endpoint_path || '/chat/completions';
  const body = { model: k.model, messages: [{ role: 'system', content: system }, { role: 'user', content }] };
  // Some OpenAI-compatible gateways do not implement response_format. The admin can disable JSON mode for those APIs.
  if (k.json_mode !== false) body.response_format = { type: 'json_object' };
  const r = await fetch(base + endpoint, {
    method: 'POST', signal: k.signal, redirect: 'manual',
    headers: { authorization: 'Bearer ' + k.key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.status >= 300 && r.status < 400) throw httpErr(r.status, 'Provider redirected the request; set the final API base URL (redirects are not followed).');
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw httpErr(r.status, j?.error?.message || JSON.stringify(j).slice(0, 300));
  return j.choices?.[0]?.message?.content || '';
}
async function callGemini(k, { system, text, images }) {
  const parts = [{ text }];
  for (const u of images) { const p = dataUrlParts(u); if (p) parts.push({ inline_data: { mime_type: p.mime, data: p.data } }); }
  const base = (k.base_url || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const endpoint = (k.endpoint_path || '/v1beta/models/{model}:generateContent').replaceAll('{model}', encodeURIComponent(k.model));
  const r = await fetch(base + endpoint, {
    method: 'POST', signal: k.signal, redirect: 'manual',
    headers: { 'x-goog-api-key': k.key, 'content-type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } }),
  });
  if (r.status >= 300 && r.status < 400) throw httpErr(r.status, 'Provider redirected the request; set the final API base URL (redirects are not followed).');
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw httpErr(r.status, j?.error?.message || JSON.stringify(j).slice(0, 300));
  return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
}
const ADAPTERS = { anthropic: callAnthropic, openai: callOpenAI, 'openai-compatible': callOpenAI, gemini: callGemini };
function httpErr(status, msg) { const e = new Error(`HTTP ${status}: ${msg}`); e.status = status; return e; }

// Endpoint paths may customize a provider route, but must never change the destination host.
function okEndpointPath(value) {
  if (value === undefined || value === null || value === '') return true;
  const s = String(value);
  return s.length <= 180 && s.startsWith('/') && !s.startsWith('//') &&
    !/[?#\s\u0000-\u001f\u007f]/.test(s) && !s.includes('..') &&
    /^[A-Za-z0-9_{}:./-]+$/.test(s) && (s.match(/\{model\}/g) || []).length <= 1 &&
    s.replaceAll('{model}', '').indexOf('{') === -1 && s.replaceAll('{model}', '').indexOf('}') === -1;
}

// Try configured connections in priority order. Each connection can retry transient failures before
// entering cooldown and falling through to the next configured API.
async function callModel(env, payload, timeoutMs = 120000) {
  const t = now();
  const { results } = await env.DB.prepare('SELECT * FROM keys WHERE enabled=1 AND cooldown_until<=? ORDER BY priority ASC, last_used ASC, created_at ASC').bind(t).all();
  if (!results.length) { const e = new Error('no usable API key (none added, or all in cooldown)'); e.code = 'NO_KEYS'; throw e; }
  let lastErr = '';
  for (const row of results) {
    const adapter = ADAPTERS[row.provider];
    if (!adapter) continue;
    let key = '';
    try {
      if (!okBase(row.base_url) || !okEndpointPath(row.endpoint_path)) throw new Error('invalid provider endpoint configuration');
      key = await decrypt(env, row.key_enc, 'api-key');
      const retryValue = Number(row.retry_count ?? 1);
      const attempts = (Number.isFinite(retryValue) ? Math.max(1, Math.min(4, Math.trunc(retryValue) + 1)) : 2);
      const timeoutValue = Number(row.timeout_ms || timeoutMs);
      const perTimeout = Number.isFinite(timeoutValue) ? Math.max(10000, Math.min(180000, timeoutValue)) : timeoutMs;
      let rowError = null;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), perTimeout);
        try {
          const text = await adapter({
            key, model: row.model, base_url: row.base_url, endpoint_path: row.endpoint_path,
            json_mode: row.json_mode !== 0, signal: ctrl.signal,
          }, payload);
          await env.DB.prepare("UPDATE keys SET ok=ok+1, fails_in_row=0, cooldown_until=0, last_used=?, last_error='' WHERE id=?").bind(now(), row.id).run();
          return { text, keyId: row.id, label: row.label };
        } catch (e) {
          rowError = e;
          const fatal = e.status === 401 || e.status === 403;
          if (fatal || attempt + 1 >= attempts) break;
        } finally { clearTimeout(timer); }
      }
      throw rowError || new Error('provider request failed');
    } catch (e) {
      const safeMsg = redact(env, e?.name === 'AbortError' ? 'زمان پاسخ‌گویی API تمام شد' : e.message, [key]);
      lastErr = `${row.label}: ${safeMsg}`;
      const fatal = e.status === 401 || e.status === 403;
      const n = Number(row.fails_in_row || 0) + 1;
      const cool = fatal ? 3600 : Math.min(1800, 30 * 2 ** Math.min(n, 6));
      await env.DB.prepare('UPDATE keys SET fail=fail+1, fails_in_row=?, cooldown_until=?, last_used=?, last_error=? WHERE id=?')
        .bind(n, now() + cool, now(), safeMsg.slice(0, 300), row.id).run();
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

// In client-heavy mode the browser performs all ZIP/Lottie/vectorization/replacement work.
// AI is deliberately limited to lightweight visual detection and candidate labeling.
const SYSTEM_CLIENT_HEAVY = `You are a lightweight visual detector for Telegram animated emoji packs (Lottie / .tgs).
The user's browser performs all heavy work: ZIP parsing, Lottie editing, vectorization, logo/text replacement and ZIP creation. Your ONLY task is to inspect the supplied small candidate previews and identify which candidates contain old brand text, status text, a clearly visible logo/emblem, other readable text, or decorative content.
Do not design, redraw, transform, vectorize, write code, or propose editing steps. Do not infer unreadable words. Put only text that is actually legible in oldText; otherwise use an empty string. If uncertain, choose keep. Use logo only when the candidate is clearly a logo/monogram/emblem.
Roles:
- brand_text: readable old shop/brand name
- sold_text: readable sold/available/status wording
- logo: clearly recognizable old logo or monogram
- other_text: other readable text
- keep: decoration, background, border, non-text or uncertain content
Return ONE JSON object only, no markdown, with every candidate id exactly once:
{"roles":[{"sig":"<id>","role":"brand_text|logo|sold_text|other_text|keep","oldText":"<literal readable text or empty string>","confidence":0.0-1.0}],"notes":"<short factual note>"}`;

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
  if (jobExpired(job.created_at)) {
    await env.DB.prepare(`DELETE FROM jobs WHERE id=? AND ${JOB_CREATED_SECONDS_SQL}<=?`).bind(id, now() - 86400).run();
    return;
  }
  const owner = await env.DB.prepare('SELECT enabled,expires_at FROM users WHERE id=?').bind(job.user_id).first();
  if (!owner || !owner.enabled || Number(owner.expires_at) <= now()) {
    await env.DB.prepare("UPDATE jobs SET status='failed', progress='account inactive', error='اشتراک پیش از شروع تحلیل غیرفعال یا منقضی شده است', updated_at=? WHERE id=? AND status='analyzing'")
      .bind(now(), id).run();
    return;
  }
  let request, summary, images, sigs, cand, text;
  try {
    request = JSON.parse(job.request || '{}');
    summary = JSON.parse(job.summary || '{}');
    images = JSON.parse(job.images || '[]');
    if (!Array.isArray(summary.candidates) || !Array.isArray(images) ||
        (request.color_only === true ? (summary.candidates.length !== 0 || images.length !== 0) : (!summary.candidates.length || !images.length))) throw new Error('job payload invalid');
    sigs = new Set(summary.candidates.map((c) => String(c.sig)));
    if (request.color_only !== true && (!sigs.size || sigs.size !== summary.candidates.length)) throw new Error('candidate signatures invalid');
    cand = summary.candidates.map((c) => ({ id: c.sig, files: c.files, shapes: c.shapes, size: `${c.w}x${c.h}`, fill: c.fill, imageIndex: c.img }));
    text = `User request: ${JSON.stringify({ newBrandName: request.brand || '', newLogoText: request.logoText || '', hasNewLogoImage: !!request.hasLogoImage, newSoldText: request.soldText || '', notes: request.notes || '' })}\n\nCandidates (image number refers to the order of attached pictures; the first ${summary.frameImages || 0} pictures are animation frames, then one picture per candidate in list order):\n${JSON.stringify(cand)}`;
  } catch (e) {
    await env.DB.prepare("UPDATE jobs SET status='failed', progress='invalid job data', error='اطلاعات ذخیره‌شده این کار معتبر نیست', updated_at=? WHERE id=? AND status='analyzing'")
      .bind(now(), id).run();
    console.error('invalid job payload', id, String(e?.message || e));
    return;
  }
  if (request.color_only === true) {
    const t = now();
    const plan = { roles: [], notes: 'Color-only job: all color replacements are applied locally in the browser.', model: 'local-color-pipeline' };
    await env.DB.prepare("UPDATE jobs SET status='plan_ready', plan=?, progress='color plan ready', error=NULL, images=NULL, updated_at=? WHERE id=? AND counted=0 AND status='analyzing'")
      .bind(JSON.stringify(plan), t, id).run();
    return;
  }
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const systemPrompt = request.processing_mode === 'client_heavy' ? SYSTEM_CLIENT_HEAVY : SYSTEM;
      const { text: out, label } = await callModel(env, { system: systemPrompt, text: text + (attempt ? '\n\nYour previous answer was invalid JSON/incomplete. Reply with the JSON object only.' : ''), images });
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
  // Users get a generic message; the redacted technical reason goes to the admin-only security/diagnostic log
  // (and per-key `last_error`, which the admin panel shows).
  const reason = redact(env, lastErr?.message || 'unknown').slice(0, 280);
  if (lastErr?.code === 'NO_KEYS') {
    await env.DB.prepare("UPDATE jobs SET status='waiting_keys', progress='waiting for a working API key (auto retry)', error=?, updated_at=? WHERE id=?").bind('سرویس تحلیل موقتاً در دسترس نیست؛ به‌صورت خودکار دوباره تلاش می‌شود.', now(), id).run();
    await secEvent(env, null, 'analysis_waiting_keys', '', reason);
  } else {
    await env.DB.prepare("UPDATE jobs SET status='failed', progress='failed', error=?, updated_at=? WHERE id=?").bind('تحلیل پک با خطا روبه‌رو شد؛ دوباره تلاش کن.', now(), id).run();
    await secEvent(env, null, 'analysis_failed', '', reason);
  }
}

// ---------- schema (self-migrating: no manual SQL needed) ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued', progress TEXT DEFAULT '', request TEXT, summary TEXT, images TEXT, plan TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, user_id TEXT, counted INTEGER NOT NULL DEFAULT 0, counted_token TEXT)`,
  `CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, label TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT DEFAULT '', key_enc TEXT NOT NULL, key_tail TEXT DEFAULT '', priority INTEGER NOT NULL DEFAULT 10, enabled INTEGER NOT NULL DEFAULT 1, cooldown_until INTEGER NOT NULL DEFAULT 0, fails_in_row INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, fail INTEGER NOT NULL DEFAULT 0, last_error TEXT DEFAULT '', last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass_hash TEXT NOT NULL, note TEXT DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, duration_sec INTEGER NOT NULL DEFAULT 2592000, expires_at INTEGER NOT NULL, pack_limit INTEGER NOT NULL DEFAULT 10, packs_used INTEGER NOT NULL DEFAULT 0, last_login INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS user_colors (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', hex TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(user_id, hex))`,
  `CREATE TABLE IF NOT EXISTS tg_pack_jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, source_job_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'uploading', progress TEXT DEFAULT '', error TEXT DEFAULT '', telegram_uid TEXT NOT NULL, pack_name TEXT NOT NULL, pack_title TEXT NOT NULL, bot_username TEXT NOT NULL, token_enc TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, inflight_idx INTEGER, inflight_count INTEGER, pace INTEGER NOT NULL DEFAULT 4, site_url TEXT DEFAULT '', finalize_chat_id TEXT DEFAULT '', finalize_message_id INTEGER, final_notice_sent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (id_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS security_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, actor TEXT DEFAULT '', ip_tag TEXT DEFAULT '', detail TEXT DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS tg_pack_files (id TEXT PRIMARY KEY, pack_id TEXT NOT NULL, user_id TEXT NOT NULL, idx INTEGER NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, data BLOB, status TEXT NOT NULL DEFAULT 'pending', error TEXT DEFAULT '', UNIQUE(pack_id, idx))`,
];
let schemaP = null;
async function tableColumns(env, table) {
  // `table` is an internal constant, never request-controlled.
  const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all();
  return new Set((results || []).map((r) => r.name));
}
async function addColumnIfMissing(env, table, column, definition) {
  let cols = await tableColumns(env, table);
  if (cols.has(column)) return;
  try {
    await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${definition}`).run();
  } catch (e) {
    // Multiple Worker isolates can perform the first-request migration simultaneously.
    // Ignore only a duplicate-column race, not genuine D1/schema errors.
    cols = await tableColumns(env, table);
    if (!cols.has(column)) throw e;
  }
}
function ensureSchema(env) {
  return (schemaP ||= (async () => {
    await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));

    // API connection controls: additive migration; existing encrypted keys and IDs stay intact.
    await addColumnIfMissing(env, 'keys', 'endpoint_path', "endpoint_path TEXT DEFAULT ''");
    await addColumnIfMissing(env, 'keys', 'timeout_ms', 'timeout_ms INTEGER NOT NULL DEFAULT 120000');
    await addColumnIfMissing(env, 'keys', 'retry_count', 'retry_count INTEGER NOT NULL DEFAULT 1');
    await addColumnIfMissing(env, 'keys', 'json_mode', 'json_mode INTEGER NOT NULL DEFAULT 1');

    // Jobs migration from earlier releases.
    await addColumnIfMissing(env, 'tg_pack_jobs', 'pace', 'pace INTEGER NOT NULL DEFAULT 4');
    await addColumnIfMissing(env, 'tg_pack_jobs', 'site_url', "site_url TEXT DEFAULT ''");
    await addColumnIfMissing(env, 'tg_pack_jobs', 'finalize_chat_id', "finalize_chat_id TEXT DEFAULT ''");
    await addColumnIfMissing(env, 'tg_pack_jobs', 'finalize_message_id', 'finalize_message_id INTEGER');
    await addColumnIfMissing(env, 'tg_pack_jobs', 'final_notice_sent', 'final_notice_sent INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(env, 'jobs', 'user_id', 'user_id TEXT');
    await addColumnIfMissing(env, 'jobs', 'counted', 'counted INTEGER NOT NULL DEFAULT 0');
    await addColumnIfMissing(env, 'jobs', 'counted_token', 'counted_token TEXT');
    // Retire legacy triggers: current reservation/counting is atomic in Worker SQL,
    // and keeping the old triggers would mutate obsolete `used`/`reserved` columns.
    await env.DB.batch([
      env.DB.prepare('DROP TRIGGER IF EXISTS trg_job_complete_account'),
      env.DB.prepare('DROP TRIGGER IF EXISTS trg_job_release_reservation'),
      env.DB.prepare('DROP TRIGGER IF EXISTS trg_job_delete_reservation'),
    ]);

    // Users migration: older installations used password_salt/password_hash,
    // active, duration_seconds, quota and used. Add the current columns first,
    // then copy compatible values without dropping any legacy data.
    const userColsBefore = await tableColumns(env, 'users');
    const userDefs = [
      ['pass_hash', "pass_hash TEXT NOT NULL DEFAULT ''"],
      ['note', "note TEXT DEFAULT ''"],
      ['enabled', 'enabled INTEGER NOT NULL DEFAULT 1'],
      ['duration_sec', 'duration_sec INTEGER NOT NULL DEFAULT 2592000'],
      ['expires_at', 'expires_at INTEGER NOT NULL DEFAULT 0'],
      ['pack_limit', 'pack_limit INTEGER NOT NULL DEFAULT 10'],
      ['packs_used', 'packs_used INTEGER NOT NULL DEFAULT 0'],
      ['last_login', 'last_login INTEGER NOT NULL DEFAULT 0'],
      ['last_used', 'last_used INTEGER NOT NULL DEFAULT 0'],
      ['created_at', 'created_at INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [column, definition] of userDefs) await addColumnIfMissing(env, 'users', column, definition);
    const uc = await tableColumns(env, 'users');
    // Mark and apply this one-time data copy in a single atomic D1 batch. Without the marker,
    // every cold Worker isolate would copy stale legacy values over later admin edits.
    const migrations = [env.DB.prepare("INSERT OR IGNORE INTO settings (k,v) VALUES ('migration_users_v4','running')")];
    const once = "AND (SELECT v FROM settings WHERE k='migration_users_v4')='running'";
    if (!userColsBefore.has('enabled') && uc.has('active')) migrations.push(env.DB.prepare(`UPDATE users SET enabled=CASE WHEN active IS NULL THEN enabled ELSE active END WHERE 1=1 ${once}`));
    if (!userColsBefore.has('duration_sec') && uc.has('duration_seconds')) migrations.push(env.DB.prepare(`UPDATE users SET duration_sec=CASE WHEN duration_seconds>0 THEN duration_seconds ELSE duration_sec END WHERE 1=1 ${once}`));
    if (!userColsBefore.has('pack_limit') && uc.has('quota')) migrations.push(env.DB.prepare(`UPDATE users SET pack_limit=CASE WHEN quota IS NULL THEN pack_limit ELSE quota END WHERE 1=1 ${once}`));
    if (!userColsBefore.has('packs_used') && uc.has('used')) migrations.push(env.DB.prepare(`UPDATE users SET packs_used=CASE WHEN used IS NULL THEN packs_used ELSE used END WHERE 1=1 ${once}`));
    // Some intermediate releases already stored the complete p1$... encoding in password_hash.
    // Raw legacy hashes cannot be safely converted without knowing their original KDF parameters;
    // those accounts must have their password reset by the administrator.
    if (!userColsBefore.has('pass_hash') && uc.has('password_hash')) migrations.push(env.DB.prepare(`UPDATE users SET pass_hash=password_hash WHERE (pass_hash IS NULL OR pass_hash='') AND password_hash LIKE 'p1$%' ${once}`));
    migrations.push(env.DB.prepare("UPDATE settings SET v='done' WHERE k='migration_users_v4' AND v='running'"));
    await env.DB.batch(migrations);

    await env.DB.batch([
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, counted, status)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_user_colors_user ON user_colors(user_id, created_at DESC)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(kind, user_id)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at)'),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_sec_events_ts ON security_events(ts)'),
    ]);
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
const PBKDF2_ITER = 50000;
const DUMMY_SALT = 'AAAAAAAAAAAAAAAAAAAAAA==';
async function hashPassword(env, password, saltB64, iter = PBKDF2_ITER, pepper = env.ENC_KEY) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16 || !Number.isSafeInteger(iter) || iter < 1000 || iter > 100000) throw new Error('PBKDF2 parameters are invalid or unsupported');
  const km = await crypto.subtle.importKey('raw', enc.encode(pepper + '|' + password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, km, 256);
  return `p1$${iter}$${b64(salt)}$${b64(bits)}`;
}
async function verifyPassword(env, password, stored) {
  const [v, it, salt, digest] = String(stored || '').split('$');
  const iterations = Number(it);
  // Cloudflare Workers WebCrypto supports at most 100,000 PBKDF2 iterations.
  // Bound stored values too, so a corrupt row cannot request unbounded CPU work.
  if (v !== 'p1' || !Number.isSafeInteger(iterations) || iterations < 1000 || iterations > 100000 || !salt || !digest) return false;
  // Returns 'current' | 'previous' | false. 'previous' only occurs during an ENC_KEY rotation (ENC_KEY_PREVIOUS set)
  // and tells the caller to re-hash the password under the new key.
  try {
    if (safeEq(await hashPassword(env, password, salt, iterations), stored)) return 'current';
    if (typeof env.ENC_KEY_PREVIOUS === 'string' && env.ENC_KEY_PREVIOUS.length >= 20 &&
        safeEq(await hashPassword(env, password, salt, iterations, env.ENC_KEY_PREVIOUS), stored)) return 'previous';
    return false;
  } catch { return false; }
}
const USER_SESSION_SEC = 7 * 86400;
// Returns the user row for a valid, unrevoked session of an enabled, unexpired account, else null.
// One JOIN checks session validity AND the live account state, so disabling/deleting a user takes effect immediately.
async function getUser(req, env) {
  const tok = getCookie(req, USR_COOKIE);
  if (!SESSION_RE.test(tok)) return null;
  const t = now();
  return (await env.DB.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id_hash=? AND s.kind='user' AND s.expires_at>? AND u.enabled=1 AND u.expires_at>?")
    .bind(await sessionHash(tok), t, t).first()) || null;
}
const userStatus = (u, t) => (!u.enabled ? 'disabled' : u.expires_at <= t ? 'expired' : u.packs_used >= u.pack_limit ? 'exhausted' : 'active');
const RESERVING = "('queued','analyzing','waiting_keys','plan_ready')";
const inProgressOf = async (env, uid_) => Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE user_id=? AND counted=0 AND status IN ${RESERVING}`).bind(uid_).first())?.n || 0);
const userView = (u, t, inProg = 0) => ({
  id: u.id, username: u.username, note: u.note || '', enabled: !!u.enabled, status: userStatus(u, t),
  expires_at: u.expires_at, remaining: Math.max(0, u.expires_at - t), duration_sec: u.duration_sec,
  pack_limit: u.pack_limit, packs_used: u.packs_used, in_progress: inProg,
  password_reset_required: (() => { const p = String(u.pass_hash || '').split('$'); const n = Number(p[1]); return p[0] !== 'p1' || !Number.isSafeInteger(n) || n < 1000 || n > 100000; })(),
  last_login: u.last_login, last_used: u.last_used, created_at: u.created_at,
});
const STATUS_MSG = {
  expired: 'اشتراک شما تمام شده است. برای تمدید با ما در ارتباط باش.',
  exhausted: 'سهمیه‌ی پک شما تمام شده است. برای تمدید با ما در ارتباط باش.',
  disabled: 'حساب شما غیرفعال شده است.',
};

// ---------- public contact info (Telegram) ----------
async function publicInfo(env) {
  const storedId = String(await getSetting(env, 'telegram_id', '')).trim();
  const id = /^@?[A-Za-z0-9_]{4,32}$/.test(storedId) ? storedId : '';
  let link = String(await getSetting(env, 'telegram_link', '')).trim();
  if (!link && id) link = 'https://t.me/' + id.replace(/^@/, '');
  if (link && !isTelegramLink(link)) link = '';
  const rawTraining = String(await getSetting(env, 'training_url', '')).trim();
  let training_url = '';
  try {
    const u = new URL(rawTraining);
    if (u.protocol === 'https:' && u.hostname && !u.username && !u.password) training_url = u.href;
  } catch {}
  // Only expose a bot username when an encrypted token exists and the current
  // ENC_KEY can decrypt it. Public requests never call Telegram or trigger repairs.
  // Public requests never call Telegram; they only use the offline state.
  const botState = await packBotLocalState(env);
  const telegram_pack_bot = botState.status === 'ready' ? botState.username : '';
  return { telegram_id: id, telegram_link: link, training_url, telegram_pack_bot,
    telegram_pack_bot_link: telegram_pack_bot ? `https://t.me/${telegram_pack_bot}?start=pack` : '' };
}
// Wildcard-DNS services resolve any "<ip>.nip.io"-style name to that IP, which would defeat IP-literal checks.
const WILDCARD_DNS = /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|traefik\.me|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|localhost\.run|ngrok\.io|ngrok-free\.app|trycloudflare\.com)$/;
const okBase = (v) => {
  if (!v) return true;
  try {
    const raw = String(v);
    if (raw.length > 200 || raw.includes('\\') || /[\s\u0000-\u001f\u007f]/.test(raw)) return false;
    const u = new URL(raw);
    // A trailing dot ("localhost.", "127.0.0.1.") is a valid absolute hostname; strip it before every check.
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    // Custom provider URLs are an admin feature, but never allow obvious local,
    // private-network, metadata, or non-public IP-literal destinations.
    const ipLiteral = host.includes(':') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
    const labels = host.split('.');
    const tld = labels[labels.length - 1] || '';
    const validTld = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld);   // rejects numeric / odd TLDs such as "1.2.3.4.5"
    const blockedHost = labels.length < 2 || !validTld || host === 'localhost' ||
      /\.(?:localhost|local|localdomain|lan|home|corp|intranet|internal|private|test|invalid|example|onion|arpa)$/.test(host) ||
      WILDCARD_DNS.test(host) ||
      ['metadata.google.internal', 'metadata', 'instance-data'].includes(host);
    return u.protocol === 'https:' && !!host && !ipLiteral && !blockedHost &&
      !u.username && !u.password && !u.search && !u.hash &&
      (!u.port || u.port === '443');
  } catch { return false; }
};
function isTelegramLink(value) {
  try {
    const u = new URL(String(value));
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return ['t.me', 'telegram.me'].includes(u.hostname.toLowerCase()) && u.pathname !== '/';
    if (u.protocol === 'tg:') return ['resolve', 'join'].includes(u.hostname.toLowerCase()) && [...u.searchParams.values()].some((v) => /^[A-Za-z0-9_+-]{4,128}$/.test(v));
    return false;
  } catch { return false; }
}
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
// Read a binary request body with a hard cap while streaming (a chunked body without Content-Length cannot exhaust memory).
async function readBytes(req, maxBytes) {
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > maxBytes) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
// Server-side sanity check of a .tgs (gzip'd Lottie JSON): real gzip, bounded inflated size (zip-bomb guard),
// JSON object that looks like a Lottie animation. Telegram still makes the final format decision.
const TGS_MAX_INFLATED = 4_000_000;
async function inspectTgs(u8) {
  if (u8.length < 18 || u8[0] !== 0x1f || u8[1] !== 0x8b) return 'GZIP نیست';
  const chunks = []; let total = 0;
  try {
    const reader = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > TGS_MAX_INFLATED) { reader.cancel().catch(() => {}); return 'حجم بازشده فایل بیش از حد مجاز است'; }
      chunks.push(value);
    }
  } catch { return 'فایل GZIP خراب است'; }
  const all = new Uint8Array(total); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  const text = dec.decode(all);
  if (!/^\s*\{/.test(text) || !text.includes('"layers"')) return 'ساختار Lottie ندارد';
  return '';
}
const GATED = [/^\/app\.js$/, /^\/lib\//, /^\/vendor\//];

// ---------- Telegram custom-emoji packer ----------
function isTelegramBotTokenFormat(token) {
  // Use an explicit ASCII digit class to avoid accidental double-escaping of \d.
  // Whitespace around a pasted token is ignored; the token itself is never logged.
  return /^[0-9]{5,}:[A-Za-z0-9_-]{20,}$/.test(String(token ?? '').trim());
}
// Identifies the code that is really deployed (shown in the admin panel and GET /api/admin/settings).
const BUILD_ID = 'tgss-2026-12-08-api-admin-v2';
const BOT_USERNAME_RE = /^[A-Za-z0-9_]{5,32}$/;
// Single source of truth for "is the pack bot configured?". Offline only (no Telegram call):
// encrypted token row exists, ENC_KEY decrypts it, the token format is valid, username is valid.
async function packBotLocalState(env) {
  const encrypted = String(await getSetting(env, 'telegram_pack_bot_token_enc', '')).trim();
  const username = String(await getSetting(env, 'telegram_pack_bot_username', '')).trim();
  if (!encrypted) return { status: 'not_configured', username };
  if (!env.ENC_KEY) return { status: 'enc_key_missing', username };
  let token;
  try { token = await decrypt(env, encrypted, 'bot-token'); } catch { return { status: 'enc_key_mismatch', username }; }
  if (!isTelegramBotTokenFormat(token)) return { status: 'token_format_invalid', username };
  if (!BOT_USERNAME_RE.test(username)) return { status: 'username_invalid', username };
  return { status: 'ready', username, token };
}
async function tgPackCall(env, token, method, body) {
  let response, raw;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: body ? 'POST' : 'GET',
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(25000),
    });
    raw = await response.text();
  } catch (e) {
    const err = new Error('ارتباط با تلگرام قطع شد؛ عملیات با بررسی وضعیت دوباره تلاش می‌شود.');
    err.network = true; throw err;
  }
  let data;
  try { data = JSON.parse(raw); } catch {
    const err = new Error('پاسخ نامعتبر از تلگرام دریافت شد.'); err.network = true; throw err;
  }
  if (!data.ok) {
    const err = new Error(redact(env, String(data.description || 'خطای تلگرام'), [token]).slice(0, 350));
    err.telegramCode = data.error_code;
    if (data.error_code === 429) err.retryAfter = Number(data.parameters?.retry_after || 5);
    if (data.error_code >= 500) err.network = true;
    throw err;
  }
  return data.result;
}
// Download one file through the bot. The token only appears in the outbound URL; the redirect is never followed,
// the path returned by Telegram is validated, and the size is capped while streaming.
async function tgDownloadFile(env, token, fileId) {
  const info = await tgPackCall(env, token, 'getFile', new URLSearchParams({ file_id: String(fileId) }));
  const fp = String(info?.file_path || '');
  if (!/^[A-Za-z0-9_\-./]{1,200}$/.test(fp) || fp.includes('..') || fp.startsWith('/')) throw new Error('invalid file path');
  let r;
  try {
    r = await fetch(`https://api.telegram.org/file/bot${token}/${fp}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    const err = new Error('download failed');
    err.network = true;
    throw err;
  }
  if (r.status === 429) {
    const err = new Error('Telegram file download is rate limited');
    err.retryAfter = Math.max(1, Number(r.headers.get('retry-after') || 5));
    throw err;
  }
  if (!r.ok) {
    const err = new Error('download failed');
    if (r.status >= 500) err.network = true;
    throw err;
  }
  // Telegram animated TGS files are limited to 64 KiB. Enforce the real format
  // limit while streaming, then validate the gzip/Lottie payload before returning it.
  const bytes = await readBytes(r, 65536);
  if (!bytes || bytes.length < 18) throw new Error('invalid size');
  const invalidTgs = await inspectTgs(bytes);
  if (invalidTgs) throw new Error('invalid TGS payload');
  return bytes;
}
async function getPackJob(env, id) {
  return env.DB.prepare('SELECT * FROM tg_pack_jobs WHERE id=?').bind(id).first();
}
// Deterministic Telegram webhook secret derived from the bot token and ENC_KEY.
// It is never stored in D1 or exposed to browser clients.
async function telegramPackWebhookSecret(env, token) {
  const mac = await hmac(env, `telegram-pack-webhook|${token}`);
  return sha256hex(`tgpack-webhook|${mac}`);
}
function packSiteUrl(job) {
  try {
    const u = new URL(String(job?.site_url || 'https://tgss.fjvdusjr.workers.dev'));
    if (u.protocol === 'https:') return u.origin;
  } catch {}
  return 'https://tgss.fjvdusjr.workers.dev';
}
function packReplaceUrl(job) {
  return `${packSiteUrl(job)}/?tgpack=${encodeURIComponent(String(job.id || ''))}`;
}
async function ensureTelegramPackWebhook(env, token, siteUrl) {
  const endpoint = `${new URL(siteUrl).origin}/api/telegram-pack-webhook`;
  const secret = await telegramPackWebhookSecret(env, token);
  await tgPackCall(env, token, 'setWebhook', new URLSearchParams({
    url: endpoint,
    secret_token: secret,
    allowed_updates: JSON.stringify(['callback_query']),
    drop_pending_updates: 'false',
  }));
  return endpoint;
}
// Best-effort: send the pack link and actionable buttons when some files were rejected.
async function notifyPackDone(env, token, job) {
  try {
    const { results = [] } = await env.DB.prepare(
      "SELECT name,error FROM tg_pack_files WHERE pack_id=? AND status='skipped' ORDER BY idx"
    ).bind(job.id).all();
    const skipped = results || [];
    const link = `https://t.me/addemoji/${job.pack_name}`;
    const skippedText = skipped.length
      ? `\n\n⚠️ ${skipped.length} فایل توسط تلگرام پذیرفته نشد:\n${skipped.slice(0, 12).map((f) => `• ${String(f.name || 'فایل').slice(0, 55)}`).join('\n')}${skipped.length > 12 ? `\n• و ${skipped.length - 12} فایل دیگر` : ''}\n\nبرای جایگزینی فایل‌ها وارد سایت شو؛ یا اگر نمی‌خواهی جایگزین کنی، پک را از همین پیام نهایی کن.`
      : '';
    const replyMarkup = skipped.length ? {
      inline_keyboard: [
        [{ text: 'جایگزینی فایل‌های خراب در سایت', url: packReplaceUrl(job) }],
        [{ text: 'تکمیل پک بدون جایگزینی', callback_data: `tgpack_finalize:${job.id}` }],
      ],
    } : undefined;
    const body = new URLSearchParams({
      chat_id: String(job.telegram_uid),
      text: `✅ پک ایموجی شما ساخته شد:\n${link}${skippedText}`,
      disable_web_page_preview: 'false',
    });
    if (replyMarkup) body.set('reply_markup', JSON.stringify(replyMarkup));
    await tgPackCall(env, token, 'sendMessage', body);
  } catch (e) { console.log('pack link notify failed', String(e?.message || e).slice(0, 120)); }
}
async function notifyPackNeedsReplacement(env, token, job) {
  try {
    const { results = [] } = await env.DB.prepare(
      "SELECT name FROM tg_pack_files WHERE pack_id=? AND status='skipped' ORDER BY idx"
    ).bind(job.id).all();
    const names = (results || []).slice(0, 12).map((f) => `• ${String(f.name || 'فایل').slice(0, 55)}`).join('\n');
    await tgPackCall(env, token, 'sendMessage', new URLSearchParams({
      chat_id: String(job.telegram_uid),
      text: `⚠️ تلگرام هیچ‌کدام از فایل‌های این پک را نپذیرفت و هنوز پک ساخته نشده است.\n${names}\n\nبرای ساخت پک، فایل‌های سالم را از سایت جایگزین کن.`,
      reply_markup: JSON.stringify({
        inline_keyboard: [[{ text: 'رفتن به سایت برای جایگزینی فایل‌ها', url: packReplaceUrl(job) }]],
      }),
    }));
  } catch (e) { console.log('pack replacement notice failed', String(e?.message || e).slice(0, 120)); }
}
async function finalizeTelegramPack(env, token, job, id) {
  const stats = await env.DB.prepare(
    "SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done, SUM(CASE WHEN status='skipped' THEN 1 ELSE 0 END) AS skipped FROM tg_pack_files WHERE pack_id=?"
  ).bind(id).first();
  if (Number(stats?.pending || 0) > 0) return false;
  const done = Number(stats?.done || 0);
  const skipped = Number(stats?.skipped || 0);
  if (done > 0) {
    const progress = skipped
      ? `پک ساخته شد؛ ${skipped} فایل رد شد و قابل جایگزینی است.`
      : 'تمام فایل‌ها در پک تلگرام قرار گرفتند';
    await env.DB.prepare("UPDATE tg_pack_jobs SET done=?,status='done',progress=?,error='',inflight_idx=NULL,inflight_count=NULL,updated_at=? WHERE id=?")
      .bind(done, progress, now(), id).run();
    await env.DB.prepare("UPDATE tg_pack_files SET data=NULL WHERE pack_id=? AND status IN ('done','skipped')").bind(id).run();
    await notifyPackDone(env, token, job);
  } else if (skipped > 0) {
    await env.DB.prepare("UPDATE tg_pack_jobs SET done=0,status='needs_replacement',progress=?,error='',inflight_idx=NULL,inflight_count=NULL,updated_at=? WHERE id=?")
      .bind(`${skipped} فایل رد شد؛ برای ساخت پک، فایل‌ها را جایگزین کن.`, now(), id).run();
    await env.DB.prepare("UPDATE tg_pack_files SET data=NULL WHERE pack_id=? AND status='skipped'").bind(id).run();
    await notifyPackNeedsReplacement(env, token, job);
  } else {
    const reason = 'هیچ فایل قابل ارسال در این پک باقی نمانده است.';
    await env.DB.prepare("UPDATE tg_pack_jobs SET status='failed',error=?,progress=?,inflight_idx=NULL,inflight_count=NULL,updated_at=? WHERE id=?")
      .bind(reason, reason, now(), id).run();
    await notifyPackFailed(env, token, job, reason);
  }
  return true;
}

async function sendFinalizedPackLink(env, token, job) {
  // Remove the old message and its buttons before sending the final link.
  if (job.finalize_chat_id && job.finalize_message_id) {
    try {
      await tgPackCall(env, token, 'deleteMessage', new URLSearchParams({
        chat_id: String(job.finalize_chat_id),
        message_id: String(job.finalize_message_id),
      }));
    } catch (e) { console.log('old pack notification delete failed', String(e?.message || e).slice(0, 100)); }
  }
  if (Number(job.final_notice_sent || 0) === 1) return;
  const link = `https://t.me/addemoji/${job.pack_name}`;
  await tgPackCall(env, token, 'sendMessage', new URLSearchParams({
    chat_id: String(job.telegram_uid),
    text: `✅ پک شما نهایی شد.\nفایل‌های خراب حذف شدند و امکان جایگزینی این پک بسته شد.\n\nلینک پک:\n${link}`,
    disable_web_page_preview: 'false',
  }));
  await env.DB.prepare("UPDATE tg_pack_jobs SET final_notice_sent=1,updated_at=? WHERE id=? AND status='finalized'")
    .bind(now(), job.id).run();
}
async function finalizePackWithoutReplacement(env, token, job, callbackQuery) {
  const chatId = String(callbackQuery?.message?.chat?.id ?? '');
  const messageId = Number(callbackQuery?.message?.message_id);
  if (!chatId || chatId !== String(job.telegram_uid) || !Number.isInteger(messageId) || messageId <= 0) {
    try { await tgPackCall(env, token, 'answerCallbackQuery', new URLSearchParams({ callback_query_id: String(callbackQuery?.id || ''), text: 'این دکمه در گفت‌وگوی خصوصی صاحب پک قابل استفاده است.', show_alert: 'true' })); } catch {}
    return;
  }
  try { await tgPackCall(env, token, 'answerCallbackQuery', new URLSearchParams({ callback_query_id: String(callbackQuery.id), text: 'در حال نهایی‌کردن پک…' })); } catch {}
  const lock = await env.DB.prepare(
    `UPDATE tg_pack_jobs
       SET status='finalizing',progress='در حال حذف فایل‌های ردشده و نهایی‌سازی پک…',
           finalize_chat_id=?,finalize_message_id=?,final_notice_sent=0,updated_at=?
     WHERE id=? AND status='done' AND done>0
       AND EXISTS (SELECT 1 FROM tg_pack_files WHERE pack_id=? AND status='skipped')`
  ).bind(chatId, messageId, now(), job.id, job.id).run();
  let latest = await getPackJob(env, job.id);
  if (lock.meta?.changes) {
    await env.DB.prepare("DELETE FROM tg_pack_files WHERE pack_id=? AND status='skipped'").bind(job.id).run();
    await env.DB.prepare("UPDATE tg_pack_jobs SET status='finalized',progress='پک نهایی شد؛ فایل‌های ردشده حذف شدند و جایگزینی بسته شد.',error='',updated_at=? WHERE id=? AND status='finalizing'")
      .bind(now(), job.id).run();
    latest = await getPackJob(env, job.id);
  } else if (latest?.status === 'finalizing') {
    // Another callback owns the lock; scheduled recovery completes it if interrupted.
    return;
  } else if (latest?.status === 'done') {
    // A previous replacement may have cleared the last rejected file. Remove this stale button.
    try { await tgPackCall(env, token, 'deleteMessage', new URLSearchParams({ chat_id: chatId, message_id: String(messageId) })); } catch {}
    try { await tgPackCall(env, token, 'answerCallbackQuery', new URLSearchParams({ callback_query_id: String(callbackQuery.id), text: 'فایل‌های خراب قبلاً برطرف شده‌اند؛ پک آماده است.' })); } catch {}
    return;
  } else if (latest?.status !== 'finalized') {
    try { await tgPackCall(env, token, 'answerCallbackQuery', new URLSearchParams({ callback_query_id: String(callbackQuery.id), text: 'این پک دیگر قابل نهایی‌سازی نیست.', show_alert: 'true' })); } catch {}
    return;
  } else if (Number(latest.final_notice_sent || 0) === 1) {
    // Old duplicate notifications can remain in Telegram after a user has finalized once.
    try { await tgPackCall(env, token, 'deleteMessage', new URLSearchParams({ chat_id: chatId, message_id: String(messageId) })); } catch {}
    try { await tgPackCall(env, token, 'answerCallbackQuery', new URLSearchParams({ callback_query_id: String(callbackQuery.id), text: 'این پک قبلاً نهایی شده است.' })); } catch {}
    return;
  } else {
    // If a previous execution finalized the DB state but did not send the link,
    // prefer deleting the currently clicked message before the retry sends the link.
    await env.DB.prepare("UPDATE tg_pack_jobs SET finalize_chat_id=?,finalize_message_id=?,updated_at=? WHERE id=? AND status='finalized' AND final_notice_sent=0")
      .bind(chatId, messageId, now(), job.id).run();
    latest = await getPackJob(env, job.id);
  }
  if (latest?.status === 'finalized') await sendFinalizedPackLink(env, token, latest);
}
async function handleTelegramPackWebhook(req, env) {
  // Cheap rejections first: an unauthenticated caller must not be able to make the Worker do database work for free.
  const supplied = String(req.headers.get('x-telegram-bot-api-secret-token') || '');
  const badKey = 'twf:' + ip(req);
  const recentBad = Number((await env.DB.prepare('SELECT n FROM rl WHERE k=? AND reset_at>?').bind(badKey, now()).first())?.n || 0);
  if (recentBad >= 20) return json({ error: 'too many attempts' }, 429);
  const deny = async (why) => { await rlHit(env, badKey, 600); await secEvent(env, req, 'webhook_rejected', '', why); return json({ error: 'unauthorized' }, 401); };
  if (!/^[a-f0-9]{64}$/.test(supplied)) return deny('missing or malformed secret header');
  const botState = await packBotLocalState(env);
  if (botState.status !== 'ready') return json({ error: 'bot unavailable' }, 503);
  const expected = await telegramPackWebhookSecret(env, botState.token);
  if (!safeEq(supplied, expected)) return deny('wrong secret');
  let update;
  try { update = await readJson(req, 16000); } catch { return json({ ok: true }); }
  const q = update?.callback_query;
  const match = /^tgpack_finalize:([a-f0-9]{32})$/.exec(String(q?.data || ''));
  if (!q || !match) return json({ ok: true });
  const job = await getPackJob(env, match[1]);
  if (!job || String(q.from?.id ?? '') !== String(job.telegram_uid) || job.bot_username !== botState.username) {
    await secEvent(env, req, 'webhook_callback_not_owner', '', job ? 'callback from a different Telegram account' : 'unknown pack id');
    try { await tgPackCall(env, botState.token, 'answerCallbackQuery', new URLSearchParams({ callback_query_id: String(q.id || ''), text: 'این دکمه متعلق به حساب شما نیست یا دیگر معتبر نیست.', show_alert: 'true' })); } catch {}
    return json({ ok: true });
  }
  await finalizePackWithoutReplacement(env, botState.token, job, q);
  return json({ ok: true });
}
// Best-effort: tell the user in Telegram that the pack failed for a pack-level reason.
async function notifyPackFailed(env, token, job, reason) {
  try {
    await tgPackCall(env, token, 'sendMessage', new URLSearchParams({
      chat_id: String(job.telegram_uid),
      text: `❌ ساخت پک ایموجی «${String(job.pack_title || '').slice(0, 60)}» با مشکل روبه‌رو شد.\n\nدلیل: ${String(reason || 'نامشخص').slice(0, 300)}\n\nمی‌توانی دوباره از سایت با یک نام پک جدید تلاش کنی.`,
    }));
  } catch (e) { console.log('pack failure notify failed', String(e?.message || e).slice(0, 120)); }
}
const TG_FILE_REJECTION = /STICKER_(?:FILE_INVALID|TGS_NOT_SUPPORTED|INVALID|PNG_DIMENSIONS|VIDEO_[A-Z_]+|EMOJI_INVALID)|(?:wrong|invalid|corrupt|unsupported).{0,35}(?:sticker|file|tgs|lottie)|(?:sticker|tgs|lottie|gzip|file).{0,45}(?:invalid|corrupt|unsupported|too (?:big|large)|dimensions|format|parse|empty|missing|not supported)/i;
function isTelegramFileRejection(error, stage) {
  const message = String(error?.message || error?.description || '');
  const code = Number(error?.telegramCode ?? error?.error_code ?? error?.status);

  // Telegram's uploadStickerFile can return this exact 400 for a single malformed
  // TGS. Treat it as a per-file rejection even if an intermediary omitted the
  // numeric error_code, but ONLY at the file-upload stage. Do not skip user/chat,
  // permission, token, set-name, or other pack-level errors.
  if (stage === 'uploadStickerFile' && /\bwrong\s+file\s+type\b/i.test(message)) return true;
  if (code !== 400) return false;
  return TG_FILE_REJECTION.test(message);
}
// File bytes are stored as base64 text (D1 BLOB round-trips are not relied on); legacy BLOB rows are still readable.
function packFileBytes(data) {
  if (typeof data === 'string') { try { return unb64(data); } catch { return new Uint8Array(0); } }
  if (Array.isArray(data)) return Uint8Array.from(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}
// Telegram asked us to slow down (429): wait exactly as long as it says, then continue with a slower pace for the rest of the pack.
// updated_at is pushed into the future so the 5-minute cron does not re-queue the job early and trigger another flood wait.
async function floodRequeue(env, id, e) {
  const wait = Math.min(Math.max(Number(e.retryAfter || 5) + 1, 2), 43000);   // Cloudflare Queues: max delay 12h
  const until = now() + wait;
  const human = wait >= 120 ? `${Math.ceil(wait / 60)} دقیقه` : `${wait} ثانیه`;
  await env.DB.prepare("UPDATE tg_pack_jobs SET pace=MIN(COALESCE(pace,4)+2,20),status='queued',progress=?,updated_at=? WHERE id=?")
    .bind(`تلگرام برای رعایت محدودیت زمانی ${human} صبر می‌خواهد؛ خودکار ادامه می‌دهیم…`, until, id).run();
  // One cooldown for the whole bot: every other pack job waits too instead of hammering Telegram and extending the ban.
  await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('tg_pack_cooldown_until',?) ON CONFLICT(k) DO UPDATE SET v=CASE WHEN CAST(v AS INTEGER) < CAST(excluded.v AS INTEGER) THEN excluded.v ELSE v END")
    .bind(String(until)).run();
  await env.QUEUE.send({ kind: 'tgpack', id }, { delaySeconds: wait });
}
async function processTelegramPack(env, id) {
  const job = await getPackJob(env, id);
  if (!job || !['queued', 'processing'].includes(job.status)) return;
  const t = now();
  const claim = await env.DB.prepare("UPDATE tg_pack_jobs SET status='processing', progress=?, updated_at=? WHERE id=? AND (status='queued' OR (status='processing' AND updated_at<?))")
    .bind('در حال اتصال به تلگرام…', t, id, t - 90).run();
  if (!claim.meta?.changes) return;
  let token;
  try { token = await decrypt(env, job.token_enc, 'bot-token'); }
  catch { await env.DB.prepare("UPDATE tg_pack_jobs SET status='failed',error=?,updated_at=? WHERE id=?")
    .bind('کلید رمزنگاری ENC_KEY با زمان ذخیره توکن مطابقت ندارد؛ توکن ربات را دوباره در پنل مدیریت ثبت کن.', now(), id).run(); return; }

  const cooldownUntil = Number((await env.DB.prepare("SELECT v FROM settings WHERE k='tg_pack_cooldown_until'").first())?.v || 0);
  if (cooldownUntil > now() + 1) {
    const wait = Math.min(cooldownUntil - now() + 1, 43000);
    await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',updated_at=? WHERE id=?").bind(cooldownUntil, id).run();
    await env.QUEUE.send({ kind: 'tgpack', id }, { delaySeconds: wait });
    return;
  }
  const pending = await env.DB.prepare("SELECT * FROM tg_pack_files WHERE pack_id=? AND status='pending' ORDER BY idx LIMIT 1").bind(id).first();
  if (!pending) {
    await finalizeTelegramPack(env, token, job, id);
    return;
  }

  // Recover an upload whose HTTP response was lost: compare the sticker-set count
  // before attempting the same file again, preventing duplicate stickers.
  // getStickerSet is only needed for the first sticker (name check) or after an interrupted upload; skipping it
  // otherwise saves one Telegram call per sticker and keeps us far from Telegram's rate limits.
  const needSetCheck = Number(job.done) === 0 || (job.inflight_idx !== null && job.inflight_idx !== undefined);
  const pace = Math.min(Math.max(Number(job.pace) || 4, 2), 20);
  let existingCount = 0;
  if (needSetCheck) try {
    const set = await tgPackCall(env, token, 'getStickerSet', new URLSearchParams({ name: job.pack_name }));
    existingCount = Number(set.stickers?.length || 0);
  } catch (e) {
    if (!/STICKERSET_INVALID|stickerset not found|not found/i.test(e.message)) {
      if (e.retryAfter || e.network) {
        if (e.retryAfter) { await floodRequeue(env, id, e); return; }
        await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',progress=?,updated_at=? WHERE id=?")
          .bind('ارتباط با تلگرام موقتاً قطع شد؛ تلاش مجدد انجام می‌شود.', now(), id).run();
        throw e;
      }
      // getStickerSet is expected to fail before the first sticker creates the set.
      if (Number(job.done) > 0) {
        await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',updated_at=? WHERE id=?").bind(now(), id).run();
        throw e;
      }
    }
  }

  if (job.inflight_idx !== null && job.inflight_idx !== undefined) {
    if (existingCount > Number(job.inflight_count || 0)) {
      await env.DB.prepare("UPDATE tg_pack_files SET status='done',data=NULL,error='' WHERE pack_id=? AND idx=?")
        .bind(id, Number(job.inflight_idx)).run();
      const recoveredDone = Number(job.done) + 1;
      await env.DB.prepare("UPDATE tg_pack_jobs SET done=?,inflight_idx=NULL,inflight_count=NULL,status='queued',progress=?,updated_at=? WHERE id=?")
        .bind(recoveredDone, `آپلود موفق ${recoveredDone} فایل؛ بررسی فایل‌های باقی‌مانده…`, now(), id).run();
      if (!(await finalizeTelegramPack(env, token, job, id))) {
        await env.QUEUE.send({ kind: 'tgpack', id }, { delaySeconds: pace });
      }
      return;
    }
    await env.DB.prepare("UPDATE tg_pack_jobs SET inflight_idx=NULL,inflight_count=NULL WHERE id=?").bind(id).run();
  }

  const current = await getPackJob(env, id);
  const done = Number(current.done || 0);
  if (done === 0 && existingCount > 0) {
    await env.DB.prepare("UPDATE tg_pack_jobs SET status='failed',error=?,updated_at=? WHERE id=?")
      .bind('این نام پک از قبل در تلگرام وجود دارد. یک لینک با نام جدید انتخاب کن.', now(), id).run();
    await notifyPackFailed(env, token, job, 'این نام پک از قبل در تلگرام وجود دارد. یک لینک با نام جدید انتخاب کن.');
    return;
  }
  const fileBytes = packFileBytes(pending.data);
  const fileNo = Number(pending.idx) + 1;
  const skipFile = async (message) => {
    const full = `${String(message).slice(0, 220)} (فایل ${fileNo}: ${String(pending.name || '').slice(0, 60)})`;
    await env.DB.prepare("UPDATE tg_pack_files SET status='skipped',data=NULL,error=? WHERE pack_id=? AND idx=?")
      .bind(full.slice(0, 350), id, pending.idx).run();
    await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',progress=?,error='',inflight_idx=NULL,inflight_count=NULL,updated_at=? WHERE id=?")
      .bind(`فایل ${fileNo} رد شد؛ ارسال فایل بعدی ادامه پیدا می‌کند.`, now(), id).run();
    if (!(await finalizeTelegramPack(env, token, job, id))) {
      await env.QUEUE.send({ kind: 'tgpack', id }, { delaySeconds: pace });
    }
  };
  const failJob = async (message) => {
    const full = `${String(message).slice(0, 280)} (مرحله ${String(pending.name || '').slice(0, 60)})`;
    await env.DB.prepare("UPDATE tg_pack_files SET status='failed',data=NULL,error=? WHERE pack_id=? AND idx=?")
      .bind(full.slice(0, 350), id, pending.idx).run();
    await env.DB.prepare("UPDATE tg_pack_jobs SET status='failed',error=?,inflight_idx=NULL,inflight_count=NULL,updated_at=? WHERE id=?")
      .bind(full.slice(0, 400), now(), id).run();
    await notifyPackFailed(env, token, job, full);
  };
  const handleTgError = async (e) => {
    if (e.network || e.retryAfter) {
      if (e.retryAfter) { await floodRequeue(env, id, e); return; }
      await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',progress=?,updated_at=? WHERE id=?")
        .bind('تلگرام موقتاً پاسخ نداد؛ تلاش مجدد انجام می‌شود.', now(), id).run();
      throw e;
    }
    if (isTelegramFileRejection(e, e.stage)) {
      await skipFile(`تلگرام این فایل را نپذیرفت: ${e.message}`);
      return;
    }
    await failJob(`خطای غیرمرتبط با فایل؛ پردازش پک متوقف شد: ${e.message}`);
  };
  // Verify the bytes read back from D1 are exactly what the browser uploaded before Telegram ever sees them.
  if (fileBytes.length !== Number(pending.size) || fileBytes[0] !== 0x1f || fileBytes[1] !== 0x8b) {
    await skipFile(`داده TGS خراب یا هنگام ذخیره ناقص شده است (طول ${fileBytes.length} از ${pending.size}).`);
    return;
  }
  // Step 1 (documented flow): upload the .tgs on its own. A bad file is rejected here with its own error.
  let fileId;
  try {
    const up = new FormData();
    up.append('user_id', String(job.telegram_uid));
    up.append('sticker_format', 'animated');
    up.append('sticker', new Blob([fileBytes], { type: 'application/octet-stream' }), `sticker_${pending.idx}.tgs`);
    fileId = (await tgPackCall(env, token, 'uploadStickerFile', up)).file_id;
    if (!fileId) throw Object.assign(new Error('تلگرام file_id برنگرداند.'), { network: true });
  } catch (e) { e.stage = 'uploadStickerFile'; await handleTgError(e); return; }
  // Step 2: put the uploaded file into the set by file_id.
  const sticker = JSON.stringify({ sticker: fileId, format: 'animated', emoji_list: ['👍'] });
  const body = new URLSearchParams({ user_id: String(job.telegram_uid), name: job.pack_name });
  if (done === 0) { body.set('title', job.pack_title); body.set('sticker_type', 'custom_emoji'); body.set('stickers', `[${sticker}]`); }
  else body.set('sticker', sticker);
  await env.DB.prepare('UPDATE tg_pack_jobs SET inflight_idx=?,inflight_count=?,updated_at=? WHERE id=?')
    .bind(pending.idx, done, now(), id).run();
  try {
    await tgPackCall(env, token, done === 0 ? 'createNewStickerSet' : 'addStickerToSet', body);
  } catch (e) { e.stage = done === 0 ? 'createNewStickerSet' : 'addStickerToSet'; await handleTgError(e); return; }
  await env.DB.prepare("UPDATE tg_pack_files SET status='done',data=NULL,error='' WHERE pack_id=? AND idx=?")
    .bind(id, pending.idx).run();
  const newDone = done + 1;
  await env.DB.prepare("UPDATE tg_pack_jobs SET done=?,inflight_idx=NULL,inflight_count=NULL,status='queued',progress=?,updated_at=? WHERE id=?")
    .bind(newDone, `ارسال موفق ${newDone} فایل؛ بررسی فایل‌های باقی‌مانده…`, now(), id).run();
  if (!(await finalizeTelegramPack(env, token, job, id))) {
    await env.QUEUE.send({ kind: 'tgpack', id }, { delaySeconds: pace });
  }
}

const AUTH_ERR = () => json({ error: 'ابتدا وارد شو', code: 'auth' }, 401);

async function handle(req, env) {
  const url = new URL(req.url);
  const rawPath = url.pathname;
  let path = rawPath;
  try {
    for (let i = 0; i < 3; i++) {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    }
  } catch { return json({ error: 'invalid path' }, 400); }
  if (/%[0-9a-f]{2}/i.test(path) || path.includes('\\') || path.includes('\0')) return json({ error: 'invalid path' }, 400);
  path = path.replace(/\/{2,}/g, '/');
  if (path.split('/').some((part) => part === '.' || part === '..')) return json({ error: 'invalid path' }, 400);
  const m = req.method;
  await ensureSchema(env);

  // Telegram webhooks authenticate with Telegram's secret-token header, not browser Origin/CSRF headers.
  if (path === '/api/telegram-pack-webhook' && m === 'POST') return handleTelegramPackWebhook(req, env);

  // CSRF defence in depth (cookies are already SameSite=Strict + __Host-)
  if (!['GET', 'HEAD', 'OPTIONS'].includes(m)) {
    const site = req.headers.get('sec-fetch-site'), origin = req.headers.get('origin');
    // All state-changing browser/API requests must prove same-origin. SameSite cookies
    // remain defense-in-depth, not the only CSRF control.
    let bad = !!site && !['same-origin', 'none'].includes(site);
    if (!origin) bad = true;
    else { try { bad ||= new URL(origin).origin !== url.origin; } catch { bad = true; } }
    if (bad) { await secEvent(env, req, 'csrf_blocked', '', `${m} ${path} origin=${String(origin || '').slice(0, 80)} site=${site || ''}`); return json({ error: 'forbidden' }, 403); }
  }
  const gated = GATED.some((re) => re.test(path));
  if ((path.startsWith('/api/') && path !== '/api/public') || gated) {
    const problem = secretProblem(env);
    if (problem) return json({ error: problem }, 500);
  }
  // The application code (not the login page) is only served to logged-in users.
  if (gated) {
    if (!['GET', 'HEAD'].includes(m)) return json({ error: 'method not allowed' }, 405);
    if (!(await getUser(req, env))) return new Response('login required', { status: 401, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    const assetUrl = new URL(url);
    assetUrl.pathname = path;
    const assetReq = new Request(assetUrl, { method: m, headers: req.headers });
    const r = await env.ASSETS.fetch(assetReq);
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
    // Three atomic counters, each hit BEFORE the password is checked (parallel requests cannot slip through):
    //  per IP (never refunded, so a login of your own account cannot "pay back" password-spraying attempts),
    //  per IP+account and per account (both refunded after a correct password, so the real owner is not locked out by an attacker).
    const kIp = 'ulf:' + ip(req), kIpName = 'ulf:in:' + ip(req) + ':' + name, kName = 'ulf:u:' + name;
    const limited = async () => { await secEvent(env, req, 'login_rate_limited', name); return json({ error: 'تلاش‌های زیاد؛ چند دقیقه بعد دوباره امتحان کن' }, 429); };
    if ((await rlHit(env, kIp, 900)) > 120) return limited();
    if ((await rlHit(env, kIpName, 900)) > 8 || (await rlHit(env, kName, 3600)) > 40) return limited();
    const u = await env.DB.prepare('SELECT * FROM users WHERE username=?').bind(name).first();
    const good = u ? await verifyPassword(env, pass, u.pass_hash) : (await hashPassword(env, pass, DUMMY_SALT), false);
    if (!good) { await secEvent(env, req, 'login_failed', name); return json({ error: 'نام کاربری یا رمز اشتباه است' }, 401); }
    await rlRefund(env, kIpName); await rlRefund(env, kName);
    if (!u.enabled) return json({ error: STATUS_MSG.disabled, code: 'disabled' }, 403);
    if (Number(u.expires_at) <= now()) return json({ error: STATUS_MSG.expired, code: 'expired' }, 403);
    // Upgrade older valid hashes (or hashes made under ENC_KEY_PREVIOUS) after a successful login; p1$ hashes remain readable.
    const storedIterations = Number(String(u.pass_hash || '').split('$')[1] || 0);
    if ((storedIterations > 0 && storedIterations < PBKDF2_ITER) || good === 'previous') {
      u.pass_hash = await hashPassword(env, pass);
      await env.DB.prepare('UPDATE users SET pass_hash=?, last_login=? WHERE id=?').bind(u.pass_hash, now(), u.id).run();
    } else {
      await env.DB.prepare('UPDATE users SET last_login=? WHERE id=?').bind(now(), u.id).run();
    }
    // Session fixation defence: discard whatever token the client already presented and always issue a new one.
    await revokeSessionCookie(req, env, USR_COOKIE);
    const token = await createSession(env, 'user', u.id, USER_SESSION_SEC, 10);
    return json({ ok: true }, 200, { 'set-cookie': setCookie(USR_COOKIE, token, USER_SESSION_SEC) });
  }
  if (path === '/api/auth/logout' && m === 'POST') {
    await revokeSessionCookie(req, env, USR_COOKIE);
    return json({ ok: true }, 200, { 'set-cookie': setCookie(USR_COOKIE, '', 0) });
  }
  if (path === '/api/me' && m === 'GET') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    return json({ user: userView(u, now(), await inProgressOf(env, u.id)), now: now(), local_processing_mode: (await getSetting(env, 'local_processing_mode', '0')) === '1', ...(await publicInfo(env)) });
  }

  // ---- Telegram packer: each record and every file is scoped to the authenticated user ----
  const tgPackIdMatch = /^\/api\/telegram-packs\/([a-f0-9]{32})(?:\/(files|start|replace))?$/.exec(path);
  if (path === '/api/telegram-packs' && m === 'GET') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const sourceId = str(url.searchParams.get('source_job_id'), 32);
    if (!/^[a-f0-9]{32}$/.test(sourceId)) return json({ error: 'شناسه کار معتبر نیست.' }, 400);
    const pack = await env.DB.prepare('SELECT * FROM tg_pack_jobs WHERE source_job_id=? AND user_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .bind(sourceId, u.id).first();
    if (!pack) return json({ error: 'برای این کار هنوز پک تلگرامی ساخته نشده است.' }, 404);
    const { results = [] } = await env.DB.prepare('SELECT idx,name,size,status,error FROM tg_pack_files WHERE pack_id=? AND user_id=? ORDER BY idx')
      .bind(pack.id, u.id).all();
    const skippedCount = (results || []).filter((f) => f.status === 'skipped').length;
    return json({
      id: pack.id, source_job_id: pack.source_job_id, pack_title: pack.pack_title,
      status: pack.status, progress: pack.progress, error: pack.error,
      total: Number(pack.total || 0), done: Number(pack.done || 0), skipped_count: skippedCount,
      pack_name: pack.pack_name, link: ['done', 'finalized'].includes(pack.status) && Number(pack.done || 0) > 0 ? `https://t.me/addemoji/${pack.pack_name}` : '',
      files: results || [],
    });
  }
  if (path === '/api/telegram-packs' && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    if (userStatus(u, now()) !== 'active') return json({ error: STATUS_MSG[userStatus(u, now())] || 'حساب فعال نیست' }, 403);
    if (!(await rateLimit(env, 'tgpack:create:' + u.id, 20, 3600)) || !(await rateLimit(env, 'tgpack:createip:' + ip(req), 60, 3600))) return json({ error: 'تعداد درخواست ساخت پک زیاد است؛ کمی بعد دوباره تلاش کن.' }, 429);
    // Bounded concurrency per account: each open pack can hold up to 200 files in D1.
    const openPacks = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM tg_pack_jobs WHERE user_id=? AND status IN ('uploading','queued','processing','finalizing')").bind(u.id).first())?.n || 0);
    if (openPacks >= 5) return json({ error: 'چند پک هم‌زمان در حال ساخت است؛ صبر کن تا یکی تمام شود و دوباره تلاش کن.' }, 429);
    const botTokenEnc = await getSetting(env, 'telegram_pack_bot_token_enc', '');
    const botUsername = String(await getSetting(env, 'telegram_pack_bot_username', '')).trim();
    if (!botTokenEnc || !/^[A-Za-z0-9_]{5,32}$/.test(botUsername)) return json({ error: 'ربات پک‌ساز هنوز توسط مدیر تنظیم نشده است.' }, 503);
    const b = await readJson(req, 4000);
    const telegramUid = cleanTelegramId(b.telegram_uid);
    if (!telegramUid) return json({ error: 'آیدی عددی تلگرام باید فقط شامل ۵ تا ۱۵ رقم باشد.' }, 400);
    const title = str(b.title, 64).trim();
    if (!title || [...title].length > 64) return json({ error: 'عنوان پک باید بین ۱ تا ۶۴ نویسه باشد.' }, 400);
    const parsed = parseTelegramPackName(b.pack_link, botUsername);
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    const sourceId = str(b.source_job_id, 32);
    const source = await env.DB.prepare("SELECT id FROM jobs WHERE id=? AND user_id=? AND status='plan_ready' AND counted=1").bind(sourceId, u.id).first();
    if (!source) return json({ error: 'پک خروجی پیدا نشد یا متعلق به حساب شما نیست.' }, 404);
    let token;
    try { token = await decrypt(env, botTokenEnc, 'bot-token'); } catch { return json({ error: 'کلید ENC_KEY با توکن ذخیره‌شده سازگار نیست؛ مدیر باید توکن ربات را دوباره ثبت کند.' }, 503); }
    try {
      const meBot = await tgPackCall(env, token, 'getMe');
      if (meBot.username !== botUsername) return json({ error: 'تنظیمات ربات تغییر کرده است؛ مدیر باید توکن را دوباره ذخیره کند.' }, 503);
      const chat = await tgPackCall(env, token, 'getChat', new URLSearchParams({ chat_id: telegramUid }));
      if (chat?.type !== 'private') return json({ error: 'این آیدی یک گفت‌وگوی خصوصی معتبر با ربات نیست؛ ابتدا ربات پک‌ساز را Start کن و دوباره تلاش کن.' }, 400);
    } catch (e) {
      if (String(e?.message || '').includes('chat not found') || String(e?.message || '').includes('CHAT_NOT_FOUND')) {
        return json({ error: 'ربات هنوز به این حساب دسترسی ندارد؛ ابتدا روی لینک ربات پک‌ساز بزن و Start را انتخاب کن، سپس آیدی عددی را دوباره وارد کن.' }, 400);
      }
      if (e?.retryAfter || e?.network) {
        // Telegram is rate-limiting / unreachable right now: don't block the user; the queue re-verifies and waits as needed.
      } else if (e?.telegramCode === 401) {
        return json({ error: 'توکن ربات معتبر نیست؛ مدیر باید توکن را دوباره ثبت کند.' }, 503);
      } else {
        return json({ error: `تلگرام درخواست را رد کرد: ${redact(env, String(e?.message || ''), [token]).slice(0, 160)}` }, 503);
      }
    }
    const siteUrl = url.origin;
    try { await ensureTelegramPackWebhook(env, token, siteUrl); }
    catch (e) {
      const message = e?.retryAfter
        ? `تلگرام برای فعال‌سازی دکمه‌های ربات محدودیت زمانی گذاشته است؛ ${Math.max(1, Number(e.retryAfter))} ثانیه دیگر دوباره تلاش کن.`
        : 'اتصال امن ربات به سایت برای فعال‌سازی دکمه‌های تلگرام برقرار نشد؛ کمی بعد دوباره تلاش کن.';
      return json({ error: message, code: e?.retryAfter ? 'telegram_rate_limited' : 'telegram_webhook_unavailable' }, 503);
    }
    const id = uid(), t = now();
    await env.DB.prepare(`INSERT INTO tg_pack_jobs
      (id,user_id,source_job_id,status,progress,telegram_uid,pack_name,pack_title,bot_username,token_enc,total,done,site_url,created_at,updated_at)
      VALUES(?,?,?,'uploading','در حال آماده‌سازی',?,?,?,?,?,0,0,?,?,?)`)
      .bind(id, u.id, sourceId, telegramUid, parsed.name, title, botUsername, botTokenEnc, siteUrl, t, t).run();
    return json({ ok: true, id, pack_name: parsed.name, bot_username: botUsername, bot_link: `https://t.me/${botUsername}?start=pack` });
  }
  if (tgPackIdMatch) {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const id = tgPackIdMatch[1], action = tgPackIdMatch[2];
    const owned = await getPackJob(env, id);
    if (!owned || owned.user_id !== u.id) return json({ error: 'درخواست پیدا نشد' }, 404);
    if (!action && m === 'GET') {
      const { results = [] } = await env.DB.prepare('SELECT idx,name,size,status,error FROM tg_pack_files WHERE pack_id=? AND user_id=? ORDER BY idx').bind(id, u.id).all();
      const skippedCount = (results || []).filter((f) => f.status === 'skipped').length;
      return json({ id, source_job_id: owned.source_job_id, pack_title: owned.pack_title, status: owned.status, progress: owned.progress, error: owned.error, total: owned.total, done: owned.done, skipped_count: skippedCount, pack_name: owned.pack_name, link: ['done', 'finalized'].includes(owned.status) && Number(owned.done || 0) > 0 ? `https://t.me/addemoji/${owned.pack_name}` : '', files: results || [] });
    }
    if (action === 'files' && m === 'POST') {
      if (owned.status !== 'uploading') return json({ error: 'آپلود فایل‌ها بسته شده است.' }, 409);
      if (!(await rateLimit(env, 'tgpack:upload:' + u.id, 1200, 3600)) || !(await rateLimit(env, 'tgpack:uploadip:' + ip(req), 6000, 3600))) return json({ error: 'تعداد آپلودها بیش از حد مجاز است.' }, 429);
      const idx = Number(new URL(req.url).searchParams.get('idx'));
      const name = cleanUploadName(new URL(req.url).searchParams.get('name'));
      // Content-Length is not guaranteed to be exposed for browser Fetch uploads.
      // Validate the actual streamed body size instead of rejecting a valid body as size=0.
      const declaredSize = req.headers.get('content-length');
      if (declaredSize !== null && (!/^\d+$/.test(declaredSize) || Number(declaredSize) > 65536)) {
        return json({ error: 'هر فایل TGS باید حداکثر ۶۴ کیلوبایت باشد.' }, 413);
      }
      if (!Number.isInteger(idx) || idx < 0 || idx >= 200 || !/\.tgs$/i.test(name)) return json({ error: 'نام یا شماره فایل معتبر نیست.' }, 400);
      if (new URL(req.url).searchParams.get('skip') === '1') {
        const b = await readJson(req, 1200);
        const reason = str(b.reason, 260).trim() || 'فایل در بررسی اولیه TGS نامعتبر تشخیص داده شد.';
        const skipIns = await env.DB.prepare(`INSERT INTO tg_pack_files (id,pack_id,user_id,idx,name,size,data,status,error)
          SELECT ?,?,?,?,?,0,NULL,'skipped',? WHERE EXISTS (SELECT 1 FROM tg_pack_jobs WHERE id=? AND user_id=? AND status='uploading')
          ON CONFLICT(pack_id,idx) DO UPDATE SET name=excluded.name,size=0,data=NULL,status='skipped',error=excluded.error`)
          .bind(uid(), id, u.id, idx, name, reason, id, u.id).run();
        if (!skipIns.meta?.changes) return json({ error: 'آپلود فایل‌ها بسته شده است.' }, 409);
        return json({ ok: true, skipped: true });
      }
      const u8 = await readBytes(req, 65536);
      if (!u8 || u8.length < 2) return json({ error: 'حجم فایل TGS معتبر نیست.' }, 413);
      if (u8[0] !== 0x1f || u8[1] !== 0x8b) return json({ error: 'فایل TGS معتبر نیست (GZIP نیست).' }, 400);
      const bad = await inspectTgs(u8);
      if (bad) return json({ error: `فایل TGS معتبر نیست (${bad}).` }, 400);
      // The status check is part of the write itself, so an upload racing with /start can never modify a queued pack.
      const ins = await env.DB.prepare(`INSERT INTO tg_pack_files (id,pack_id,user_id,idx,name,size,data,status)
        SELECT ?,?,?,?,?,?,?,'pending' WHERE EXISTS (SELECT 1 FROM tg_pack_jobs WHERE id=? AND user_id=? AND status='uploading')
        ON CONFLICT(pack_id,idx) DO UPDATE SET name=excluded.name,size=excluded.size,data=excluded.data,status='pending',error=''`)
        .bind(uid(), id, u.id, idx, name, u8.length, b64(u8), id, u.id).run();
      if (!ins.meta?.changes) return json({ error: 'آپلود فایل‌ها بسته شده است.' }, 409);
      return json({ ok: true });
    }
    if (action === 'replace' && m === 'POST') {
      if (!['done', 'needs_replacement'].includes(owned.status)) return json({ error: 'در حال حاضر امکان جایگزینی فایل وجود ندارد.' }, 409);
      if (!(await rateLimit(env, 'tgpack:upload:' + u.id, 1200, 3600)) || !(await rateLimit(env, 'tgpack:uploadip:' + ip(req), 6000, 3600))) return json({ error: 'تعداد آپلودها بیش از حد مجاز است.' }, 429);
      const idx = Number(new URL(req.url).searchParams.get('idx'));
      const name = cleanUploadName(new URL(req.url).searchParams.get('name'));
      if (!Number.isInteger(idx) || idx < 0 || idx >= 200 || !/\.tgs$/i.test(name)) return json({ error: 'نام یا شماره فایل معتبر نیست.' }, 400);
      const file = await env.DB.prepare("SELECT status FROM tg_pack_files WHERE pack_id=? AND user_id=? AND idx=?").bind(id, u.id, idx).first();
      if (!file || file.status !== 'skipped') return json({ error: 'این فایل در فهرست فایل‌های قابل جایگزینی نیست.' }, 409);
      const declaredSize = req.headers.get('content-length');
      if (declaredSize !== null && (!/^\d+$/.test(declaredSize) || Number(declaredSize) > 65536)) return json({ error: 'هر فایل TGS باید حداکثر ۶۴ کیلوبایت باشد.' }, 413);
      const u8 = await readBytes(req, 65536);
      if (!u8 || u8.length < 2) return json({ error: 'حجم فایل TGS معتبر نیست.' }, 413);
      if (u8[0] !== 0x1f || u8[1] !== 0x8b) return json({ error: 'فایل جایگزین TGS معتبر نیست (GZIP نیست).' }, 400);
      const badRepl = await inspectTgs(u8);
      if (badRepl) return json({ error: `فایل جایگزین TGS معتبر نیست (${badRepl}).` }, 400);
      const replaceWrite = await env.DB.prepare(
        `UPDATE tg_pack_files SET name=?,size=?,data=?,status='pending',error=''
         WHERE pack_id=? AND user_id=? AND idx=? AND status='skipped'
           AND EXISTS (SELECT 1 FROM tg_pack_jobs WHERE id=? AND user_id=? AND status IN ('done','needs_replacement'))`
      ).bind(name, u8.length, b64(u8), id, u.id, idx, id, u.id).run();
      if (!replaceWrite.meta?.changes) return json({ error: 'این فایل دیگر قابل جایگزینی نیست؛ وضعیت پک را تازه‌سازی کن.' }, 409);
      await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',error='',progress=?,inflight_idx=NULL,inflight_count=NULL,updated_at=? WHERE id=? AND user_id=? AND status IN ('done','needs_replacement')")
        .bind(`فایل جایگزین «${name.slice(0, 50)}» در صف ارسال است.`, now(), id, u.id).run();
      try { await env.QUEUE.send({ kind: 'tgpack', id }); }
      catch {
        await env.DB.prepare("UPDATE tg_pack_files SET status='skipped',data=NULL,size=0,error='ارسال فایل جایگزین به صف ناموفق بود؛ دوباره تلاش کن.' WHERE pack_id=? AND user_id=? AND idx=?")
          .bind(id, u.id, idx).run();
        await env.DB.prepare("UPDATE tg_pack_jobs SET status=?,updated_at=? WHERE id=? AND user_id=?")
          .bind(owned.status, now(), id, u.id).run();
        return json({ error: 'صف پردازش در دسترس نیست؛ دوباره تلاش کن.' }, 503);
      }
      return json({ ok: true, status: 'queued' }, 202);
    }
    if (action === 'start' && m === 'POST') {
      if (owned.status !== 'uploading') return json({ error: 'این درخواست قبلاً شروع شده است.' }, 409);
      const fileStats = await env.DB.prepare('SELECT COUNT(*) AS n,MIN(idx) AS lo,MAX(idx) AS hi FROM tg_pack_files WHERE pack_id=? AND user_id=?').bind(id, u.id).first();
      const count = Number(fileStats?.n || 0);
      if (count < 1 || count > 200 || Number(fileStats?.lo) !== 0 || Number(fileStats?.hi) !== count - 1) return json({ error: 'تعداد یا ترتیب فایل‌های TGS معتبر نیست؛ همه فایل‌ها را دوباره بارگذاری کن.' }, 400);
      const gap = await env.DB.prepare("SELECT COUNT(*) AS n FROM tg_pack_files WHERE pack_id=? AND user_id=? AND status NOT IN ('pending','skipped')").bind(id, u.id).first();
      if (Number(gap?.n || 0)) return json({ error: 'وضعیت فایل‌های آپلودشده معتبر نیست.' }, 400);
      await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',total=?,progress='در صف ارسال به تلگرام',updated_at=? WHERE id=? AND user_id=?")
        .bind(count, now(), id, u.id).run();
      try { await env.QUEUE.send({ kind: 'tgpack', id }); }
      catch { await env.DB.prepare("UPDATE tg_pack_jobs SET status='uploading',updated_at=? WHERE id=?").bind(now(), id).run(); return json({ error: 'صف پردازش در دسترس نیست؛ دوباره تلاش کن.' }, 503); }
      return json({ ok: true, total: count });
    }
  }

  // ---- download an emoji pack by its Telegram link (read-only; the bot token never leaves the Worker) ----
  // /info lists the pack; /files returns up to 8 files per call so each request stays far below Workers' subrequest limit.
  if ((path === '/api/emoji-download/info' || path === '/api/emoji-download/files') && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const isInfo = path.endsWith('/info');
    const [maxUser, maxIp] = isInfo ? [40, 150] : [600, 2000];
    if (!(await rateLimit(env, (isInfo ? 'dlinfo:' : 'dlfiles:') + u.id, maxUser, 3600)) || !(await rateLimit(env, (isInfo ? 'dlinfoip:' : 'dlfilesip:') + ip(req), maxIp, 3600))) {
      return json({ error: 'تعداد درخواست دانلود زیاد است؛ کمی بعد دوباره تلاش کن.', retry_after: 60 }, 429, { 'retry-after': '60' });
    }
    const bot = await packBotLocalState(env);
    if (bot.status !== 'ready') return json({ error: 'دانلود پک هنوز توسط مدیر فعال نشده است.' }, 503);
    const b = await readJson(req, 2000);
    const parsed = parseAnyPackName(b.link ?? b.pack);
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    let set;
    try { set = await tgPackCall(env, bot.token, 'getStickerSet', new URLSearchParams({ name: parsed.name })); }
    catch (e) {
      if (/STICKERSET_INVALID|stickerset not found|not found/i.test(String(e?.message))) return json({ error: 'پکی با این لینک پیدا نشد؛ لینک را دوباره از تلگرام کپی کن.' }, 404);
      if (e?.retryAfter) {
        const retryAfter = Math.max(1, Math.min(7200, Number(e.retryAfter) || 5));
        return json({ error: 'تلگرام موقتاً محدودیت گذاشته است.', retry_after: retryAfter }, 429, { 'retry-after': String(retryAfter) });
      }
      if (e?.network) return json({ error: 'ارتباط با تلگرام موقتاً قطع شد؛ دوباره تلاش کن.', retry_after: 5 }, 503, { 'retry-after': '5' });
      return json({ error: 'دریافت اطلاعات پک از تلگرام ناموفق بود؛ کمی بعد دوباره تلاش کن.' }, 502);
    }
    const stickers = (Array.isArray(set?.stickers) ? set.stickers : []).slice(0, 200);
    const downloadable = (st) => st && st.is_animated === true && typeof st.file_id === 'string';
    if (isInfo) {
      const items = stickers.map((st, i) => ({ i, emoji: String(st?.emoji || '').slice(0, 8), ok: downloadable(st) }));
      return json({ name: parsed.name, title: str(set?.title, 128), total: stickers.length, downloadable: items.filter((x) => x.ok).length, items });
    }
    const wanted = [...new Set((Array.isArray(b.indices) ? b.indices : []).map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n < stickers.length).slice(0, 8);
    if (!wanted.length) return json({ error: 'شماره فایل‌ها معتبر نیست.' }, 400);
    const files = [];
    for (const i of wanted) {
      if (!downloadable(stickers[i])) { files.push({ i, ok: false, error: 'این ایموجی انیمیشنی (TGS) نیست.' }); continue; }
      try {
        const bytes = await tgDownloadFile(env, bot.token, stickers[i].file_id);
        if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw new Error('not a TGS file');
        files.push({ i, ok: true, data: b64(bytes) });
      } catch (e) {
        if (e?.retryAfter) {
          files.push({
            i, ok: false, retryable: true,
            retry_after: Math.max(1, Math.min(7200, Number(e.retryAfter) || 5)),
            error: 'تلگرام موقتاً محدودیت گذاشته است.',
          });
        } else if (e?.network) {
          files.push({ i, ok: false, retryable: true, retry_after: 5, error: 'ارتباط موقت با تلگرام قطع شد.' });
        } else {
          files.push({ i, ok: false, retryable: false, error: 'فایل از تلگرام قابل دریافت یا معتبر نبود.' });
        }
      }
    }
    return json({ files });
  }

  // ---- per-user saved colors (strictly scoped to the authenticated account) ----
  if (path === '/api/me/colors' && m === 'GET') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const { results } = await env.DB.prepare('SELECT id,name,hex,created_at FROM user_colors WHERE user_id=? ORDER BY created_at DESC LIMIT 64').bind(u.id).all();
    return json({ colors: results || [] });
  }
  if (path === '/api/me/colors' && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    if (!(await rateLimit(env, 'savecolor:' + u.id, 60, 3600))) return json({ error: 'تعداد ذخیره رنگ زیاد است؛ کمی بعد دوباره تلاش کن' }, 429);
    const b = await readJson(req, 1500);
    const hex = String(b.hex || '').trim().toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(hex)) return json({ error: 'کد رنگ معتبر نیست؛ نمونه: #3366FF' }, 400);
    const name = str(b.name, 32).trim() || hex;
    const existing = await env.DB.prepare('SELECT id,name,hex,created_at FROM user_colors WHERE user_id=? AND hex=?').bind(u.id, hex).first();
    if (existing) return json({ ok: true, color: existing, already_saved: true });
    const id = uid(), created = now();
    await env.DB.prepare(`INSERT OR IGNORE INTO user_colors (id,user_id,name,hex,created_at)
      SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM user_colors WHERE user_id=?) < 64
      AND EXISTS (SELECT 1 FROM users WHERE id=? AND enabled=1 AND expires_at>?)`)
      .bind(id, u.id, name, hex, created, u.id, u.id, created).run();
    const color = await env.DB.prepare('SELECT id,name,hex,created_at FROM user_colors WHERE user_id=? AND hex=?').bind(u.id, hex).first();
    if (!color) return json({ error: 'حداکثر ۶۴ رنگ شخصی می‌توانی ذخیره کنی' }, 409);
    return json({ ok: true, color });
  }
  const userColorMatch = /^\/api\/me\/colors\/([a-f0-9]{32})$/.exec(path);
  if (userColorMatch && m === 'DELETE') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const del = await env.DB.prepare('DELETE FROM user_colors WHERE id=? AND user_id=?').bind(userColorMatch[1], u.id).run();
    if (!del.meta?.changes) return json({ error: 'رنگ پیدا نشد' }, 404);
    return json({ ok: true });
  }

  // ---- jobs (login required) ----
  if (path === '/api/jobs' && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const t0 = now(), st = userStatus(u, t0);
    if (st !== 'active') return json({ error: STATUS_MSG[st] || 'اجازه‌ی استفاده نداری', code: st }, 403);
    if (!(await rateLimit(env, 'jobreq:' + u.id, 60, 3600)) || !(await rateLimit(env, 'jobreqip:' + ip(req), 300, 3600))) return json({ error: 'تعداد درخواست زیاد است؛ کمی بعد امتحان کن' }, 429);
    const b = await readJson(req, 1_500_000);
    const colorOnly = b?.request?.color_only === true;
    const rawCands = b?.summary?.candidates;
    if (!Array.isArray(rawCands) || (colorOnly ? rawCands.length !== 0 : !rawCands.length) || rawCands.length > 40) return json({ error: 'فهرست اجزای پک نامعتبر است' }, 400);
    const rawImages = b.images;
    if (!Array.isArray(rawImages) || (colorOnly ? rawImages.length !== 0 : !rawImages.length) || rawImages.length > 48) return json({ error: 'تصاویر تحلیل پک نامعتبر است' }, 400);
    if (colorOnly && (str(b.request?.brand, 80).trim() || str(b.request?.logoText, 30).trim() || !!b.request?.hasLogoImage || str(b.request?.soldText, 80).trim() || str(b.request?.notes, 400).trim())) {
      return json({ error: 'درخواست رنگ‌آمیزی مستقل معتبر نیست؛ برای تغییر متن از تحلیل کامل استفاده کن' }, 400);
    }
    const imageRe = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
    if (rawImages.some((x) => typeof x !== 'string' || x.length > 500000 || !imageRe.test(x))) return json({ error: 'یکی از تصاویر تحلیل معتبر نیست' }, 400);
    const imageBytes = rawImages.reduce((n, x) => n + x.length, 0);
    if (imageBytes > 1_300_000) return json({ error: 'حجم تصاویر تحلیل زیاد است؛ دوباره تحلیل کن' }, 413);
    const images = rawImages;
    const cands = [];
    const seenSigs = new Set();
    for (const c of rawCands) {
      const sig = str(c?.sig, 20);
      const img = Number(c?.img);
      if (!/^[a-z0-9]{1,20}$/i.test(sig) || seenSigs.has(sig) || !Number.isInteger(img) || img < 0 || img >= images.length) {
        return json({ error: 'ساختار اجزای تحلیل نامعتبر است' }, 400);
      }
      seenSigs.add(sig);
      cands.push({ sig, files: clampInt(c?.files, 0, 10000, 0), shapes: clampInt(c?.shapes, 0, 100000, 0), w: clampInt(c?.w, 0, 4096, 0), h: clampInt(c?.h, 0, 4096, 0), fill: str(c?.fill, 30), img });
    }
    const summary = { frameImages: clampInt(b.summary?.frameImages, 0, 12, 0), candidates: cands };
    const clientHeavyMode = (await getSetting(env, 'local_processing_mode', '0')) === '1';
    const request = { brand: str(b.request?.brand, 80), logoText: str(b.request?.logoText, 30), hasLogoImage: !!b.request?.hasLogoImage, soldText: str(b.request?.soldText, 80), notes: str(b.request?.notes, 400), color_only: colorOnly, processing_mode: clientHeavyMode ? 'client_heavy' : 'legacy' };
    // A client-generated cryptographically random ID lets the browser persist the original files
    // before reserving quota; the server still validates ownership on every later operation.
    const requestedId = String(b.id ?? '').trim().toLowerCase();
    if (requestedId && !/^[a-f0-9]{32}$/.test(requestedId)) {
      return json({ error: 'شناسه درخواست معتبر نیست؛ صفحه را تازه کن و دوباره تلاش کن', code: 'invalid_job_id' }, 400);
    }
    const id = requestedId || uid();
    const t = now();
    const maxPerDay = clampInt(await getSetting(env, 'max_jobs_per_day', '200'), 1, 100000, 200);
    const day = 'day:' + new Date().toISOString().slice(0, 10);
    const userJobKey = 'job:' + u.id;
    if (!(await rateLimit(env, userJobKey, 30, 3600))) return json({ error: 'تعداد پک‌های جدید در ساعت به سقف رسیده است' }, 429);
    if (!(await rateLimit(env, day, maxPerDay, 86400))) {
      await rlRefund(env, userJobKey);
      return json({ error: 'سقف روزانه‌ی سایت پر شده؛ فردا دوباره امتحان کن' }, 429);
    }
    // One atomic INSERT checks enabled/time/quota against the current row, not a stale auth snapshot.
    let r;
    try {
      r = await env.DB.prepare(`INSERT INTO jobs (id,status,progress,request,summary,images,created_at,updated_at,user_id,counted)
        SELECT ?,?,?,?,?,?,?,?,?,0 WHERE EXISTS (
          SELECT 1 FROM users u WHERE u.id=? AND u.enabled=1 AND u.expires_at>?
          AND u.packs_used + (SELECT COUNT(*) FROM jobs j WHERE j.user_id=u.id AND j.counted=0 AND j.status IN ${RESERVING}) < u.pack_limit
          AND (SELECT COUNT(*) FROM jobs j2 WHERE j2.user_id=u.id) < 100
        )`)
        .bind(id, 'queued', 'queued', JSON.stringify(request), JSON.stringify(summary), JSON.stringify(images), t, t, u.id, u.id, t).run();
    } catch (e) {
      await rlRefund(env, userJobKey); await rlRefund(env, day);
      if (/UNIQUE|constraint/i.test(String(e.message))) return json({ error: 'شناسه کار تکراری است؛ دوباره تلاش کن', code: 'duplicate' }, 409);
      throw e;
    }
    if (!r.meta?.changes) {
      await rlRefund(env, userJobKey); await rlRefund(env, day);
      const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(u.id).first();
      const status = fresh ? userStatus(fresh, now()) : 'disabled';
      if (status === 'active' && Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM jobs WHERE user_id=?').bind(u.id).first())?.n || 0) >= 100) {
        return json({ error: 'تعداد کارهای ذخیره‌شده‌ی حساب به سقف رسیده است؛ کارهای قدیمی را حذف کن یا تا پاک‌شدن خودکار (۲۴ ساعت) صبر کن.', code: 'too_many_jobs' }, 429);
      }
      return json({ error: STATUS_MSG[status] || STATUS_MSG.exhausted, code: status === 'active' ? 'exhausted' : status }, 403);
    }
    let queuePending = false;
    try { await env.QUEUE.send({ id }); }
    catch (e) {
      queuePending = true;
      console.error('queue send deferred; cron will recover job:', String(e?.message || e));
      await env.DB.prepare("UPDATE jobs SET updated_at=? WHERE id=? AND status='queued'").bind(t - 601, id).run();
    }
    return json({ id, created_at: t, expires_at: t + 86400, queue_pending: queuePending });
  }
  // Count a pack only after the browser has built and stored the final ZIP.
  // A random per-request token makes the two-statement D1 batch idempotent under retries/races.
  const completeMatch = /^\/api\/jobs\/([a-f0-9]{32})\/complete$/.exec(path);
  if (completeMatch && m === 'POST') {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const id = completeMatch[1];
    const job = await env.DB.prepare('SELECT id,status,counted,created_at FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
    if (!job) return json({ error: 'رکورد این کار در سرور پیدا نشد؛ شناسه مرورگر و سرور را بررسی کن', code: 'not_found' }, 404);
    if (jobExpired(job.created_at)) {
      await env.DB.prepare(`DELETE FROM jobs WHERE id=? AND user_id=? AND ${JOB_CREATED_SECONDS_SQL}<=?`).bind(id, u.id, now() - 86400).run();
      return json({ error: 'مهلت نگهداری این کار تمام شده است (۲۴ ساعت)', code: 'expired' }, 410);
    }
    if (job.counted) return json({ ok: true, already_counted: true });
    if (job.status !== 'plan_ready') return json({ error: 'تحلیل پک هنوز آماده نیست', code: 'not_ready' }, 409);
    const token = uid(), t = now();
    const batchResult = await env.DB.batch([
      env.DB.prepare("UPDATE jobs SET counted=1, counted_token=?, updated_at=? WHERE id=? AND user_id=? AND status='plan_ready' AND counted=0")
        .bind(token, t, id, u.id),
      env.DB.prepare("UPDATE users SET packs_used=packs_used+1, last_used=? WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND user_id=? AND counted=1 AND counted_token=?)")
        .bind(t, u.id, id, u.id, token),
    ]);
    if (Number(batchResult?.[1]?.meta?.changes || 0) > 0) return json({ ok: true, already_counted: false });
    const fresh = await env.DB.prepare('SELECT counted,counted_token FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
    if (!fresh?.counted) return json({ error: 'ثبت تکمیل پک انجام نشد؛ دوباره تلاش کن', code: 'complete_failed' }, 409);
    return json({ ok: true, already_counted: true });
  }

  let mm = /^\/api\/jobs\/([a-f0-9]{32})(\/retry)?$/.exec(path);
  if (mm) {
    const u = await getUser(req, env);
    if (!u) return AUTH_ERR();
    const id = mm[1], sub = mm[2];
    const j = await env.DB.prepare('SELECT id,status,progress,plan,error,attempts,created_at,updated_at,counted FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
    if (!j) return json({ error: 'رکورد این کار در سرور پیدا نشد؛ شناسه مرورگر و سرور را بررسی کن', code: 'not_found' }, 404);
    if (jobExpired(j.created_at)) {
      await env.DB.prepare(`DELETE FROM jobs WHERE id=? AND user_id=? AND ${JOB_CREATED_SECONDS_SQL}<=?`).bind(id, u.id, now() - 86400).run();
      return json({ error: 'مهلت نگهداری این کار تمام شده است (۲۴ ساعت)', code: 'expired' }, 410);
    }
    if (!sub && m === 'GET') return json({ ...j, plan: j.plan ? JSON.parse(j.plan) : null });
    if (!sub && m === 'DELETE') {
      // Re-check status inside the DELETE itself to close the race with Queue/Cron transitions.
      const del = await env.DB.prepare("DELETE FROM jobs WHERE id=? AND user_id=? AND status NOT IN ('queued','analyzing')").bind(id, u.id).run();
      if (!del.meta?.changes) {
        const fresh = await env.DB.prepare('SELECT status FROM jobs WHERE id=? AND user_id=?').bind(id, u.id).first();
        if (!fresh) return json({ ok: true, already_deleted: true });
        return json({ error: 'کار در حال تحلیل است؛ بعد از پایان می‌توانی حذفش کنی', code: 'busy' }, 409);
      }
      return json({ ok: true });
    }
    if (sub && m === 'POST') {
      if (!(await rateLimit(env, 'retry:' + u.id, 30, 3600))) return json({ error: 'تعداد درخواست زیاد است؛ کمی بعد امتحان کن' }, 429);
      if (!['failed', 'waiting_keys'].includes(j.status)) return json({ ok: true });   // finished or already running
      const st = userStatus(u, now());
      if (st !== 'active') return json({ error: STATUS_MSG[st], code: st }, 403);
      let r;
      if (j.status === 'failed') {
        r = await env.DB.prepare(`UPDATE jobs SET status='queued', progress='queued', error=NULL, updated_at=? WHERE id=? AND user_id=? AND status='failed'
          AND EXISTS (SELECT 1 FROM users u WHERE u.id=? AND u.enabled=1 AND u.expires_at>?)
          AND (SELECT packs_used FROM users WHERE id=?) + (SELECT COUNT(*) FROM jobs WHERE user_id=? AND counted=0 AND status IN ${RESERVING}) < (SELECT pack_limit FROM users WHERE id=?)`)
          .bind(now(), id, u.id, u.id, now(), u.id, u.id, u.id).run();
        if (!r.meta?.changes) return json({ error: STATUS_MSG.exhausted, code: 'exhausted' }, 403);
      } else {
        r = await env.DB.prepare("UPDATE jobs SET status='queued', progress='queued', error=NULL, updated_at=? WHERE id=? AND user_id=? AND status='waiting_keys' AND EXISTS (SELECT 1 FROM users WHERE id=? AND enabled=1 AND expires_at>?)")
          .bind(now(), id, u.id, u.id, now()).run();
        if (!r.meta?.changes) return json({ ok: true, already_running: true });
      }
      try { await env.QUEUE.send({ id }); }
      catch (e) {
        console.error('retry queue send deferred:', String(e?.message || e));
        await env.DB.prepare("UPDATE jobs SET updated_at=? WHERE id=? AND status='queued'").bind(now() - 601, id).run();
      }
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  }

  // ---- admin ----
  // Optional Cloudflare Access gate (fails closed once configured). Applies to EVERY admin API route, login included.
  if (path.startsWith('/api/admin/') && !(await accessAllows(req, env))) {
    await secEvent(env, req, 'admin_access_denied', '', path);
    return json({ error: 'forbidden' }, 403);
  }
  if (path === '/api/admin/login' && m === 'POST') {
    // Per-IP limit plus a global ceiling (distributed guessing); both are returned only after a correct password.
    const kIp = 'alf:' + ip(req), kAll = 'alf:all';
    const limited = async () => { await secEvent(env, req, 'admin_login_rate_limited'); return json({ error: 'too many attempts' }, 429); };
    if ((await rlHit(env, kIp, 900)) > 8) return limited();
    if ((await rlHit(env, kAll, 3600)) > 100) return limited();
    const b = await readJson(req, 2000).catch(() => ({}));
    if (!(await secretEq(String(b.password || ''), env.ADMIN_PASSWORD))) { await secEvent(env, req, 'admin_login_failed'); return json({ error: 'wrong password' }, 401); }
    await rlRefund(env, kIp); await rlRefund(env, kAll);
    await revokeSessionCookie(req, env, ADM_COOKIE);   // fixation defence
    const token = await createSession(env, 'admin', await adminOwner(env), ADMIN_SESSION_SEC, 5);
    await secEvent(env, req, 'admin_login_ok');
    return json({ ok: true }, 200, { 'set-cookie': setCookie(ADM_COOKIE, token, ADMIN_SESSION_SEC) });
  }
  if (path.startsWith('/api/admin/')) {
    if (!(await isAdmin(req, env))) { if (m !== 'GET') await secEvent(env, req, 'admin_api_unauthorized', '', `${m} ${path}`); return json({ error: 'unauthorized' }, 401); }
    if (path === '/api/admin/logout' && m === 'POST') {
      await revokeSessionCookie(req, env, ADM_COOKIE);
      return json({ ok: true }, 200, { 'set-cookie': setCookie(ADM_COOKIE, '', 0) });
    }
    // -- security log + session revocation + key re-encryption --
    if (path === '/api/admin/security-events' && m === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 1, 500, 100);
      const { results } = await env.DB.prepare('SELECT id,ts,type,actor,ip_tag,detail FROM security_events ORDER BY id DESC LIMIT ?').bind(limit).all();
      return json({ now: now(), events: results || [] });
    }
    if (path === '/api/admin/sessions/revoke' && m === 'POST') {
      const b = await readJson(req, 500);
      const scope = String(b.scope || '');
      if (!['users', 'admin', 'all'].includes(scope)) return json({ error: 'scope must be users|admin|all' }, 400);
      const del = async (kind) => Number((await env.DB.prepare('DELETE FROM sessions WHERE kind=?').bind(kind).run()).meta?.changes || 0);
      const out = { users: 0, admin: 0 };
      if (scope === 'users' || scope === 'all') out.users = await del('user');
      if (scope === 'admin' || scope === 'all') out.admin = await del('admin');
      await secEvent(env, req, 'sessions_revoked', 'admin', `scope=${scope} users=${out.users} admin=${out.admin}`);
      return json({ ok: true, revoked: out });
    }
    if (path === '/api/admin/crypto/reencrypt' && m === 'POST') {
      // Explicit, manual, non-destructive migration: every stored secret is decrypted (current key, else ENC_KEY_PREVIOUS),
      // re-encrypted in the v2 format under the CURRENT key, verified by a decrypt round-trip and swapped in only if the row
      // is unchanged meanwhile. A row that cannot be decrypted is reported and left exactly as it is.
      const report = { keys: { ok: 0, failed: 0 }, bot_token: 'none', pack_jobs: { ok: 0, failed: 0 } };
      const swap = async (oldCipher, purpose) => {
        const plain = await decrypt(env, oldCipher, purpose);
        const next = await encrypt(env, plain, purpose, true);
        if ((await decrypt(env, next, purpose)) !== plain) throw new Error('round-trip mismatch');
        return next;
      };
      const { results: keyRows } = await env.DB.prepare('SELECT id,key_enc FROM keys').all();
      for (const row of keyRows || []) {
        try { const next = await swap(row.key_enc, 'api-key'); const r = await env.DB.prepare('UPDATE keys SET key_enc=? WHERE id=? AND key_enc=?').bind(next, row.id, row.key_enc).run(); r.meta?.changes ? report.keys.ok++ : report.keys.failed++; }
        catch { report.keys.failed++; }
      }
      const botEnc = String(await getSetting(env, 'telegram_pack_bot_token_enc', '')).trim();
      if (botEnc) {
        try { const next = await swap(botEnc, 'bot-token'); const r = await env.DB.prepare("UPDATE settings SET v=? WHERE k='telegram_pack_bot_token_enc' AND v=?").bind(next, botEnc).run(); report.bot_token = r.meta?.changes ? 'ok' : 'failed'; }
        catch { report.bot_token = 'failed'; }
      }
      const { results: packRows } = await env.DB.prepare("SELECT id,token_enc FROM tg_pack_jobs WHERE status NOT IN ('failed','finalized')").all();
      for (const row of packRows || []) {
        try { const next = await swap(row.token_enc, 'bot-token'); const r = await env.DB.prepare('UPDATE tg_pack_jobs SET token_enc=? WHERE id=? AND token_enc=?').bind(next, row.id, row.token_enc).run(); r.meta?.changes ? report.pack_jobs.ok++ : report.pack_jobs.failed++; }
        catch { report.pack_jobs.failed++; }
      }
      await secEvent(env, req, 'crypto_reencrypt', 'admin', JSON.stringify(report));
      return json({ ok: true, report });
    }

    // -- settings --
    if (path === '/api/admin/settings' && m === 'GET') {
      const local = await packBotLocalState(env);
      let telegramPackBotStatus = local.status === 'ready' ? 'connected' : local.status;
      let verifiedUsername = '';
      let detail = null;
      if (local.status === 'ready') {
        try {
          const info = await tgPackCall(env, local.token, 'getMe');
          if (!info?.is_bot || !BOT_USERNAME_RE.test(info.username || '')) {
            telegramPackBotStatus = 'token_invalid';
          } else {
            verifiedUsername = info.username;
            if (local.username !== verifiedUsername) {
              await env.DB.prepare("INSERT OR REPLACE INTO settings (k,v) VALUES ('telegram_pack_bot_username',?)").bind(verifiedUsername).run();
            }
          }
        } catch (e) {
          detail = { error_code: e?.telegramCode || null, description: String(e?.message || '').slice(0, 200) };
          telegramPackBotStatus = e?.network ? 'telegram_network_error'
            : (e?.telegramCode === 401 || e?.telegramCode === 404) ? 'telegram_401_token_revoked'
            : 'telegram_error';
        }
      }
      const pi = await publicInfo(env);
      return json({ build_id: BUILD_ID, max_jobs_per_day: Number(await getSetting(env, 'max_jobs_per_day', '200')), telegram_id: await getSetting(env, 'telegram_id', ''), telegram_link: await getSetting(env, 'telegram_link', ''), training_url: pi.training_url, effective_link: pi.telegram_link, local_processing_mode: (await getSetting(env, 'local_processing_mode', '0')) === '1', telegram_pack_bot_username: verifiedUsername || pi.telegram_pack_bot || '', telegram_pack_bot_configured: telegramPackBotStatus === 'connected', telegram_pack_bot_status: telegramPackBotStatus, telegram_pack_bot_detail: detail });
    }
    if (path === '/api/admin/settings' && m === 'POST') {
      const b = await readJson(req, 3000);
      const put = (k, v) => env.DB.prepare('INSERT OR REPLACE INTO settings (k,v) VALUES (?,?)').bind(k, v);
      const stmts = [];
      if (b.max_jobs_per_day !== undefined) stmts.push(put('max_jobs_per_day', String(clampInt(b.max_jobs_per_day, 1, 100000, 200))));
      if (b.telegram_pack_bot_token !== undefined) {
        const botToken = str(b.telegram_pack_bot_token, 200).trim().replace(/^bot(?=\d)/i, '');
        if (!isTelegramBotTokenFormat(botToken)) return json({ error: 'فرمت توکن ربات معتبر نیست.' }, 400);
        if (!env.ENC_KEY) return json({ error: 'Secret با نام ENC_KEY در تنظیمات Worker ثبت نشده است؛ ابتدا آن را تنظیم کن.' }, 503);
        let botInfo;
        try { botInfo = await tgPackCall(env, botToken, 'getMe'); }
        catch (e) { return json({ error: 'اعتبارسنجی توکن ناموفق بود؛ اتصال تلگرام و توکن را بررسی کن.' }, 400); }
        if (!botInfo?.is_bot || !/^[A-Za-z0-9_]{5,32}$/.test(botInfo.username || '')) return json({ error: 'این توکن متعلق به ربات معتبر نیست.' }, 400);
        try {
          const encrypted = await encrypt(env, botToken, 'bot-token');
          // Verify the encryption round-trip before persisting anything.
          if ((await decrypt(env, encrypted, 'bot-token')) !== botToken) throw new Error('encryption verification failed');
          stmts.push(put('telegram_pack_bot_token_enc', encrypted));
          stmts.push(put('telegram_pack_bot_username', botInfo.username));
        } catch {
          return json({ error: 'رمزگذاری توکن انجام نشد؛ مقدار ENC_KEY را در Cloudflare بررسی کن.' }, 503);
        }
      }
      if (b.telegram_id !== undefined) {
        let id = str(b.telegram_id, 64).trim();
        if (/^[A-Za-z0-9_]{4,32}$/.test(id)) id = '@' + id;
        stmts.push(put('telegram_id', id));
      }
      if (b.telegram_link !== undefined) {
        const link = str(b.telegram_link, 300).trim();
        if (link && !isTelegramLink(link)) return json({ error: 'لینک باید یک آدرس معتبر تلگرام باشد؛ مانند https://t.me/username یا tg://resolve?domain=username' }, 400);
        stmts.push(put('telegram_link', link));
      }
      if (b.local_processing_mode !== undefined) {
        if (typeof b.local_processing_mode !== 'boolean') return json({ error: 'وضعیت پردازش محلی باید روشن یا خاموش باشد.' }, 400);
        stmts.push(put('local_processing_mode', b.local_processing_mode ? '1' : '0'));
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
      if (stmts.length) {
        try { await env.DB.batch(stmts); }
        catch { return json({ error: 'نوشتن در دیتابیس ناموفق بود؛ دوباره تلاش کن.', reason: 'db_write_failed', build_id: BUILD_ID }, 500); }
      }
      await secEvent(env, req, 'admin_settings_changed', 'admin', `fields=${Object.keys(b).filter((k) => !/token/i.test(k)).join(',')}${b.telegram_pack_bot_token !== undefined ? ',bot_token_replaced' : ''}`);
      const savedPublicInfo = await publicInfo(env);
      if (b.telegram_pack_bot_token !== undefined) {
        // Verify directly against D1 (not via publicInfo): the stored token must decrypt to
        // exactly the submitted token and the stored username must equal getMe's username.
        const saved = await packBotLocalState(env);
        const submitted = str(b.telegram_pack_bot_token, 200).trim().replace(/^bot(?=\d)/i, '');
        let reason = '';
        if (saved.status !== 'ready') reason = saved.status === 'not_configured' ? 'token_not_in_db' : saved.status;
        else if (saved.token !== submitted) reason = 'stored_token_differs';
        if (reason) return json({ error: 'توکن اعتبارسنجی شد اما تنظیمات ربات در دیتابیس تأیید نشد؛ دوباره ذخیره کن.', reason, build_id: BUILD_ID }, 500);
      }
      return json({ ok: true, ...savedPublicInfo, local_processing_mode: (await getSetting(env, 'local_processing_mode', '0')) === '1' });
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
      await secEvent(env, req, 'admin_user_created', 'admin', `user=${name}`);
      return json({ ok: true, id, username: name, password });
    }
    mm = /^\/api\/admin\/users\/([a-f0-9]{32})(\/renew|\/revoke)?$/.exec(path);
    if (mm) {
      const id = mm[1];
      const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
      if (!u) return json({ error: 'not found' }, 404);
      if (mm[2] === '/revoke' && m === 'POST') {
        const r = await revokeUserSessions(env, id);
        await secEvent(env, req, 'user_sessions_revoked', 'admin', `user=${u.username}`);
        return json({ ok: true, revoked: Number(r.meta?.changes || 0) });
      }
      if (mm[2] === '/renew' && m === 'POST') {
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
        if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return json({ error: 'وضعیت حساب باید روشن یا خاموش باشد' }, 400); set('enabled', b.enabled ? 1 : 0); }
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
        // A password change or a disabled account must end every existing session right now.
        if (password !== null || b.enabled === false) await revokeUserSessions(env, id);
        if (sets.length) await secEvent(env, req, 'admin_user_updated', 'admin', `user=${u.username} fields=${sets.map((x) => x.split('=')[0]).filter((f) => f !== 'pass_hash').join(',')}${password !== null ? ',password_reset' : ''}`);
        const fresh = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first();
        return json({ ok: true, password, user: userView(fresh, now(), await inProgressOf(env, id)) });
      }
      if (m === 'DELETE') {
        await env.DB.batch([
          env.DB.prepare('DELETE FROM jobs WHERE user_id=?').bind(id),
          env.DB.prepare('DELETE FROM user_colors WHERE user_id=?').bind(id),
          env.DB.prepare("DELETE FROM sessions WHERE kind='user' AND user_id=?").bind(id),
          env.DB.prepare('DELETE FROM tg_pack_files WHERE user_id=?').bind(id),
          env.DB.prepare('DELETE FROM tg_pack_jobs WHERE user_id=?').bind(id),
          env.DB.prepare('DELETE FROM rl WHERE k IN (?,?,?)').bind('job:' + id, 'savecolor:' + id, 'ulf:u:' + u.username),
          env.DB.prepare('DELETE FROM users WHERE id=?').bind(id),
        ]);
        await secEvent(env, req, 'admin_user_deleted', 'admin', `user=${u.username}`);
        return json({ ok: true });
      }
    }

    // -- API connections --
    if (path === '/api/admin/keys' && m === 'GET') {
      const { results } = await env.DB.prepare('SELECT id,label,provider,model,base_url,endpoint_path,key_tail,priority,enabled,cooldown_until,timeout_ms,retry_count,json_mode,ok,fail,last_error,last_used FROM keys ORDER BY priority ASC, created_at ASC').all();
      return json({ keys: results, key_reveal_version: 3, now: now(), max_jobs_per_day: Number(await getSetting(env, 'max_jobs_per_day', '200')) });
    }
    if (path === '/api/admin/keys' && m === 'POST') {
      const b = await readJson(req, 7000);
      if (!ADAPTERS[b.provider]) return json({ error: 'نوع سرویس پشتیبانی نمی‌شود؛ Anthropic، OpenAI، OpenAI Compatible یا Gemini را انتخاب کن.' }, 400);
      if (typeof b.key !== 'string' || !b.key.trim() || typeof b.model !== 'string' || !b.model.trim()) return json({ error: 'کلید API و شناسه مدل الزامی است.' }, 400);
      if (b.key.length > 500) return json({ error: 'کلید API بیش از حد طولانی است.' }, 400);
      if (b.priority !== undefined && (!Number.isInteger(Number(b.priority)) || Number(b.priority) < 1 || Number(b.priority) > 1000)) return json({ error: 'اولویت باید عددی بین ۱ تا ۱۰۰۰ باشد.' }, 400);
      if (!okBase(b.base_url)) return json({ error: 'آدرس پایه باید HTTPS عمومی و معتبر باشد.' }, 400);
      if (!okEndpointPath(b.endpoint_path)) return json({ error: 'مسیر API معتبر نیست؛ فقط مسیر نسبی مانند /v1/chat/completions وارد کن.' }, 400);
      if (b.provider === 'openai-compatible' && !String(b.base_url || '').trim()) return json({ error: 'برای OpenAI Compatible واردکردن Base URL الزامی است.' }, 400);
      const timeout = b.timeout_ms === undefined ? 120000 : Number(b.timeout_ms);
      const retries = b.retry_count === undefined ? 1 : Number(b.retry_count);
      if (!Number.isInteger(timeout) || timeout < 10000 || timeout > 180000) return json({ error: 'Timeout باید بین ۱۰ تا ۱۸۰ ثانیه باشد.' }, 400);
      if (!Number.isInteger(retries) || retries < 0 || retries > 3) return json({ error: 'تعداد تلاش مجدد باید بین صفر تا ۳ باشد.' }, 400);
      if (b.json_mode !== undefined && typeof b.json_mode !== 'boolean') return json({ error: 'وضعیت JSON Mode معتبر نیست.' }, 400);
      const id = uid();
      const secret = String(b.key).trim();
      await env.DB.prepare('INSERT INTO keys (id,label,provider,model,base_url,endpoint_path,key_enc,key_tail,priority,enabled,timeout_ms,retry_count,json_mode,created_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?)')
        .bind(id, str(b.label || b.provider, 60), b.provider, str(b.model, 120), str(b.base_url, 200), str(b.endpoint_path || '', 180), await encrypt(env, secret, 'api-key'), secret.slice(-4), (b.priority === undefined ? 10 : Number(b.priority)), timeout, retries, b.json_mode === false ? 0 : 1, now()).run();
      await secEvent(env, req, 'admin_key_added', 'admin', `provider=${b.provider} label=${str(b.label || b.provider, 60)}`);
      return json({ id });
    }
    // Deliberate exception to masked listings: one key, recent password proof, same-origin POST.
    const reveal = /^\/api\/admin\/keys\/([A-Za-z0-9_-]{1,256})\/reveal$/.exec(path);
    if ((path === '/api/admin/keys/reveal' || reveal) && m === 'POST') {
      // V3 takes the exact stored ID in JSON, independent of legacy ID formats.
      const b = await readJson(req, 4000);
      const id = reveal ? reveal[1] : b.id;
      if (typeof id !== 'string' || !id.length || id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) return json({ error: 'شناسه اتصال معتبر نیست.', code: 'invalid_key_id' }, 400);
      const limits = ['keyreveal:ip:' + ip(req), 'keyreveal:all'];
      if (await rlHit(env, limits[0], 900) > 8 || await rlHit(env, limits[1], 900) > 30)
        return json({ error: 'تعداد درخواست زیاد است؛ بعداً تلاش کن.' }, 429);
      if (typeof b.password !== 'string' || !(await secretEq(b.password, env.ADMIN_PASSWORD))) {
        await secEvent(env, req, 'admin_key_reveal_denied', 'admin', `id=${id}`);
        return json({ error: 'رمز مدیریت اشتباه است.' }, 403);
      }
      // Successful password checks do not consume the failed-attempt budget.
      for (const limit of limits) await rlRefund(env, limit);
      if (!(await rateLimit(env, 'keyreveal:success', 60, 900))) return json({ error: 'تعداد نمایش کلید زیاد است.' }, 429);
      const row = await env.DB.prepare('SELECT * FROM keys WHERE id=?').bind(id).first();
      if (!row) return json({ error: 'اتصال پیدا نشد؛ فهرست APIها را دوباره بارگذاری کن.', code: 'key_not_found' }, 404);
      let key;
      try { key = await decrypt(env, row.key_enc, 'api-key'); }
      catch { return json({ error: 'رمزگشایی ناموفق بود؛ ENC_KEY قبلی را بررسی کن.', code: 'key_decrypt_failed' }, 503); }
      await secEvent(env, req, 'admin_key_revealed', 'admin', `id=${id}`);
      return json({ key }, 200, { 'cache-control': 'private, no-store', 'pragma': 'no-cache' });
    }
    mm = /^\/api\/admin\/keys\/([A-Za-z0-9_-]{1,256})(\/test)?$/.exec(path);
    if (mm) {
      const id = mm[1];
      if (mm[2] && m === 'POST') {
        const row = await env.DB.prepare('SELECT * FROM keys WHERE id=?').bind(id).first();
        if (!row) return json({ error: 'اتصال پیدا نشد.' }, 404);
        if (!(await rateLimit(env, 'keytest:' + id, 8, 900))) return json({ error: 'تعداد تست اتصال زیاد است؛ بعداً دوباره امتحان کن.' }, 429);
        const testTimeout = Number(row.timeout_ms || 30000);
        const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), Number.isFinite(testTimeout) ? Math.max(10000, Math.min(30000, testTimeout)) : 30000);
        let key = '';
        try {
          if (!ADAPTERS[row.provider] || !okBase(row.base_url) || !okEndpointPath(row.endpoint_path)) throw new Error('تنظیمات سرویس معتبر نیست.');
          key = await decrypt(env, row.key_enc, 'api-key');
          const out = await ADAPTERS[row.provider]({ key, model: row.model, base_url: row.base_url, endpoint_path: row.endpoint_path, json_mode: row.json_mode !== 0, signal: ctrl.signal }, { system: 'Reply with the JSON {"ok":true} only.', text: 'ping', images: [] });
          await env.DB.prepare("UPDATE keys SET cooldown_until=0, fails_in_row=0, last_error='', last_used=? WHERE id=?").bind(now(), id).run();
          return json({ ok: true, reply: redact(env, out.slice(0, 80), [key]) });
        } catch (e) {
          const message = e?.name === 'AbortError' ? 'زمان تست اتصال تمام شد.' : redact(env, String(e.message)).slice(0, 300);
          await env.DB.prepare('UPDATE keys SET last_error=?, last_used=? WHERE id=?').bind(message, now(), id).run();
          return json({ ok: false, error: message });
        } finally { clearTimeout(timer); }
      }
      if (m === 'PUT') {
        const b = await readJson(req, 7000);
        const current = await env.DB.prepare('SELECT * FROM keys WHERE id=?').bind(id).first();
        if (!current) return json({ error: 'اتصال پیدا نشد.' }, 404);
        if (b.provider !== undefined && !ADAPTERS[b.provider]) return json({ error: 'نوع سرویس پشتیبانی نمی‌شود.' }, 400);
        if (b.base_url !== undefined && !okBase(b.base_url)) return json({ error: 'آدرس پایه باید یک نشانی HTTPS عمومی و معتبر باشد.' }, 400);
        if (b.endpoint_path !== undefined && !okEndpointPath(b.endpoint_path)) return json({ error: 'مسیر API معتبر نیست.' }, 400);
        if (b.key !== undefined && typeof b.key !== 'string') return json({ error: 'کلید API باید متن باشد.' }, 400);
        if (typeof b.key === 'string' && b.key.length > 500) return json({ error: 'کلید API بیش از حد طولانی است.' }, 400);
        if (typeof b.key === 'string' && b.key !== '' && !b.key.trim()) return json({ error: 'کلید API نمی‌تواند فقط فاصله باشد.' }, 400);
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return json({ error: 'وضعیت اتصال باید روشن یا خاموش باشد.' }, 400);
        if (b.json_mode !== undefined && typeof b.json_mode !== 'boolean') return json({ error: 'وضعیت JSON Mode معتبر نیست.' }, 400);
        if (b.priority !== undefined && (!Number.isInteger(Number(b.priority)) || Number(b.priority) < 1 || Number(b.priority) > 1000)) return json({ error: 'اولویت باید عددی بین ۱ تا ۱۰۰۰ باشد.' }, 400);
        if (b.model !== undefined && (typeof b.model !== 'string' || !b.model.trim() || b.model.length > 120)) return json({ error: 'شناسه مدل معتبر نیست.' }, 400);
        if (b.timeout_ms !== undefined && (!Number.isInteger(Number(b.timeout_ms)) || Number(b.timeout_ms) < 10000 || Number(b.timeout_ms) > 180000)) return json({ error: 'Timeout باید بین ۱۰ تا ۱۸۰ ثانیه باشد.' }, 400);
        if (b.retry_count !== undefined && (!Number.isInteger(Number(b.retry_count)) || Number(b.retry_count) < 0 || Number(b.retry_count) > 3)) return json({ error: 'تعداد تلاش مجدد باید بین صفر تا ۳ باشد.' }, 400);
        const finalProvider = b.provider ?? current.provider;
        const finalBase = b.base_url ?? current.base_url;
        if (finalProvider === 'openai-compatible' && !String(finalBase || '').trim()) return json({ error: 'برای OpenAI Compatible واردکردن Base URL الزامی است.' }, 400);
        const sets = [], vals = [];
        const fields = [
          ['label', b.label, 60], ['provider', b.provider, 40], ['model', b.model, 120],
          ['base_url', b.base_url, 200], ['endpoint_path', b.endpoint_path, 180],
          ['priority', b.priority === undefined ? undefined : Number(b.priority)],
          ['enabled', b.enabled === undefined ? undefined : (b.enabled ? 1 : 0)],
          ['timeout_ms', b.timeout_ms === undefined ? undefined : Number(b.timeout_ms)],
          ['retry_count', b.retry_count === undefined ? undefined : Number(b.retry_count)],
          ['json_mode', b.json_mode === undefined ? undefined : (b.json_mode ? 1 : 0)],
        ];
        for (const [f, v, max] of fields) {
          if (v !== undefined) { sets.push(f + '=?'); vals.push(typeof v === 'number' ? v : str(v, max || 200)); }
        }
        if (typeof b.key === 'string' && b.key.trim()) { const secret = b.key.trim(); sets.push('key_enc=?', 'key_tail=?', 'cooldown_until=0', 'fails_in_row=0'); vals.push(await encrypt(env, secret, 'api-key'), secret.slice(-4)); }
        if (sets.length) {
          sets.push('last_error=?'); vals.push('');
          vals.push(id);
          await env.DB.prepare(`UPDATE keys SET ${sets.join(',')} WHERE id=?`).bind(...vals).run();
        }
        await secEvent(env, req, 'admin_key_updated', 'admin', `provider=${finalProvider} id=${id}`);
        return json({ ok: true });
      }
      if (m === 'DELETE') {
        await env.DB.prepare('DELETE FROM keys WHERE id=?').bind(id).run();
        await secEvent(env, req, 'admin_key_deleted', 'admin', `id=${id}`);
        return json({ ok: true });
      }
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
  'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
export default {
  async fetch(req, env) {
    let res;
    try { res = await handle(req, env); }
    catch (e) {
      if (!e.status) console.error('server error:', redact(env, (e && e.stack) || e));
      res = json({ error: e.status ? e.message : 'server error' }, e.status || 500);
    }
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(SEC_HEADERS)) h.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
  async queue(batch, env) {
    await ensureSchema(env);
    for (const msg of batch.messages) {
      try { if (msg.body?.kind === 'tgpack') await processTelegramPack(env, msg.body.id); else await runJob(env, msg.body.id); msg.ack(); }
      catch (e) { console.log('job error', e.message); if (msg.body?.kind === 'tgpack') msg.retry({ delaySeconds: 5 }); else msg.retry(); }
    }
  },
  async scheduled(_evt, env) {
    await ensureSchema(env);
    const t = now();
    // retry jobs that were waiting for keys (also stuck 'queued'/'analyzing' > 10 min), only for enabled users
    const stale = t - 600, cutoff = t - 86400;
    const { results } = await env.DB.prepare(`SELECT id FROM jobs WHERE (status='waiting_keys' OR (status IN ('queued','analyzing') AND updated_at<?)) AND ${JOB_CREATED_SECONDS_SQL}>? AND user_id IN (SELECT id FROM users WHERE enabled=1 AND expires_at>?) LIMIT 20`).bind(stale, cutoff, t).all();
    for (const r of results) {
      const moved = await env.DB.prepare(`UPDATE jobs SET status='queued', updated_at=? WHERE id=? AND ${JOB_CREATED_SECONDS_SQL}>? AND (status='waiting_keys' OR (status IN ('queued','analyzing') AND updated_at<?))`)
        .bind(t, r.id, cutoff, stale).run();
      if (!moved.meta?.changes) continue;
      try { await env.QUEUE.send({ id: r.id }); }
      catch (e) {
        console.error('cron queue send failed; next cron will retry:', String(e?.message || e));
        await env.DB.prepare("UPDATE jobs SET updated_at=? WHERE id=? AND status='queued'").bind(t - 601, r.id).run();
      }
    }
    // Privacy/retention: remove each user's job metadata and AI plan after 24 hours.
    // The browser separately removes the original ZIP and generated output from IndexedDB.
    await env.DB.prepare(`DELETE FROM jobs WHERE ${JOB_CREATED_SECONDS_SQL}>0 AND ${JOB_CREATED_SECONDS_SQL}<=?`).bind(t - 86400).run();
    await env.DB.prepare('DELETE FROM rl WHERE reset_at<?').bind(t).run();
    await env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(t).run();
    await env.DB.prepare('DELETE FROM security_events WHERE ts<? OR id NOT IN (SELECT id FROM security_events ORDER BY id DESC LIMIT 20000)').bind(t - 90 * 86400).run();
    // Pack jobs that are still unfinished after 3 hours are failed and the user is told in Telegram.
    const { results: stuckPacks } = await env.DB.prepare("SELECT * FROM tg_pack_jobs WHERE status IN ('queued','processing') AND updated_at<? LIMIT 10").bind(t - 3 * 3600).all();
    for (const p of stuckPacks || []) {
      const msg = 'ساخت پک بیش از حد طول کشید و متوقف شد.';
      const r = await env.DB.prepare("UPDATE tg_pack_jobs SET status='failed',error=?,updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(msg, t, p.id).run();
      if (!r.meta?.changes) continue;
      try { await notifyPackFailed(env, await decrypt(env, p.token_enc, 'bot-token'), p, msg); } catch {}
    }
    // Recover an interrupted inline-button finalization. Only the owner's explicit callback
    // can put a job into finalizing; stale finalizations are completed safely here.
    const { results: staleFinalizing } = await env.DB.prepare("SELECT * FROM tg_pack_jobs WHERE status='finalizing' AND updated_at<? LIMIT 20").bind(t - 120).all();
    for (const p of staleFinalizing || []) {
      await env.DB.prepare("DELETE FROM tg_pack_files WHERE pack_id=? AND status='skipped'").bind(p.id).run();
      await env.DB.prepare("UPDATE tg_pack_jobs SET status='finalized',progress='پک نهایی شد؛ فایل‌های ردشده حذف شدند و جایگزینی بسته شد.',updated_at=? WHERE id=? AND status='finalizing'").bind(t, p.id).run();
    }
    // Retry link delivery if a Worker execution stopped after removing the old inline-button message.
    const { results: pendingFinalNotices } = await env.DB.prepare("SELECT * FROM tg_pack_jobs WHERE status='finalized' AND final_notice_sent=0 LIMIT 10").all();
    for (const p of pendingFinalNotices || []) {
      try { await sendFinalizedPackLink(env, await decrypt(env, p.token_enc, 'bot-token'), p); }
      catch (e) { console.log('final pack notice retry failed', String(e?.message || e).slice(0, 120)); }
    }
    // Requeue Telegram pack jobs that were interrupted by a Worker restart.
    const { results: stalePacks } = await env.DB.prepare("SELECT id FROM tg_pack_jobs WHERE status IN ('queued','processing') AND updated_at<? LIMIT 20").bind(t - 180).all();
    for (const p of stalePacks || []) {
      await env.DB.prepare("UPDATE tg_pack_jobs SET status='queued',updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(t, p.id).run();
      try { await env.QUEUE.send({ kind: 'tgpack', id: p.id }); } catch (e) { console.error('Telegram pack requeue failed', String(e?.message || e)); }
    }
    // Retention: a finished/failed pack job (and any file rows) is removed 24h after it FINISHED (updated_at),
    // not after it was created. Unfinished uploads expire 24h after creation; queued/processing jobs are never
    // deleted mid-run (hard cap: 7 days).
    const TG_GONE = "(status IN ('done','finalized','failed','needs_replacement') AND updated_at<?) OR (status='uploading' AND created_at<?) OR created_at<?";
    await env.DB.prepare(`DELETE FROM tg_pack_files WHERE pack_id IN (SELECT id FROM tg_pack_jobs WHERE ${TG_GONE})`).bind(t - 86400, t - 86400, t - 7 * 86400).run();
    await env.DB.prepare(`DELETE FROM tg_pack_jobs WHERE ${TG_GONE}`).bind(t - 86400, t - 86400, t - 7 * 86400).run();
    // Safety net: file bytes of a job that is already done are never kept.
    await env.DB.prepare("UPDATE tg_pack_files SET data=NULL WHERE data IS NOT NULL AND pack_id IN (SELECT id FROM tg_pack_jobs WHERE status='done')").run();
  },
};

// Exported only for the local Node test suite; it does not add a public HTTP route.
export { okBase, okEndpointPath, isTelegramBotTokenFormat, BUILD_ID };
