'use strict';

// (delivery-path reset): red-first coverage for server.js's `_requestKeyframeGrant`
// (the 250ms trailing floor that replaced the 15s/2s throttle-with-NACK) driven through the REAL
// extracted `decideKeyframeFloor` (lib/state-sync/keyframe-floor.js) with injected/mocked timers
// -- never a real sleep (AGENTS.md test hygiene). Same slice-and-vm-sandbox house pattern as
// tests/fence-breaker.test.js and tests/state-sync-keyframe-req-content-recovery-epoch.test.js
// (server.js can't be required directly).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const { decideKeyframeFloor, KEYFRAME_FLOOR_MS } = require('../lib/state-sync/keyframe-floor');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function buildCtx({ posts, setTimeoutFn, clearTimeoutFn }) {
  return {
    decideKeyframeFloor,
    headlessWorker: { postMessage: (m) => posts.push(m) },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    Map,
    Number,
    String,
    Date,
    Math,
  };
}

function loadRequestKeyframeGrant(ctx) {
  vm.runInNewContext(
    `${extractFunctionSource(server, '_postKeyframeReq', { kind: 'function' }).text}\n`
      + `${extractFunctionSource(server, '_requestKeyframeGrant', { kind: 'function' }).text}\n`
      + 'this._requestKeyframeGrant = _requestKeyframeGrant;\n'
      + 'this._postKeyframeReq = _postKeyframeReq;\n',
    ctx,
  );
  return ctx;
}

test('_requestKeyframeGrant: a first request for a session relays immediately (no floor wait)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const posts = [];
  const ctx = loadRequestKeyframeGrant(buildCtx({ posts, setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout }));
  const ws = { readyState: 1, clientId: 'sock-1', socketGeneration: 1 };
  const relayed = ctx._requestKeyframeGrant(ws, 'sess-1', { requestToken: 'tok-1' });
  assert.equal(relayed, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].type, 'keyframe-req');
  assert.equal(posts[0].sessionId, 'sess-1');
  assert.equal(posts[0].requestToken, 'tok-1');
});

// Two keyframe-reqs 50ms apart -> one immediate relay + EXACTLY
// one relay at the 250ms floor edge, no NACK ever sent (there is no NACK message type in this
// path at all any more).
test('_requestKeyframeGrant: two requests 50ms apart -> one immediate relay + exactly one trailing relay at the floor edge, never a NACK', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const posts = [];
  const ctx = loadRequestKeyframeGrant(buildCtx({ posts, setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout }));
  const ws = { readyState: 1, clientId: 'sock-2', socketGeneration: 1 };

  ctx._requestKeyframeGrant(ws, 'sess-2', { requestToken: 'first' });
  assert.equal(posts.length, 1, 'first request relays immediately');

  t.mock.timers.tick(50);
  ctx._requestKeyframeGrant(ws, 'sess-2', { requestToken: 'second' });
  // Inside the floor: no second relay yet -- one trailing timer armed instead.
  assert.equal(posts.length, 1, 'a request inside the floor does not relay immediately');

  t.mock.timers.tick(KEYFRAME_FLOOR_MS - 50);
  assert.equal(posts.length, 2, 'the trailing timer fires exactly once at the floor edge');
  assert.equal(posts[1].requestToken, 'second', 'the trailing relay carries the LATEST requestToken');

  for (const post of posts) {
    assert.notEqual(post.type, 'keyframe-nack', 'no NACK message type exists in this path any more');
  }
});

// A THIRD, different requestToken arriving before the
// trailing timer fires just updates the pending payload -- it is never NACKed, and it does not
// arm a second timer (only ONE trailing relay ever fires per floor window).
test('_requestKeyframeGrant: a third request with a different requestToken inside the floor updates the pending payload, never a NACK, never a second timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const posts = [];
  const ctx = loadRequestKeyframeGrant(buildCtx({ posts, setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout }));
  const ws = { readyState: 1, clientId: 'sock-3', socketGeneration: 1 };

  ctx._requestKeyframeGrant(ws, 'sess-3', { requestToken: 'a' });
  assert.equal(posts.length, 1);
  t.mock.timers.tick(50);
  ctx._requestKeyframeGrant(ws, 'sess-3', { requestToken: 'b' });
  t.mock.timers.tick(50);
  ctx._requestKeyframeGrant(ws, 'sess-3', { requestToken: 'c' }); // different token, still inside the floor
  assert.equal(posts.length, 1, 'still just the one immediate relay -- nothing NACKed or relayed yet');

  t.mock.timers.tick(KEYFRAME_FLOOR_MS - 100);
  assert.equal(posts.length, 2, 'exactly one trailing relay fires -- not one per coalesced request');
  assert.equal(posts[1].requestToken, 'c', 'the latest (third) requestToken wins');
});

test('_requestKeyframeGrant: a closed socket relays nothing (the only other non-relay besides unknown session, which lives in handleKeyframeReq)', () => {
  const posts = [];
  const ctx = loadRequestKeyframeGrant(buildCtx({ posts, setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout }));
  const ws = { readyState: 3, clientId: 'sock-4', socketGeneration: 1 };
  const relayed = ctx._requestKeyframeGrant(ws, 'sess-4', { requestToken: 'x' });
  assert.equal(relayed, false);
  assert.equal(posts.length, 0);
});
