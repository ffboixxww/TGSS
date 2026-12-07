// End-to-end scale regression for Telegram-link downloads: 10, 100 and 200 TGS files.
// Telegram is mocked; this verifies the real Worker routes, batching, base64 transport and bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import * as H from './helpers/packer-harness.mjs';

const { call, tg } = H;
const originalFetch = globalThis.fetch;
let activeSize = 0;
let stickerSetCalls = 0;
let getFileCalls = 0;
let fileDownloadCalls = 0;
let retryGetFileOnce = null;
let retryDownloadOnce = null;
const fileBytes = new Map();

// Use realistic TGS-like gzip payloads (roughly 25–26 KB each) so the 200-item
// case exercises multi-megabyte transfers rather than only tiny fixtures.
for (let i = 0; i < 200; i++) {
  const lottie = JSON.stringify({
    v: '5.5.2', fr: 60, ip: 0, op: 180, w: 512, h: 512, layers: [],
    // Random bytes avoid unrealistic compression ratios in the transport test.
    payload: randomBytes(25000).toString('base64'),
    test_index: i,
  });
  fileBytes.set(`F${i}`, gzipSync(Buffer.from(lottie)));
}

const packSet = () => ({
  name: 'scale_pack',
  title: 'Scale Test Pack',
  stickers: Array.from({ length: activeSize }, (_, i) => ({
    file_id: `F${i}`, is_animated: true, emoji: '😀',
  })),
});

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.telegram.org') return originalFetch(url, init);

  const method = /^\/bot[^/]+\/(\w+)$/.exec(u.pathname)?.[1];
  if (method === 'getStickerSet') {
    stickerSetCalls++;
    return Response.json({ ok: true, result: packSet() });
  }
  if (method === 'getFile') {
    getFileCalls++;
    const id = String(init.body?.get?.('file_id') || '');
    if (id === retryGetFileOnce) {
      retryGetFileOnce = null;
      return Response.json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } }, { status: 429 });
    }
    if (!fileBytes.has(id)) return Response.json({ ok: false, error_code: 400, description: 'Bad Request: file not found' }, { status: 400 });
    return Response.json({ ok: true, result: { file_path: `stickers/${id}.tgs` } });
  }
  const match = /^\/file\/bot[^/]+\/stickers\/(F\d+)\.tgs$/.exec(u.pathname);
  if (match) {
    fileDownloadCalls++;
    if (match[1] === retryDownloadOnce) {
      retryDownloadOnce = null;
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '3' } });
    }
    const bytes = fileBytes.get(match[1]);
    return new Response(bytes, { headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) } });
  }
  return originalFetch(url, init);
};

const session = await H.setup();
const post = (kind, body) => call(`/api/emoji-download/${kind}`, {
  method: 'POST',
  cookie: session.cookie,
  body,
  headers: { 'cf-connecting-ip': '198.18.44.10' },
});

for (const count of [10, 100, 200]) {
  test(`Telegram link download: ${count} TGS files arrive completely in batches of at most 8`, async () => {
    activeSize = count;
    stickerSetCalls = 0;
    getFileCalls = 0;
    fileDownloadCalls = 0;

    const info = await post('info', { link: 'https://t.me/addemoji/scale_pack' });
    assert.equal(info.status, 200, JSON.stringify(info.j));
    assert.equal(info.j.total, count);
    assert.equal(info.j.downloadable, count);
    assert.equal(info.j.items.length, count);

    const wanted = info.j.items.filter((item) => item.ok).map((item) => item.i);
    const received = new Map();
    let batches = 0;

    for (let offset = 0; offset < wanted.length; offset += 8) {
      const indices = wanted.slice(offset, offset + 8);
      assert.ok(indices.length <= 8);
      const response = await post('files', {
        link: 'https://t.me/addemoji/scale_pack',
        indices,
      });
      assert.equal(response.status, 200, JSON.stringify(response.j));
      assert.equal(response.j.files.length, indices.length);
      batches++;

      for (const file of response.j.files) {
        assert.equal(file.ok, true, `file ${file.i} failed: ${file.error || 'unknown'}`);
        assert.equal(received.has(file.i), false, `duplicate file index ${file.i}`);
        const bytes = Buffer.from(file.data, 'base64');
        assert.deepEqual(bytes, fileBytes.get(`F${file.i}`), `byte mismatch for ${file.i}`);
        received.set(file.i, bytes);
      }
    }

    assert.equal(batches, Math.ceil(count / 8));
    assert.equal(received.size, count);
    assert.equal(getFileCalls, count);
    assert.equal(fileDownloadCalls, count);
    assert.equal(stickerSetCalls, batches + 1, 'one getStickerSet for info and one per file batch');
    assert.ok(received.get(0).length > 10000, 'large TGS payload survived transport');
  });
}


test('Telegram 429 during getFile or file transfer is reported as retryable, not a permanent missing file', async () => {
  activeSize = 10;
  retryGetFileOnce = 'F2';
  let response = await post('files', { link: 'scale_pack', indices: [2] });
  assert.equal(response.status, 200);
  assert.equal(response.j.files[0].ok, false);
  assert.equal(response.j.files[0].retryable, true);
  assert.equal(response.j.files[0].retry_after, 2);
  response = await post('files', { link: 'scale_pack', indices: [2] });
  assert.equal(response.status, 200);
  assert.equal(response.j.files[0].ok, true);

  retryDownloadOnce = 'F3';
  response = await post('files', { link: 'scale_pack', indices: [3] });
  assert.equal(response.status, 200);
  assert.equal(response.j.files[0].ok, false);
  assert.equal(response.j.files[0].retryable, true);
  assert.equal(response.j.files[0].retry_after, 3);
  response = await post('files', { link: 'scale_pack', indices: [3] });
  assert.equal(response.status, 200);
  assert.equal(response.j.files[0].ok, true);
});

test('download endpoint rejects a gzip-looking but invalid TGS payload', async () => {
  activeSize = 1;
  const good = fileBytes.get('F0');
  fileBytes.set('F0', Buffer.from([0x1f, 0x8b, ...Buffer.alloc(30, 0)]));
  try {
    const response = await post('files', { link: 'scale_pack', indices: [0] });
    assert.equal(response.status, 200);
    assert.equal(response.j.files[0].ok, false);
    assert.equal(response.j.files[0].retryable, false);
  } finally {
    fileBytes.set('F0', good);
  }
});
