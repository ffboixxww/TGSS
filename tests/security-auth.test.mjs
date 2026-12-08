// Security tests: authentication, sessions, admin separation, CSRF, brute force, IDOR.
// All data is synthetic: fake secrets, fake users, in-memory D1 (node:sqlite) and a fake Telegram API.
// Nothing here talks to a real Cloudflare account, a real Telegram bot or any real user data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './helpers/packer-harness.mjs';

const { call, env, sql, worker_ } = H;
let ipCounter = 10;
const nextIp = () => `198.51.100.${ipCounter++}`;
const cookieOf = (r) => r.setCookie.split(';')[0];
const as = (cookie, ip) => ({ cookie, headers: { 'cf-connecting-ip': ip || nextIp() } });

const s = await H.setup();          // admin login, bot token saved, user "tester1"

async function mkUser(name, extra = {}) {
  const r = await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: name, password: 'passw0rd-' + name, pack_limit: 5, ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const lg = await call('/api/auth/login', { method: 'POST', body: { username: name, password: 'passw0rd-' + name }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(lg.status, 200, JSON.stringify(lg.j));
  return { id: r.j.id, name, pass: 'passw0rd-' + name, cookie: cookieOf(lg) };
}

test('every private API and the app code reject requests without a login', async () => {
  const id = 'b'.repeat(32);
  const probes = [
    ['GET', '/api/me'], ['GET', '/api/me/colors'], ['POST', '/api/me/colors', { hex: '#112233' }], ['DELETE', `/api/me/colors/${id}`],
    ['POST', '/api/jobs', {}], ['GET', `/api/jobs/${id}`], ['DELETE', `/api/jobs/${id}`], ['POST', `/api/jobs/${id}/retry`, {}], ['POST', `/api/jobs/${id}/complete`, {}],
    ['GET', `/api/telegram-packs?source_job_id=${id}`], ['POST', '/api/telegram-packs', {}], ['GET', `/api/telegram-packs/${id}`],
    ['POST', `/api/telegram-packs/${id}/files?idx=0&name=a.tgs`], ['POST', `/api/telegram-packs/${id}/start`, {}], ['POST', `/api/telegram-packs/${id}/replace?idx=0&name=a.tgs`],
  ];
  for (const [method, path, body] of probes) {
    const r = await call(path, { method, body, headers: { 'cf-connecting-ip': nextIp() } });
    assert.equal(r.status, 401, `${method} ${path} -> ${r.status}`);
  }
  for (const path of ['/app.js', '/lib/pack.js', '/vendor/pako.min.js']) {
    const r = await call(path, { headers: { 'cf-connecting-ip': nextIp() } });
    assert.equal(r.status, 401, path);
  }
});

test('every admin API rejects anonymous callers, ordinary users and look-alike cookies', async () => {
  const user = await mkUser('plainuser');
  const id = 'c'.repeat(32);
  const probes = [
    ['GET', '/api/admin/settings'], ['POST', '/api/admin/settings', {}], ['GET', '/api/admin/users'], ['POST', '/api/admin/users', { username: 'evil01', password: 'xxxxxxxx' }],
    ['PUT', `/api/admin/users/${id}`, {}], ['DELETE', `/api/admin/users/${id}`], ['POST', `/api/admin/users/${id}/renew`, {}], ['POST', `/api/admin/users/${id}/revoke`, {}],
    ['GET', '/api/admin/keys'], ['POST', '/api/admin/keys', {}], ['PUT', `/api/admin/keys/${id}`, {}], ['DELETE', `/api/admin/keys/${id}`], ['POST', `/api/admin/keys/${id}/test`, {}], ['POST', `/api/admin/keys/${id}/reveal`, { password: env.ADMIN_PASSWORD }], ['POST', '/api/admin/keys/reveal', { id, password: env.ADMIN_PASSWORD }],
    ['GET', '/api/admin/security-events'], ['POST', '/api/admin/sessions/revoke', { scope: 'all' }], ['POST', '/api/admin/crypto/reencrypt', {}], ['POST', '/api/admin/logout', {}],
  ];
  const userAsAdmin = user.cookie.replace('__Host-usr=', '__Host-adm=');   // user's real token presented under the admin cookie name
  for (const [method, path, body] of probes) {
    for (const cookie of [undefined, user.cookie, userAsAdmin, '__Host-adm=s1.' + 'A'.repeat(43), '__Host-adm=1893456000.AAAA']) {
      const r = await call(path, { method, body, cookie, headers: { 'cf-connecting-ip': nextIp() } });
      assert.equal(r.status, 401, `${method} ${path} cookie=${String(cookie).slice(0, 14)} -> ${r.status}`);
    }
  }
  const users = (await call('/api/admin/users', { cookie: s.admCookie })).j.users.map((u) => u.username);
  assert.ok(!users.includes('evil01'), 'anonymous admin user creation must not succeed');
});

test('forged, legacy-format, malformed and expired session cookies are refused', async () => {
  const user = await mkUser('cookieuser');
  const ok = await call('/api/me', as(user.cookie));
  assert.equal(ok.status, 200);
  assert.equal(ok.j.user.username, 'cookieuser');
  const legacy = `__Host-usr=${user.id}.${Math.floor(Date.now() / 1000) + 9999}.${'A'.repeat(44)}`;   // old stateless format
  for (const c of [legacy, '__Host-usr=s1.' + 'B'.repeat(43), '__Host-usr=s1.short', '__Host-usr=', '__Host-usr=' + user.id, '__Host-usr=%E0%A4%A', '__Host-usr=s1.' + 'x'.repeat(5000)]) {
    assert.equal((await call('/api/me', as(c))).status, 401, c.slice(0, 40));
  }
  sql.exec(`UPDATE sessions SET expires_at=${Math.floor(Date.now() / 1000) - 5} WHERE user_id='${user.id}'`);
  assert.equal((await call('/api/me', as(user.cookie))).status, 401, 'expired session');
});

test('logout revokes the session server-side: a stolen cookie cannot be replayed afterwards', async () => {
  const user = await mkUser('logoutuser');
  const stolen = user.cookie;
  assert.equal((await call('/api/me', as(stolen))).status, 200);
  const out = await call('/api/auth/logout', { method: 'POST', ...as(user.cookie) });
  assert.equal(out.status, 200);
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal((await call('/api/me', as(stolen))).status, 401, 'replay after logout');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(user.id).n, 0);
});

test('session fixation: a token planted before login never becomes the logged-in session', async () => {
  const planted = '__Host-usr=s1.' + 'F'.repeat(43);
  await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: 'fixuser', password: 'fixpassword1' } });
  const lg = await call('/api/auth/login', { method: 'POST', body: { username: 'fixuser', password: 'fixpassword1' }, cookie: planted, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(lg.status, 200);
  assert.notEqual(cookieOf(lg), planted);
  assert.equal((await call('/api/me', as(planted))).status, 401);
  assert.equal((await call('/api/me', as(cookieOf(lg)))).status, 200);
  const a = await call('/api/auth/login', { method: 'POST', body: { username: 'fixuser', password: 'fixpassword1' }, headers: { 'cf-connecting-ip': nextIp() } });
  const b = await call('/api/auth/login', { method: 'POST', body: { username: 'fixuser', password: 'fixpassword1' }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.notEqual(cookieOf(a), cookieOf(b), 'every login gets a fresh random token');
});

test('cookie attributes: __Host- prefix, HttpOnly, Secure, SameSite=Strict, Path=/, no Domain; token is random and not derived from user data', async () => {
  const user = await mkUser('attruser');
  const lg = await call('/api/auth/login', { method: 'POST', body: { username: 'attruser', password: user.pass }, headers: { 'cf-connecting-ip': nextIp() } });
  const c = lg.setCookie;
  assert.match(c, /^__Host-usr=/); assert.match(c, /HttpOnly/); assert.match(c, /Secure/); assert.match(c, /SameSite=Strict/); assert.match(c, /Path=\//);
  assert.ok(!/Domain=/i.test(c));
  assert.ok(!c.includes(user.id), 'user id must not be embedded in the cookie');
  const ad = await call('/api/admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.match(ad.setCookie, /^__Host-adm=/); assert.match(ad.setCookie, /HttpOnly; Secure; SameSite=Strict/);
});

test('disabling, deleting or changing the password of an account ends its sessions immediately', async () => {
  const u1 = await mkUser('disableme'), u2 = await mkUser('deleteme'), u3 = await mkUser('pwchange');
  for (const u of [u1, u2, u3]) assert.equal((await call('/api/me', as(u.cookie))).status, 200);
  assert.equal((await call(`/api/admin/users/${u1.id}`, { method: 'PUT', cookie: s.admCookie, body: { enabled: false } })).status, 200);
  assert.equal((await call('/api/me', as(u1.cookie))).status, 401, 'disabled');
  const relog = await call('/api/auth/login', { method: 'POST', body: { username: 'disableme', password: u1.pass }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(relog.status, 403);
  assert.equal((await call(`/api/admin/users/${u2.id}`, { method: 'DELETE', cookie: s.admCookie })).status, 200);
  assert.equal((await call('/api/me', as(u2.cookie))).status, 401, 'deleted');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(u2.id).n, 0);
  assert.equal((await call(`/api/admin/users/${u3.id}`, { method: 'PUT', cookie: s.admCookie, body: { password: 'brand-new-pass-9' } })).status, 200);
  assert.equal((await call('/api/me', as(u3.cookie))).status, 401, 'old session after password change');
  const fresh = await call('/api/auth/login', { method: 'POST', body: { username: 'pwchange', password: 'brand-new-pass-9' }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(fresh.status, 200);
});

test('expired subscription blocks both existing sessions and new logins', async () => {
  const u = await mkUser('expiring');
  sql.exec(`UPDATE users SET expires_at=${Math.floor(Date.now() / 1000) - 10} WHERE id='${u.id}'`);
  assert.equal((await call('/api/me', as(u.cookie))).status, 401);
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'expiring', password: u.pass }, headers: { 'cf-connecting-ip': nextIp() } })).status, 403);
  const job = await call('/api/jobs', { method: 'POST', body: {}, ...as(u.cookie) });
  assert.equal(job.status, 401);
});

test('admin: logout, revoke-all, idle timeout and ADMIN_PASSWORD change all invalidate admin sessions', async () => {
  const login = async () => cookieOf(await call('/api/admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD }, headers: { 'cf-connecting-ip': nextIp() } }));
  const a = await login();
  assert.equal((await call('/api/admin/users', { cookie: a })).status, 200);
  await call('/api/admin/logout', { method: 'POST', cookie: a });
  assert.equal((await call('/api/admin/users', { cookie: a })).status, 401, 'after logout');

  const b = await login(), c = await login();
  const rv = await call('/api/admin/sessions/revoke', { method: 'POST', cookie: b, body: { scope: 'admin' } });
  assert.equal(rv.status, 200); assert.ok(rv.j.revoked.admin >= 2);
  assert.equal((await call('/api/admin/users', { cookie: b })).status, 401);
  assert.equal((await call('/api/admin/users', { cookie: c })).status, 401);

  const d = await login();
  sql.exec(`UPDATE sessions SET last_seen=${Math.floor(Date.now() / 1000) - 3 * 3600} WHERE kind='admin'`);
  assert.equal((await call('/api/admin/users', { cookie: d })).status, 401, 'idle > 2h');

  const e = await login();
  const rotated = { ...env, ADMIN_PASSWORD: 'a-different-admin-password' };
  const res = await worker_.fetch(new Request('https://x.test/api/admin/users', { headers: { cookie: e, 'cf-connecting-ip': nextIp() } }), rotated);
  assert.equal(res.status, 401, 'sessions are bound to the ADMIN_PASSWORD that issued them');
  s.admCookie = await login();
  Object.assign(s, { admCookie: s.admCookie });
});

test('revoking one user\'s sessions from the admin API leaves other users untouched', async () => {
  const adm2 = cookieOf(await call('/api/admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD }, headers: { 'cf-connecting-ip': nextIp() } }));
  const a = await mkUser('revokea'), b = await mkUser('revokeb');
  const r = await call(`/api/admin/users/${a.id}/revoke`, { method: 'POST', cookie: adm2, body: {} });
  assert.equal(r.status, 200); assert.equal(r.j.revoked, 1);
  assert.equal((await call('/api/me', as(a.cookie))).status, 401);
  assert.equal((await call('/api/me', as(b.cookie))).status, 200);
});

test('CSRF: state-changing requests need a same-origin Origin header', async () => {
  const u = await mkUser('csrfuser');
  const attempts = [
    { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } },
    { headers: { origin: 'https://evil.example' } },
    { headers: { origin: 'null' } },
    { headers: { origin: '', 'sec-fetch-site': 'same-site' } },
    { headers: { origin: 'https://x.test', 'sec-fetch-site': 'cross-site' } },
    { headers: { origin: 'https://x.test.evil.example' } },
  ];
  for (const a of attempts) {
    const r = await call('/api/me/colors', { method: 'POST', body: { hex: '#123456' }, cookie: u.cookie, headers: { 'cf-connecting-ip': nextIp(), ...a.headers } });
    assert.equal(r.status, 403, JSON.stringify(a.headers));
  }
  const noOrigin = await worker_.fetch(new Request('https://x.test/api/auth/logout', { method: 'POST', headers: { cookie: u.cookie, 'cf-connecting-ip': nextIp() } }), env);
  assert.equal(noOrigin.status, 403, 'missing Origin');
  assert.equal((await call('/api/me', as(u.cookie))).status, 200, 'CSRF-blocked logout must not log the victim out');
  const colors = await call('/api/me/colors', as(u.cookie));
  assert.equal(colors.j.colors.length, 0, 'no state change from forged requests');
  for (const path of ['/api/admin/users', '/api/admin/settings']) {
    const r = await call(path, { method: 'POST', body: { username: 'csrfadmin1', password: 'xxxxxxxx' }, cookie: s.admCookie, headers: { 'cf-connecting-ip': nextIp(), origin: 'https://evil.example' } });
    assert.equal(r.status, 403, path);
  }
});

test('brute force: per-account lockout per source IP, parallel guesses cannot slip past the counter', async () => {
  await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: 'victim01', password: 'correct-horse-1' } });
  const ip = nextIp();
  const attempt = (pw, ipx = ip) => call('/api/auth/login', { method: 'POST', body: { username: 'victim01', password: pw }, headers: { 'cf-connecting-ip': ipx } });
  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => attempt('wrong' + i)));
  const passed = burst.filter((r) => r.status === 401).length, limited = burst.filter((r) => r.status === 429).length;
  assert.equal(passed, 8, 'only 8 guesses per IP+account window reach the password check');
  assert.equal(limited, 22);
  assert.equal((await attempt('correct-horse-1')).status, 429, 'even the right password is refused while locked out');
  assert.equal((await attempt('correct-horse-1', nextIp())).status, 200, 'the real owner from another network is not locked out by the attacker');
});

