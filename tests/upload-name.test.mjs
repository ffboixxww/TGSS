import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanUploadName } from '../src/telegram-pack-utils.js';

test('upload names keep digits, uppercase letters and the .TGS extension', () => {
  assert.equal(cleanUploadName('3.TGS'), '3.TGS');
  assert.equal(cleanUploadName('AMIN_YTI_9_1.tgs'), 'AMIN_YTI_9_1.tgs');
  assert.equal(cleanUploadName('Sticker12.tgs'), 'Sticker12.tgs');
});
test('upload names drop folders and control characters', () => {
  assert.equal(cleanUploadName('a/b\\c\u0001d.tgs'), 'cd.tgs');
});
test('no double-escaped regex escapes remain in source files', () => {
  for (const f of ['../src/worker.js', '../src/telegram-pack-utils.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/\/\[[^\]\n]*\\\\u00/.test(src), f + ' has a double-escaped \\\\u range');
  }
});
