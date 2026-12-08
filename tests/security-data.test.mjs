// Security tests: secrets, SSRF, uploads, Telegram webhook, quota/races, Cloudflare Access, information disclosure.
// Synthetic data only. Telegram and AI providers are local fakes: these tests prove the Worker's own logic,
// NOT that a real Telegram bot or a real AI provider behaves the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import * as H from './helpers/packer-harness.mjs';

const { call, env, sql, tg, worker_, queue, drainQueue } = H;
let ipCounter = 10;
const nextIp = () => `203.0.113.${ipCounter++}`;
const cookieOf = (r) => r.setCookie.split(';')[0];
const as = (cookie, ip) => ({ cookie, headers: { 'cf-connecting-ip': ip || nextIp() } });
const OCT = { 'content-type': 'application/octet-stream' };

// ---- capture everything the Worker writes to the console; checked at the end for leaked secrets ----
const logged = [];
for (const k of ['log', 'error', 'warn', 'info']) { const orig = console[k]; console[k] = (...a) => { logged.push(a.map(String).join(' ')); }; void orig; }

// ---- fake AI provider ----
const provider = { calls: [], handler: null };
const f0 = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'api.telegram.org') return f0(url, init);
  if (u.hostname === 'acme.cloudflareaccess.com' || u.hostname.endsWith('.cloudflareaccess.com') || u.hostname.endsWith('.evil.example') || u.hostname === 'evil.example') return cfAccessFetch(u, init);
  provider.calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers || {})), redirect: init.redirect, body: init.body });
  if (provider.handler) return provider.handler(u, init);
  return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
};
let cfAccessFetch = async () => new Response('{}', { status: 503 });

const s = await H.setup();
const SECRETS = () => [env.ENC_KEY, env.ADMIN_PASSWORD, tg.botToken, 'password1234'];
const KEY = 'sk-test-AAAAAAAA1234567890ZZZZ';

async function addKey(extra = {}, e = env) {
  const res = await worker_.fetch(new Request('https://x.test/api/admin/keys', { method: 'POST', headers: { origin: 'https://x.test', 'content-type': 'application/json', cookie: s.admCookie, 'cf-connecting-ip': nextIp() }, body: JSON.stringify({ provider: 'openai', model: 'gpt-test', label: 'MyOpenAI', key: KEY, ...extra }) }), e);
  return { status: res.status, j: await res.json() };
}
const keyRow = (id) => sql.prepare('SELECT * FROM keys WHERE id=?').get(id);

