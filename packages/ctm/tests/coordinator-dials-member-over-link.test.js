'use strict';

// @test-inputs: ../lib/member-dial-candidates.js ../lib/remote-machine-proxy.js ../lib/peer-transport.js ../lib/peer-request-status.js helpers/tcp-hold-server.js ../lib/link-quality-wiring.js ../lib/lan-shared.js ../lib/api/machine-pool.js ../lib/machine-registry.js ../lib/reach-links.js ../lib/peer-path.js ../lib/peer-path-boot.js

// (task "the coordinator stops dialling an outbound-only member's dead LAN origin"):
//
//   (a) a live link for X (transport 'reach'/'uplink', the overlay `lib/machine-registry-reach.js`
//       `viewFields` publishes) ⇒ EVERY purpose's dial list names the link egress and NEVER the stored
//       LAN origin, even though the row still carries the stale `lanTls` pin.
//   (r) a RELAY (relay.example) or PUBLIC (TEST-NET-3) origin is never demoted, and a
//       demotion held for a LAN origin never shadows it — the next request dials.
//   (d) a TCP-accepting but TLS-dead origin counts as UNREACHABLE (a raw loopback accept-and-hold
//       listener, tests/helpers/tcp-hold-server.js) — never as reachable — so the transport reports it.
//   (b) no link, X outbound-only: the FIRST dial fails, the transport reports the failure to the store,
//       and a later request inside the backoff is refused fast (`machine_origin_demoted`) with ZERO
//       dials; past the backoff the origin is dialled again.
//   (c) the link comes back: the link lane is dialled AT ONCE (its egress is never held back by a
//       demotion recorded against the dead LAN origin), and a successful dial clears the demotion.
//   (e) the pool-credentials reader (rosterMembers) carries the same overlay.
//   (n) the backoff is capped at 60 s, and a NETWORK CHANGE (the real
//       `[peer-path] reset reason=network_change|wake` signal) forgets every demotion.
//
// Tier: unit. Every dial is loopback with an OS-assigned port, reached through the transport's own
// `isLanHost` TEST SEAM; no test opens a socket to a non-loopback address. Dial counting is a
// `node:tls` `connect` SPY in this file — production carries no dial counter. Machine names are
// placeholders (coord-a/member-b), the dead origin is 10.0.0.x, the relay is relay.example. The
// hold server is closed in the case's own finally, so no `listen(0)` handle is abandoned.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const peerTransport = require('../lib/peer-transport');
const peerPath = require('../lib/peer-path');
const { installPeerPath } = require('../lib/peer-path-boot');
const { applicationDialCandidates, bearerDialCandidates } = require('../lib/member-dial-candidates');
const { machineDialCandidates } = require('../lib/remote-machine-proxy');
const originStatus = require('../lib/peer-request-status');
const machinePoolApi = require('../lib/api/machine-pool');
const { startHoldServer } = require('./helpers/tcp-hold-server');

/** Install a controlled lib/reach-links.js store through the require cache; returns a restore fn. */
function installReachStub(store) {
  const path = require.resolve('../lib/reach-links');
  const saved = require.cache[path];
  require.cache[path] = {
    id: path, filename: path, loaded: true,
    exports: { getLinkStore: () => ({ live: store.live, list: store.list || (() => []) }) },
  };
  return function restore() {
    if (saved) require.cache[path] = saved;
    else delete require.cache[path];
  };
}

/**
 * Count the REAL pinned dial attempts in `fn` by spying on `node:tls`'s `connect` — the one call
 * `_startPinnedAttempt` makes (lib/peer-transport/parts/01-note-socket.js:363). Production keeps no
 * dial counter: the count lives here.
 */
async function countDials(fn) {
  const original = tls.connect;
  let dials = 0;
  tls.connect = function counted(...args) { dials += 1; return original.apply(this, args); };
  try {
    return { result: await fn(), dials: () => dials };
  } finally {
    tls.connect = original;
  }
}

/** Spy on the store's consult/report pair, so the transport→store wiring is observable. */
function spyOnStore() {
  const calls = { consulted: [], reported: [] };
  const realIs = originStatus.isOriginDemoted;
  const realDemote = originStatus.demoteOrigin;
  originStatus.isOriginDemoted = (origin, now) => { calls.consulted.push(String(origin)); return realIs(origin, now); };
  originStatus.demoteOrigin = (origin, opts) => { calls.reported.push({ origin: String(origin), code: (opts && opts.code) || '' }); return realDemote(origin, opts); };
  return {
    calls,
    restore() { originStatus.isOriginDemoted = realIs; originStatus.demoteOrigin = realDemote; },
  };
}

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
// The TEST SEAM: the fixture listens on loopback, so the transport is told loopback IS the private
// LAN host under test. Production passes no predicate at all.
const LAN_SEAM = (hostname) => hostname === LOOPBACK;
/** The LAN stand-in for a demotable origin: a real RFC1918 address, never dialled (the guard refuses
 * before any socket — see the "fails fast" case). */
