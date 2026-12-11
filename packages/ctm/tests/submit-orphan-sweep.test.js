'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectOrphanedInputEnvelopes } = require('../lib/submit-orphan-sweep');
const fs = require('node:fs');
const path = require('node:path');

test('selects only aged received or accepted envelopes with a hard limit', () => {
  const rows = [
    { inputId: 'delivered', result: 'delivered', updatedAtMs: 1 },
    { inputId: 'fresh', result: 'received', updatedAtMs: 9_000, createdAtMs: 3 },
    { inputId: 'accepted', result: 'accepted', updatedAtMs: 1_000, createdAtMs: 2 },
    { inputId: 'received', result: 'received', updatedAtMs: 1_000, createdAtMs: 1 },
  ];
  assert.deepEqual(selectOrphanedInputEnvelopes(rows, { now: 10_000, olderThanMs: 5_000, limit: 1 }).map(row => row.inputId), ['received']);
});

test('boot sweep scans both nonterminal result classes without stopping at other session types', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _sweepOrphanedInputEnvelopes');
  const end = source.indexOf('\nif (CTM_SUBMIT_ORPHAN_SWEEP)', start);
  const body = source.slice(start, end);
  assert.match(body, /result: 'received'/);
  assert.match(body, /result: 'accepted'/);
  assert.doesNotMatch(body, /session\.type !== 'memda'\) break/);
});
