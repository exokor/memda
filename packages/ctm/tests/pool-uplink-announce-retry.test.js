'use strict';

// lib/pool-uplink.js `start()` memoised the coordinator announce BEFORE `_announce` settled, so an
// announce the coordinator REFUSED — 401 on the relay ingress — was never retried until
// `stop()`. The member sat link-less and nothing on the box named why. The memo is now written only
// once `_announce` RESOLVES true; a refusal leaves `announced === ''` (so the next tick's `start()`
// announces again) and names `lastError: 'announce_refused'`, with `lastAnnounce: { status, at }`
// carrying the walk's own verdict.
//
//   *      every base answers 401 ⇒ status().lastError === 'announce_refused' and announced === '',
//          and the next start() announces AGAIN (the fake fetch counts 2 calls).
//   *      an announce answering 200 is not repeated on the next start() with the same id (1 call).
//   *      the existing pool-uplink tests pass unchanged — they pin the reach-loop ARRAY
//          `dialer.status()` returns, which this change does not touch (the announce verdict rides a
//          new accessor, `dialer.announceStatus()`).
//
// Everything is injected: a counting `fetchImpl` and the same fake-WebSocket rig
// tests/pool-uplink-self-id.test.js uses. No socket is opened and the network is never dialled.

// @test-inputs: ../lib/pool-uplink.js ../lib/reach-dialer.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const poolUplinkModule = require('../lib/pool-uplink');

const POOL_TOKEN = 'ctmpool1_announceretry.dGVzdC1zZWNyZXQtMDE';
const SELF = 'ctm-test-a-3456';
const COORD = 'ctm-coord-3456';
const BASE = 'http://coord:6600';

/** The upgrade `lib/reach-dialer.js` opens, recorded — the same rig tests/pool-uplink-self-id.test.js uses. */
function dialRig() {
  const opened = [];
  class FakeWebSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      opened.push(this);
    }
    close() { /* the rig never re-opens a closed loop */ }
    ping() { /* the fake never answers a pong — this file never reaches a ping tick */ }
  }
  const inert = () => ({ close() { /* no session to tear down */ } });
  return { opened, FakeWebSocket, inert };
}

/** Flush the microtask queue enough for the fire-and-forget announce to settle. */
async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

/**
 * A pool dialer whose announce answers `status` on every base, with the announce POSTs counted.
 * `announces` records `{ url, status }` in call order.
 */
function announceRig(status) {
  const rig = dialRig();
  const announces = [];
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => SELF,
    selfName: () => 'Box A',
    now: () => 1000,
    fetchImpl: async (url) => {
      announces.push({ url, status });
      return { status };
    },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });
  return { dialer, announces, rig };
}

// ── A refused announce is NAMED and RETRIED ────────────────────────────────────────────────

test('a 401 on every base leaves announced === "" and names announce_refused, then retries', async () => {
  const { dialer, announces } = announceRig(401);

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();

  assert.equal(announces.length, 1, 'the first start() announced once');
  assert.equal(announces[0].url, `${BASE}/api/reach/links`);
  assert.deepEqual(dialer.announceStatus(), {
    announced: '',
    lastError: 'announce_refused',
    lastAnnounce: { status: 401, at: 1000 },
  }, 'a REFUSED announce is never memoised — the memo stays empty and the reason is named');

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();

  assert.equal(announces.length, 2, 'the next start() announces AGAIN (the old memo swallowed this)');
  assert.equal(dialer.announceStatus().announced, '', 'and the row is still not filed');
  assert.equal(dialer.announceStatus().lastAnnounce.status, 401);
});

test('the uplink status() carries the refused announce verdict', async () => {
  const { dialer, announces } = announceRig(401);
  const uplink = poolUplinkModule.createPoolUplink({
    dialer,
    enabled: true,
    now: () => 5000,
    assignment: () => ({ coordinatorId: COORD, selfId: SELF, urls: [BASE] }),
    probeReader: () => ({ reachable: false }),
    lanReader: () => false, // the member cannot reach any coordinator LAN url ⇒ the start rule dials
    logger: null,
  });

  uplink.tick();
  await settle();

  try {
    assert.equal(announces.length, 1, 'one tick dialled once and announced once');
    const status = uplink.status();
    assert.equal(status.lastError, 'announce_refused', 'status() names WHY nothing was filed');
    assert.equal(status.announced, '', 'status() reports the empty memo');
    assert.deepEqual(status.lastAnnounce, { status: 401, at: 1000 }, 'and the walk’s HTTP verdict');
    assert.ok(Array.isArray(status.dialer), 'status().dialer stays the reach dialer’s own loop list');
  } finally {
    uplink.stop();
  }
});

// ── An ACCEPTED announce is memoised ──────────────────────────────────────────────────────

test('a 200 memoises the id — the next start() with the same id does NOT announce again', async () => {
  const { dialer, announces } = announceRig(200);

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();

  assert.equal(announces.length, 1, 'the first start() announced once');
  assert.deepEqual(dialer.announceStatus(), {
    announced: SELF,
    lastError: '',
    lastAnnounce: { status: 200, at: 1000 },
  }, 'an accepted row is memoised under the dialer’s own id, with no error');

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();

  assert.equal(announces.length, 1, 'the row is already filed — start() is idempotent on the announce');
});

test('the memo is per-id — a LATER id announces again', async () => {
  const rig = dialRig();
  let id = SELF;
  const announces = [];
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => id,
    fetchImpl: async () => { announces.push(1); return { status: 200 }; },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();
  id = 'ctm-test-a-3457';
  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();

  assert.equal(announces.length, 2, 'a different grantor id is a different row');
  assert.equal(dialer.announceStatus().announced, 'ctm-test-a-3457');
});

// ── the walk’s verdict: no base answering at all, and recovery ───────────────────────────────────

test('a base that never answers records lastAnnounce.status === "error" (and still retries)', async () => {
  const rig = dialRig();
  let calls = 0;
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => SELF,
    now: () => 77,
    fetchImpl: async () => { calls += 1; throw new Error('econnrefused'); },
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();

  assert.equal(calls, 1);
  assert.deepEqual(dialer.announceStatus().lastAnnounce, { status: 'error', at: 77 }, 'no response is "error", not a fabricated 200');
  assert.equal(dialer.announceStatus().announced, '');
  assert.equal(dialer.announceStatus().lastError, 'announce_refused');
});

test('a refusal the next start() turns into a 200 clears the error and memoises the id', async () => {
  const rig = dialRig();
  const statuses = [401, 200];
  const dialer = poolUplinkModule.createPoolDialer({
    credential: () => POOL_TOKEN,
    selfId: () => SELF,
    now: () => 42,
    fetchImpl: async () => ({ status: statuses.shift() || 200 }),
    WebSocketImpl: rig.FakeWebSocket,
    createWebSocketStream: rig.inert,
    serveLink: rig.inert,
  });

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();
  assert.equal(dialer.announceStatus().lastError, 'announce_refused');

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();
  assert.deepEqual(dialer.announceStatus(), {
    announced: SELF,
    lastError: '',
    lastAnnounce: { status: 200, at: 42 },
  }, 'a later acceptance is a clean state — the retry is what recovers the member');

  dialer.start({ urls: [BASE], coordinatorId: COORD });
  await settle();
  assert.equal(dialer.announceStatus().announced, SELF, 'and it stays memoised');
});
