// End-to-end packer tests: real Worker code + in-memory D1 (node:sqlite) + strict fake Telegram Bot API.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as H from './helpers/packer-harness.mjs';

const { tg, call, drainQueue, makeTgs, queue, worker_, env } = H;
const s = await H.setup();
const hdr = { 'content-type': 'application/octet-stream' };
beforeEach(() => { H.sql.exec("DELETE FROM settings WHERE k='tg_pack_cooldown_until'; DELETE FROM rl WHERE k LIKE 'tgpack:%'"); queue.length = 0; });

async function mk(n, name, uid = '555000111') {
  const c = await call('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: uid, title: 'T', pack_link: name } });
  if (c.status !== 200) return { c };
  const id = c.j.id;
  for (let i = 0; i < n; i++) {
    const r = await call(`/api/telegram-packs/${id}/files?idx=${i}&name=E${i}.tgs`, { method: 'POST', cookie: s.cookie, raw: makeTgs(i), headers: hdr });
    assert.equal(r.status, 200, `upload ${i}: ${JSON.stringify(r.j)}`);
  }
  const st = await call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} });
  assert.equal(st.status, 200);
  return { c, id };
}
const state = async (id) => (await call(`/api/telegram-packs/${id}`, { cookie: s.cookie })).j;
const deliver = async () => { const body = queue.shift(); let retried = false; await worker_.queue({ messages: [{ body, ack() {}, retry() { retried = true; queue.push(body); } }] }, env); return retried; };
const withFetch = (fn, run) => { const f0 = globalThis.fetch; globalThis.fetch = (u, i) => fn(f0, u, i); return run().finally(() => { globalThis.fetch = f0; }); };

test('happy path builds the whole pack and notifies the user', async () => {
  const { id } = await mk(5, 'https://t.me/addemoji/HappyPack');
  await drainQueue();
  const st = await state(id);
  assert.equal(st.status, 'done'); assert.equal(st.done, 5);
  assert.equal(tg.sets.get('HappyPack_by_EmojiPackBot').stickers.length, 5);
  assert.ok(tg.messages.length >= 1);
});

test('two 200-file packs in the same hour are not blocked by the upload rate limit', async () => {
  for (const name of ['Big1', 'Big2']) {
    const { id } = await mk(200, name);
    await drainQueue(5000);
    const st = await state(id);
    assert.equal(st.status, 'done'); assert.equal(st.done, 200);
  }
});

test('lost Telegram response: job recovers without duplicates and without stalling in "processing"', async () => {
  const { id } = await mk(3, 'LostPack');
  await deliver();
  let n = 0;
  await withFetch(async (f0, u, i) => { if (String(u).includes('addStickerToSet') && n++ === 0) { await f0(u, i); throw new TypeError('lost'); } return f0(u, i); }, () => deliver());
  await drainQueue();
  const st = await state(id);
  assert.equal(st.status, 'done');
  assert.equal(tg.sets.get('LostPack_by_EmojiPackBot').stickers.length, 3);
});

test('lost response on the LAST sticker still finishes the job', async () => {
  const { id } = await mk(2, 'LostLast');
  await deliver();
  let n = 0;
  await withFetch(async (f0, u, i) => { if (String(u).includes('addStickerToSet') && n++ === 0) { await f0(u, i); throw new TypeError('lost'); } return f0(u, i); }, () => deliver());
  await drainQueue();
  const st = await state(id);
  assert.equal(st.status, 'done'); assert.equal(st.done, 2);
});

