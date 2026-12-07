import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');

test('deployment targets the live tgss Worker and preserves production bindings', () => {
  assert.ok(config.includes('name = "tgss"'));
  assert.ok(config.includes('main = "src/worker.js"'));
  assert.ok(config.includes('binding = "DB"'));
  assert.ok(config.includes('database_id = "00c0cf90-f121-4c0d-9704-85e20c4a82f4"'));
  assert.ok(config.includes('binding = "QUEUE"'));
  assert.ok(config.includes('queue = "emoji-jobs"'));
});