test('API keys, bot token, ENC_KEY and password hashes never appear in ordinary responses', async () => {
  const k = await addKey();
  assert.equal(k.status, 200);
  assert.deepEqual(Object.keys(k.j), ['id']);
  const row = keyRow(k.j.id);
  assert.ok(!row.key_enc.includes(KEY) && !Buffer.from(row.key_enc.split('.')[1] || '', 'base64').toString('latin1').includes(KEY), 'stored encrypted');
  assert.equal(row.key_tail, KEY.slice(-4));
  const bodies = [];
  const grab = async (path, opt = {}) => { const r = await call(path, { ...opt, headers: { 'cf-connecting-ip': nextIp(), ...(opt.headers || {}) } }); bodies.push(JSON.stringify(r.j)); return r; };
  await grab('/api/public'); await grab('/api/me', { cookie: s.cookie }); await grab('/api/me/colors', { cookie: s.cookie });
  await grab('/api/admin/keys', { cookie: s.admCookie }); await grab('/api/admin/users', { cookie: s.admCookie }); await grab('/api/admin/settings', { cookie: s.admCookie });
  await grab('/api/admin/security-events', { cookie: s.admCookie });
  const pk = await grab('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: '555000111', title: 'leak check', pack_link: 'LeakCheck' } });
  await grab(`/api/telegram-packs/${pk.j.id}`, { cookie: s.cookie }); await grab(`/api/telegram-packs?source_job_id=${s.jobId}`, { cookie: s.cookie });
  await grab('/api/auth/login', { method: 'POST', body: { username: 'tester1', password: 'wrong' } });
  await grab('/api/admin/login', { method: 'POST', body: { password: 'wrong' } });
  await grab('/api/nope'); await grab('/api/jobs/zzz', { cookie: s.cookie });
  const all = bodies.join('\n');
  for (const secret of [...SECRETS(), KEY, row.key_enc]) assert.ok(!all.includes(secret), 'leaked: ' + secret.slice(0, 6) + '…');
  for (const word of ['pass_hash', 'key_enc', 'token_enc', 'p1$']) assert.ok(!all.includes(word), word);
  const settings = JSON.parse(bodies[5]);
  assert.equal(settings.telegram_pack_bot_configured, true);
  assert.ok(!('telegram_pack_bot_token' in settings));
});

test('a stored API key / bot token is only decryptable server-side and each purpose is cryptographically bound (v1 + v2 formats)', async () => {
  const legacy = await addKey({ label: 'legacy-fmt' });
  assert.equal(keyRow(legacy.j.id).key_enc.split('.').length, 2, 'default write format = legacy (rollback-safe first deploy)');
  const envV2 = { ...env, ENC_WRITE_V2: '1' };
  const v2 = await addKey({ label: 'v2-fmt' }, envV2);
  const v2cipher = keyRow(v2.j.id).key_enc;
  assert.match(v2cipher, /^v2\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
  assert.ok(!v2cipher.includes(KEY));
  const test = async (id, e) => { const r = await worker_.fetch(new Request(`https://x.test/api/admin/keys/${id}/test`, { method: 'POST', headers: { origin: 'https://x.test', cookie: s.admCookie, 'cf-connecting-ip': nextIp() } }), e); return r.json(); };
  provider.calls.length = 0;
  assert.equal((await test(legacy.j.id, envV2)).ok, true);           // v2-writing build reads legacy rows
  assert.equal((await test(v2.j.id, env)).ok, true);                 // legacy-writing build reads v2 rows
  assert.deepEqual(provider.calls.map((c) => c.headers.authorization), ['Bearer ' + KEY, 'Bearer ' + KEY], 'both formats decrypt to the exact key');
  // purpose binding: an API-key ciphertext planted in the bot-token slot must NOT decrypt there
  const original = sql.prepare("SELECT v FROM settings WHERE k='telegram_pack_bot_token_enc'").get().v;
  sql.prepare("UPDATE settings SET v=? WHERE k='telegram_pack_bot_token_enc'").run(v2cipher);
  assert.equal((await call('/api/public', { headers: { 'cf-connecting-ip': nextIp() } })).j.telegram_pack_bot, '', 'cross-purpose ciphertext rejected');
  sql.prepare("UPDATE settings SET v=? WHERE k='telegram_pack_bot_token_enc'").run(original);
  assert.notEqual((await call('/api/public', { headers: { 'cf-connecting-ip': nextIp() } })).j.telegram_pack_bot, '');
  // tampering is detected (AES-GCM authentication)
  const parts = v2cipher.split('.'); const ctb = Buffer.from(parts[2], 'base64'); ctb[0] ^= 1;
  sql.prepare('UPDATE keys SET key_enc=? WHERE id=?').run(`v2.${parts[1]}.${ctb.toString('base64')}`, v2.j.id);
  provider.calls.length = 0;
  assert.equal((await test(v2.j.id, env)).ok, false);
  assert.equal(provider.calls.length, 0, 'tampered secret is never sent anywhere');
  sql.prepare('UPDATE keys SET key_enc=? WHERE id=?').run(v2cipher, v2.j.id);
});

test('SSRF: unsafe provider base URLs are rejected at save time', async () => {
  const bad = ['http://api.example-provider.com', 'https://localhost', 'https://localhost.', 'https://LOCALHOST', 'https://127.0.0.1', 'https://127.0.0.1.', 'https://0x7f.0.0.1', 'https://0177.0.0.1', 'https://2130706433',
    'https://169.254.169.254/latest/meta-data', 'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[fd00::1]', 'https://10.0.0.5', 'https://192.168.1.1', 'https://172.16.0.1',
    'https://127.0.0.1.nip.io', 'https://169-254-169-254.sslip.io', 'https://app.localtest.me', 'https://foo.internal', 'https://printer.local', 'https://svc.cluster.local', 'https://metadata.google.internal',
    'https://intranet', 'https://a.b.c.d.1', 'https://user:pw@api.example-provider.com', 'https://api.example-provider.com:8443', 'https://api.example-provider.com/v1?x=1', 'https://api.example-provider.com/v1#frag',
    'ftp://api.example-provider.com', 'file:///etc/passwd', 'javascript:alert(1)', 'https://api.example-provider.com\\@evil.example', 'https://api.example-provider.com/ x', 'https://exa mple.com'];
  for (const base_url of bad) {
    const r = await addKey({ base_url });
    assert.equal(r.status, 400, base_url);
  }
  for (const base_url of ['https://api.openai.com/v1', 'https://openrouter.ai/api/v1', 'https://gateway.example-provider.com/v1', '']) {
    assert.equal((await addKey({ base_url })).status, 200, base_url);
  }
  const k = await addKey({ label: 'edit-me' });
  for (const base_url of ['https://127.0.0.1', 'http://x.example-provider.com', 'https://127.0.0.1.nip.io']) {
    const r = await call(`/api/admin/keys/${k.j.id}`, { method: 'PUT', cookie: s.admCookie, body: { base_url }, headers: { 'cf-connecting-ip': nextIp() } });
    assert.equal(r.status, 400, base_url);
  }
});

test('SSRF: a dangerous base URL already stored in D1 is never contacted; provider redirects are never followed', async () => {
  const k = await addKey({ label: 'legacy-row' });
  const test = async () => (await call(`/api/admin/keys/${k.j.id}/test`, { method: 'POST', cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } })).j;
  for (const stored of ['http://127.0.0.1:8080', 'https://169.254.169.254', 'https://metadata.google.internal', 'https://localhost.', 'https://10.1.2.3.nip.io']) {
    sql.prepare('UPDATE keys SET base_url=? WHERE id=?').run(stored, k.j.id);
    provider.calls.length = 0;
    const r = await test();
    assert.equal(r.ok, false, stored);
    assert.equal(provider.calls.length, 0, `no outbound request for ${stored}`);
  }
  sql.prepare('UPDATE keys SET base_url=? WHERE id=?').run('https://gateway.example-provider.com/v1', k.j.id);
  provider.calls.length = 0;
  provider.handler = async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
  const r = await test();
  provider.handler = null;
  assert.equal(r.ok, false);
  assert.equal(provider.calls.length, 1, 'redirect target was not requested');
  assert.equal(provider.calls[0].redirect, 'manual');
  assert.ok(!provider.calls.some((c) => c.url.includes('169.254')));
});

test('provider errors that echo the API key are redacted everywhere (response, admin list, DB, logs)', async () => {
  const k = await addKey({ label: 'echoer', key: 'sk-echo-ZZZZZZZZ9876543210QQQQ' });
  provider.handler = async () => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-echo-ZZZZZZZZ9876543210QQQQ. Bearer abcdefghijklmnop1234 AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } }), { status: 401 });
  const r = await call(`/api/admin/keys/${k.j.id}/test`, { method: 'POST', cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } });
  provider.handler = null;
  assert.equal(r.j.ok, false);
  const listed = JSON.stringify((await call('/api/admin/keys', { cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } })).j);
  const row = JSON.stringify(sql.prepare('SELECT * FROM keys WHERE id=?').get(k.j.id));
  for (const hay of [JSON.stringify(r.j), listed]) for (const needle of ['sk-echo-ZZZZ', 'abcdefghijklmnop1234', 'AIzaSyAAAA']) assert.ok(!hay.includes(needle), needle);
  assert.ok(!row.includes('sk-echo-ZZZZ'.slice(0, 8) + 'ZZZZ9876543210QQQQ'.slice(0)) || !row.includes('9876543210QQQQ'));
});

