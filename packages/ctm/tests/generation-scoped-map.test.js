'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createGenerationScopedMap } = require('../lib/generation-scoped-map');

test('the same logical value is independent across process generations', () => {
  const state = createGenerationScopedMap();
  state.set('session-1', 17, { fingerprint: 'same-prompt' });

  assert.deepEqual(state.get('session-1', 17), { fingerprint: 'same-prompt' });
  assert.equal(state.get('session-1', 18), undefined);

  state.set('session-1', 18, { fingerprint: 'same-prompt' });
  assert.deepEqual(state.get('session-1', 18), { fingerprint: 'same-prompt' });
});

test('generation cleanup is idempotent and cannot remove a replacement generation', () => {
  const state = createGenerationScopedMap();
  state.set('session-1', 17, 'old');
  state.set('session-1', 18, 'current');

  assert.equal(state.deleteGeneration('session-1', 17), true);
  assert.equal(state.deleteGeneration('session-1', 17), false);
  assert.equal(state.get('session-1', 18), 'current');
});

test('session cleanup removes all retired generation state', () => {
  const state = createGenerationScopedMap();
  state.set('session-1', 17, 'old');
  state.set('session-1', 18, 'current');
  state.set('session-2', 2, 'other');

  assert.equal(state.deleteSession('session-1'), 2);
  assert.equal(state.has('session-1', 17), false);
  assert.equal(state.has('session-1', 18), false);
  assert.equal(state.get('session-2', 2), 'other');
});

test('invalid generations are rejected instead of sharing an unscoped bucket', () => {
  const state = createGenerationScopedMap();
  assert.throws(() => state.set('session-1', 0, 'bad'), /positive integer/);
  assert.equal(state.get('session-1', 0), undefined);
});
