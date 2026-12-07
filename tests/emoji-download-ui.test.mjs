// Browser-flow regression for the download module using the real vendored JSZip.
// Network is mocked at the Worker API boundary; no Telegram service is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { initEmojiDownload } from '../public/lib/emoji-download.js';

const vendorModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(new URL('../public/vendor/jszip.min.js', import.meta.url), 'utf8'), {
  module: vendorModule, exports: vendorModule.exports, Buffer, Uint8Array, ArrayBuffer,
  Promise, Blob, TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout,
  setImmediate, clearImmediate, console, process,
});
globalThis.JSZip = vendorModule.exports;

class Element {
  constructor() {
    this.listeners = {};
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.textContent = '';
    this.classList = { toggle() {} };
    this.firstElementChild = { style: { width: '0%' } };
  }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  focus() {}
  remove() {}
}
const elements = {
  dlLink: new Element(), dlBtn: new Element(), dlStatus: new Element(), dlBar: new Element(),
};
const blobs = new Map();
let lastBlobUrl = '';
let toastMessages = [];
globalThis.document = {
  getElementById: (id) => elements[id] || null,
  createElement: (tag) => {
    assert.equal(tag, 'a');
    return { href: '', download: '', rel: '', click() {}, remove() {} };
  },
  body: { appendChild() {} },
};
const oldCreate = URL.createObjectURL, oldRevoke = URL.revokeObjectURL, oldSetTimeout = globalThis.setTimeout;
URL.createObjectURL = (blob) => { lastBlobUrl = `blob:test-${blobs.size}`; blobs.set(lastBlobUrl, blob); return lastBlobUrl; };
URL.revokeObjectURL = () => {};
globalThis.setTimeout = (fn, ms) => ms >= 60000 ? 0 : oldSetTimeout(fn, ms);

const bytesByIndex = new Map();
for (let i = 0; i < 200; i++) {
  const json = JSON.stringify({
    v: '5.5.2', fr: 60, ip: 0, op: 180, w: 512, h: 512, layers: [],
    payload: randomBytes(25000).toString('base64'), i,
  });
  bytesByIndex.set(i, gzipSync(Buffer.from(json)));
}
let activeCount = 0;
let retryIndexOnce = null;
const requestSizes = [];
const api = async (path, options = {}) => {
  const body = JSON.parse(options.body || '{}');
  if (path.endsWith('/info')) {
    return {
      ok: true, status: 200,
      j: {
        name: `Pack${activeCount}`, total: activeCount,
        items: Array.from({ length: activeCount }, (_, i) => ({ i, ok: true })),
      },
    };
  }
  if (path.endsWith('/files')) {
    const indices = body.indices || [];
    requestSizes.push(indices.length);
    const files = [];
    for (const i of indices) {
      if (i === retryIndexOnce) {
        retryIndexOnce = null;
        files.push({ i, ok: false, retryable: true, retry_after: 1 });
      } else {
        files.push({ i, ok: true, data: Buffer.from(bytesByIndex.get(i)).toString('base64') });
      }
    }
    return { ok: true, status: 200, j: { files } };
  }
  return { ok: false, status: 404, j: { error: 'not found' } };
};

initEmojiDownload({ api, toast: (message) => toastMessages.push(message) });

for (const count of [10, 100, 200]) {
  test(`browser ZIP flow creates a valid archive containing all ${count} downloaded TGS files`, async () => {
    activeCount = count;
    requestSizes.length = 0;
    elements.dlLink.value = `https://t.me/addemoji/Pack${count}`;
    await elements.dlBtn.listeners.click();

    assert.equal(elements.dlBtn.disabled, false);
    assert.match(elements.dlStatus.textContent, new RegExp(`دانلود شد`));
    assert.ok(requestSizes.length > 0);
    assert.ok(requestSizes.every((n) => n >= 1 && n <= 8));
    assert.equal(requestSizes.reduce((a, b) => a + b, 0), count);

    const blob = blobs.get(lastBlobUrl);
    assert.ok(blob && typeof blob.arrayBuffer === 'function');
    const archive = await JSZip.loadAsync(await blob.arrayBuffer());
    const names = Object.keys(archive.files).filter((name) => !archive.files[name].dir).sort();
    assert.equal(names.length, count);
    assert.equal(names[0], '001.tgs');
    assert.equal(names.at(-1), `${String(count).padStart(3, '0')}.tgs`);
    const first = Buffer.from(await archive.file('001.tgs').async('nodebuffer'));
    assert.deepEqual(first, bytesByIndex.get(0));
    const last = Buffer.from(await archive.file(`${String(count).padStart(3, '0')}.tgs`).async('nodebuffer'));
    assert.deepEqual(last, bytesByIndex.get(count - 1));
  });
}

test('browser flow retries only the transiently failed file and does not create a partial ZIP', async () => {
  activeCount = 10;
  retryIndexOnce = 3;
  requestSizes.length = 0;
  elements.dlLink.value = 'https://t.me/addemoji/PackRetry';
  await elements.dlBtn.listeners.click();
  assert.match(elements.dlStatus.textContent, /دانلود شد/);
  assert.deepEqual(requestSizes, [8, 1, 2]);
  const archiveBlob = blobs.get(lastBlobUrl); const archive = await JSZip.loadAsync(await archiveBlob.arrayBuffer());
  assert.equal(Object.keys(archive.files).filter((name) => !archive.files[name].dir).length, 10);
});

