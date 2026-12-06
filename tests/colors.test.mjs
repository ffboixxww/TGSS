import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLottieColors, applyColorEditsToJson, COLOR_PRESETS, normalizeHex } from '../public/lib/colors.js';

test('extracts and replaces Lottie solid colors', () => {
  const data = { layers: [{ ty: 4, shapes: [
    { ty: 'fl', c: { k: [1, 0, 0, 1] } },
    { ty: 'st', c: { k: [0, 1, 0, 1] } },
  ] }] };
  const found = extractLottieColors(data);
  assert.ok(found.some((x) => x.hex === '#FF0000'));
  assert.ok(found.some((x) => x.hex === '#00FF00'));
  assert.equal(applyColorEditsToJson(data, { '#FF0000': '#0000FF' }), 1);
  assert.ok(extractLottieColors(data).some((x) => x.hex === '#0000FF'));
});

test('exposes 16 presets and validates strict six-digit hex values', () => {
  assert.equal(COLOR_PRESETS.length, 16);
  assert.equal(normalizeHex('#a1b2c3'), '#A1B2C3');
  assert.equal(normalizeHex('red'), '');
  assert.equal(normalizeHex('#12345'), '');
});
