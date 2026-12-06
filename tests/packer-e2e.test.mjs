// End-to-end packer tests: real Worker code + in-memory D1 (node:sqlite) + strict fake Telegram Bot API.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import * as H from './helpers/packer-harness.mjs';

const { tg, call, drainQueue, makeTgs, queue, worker_, env, markQueueMessageDue } = H;
const s = await H.setup();
const hdr = { 'content-type': 'application/octet-stream' };

async function mk(n, name, uid = '555000111', autoStart = true) {
  // Keep pack creation tests independent of the production per-user hourly limiter.
  H.sql.prepare("DELETE FROM rl WHERE k=?").run('tgpack:create:' + s.userId);
  const c = await call('/api/telegram-packs', { method: 'POST', cookie: s.cookie, body: { source_job_id: s.jobId, telegram_uid: uid, title: 'T', pack_link: name } });
  if (c.status !== 200) return { c };
  const id = c.j.id;
  for (let i = 0; i < n; i++) {
    const r = await call(`/api/telegram-packs/${id}/files?idx=${i}&name=E${i}.tgs`, { method: 'POST', cookie: s.cookie, raw: makeTgs(i), headers: hdr });
    assert.equal(r.status, 200, `upload ${i}: ${JSON.stringify(r.j)}`);
  }
  if (autoStart) {
    const st = await call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} });
    assert.equal(st.status, 200);
  }
  return { c, id };
}
const state = async (id) => (await call(`/api/telegram-packs/${id}`, { cookie: s.cookie })).j;
const deliver = async () => { const body = queue.shift(); let retried = false; await markQueueMessageDue(body); await worker_.queue({ messages: [{ body, ack() {}, retry(opts = {}) { retried = true; H.delays.push(opts?.delaySeconds ?? 0); queue.push(body); } }] }, env); return retried; };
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
  H.sql.prepare('UPDATE tg_pack_jobs SET created_at=? WHERE id=?').run(Math.floor(Date.now() / 1000) - 4 * 3600, d.id);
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


test('rejects malformed and non-TGS uploads on the server before storing bytes', async () => {
  const { id } = await mk(0, 'BadTgs', '555000111', false);
  const badJson = await call(`/api/telegram-packs/${id}/files?idx=0&name=Bad.tgs`, {
    method: 'POST', cookie: s.cookie, raw: zlib.gzipSync(Buffer.from('{not json')),
    headers: { ...hdr, 'content-type': 'application/octet-stream' }
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.j.error, /خراب است/);
  const wrongDims = zlib.gzipSync(Buffer.from(JSON.stringify({ tgs: 1, w: 256, h: 512, fr: 60, ip: 0, op: 60, layers: [] })));
  const badDims = await call(`/api/telegram-packs/${id}/files?idx=0&name=Wrong.tgs`, {
    method: 'POST', cookie: s.cookie, raw: wrongDims, headers: { ...hdr, 'content-type': 'application/octet-stream' }
  });
  assert.equal(badDims.status, 400);
  assert.match(badDims.j.error, /۵۱۲/);
  const noTgs = zlib.gzipSync(Buffer.from(JSON.stringify({ w: 512, h: 512, fr: 60, ip: 0, op: 60, layers: [] })));
  const missingFlag = await call(`/api/telegram-packs/${id}/files?idx=0&name=NoFlag.tgs`, {
    method: 'POST', cookie: s.cookie, raw: noTgs, headers: { ...hdr, 'content-type': 'application/octet-stream' }
  });
  assert.equal(missingFlag.status, 400);
  assert.match(missingFlag.j.error, /tgs:1/);
});

test('bounds streamed upload bodies even without Content-Length', async () => {
  const { id } = await mk(0, 'Oversize', '555000111', false);
  const huge = new Uint8Array(65537);
  huge[0] = 0x1f; huge[1] = 0x8b;
  const r = await call(`/api/telegram-packs/${id}/files?idx=0&name=Huge.tgs`, {
    method: 'POST', cookie: s.cookie, raw: huge, headers: { ...hdr, 'content-type': 'application/octet-stream' }
  });
  assert.equal(r.status, 413);
});

test('start transition is atomic and duplicate start cannot enqueue duplicate work', async () => {
  const { id } = await mk(2, 'StartRace', '555000111', false);
  const before = queue.length;
  const [a, b] = await Promise.all([
    call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} }),
    call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} })
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(queue.length - before, 1);
  await drainQueue();
});

test('does not process a queued pack before its Telegram retry deadline', async () => {
  const { id } = await mk(2, 'RetryDeadline');
  await deliver();
  tg.failNext = { code: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 40', parameters: { retry_after: 40 } } };
  await deliver();
  const row = H.sql.prepare('SELECT status, updated_at FROM tg_pack_jobs WHERE id=?').get(id);
  assert.equal(row.status, 'queued');
  const before = queue.length;
  const body = { kind: 'tgpack', id };
  await worker_.queue({ messages: [{ body, ack() {}, retry() { throw new Error('must not retry'); } }] }, env);
  assert.equal(queue.length, before);
  assert.equal((await state(id)).done, 1);
  assert.ok(row.updated_at > Math.floor(Date.now()/1000) + 30);
  await drainQueue();
});


test('queue send failure after a sticker preserves the due time and recovers', async () => {
  const { id } = await mk(3, 'QueueSendFailure');
  H.failNextQueueSend();
  const retried = await deliver();
  assert.equal(retried, true);
  const row = H.sql.prepare('SELECT status, done, updated_at FROM tg_pack_jobs WHERE id=?').get(id);
  assert.equal(row.status, 'queued');
  assert.equal(row.done, 1);
  assert.ok(row.updated_at > Math.floor(Date.now()/1000));
  assert.ok(H.delays.at(-1) >= 4);
  await drainQueue();
  assert.equal((await state(id)).status, 'done');
});

test('start survives a queue outage and Cron recovers the durable queued job', async () => {
  const { id } = await mk(1, 'StartQueueOutage', '555000111', false);
  H.failNextQueueSend();
  const started = await call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} });
  assert.equal(started.status, 202);
  assert.equal(started.j.queue_pending, true);
  assert.equal((await state(id)).status, 'queued');
  assert.equal(queue.length, 0);
  await worker_.scheduled({}, env);
  assert.equal(queue.length, 1);
  await drainQueue();
  assert.equal((await state(id)).status, 'done');
});


