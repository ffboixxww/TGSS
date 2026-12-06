// End-to-end packer tests: real Worker code + in-memory D1 (node:sqlite) + strict fake Telegram Bot API.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from './helpers/packer-harness.mjs';

const { tg, call, drainQueue, makeTgs, queue, worker_, env } = H;
const s = await H.setup();
const hdr = { 'content-type': 'application/octet-stream' };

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