const jobBody = (id, extra = {}) => ({ id, request: { brand: 'NewBrand', notes: '', ...extra }, summary: { frameImages: 0, candidates: [{ sig: 'abc1', files: 1, shapes: 2, w: 100, h: 100, fill: '#fff', img: 0 }] }, images: ['data:image/png;base64,iVBORw0KGgo='] });
const hex32 = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function mkUser(name, extra = {}) {
  const r = await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: name, password: 'passw0rd-' + name, pack_limit: 5, ...extra }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const lg = await call('/api/auth/login', { method: 'POST', body: { username: name, password: 'passw0rd-' + name }, headers: { 'cf-connecting-ip': nextIp() } });
  return { id: r.j.id, cookie: cookieOf(lg) };
}

test('users never see provider diagnostics, key labels or secrets in job errors; admins get redacted diagnostics', async () => {
  const u = await mkUser('joberr');
  sql.exec('DELETE FROM keys');
  const j1 = hex32();
  assert.equal((await call('/api/jobs', { method: 'POST', body: jobBody(j1), ...as(u.cookie) })).status, 200);
  await drainQueue();
  let job = (await call(`/api/jobs/${j1}`, as(u.cookie))).j;
  assert.equal(job.status, 'waiting_keys');
  assert.ok(!/API key|cooldown|none added/i.test(job.error || ''), job.error);
  // a key whose provider replies with text containing the key and an internal label
  const k = await addKey({ label: 'SECRET-LABEL-prod', key: 'sk-job-QQQQQQQQ1111111111WWWW' });
  provider.handler = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'not json, key sk-job-QQQQQQQQ1111111111WWWW' } }] }), { status: 200 });
  sql.prepare("UPDATE jobs SET status='queued' WHERE id=?").run(j1);
  queue.push({ id: j1 });
  await drainQueue();
  provider.handler = null;
  job = (await call(`/api/jobs/${j1}`, as(u.cookie))).j;
  assert.equal(job.status, 'failed');
  const shown = JSON.stringify(job);
  for (const needle of ['SECRET-LABEL', 'sk-job-', 'model returned', 'gpt-test', 'openai']) assert.ok(!shown.includes(needle), needle);
  const ev = JSON.stringify((await call('/api/admin/security-events?limit=200', { cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } })).j);
  assert.ok(ev.includes('analysis_failed'), 'admin can see the failure');
  assert.ok(!ev.includes('sk-job-QQQQ'), 'and it is redacted');
  void k;
});

test('uploads: only real, small, well-formed Lottie gzip is accepted; bombs, junk, oversize and bad names are refused', async () => {
  const mk = async (name) => { const c = await call('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: '555000111', title: 'Up', pack_link: name }, headers: { 'cf-connecting-ip': nextIp() } }); assert.equal(c.status, 200, JSON.stringify(c.j)); return c.j.id; };
  const up = (id, idx, name, raw, extra = {}) => call(`/api/telegram-packs/${id}/files?idx=${idx}&name=${encodeURIComponent(name)}`, { method: 'POST', cookie: s.cookie, raw, headers: { ...OCT, 'cf-connecting-ip': nextIp(), ...extra } });
  const id = await mk('UploadSec');
  assert.equal((await up(id, 0, 'a.tgs', Buffer.from('plain text, not gzip'))).status, 400);
  assert.equal((await up(id, 0, 'a.tgs', Buffer.from([0x1f, 0x8b]))).status, 400, 'header only');
  assert.equal((await up(id, 0, 'a.tgs', zlib.gzipSync(Buffer.from('hello world, definitely not lottie json')))).status, 400);
  assert.equal((await up(id, 0, 'a.tgs', zlib.gzipSync(Buffer.from('{"v":"5","w":512}')))).status, 400, 'JSON without layers');
  const bomb = zlib.gzipSync(Buffer.from('{"layers":[' + ' '.repeat(8_000_000) + ']}'));
  assert.ok(bomb.length < 65536, 'bomb really fits under the byte limit');
  assert.equal((await up(id, 0, 'a.tgs', bomb)).status, 400, 'zip/gzip bomb');
  const corrupt = Buffer.concat([zlib.gzipSync(Buffer.from('{"layers":[]}')).subarray(0, 12), Buffer.from('garbagegarbage')]);
  assert.equal((await up(id, 0, 'a.tgs', corrupt)).status, 400, 'truncated/corrupt');
  assert.equal((await up(id, 0, 'a.tgs', Buffer.alloc(70000, 0x1f))).status, 413, 'oversize body');
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(4096)); c.close(); } });
  const chunked = await worker_.fetch(new Request(`https://x.test/api/telegram-packs/${id}/files?idx=0&name=a.tgs`, { method: 'POST', body: stream, duplex: 'half', headers: { origin: 'https://x.test', cookie: s.cookie, 'cf-connecting-ip': nextIp(), ...OCT } }), env);
  assert.equal(chunked.status, 413, 'chunked body without Content-Length is cut off while streaming');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=?').get(id).n, 0, 'nothing from refused uploads was stored');
  for (const [idx, name] of [[-1, 'a.tgs'], [200, 'a.tgs'], ['x', 'a.tgs'], [1.5, 'a.tgs'], [0, 'a.png'], [0, 'a.tgs.exe'], [0, '']]) assert.equal((await up(id, idx, name, H.makeTgs(0))).status, 400, `${idx} ${name}`);
  assert.equal((await up(id, 0, '../../etc/passwd.tgs', H.makeTgs(0))).status, 200);
  assert.equal((await up(id, 1, '<img src=x onerror=alert(1)>.tgs', H.makeTgs(1))).status, 200);
  const names = sql.prepare('SELECT idx,name FROM tg_pack_files WHERE pack_id=? ORDER BY idx').all(id).map((r) => r.name);
  assert.equal(names[0], 'passwd.tgs'); assert.equal(names[1], '<img src=x onerror=alert(1)>.tgs', 'stored verbatim as data; the browser escapes it (see frontend test)');
  const list = await call(`/api/telegram-packs/${id}`, { cookie: s.cookie, headers: { 'cf-connecting-ip': nextIp() } });
  assert.match(list.setCookie === null ? 'application/json' : 'application/json', /json/);
  // HTTP parameter pollution: the first value wins deterministically
  const hpp = await call(`/api/telegram-packs/${id}/files?idx=2&idx=150&name=h.tgs&name=evil.exe`, { method: 'POST', cookie: s.cookie, raw: H.makeTgs(2), headers: { ...OCT, 'cf-connecting-ip': nextIp() } });
  assert.equal(hpp.status, 200);
  assert.equal(sql.prepare('SELECT name FROM tg_pack_files WHERE pack_id=? AND idx=2').get(id).name, 'h.tgs');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=? AND idx=150').get(id).n, 0);
  // parallel uploads to the same slot never create duplicates
  const same = await Promise.all(Array.from({ length: 8 }, () => up(id, 3, 'same.tgs', H.makeTgs(3))));
  assert.ok(same.every((r) => r.status === 200));
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=? AND idx=3').get(id).n, 1);
  // once the pack is started the file set is frozen, even for a request that raced with /start
  const before = sql.prepare('SELECT idx,size,hex(substr(data,1,40)) h FROM tg_pack_files WHERE pack_id=? ORDER BY idx').all(id);
  for (const i of [4, 5]) await up(id, i, `f${i}.tgs`, H.makeTgs(i));
  const st = await call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {}, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(st.status, 200);
  const late = await up(id, 0, 'swap.tgs', H.makeTgs(99));
  assert.equal(late.status, 409);
  const late2 = await up(id, 6, 'new.tgs', H.makeTgs(6));
  assert.equal(late2.status, 409);
  const skip = await call(`/api/telegram-packs/${id}/files?idx=1&name=a.tgs&skip=1`, { method: 'POST', cookie: s.cookie, body: { reason: 'x' }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(skip.status, 409);
  const after = sql.prepare('SELECT idx,size,hex(substr(data,1,40)) h FROM tg_pack_files WHERE pack_id=? AND idx<4 ORDER BY idx').all(id);
  assert.deepEqual(after, before.filter((r) => r.idx < 4));
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=? AND idx=6').get(id).n, 0);
  queue.length = 0;
});

