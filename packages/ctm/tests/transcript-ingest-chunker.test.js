'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { estimateMessageBytes, nextChunkEnd } = require('../lib/transcript-ingest-chunker');
const { claudeJsonlOfBytes } = require('./helpers/transcript-fixture');

test('large transcript fixtures size their input with linear work', () => {
  const byteLength = Buffer.byteLength;
  let scanned = 0;
  // A mock tracker would retain each growing-string argument; count without retaining inputs.
  Buffer.byteLength = (value, ...args) => {
    scanned += typeof value === 'string' ? value.length : value.byteLength;
    return byteLength(value, ...args);
  };
  let body;
  try {
    body = claudeJsonlOfBytes('wp6-fixture-work');
  } finally {
    Buffer.byteLength = byteLength;
  }
  assert.ok(scanned <= body.length * 2,
    `fixture sizing rescanned ${scanned} code units for a ${body.length}-unit transcript`);
  assert.ok(byteLength(body) > 6 * (1 << 20));
  const lines = body.trimEnd().split('\n');
  assert.equal(JSON.parse(lines[0]).sessionId, 'wp6-fixture-work');
  assert.equal(JSON.parse(lines.at(-1)).message.content, 'wp6 done');
});

test('transcript fixture bytes preserve the legacy boundary and Unicode behavior', () => {
  const id = 'fixture-例';
  const header = `${JSON.stringify({ type: 'session_meta', sessionId: id, cwd: '/origin/proj' })}\n`;
  const filler = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'wp6 payload '.repeat(48) } })}\n`;
  const footer = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'wp6 done' } })}\n`;
  const headerBytes = Buffer.byteLength(header), fillerBytes = Buffer.byteLength(filler);
  for (const minimum of [0, headerBytes - 1, headerBytes, headerBytes + fillerBytes - 1, headerBytes + fillerBytes, 4096]) {
    let legacy = header;
    while (Buffer.byteLength(legacy) <= minimum) legacy += filler;
    assert.equal(claudeJsonlOfBytes(id, minimum), legacy + footer, `minimum ${minimum}`);
  }
});

// estimateMessageBytes: prefer the JSONL source span (byteEnd-byteStart), fall back to text length.
test('estimateMessageBytes uses byte span when present', () => {
  assert.equal(estimateMessageBytes({ byteStart: 100, byteEnd: 4196 }), 4096);
});
test('estimateMessageBytes falls back to text length when no span', () => {
  assert.equal(estimateMessageBytes({ text: 'hello' }), 5);
  assert.equal(estimateMessageBytes({ byteStart: 0, byteEnd: 0, text: 'abc' }), 3);
});
test('estimateMessageBytes tolerates null/empty', () => {
  assert.equal(estimateMessageBytes(null), 0);
  assert.equal(estimateMessageBytes({}), 0);
});

// nextChunkEnd: the next transaction slice [startIdx, end), bounded by BOTH maxRows and maxBytes.
test('nextChunkEnd bounds by row count', () => {
  const msgs = Array.from({ length: 10 }, () => ({ text: 'x' })); // 1 byte each
  assert.equal(nextChunkEnd(msgs, 0, { maxRows: 4, maxBytes: 1_000_000 }), 4);
});

test('nextChunkEnd stops before exceeding the byte budget', () => {
  // each message ~100KB; budget 256KB → 2 fit (200KB), a 3rd (300KB) would exceed
  const msgs = Array.from({ length: 10 }, () => ({ byteStart: 0, byteEnd: 100_000 }));
  assert.equal(nextChunkEnd(msgs, 0, { maxRows: 250, maxBytes: 256_000 }), 2);
});

test('nextChunkEnd always includes at least one message even if it alone exceeds maxBytes', () => {
  // a single 10MB message cannot be split — must make progress, not stall forever
  const msgs = [{ byteStart: 0, byteEnd: 10_000_000 }, { byteStart: 10_000_000, byteEnd: 10_000_100 }];
  assert.equal(nextChunkEnd(msgs, 0, { maxRows: 250, maxBytes: 256_000 }), 1);
});

test('nextChunkEnd resumes from startIdx mid-array', () => {
  const msgs = Array.from({ length: 10 }, () => ({ byteStart: 0, byteEnd: 100_000 }));
  assert.equal(nextChunkEnd(msgs, 6, { maxRows: 250, maxBytes: 256_000 }), 8); // 6,7 fit; 8 would exceed
});

test('nextChunkEnd returns startIdx when nothing left', () => {
  assert.equal(nextChunkEnd([{ text: 'a' }], 1, { maxRows: 250, maxBytes: 256_000 }), 1);
});

test('nextChunkEnd: maxBytes<=0 disables the byte bound (row-only)', () => {
  const msgs = Array.from({ length: 5 }, () => ({ byteStart: 0, byteEnd: 100_000 }));
  assert.equal(nextChunkEnd(msgs, 0, { maxRows: 3, maxBytes: 0 }), 3);
});
