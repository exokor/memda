'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSseSender, SSE_INLINE_MAX_BYTES, CHUNKING_ENABLED } = require('../http/chat-api');

function fakeRes({ failOnWrite = false } = {}) {
  const frames = [];
  return {
    frames,
    write(data) {
      if (failOnWrite) throw new Error('write failed');
      frames.push(data);
      return true;
    },
  };
}

function parseFrames(rawFrames) {
  // Every frame must be spec-legal: `data: <payload>\n\n`.
  return rawFrames.map((raw) => {
    assert.ok(raw.startsWith('data: '), `frame must start with "data: ": ${raw.slice(0, 40)}`);
    assert.ok(raw.endsWith('\n\n'), 'frame must end with a blank-line terminator');
    return JSON.parse(raw.slice('data: '.length, -2));
  });
}

test('chunking is read as !== "0" in source (default ON)', () => {
  assert.equal(CHUNKING_ENABLED, process.env.MEMDA_SSE_CHUNKING !== '0');
  // Hard project rule: default ON in source, never via plist/.env gating.
  assert.equal(process.env.MEMDA_SSE_CHUNKING === '0', false, 'test env must not have the kill-switch set');
  assert.equal(CHUNKING_ENABLED, true);
});

test('small events are sent as a single inline frame, no chunk wrapper', () => {
  const res = fakeRes();
  const sendEvent = createSseSender(res);
  const ok = sendEvent({ type: 'started' });
  assert.equal(ok, true);
  const events = parseFrames(res.frames);
  assert.deepEqual(events, [{ type: 'started' }]);
});

test('an oversized event is split into multiple spec-legal chunk frames and reassembles byte-exact', () => {
  const res = fakeRes();
  const sendEvent = createSseSender(res);
  const bigReply = 'z'.repeat(SSE_INLINE_MAX_BYTES * 3 + 12345); // forces >1 chunk, uneven remainder
  const original = { type: 'done', reply: bigReply, data: { reply: bigReply } };
  const ok = sendEvent(original);
  assert.equal(ok, true);
  const chunks = parseFrames(res.frames);
  assert.ok(chunks.length > 1, 'expected multiple chunk frames for an oversized payload');
  assert.ok(chunks.every((c) => c.type === 'chunk'), 'every frame of a split event must be type=chunk');
  const id = chunks[0].id;
  assert.ok(chunks.every((c) => c.id === id), 'all chunk frames for one event must share one id');
  chunks.forEach((c, i) => assert.equal(c.seq, i));
  assert.ok(chunks.every((c) => c.total === chunks.length));
  chunks.forEach((c) => {
    assert.ok(Buffer.byteLength(c.payload) <= SSE_INLINE_MAX_BYTES, 'each chunk payload must stay under the inline cap');
  });
  const reassembled = JSON.parse(chunks.map((c) => c.payload).join(''));
  assert.deepEqual(reassembled, original);
});

test('multi-byte UTF-8 payloads survive an arbitrary chunk boundary', () => {
  const res = fakeRes();
  const sendEvent = createSseSender(res);
  // 4-byte emoji codepoints repeated past the inline threshold so at least
  // one slice boundary would land mid-codepoint if not corrected.
  const emojiReply = '\u{1F600}'.repeat(Math.ceil((SSE_INLINE_MAX_BYTES * 2) / 4) + 3);
  const original = { type: 'done', reply: emojiReply };
  sendEvent(original);
  const chunks = parseFrames(res.frames);
  assert.ok(chunks.length > 1);
  const reassembled = JSON.parse(chunks.map((c) => c.payload).join(''));
  assert.deepEqual(reassembled, original);
});

test('each event gets a distinct monotonic chunk id (not Math.random/Date.now-derived collisions)', () => {
  const res = fakeRes();
  const sendEvent = createSseSender(res);
  const big = 'a'.repeat(SSE_INLINE_MAX_BYTES + 1000);
  sendEvent({ type: 'progress', big });
  sendEvent({ type: 'done', big });
  const chunks = parseFrames(res.frames);
  const ids = new Set(chunks.map((c) => c.id));
  assert.equal(ids.size, 2, 'two distinct oversized events must not share a chunk id');
});

test('a write failure is reported (returns false), not swallowed by a bare catch', () => {
  const res = fakeRes({ failOnWrite: true });
  const sendEvent = createSseSender(res);
  const ok = sendEvent({ type: 'started' });
  assert.equal(ok, false);
});

test('no bare `catch {}` remains around the sendEvent/writeSseFrame chunking helpers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sse-sender.js'), 'utf8');
  // Scope the check to the chunking helpers (writeSseFrame /
  // createSseSender), not the whole file — other call sites' bare catches
  // are out of this file's scope. The old writer had exactly
  // `try { res.write(...) } catch {}` with zero disposition; that specific
  // pattern must be gone from this block.
  const start = src.indexOf('function writeSseFrame');
  const end = src.indexOf('module.exports');
  assert.ok(start !== -1 && end !== -1 && end > start, 'could not locate the chunking helper block');
  const block = src.slice(start, end);
  const bareCatchPattern = /catch\s*\{\s*\}/g;
  const matches = block.match(bareCatchPattern) || [];
  assert.equal(matches.length, 0, `expected no bare catch {} in the SSE chunking helpers, found ${matches.length}`);
});