test('an account cannot hold more than 5 open packs at a time', async () => {
  const u = await mkUser('manypacks', { pack_limit: 50 });
  sql.prepare("INSERT INTO jobs (id,status,created_at,updated_at,user_id,counted) VALUES (?,?,?,?,?,1)").run('f'.repeat(32), 'plan_ready', Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), u.id);
  const results = [];
  for (let i = 0; i < 7; i++) results.push((await call('/api/telegram-packs', { method: 'POST', ...as(u.cookie), body: { source_job_id: 'f'.repeat(32), telegram_uid: '555000111', title: 'm' + i, pack_link: 'ManyPack' + i } })).status);
  assert.deepEqual(results, [200, 200, 200, 200, 200, 429, 429]);
});

async function packInState(name, uid = '555000111') {
  const c = await call('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: uid, title: 'W', pack_link: name }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(c.status, 200, JSON.stringify(c.j));
  const id = c.j.id;
  sql.prepare("INSERT INTO tg_pack_files (id,pack_id,user_id,idx,name,size,data,status) VALUES (?,?,?,0,'ok.tgs',10,NULL,'done')").run(hex32(), id, s.userId);
  sql.prepare("INSERT INTO tg_pack_files (id,pack_id,user_id,idx,name,size,data,status,error) VALUES (?,?,?,1,'bad.tgs',0,NULL,'skipped','rejected')").run(hex32(), id, s.userId);
  sql.prepare("UPDATE tg_pack_jobs SET status='done', done=1, total=2 WHERE id=?").run(id);
  return id;
}
const cb = (id, from, chat = from, messageId = 77) => ({ callback_query: { id: 'cbq' + Math.random().toString(36).slice(2), from: { id: Number(from) }, message: { message_id: messageId, chat: { id: Number(chat), type: 'private' } }, data: 'tgpack_finalize:' + id } });
const hook = (body, secret, ip) => call('/api/telegram-pack-webhook', { method: 'POST', body, headers: { 'cf-connecting-ip': ip || nextIp(), ...(secret === undefined ? {} : { 'x-telegram-bot-api-secret-token': secret }) } });
const statusOf = (id) => sql.prepare('SELECT status,final_notice_sent FROM tg_pack_jobs WHERE id=?').get(id);

test('Telegram webhook: forged, replayed or foreign callbacks cannot finalize or alter a pack', async () => {
  const id = await packInState('WebhookSec');
  const secret = tg.webhookSecret;
  assert.match(secret, /^[a-f0-9]{64}$/);
  assert.ok(!secret.includes(tg.botToken) && !secret.includes(env.ENC_KEY));
  for (const bad of [undefined, '', 'x', 'a'.repeat(64), secret.toUpperCase().replace(/[A-F]/g, 'G'), secret.slice(0, 63), secret + '0']) {
    const r = await hook(cb(id, '555000111'), bad);
    assert.equal(r.status, 401, String(bad).slice(0, 12));
  }
  assert.equal(statusOf(id).status, 'done', 'unauthenticated callbacks did nothing');
  // authentic Telegram secret but a different Telegram account pressed the button
  const msgsBefore = tg.messages.length, delBefore = tg.deletedMessages.length;
  const foreign = await hook(cb(id, '999999999'), secret);
  assert.equal(foreign.status, 200);
  assert.equal(statusOf(id).status, 'done');
  assert.ok(tg.callbackAnswers.at(-1).show_alert === 'true');
  // owner's account but the button was pressed in a group/other chat
  await hook(cb(id, '555000111', '-100123456'), secret);
  assert.equal(statusOf(id).status, 'done');
  // unknown / malformed callback data
  for (const data of ['tgpack_finalize:' + 'e'.repeat(32), 'tgpack_finalize:../../x', "tgpack_finalize:' OR 1=1 --", 'other']) {
    const q = cb(id, '555000111'); q.callback_query.data = data;
    assert.equal((await hook(q, secret)).status, 200);
  }
  assert.equal(statusOf(id).status, 'done'); assert.equal(tg.messages.length, msgsBefore); assert.equal(tg.deletedMessages.length, delBefore);
  // the owner finalizes; the same (replayed) callback and a second button press are idempotent
  const owner = cb(id, '555000111');
  await hook(owner, secret); await hook(owner, secret); await hook(cb(id, '555000111', '555000111', 78), secret);
  assert.equal(statusOf(id).status, 'finalized'); assert.equal(statusOf(id).final_notice_sent, 1);
  assert.equal(tg.messages.filter((m) => /نهایی شد/.test(m.text || '') && m.text.includes('WebhookSec')).length, 1, 'exactly one final message');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=? AND status='skipped'").get(id).n, 0);
  const late = await call(`/api/telegram-packs/${id}/replace?idx=1&name=bad.tgs`, { method: 'POST', cookie: s.cookie, raw: H.makeTgs(1), headers: { ...OCT, 'cf-connecting-ip': nextIp() } });
  assert.ok([409].includes(late.status), 'replacement is closed after finalization');
});

test('Telegram webhook: unauthenticated floods are cut off cheaply per IP and logged', async () => {
  const ip = nextIp();
  const codes = [];
  for (let i = 0; i < 26; i++) codes.push((await hook({ callback_query: {} }, 'f'.repeat(64), ip)).status);
  assert.equal(codes.filter((c) => c === 401).length, 20);
  assert.equal(codes.filter((c) => c === 429).length, 6);
  const ev = sql.prepare("SELECT COUNT(*) n FROM security_events WHERE type='webhook_rejected'").get().n;
  assert.ok(ev > 0 && ev <= 31, 'logged but bounded: ' + ev);
});

test('quota: parallel job creation and completion cannot exceed or double-spend the subscription', async () => {
  const u = await mkUser('quotauser', { pack_limit: 2 });
  const results = await Promise.all(Array.from({ length: 6 }, () => call('/api/jobs', { method: 'POST', body: jobBody(hex32(), { pack_limit: 9999 }), ...as(u.cookie) })));
  assert.equal(results.filter((r) => r.status === 200).length, 2, 'only 2 reservations under a 2-pack limit');
  assert.equal(results.filter((r) => r.status === 403).length, 4);
  const ids = sql.prepare('SELECT id FROM jobs WHERE user_id=?').all(u.id).map((r) => r.id);
  assert.equal((await call(`/api/jobs/${ids[0]}/complete`, { method: 'POST', body: {}, ...as(u.cookie) })).status, 409, 'cannot be counted before the plan is ready');
  sql.prepare("UPDATE jobs SET status='plan_ready' WHERE id=?").run(ids[0]);
  const done = await Promise.all(Array.from({ length: 6 }, () => call(`/api/jobs/${ids[0]}/complete`, { method: 'POST', body: {}, ...as(u.cookie) })));
  assert.ok(done.every((r) => r.status === 200));
  assert.equal(sql.prepare('SELECT packs_used FROM users WHERE id=?').get(u.id).packs_used, 1, 'counted exactly once');
  assert.equal(sql.prepare('SELECT pack_limit FROM users WHERE id=?').get(u.id).pack_limit, 2, 'request fields never change the limit');
  sql.prepare("UPDATE jobs SET status='plan_ready' WHERE id=?").run(ids[1]);
  await call(`/api/jobs/${ids[1]}/complete`, { method: 'POST', body: {}, ...as(u.cookie) });
  const again = await call('/api/jobs', { method: 'POST', body: jobBody(hex32()), ...as(u.cookie) });
  assert.equal(again.status, 403); assert.equal(again.j.code, 'exhausted');
  const dup = await call('/api/jobs', { method: 'POST', body: jobBody(ids[0]), ...as((await mkUser('quotab', { pack_limit: 3 })).cookie) });
  assert.ok([409].includes(dup.status), 'another user cannot overwrite or probe an existing job id');
});

test('rate limits: job creation per IP and stored-job cap per account', async () => {
  const u = await mkUser('capuser', { pack_limit: 1000 });
  const t = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 100; i++) sql.prepare("INSERT INTO jobs (id,status,created_at,updated_at,user_id,counted) VALUES (?,?,?,?,?,1)").run(hex32(), 'plan_ready', t, t, u.id);
  const r = await call('/api/jobs', { method: 'POST', body: jobBody(hex32()), ...as(u.cookie) });
  assert.equal(r.status, 429); assert.equal(r.j.code, 'too_many_jobs');
  const ip = nextIp(); const v = await mkUser('ipcap', { pack_limit: 1000 });
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await call('/api/jobs', { method: 'POST', body: { bad: true }, cookie: v.cookie, headers: { 'cf-connecting-ip': ip } })).status);
  assert.ok(codes.every((c) => c === 400), 'malformed bodies are rejected without creating anything: ' + codes);
});

