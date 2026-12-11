'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHostOutputBatcher } = require('../lib/session-host-output-batch');

test('host output batcher coalesces raw chunks and preserves bytes', () => {
  let timer = null;
  const sent = [];
  const batcher = createHostOutputBatcher(data => sent.push(data), {
    maxDelayMs: 8,
    maxBytes: 16 * 1024,
    schedule(fn, delay) { timer = { fn, delay }; return timer; },
    clear() { timer = null; },
  });
  for (let i = 0; i < 1000; i += 1) batcher.feed('x'.repeat(200));
  if (timer) timer.fn();
  assert.ok(sent.length <= 125);
  assert.equal(sent.join(''), 'x'.repeat(200_000));
});

test('host output batcher immediately releases the last complete sync prefix', () => {
  const sent = [];
  const batcher = createHostOutputBatcher(data => sent.push(data), {
    schedule() { return 1; }, clear() {},
  });
  batcher.feed('before\x1b[?2026hframe\x1b[?2026ltorn\x1b[?2026h');
  assert.deepEqual(sent, ['before\x1b[?2026hframe\x1b[?2026l']);
  batcher.flush();
  assert.equal(sent.join(''), 'before\x1b[?2026hframe\x1b[?2026ltorn\x1b[?2026h');
});
