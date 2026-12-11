'use strict';

// Phase 2a: the serialize/deserialize core for the persisted prompt-index cache
// (prompt-index-cache.json). Persisting the last-good indexes lets a cold restart serve a warm
// prompt list instead of the ~1.6s cold compute. These tests pin the top-N cap, the size cap,
// the round-trip shape, and the never-throw contract (it runs on the boot path).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildPromptIndexSnapshot, parsePromptIndexSnapshot } = require('../lib/prompt-index-disk-cache');

function entry(sid, n, summary) {
  const messages = Array.from({ length: n }, (_, i) => ({ role: 'user', text: `p${i}`, timestamp: `t${i}` }));
  const responsePrompts = messages.map(({ text, timestamp }) => ({ text, timestamp }));
  return [sid, { messages, responsePrompts, summary: summary || null }];
}

test('keeps only the most-recently-remembered N entries (tail = hottest)', () => {
  const entries = Array.from({ length: 50 }, (_, i) => entry(`s${i}`, 1));
  const snap = buildPromptIndexSnapshot(entries, { max: 40 });
  const keys = Object.keys(snap);
  assert.equal(keys.length, 40, 'capped at max');
  assert.ok(keys.includes('s49'), 'keeps the newest (tail)');
  assert.ok(!keys.includes('s0'), 'drops the oldest (head)');
});

test('drops pathologically large indexes to bound file size', () => {
  const snap = buildPromptIndexSnapshot([entry('small', 5), entry('huge', 5000)], { max: 40, maxPrompts: 2000 });
  assert.ok(snap.small, 'small index kept');
  assert.ok(!snap.huge, 'over-cap index dropped');
});

test('skips malformed entries (no messages array)', () => {
  const snap = buildPromptIndexSnapshot([
    ['ok', {
      messages: [{ role: 'user', text: 'hi', timestamp: 't' }],
      responsePrompts: [{ text: 'hi', timestamp: 't' }],
      summary: null,
    }],
    ['bad', { messages: 'not-an-array' }],
    ['legacy', { messages: [{ role: 'user', text: 'no projection', timestamp: 't' }] }],
    ['empty', null],
  ], {});
  assert.deepEqual(Object.keys(snap), ['ok']);
});

test('round-trips through JSON back to seedable entries', () => {
  const indexes = buildPromptIndexSnapshot([entry('s1', 3, { userPromptCount: 3 }), entry('s2', 1)], {});
  const text = JSON.stringify({ at: 123, indexes });
  const parsed = parsePromptIndexSnapshot(text);
  assert.equal(parsed.length, 2);
  const s1 = parsed.find((p) => p.sid === 's1');
  assert.equal(s1.value.messages.length, 3);
  assert.equal(s1.value.messages[0].text, 'p0');
  assert.deepEqual(s1.value.responsePrompts, [
    { text: 'p0', timestamp: 't0' },
    { text: 'p1', timestamp: 't1' },
    { text: 'p2', timestamp: 't2' },
  ]);
  assert.deepEqual(s1.value.summary, { userPromptCount: 3 });
});

test('parse never throws on malformed/empty input (boot-path safe)', () => {
  assert.deepEqual(parsePromptIndexSnapshot('not json'), []);
  assert.deepEqual(parsePromptIndexSnapshot('{}'), []);
  assert.deepEqual(parsePromptIndexSnapshot('{"indexes":null}'), []);
  assert.deepEqual(parsePromptIndexSnapshot('{"indexes":{"s":{"messages":42}}}'), []);
  assert.deepEqual(parsePromptIndexSnapshot(''), []);
});