const ANY_LAN = () => true;
const DEAD_ORIGIN = `https://${ip(10, 0, 0, 9)}:3466`;
const LINK_EGRESS = `https://${LOOPBACK}:3999`;
const RELAY_ORIGIN = 'https://relay.example';
const PUBLIC_ORIGIN = `https://${ip(203, 0, 113, 9)}:8443`;
const PIN = 'a'.repeat(64);

/** The row `viewFields` publishes for a live link: the egress as url/urls + transport, PLUS the stale
 * direct-path pins a manifest probe persisted before the link existed. */
function linkedRow({ transport = 'uplink' } = {}) {
  return {
    instanceId: 'member-b',
    displayName: 'member-b',
    url: LINK_EGRESS,
    urls: [LINK_EGRESS],
    transport,
    lanTls: { fingerprint: PIN, urls: [DEAD_ORIGIN] },
    peer: { memberKey: 'member-b-key', relayOrigins: [RELAY_ORIGIN] },
  };
}

/** A row that PINS `origin` (so `pinnedDialOptions` returns options and the dial reaches `_pinnedFetch`). */
function pinnedRow(origin) {
  return { instanceId: 'member-b', url: origin, urls: [origin], lanTls: { fingerprint: PIN, urls: [origin] } };
}

beforeEach(() => {
  originStatus._resetOriginStatusForTests();
});

afterEach(() => {
  originStatus._resetOriginStatusForTests();
});

// =============================================================================================
// (a) a live link ⇒ the link egress, never the stored LAN origin
// =============================================================================================

test('(a) a live link: the pool-config lane (bearer) and the sync-manifest/hub-bridge lane (application) both dial the link egress, never the stored LAN origin', () => {
  const row = linkedRow();

  // The pool-config / pool-credentials / population lane (`machineDialCandidates` -> `bearerDialCandidates`).
  const poolConfig = machineDialCandidates(row, row.url);
  assert.deepEqual(poolConfig, [LINK_EGRESS], 'the pool-config lane dials the link egress alone');
  assert.equal(bearerDialCandidates(row).map((c) => c.url).join('|'), LINK_EGRESS, 'and the bearer list agrees');

  // The sync-manifest (`_dialUrls`) / hub-bridge (`peerCandidates`) lane.
  const application = applicationDialCandidates(row, { bootstrap: true });
  assert.deepEqual(application.map((c) => c.url), [LINK_EGRESS],
    'the application lane dials the link egress alone — never the row\'s stale LAN pin');

  for (const urls of [poolConfig, application.map((c) => c.url)]) {
    assert.ok(!urls.includes(DEAD_ORIGIN), `no dial to the stored LAN origin (${DEAD_ORIGIN})`);
    assert.ok(!urls.some((url) => {
      try { return new URL(url).origin === new URL(DEAD_ORIGIN).origin; } catch { return false; }
    }), 'not even an origin-equivalent spelling of it');
  }

  // Control: a NON-linked row keeps its LAN pin first (the link rewrite is the only difference).
  const direct = { ...linkedRow(), transport: 'direct' };
  assert.equal(machineDialCandidates(direct, direct.url)[0], DEAD_ORIGIN, 'a direct row still dials its pin');
});

// =============================================================================================
// (r) relay / public origins are NEVER demoted, and never shadowed
// =============================================================================================

test('(r) a relay or public origin is never demoted, and a LAN demotion never shadows it', async () => {
  // The rule itself: only a private LAN address is demotable.
  assert.equal(originStatus.isDemotableOrigin(RELAY_ORIGIN), false, 'a relay name is not a LAN address');
  assert.equal(originStatus.isDemotableOrigin(PUBLIC_ORIGIN), false, 'nor is a public address');
  assert.equal(originStatus.isDemotableOrigin(`https://${LOOPBACK}:3466`), false, 'nor loopback');
  assert.equal(originStatus.isDemotableOrigin(DEAD_ORIGIN), true, 'a 10/8 address is');
  assert.equal(originStatus.isDemotableOrigin(`https://${ip(192, 168, 1, 5)}:3466`), true, 'as is 192.168/16');
  assert.equal(originStatus.isDemotableOrigin(`https://${ip(172, 16, 4, 4)}:3466`), true, 'and 172.16/12');

  for (const origin of [RELAY_ORIGIN, PUBLIC_ORIGIN, `https://${LOOPBACK}:3466`]) {
    assert.equal(originStatus.demoteOrigin(origin, { code: 'ECONNRESET' }), 0, `${origin} is never demoted`);
    assert.equal(originStatus.isOriginDemoted(origin), false, `${origin} stays dialable`);
  }

  // And a demotion held for a LAN origin never shadows another origin: the relay dial still happens.
  originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH' });
  assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), true, 'fixture: the LAN origin is parked');
  const dialled = [];
  const fetchImpl = (url) => { dialled.push(String(url)); return Promise.resolve({ ok: true, status: 200, headers: new Map(), text: async () => '{}' }); };
  const answer = await peerTransport.peerFetch(`${RELAY_ORIGIN}/api/x`, { method: 'GET' }, { fetchImpl, row: null });
  assert.equal(answer.status, 200, 'the relay dial is not refused');
  assert.deepEqual(dialled, [`${RELAY_ORIGIN}/api/x`], 'and it reached the caller\'s own transport');
});

