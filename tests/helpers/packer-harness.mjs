import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import worker from '../../src/worker.js';

// ---------- D1 mock on node:sqlite ----------
const sqlite = new DatabaseSync(':memory:');
const conv = (v) => v instanceof ArrayBuffer ? new Uint8Array(v) : (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : (v === undefined ? null : v));
const outRow = (r) => { if (!r) return r; const o = {}; for (const [k, v] of Object.entries(r)) o[k] = v instanceof Uint8Array ? Array.from(v) : v; return o; };
class Stmt {
  constructor(sql) { this.sql = sql; this.args = []; }
  bind(...a) { const s = new Stmt(this.sql); s.args = a.map(conv); return s; }
  _st() { return sqlite.prepare(this.sql); }
  async run() { const r = this._st().run(...this.args); return { success: true, meta: { changes: Number(r.changes) } }; }
  async first() { return outRow(this._st().get(...this.args)) ?? null; }
  async all() { return { results: this._st().all().map(outRow), meta: {} }; }
  async _all() { return { results: this._st().all(...this.args).map(outRow) }; }
}
Stmt.prototype.all = async function () { return { results: this._st().all(...this.args).map(outRow), meta: {} }; };
const DB = {
  prepare: (sql) => new Stmt(sql),
  batch: async (stmts) => { sqlite.exec('BEGIN'); try { const out = []; for (const s of stmts) out.push(await s.run()); sqlite.exec('COMMIT'); return out; } catch (e) { sqlite.exec('ROLLBACK'); throw e; } },
};

// ---------- queue mock ----------
const queue = [];
export const delays = [];
const QUEUE = { send: async (b, o) => { queue.push(b); delays.push(o?.delaySeconds ?? 0); } };

