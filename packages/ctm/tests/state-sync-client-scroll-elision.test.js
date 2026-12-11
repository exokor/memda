'use strict';
// Frames whose scrolled-out rows were dropped server-side
// carry `scrollbackElidedCount` (lib/state-sync/frame-emitter.js), but public/js/state-sync-client.js
// had no consumer at all — rows could vanish from a session's history with no marker and no
// diagnostic. These tests pin (1) the client's defensive fallback that paints a marker row when the
// server's own patch didn't already carry one, (2) the `scrollback-elided` client-diag beacon, and
// (3) that the client's local copy of the marker text/shape never drifts from the server's
// lib/state-sync/cell-diff.js producer (this file cannot `require` that Node-only module from the
// browser, so it keeps a byte-for-byte mirror).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyFrame, scrollElisionRowText, streamScrollElisionRow } = require('../public/js/state-sync-client');
const { _scrollOutElisionRow, _streamScrollbackRow } = require('../lib/state-sync/cell-diff');

function collectingTerm(rows) {
  const writes = [];
  return { rows: rows || 24, writes, write: (d, cb) => { writes.push(d); if (cb) cb(); } };
}

test('scrollElisionRowText/streamScrollElisionRow mirror cell-diff.js byte-for-byte', () => {
  assert.strictEqual(scrollElisionRowText(7), _scrollOutElisionRow(7));
  assert.strictEqual(scrollElisionRowText(0), _scrollOutElisionRow(0));
  assert.strictEqual(streamScrollElisionRow(3, 24), _streamScrollbackRow(_scrollOutElisionRow(3), 24));
});

test('applyFrame: scrollbackElidedCount with NO marker in ansiPatch → client prepends one and beacons once', () => {
  const term = collectingTerm(10);
  const sent = [];
  const session = {};
  applyFrame(session, term, {
    seq: 1, baseSeq: 0, ansiPatch: 'PATCH', scrollbackElidedCount: 5,
  }, { sendAck: () => {}, send: (msg) => sent.push(msg) });
  const written = term.writes.join('');
  assert.ok(written.includes('5 rows elided (full transcript in Conversation)'),
    'a missing marker is painted defensively');
  assert.ok(written.indexOf('5 rows elided') < written.indexOf('PATCH'),
    'the elision row is streamed in BEFORE the frame content, matching the server ordering');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].type, 'client-diag');
  assert.strictEqual(sent[0].event, 'scrollback-elided');
  assert.strictEqual(sent[0].details.count, 5);
  assert.strictEqual(sent[0].details.seq, 1);
});

test('applyFrame: scrollbackElidedCount but ansiPatch ALREADY carries a marker → no duplicate row, beacon still fires once', () => {
  const term = collectingTerm(10);
  const sent = [];
  const patchWithMarker = _streamScrollbackRow(_scrollOutElisionRow(5), 10) + 'PATCH';
  applyFrame({}, term, {
    seq: 2, baseSeq: 0, ansiPatch: patchWithMarker, scrollbackElidedCount: 5,
  }, { sendAck: () => {}, send: (msg) => sent.push(msg) });
  const written = term.writes.join('');
  const occurrences = written.split('rows elided').length - 1;
  assert.strictEqual(occurrences, 1, 'the server-authored marker is not duplicated');
  assert.strictEqual(sent.length, 1, 'the beacon fires for every elision, whoever painted the marker');
  assert.strictEqual(sent[0].event, 'scrollback-elided');
  assert.strictEqual(sent[0].details.count, 5);
});

test('applyFrame: scrollbackElidedCount === 0 → no marker, no beacon', () => {
  const term = collectingTerm(10);
  const sent = [];
  applyFrame({}, term, { seq: 3, baseSeq: 0, ansiPatch: 'PATCH', scrollbackElidedCount: 0 }, {
    sendAck: () => {}, send: (msg) => sent.push(msg),
  });
  assert.strictEqual(term.writes.join(''), 'PATCH');
  assert.strictEqual(sent.length, 0);
});

test('applyFrame: the scrollback-elided beacon is rate-limited to one per session per 5s', () => {
  const term = collectingTerm(10);
  const sent = [];
  const session = {};
  const deps = { sendAck: () => {}, send: (msg) => sent.push(msg) };
  applyFrame(session, term, { seq: 4, baseSeq: 0, ansiPatch: 'A', scrollbackElidedCount: 2 }, deps);
  applyFrame(session, term, { seq: 5, baseSeq: 4, ansiPatch: 'B', scrollbackElidedCount: 2 }, deps);
  assert.strictEqual(sent.length, 1, 'a second drop within the 5s window is still painted but not re-beaconed');
});

test('applyFrame: without deps.send, the fallback still paints the marker but never throws', () => {
  const term = collectingTerm(10);
  assert.doesNotThrow(() => {
    applyFrame({}, term, { seq: 6, baseSeq: 0, ansiPatch: 'PATCH', scrollbackElidedCount: 1 }, { sendAck: () => {} });
  });
  assert.ok(term.writes.join('').includes('1 rows elided'));
});