test('password spraying: logging into your own account does not give back the per-IP budget', async () => {
  await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: 'sprayer1', password: 'my-own-password1' } });
  const ip = nextIp();
  let blockedAt = 0;
  for (let i = 1; i <= 140 && !blockedAt; i++) {
    const bad = await call('/api/auth/login', { method: 'POST', body: { username: 'target' + i, password: 'Summer2026!' }, headers: { 'cf-connecting-ip': ip } });
    if (bad.status === 429) { blockedAt = i; break; }
    const good = await call('/api/auth/login', { method: 'POST', body: { username: 'sprayer1', password: 'my-own-password1' }, headers: { 'cf-connecting-ip': ip } });
    if (good.status === 429) { blockedAt = i; break; }
  }
  assert.ok(blockedAt > 0 && blockedAt <= 70, `spray from one IP must be cut off (blocked at iteration ${blockedAt})`);
});

test('admin login: 8 wrong guesses per IP, then locked even for the correct password; failures leave no session', async () => {
  const ip = nextIp();
  const before = sql.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='admin'").get().n;
  const results = [];
  for (let i = 0; i < 12; i++) results.push((await call('/api/admin/login', { method: 'POST', body: { password: 'guess-' + i }, headers: { 'cf-connecting-ip': ip } })).status);
  assert.deepEqual(results, [401, 401, 401, 401, 401, 401, 401, 401, 429, 429, 429, 429]);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD }, headers: { 'cf-connecting-ip': ip } })).status, 429);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='admin'").get().n, before);
});

