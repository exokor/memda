'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { authorizeCheckpoint } = require('../lib/sqlite-checkpoint-policy');

test('periodic checkpoints are PASSIVE and TRUNCATE requires a verified empty quiet window', () => {
  assert.equal(authorizeCheckpoint('PASSIVE'), 'PASSIVE');
  assert.throws(() => authorizeCheckpoint('TRUNCATE', { verifiedQuiet: false, pending: 0 }), { code: 'MEMDA_CHECKPOINT_QUIET_WINDOW_REQUIRED' });
  assert.throws(() => authorizeCheckpoint('TRUNCATE', { verifiedQuiet: true, pending: 1 }), { code: 'MEMDA_CHECKPOINT_QUIET_WINDOW_REQUIRED' });
  assert.equal(authorizeCheckpoint('TRUNCATE', { verifiedQuiet: true, pending: 0 }), 'TRUNCATE');
});