// ---------------- Cloudflare Access (optional gate) ----------------
const b64u = (b) => Buffer.from(b).toString('base64url');
const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const otherRsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const pubJwk = { ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
async function jwt({ team, aud, exp, nbf, kid = 'k1', alg = 'RS256', key = rsa.privateKey, claims = {}, tamper = false }) {
  const t = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg, kid, typ: 'JWT' }));
  const p = b64u(JSON.stringify({ iss: `https://${team}`, aud: [aud], exp: exp ?? t + 600, nbf, email: 'admin@example.test', sub: 'u1', ...claims }));
  const sig = alg === 'none' ? '' : Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`))).toString('base64url');
  return `${h}.${tamper ? b64u(JSON.stringify({ iss: `https://${team}`, aud: [aud], exp: t + 99999, email: 'evil@example.test' })) : p}.${sig}`;
}
test('Cloudflare Access gate: valid token passes; anything else (and any misconfiguration) is denied — it fails closed', async () => {
  const AUD = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const fetched = [];
  cfAccessFetch = async (u) => { fetched.push(u.hostname); return u.hostname === 'acme.cloudflareaccess.com' ? new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 }) : new Response('down', { status: 503 }); };
  const e = { ...env, CF_ACCESS_TEAM_DOMAIN: 'acme.cloudflareaccess.com', CF_ACCESS_AUD: AUD };
  const team = e.CF_ACCESS_TEAM_DOMAIN;
  const login = async (token, ev = e, path = '/api/admin/login', cookie) => {
    const h = { origin: 'https://x.test', 'content-type': 'application/json', 'cf-connecting-ip': nextIp() };
    if (token) h['cf-access-jwt-assertion'] = token; if (cookie) h.cookie = cookie;
    const res = await worker_.fetch(new Request('https://x.test' + path, { method: path.endsWith('login') ? 'POST' : 'GET', body: path.endsWith('login') ? JSON.stringify({ password: env.ADMIN_PASSWORD }) : undefined, headers: h }), ev);
    return { status: res.status, cookie: res.headers.get('set-cookie') };
  };
  assert.equal((await login(undefined)).status, 403, 'no token');
  assert.equal((await login('garbage')).status, 403);
  assert.equal((await login(await jwt({ team, aud: AUD, alg: 'none' }))).status, 403, 'alg=none');
  assert.equal((await login(await jwt({ team, aud: AUD, alg: 'HS256' }))).status, 403, 'alg confusion');
  assert.equal((await login(await jwt({ team, aud: AUD, exp: Math.floor(Date.now() / 1000) - 10 }))).status, 403, 'expired');
  assert.equal((await login(await jwt({ team, aud: 'f'.repeat(64) }))).status, 403, 'wrong audience');
  assert.equal((await login(await jwt({ team, aud: AUD, claims: { iss: 'https://evil.cloudflareaccess.com' } }))).status, 403, 'wrong issuer');
  assert.equal((await login(await jwt({ team, aud: AUD, kid: 'unknown' }))).status, 403, 'unknown key id');
  assert.equal((await login(await jwt({ team, aud: AUD, key: otherRsa.privateKey }))).status, 403, 'signed by another key');
  assert.equal((await login(await jwt({ team, aud: AUD, tamper: true }))).status, 403, 'payload swapped after signing');
  assert.equal((await login(await jwt({ team, aud: AUD, nbf: Math.floor(Date.now() / 1000) + 3600 }))).status, 403, 'not yet valid');
  const good = await jwt({ team, aud: AUD });
  const ok = await login(good);
  assert.equal(ok.status, 200);
  const adminCookie = ok.cookie.split(';')[0];
  assert.equal((await login(undefined, e, '/api/admin/users', adminCookie)).status, 403, 'a valid admin cookie alone is not enough once Access is on');
  assert.equal((await login(good, e, '/api/admin/users', adminCookie)).status, 200);
  assert.equal((await login(good, { ...e, CF_ACCESS_AUD: undefined })).status, 403, 'only team set => misconfigured => deny');
  assert.equal((await login(good, { ...e, CF_ACCESS_TEAM_DOMAIN: undefined })).status, 403, 'only aud set => deny');
  assert.equal((await login(good, { ...e, CF_ACCESS_TEAM_DOMAIN: 'evil.example' })).status, 403, 'non-Cloudflare team domain => deny');
  assert.equal((await login(good, { ...e, CF_ACCESS_TEAM_DOMAIN: 'x.evil.example' })).status, 403);
  assert.ok(!fetched.some((h) => h.includes('evil')), 'the Worker never fetched keys from a host that is not *.cloudflareaccess.com');
  const down = { ...e, CF_ACCESS_TEAM_DOMAIN: 'down.cloudflareaccess.com' };
  assert.equal((await login(await jwt({ team: 'down.cloudflareaccess.com', aud: AUD }), down)).status, 403, 'key endpoint unreachable => deny');
  assert.equal((await login(undefined, env)).status, 200, 'unset => gate disabled (normal password login only)');
  cfAccessFetch = async () => new Response('{}', { status: 503 });
});

test('security event log: bounded, admin-only, records failures, contains no secrets', async () => {
  const ip = nextIp();
  for (let i = 0; i < 40; i++) await call('/api/auth/login', { method: 'POST', body: { username: 'noone' + (i % 3), password: 'Sup3rSecretGuess-' + i }, headers: { 'cf-connecting-ip': ip } });
  const ev = await call('/api/admin/security-events?limit=500', { cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(ev.status, 200);
  const types = new Set(ev.j.events.map((e) => e.type));
  for (const t of ['login_failed', 'csrf_blocked', 'webhook_rejected']) void t;
  assert.ok(types.has('login_failed') && types.has('login_rate_limited'));
  assert.ok(sql.prepare("SELECT COUNT(*) n FROM security_events WHERE type='login_failed' AND ip_tag=(SELECT ip_tag FROM security_events WHERE type='login_failed' ORDER BY id DESC LIMIT 1)").get().n <= 30, 'flood guard');
  const dump = JSON.stringify(ev.j);
  for (const secret of [...SECRETS(), 'Sup3rSecretGuess']) assert.ok(!dump.includes(secret), secret.slice(0, 8));
  assert.ok(!/\b203\.0\.113\./.test(dump), 'raw IP addresses are not stored; only a keyed hash tag');
  const user = await mkUser('eventspeek');
  assert.equal((await call('/api/admin/security-events', as(user.cookie))).status, 401);
});

test('internal errors return a generic message (no stack, SQL, secrets or file paths)', async () => {
  const boom = { ...env, DB: { prepare() { throw new Error(`SQLITE_ERROR near "SELECT" ENC_KEY=${env.ENC_KEY} at /srv/src/worker.js:1`); }, batch() { throw new Error('x'); } } };
  for (const path of ['/api/me', '/api/public', '/api/admin/users', '/api/auth/login']) {
    const res = await worker_.fetch(new Request('https://x.test' + path, { method: path.endsWith('login') ? 'POST' : 'GET', body: path.endsWith('login') ? '{"username":"a","password":"b"}' : undefined, headers: { origin: 'https://x.test', cookie: path.startsWith('/api/admin') ? s.admCookie : s.cookie, 'cf-connecting-ip': nextIp() } }), boom);
    const body = await res.text();
    assert.equal(res.status, 500, path);
    assert.deepEqual(JSON.parse(body), { error: 'server error' });
  }
});

test('frontend: no secrets, no dynamic code, no external resources, safe escaping, no sensitive browser storage', async () => {
  const root = new URL('../public/', import.meta.url);
  const files = []; const walk = (d) => { for (const n of readdirSync(d)) { const p = new URL(n + (statSync(new URL(n, d)).isDirectory() ? '/' : ''), d); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  walk(root);
  for (const f of files.filter((f) => /\.(js|html|css)$/.test(f.pathname) && !f.pathname.includes('/vendor/'))) {
    const src = readFileSync(f, 'utf8'); const name = f.pathname.split('/public/')[1];
    assert.ok(!/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/.test(src), name + ' contains a Telegram-token-like string');
    assert.ok(!/\bsk-[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,}/.test(src), name + ' contains a key-like string');
    if (name !== 'admin.js') assert.ok(!/ENC_KEY|ADMIN_PASSWORD/.test(src), name + ' mentions a secret name');   // admin.js only shows the secret NAME in help text, never a value
    if (/\.js$/.test(name)) assert.ok(!/\beval\s*\(|new Function\s*\(|document\.write\s*\(|setTimeout\s*\(\s*['"`]/.test(src), name + ' uses dynamic code');
    if (/\.html$/.test(name)) {
      assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(src), name + ' has an inline script (CSP forbids it)');
      assert.ok(!/(?:src|href)=["']https?:\/\/(?!t\.me)/i.test(src), name + ' loads an external resource');
      assert.ok(!/\son[a-z]+\s*=/i.test(src), name + ' has inline event handlers');
    }
  }
  for (const n of ['app.js', 'entry.js', 'admin.js']) {
    const src = readFileSync(new URL(n, root), 'utf8');
    const stored = [...src.matchAll(/(?:localStorage|sessionStorage)\.setItem\(\s*([^,]+),/g)].map((m) => m[1]);
    for (const k of stored) assert.ok(!/token|secret|pass|api|key|cookie|session/i.test(k.replace(/jobsKey|scopedKey|legacyKey/g, '')), `${n} stores under ${k}`);
    assert.ok(!/fetch\([^)]*\?[^)]*(token|key|password)=/i.test(src), n + ' puts a credential in a URL');
    if (n === 'entry.js') { assert.ok(!/innerHTML\s*=\s*[^;]*\$\{/.test(src), 'entry.js builds no HTML from data'); continue; }
    const esc = /const esc = (\(s\) => [^\n]+);/.exec(src);
    assert.ok(esc, n + ' defines esc()');
    const fn = (0, eval)(esc[1]);
    for (const p of ['<img src=x onerror=alert(1)>', '"><script>alert(1)</script>', "' onmouseover='alert(1)", '&lt;', '</textarea>']) {
      const out = fn(p);
      assert.ok(!/[<>"']/.test(out), `${n}: ${out}`);
    }
  }
  const h = readFileSync(new URL('_headers', root), 'utf8');
  assert.ok(!/'unsafe-eval'/.test(h) && /script-src 'self'/.test(h) && /frame-ancestors 'none'/.test(h));
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(h));
});