test('login does not reveal whether an account exists', async () => {
  await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: 'realperson', password: 'realpassword1' } });
  const a = await call('/api/auth/login', { method: 'POST', body: { username: 'realperson', password: 'wrongwrong' }, headers: { 'cf-connecting-ip': nextIp() } });
  const b = await call('/api/auth/login', { method: 'POST', body: { username: 'nobodyhere', password: 'wrongwrong' }, headers: { 'cf-connecting-ip': nextIp() } });
  assert.equal(a.status, b.status); assert.deepEqual(a.j, b.j);
  assert.ok(!('set-cookie' in {}) && !a.setCookie && !b.setCookie);
});

test('IDOR: user B cannot read, change, delete, finish or upload into user A\'s job, pack or colors', async () => {
  const A = await mkUser('alice01'), B = await mkUser('bobby01');
  const t = Math.floor(Date.now() / 1000), jobA = 'd'.repeat(32);
  sql.prepare("INSERT INTO jobs (id,status,created_at,updated_at,user_id,counted,plan) VALUES (?,?,?,?,?,1,'{\"roles\":[]}')").run(jobA, 'plan_ready', t, t, A.id);
  const pack = await call('/api/telegram-packs', { method: 'POST', ...as(A.cookie), body: { source_job_id: jobA, telegram_uid: '555000111', title: 'A pack', pack_link: 'AlicePack' } });
  assert.equal(pack.status, 200, JSON.stringify(pack.j));
  const packId = pack.j.id;
  const hdr = { 'content-type': 'application/octet-stream' };
  const tgs = H.makeTgs(1);
  const probes = [
    ['GET', `/api/jobs/${jobA}`], ['DELETE', `/api/jobs/${jobA}`], ['POST', `/api/jobs/${jobA}/retry`, {}], ['POST', `/api/jobs/${jobA}/complete`, {}],
    ['GET', `/api/telegram-packs/${packId}`], ['POST', `/api/telegram-packs/${packId}/start`, {}],
    ['GET', `/api/telegram-packs?source_job_id=${jobA}`],
  ];
  for (const [method, path, body] of probes) {
    const r = await call(path, { method, body, ...as(B.cookie) });
    assert.equal(r.status, 404, `${method} ${path} -> ${r.status} ${JSON.stringify(r.j).slice(0, 80)}`);
  }
  for (const act of ['files', 'replace']) {
    const r = await call(`/api/telegram-packs/${packId}/${act}?idx=0&name=x.tgs`, { method: 'POST', raw: tgs, headers: { ...hdr, 'cf-connecting-ip': nextIp() }, cookie: B.cookie });
    assert.equal(r.status, 404, act);
  }
  const created = await call('/api/telegram-packs', { method: 'POST', ...as(B.cookie), body: { source_job_id: jobA, telegram_uid: '555000111', title: 'stolen', pack_link: 'StolenPack' } });
  assert.equal(created.status, 404, 'B cannot build a pack from A\'s job');
  const colA = await call('/api/me/colors', { method: 'POST', ...as(A.cookie), body: { hex: '#ABCDEF', name: 'mine' } });
  assert.equal((await call(`/api/me/colors/${colA.j.color.id}`, { method: 'DELETE', ...as(B.cookie) })).status, 404);
  assert.equal((await call('/api/me/colors', as(B.cookie))).j.colors.length, 0);
  assert.equal((await call('/api/me/colors', as(A.cookie))).j.colors.length, 1);
  assert.equal(sql.prepare('SELECT packs_used FROM users WHERE id=?').get(A.id).packs_used, 0, 'B\'s /complete must not touch A\'s quota');
  assert.equal((await call(`/api/jobs/${jobA}`, as(A.cookie))).status, 200, 'A still has access');
});

