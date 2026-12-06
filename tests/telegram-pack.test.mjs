import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanTelegramId, parseTelegramPackName } from '../src/telegram-pack-utils.js';

test('normalizes Persian and Arabic digits for Telegram user IDs', () => {
  assert.equal(cleanTelegramId('۱۲۳۴۵۶۷۸۹'), '123456789');
  assert.equal(cleanTelegramId('١٢٣٤٥٦٧٨٩'), '123456789');
  assert.equal(cleanTelegramId('12345abc'), '');
  assert.equal(cleanTelegramId('1234'), '');
  assert.equal(cleanTelegramId('1234567890123456'), '1234567890123456');
  assert.equal(cleanTelegramId('12345678901234567'), '');
  assert.equal(cleanTelegramId('۰۱۲۳۴۵۶۷۸۹'), '');
});

test('accepts Telegram emoji pack links and appends the configured bot suffix', () => {
  assert.deepEqual(parseTelegramPackName('https://t.me/addemoji/MyPack', 'MyPackBot'), { ok: true, name: 'MyPack_by_MyPackBot' });
  assert.deepEqual(parseTelegramPackName('tg://addemoji?set=MyPack', 'MyPackBot'), { ok: true, name: 'MyPack_by_MyPackBot' });
});

test('rejects external hosts, malformed names, and overlong final names', () => {
  assert.equal(parseTelegramPackName('https://evil.example/addemoji/Pack', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('https://t.me/addemoji/../x', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('Bad__Name', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('A'.repeat(60), 'MyPackBot').ok, false);
});

test('accepts plain names and strips a leading addemoji path safely', () => {
  assert.deepEqual(parseTelegramPackName('MyPack', 'MyPackBot'), { ok: true, name: 'MyPack_by_MyPackBot' });
  assert.deepEqual(parseTelegramPackName('/addemoji/MyPack', 'MyPackBot'), { ok: true, name: 'MyPack_by_MyPackBot' });
  assert.deepEqual(parseTelegramPackName('MyPack_by_MyPackBot', 'MyPackBot'), { ok: true, name: 'MyPack_by_MyPackBot' });
});

test('rejects invalid bot usernames and malformed Telegram deep links', () => {
  assert.equal(parseTelegramPackName('MyPack', 'bad bot').ok, false);
  assert.equal(parseTelegramPackName('tg://addemoji', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('https://t.me/not-addemoji/MyPack', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('https://t.me/addemoji/', 'MyPackBot').ok, false);
});

test('requires HTTPS official Telegram links and rejects deceptive deep links', () => {
  assert.equal(parseTelegramPackName('http://t.me/addemoji/Pack', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('https://evil@t.me/addemoji/Pack', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('https://t.me:444/addemoji/Pack', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('tg://evil?set=Pack', 'MyPackBot').ok, false);
  assert.equal(parseTelegramPackName('tg://addemoji?set=Pack', 'MyPackBot').ok, true);
});