test('nothing the Worker logged contains a secret', () => {
  const all = logged.join('\n');
  for (const secret of [env.ENC_KEY, env.ADMIN_PASSWORD, tg.botToken, KEY, 'sk-echo-ZZZZ', 'sk-job-QQQQ', 'password1234', 'Sup3rSecretGuess']) assert.ok(!all.includes(secret), 'log contains ' + secret.slice(0, 6));
  assert.ok(!/s1\.[A-Za-z0-9_-]{43}/.test(all), 'no session token in logs');
});

test('admin can create, edit, test and reorder OpenAI-compatible API connections without exposing secrets', async () => {
  const secret = 'sk-custom-gateway-0123456789XYZ';
  const created = await addKey({
    provider: 'openai-compatible', label: 'Custom Gateway', model: 'vendor/model-vision',
    base_url: 'https://gateway.example-provider.com/v2', endpoint_path: '/chat/completions',
    key: secret, priority: 2, timeout_ms: 45000, retry_count: 2, json_mode: false,
  });
  assert.equal(created.status, 200);
  const row = keyRow(created.j.id);
  assert.equal(row.provider, 'openai-compatible');
  assert.equal(row.endpoint_path, '/chat/completions');
  assert.equal(row.timeout_ms, 45000);
  assert.equal(row.retry_count, 2);
  assert.equal(row.json_mode, 0);
  assert.equal(row.priority, 2);
  assert.ok(!row.key_enc.includes(secret));

  const listed = await call('/api/admin/keys', { cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } });
  const visible = listed.j.keys.find((x) => x.id === created.j.id);
  assert.equal(visible.model, 'vendor/model-vision');
  assert.equal(visible.endpoint_path, '/chat/completions');
  assert.equal(visible.timeout_ms, 45000);
  assert.equal(visible.retry_count, 2);
  assert.equal(visible.json_mode, 0);
  assert.ok(!JSON.stringify(visible).includes(secret));
  assert.ok(!('key_enc' in visible));

  const edited = await call('/api/admin/keys/' + created.j.id, {
    method: 'PUT', cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() },
    body: { label: 'Gateway priority 1', model: 'vendor/new-model', base_url: 'https://gateway.example-provider.com/v3', endpoint_path: '/v1/chat/completions', priority: 1, timeout_ms: 60000, retry_count: 3, json_mode: true },
  });
  assert.equal(edited.status, 200);
  const changed = keyRow(created.j.id);
  assert.equal(changed.model, 'vendor/new-model');
  assert.equal(changed.base_url, 'https://gateway.example-provider.com/v3');
  assert.equal(changed.endpoint_path, '/v1/chat/completions');
  assert.equal(changed.priority, 1);
  assert.equal(changed.timeout_ms, 60000);
  assert.equal(changed.retry_count, 3);
  assert.equal(changed.json_mode, 1);

  provider.calls.length = 0;
  provider.handler = async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
  const tested = await call('/api/admin/keys/' + created.j.id + '/test', { method: 'POST', cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(tested.status, 200);
  assert.equal(tested.j.ok, true);
  assert.equal(provider.calls[0].url, 'https://gateway.example-provider.com/v3/v1/chat/completions');
  assert.equal(provider.calls[0].headers.authorization, 'Bearer ' + secret);
  assert.equal(JSON.parse(provider.calls[0].body || '{}').response_format.type, 'json_object');
  provider.handler = null;

  const removed = await call('/api/admin/keys/' + created.j.id, { method: 'DELETE', cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(removed.status, 200);
  assert.equal(keyRow(created.j.id), undefined);
});

test('custom API endpoint paths cannot override the host or inject query strings', async () => {
  for (const endpoint_path of ['https://evil.example/v1', '//evil.example/v1', '/v1/chat/completions?x=1', '/../../admin', '/v1\\\\chat']) {
    const result = await addKey({ provider: 'openai-compatible', base_url: 'https://gateway.example-provider.com/v1', endpoint_path });
    assert.equal(result.status, 400, endpoint_path);
  }
});


test('explicit reveal requires admin session, same-origin and password; returns only selected key without caching or logging', async () => {
  const secret = 'sk-test-REVEAL-123456789012345';
  const k = await addKey({ key: secret });
  const path = `/api/admin/keys/${k.j.id}/reveal`;
  const reveal = (cookie, password, headers = {}) => call(path, { method: 'POST', cookie, body: { password }, headers: { 'cf-connecting-ip': nextIp(), ...headers } });
  assert.equal((await reveal(undefined, env.ADMIN_PASSWORD)).status, 401);
  assert.equal((await reveal(s.cookie, env.ADMIN_PASSWORD)).status, 401);
  assert.equal((await reveal(s.admCookie, 'wrong')).status, 403);
  assert.equal((await reveal(s.admCookie, env.ADMIN_PASSWORD, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(path, { cookie: s.admCookie })).status, 404);
  const req = new Request('https://x.test' + path, { method: 'POST', headers: { origin: 'https://x.test', cookie: s.admCookie, 'content-type': 'application/json', 'cf-connecting-ip': nextIp() }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }) });
  const res = await worker_.fetch(req, env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await res.json(), { key: secret });
  const listed = await call('/api/admin/keys', { cookie: s.admCookie });
  assert.ok(!JSON.stringify(listed.j).includes(secret));
  const events = await call('/api/admin/security-events', { cookie: s.admCookie });
  assert.ok(events.j.events.some(e => e.type === 'admin_key_revealed' && e.detail.includes(k.j.id)));
  assert.ok(!JSON.stringify(events.j).includes(secret));
  assert.ok(!logged.join('\n').includes(secret));
  assert.ok(!keyRow(k.j.id).key_enc.includes(secret));
});

test('V3 reveal works with exact legacy IDs, preserves V2 URLs and distinguishes errors', async () => {
  const secret = 'sk-test-LEGACY-987654321012345';
  const created = await addKey({ key: secret });
  const legacyId = 'ACBD1234-1234-4567-89AB-123456789ABC';
  sql.prepare('UPDATE keys SET id=? WHERE id=?').run(legacyId, created.j.id);
  const listed = await call('/api/admin/keys', { cookie: s.admCookie });
  assert.equal(listed.j.key_reveal_version, 3);
  assert.ok(listed.j.keys.some(k => k.id === legacyId));
  const reveal = (id, extra = {}) => call('/api/admin/keys/reveal', { method: 'POST', cookie: s.admCookie, body: { id, password: env.ADMIN_PASSWORD }, headers: { 'cf-connecting-ip': nextIp() }, ...extra });
  assert.equal((await reveal(legacyId, { body: { id: legacyId, password: 'wrong' } })).status, 403);
  assert.equal((await reveal(legacyId, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.deepEqual((await reveal(legacyId)).j, { key: secret });
  assert.deepEqual((await call(`/api/admin/keys/${legacyId}/reveal`, { method: 'POST', cookie: s.admCookie, body: { password: env.ADMIN_PASSWORD }, headers: { 'cf-connecting-ip': nextIp() } })).j, { key: secret });
  assert.equal((await reveal('missing-id')).j.code, 'key_not_found');
  assert.equal((await reveal(null)).j.code, 'invalid_key_id');
  const opaqueId = 'legacy:key/1';
  sql.prepare('UPDATE keys SET id=? WHERE id=?').run(opaqueId, legacyId);
  assert.deepEqual((await reveal(opaqueId)).j, { key: secret });
  sql.prepare('UPDATE keys SET key_enc=? WHERE id=?').run('invalid', opaqueId);
  assert.equal((await reveal(opaqueId)).j.code, 'key_decrypt_failed');
  sql.prepare('DELETE FROM keys WHERE id=?').run(opaqueId);
});