test('mass assignment: extra fields in requests never change role, quota, identity or password hash', async () => {
  const u = await mkUser('massassign');
  const row = () => sql.prepare('SELECT * FROM users WHERE id=?').get(u.id);
  const before = row();
  const r = await call(`/api/admin/users/${u.id}`, { method: 'PUT', cookie: s.admCookie, body: { note: 'ok', id: 'x'.repeat(32), username: 'hacked', pass_hash: 'p1$1000$AAAAAAAAAAAAAAAAAAAAAA==$zzz', is_admin: true, created_at: 1 } });
  assert.equal(r.status, 200);
  const after = row();
  for (const f of ['id', 'username', 'pass_hash', 'created_at']) assert.equal(after[f], before[f], f);
  assert.equal(after.note, 'ok');
  assert.ok(!('pass_hash' in r.j.user) && !('is_admin' in r.j.user));
  const me = await call('/api/me', as(u.cookie));
  assert.ok(!JSON.stringify(me.j).includes('pass_hash'));
  const own = await call('/api/me', { method: 'PUT', body: { pack_limit: 99999, enabled: true }, ...as(u.cookie) });
  assert.ok([404, 405].includes(own.status));
  assert.equal(row().pack_limit, before.pack_limit);
});

test('deleting a user removes every row that belongs to them', async () => {
  const u = await mkUser('wipeme');
  const t = Math.floor(Date.now() / 1000);
  sql.prepare("INSERT INTO jobs (id,status,created_at,updated_at,user_id,counted) VALUES (?,?,?,?,?,1)").run('e'.repeat(32), 'plan_ready', t, t, u.id);
  await call('/api/me/colors', { method: 'POST', ...as(u.cookie), body: { hex: '#010203' } });
  const pk = await call('/api/telegram-packs', { method: 'POST', ...as(u.cookie), body: { source_job_id: 'e'.repeat(32), telegram_uid: '555000111', title: 'w', pack_link: 'WipePack' } });
  await call(`/api/telegram-packs/${pk.j.id}/files?idx=0&name=a.tgs`, { method: 'POST', raw: H.makeTgs(0), ...as(u.cookie), headers: { 'content-type': 'application/octet-stream', 'cf-connecting-ip': nextIp() } });
  assert.equal((await call(`/api/admin/users/${u.id}`, { method: 'DELETE', cookie: s.admCookie })).status, 200);
  for (const [tbl, col] of [['jobs', 'user_id'], ['user_colors', 'user_id'], ['tg_pack_jobs', 'user_id'], ['tg_pack_files', 'user_id'], ['sessions', 'user_id'], ['users', 'id']]) {
    assert.equal(sql.prepare(`SELECT COUNT(*) n FROM ${tbl} WHERE ${col}=?`).get(u.id).n, 0, tbl);
  }
});

