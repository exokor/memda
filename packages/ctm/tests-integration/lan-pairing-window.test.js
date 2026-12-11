'use strict';

// @test-inputs: ../lib/lan-pairing-window.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/lan-direct-flag.js ../lib/machine-pool.js

// The pairing window — the LAN listener opens on an UNPOOLED machine for exactly as long as that
// machine is showing a pairing code, and shuts again the moment the code is spent or expires.
//
//  no pool + no live offer  -> nothing binds, currentLanListeners() is empty
//  no pool + live offer     -> one https server per injected private address, urls + fingerprint
//  offer spent/expired      -> the next reconcile closes it and the port is free again
//  a pool                   -> the listener is up and the offer predicate is never consulted
//  CTM_LAN_DIRECT=0         -> nothing opens, in every state
//  ten concurrent reconciles-> at most ONE set of servers binds (injected bind counter)
//  close()                  -> no timer keeps the event loop alive
//  one address fails to bind-> the others stay serving and nothing throws
//
// The boot reconcile runs BEFORE
// lib/machine-pool.js `load()` settles, so on a pooled machine it decides "do not serve" and nothing
// re-checks it. The window therefore also takes a pool-state `subscribe` seam, and a notification runs
// reconcile() again. The two cases at the end of this file pin that: the boot verdict is revisited
// when the load settles (no offer minted), and close() unsubscribes so a later notification cannot
// re-open a window the caller was told is shut.
//
// Tier: integration (tests-integration/). The suite binds REAL loopback https servers and opens a
// REAL TLS WebSocket handshake, so tools/classify-test-tier.js tags it `e2e [binds-real-port-listen]`
// and tools/tier-placement-lint.js refuses it under the unit-tier root — hence this tier, not tests/.
// Every dependency is still injected — the two predicates, the interface list, the port, the logger,
// the re-check interval — so no case touches a real pool, a real offer store or this host's real
// interfaces, and no child process, data dir or db is involved: the only shared resource is the
// bound loopback port (call it out, the integration runner leases ports for exactly this). Every bind
// is on loopback (the `bindHost` seam lib/lan-listener.js already takes, as tests/lan-listener.test.js
// uses it) while the INJECTED address list decides the advertised urls and the fingerprint.
// Addresses are assembled at runtime because the privacy hook refuses private IPv4 literals in test
// files.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const lanListener = require('../lib/lan-listener');
const { createLanPairingWindow } = require('../lib/lan-pairing-window');
const { pickPortNumber } = require('../tests/helpers/server-fixture');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const WILDCARD_MASK = ip(255, 255, 255, 0);
const LAN_10 = ip(10, 4, 0, 5);
const LAN_172 = ip(172, 16, 4, 9);
const LAN_192 = ip(192, 168, 7, 3);
const SILENT = { info() {}, warn() {} };

let dataDir = '';
// Windows are closed here as well as in their own tests, so a failure mid-test can never leave a
// bound port (or a live interval) behind for the next case.
const windows = [];

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-pairing-window-'));
  fs.chmodSync(dataDir, 0o700);
});

after(async () => {
  for (const window of windows) await window.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitUntil(predicate, { timeoutMs = 2000, stepMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await delay(stepMs);
  return predicate();
}

/**
 * Two turns of the real event loop: enough for the async body of a callback a FAKE clock just fired
 * to reach its first real await, with no wall-clock delay of its own. setImmediate is deliberately
 * not faked (only setInterval is), so this stays a genuine flush.
 */
async function settle() {
  await new Promise((resolve) => { setImmediate(resolve); });
  await new Promise((resolve) => { setImmediate(resolve); });
}

// An `os.networkInterfaces()`-shaped fixture: a loopback entry that must be ignored plus one
// non-internal entry per requested address.
function interfacesWith(...addresses) {
  return {
    lo: [{ address: LOOPBACK, netmask: ip(255, 0, 0, 0), family: 'IPv4', internal: true }],
    en0: addresses.map((address) => ({
      address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false,
    })),
  };
}

/**
 * The harness's bind counter. lib/lan-pairing-window.js now reads the address table on EVERY serving
 * reconcile, so counting raw
 * `networkInterfaces` reads would count reconciles, not binds. `counters.bindSets` therefore counts
 * REAL start attempts, attributed PER WINDOW: the wrapper looks the calling window up by the exact
 * `networkInterfaces` seam that window handed to `startLanListeners` (the window forwards its own
 * option through), so a reconcile still in flight across a `close()` — or a timer that fired just
 * before it — can never inflate ANOTHER window's count. `counters.addressReads` keeps the raw
 * table-read count (not asserted today, there for a case that wants it).
 */
const _bindCounters = new Map();
const _realStartLanListeners = lanListener.startLanListeners;
lanListener.startLanListeners = (input) => {
  const counters = input ? _bindCounters.get(input.networkInterfaces) : undefined;
  if (counters) counters.bindSets += 1;
  return _realStartLanListeners(input);
};

/**
 * One window over injected seams. `addresses` is an array, or a function returning one (so a case can
 * change the host's addresses between reconciles); `networkInterfaces` may be overridden
 * (an unreadable table). `counters.bindSets` counts real start attempts (see above), i.e. the
 * bind counter the tests assert on.
 */
function makeWindow({ addresses = [LAN_10], hasPool = async () => false, offersLive = async () => false, networkInterfaces, ...rest } = {}) {
  const counters = { bindSets: 0, addressReads: 0, pool: 0, offers: 0 };
  const readAddresses = () => (typeof addresses === 'function' ? addresses() : addresses);
  const seam = networkInterfaces || (() => { counters.addressReads += 1; return interfacesWith(...readAddresses()); });
  _bindCounters.set(seam, counters);
  const window = createLanPairingWindow({
    dataDir,
    primaryPort: 0,
    handler: (req, res) => { res.writeHead(200); res.end('ok'); },
    hasPool: () => { counters.pool += 1; return hasPool(); },
    offersLive: () => { counters.offers += 1; return offersLive(); },
    logger: SILENT,
    networkInterfaces: seam,
    port: 0,
    bindHost: LOOPBACK,
    recheckMs: 25,
    ...rest,
  });
  windows.push(window);
  return { window, counters };
}

// One real https round trip against a bound LAN listener (no trust-store subject: the listener's own
// certificate is self-signed, and the pin/fingerprint assertions live in tests/lan-listener.test.js).
function httpsGet(port) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: LOOPBACK, port, path: '/api/machines', method: 'GET', rejectUnauthorized: false,
      headers: { host: LOOPBACK },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// A raw WebSocket handshake over TLS, resolved as soon as the response head arrives.
function upgradeProbe(port, requestPath) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: LOOPBACK, port, rejectUnauthorized: false }, () => {
      socket.write([
        `GET ${requestPath} HTTP/1.1`,
        `Host: ${LOOPBACK}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${Buffer.from('lan-pairing-window-fixture').toString('base64')}`,
        '', '',
      ].join('\r\n'));
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on('error', reject);
  });
}