// =============================================================================================
// (d) a TCP-accepting but TLS-dead origin counts as unreachable
// =============================================================================================

test('(d) a TCP-accepting but TLS-dead origin counts as unreachable and is reported to the store', async () => {
  const hold = await startHoldServer({ host: LOOPBACK });
  const spy = spyOnStore();
  try {
    const origin = `https://${LOOPBACK}:${hold.port}`;
    const row = { instanceId: 'member-b', url: '', urls: [], reach: 'link-only', lanTls: { fingerprint: 'b'.repeat(64), urls: [origin] } };
    const error = await peerTransport.peerFetch(`${origin}/api/sync/manifest`, { method: 'GET' }, { row, isLanHost: LAN_SEAM, remainingMs: 300 }).then(() => null, (e) => e);
    assert.ok(error, 'the dial fails — a completed TCP connect is not a reachable peer');
    assert.ok(['machine_connect_deadline', 'machine_tls_handshake_timeout'].includes(error.code),
      `the failure is a connect/handshake deadline, got ${error.code}`);
    assert.ok(originStatus.isUnreachableError(error), 'and the store classifies it as unreachable');
    assert.equal(spy.calls.reported.length, 1, 'the transport reported the failure to the store exactly once');
    assert.equal(spy.calls.reported[0].origin, origin, 'naming the origin that failed');
    // Non-LAN (loopback here) ⇒ the store refuses to park it, so the next request dials again.
    assert.equal(originStatus.isOriginDemoted(origin), false, 'a non-LAN origin is never left parked');
  } finally {
    spy.restore();
    try { await hold.close(); } catch { /* expected: the hold server may already be closed */ }
  }
});

// =============================================================================================
// (b) no link, outbound-only X: a demoted origin fails fast with no dial
// =============================================================================================

test('(b) a demoted LAN origin fails fast: machine_origin_demoted, no socket, and dials again past the backoff', async () => {
  // Pre-park the real RFC1918 origin. NOTHING here dials it — the guard refuses before a socket.
  originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'machine_connect_deadline' });
  assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), true, 'fixture: the origin is parked');

  const row = pinnedRow(DEAD_ORIGIN);
  const started = Date.now();
  const { result: error, dials } = await countDials(() => (
    peerTransport.peerFetch(`${DEAD_ORIGIN}/api/pool/config`, { method: 'POST', body: '{}' }, { row, isLanHost: ANY_LAN, remainingMs: 300 })
      .then(() => null, (e) => e)
  ));
  const elapsed = Date.now() - started;
  assert.equal(error && error.code, 'machine_origin_demoted', 'the request is refused before dialling');
  assert.equal(dials(), 0, 'and it opened NO socket at all');
  assert.ok(elapsed < 100, `it fails fast (${elapsed} ms), not in a 3 s deadline`);

  // Recovery is not permanent: past the backoff the origin is dialled again.
  originStatus._forceOriginDemotionExpiryForTests(DEAD_ORIGIN);
  assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), false, 'the backoff expires');
  assert.equal(originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'machine_connect_deadline' }) > 0, true,
    'and a fresh failure re-parks it (the guard is re-armable)');
});

// =============================================================================================
// (c) the link comes back: its egress is dialled at once, and success clears a demotion
// =============================================================================================

test('(c) a link that comes back is dialled at once — its egress is not held back by a demotion of the dead LAN origin', () => {
  // A demotion recorded against the DEAD LAN origin must never shadow the link egress.
  originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH' });
  const row = linkedRow({ transport: 'reach' });
  assert.deepEqual(applicationDialCandidates(row, { bootstrap: true }).map((c) => c.url), [LINK_EGRESS],
    'the link lane still names only its egress while another origin is demoted');
  assert.deepEqual(machineDialCandidates(row, row.url), [LINK_EGRESS], 'and so does the bearer lane');

  // A successful dial clears the demotion for its own origin (the success path the response handler runs).
  originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'machine_connect_deadline' });
  assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), true, 'fixture: the origin is demoted');
  assert.equal(originStatus.clearOrigin(DEAD_ORIGIN), true, 'clearOrigin releases it');
  assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), false, 'and the next request dials at once');
});

