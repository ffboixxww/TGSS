// ENC_KEY rotation rehearsal on SYNTHETIC data (fake keys, in-memory D1). Not run against any real deployment.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './helpers/packer-harness.mjs';
const { call, env, sql, worker_, tg } = H;
const f0 = globalThis.fetch; const seen = [];
globalThis.fetch = async (u, i = {}) => { const h = new URL(String(u)).hostname; if (h === 'api.telegram.org') return f0(u, i); seen.push(new Headers(i.headers).get('authorization')); return new Response('{"choices":[{"message":{"content":"{}"}}]}'); };
const s = await H.setup();
const OLD = env.ENC_KEY, NEW = 'N'.repeat(30) + 'rotatedKEY-0001';
const run = async (e, path, { method = 'GET', body, cookie = s.admCookie, ip = '192.0.2.' + Math.floor(Math.random() * 200 + 10) } = {}) => {
  const r = await worker_.fetch(new Request('https://x.test' + path, { method, body: body && JSON.stringify(body), headers: { origin: 'https://x.test', 'content-type': 'application/json', cookie, 'cf-connecting-ip': ip } }), e);
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
test('rotation: old data stays readable, re-encryption is verified and non-destructive, passwords keep working', async () => {
  const k = await run(env, '/api/admin/keys', { method: 'POST', body: { provider: 'openai', model: 'm', key: 'sk-rot-1234567890ABCDEFGH', label: 'k' } });
  assert.equal(k.status, 200);
  const keyBefore = sql.prepare('SELECT key_enc FROM keys').get().key_enc;
  assert.equal(keyBefore.split('.').length, 2);
  const withPrev = { ...env, ENC_KEY: NEW, ENC_KEY_PREVIOUS: OLD };
  // only ENC_KEY changed and no previous: data is unreadable, and nothing is deleted or overwritten
  const noPrev = { ...env, ENC_KEY: NEW };
  assert.equal((await run(noPrev, '/api/admin/keys/' + k.j.id + '/test', { method: 'POST' })).j.ok, false);
  assert.equal(sql.prepare('SELECT key_enc FROM keys').get().key_enc, keyBefore, 'failed decrypt never rewrites data');
  // with ENC_KEY_PREVIOUS everything is readable again, and a user logs in with a hash made under the old key
  assert.equal((await run(withPrev, '/api/admin/keys/' + k.j.id + '/test', { method: 'POST' })).j.ok, true);
  const hashBefore = sql.prepare("SELECT pass_hash FROM users WHERE username='tester1'").get().pass_hash;
  const lg = await run(withPrev, '/api/auth/login', { method: 'POST', body: { username: 'tester1', password: 'password1234' }, cookie: '' });
  assert.equal(lg.status, 200);
  assert.notEqual(sql.prepare("SELECT pass_hash FROM users WHERE username='tester1'").get().pass_hash, hashBefore, 're-hashed under the new key');
  const rep = await run(withPrev, '/api/admin/crypto/reencrypt', { method: 'POST', body: {} });
  assert.deepEqual([rep.j.report.keys.ok, rep.j.report.keys.failed, rep.j.report.bot_token], [1, 0, 'ok']);
  assert.match(sql.prepare('SELECT key_enc FROM keys').get().key_enc, /^v2\./);
  // now the previous key can be removed
  seen.length = 0;
  assert.equal((await run(noPrev, '/api/admin/keys/' + k.j.id + '/test', { method: 'POST' })).j.ok, true);
  assert.deepEqual(seen, ['Bearer sk-rot-1234567890ABCDEFGH']);
  assert.equal((await run(noPrev, '/api/admin/settings')).j.telegram_pack_bot_status, 'connected');
  assert.equal((await run(noPrev, '/api/auth/login', { method: 'POST', body: { username: 'tester1', password: 'password1234' }, cookie: '' })).status, 200);
  void tg;
});
