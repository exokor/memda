'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createSessionDiagnostics, sanitizeDetails } = require('../lib/kernel');

test('session diagnostics keeps a bounded per-session ring', () => {
  let now = 1000;
  const diagnostics = createSessionDiagnostics({ limit: 2, clock: () => now++ });
  diagnostics.record('s1', 'first', { source: 'snapshot' });
  diagnostics.record('s1', 'second', { source: 'status' });
  diagnostics.record('s1', 'third', { source: 'attach' });
  const entries = diagnostics.get('s1');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].event, 'second');
  assert.equal(entries[1].event, 'third');
});

test('size() reports ring cardinality and reflects clear()', () => {
  const diagnostics = createSessionDiagnostics({ limit: 5 });
  assert.equal(diagnostics.size(), 0);
  diagnostics.record('s1', 'a');
  diagnostics.record('s2', 'b');
  assert.equal(diagnostics.size(), 2, 'one ring per distinct sessionId');
  diagnostics.record('s1', 'c'); // same session, no new ring
  assert.equal(diagnostics.size(), 2);
  diagnostics.clear('s1');
  assert.equal(diagnostics.size(), 1, 'clear() drops that session\'s ring entirely');
  assert.deepEqual(diagnostics.get('s1'), [], 'a cleared session reads back empty, not stale');
  diagnostics.clear('s2');
  assert.equal(diagnostics.size(), 0);
});

test('session diagnostics sanitizes large string fields', () => {
  const out = sanitizeDetails({ text: 'x'.repeat(600), nested: { value: 'y'.repeat(250) } });
  assert.equal(out.text.length, 500);
  assert.equal(out.nested.value.length, 250);
});