// =============================================================================================
// (e) the pool-credentials reader (rosterMembers) carries the same overlay
// =============================================================================================

test('(e) pool-credentials rosterMembers(): a linked member names the link egress and drops its stale LAN pin', () => {
  require('../lib/machine-registry'); // boot the reach access onto the shared state (lib/machine-registry/state)
  const restore = installReachStub({
    live: (id) => (id === 'member-b' ? { egressUrl: LINK_EGRESS, grantToken: 'g', linkId: 'l', kind: 'pool' } : null),
  });
  try {
    machinePoolApi.configure({
      db: {
        listMachineRows: () => ([{
          instanceId: 'member-b',
          displayName: 'member-b',
          url: DEAD_ORIGIN,
          urls: [DEAD_ORIGIN],
          lanTls: { fingerprint: PIN, urls: [DEAD_ORIGIN] },
          peer: { memberKey: 'member-b-key', relayOrigins: [RELAY_ORIGIN] },
        }]),
      },
      pool: { isMember: () => true, selfRecordStore: () => null },
      listeners: () => [],
      publicOrigin: () => 'https://coord-a.example:3456',
      machineSelf: { current: () => ({ outboundOnly: false }) },
    });
    const row = machinePoolApi.rosterMembers().find((r) => r.instanceId === 'member-b');
    assert.ok(row, 'the linked member is on the roster');
    assert.equal(row.transport, 'uplink', 'the row carries the link transport (a pool uplink)');
    assert.equal(row.url, LINK_EGRESS, 'and its dial url is the link egress, not the dead LAN origin');
    assert.deepEqual(row.urls, [LINK_EGRESS], 'urls name the egress alone');
    assert.equal('lanTls' in row, false, 'no stale LAN pin on a linked roster row');
    assert.equal('peer' in row, false, 'nor a stale peer block');
    // The dial list the pool-credentials forward builds from this row is the egress alone.
    assert.deepEqual(machineDialCandidates(row, row.url), [LINK_EGRESS], 'forwardMachineHttp dials the link');
  } finally {
    restore();
  }
});

// =============================================================================================
// (n) the 60 s ceiling, and a network change forgets everything
// Runs LAST: it installs the real peer-path layer (one process-wide dialer), which the cases above
// must not have had under them.
// =============================================================================================

test('(n) the backoff is capped at 60 s (base 15 s, doubling), and a network change forgets every demotion', async () => {
  // 15 s, 30 s, 60 s, 60 s … — never the old 5-minute park.
  assert.equal(originStatus.DEMOTE_BASE_MS, 15_000, 'the first failure parks for 15 s');
  assert.equal(originStatus.DEMOTE_CAP_MS, 60_000, 'and the ceiling is a minute');
  const t0 = 1_000_000;
  const first = originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH', now: t0 });
  const second = originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH', now: t0 });
  const third = originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH', now: t0 });
  const fourth = originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH', now: t0 });
  assert.deepEqual(
    [first, second, third, fourth].map((until) => until - t0),
    [15_000, 30_000, 60_000, 60_000],
    'the window doubles from 15 s and stops at 60 s',
  );
  assert.equal(originStatus.originDemotion(DEAD_ORIGIN, t0).failures, 4, 'four consecutive failures recorded');

  // The REAL `path-reset` signal (`lib/peer-path.js reset()`, reason `network_change`/`wake`,
  // driven by `@memda/shared/network/link-watch.js`) forgets every demotion.
  originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'EHOSTUNREACH' });
  assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), true, 'fixture: parked before the change');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pathreset-'));
  const S = { populationSelfInstanceId: () => 'coord-a', _deps: {} };
  let handle = null;
  try {
    handle = installPeerPath(S, {
      proofStorePath: path.join(tmp, 'proofs.json'),
      rows: () => [],
      coordinatorId: () => '',
      linkQuality: { resetEpoch() {} },
      linkQualityWiring: { noteNetworkWake() {} },
      links: false,
      linkWatch: { stop() {} },
      setTimeout: () => ({ unref() {} }),
      clearTimeout: () => {},
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      WebSocketImpl: function FakeWs() {},
      createWebSocketStream: () => null,
    });
    peerPath.reset('network_change');
    assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), false, 'the network change released the origin');
    // `wake` is the same signal (a sleep may have moved the network) and clears too.
    originStatus.demoteOrigin(DEAD_ORIGIN, { code: 'ETIMEDOUT' });
    assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), true, 'fixture: parked again');
    peerPath.reset('wake');
    assert.equal(originStatus.isOriginDemoted(DEAD_ORIGIN), false, 'a wake releases it too');
  } finally {
    try { if (handle && typeof handle.stop === 'function') handle.stop(); } catch { /* expected: the layer may already be stopped */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* expected: a missing scratch dir is fine */ }
  }
});
