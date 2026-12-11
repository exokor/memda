'use strict';

// truncateUtf8/truncateUtf8Tail (lib/inline-row-bounds.js) used
// to do `Buffer.from(String(value), 'utf8')` on the FULL input before truncating it down to a
// small preview — for a single oversized row (a giant paste/tool-output landed as ONE
// session_message_rows value) this copied the entire value into a Buffer just to keep ~256KB of it.
// Calling workers/read-pool-worker.js getSessionMessagesArray against a session with one very large
// row, at the production-default 192MB read-pool worker heap cap, crashed with
// "FATAL ERROR: Reached heap limit ... JS heap out of memory" inside
// node::Buffer::CreateUnsafeArrayBuffer (worker::Worker::Run -> MessagePort.OnMessage ->
// PromiseFulfillReactionJob -> ... ) — i.e. the worker died BUILDING the row object, before the
// op's own byte-bound guard (lib/read-pool-output-bound.js) ever got a chance to reject it.
//
// Fix: slice the JS STRING down to a small character clamp before handing it to Buffer.from, so
// the UTF-8 encode is bounded by maxBytes (+ a small multi-byte-char slack), not by the source
// string's size. This suite proves: (1) a 200MB value truncates fast with no OOM, and (2) the
// output is byte-for-byte identical to the un-clamped algorithm for both small and large inputs,
// across ASCII and multi-byte content (including content that needs the boundary back-off loop).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  truncateUtf8,
  truncateUtf8Tail,
  overflowPreview,
} = require('../lib/inline-row-bounds');

// Reference (un-clamped) implementation — the ORIGINAL algorithm, kept here only as an oracle
// for the parity tests below (never used in production code).
function refTruncateUtf8(value, maxBytes) {
  const source = Buffer.from(String(value || ''), 'utf8');
  if (source.length <= maxBytes) return String(value || '');
  let end = Math.max(0, maxBytes);
  while (end > 0 && (source[end] & 0xc0) === 0x80) end -= 1;
  return source.subarray(0, end).toString('utf8');
}
function refTruncateUtf8Tail(value, maxBytes) {
  const source = Buffer.from(String(value || ''), 'utf8');
  if (source.length <= maxBytes) return String(value || '');
  let start = Math.max(0, source.length - maxBytes);
  while (start < source.length && (source[start] & 0xc0) === 0x80) start += 1;
  return source.subarray(start).toString('utf8');
}

describe('inline-row-bounds: giant single-value truncation', () => {
  it('truncateUtf8 on a 200MB ASCII value does not OOM and stays within the byte bound (elapsed time is diagnostic only)', () => {
    const huge = 'A'.repeat(200 * 1024 * 1024);
    const start = process.hrtime.bigint();
    const out = truncateUtf8(huge, 1024);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.equal(Buffer.byteLength(out, 'utf8') <= 1024, true);
    console.log(`[perf-diagnostic] truncateUtf8 200MB->1024B elapsed=${ms}ms`);
  });

  it('truncateUtf8Tail on a 200MB ASCII value does not OOM and stays within the byte bound (elapsed time is diagnostic only)', () => {
    const huge = 'B'.repeat(200 * 1024 * 1024);
    const start = process.hrtime.bigint();
    const out = truncateUtf8Tail(huge, 1024);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.equal(Buffer.byteLength(out, 'utf8') <= 1024, true);
    console.log(`[perf-diagnostic] truncateUtf8Tail 200MB->1024B elapsed=${ms}ms`);
  });

  it('overflowPreview (head+tail) on a 300MB value does not OOM and stays near the requested bound (elapsed time is diagnostic only)', () => {
    const huge = 'C'.repeat(300 * 1024 * 1024);
    const start = process.hrtime.bigint();
    const out = overflowPreview(huge, 4096);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(Buffer.byteLength(out, 'utf8') <= 4096 + 64, 'preview stays near the requested bound');
    console.log(`[perf-diagnostic] overflowPreview 300MB->4096B elapsed=${ms}ms`);
  });

  const CASES = [
    ['empty string', ''],
    ['short ascii', 'hello world'],
    ['exactly at bound', 'x'.repeat(64)],
    ['multi-byte emoji run', '\u{1F600}'.repeat(5000)], // 4-byte UTF-8 chars, surrogate pairs
    ['mixed ascii + multibyte', 'plain text éèê café '.repeat(2000)],
    ['large ascii (10MB)', 'z'.repeat(10 * 1024 * 1024)],
    ['large multi-byte (5MB chars)', '中文'.repeat(2_500_000)], // CJK, 3 bytes/char in UTF-8
  ];
  const BOUNDS = [0, 1, 8, 64, 256, 4096, 65536];

  for (const [label, value] of CASES) {
    for (const maxBytes of BOUNDS) {
      it(`truncateUtf8 matches reference impl: ${label}, maxBytes=${maxBytes}`, () => {
        assert.equal(truncateUtf8(value, maxBytes), refTruncateUtf8(value, maxBytes));
      });
      it(`truncateUtf8Tail matches reference impl: ${label}, maxBytes=${maxBytes}`, () => {
        assert.equal(truncateUtf8Tail(value, maxBytes), refTruncateUtf8Tail(value, maxBytes));
      });
    }
  }

  it('never splits a multi-byte character (head truncation stays valid UTF-8)', () => {
    const value = '\u{1F600}'.repeat(1000); // each emoji is 4 UTF-8 bytes
    for (let maxBytes = 1; maxBytes <= 10; maxBytes += 1) {
      const out = truncateUtf8(value, maxBytes);
      // Round-tripping through Buffer must not throw and must not contain the U+FFFD
      // replacement character (which would indicate a split multi-byte sequence).
      assert.ok(!out.includes('�'), `maxBytes=${maxBytes} produced a split char: ${JSON.stringify(out)}`);
    }
  });
});