test('SQL injection payloads in every input are treated as data', async () => {
  const u = await mkUser('sqliuser');
  const payloads = ["' OR '1'='1", "'; DROP TABLE users; --", "\" OR 1=1 --", "admin'--", "1; DELETE FROM jobs"];
  const usersBefore = sql.prepare('SELECT COUNT(*) n FROM users').get().n;
  for (const p of payloads) {
    assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: p, password: p }, headers: { 'cf-connecting-ip': nextIp() } })).status, 401);
    assert.equal((await call('/api/admin/login', { method: 'POST', body: { password: p }, headers: { 'cf-connecting-ip': nextIp() } })).status, 401);
    assert.equal((await call(`/api/telegram-packs?source_job_id=${encodeURIComponent(p)}`, as(u.cookie))).status, 400);
    assert.equal((await call(`/api/jobs/${encodeURIComponent(p)}`, as(u.cookie))).status, 404);
    assert.equal((await call('/api/me/colors', { method: 'POST', body: { hex: p, name: p }, ...as(u.cookie) })).status, 400);
    const col = await call('/api/me/colors', { method: 'POST', body: { hex: '#0A0B0C', name: p }, ...as(u.cookie) });
    assert.equal(col.status, 200);
    await call(`/api/me/colors/${col.j.color.id}`, { method: 'DELETE', ...as(u.cookie) });
  }
  const name = await call('/api/admin/users', { method: 'POST', cookie: s.admCookie, body: { username: "x'; DROP TABLE users;--", password: 'whatever123' } });
  assert.equal(name.status, 400);
  assert.ok(sql.prepare('SELECT COUNT(*) n FROM users').get().n >= usersBefore);
  assert.ok(sql.prepare("SELECT name FROM sqlite_master WHERE name IN ('users','jobs','keys','sessions','tg_pack_jobs')").all().length === 5);
});