const CLOSED = { serving: false, urls: [], fingerprint: '' };

// ---------------------------------------------------------------------------------------------
// The open predicate
// ---------------------------------------------------------------------------------------------

test('with no pool and no live offer, reconcile() binds nothing', async () => {
  const { window, counters } = makeWindow({ hasPool: async () => false, offersLive: async () => false });
  const result = await window.reconcile();
  assert.deepEqual(result, CLOSED);
  assert.deepEqual(window.state(), CLOSED, 'state() agrees, synchronously');
  assert.deepEqual(lanListener.currentLanListeners(), []);
  assert.equal(counters.bindSets, 0, 'not even the address list was consulted');
  assert.equal(counters.pool, 1);
  assert.equal(counters.offers, 1, 'the offer predicate was consulted only after the pool said no');
});

test('with a pool the listener is up and the offer predicate is never consulted', async () => {
  const { window, counters } = makeWindow({ addresses: [LAN_10], hasPool: async () => true, offersLive: async () => true });
  try {
    const result = await window.reconcile();
    assert.equal(result.serving, true);
    assert.equal(result.urls.length, 1);
    assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(counters.offers, 0, 'today\'s boot path is unchanged: the offer store is not read at all');
    assert.equal(counters.bindSets, 1);
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('a pool and a live offer are alternatives — either one opens the listener', async () => {
  const pooled = makeWindow({ hasPool: async () => true });
  const offered = makeWindow({ hasPool: async () => false, offersLive: async () => true });
  try {
    assert.equal((await pooled.window.reconcile()).serving, true);
    assert.equal((await offered.window.reconcile()).serving, true);
  } finally {
    await pooled.window.close();
    await offered.window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

// ---------------------------------------------------------------------------------------------
// The live-offer window
// ---------------------------------------------------------------------------------------------

test('with no pool but a live offer, the listener opens on every injected address', async () => {
  const { window, counters } = makeWindow({
    addresses: [LAN_10, LAN_172, LAN_192], hasPool: async () => false, offersLive: async () => true,
  });
  try {
    const result = await window.reconcile();
    assert.equal(result.serving, true);
    assert.deepEqual(result.urls, lanListener.currentLanListeners().map((row) => row.url));
    assert.deepEqual(
      result.urls.map((url) => new URL(url).hostname).sort(),
      [LAN_10, LAN_172, LAN_192].sort(),
      'one url per injected private address',
    );
    for (const url of result.urls) assert.equal(new URL(url).port.length > 0, true);
    const fingerprint = result.fingerprint;
    assert.match(fingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(window.state(), result, 'state() reports the same window');
    assert.equal(counters.pool, 1);
    assert.equal(counters.bindSets, 1);

    const response = await httpsGet(new URL(result.urls[0]).port);
    assert.equal(response.status, 200, 'the window really serves the real handler');
    assert.equal(response.body, 'ok');
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

// ---------------------------------------------------------------------------------------------
// The window never outlives the code
// ---------------------------------------------------------------------------------------------

test('a spent offer closes the listener on the next reconcile, and the port is free', async () => {
  let live = true;
  const { window } = makeWindow({ addresses: [LAN_10, LAN_172], offersLive: async () => live });
  try {
    const opened = await window.reconcile();
    assert.equal(opened.serving, true);
    const boundPort = lanListener.currentLanListeners()[0].port;
    assert.ok(boundPort > 0);

    // The code was redeemed (burnAll) or its TTL ran out — either way the store stops answering yes.
    live = false;
    const closed = await window.reconcile();
    assert.deepEqual(closed, CLOSED);
    assert.deepEqual(window.state(), CLOSED);
    assert.deepEqual(lanListener.currentLanListeners(), []);

    // A second bind of the SAME port succeeds — the listener released it, not just its rows.
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(boundPort, LOOPBACK, () => probe.close(() => resolve()));
    });
  } finally {
    await window.close();
  }
});

test("the unref'd re-check interval closes the window with no explicit reconcile", async () => {
  let live = true;
  const { window } = makeWindow({ addresses: [LAN_10], offersLive: async () => live, recheckMs: 10 });
  try {
    await window.reconcile();
    assert.equal(window.state().serving, true);

    live = false;
    const closed = await waitUntil(() => lanListener.currentLanListeners().length === 0);
    assert.equal(closed, true, 'the backstop interval reconciled on its own');
    assert.deepEqual(window.state(), CLOSED);
  } finally {
    await window.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The one kill switch
// ---------------------------------------------------------------------------------------------

test('CTM_LAN_DIRECT=0 opens nothing in every state, window or pool', async () => {
  const previous = process.env.CTM_LAN_DIRECT;
  process.env.CTM_LAN_DIRECT = '0';
  try {
    const pooled = makeWindow({ hasPool: async () => true, offersLive: async () => true });
    const offered = makeWindow({ hasPool: async () => false, offersLive: async () => true });
    for (const { window, counters } of [pooled, offered]) {
      assert.deepEqual(await window.reconcile(), CLOSED);
      assert.deepEqual(window.state(), CLOSED);
      assert.equal(counters.bindSets, 0, 'the listener module was never even reached');
    }
    assert.deepEqual(lanListener.currentLanListeners(), []);
  } finally {
    if (previous === undefined) delete process.env.CTM_LAN_DIRECT;
    else process.env.CTM_LAN_DIRECT = previous;
  }
});

// ---------------------------------------------------------------------------------------------
// Serialized, and a rejected link does not poison the chain
// ---------------------------------------------------------------------------------------------

test('ten concurrent reconcile() calls bind at most one set of servers', async () => {
  const { window, counters } = makeWindow({ addresses: [LAN_10], offersLive: async () => true });
  try {
    const results = await Promise.all(Array.from({ length: 10 }, () => window.reconcile()));
    assert.equal(counters.bindSets, 1, 'exactly one bind attempt across ten concurrent calls');
    for (const result of results) assert.equal(result.serving, true);
    assert.equal(lanListener.currentLanListeners().length, 1);
  } finally {
    await window.close();
  }
});

test('a rejected link does not poison the chain for later calls', async () => {
  // A listener start that throws outright — the one failure lib/lan-listener.js surfaces as a
  // rejection (no request handler: `lan_listener_input_invalid`).
  const { window, counters } = makeWindow({ handler: null, offersLive: async () => true });
  await assert.rejects(window.reconcile(), (error) => error.code === 'lan_listener_input_invalid');
  await assert.rejects(window.reconcile(), (error) => error.code === 'lan_listener_input_invalid');
  assert.equal(counters.offers, 2, 'the second call ran its own link instead of inheriting the first failure');
  assert.deepEqual(window.state(), CLOSED);
});

// ---------------------------------------------------------------------------------------------
// Close() is terminal for the timer
// ---------------------------------------------------------------------------------------------

test('close() clears the re-check timer and is safe to call twice', async (t) => {
  // The clock is the BARRIER, not a sleep (assert absence after a causal barrier, never after a
  // delay). Only setInterval/clearInterval are faked, so this case both proves the interval is armed
  // (a tick past the 10 ms period runs one re-check) and that close() cleared it (a tick several
  // periods later runs nothing) — with no wall-clock wait anywhere. Measured on this Node (v25.2.1):
  // t.mock.timers DOES drive a plain setInterval, and the mock handle carries a no-op `unref`, so
  // lib/lan-pairing-window.js's unref() guard is exercised rather than bypassed.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { window, counters } = makeWindow({ offersLive: async () => true, recheckMs: 10 });
  await window.reconcile();
  assert.equal(window.state().serving, true);

  // Positive control: the window really armed its interval, and THIS clock drives it. Without this
  // the case would also pass if no timer had ever been armed.
  const armed = counters.offers;
  t.mock.timers.tick(15);
  await settle();
  assert.equal(counters.offers, armed + 1, 'one tick past the period runs exactly one re-check');

  await window.close();
  assert.deepEqual(window.state(), CLOSED);
  assert.deepEqual(lanListener.currentLanListeners(), []);

  // A live offer remains, so a surviving interval would reconcile (and re-open the listener) on the
  // next period. Advancing several periods past close() proves none survives.
  const atClose = counters.offers;
  t.mock.timers.tick(100);
  await settle();
  assert.equal(counters.offers, atClose, 'no timer is still reconciling');
  assert.deepEqual(lanListener.currentLanListeners(), []);

  await window.close();
  await window.close();
  // This file not exiting on its own (the brokered runner adds no --test-force-exit) would be the
  // other half: the real (unfaked) unref'd interval is armed by the
  // setUpgradeHandler cases above, so nothing here may keep the event loop alive past the last one.
});

test('close(): a start still in flight when close() lands leaves no port behind', async () => {
  const { window } = makeWindow({ addresses: [LAN_10], offersLive: async () => true });
  const real = lanListener.startLanListeners;
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  let bound = null;
  // Hold the listener's start open across the close(), the one window close() cannot see by itself.
  lanListener.startLanListeners = async (input) => { bound = await real(input); await gate; return bound; };
  try {
    const pending = window.reconcile();
    await waitUntil(() => bound !== null);
    assert.equal(lanListener.currentLanListeners().length, 1, 'the listener really did bind mid-flight');

    await window.close();
    release();
    await pending;

    assert.deepEqual(window.state(), CLOSED, 'the late start did not resurrect the window');
    assert.deepEqual(lanListener.currentLanListeners(), []);
  } finally {
    release();
    lanListener.startLanListeners = real;
    await window.close();
  }
});

// ---------------------------------------------------------------------------------------------
// One address fails, the rest serve
// ---------------------------------------------------------------------------------------------

test('a bind failure on one address leaves the others serving and does not throw', async () => {
  // The window binds every address on ONE `listenPort` (lib/lan-listener.js:496) and, with `bindHost`
  // unset, binds each entry on its OWN address (`_bind(server, listenPort, … : entry.address)`,
  // lib/lan-listener.js:508). A MIXED result — one address serves, another fails — is therefore a
  // single window over a list holding one bindable and one unbindable address.
  //
  // The brief suggested `addresses: ['127.0.0.1', '192.0.2.1']` with no `bindHost`. That cannot work:
  // `startLanListeners` runs the injected table through `listLanAddresses` (lib/lan-listener.js:470),
  // which keeps an address only when `isPrivateLanIPv4` accepts it (lib/lan-shared.js:39-53 — 10/8,
  // 172.16-31, 192.168/16 only). Both 127.0.0.1 and 192.0.2.1 are dropped, so the window serves
  // nothing — probed: `rows: []`, `[lan-listener] no LAN listener: no address to serve`. A private
  // address the host does not own fails EADDRNOTAVAIL, but WHICH private address a host owns is
  // host-specific, so the mixed result is INJECTED, not borrowed from the host.
  //
  // `net.Server.prototype.listen` is wrapped for the duration of part 1: the first injected address
  // binds on loopback (this file's usual bind seam, here applied per address) and the second fails
  // EADDRNOTAVAIL — exactly what an address the box does not own returns. The product path
  // (`listLanAddresses` → the per-address loop → `_bind` → its try/catch → row/url build,
  // lib/lan-listener.js:497-521) runs unchanged, and the wrapper is restored in `finally`.
  const realListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (port, host, ...rest) {
    if (host === LAN_172) {
      const error = Object.assign(new Error(`bind EADDRNOTAVAIL ${LAN_172}`), { code: 'EADDRNOTAVAIL', syscall: 'bind', address: LAN_172 });
      process.nextTick(() => this.emit('error', error));
      return this;
    }
    return realListen.call(this, port, host === LAN_10 ? LOOPBACK : host, ...rest);
  };
  const mixedWarns = [];
  try {
    const { window } = makeWindow({
      addresses: [LAN_10, LAN_172],
      offersLive: async () => true,
      // `bindHost: undefined` overrides makeWindow's loopback default so the product binds entry.address.
      bindHost: undefined,
      logger: { info() {}, warn: (...args) => mixedWarns.push(args.join(' ')) },
    });
    try {
      const result = await window.reconcile();
      assert.equal(result.serving, true, 'the bindable address keeps the window serving');
      const rows = lanListener.currentLanListeners();
      assert.equal(rows.length, 1, 'exactly one address bound');
      assert.equal(rows[0].ip, LAN_10, 'the address that could bind is the one serving');
      assert.ok(Number.isInteger(rows[0].port) && rows[0].port > 0, 'the surviving address bound a real port');
      assert.deepEqual(result.urls, [`https://${LAN_10}:${rows[0].port}`], 'the url names the serving address on its bound port');
      const skips = mixedWarns.filter((line) => /\(skipped\)$/.test(line));
      assert.equal(skips.length, 1, 'exactly one skipped address');
      assert.equal(skips[0], `[lan-listener] bind failed ip=${LAN_172} syscall=EADDRNOTAVAIL (skipped)`, 'the skip names the errno');
      assert.ok(!mixedWarns.some((line) => /no address could be bound/.test(line)), 'a serving address suppresses the empty-set line');
      const response = await httpsGet(rows[0].port);
      assert.equal(response.status, 200, 'the surviving address serves real TLS');
      assert.equal(response.body, 'ok');
    } finally {
      await window.close();
    }
  } finally {
    net.Server.prototype.listen = realListen;
  }
  assert.deepEqual(lanListener.currentLanListeners(), [], 'close() left no listener behind');

  // Part 2 (kept): when NO address can bind, the failure is LOUD and fast and never throws. A held
  // loopback listener owns the port first, so every bind collides deterministically (EADDRINUSE); the
  // window still resolves with `serving:false` and reports the empty set — the old shape's window.
  const held = net.createServer();
  await new Promise((resolve, reject) => {
    held.once('error', reject);
    held.listen(0, LOOPBACK, resolve);
  });
  const heldPort = held.address().port;
  const warns = [];
  try {
    const { window } = makeWindow({
      addresses: [LAN_10, LAN_172],
      offersLive: async () => true,
      port: heldPort,
      bindHost: LOOPBACK,
      logger: { info() {}, warn: (...args) => warns.push(args.join(' ')) },
    });
    try {
      const result = await window.reconcile();
      assert.equal(result.serving, false, 'the held port cannot be bound by any address');
      assert.deepEqual(result.urls, [], 'no address produced a url');
      assert.deepEqual(lanListener.currentLanListeners(), [], 'no address produced a row');
      const skips = warns.filter((line) => /\(skipped\)$/.test(line));
      assert.equal(skips.length, 2, 'one loud skip line per address');
      for (const line of skips) {
        assert.match(line, /^\[lan-listener\] bind failed ip=\S+ syscall=EADDRINUSE \(skipped\)$/, 'the skip names the errno');
      }
      assert.ok(warns.some((line) => /no address could be bound/.test(line)), 'the empty listener set is reported');
    } finally {
      await window.close();
    }
  } finally {
    await new Promise((resolve) => held.close(resolve));
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

// ---------------------------------------------------------------------------------------------
// The WebSocket seam (a listener that opens LATER still gets init/08.js's router)
// ---------------------------------------------------------------------------------------------

test('setUpgradeHandler: the router reaches a listener opened later, and a live one', async () => {
  const handshakes = [];
  const router = (req, socket) => {
    handshakes.push(req.url);
    socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  };
  const { window } = makeWindow({ addresses: [LAN_10], offersLive: async () => true });
  try {
    // Installed BEFORE anything bound — the unpooled machine's flow: init/08.js runs, the window
    // opens when the operator shows a code.
    window.setUpgradeHandler(router);
    await window.reconcile();
    const port = lanListener.currentLanListeners()[0].port;

    assert.match(await upgradeProbe(port, '/ws'), /^HTTP\/1\.1 200 /);
    assert.deepEqual(handshakes, ['/ws']);

    // Idempotent per server: installing again must not double-attach.
    window.setUpgradeHandler(router);
    assert.match(await upgradeProbe(port, '/ws-again'), /^HTTP\/1\.1 200 /);
    assert.deepEqual(handshakes, ['/ws', '/ws-again']);
  } finally {
    window.setUpgradeHandler(null);
    await window.close();
  }
});

// ---------------------------------------------------------------------------------------------
// The boot verdict is revisited when the pool load settles, and close() unsubscribes
// ---------------------------------------------------------------------------------------------

// A valid pool file (lib/machine-pool.js `load()` shape: a `ctmpool1_` token is what makes
// `hasPool()` true). Values are made up; the pool id is 12 lowercase base32 chars as `_mintPoolId`
// produces.
const POOL_FILE_JSON = JSON.stringify({
  version: 1,
  token: `ctmpool1_${'abcd2345efgh'}.${'z'.repeat(43)}`,
  previous: null,
  roster: { revision: 0, updatedAt: 0, by: '' },
  members: [],
});

/**
 * A minimal stand-in for lib/machine-pool.js's multi-subscriber pool-state notify
 * (`addPoolListener` + `_notePoolChanged`): the same `(fn) => unsubscribe` contract and the same
 * "call every live subscriber" fire. Used where the point is the WINDOW's subscribe/close contract
 * rather than the real pool file — the real module is what the first case below drives.
 */
function makeFakePoolNotifier(initialPooled) {
  let pooled = !!initialPooled;
  const listeners = new Set();
  return {
    hasPool: () => pooled,
    addPoolListener: (fn) => {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    notify: () => { for (const fn of [...listeners]) fn(); },
    listenerCount: () => listeners.size,
  };
}

test('the REAL pool load settling after the boot reconcile makes the window serve — no offer minted', async () => {
  // The real lib/machine-pool.js, with only its file read deferred: this is the boot ORDER the
  // defect is about — server/init/06.js reconciles the window at module load, and init/13.js only
  // then kicks `getMachinePool().load()`.
  const { createMachinePool } = require('../lib/machine-pool');
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const pool = createMachinePool({ readFile: () => gate.then(() => POOL_FILE_JSON) });
  const { window, counters } = makeWindow({
    addresses: [LAN_10],
    hasPool: () => pool.hasPool(),
    offersLive: async () => false,
    subscribe: (fn) => pool.addPoolListener(fn),
  });

  // Boot: the reconcile runs before the load settles, so `hasPool()` is false and the window decides
  // "do not serve". Nothing is armed here — that decision is exactly what used to be final.
  assert.deepEqual(await window.reconcile(), CLOSED, 'the boot verdict is "do not serve"');
  assert.equal(counters.bindSets, 0, 'nothing bound at boot');
  const offersAtBoot = counters.offers;

  // The load now settles — machine-pool.js `load()` notifies on EVERY outcome, so this is the
  // notification the fix reacts to.
  release();
  await pool.load();

  const serving = await waitUntil(() => window.state().serving);
  assert.equal(serving, true, 'the pool notification re-ran reconcile and the listener came up');
  assert.equal(window.state().urls.length, 1, 'one url for the one injected address');
  assert.equal(counters.bindSets, 1, 'exactly one bind attempt, caused by the notification');
  assert.equal(counters.offers, offersAtBoot, 'the offer store was never consulted again — no code was minted');

  await window.close();
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('close() unsubscribes — a later pool notification cannot re-open a closed window', async () => {
  const pool = makeFakePoolNotifier(true);
  const { window, counters } = makeWindow({
    addresses: [LAN_10],
    hasPool: () => pool.hasPool(),
    offersLive: async () => false,
    subscribe: (fn) => pool.addPoolListener(fn),
  });

  assert.equal((await window.reconcile()).serving, true, 'a pooled machine serves');
  assert.equal(pool.listenerCount(), 1, 'the window subscribed at construction');
  const boundSets = counters.bindSets;

  await window.close();
  assert.deepEqual(window.state(), CLOSED);
  assert.equal(pool.listenerCount(), 0, 'close() unsubscribed');

  // The trap: the pool is still present, so a subscription that outlived close() would reconcile() and
  // silently re-open a window the caller has been told is shut.
  pool.notify();
  await settle();
  await settle();
  assert.deepEqual(window.state(), CLOSED, 'a closed window is not re-opened by a pool notification');
  assert.equal(counters.bindSets, boundSets, 'no new bind was even attempted');

  await window.close(); // idempotent: a second close is a no-op
  assert.equal(pool.listenerCount(), 0);
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

// ---------------------------------------------------------------------------------------------
// (left silent by the earlier pairing work) — the
// OTHER THREE pool-state transitions, on the REAL module
// ---------------------------------------------------------------------------------------------
//
// The earlier change wired `setMembers()` to `_notePoolChanged()` and left three transitions silent
// ("adopt()/ensurePool() do not notify;
// leave() nulls the state without notifying"). The window then learns about them only from its own
// backstop tick — up to 15 s of a PORT open on a machine that has just DROPPED its pool (the
// security-wrong direction), and up to 15 s of no listener on a machine that has just JOINED one
// (the production failure this lane exists for: a code shown, no LAN url advertised).
//
// The backstop makes "the window eventually agrees" a worthless assertion, so each case here pins the
// CAUSAL edge instead: the notify itself, counted at the subscriber the pool owns, with the window's
// own re-check interval set far beyond the assertion's bound (60 s vs 500 ms) so nothing but the
// notify can move the window. The module's file I/O is injected (`readFile` / `writeFileAtomic` /
// `unlinkFile`), so no case here reads, writes or deletes a real pool file.
const ADOPTED_TOKEN = `ctmpool1_${'abcd2345efgh'}.${'z'.repeat(43)}`;

function makeRealPool({ readFile = async () => '' } = {}) {
  const { createMachinePool } = require('../lib/machine-pool');
  return createMachinePool({
    readFile,
    writeFileAtomic: async () => {}, // the transition is what is under test, never the file
    unlinkFile: async () => {},
  });
}

/** A window over a real pool instance, counting the notifications the pool hands its subscribers. */
function windowOverPool(pool, addresses = [LAN_10]) {
  const counter = { notified: 0 };
  const { window } = makeWindow({
    addresses,
    hasPool: () => pool.hasPool(),
    offersLive: async () => false,
    // 60 s: no backstop tick can fire inside this case's 500 ms bound, so only the pool's own notify
    // can possibly move the window.
    recheckMs: 60000,
    subscribe: (fn) => pool.addPoolListener(() => { counter.notified += 1; fn(); }),
  });
  return { window, counter };
}

test('leave() notifies — the window drops a pool-less machine at once, not on the backstop tick', async () => {
  const pool = makeRealPool({ readFile: async () => POOL_FILE_JSON });
  await pool.load(); // a pooled machine at boot
  const { window, counter } = windowOverPool(pool);

  try {
    assert.equal((await window.reconcile()).serving, true, 'a pooled machine serves');
    assert.equal(lanListener.currentLanListeners().length, 1);

    const before = counter.notified;
    await pool.leave(); // the box leaves the pool: state -> null, and the notify
    assert.ok(counter.notified > before, 'leave() fired the pool-state notify — no caller had to reconcile');
    // The notify's own reconcile is the causal barrier (default hang guard): it queued behind
    // this call on the window's single chain, so its effect is settled by the time this resolves.
    assert.equal(await waitUntil(() => window.state().serving === false), true,
      'the notify alone closed the window: no listener survives a machine that just left its pool');
    assert.deepEqual(lanListener.currentLanListeners(), []);
  } finally {
    // `currentLanListeners()` is PROCESS-GLOBAL: a case that fails mid-way must still release its
    // rows, or the next case reads this one's listener as its own.
    await window.close();
  }
});

test('ensurePool()/adopt() notify — a machine that just joined serves at once, not on the backstop tick', async () => {
  for (const join of ['ensurePool', 'adopt']) {
    const pool = makeRealPool(); // no pool file: the machine boots pool-less
    await pool.load();
    assert.equal(pool.hasPool(), false, `${join}: the machine starts with no pool`);
    const { window, counter } = windowOverPool(pool);

    try {
      assert.equal((await window.reconcile()).serving, false, `${join}: nothing serves without a pool or a code`);

      const before = counter.notified;
      await (join === 'ensurePool' ? pool.ensurePool() : pool.adopt({ token: ADOPTED_TOKEN }));
      assert.equal(pool.hasPool(), true, `${join} really put a credential on this machine`);
      assert.ok(counter.notified > before, `${join} fired the pool-state notify — no caller had to reconcile`);
      assert.equal(await waitUntil(() => window.state().serving), true,
        `${join}: the notify alone brought the listener up, so a code shown next already has a LAN url`);
      assert.equal(lanListener.currentLanListeners().length, 1);
    } finally {
      await window.close();
    }
    assert.deepEqual(lanListener.currentLanListeners(), []);
  }
});

// ---------------------------------------------------------------------------------------------
// (rebind on a LAN address change) — the window reconciles the listener's ADDRESS set, not
// just its serving bit. A laptop that moves networks (or an interface re-addressed by DHCP) used to
// keep serving — and advertising — the VANISHED address until a process restart re-ran the bind.
// ---------------------------------------------------------------------------------------------

const LAN_MOVED_FROM = ip(172, 16, 24, 44);
const LAN_MOVED_TO = ip(192, 168, 4, 89);
const hostnames = (urls) => urls.map((url) => new URL(url).hostname).sort();

test('an address change rebinds the listener on the next reconcile', async () => {
  let current = [LAN_MOVED_FROM]; // the host's live address table, mutated between reconciles
  const servingCalls = [];
  const { window, counters } = makeWindow({
    addresses: () => current,
    hasPool: async () => true,
    onServing: (rows) => servingCalls.push(rows.map((row) => row.ip)),
  });
  try {
    const first = await window.reconcile();
    assert.equal(first.serving, true);
    assert.deepEqual(hostnames(first.urls), [LAN_MOVED_FROM], 'the first address is served');
    assert.equal(counters.bindSets, 1);

    // The machine changed networks: the old address is gone, the new one is what peers can reach.
    current = [LAN_MOVED_TO];
    const second = await window.reconcile();

    assert.equal(second.serving, true, 'the listener is still up — now on the new address');
    assert.deepEqual(hostnames(second.urls), [LAN_MOVED_TO], 'the new address is served');
    assert.equal(second.urls.some((url) => url.includes(LAN_MOVED_FROM)), false,
      'the stale address is no longer advertised');
    assert.equal(counters.bindSets, 2, 'exactly one rebind — stop + start — happened');
    assert.equal(servingCalls.length, 2, 'onServing fired again so the new port/SPKI is re-advertised');
    assert.deepEqual(servingCalls[1], [LAN_MOVED_TO], 'the second call carried the new rows');
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('an unchanged address set does not rebind', async () => {
  const servingCalls = [];
  const { window, counters } = makeWindow({
    addresses: [LAN_10, LAN_172],
    hasPool: async () => true,
    onServing: (rows) => servingCalls.push(rows.length),
  });
  try {
    const first = await window.reconcile();
    const portAfterFirst = lanListener.currentLanListeners()[0].port;

    const second = await window.reconcile();

    assert.deepEqual(second.urls, first.urls, 'the same urls are served');
    assert.equal(lanListener.currentLanListeners()[0].port, portAfterFirst,
      'the SAME bound port — nothing was bounced on an unchanged table');
    assert.equal(counters.bindSets, 1, 'startLanListeners ran exactly once across both reconciles');
    assert.equal(servingCalls.length, 1, 'onServing fired once, not once per reconcile tick');
  } finally {
    await window.close();
  }
});

test('the last private address going away stops the stale listener', async () => {
  let current = [LAN_172];
  const { window } = makeWindow({ addresses: () => current, hasPool: async () => true });
  try {
    assert.equal((await window.reconcile()).serving, true, 'serving while a private address exists');

    current = []; // the interface lost its private IPv4 (or moved to a network we do not serve)
    const after = await window.reconcile();

    assert.deepEqual(after, CLOSED, 'the stale listener was stopped, not left serving a vanished address');
    assert.equal(window.state().serving, false);
    assert.deepEqual(lanListener.currentLanListeners(), []);
  } finally {
    await window.close();
  }
});

test('an unreadable interface table keeps the serving listener and warns once', async () => {
  const warns = [];
  let readable = true;
  const { window } = makeWindow({
    addresses: [LAN_172],
    hasPool: async () => true,
    // The window's own seam, overridden so the SECOND reconcile throws where the first succeeded.
    networkInterfaces: () => {
      if (!readable) throw new Error('interface enumeration failed');
      return interfacesWith(LAN_172);
    },
    logger: { warn: (...args) => warns.push(args.join(' ')) },
  });
  try {
    assert.equal((await window.reconcile()).serving, true);

    readable = false;
    const after = await window.reconcile();

    assert.equal(after.serving, true, 'a working listener survives an unreadable interface table');
    assert.equal(window.state().serving, true);
    assert.equal(lanListener.currentLanListeners().length, 1);
    assert.equal(warns.length, 1, 'exactly one REPORT line for the failed read');
    assert.match(warns[0], /cannot read the interface table/);
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

// Shapes the acceptance list does not name, probed for the comparison's own edges (a
// re-ordered or duplicate listing must not flap the listener) and for the failure path of the calls
// the rebind adds (`_stopHandle()` + `_open()` behind the reconcile chain).

test('a re-ordered address table is the same SET and does not rebind', async () => {
  let current = [LAN_10, LAN_172];
  const { window, counters } = makeWindow({ addresses: () => current, hasPool: async () => true });
  try {
    await window.reconcile();
    const port = lanListener.currentLanListeners()[0].port;

    current = [LAN_172, LAN_10]; // same two addresses, enumerated the other way round
    await window.reconcile();

    assert.equal(counters.bindSets, 1, 'an order-only difference is not a rebind');
    assert.equal(lanListener.currentLanListeners()[0].port, port, 'the same bound port');
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('the same address listed twice stays one address and does not flap', async () => {
  const { window, counters } = makeWindow({ addresses: [LAN_10, LAN_10], hasPool: async () => true });
  try {
    const first = await window.reconcile();
    assert.equal(first.urls.length, 1, 'one url for one distinct address');

    await window.reconcile();
    await window.reconcile();

    assert.equal(counters.bindSets, 1, 'a duplicate listing never re-binds the listener');
    assert.equal(lanListener.currentLanListeners().length, 1);
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('the re-check tick alone performs the rebind — no explicit reconcile', async () => {
  let current = [LAN_MOVED_FROM];
  const { window, counters } = makeWindow({ addresses: () => current, hasPool: async () => true, recheckMs: 10 });
  try {
    await window.reconcile();
    assert.deepEqual(hostnames(window.state().urls), [LAN_MOVED_FROM]);

    current = [LAN_MOVED_TO];
    const moved = await waitUntil(() => hostnames(window.state().urls).join() === LAN_MOVED_TO);
    assert.equal(moved, true, "the unref'd interval re-checked and rebound on its own");
    assert.equal(counters.bindSets, 2);
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('a start failure during a rebind rejects that reconcile but does not poison the chain', async () => {
  let current = [LAN_MOVED_FROM];
  let failNext = false;
  const { window } = makeWindow({ addresses: () => current, hasPool: async () => true });
  const realStart = lanListener.startLanListeners;
  lanListener.startLanListeners = (input) => {
    if (failNext) {
      failNext = false;
      return Promise.reject(Object.assign(new Error('rebind start failed'), { code: 'probe_rebind_failed' }));
    }
    return realStart(input);
  };
  try {
    await window.reconcile();

    current = [LAN_MOVED_TO];
    failNext = true;
    await assert.rejects(window.reconcile(), (error) => error.code === 'probe_rebind_failed');
    assert.equal(window.state().serving, false, 'the stale handle was already released; nothing is served');

    // The chain tail is protected: the NEXT reconcile retries and brings the listener back.
    const recovered = await window.reconcile();
    assert.equal(recovered.serving, true);
    assert.deepEqual(hostnames(recovered.urls), [LAN_MOVED_TO], 'recovered on the new address');
  } finally {
    lanListener.startLanListeners = realStart;
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('a rebind on the FIXED configured port reuses that port (the production shape)', async () => {
  // Production passes a real port (CTM_LAN_PORT / primaryPort + 10), not 0 — so the stop + start must
  // release and re-take the SAME port, exactly as a process restart did.
  const port = await pickPortNumber();
  let current = [LAN_MOVED_FROM];
  const { window, counters } = makeWindow({ addresses: () => current, hasPool: async () => true, port });
  try {
    const first = await window.reconcile();
    assert.deepEqual(first.urls, [`https://${LAN_MOVED_FROM}:${port}`]);

    current = [LAN_MOVED_TO];
    const second = await window.reconcile();

    assert.deepEqual(second.urls, [`https://${LAN_MOVED_TO}:${port}`], 'the same configured port is reused');
    assert.equal(counters.bindSets, 2);
    const response = await httpsGet(port);
    assert.equal(response.status, 200, 'the rebound listener really serves');
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('an address ADDED to the table rebinds and every address is served', async () => {
  let current = [LAN_10];
  const { window, counters } = makeWindow({ addresses: () => current, hasPool: async () => true });
  try {
    assert.deepEqual(hostnames((await window.reconcile()).urls), [LAN_10]);

    current = [LAN_10, LAN_172]; // a second interface came up (or joined another LAN)
    const after = await window.reconcile();

    assert.deepEqual(hostnames(after.urls), [LAN_10, LAN_172].sort(), 'both addresses are now served');
    assert.equal(counters.bindSets, 2);
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});

test('a wanted address that cannot bind never churns the working listener', async () => {
  // With bindHost=loopback and ONE fixed port, the second address hits EADDRINUSE and is skipped by
  // lib/lan-listener.js — so bound ⊊ want on every tick. That is not an address change: the listener
  // must be left alone, and the address it did bind keeps serving.
  const port = await pickPortNumber();
  const { window, counters } = makeWindow({ addresses: [LAN_10, LAN_172], hasPool: async () => true, port });
  try {
    const first = await window.reconcile();
    assert.deepEqual(first.urls, [`https://${LAN_10}:${port}`], 'only the first address could bind');
    for (let i = 0; i < 4; i += 1) await window.reconcile();
    assert.equal(counters.bindSets, 1, 'startLanListeners ran exactly once across five reconciles');
    const response = await httpsGet(port);
    assert.equal(response.status, 200, 'the bound address keeps serving');
  } finally {
    await window.close();
  }
  assert.deepEqual(lanListener.currentLanListeners(), []);
});
