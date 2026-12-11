'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveThinkBatchSize } = require('../loops/think');

// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM is only
// read lazily by packages/agent/brain.js's live-data-role-guard calls (inside function
// bodies, when a db is actually opened), never at require() time above.
let previousAllowEmbeddedBrain;
test.before(() => {
  previousAllowEmbeddedBrain = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
});

test.after(() => {
  if (previousAllowEmbeddedBrain == null) {
    delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  } else {
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = previousAllowEmbeddedBrain;
  }
});

test('think batch size uses hosted default unless configured otherwise', () => {
  assert.equal(resolveThinkBatchSize({}, {}), 20);
  assert.equal(resolveThinkBatchSize({ model: 'gpt-5.5' }, {}), 20);
});

test('think batch size shrinks for local model/provider hints', () => {
  assert.equal(resolveThinkBatchSize({ provider: 'ollama' }, {}), 5);
  assert.equal(resolveThinkBatchSize({ model: 'gemma4:e4b' }, {}), 5);
  assert.equal(resolveThinkBatchSize({ roleModel: { providerType: 'ollama', model: 'gemma4:e4b' } }, {}), 5);
  assert.equal(resolveThinkBatchSize({ roleModel: { providerType: 'anthropic', model: 'claude-haiku-4-5-20251001' } }, { MEMDA_PROVIDER: 'ollama' }), 20);
});

test('think batch size honors explicit bounded override', () => {
  assert.equal(resolveThinkBatchSize({ batchSize: 12 }, {}), 12);
  assert.equal(resolveThinkBatchSize({}, { MEMDA_THINK_BATCH_SIZE: '1000' }), 100);
  assert.equal(resolveThinkBatchSize({ roleModel: { providerType: 'ollama' } }, { MEMDA_THINK_BATCH_SIZE: '0' }), 5);
});