test('permanent getStickerSet errors after pack creation fail clearly instead of retrying for hours', async () => {
  const { id } = await mk(2, 'MissingSet');
  await deliver();
  H.sql.prepare('UPDATE tg_pack_jobs SET inflight_idx=1,inflight_count=1 WHERE id=?').run(id);
  tg.failNext = { code: 400, body: { ok: false, error_code: 400, description: 'Bad Request: STICKERSET_INVALID' } };
  await deliver();
  const st = await state(id);
  assert.equal(st.status, 'failed');
  assert.match(st.error, /پک قبلی در تلگرام پیدا نشد/);
});

test('honors Telegram retry_after values greater than ten minutes', async () => {
  const { id } = await mk(1, 'LongFlood');
  tg.failNext = { code: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1200 } } };
  await deliver();
  const row = H.sql.prepare('SELECT status, updated_at FROM tg_pack_jobs WHERE id=?').get(id);
  assert.equal(row.status, 'queued');
  assert.ok(row.updated_at > Math.floor(Date.now()/1000) + 1190);
  assert.ok(H.delays.at(-1) >= 1201);
  queue.length = 0;
});


test('rejects oversized gzip expansion, overlong animation, and raster assets', async () => {
  const { id } = await mk(0, 'TgsLimits', '555000111', false);
  const oversizedExpansion = zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024 + 1, 0));
  const bomb = await call(`/api/telegram-packs/${id}/files?idx=0&name=Bomb.tgs`, {
    method: 'POST', cookie: s.cookie, raw: oversizedExpansion, headers: hdr
  });
  assert.equal(bomb.status, 400);
  assert.match(bomb.j.error, /بیش از حد مجاز/);
  const longAnimation = zlib.gzipSync(Buffer.from(JSON.stringify({ tgs: 1, w: 512, h: 512, fr: 60, ip: 0, op: 181, layers: [] })));
  const long = await call(`/api/telegram-packs/${id}/files?idx=0&name=Long.tgs`, {
    method: 'POST', cookie: s.cookie, raw: longAnimation, headers: hdr
  });
  assert.equal(long.status, 400);
  assert.match(long.j.error, /مدت یا نرخ فریم/);
  const raster = zlib.gzipSync(Buffer.from(JSON.stringify({ tgs: 1, w: 512, h: 512, fr: 60, ip: 0, op: 60, layers: [], assets: [{ id: 'img_0', p: 'https://example.com/a.png' }] })));
  const image = await call(`/api/telegram-packs/${id}/files?idx=0&name=Image.tgs`, {
    method: 'POST', cookie: s.cookie, raw: raster, headers: hdr
  });
  assert.equal(image.status, 400);
  assert.match(image.j.error, /منبع تصویر/);
});


test('upload racing with start cannot append an uncounted file after manifest freeze', async () => {
  const { id } = await mk(1, 'UploadStartRace', '555000111', false);
  const [upload, started] = await Promise.all([
    call(`/api/telegram-packs/${id}/files?idx=1&name=Late.tgs`, { method: 'POST', cookie: s.cookie, raw: makeTgs(99), headers: hdr }),
    call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} })
  ]);
  assert.equal(started.status, 200);
  assert.ok(upload.status === 200 || upload.status === 409);
  const st = await state(id);
  const fileCount = H.sql.prepare('SELECT COUNT(*) AS n FROM tg_pack_files WHERE pack_id=?').get(id).n;
  assert.equal(fileCount, st.total);
  await drainQueue();
  assert.equal((await state(id)).status, 'done');
});


test('only an uploading pack can be cancelled; its file rows are removed immediately', async () => {
  const { id } = await mk(1, 'CancelUpload', '555000111', false);
  const cancelled = await call(`/api/telegram-packs/${id}`, { method: 'DELETE', cookie: s.cookie });
  assert.equal(cancelled.status, 200);
  assert.equal((await state(id)).status, 'cancelled');
  assert.equal(H.sql.prepare('SELECT COUNT(*) AS n FROM tg_pack_files WHERE pack_id=?').get(id).n, 0);
  const start = await call(`/api/telegram-packs/${id}/start`, { method: 'POST', cookie: s.cookie, body: {} });
  assert.equal(start.status, 409);

  const { id: queuedId } = await mk(1, 'CannotCancelQueued');
  const refused = await call(`/api/telegram-packs/${queuedId}`, { method: 'DELETE', cookie: s.cookie });
  assert.equal(refused.status, 409);
  await drainQueue();
  H.sql.prepare('UPDATE tg_pack_jobs SET updated_at=? WHERE id=?').run(Math.floor(Date.now()/1000) - 86401, id);
  await worker_.scheduled({}, env);
  assert.equal(H.sql.prepare('SELECT COUNT(*) AS n FROM tg_pack_jobs WHERE id=?').get(id).n, 0);
});