// ---------- Telegram mock (strict, mirrors Bot API rules) ----------
export const tg = { uploads: new Map(), sets: new Map(), calls: [], messages: [], deletedMessages: [], callbackAnswers: [], webhookSecret: '', webhookUrl: '', failNext: null, botToken: '123456789:AAFakeTokenFakeTokenFakeToken_xx', bot: 'EmojiPackBot', startedUsers: new Set(['555000111']) };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.telegram.org') return realFetch(url, init);
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(u.pathname);
  const reply = (o, code = 200) => new Response(JSON.stringify(o), { status: code });
  if (!m || m[1] !== tg.botToken) return reply({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
  const method = m[2];
  let p = {}, files = {};
  const body = init.body;
  if (body instanceof FormData) { for (const [k, v] of body.entries()) { if (typeof v === 'string') p[k] = v; else files[k] = v; } }
  else if (body instanceof URLSearchParams) { for (const [k, v] of body.entries()) p[k] = v; }
  tg.calls.push({ method, p, files: Object.keys(files) });
  if (tg.failNext) { const f = tg.failNext; tg.failNext = null; if (f === 'throw') throw new TypeError('network'); return reply(f.body, f.code || 400); }
  const bad = (d, c = 400) => reply({ ok: false, error_code: c, description: 'Bad Request: ' + d }, c);
  switch (method) {
    case 'getMe': return reply({ ok: true, result: { id: 123456789, is_bot: true, username: tg.bot, first_name: 'x' } });
    case 'getChat': return tg.startedUsers.has(p.chat_id) ? reply({ ok: true, result: { id: Number(p.chat_id), type: 'private' } }) : bad('chat not found');
    case 'sendMessage': tg.messages.push(p); return reply({ ok: true, result: { message_id: tg.messages.length, chat: { id: Number(p.chat_id), type: 'private' } } });
    case 'setWebhook': tg.webhookSecret = p.secret_token; tg.webhookUrl = p.url; return reply({ ok: true, result: true });
    case 'answerCallbackQuery': tg.callbackAnswers.push(p); return reply({ ok: true, result: true });
    case 'deleteMessage': tg.deletedMessages.push(p); return reply({ ok: true, result: true });
    case 'getStickerSet': { const s = tg.sets.get(p.name); return s ? reply({ ok: true, result: { name: p.name, stickers: s.stickers } }) : bad('STICKERSET_INVALID'); }
    case 'uploadStickerFile': {
      if (!tg.startedUsers.has(p.user_id)) return bad('user not found');
      if (p.sticker_format !== 'animated') return bad('wrong sticker format');
      const f = files.sticker; if (!f) return bad('there is no sticker in the request');
      const buf = Buffer.from(await f.arrayBuffer());
      if (buf[0] !== 0x1f || buf[1] !== 0x8b) return bad('wrong file type');
      if (!/\.tgs$/.test(f.name || '')) return bad('wrong file type');
      const fid = 'FID' + (tg.uploads.size + 1); tg.uploads.set(fid, buf.length);
      return reply({ ok: true, result: { file_id: fid, file_unique_id: 'u' + fid } });
    }
    case 'createNewStickerSet': {
      for (const k of ['user_id', 'name', 'title', 'stickers']) if (!p[k]) return bad(`can't parse: missing ${k}`);
      if (!tg.startedUsers.has(p.user_id)) return bad('user not found');
      if (!p.name.toLowerCase().endsWith('_by_' + tg.bot.toLowerCase())) return bad('invalid sticker set name is specified');
      if (tg.sets.has(p.name)) return bad('sticker set name is already occupied');
      let arr; try { arr = JSON.parse(p.stickers); } catch { return bad("can't parse stickers JSON"); }
      for (const s of arr) { if (!s.format) return bad('sticker format must be non-empty'); if (!tg.uploads.has(s.sticker)) return bad('wrong file type'); if (!s.emoji_list?.length) return bad('emoji list empty'); }
      tg.sets.set(p.name, { stickers: arr.map((_, i) => ({ i })) });
      return reply({ ok: true, result: true });
    }
    case 'addStickerToSet': {
      const s = tg.sets.get(p.name); if (!s) return bad('STICKERSET_INVALID');
      if (!p.sticker) return bad("can't parse sticker");
      const st = JSON.parse(p.sticker);
      if (!tg.uploads.has(st.sticker)) return bad('wrong file type'); if (!st.format) return bad('sticker format must be non-empty');
      if (s.stickers.length >= 200) return bad('STICKERS_TOO_MUCH');
      s.stickers.push({ i: s.stickers.length }); return reply({ ok: true, result: true });
    }
  }
  return bad('method not found', 404);
};

export const env = { DB, QUEUE, ENC_KEY: 'k'.repeat(32) + 'ENCKEYforTests1234', ADMIN_PASSWORD: 'adminpassword123', ASSETS: { fetch: async () => new Response('asset') } };
let n = 0;
const ck = {};
export async function call(path, { method = 'GET', body, cookie, raw, headers = {} } = {}) {
  const h = { 'cf-connecting-ip': '1.2.3.4', origin: 'https://x.test', 'sec-fetch-site': 'same-origin', ...headers };
  if (cookie) h.cookie = cookie;
  let b;
  if (raw !== undefined) b = raw; else if (body !== undefined) { b = JSON.stringify(body); h['content-type'] = 'application/json'; }
  const res = await worker.fetch(new Request('https://x.test' + path, { method, body: b, headers: h }), env);
  let j; const t = await res.clone().text(); try { j = JSON.parse(t); } catch { j = t; }
  return { status: res.status, j, setCookie: res.headers.get('set-cookie') };
}
export async function drainQueue(max = 1000) {
  let steps = 0;
  while (queue.length && steps++ < max) {
    sqlite.exec("DELETE FROM settings WHERE k='tg_pack_cooldown_until'"); // simulate queue delays having elapsed
    const body = queue.shift(); let acked = false, retried = false;
    await worker.queue({ messages: [{ body, ack() { acked = true; }, retry() { retried = true; queue.push(body); } }] }, env);
    if (retried) { tg.retries = (tg.retries || 0) + 1; if (tg.retries > 20) break; }
  }
  return steps;
}
export const makeTgs = (i) => zlib.gzipSync(Buffer.from(JSON.stringify({ v: '5.5.2', fr: 60, ip: 0, op: 180, w: 512, h: 512, layers: [], i })));
export const worker_ = worker;
export const sql = sqlite;
export { queue };

export async function setup() {
  const adm = await call('/api/admin/login', { method: 'POST', body: { password: env.ADMIN_PASSWORD } });
  const admCookie = adm.setCookie.split(';')[0];
  const st = await call('/api/admin/settings', { method: 'POST', cookie: admCookie, body: { telegram_pack_bot_token: tg.botToken } });
  const us = await call('/api/admin/users', { method: 'POST', cookie: admCookie, body: { username: 'tester1', password: 'password1234', pack_limit: 50 } });
  const lg = await call('/api/auth/login', { method: 'POST', body: { username: 'tester1', password: 'password1234' } });
  const cookie = lg.setCookie.split(';')[0];
  const t = Math.floor(Date.now() / 1000);
  const jobId = 'a'.repeat(32);
  await DB.prepare("INSERT INTO jobs (id,status,created_at,updated_at,user_id,counted) VALUES (?,?,?,?,?,1)").bind(jobId, 'plan_ready', t, t, us.j.id).run();
  return { admCookie, cookie, userId: us.j.id, jobId, st, us, lg };
}
