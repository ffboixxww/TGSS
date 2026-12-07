// Pack download by Telegram link: synthetic Telegram API only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAnyPackName } from '../src/telegram-pack-utils.js';
import * as H from './helpers/packer-harness.mjs';
const { call, tg, sql } = H;
const f0 = globalThis.fetch; const seen = [];
const tgs = (i) => H.makeTgs(i);
const SET = { name: 'dlpack', title: 'My <b>Pack</b>', stickers: [
  { file_id: 'F0', is_animated: true, emoji: '😀' }, { file_id: 'F1', is_animated: true, emoji: '😍' },
  { file_id: 'FV', is_animated: false, is_video: true, emoji: '🎬' }, { file_id: 'FB', is_animated: true, emoji: '⚠️' }, { file_id: 'FT', is_animated: true, emoji: '🔗' } ] };
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url)); if (u.hostname !== 'api.telegram.org') return f0(url, init);
  seen.push({ url: u.pathname, redirect: init.redirect });
  let m = /^\/bot([^/]+)\/getStickerSet$/.exec(u.pathname);
  if (m && m[1] === tg.botToken) { const n = init.body.get('name'); return n === 'dlpack' ? Response.json({ ok: true, result: SET }) : Response.json({ ok: false, error_code: 400, description: 'Bad Request: STICKERSET_INVALID' }, { status: 400 }); }
  m = /^\/bot([^/]+)\/getFile$/.exec(u.pathname);
  if (m && m[1] === tg.botToken) { const id = init.body.get('file_id'); const path = id === 'FT' ? '../../etc/passwd' : `stickers/${id}.tgs`; return Response.json({ ok: true, result: { file_path: path } }); }
  m = /^\/file\/bot([^/]+)\/stickers\/(\w+)\.tgs$/.exec(u.pathname);
  if (m && m[1] === tg.botToken) return m[2] === 'FB' ? new Response(Buffer.alloc(300000, 0x1f)) : new Response(tgs(Number(m[2].replace(/\D/g, '')) || 0));
  return f0(url, init);
};
const s = await H.setup();
const post = (path, body, cookie = s.cookie, ip = '198.18.0.' + Math.floor(Math.random() * 200)) => call('/api/emoji-download/' + path, { method: 'POST', body, cookie, headers: { 'cf-connecting-ip': ip } });

test('link parser accepts only official Telegram pack links', () => {
  for (const v of ['https://t.me/addemoji/Pack_1', 'https://t.me/addstickers/Pack_1', 'http://telegram.me/addemoji/Pack_1/', 'tg://addemoji?set=Pack_1', 't.me/addemoji/Pack_1', 'addemoji/Pack_1', 'Pack_1', '  https://t.me/addemoji/Pack_1?x=1  ']) assert.deepEqual(parseAnyPackName(v), { ok: true, name: 'Pack_1' }, v);
  for (const v of ['', 'https://evil.example/addemoji/Pack', 'https://t.me.evil.example/addemoji/Pack', 'https://user@t.me/addemoji/Pack', 'https://t.me/joinchat/abc', 'https://t.me/addemoji/', 'https://t.me/addemoji/1bad', 'tg://resolve?domain=x', "x'; DROP TABLE users;--", 'a'.repeat(65), 'file:///etc/passwd']) assert.equal(parseAnyPackName(v).ok, false, v);
});
test('requires a login, never works anonymously', async () => {
  assert.equal((await post('info', { link: 'dlpack' }, null)).status, 401);
  assert.equal((await post('files', { link: 'dlpack', indices: [0] }, null)).status, 401);
});
test('lists the pack and marks which emojis are downloadable', async () => {
  const r = await post('info', { link: 'https://t.me/addemoji/dlpack' });
  assert.equal(r.status, 200);
  assert.equal(r.j.total, 5); assert.equal(r.j.downloadable, 4);
  assert.equal(r.j.items[2].ok, false);
  assert.ok(!JSON.stringify(r.j).includes(tg.botToken) && !JSON.stringify(r.j).includes('file_id'));
  assert.equal((await post('info', { link: 'https://t.me/addemoji/nopack' })).status, 404);
  assert.equal((await post('info', { link: 'https://evil.example/addemoji/dlpack' })).status, 400);
});
test('downloads real TGS bytes in batches; bad items fail alone; token and redirects are safe', async () => {
  seen.length = 0;
  const r = await post('files', { link: 'dlpack', indices: [0, 1, 2, 3, 4, 1, -1, 99] });
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.j.files.map((f) => [f.i, f]));
  assert.deepEqual(r.j.files.map((f) => f.i), [0, 1, 2, 3, 4], 'duplicates and out-of-range indices dropped');
  for (const i of [0, 1]) { const b = Buffer.from(by[i].data, 'base64'); assert.equal(b[0], 0x1f); assert.equal(b[1], 0x8b); assert.deepEqual(b, tgs(i)); }
  assert.equal(by[2].ok, false); assert.equal(by[3].ok, false, 'oversize file refused'); assert.equal(by[4].ok, false, 'path traversal from Telegram refused');
  assert.ok(!JSON.stringify(r.j).includes(tg.botToken));
  assert.ok(seen.filter((x) => x.url.startsWith('/file/')).every((x) => x.redirect === 'manual'));
  assert.ok(!seen.some((x) => x.url.includes('passwd')));
  assert.equal((await post('files', { link: 'dlpack', indices: [] })).status, 400);
  assert.equal((await post('files', { link: 'dlpack', indices: ['x'] })).status, 400);
  const many = await post('files', { link: 'dlpack', indices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
  assert.ok(many.j.files.length <= 8);
});
test('rate limited per user', async () => {
  const codes = []; for (let i = 0; i < 45; i++) codes.push((await post('info', { link: 'dlpack' }, s.cookie, '198.19.0.1')).status);
  assert.equal(codes.filter((c) => c === 429).length > 0, true);
});
test('unavailable when the admin has not configured the bot', async () => {
  sql.exec("DELETE FROM rl WHERE k LIKE 'dl%'");
  const keep = sql.prepare("SELECT v FROM settings WHERE k='telegram_pack_bot_token_enc'").get().v;
  sql.prepare("DELETE FROM settings WHERE k='telegram_pack_bot_token_enc'").run();
  assert.equal((await post('info', { link: 'dlpack' })).status, 503);
  sql.prepare("INSERT INTO settings (k,v) VALUES ('telegram_pack_bot_token_enc',?)").run(keep);
});