test('path tricks cannot reach admin or private handlers', async () => {
  for (const p of ['/api/%2e%2e/api/admin/users', '/api/..%2fadmin/users', '/api/%252e%252e/admin/users', '/api//admin/../admin/users', '/api/admin%00/users', '/api/admin%5Cusers']) {
    const r = await call(p, { headers: { 'cf-connecting-ip': nextIp() } });
    assert.ok([400, 401, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.ok(!(r.j && r.j.users), p);
  }
});

test('responses carry hardening headers; no response redirects (no open redirect surface)', async () => {
  const r = await worker_.fetch(new Request('https://x.test/api/public', { headers: { 'cf-connecting-ip': nextIp() } }), env);
  const h = r.headers;
  assert.equal(h.get('x-content-type-options'), 'nosniff'); assert.equal(h.get('x-frame-options'), 'DENY');
  assert.match(h.get('content-security-policy'), /default-src 'self'/); assert.match(h.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(h.get('content-security-policy'), /object-src 'none'/); assert.ok(!/'unsafe-eval'/.test(h.get('content-security-policy')), "only 'wasm-unsafe-eval' (needed by potrace WASM) is allowed");
  assert.match(h.get('cache-control'), /no-store/); assert.match(h.get('strict-transport-security'), /max-age=/);
  const { readFileSync } = await import('node:fs');
  for (const f of ['../src/worker.js', '../public/app.js', '../public/entry.js', '../public/admin.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/Response\.redirect|status:\s*30[1278]|location\.(href|assign|replace)\s*=/.test(src), f);
  }
});

test('missing or weak ENC_KEY / ADMIN_PASSWORD fail closed (no random replacement key is ever generated)', async () => {
  for (const bad of [{ ENC_KEY: undefined }, { ENC_KEY: 'short' }, { ADMIN_PASSWORD: undefined }, { ADMIN_PASSWORD: 'short' }]) {
    const e2 = { ...env, ...bad };
    for (const [path, init] of [['/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'a', password: 'b' }) }], ['/api/me', {}], ['/api/admin/users', {}], ['/app.js', {}]]) {
      const res = await worker_.fetch(new Request('https://x.test' + path, { ...init, headers: { origin: 'https://x.test', 'content-type': 'application/json', 'cf-connecting-ip': nextIp() } }), e2);
      assert.equal(res.status, 500, `${JSON.stringify(Object.keys(bad))} ${path}`);
    }
  }
  const adminLoginNoPw = await worker_.fetch(new Request('https://x.test/api/admin/login', { method: 'POST', body: JSON.stringify({ password: '' }), headers: { origin: 'https://x.test', 'cf-connecting-ip': nextIp() } }), { ...env, ADMIN_PASSWORD: undefined });
  assert.equal(adminLoginNoPw.status, 500);
});
