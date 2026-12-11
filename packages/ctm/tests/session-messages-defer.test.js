'use strict';

// Rule 1: apiSessionMessages must NEVER project/serialize a conversation on the main loop. When the
// read pool can't build a fresh response, the handler defers — serving a stale last-good buffer or a
// 503-retry. This locks in the decision (`shouldDefer`) + the response behavior (`serveDeferred`).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMessagesDeferStore } = require('../lib/session-messages-defer');

// Minimal res spy.
function fakeRes() {
  return {
    statusCode: null, headers: null, body: null, ended: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    end(buf) { this.body = buf; this.ended = true; },
  };
}

test('shouldDefer: defer when the pool is enabled, run on-main only when pool is disabled', () => {
  const s = createMessagesDeferStore();
  assert.equal(s.shouldDefer(true), true, 'pool enabled → defer (never main)');
  assert.equal(s.shouldDefer(false), false, 'pool disabled (CTM_READ_POOL=0) → on-main last resort');
  assert.equal(s.shouldDefer(undefined), false);
});

test('serveDeferred with no stale → 503 retry (never a body built on main)', () => {
  const s = createMessagesDeferStore();
  const res = fakeRes();
  const outcome = s.serveDeferred(res, 'sessA', { allowStaleFull: true });
  assert.equal(outcome, '503');
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers['Retry-After'], '1');
  assert.equal(res.headers['X-Msg-Defer'], '1');
  assert.deepEqual(JSON.parse(res.body), {
    deferred: true,
    retry: true,
    reason: 'pool_saturated',
  });
});

test('serveDeferred serves the stashed last-good buffer when allowed', () => {
  let now = 10_000;
  const s = createMessagesDeferStore({ now: () => now });
  const good = Buffer.from('[{"role":"user","text":"hi"}]', 'utf8');
  s.stash('sessB', good);
  assert.equal(s.hasStale('sessB'), true);

  const res = fakeRes();
  const outcome = s.serveDeferred(res, 'sessB', { allowStaleFull: true });
  assert.equal(outcome, 'stale');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['X-Msg-Cache'], 'stale-defer');
  assert.equal(res.headers['X-Msg-Stale-Reason'], 'stale-defer');
  assert.equal(res.headers['X-Msg-Cache-Age'], '0');
  assert.equal(res.body, good, 'byte-identical stale buffer, no main-thread rebuild');
  now += 9_500;
  const aged = fakeRes();
  assert.equal(s.serveDeferred(aged, 'sessB', { allowStaleFull: true }), 'stale');
  assert.equal(aged.headers['X-Msg-Cache-Age'], '9');
});

test('serveDeferred refuses last-good buffers beyond the stale age cap', () => {
  let now = 1000;
  const s = createMessagesDeferStore({ maxAgeMs: 600_000, now: () => now });
  s.stash('expired', Buffer.from('[]'));
  now += 600_001;
  assert.equal(s.hasStale('expired'), false);
  const res = fakeRes();
  assert.equal(s.serveDeferred(res, 'expired', { allowStaleFull: true }), '503');
  assert.equal(res.statusCode, 503);
});

test('page reads never serve a full-shape stale (allowStaleFull omitted → always 503)', () => {
  const s = createMessagesDeferStore();
  s.stash('sessC', Buffer.from('[]'));
  const res = fakeRes();
  const outcome = s.serveDeferred(res, 'sessC'); // no allowStaleFull → don't serve a full body to a page request
  assert.equal(outcome, '503');
  assert.equal(res.statusCode, 503);
});

test('stash ignores non-buffers and bounds the LRU', () => {
  const s = createMessagesDeferStore({ max: 2 });
  s.stash('x', 'not-a-buffer');
  assert.equal(s.hasStale('x'), false);
  s.stash('a', Buffer.from('1'));
  s.stash('b', Buffer.from('2'));
  s.stash('c', Buffer.from('3')); // evicts 'a'
  assert.equal(s.size(), 2);
  assert.equal(s.hasStale('a'), false, 'oldest evicted');
  assert.equal(s.hasStale('c'), true);
});
