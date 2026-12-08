import test from 'node:test';
import assert from 'node:assert/strict';
import { okBase, okEndpointPath, isTelegramBotTokenFormat } from '../src/worker.js';

test('allows HTTPS public provider endpoints', () => {
  assert.equal(okBase('https://api.openai.com/v1'), true);
  assert.equal(okBase('https://openrouter.ai/api/v1'), true);
  assert.equal(okBase('https://gateway.example-provider.com/v1'), true);
  assert.equal(okBase(''), true);
});

test('blocks local, private, metadata and IP-literal endpoints', () => {
  for (const value of [
    'http://api.openai.com/v1',
    'https://localhost',
    'https://service.local',
    'https://metadata.google.internal',
    'https://127.0.0.1',
    'https://10.0.0.2',
    'https://[::1]',
    'https://2130706433',
    'https://user:pass@api.example.com',
    'https://api.example.com/path?token=x',
    'https://api.example.com:8443/v1',
  ]) assert.equal(okBase(value), false, value);
});

test('accepts valid Telegram bot token shapes and rejects malformed or double-escaped values', () => {
  assert.equal(isTelegramBotTokenFormat('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456'), true);
  assert.equal(isTelegramBotTokenFormat(' 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456\n'), true);
  assert.equal(isTelegramBotTokenFormat('12345:abcdefghijklmnopqrs'), false);
  assert.equal(isTelegramBotTokenFormat('abcde:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456'), false);
  assert.equal(isTelegramBotTokenFormat('\\d12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456'), false);
  assert.equal(isTelegramBotTokenFormat(''), false);
});


test('accepts safe custom API paths and rejects host overrides, query strings and traversal', () => {
  for (const path of ['', '/chat/completions', '/v1/messages', '/v1beta/models/{model}:generateContent']) assert.equal(okEndpointPath(path), true, path);
  for (const path of ['https://evil.example/x', '//evil.example/x', '/x?key=secret', '/x#fragment', '/../admin', '/v1\\chat', '/with space']) assert.equal(okEndpointPath(path), false, path);
});
