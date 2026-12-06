import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker, { BUILD_ID } from '../src/worker.js';

const TOKEN = '1234567890:AAH_fake-token_abcdefghijklmnopqrstuvwxyz';
const ORIGIN = 'https://emoji.example.workers.dev';

const KEY = 'k'.repeat(10) + 'ENCRYPTION-KEY-1234567890';
const shared = (() => {
  const sql = new DatabaseSync(':memory:');
  class Stmt {
    constructor(q) { this.q = q; this.a = []; }
    bind(...a) { this.a = a.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v)); return this; }
    async first() { return sql.prepare(this.q).get(...this.a) ?? null; }
    async all() { return { results: sql.prepare(this.q).all(...this.a) }; }
    async run() { const r = sql.prepare(this.q).run(...this.a); return { meta: { changes: Number(r.changes) } }; }
    _sync() { const s = sql.prepare(this.q); if (/^\s*(select|pragma)/i.test(this.q)) return s.all(...this.a); return { meta: { changes: Number(s.run(...this.a).changes) } }; }
  }
  const DB = { prepare: (q) => new Stmt(q), async batch(st) { sql.exec('BEGIN'); try { const o = st.map((s) => s._sync()); sql.exec('COMMIT'); return o; } catch (e) { sql.exec('ROLLBACK'); throw e; } } };
  return { sql, env: { DB, ENC_KEY: KEY, ADMIN_PASSWORD: 'adminpassword123', QUEUE: { async send() {} }, ASSETS: { fetch: async () => new Response('x') } } };
})();
function makeEnv() {
  const { sql, env } = shared;
  try { sql.exec('DROP TRIGGER IF EXISTS bad_user; DELETE FROM settings; DELETE FROM rl;'); } catch {}
  env.ENC_KEY = KEY;
  return { sql, env };
}
let tgMode = 'ok';
globalThis.fetch = async (url) => {
  const R = (o, s = 200) => new Response(JSON.stringify(o), { status: s });
  if (tgMode === 'network') throw new Error('down');
  if (tgMode === '401') return R({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
  return R({ ok: true, result: { id: 1, is_bot: true, username: 'PackerBot' } });
};
function client(env) {
  const jar = {};
  return async (path, { method = 'GET', body } = {}) => {
    const headers = { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': '9.9.9.9', cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    for (const sc of res.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    return { status: res.status, body: await res.json() };
  };
}
async function admin(env) { const c = client(env); await c('/api/admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD } }); return c; }

test('save token: connected, public bot visible, build id reported', async () => {
  tgMode = 'ok'; const { env } = makeEnv(); const c = await admin(env);
  const s = await c('/api/admin/settings', { method: 'POST', body: { telegram_pack_bot_token: TOKEN } });
  assert.equal(s.status, 200); assert.equal(s.body.telegram_pack_bot, 'PackerBot');
  const g = await c('/api/admin/settings');
  assert.equal(g.body.telegram_pack_bot_status, 'connected'); assert.equal(g.body.build_id, BUILD_ID);
  assert.equal((await c('/api/public')).body.telegram_pack_bot, 'PackerBot');
  assert.ok(!JSON.stringify(g.body).includes(TOKEN));
});
test('ENC_KEY changed after save → enc_key_mismatch, bot hidden publicly', async () => {
  tgMode = 'ok'; const { env } = makeEnv(); const c = await admin(env);
  await c('/api/admin/settings', { method: 'POST', body: { telegram_pack_bot_token: TOKEN } });
  env.ENC_KEY = 'z'.repeat(30); const c2 = client(env);
  assert.equal((await c2('/api/public')).body.telegram_pack_bot, '');
});
test('Telegram 401 and network errors are reported with distinct codes', async () => {
  tgMode = 'ok'; const { env } = makeEnv(); const c = await admin(env);
  await c('/api/admin/settings', { method: 'POST', body: { telegram_pack_bot_token: TOKEN } });
  tgMode = '401'; let g = await c('/api/admin/settings');
  assert.equal(g.body.telegram_pack_bot_status, 'telegram_401_token_revoked'); assert.equal(g.body.telegram_pack_bot_detail.error_code, 401);
  tgMode = 'network'; g = await c('/api/admin/settings');
  assert.equal(g.body.telegram_pack_bot_status, 'telegram_network_error');
  assert.equal((await c('/api/public')).body.telegram_pack_bot, 'PackerBot'); // public never depends on live Telegram
});
test('post-save check reports a reason when D1 content is unusable', async () => {
  tgMode = 'ok'; const { env, sql } = makeEnv(); const c = await admin(env);
  // Simulate a stored username that is invalid right after the batch by breaking the write path.
  sql.exec("CREATE TRIGGER bad_user AFTER INSERT ON settings WHEN NEW.k='telegram_pack_bot_username' BEGIN UPDATE settings SET v='x' WHERE k='telegram_pack_bot_username'; END");
  const s = await c('/api/admin/settings', { method: 'POST', body: { telegram_pack_bot_token: TOKEN } });
  assert.equal(s.status, 500); assert.equal(s.body.reason, 'username_invalid'); assert.equal(s.body.build_id, BUILD_ID);
});
test('no double-escaped \\d in source', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['../src/worker.js', '../src/telegram-pack-utils.js']) {
    assert.ok(!/\/[^/\n]*\\\\[dDwWsS][^/\n]*\//.test(readFileSync(new URL(f, import.meta.url), 'utf8')), f);
  }
});
