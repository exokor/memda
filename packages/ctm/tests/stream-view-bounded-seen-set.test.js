'use strict';

// _parentUuidSeen and
// _messageFingerprintSeen were plain, unbounded per-session Sets — a session left open
// long enough accumulates dedup keys for the life of the tab with no cap. This pins:
//   (a) the bounded-set helper itself evicts the oldest key at the cap and stays
//       has()/add()-compatible with the plain-Set call sites it replaces;
//   (b) all four construction sites in stream-view.js actually use it, not `new Set()`.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const StreamView = require('../public/js/stream-view');

test('_createBoundedSeenSet evicts the oldest key once the cap is exceeded', () => {
  const seen = StreamView._createBoundedSeenSet(3);
  seen.add('a'); seen.add('b'); seen.add('c');
  assert.equal(seen.has('a'), true);
  seen.add('d'); // over cap -> evicts 'a' (oldest)
  assert.equal(seen.has('a'), false, 'oldest key must be evicted once over cap');
  assert.equal(seen.has('b'), true);
  assert.equal(seen.has('c'), true);
  assert.equal(seen.has('d'), true);
});

test('_createBoundedSeenSet: a re-added key does not itself get evicted next', () => {
  const seen = StreamView._createBoundedSeenSet(2);
  seen.add('a'); seen.add('b');
  seen.add('a'); // re-add 'a' — moves it to the front of eviction order
  seen.add('c'); // over cap -> should evict 'b', not 'a'
  assert.equal(seen.has('a'), true, 're-added key must survive the next eviction');
  assert.equal(seen.has('b'), false);
  assert.equal(seen.has('c'), true);
});

test('an evicted key that reappears is treated as unseen (documented, acceptable semantics)', () => {
  const seen = StreamView._createBoundedSeenSet(1);
  seen.add('x');
  seen.add('y'); // evicts 'x'
  assert.equal(seen.has('x'), false);
  seen.add('x'); // 'x' can be re-added / re-rendered
  assert.equal(seen.has('x'), true);
});

test('STREAM_SEEN_SET_LIMIT is 5000', () => {
  assert.equal(StreamView.STREAM_SEEN_SET_LIMIT, 5000);
});

test('all four _parentUuidSeen/_messageFingerprintSeen construction sites use the bounded helper, not new Set()', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'stream-view.js'), 'utf8');
  // Scoped to the _parentUuidSeen/_messageFingerprintSeen construction idiom specifically —
  // an unrelated local "seen" Set exists elsewhere (_addLookupCandidate's own dedup, not a
  // long-lived per-session map) and must NOT be flagged here.
  assert.doesNotMatch(source,
    /seen = new Set\(\);\s*\n\s*_streamState\._messageFingerprintSeen\.set/,
    '_messageFingerprintSeen construction must use _createBoundedSeenSet, not new Set()');
  assert.doesNotMatch(source,
    /seen = new Set\(\);\s*\n\s*_streamState\._parentUuidSeen\.set/,
    '_parentUuidSeen construction (in _commitReviewStreamEvent) must use _createBoundedSeenSet, not new Set()');
  assert.match(source, /_streamState\._parentUuidSeen\.set\(sessionId, _createBoundedSeenSet\(/,
    'the primed-page reset site must default through the bounded helper');
  assert.match(source, /seen = _createBoundedSeenSet\(STREAM_SEEN_SET_LIMIT\);\s*\n\s*_streamState\._parentUuidSeen\.set/,
    'the live-path read-with-fallback sites must default through the bounded helper');
});