test('Telegram 429 re-queues the job with a delay and finishes later', async () => {
  const { id } = await mk(3, 'FloodPack');
  await deliver();
  tg.failNext = { code: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 3', parameters: { retry_after: 3 } } };
  await deliver();
  assert.equal((await state(id)).status, 'queued');
  assert.equal(queue.length, 1);
  await drainQueue();
  assert.equal((await state(id)).status, 'done');
});

test('network error on add => retry, no duplicate sticker', async () => {
  const { id } = await mk(3, 'NetPack');
  await deliver();
  let n = 0;
  const retried = await withFetch(async (f0, u, i) => { if (String(u).includes('addStickerToSet') && n++ === 0) throw new TypeError('net'); return f0(u, i); }, () => deliver());
  assert.ok(retried);
  await drainQueue();
  assert.equal((await state(id)).status, 'done');
  assert.equal(tg.sets.get('NetPack_by_EmojiPackBot').stickers.length, 3);
});

test('existing pack name fails cleanly; permanent Telegram error fails the job', async () => {
  const a = await mk(2, 'HappyPack'); await drainQueue();
  const st = await state(a.id);
  assert.equal(st.status, 'failed'); assert.match(st.error, /وجود دارد/);
  const b = await mk(3, 'RejectPack'); await deliver();
  tg.failNext = { code: 400, body: { ok: false, error_code: 400, description: 'Bad Request: STICKER_VIDEO_BIG' } };
  // failNext hits getStickerSet first (non-network error with done>0 -> job stays retryable) – clear it and fail the add itself
  tg.failNext = null;
  let n = 0;
  await withFetch(async (f0, u, i) => (String(u).includes('addStickerToSet') && n++ === 0) ? new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: STICKER_VIDEO_BIG' }), { status: 400 }) : f0(u, i), () => deliver());
  const sb = await state(b.id);
  assert.equal(sb.status, 'failed'); assert.match(sb.error, /STICKER_VIDEO_BIG/);
});

test('user who did not press Start gets a clear 400', async () => {
  const r = await mk(1, 'NoStart', '999999999');
  assert.equal(r.c.status, 400);
});

test('retention: done pack data is wiped at once; job+files deleted 24h after completion, not before', async () => {
  const { id } = await mk(3, 'RetainPack');
  await drainQueue();
  assert.equal((await state(id)).status, 'done');
  const rows = H.sql.prepare('SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=? AND data IS NOT NULL').get(id);
  assert.equal(rows.n, 0);
  // created long ago but finished just now -> must survive
  const t = Math.floor(Date.now() / 1000);
  H.sql.prepare('UPDATE tg_pack_jobs SET created_at=? WHERE id=?').run(t - 3 * 86400, id);
  await worker_.scheduled({}, env);
  assert.equal(H.sql.prepare('SELECT COUNT(*) n FROM tg_pack_jobs WHERE id=?').get(id).n, 1);
  // finished more than 24h ago -> deleted together with its file rows
  H.sql.prepare('UPDATE tg_pack_jobs SET updated_at=? WHERE id=?').run(t - 86400 - 60, id);
  await worker_.scheduled({}, env);
  assert.equal(H.sql.prepare('SELECT COUNT(*) n FROM tg_pack_jobs WHERE id=?').get(id).n, 0);
  assert.equal(H.sql.prepare('SELECT COUNT(*) n FROM tg_pack_files WHERE pack_id=?').get(id).n, 0);
});

test('bot messages the user when the pack fails (permanent error, existing name, stuck job)', async () => {
  tg.messages.length = 0;
  const a = await mk(2, 'RetainPack2'); await drainQueue();
  const b = await mk(2, 'RetainPack2'); await drainQueue();
  assert.equal((await state(b.id)).status, 'failed');
  assert.ok(tg.messages.some((m) => /❌/.test(m.text) && /وجود دارد/.test(m.text)), 'existing-name notice');
  tg.messages.length = 0;
  const c = await mk(3, 'RejectMsg'); await deliver();
  let n = 0;
  await withFetch(async (f0, u, i) => (String(u).includes('addStickerToSet') && n++ === 0) ? new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: STICKER_VIDEO_BIG' }), { status: 400 }) : f0(u, i), () => deliver());
  assert.ok(tg.messages.some((m) => /STICKER_VIDEO_BIG/.test(m.text) && String(m.chat_id) === '555000111'), 'permanent-error notice');
  tg.messages.length = 0;
  const d = await mk(2, 'StuckPack');
  H.sql.prepare('UPDATE tg_pack_jobs SET updated_at=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 4 * 3600, d.id);
  queue.length = 0;
  await worker_.scheduled({}, env);
  assert.equal((await state(d.id)).status, 'failed');
  assert.ok(tg.messages.some((m) => /طول کشید/.test(m.text)), 'stuck notice');
});

test('stored bytes round-trip exactly and are uploaded via uploadStickerFile (not attach://)', async () => {
  tg.calls.length = 0;
  const { id } = await mk(2, 'RoundTrip'); await drainQueue();
  assert.equal((await state(id)).status, 'done');
  assert.ok(tg.calls.some((c) => c.method === 'uploadStickerFile' && c.files.includes('sticker')));
  assert.ok(tg.calls.filter((c) => c.method === 'createNewStickerSet' || c.method === 'addStickerToSet').every((c) => c.files.length === 0));
});

test('corrupted stored data is caught before Telegram with a clear diagnostic', async () => {
  const { id } = await mk(1, 'CorruptPack', '555000111').catch(() => ({}));
  // create is rate-limit safe here; corrupt the row after upload but before delivery
  const c = await call('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: '555000111', title: 'T', pack_link: 'CorruptPack2' } });
  const pid = c.j.id;
  await call(`/api/telegram-packs/${pid}/files?idx=0&name=E0.tgs`, { method: 'POST', cookie: s.cookie, raw: makeTgs(0), headers: hdr });
  H.sql.prepare("UPDATE tg_pack_files SET data='AAAA' WHERE pack_id=?").run(pid);
  await call(`/api/telegram-packs/${pid}/start`, { method: 'POST', cookie: s.cookie, body: {} });
  await drainQueue();
  const st = await state(pid);
  assert.equal(st.status, 'failed'); assert.match(st.error, /خراب است/);
});

test('rate-limit friendliness: no getStickerSet per sticker, paced sends, adaptive slowdown after 429', async () => {
  tg.calls.length = 0; H.delays.length = 0;
  const { id } = await mk(6, 'PacedPack'); await drainQueue();
  assert.equal((await state(id)).status, 'done');
  assert.ok(tg.calls.filter((c) => c.method === 'getStickerSet').length <= 1, 'getStickerSet only for first sticker');
  assert.ok(H.delays.filter((d) => d >= 2).length >= 5, 'sends are spaced by a delay');
  // 429 => waits retry_after, bumps pace, pushes updated_at forward so cron cannot re-queue early
  const p2 = await mk(3, 'PacedPack2'); await deliver();
  H.delays.length = 0;
  let n = 0;
  await withFetch(async (f0, u, i) => (String(u).includes('uploadStickerFile') && n++ === 0) ? new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 30', parameters: { retry_after: 30 } }), { status: 429 }) : f0(u, i), () => deliver());
  assert.ok(H.delays.includes(31));
  const row = H.sql.prepare('SELECT pace, updated_at, status FROM tg_pack_jobs WHERE id=?').get(p2.id);
  assert.equal(row.status, 'queued'); assert.equal(row.pace, 6);
  assert.ok(row.updated_at > Math.floor(Date.now() / 1000) + 25);
  await worker_.scheduled({}, env);
  assert.equal(queue.length, 1, 'cron must not add a duplicate message during the flood wait');
  await drainQueue();
  assert.equal((await state(p2.id)).status, 'done');
});

test('long Telegram flood wait (hours) is honored in full and shared across jobs; not failed by the stuck rule', async () => {
  const a = await mk(3, 'LongFlood1'); await deliver();
  H.delays.length = 0;
  let n = 0;
  await withFetch(async (f0, u, i) => (String(u).includes('uploadStickerFile') && n++ === 0) ? new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 7200', parameters: { retry_after: 7200 } }), { status: 429 }) : f0(u, i), () => deliver());
  assert.ok(H.delays.includes(7201), 'waits the full 7200s, not a capped value');
  // a second user job must not touch Telegram during the cooldown
  const b = await mk(2, 'LongFlood2');
  tg.calls.length = 0;
  await deliver(); // a's queued message was already consumed; this delivers b's start message
  assert.equal(tg.calls.filter((c) => /Sticker/.test(c.method)).length, 0, 'no Telegram sticker calls during cooldown');
  assert.equal((await state(b.id)).status, 'queued');
  // cron must neither re-queue early nor fail the waiting job
  await worker_.scheduled({}, env);
  assert.equal((await state(a.id)).status, 'queued');
});

test('creation pre-check: Telegram 429 on getChat does not block the user with a fake "invalid token" error', async () => {
  const c = await withFetch(async (f0, u, i) => String(u).includes('getChat') ? new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 9', parameters: { retry_after: 9 } }), { status: 429 }) : f0(u, i),
    () => call('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: '555000111', title: 'T', pack_link: 'PreCheck429' } }));
  assert.equal(c.status, 200, JSON.stringify(c.j));
});
