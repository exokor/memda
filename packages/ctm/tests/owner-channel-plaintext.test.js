'use strict';

// The owner channel (`direct`) must not dial a PLAINTEXT url that carries the pool bearer to
// an address the WireGuard/tailnet exemption does not cover.
//
// WHAT WAS WRONG. lib/owner-machine-channel.js#ownerChannelRequest presented the peer headers (the
// pool bearer + `X-CTM-Sync-Peer`, lib/remote-machine-create.js#buildPeerControlHeaders) on EVERY
// `direct` call, and the ONLY plaintext rule in the tree was keyed on RFC1918 IPv4
// (lib/peer-transport.js#isPrivateLanHost -> lib/lan-shared.js#isPrivateLanIPv4). So a row whose URL
// is a bare `http://<public-host>:<port>` — a shape lib/api/machine-pool.js#selfUrls can advertise —
// was dialled, with the bearer, for EVERY owner route (the two phone-auth replica verbs included).
//
// THE RULE THIS FILE PINS
// 1. `kind !== 'direct'` -> untouched (the `.localhost` forward carries no credential).
// 2. `protocol === 'https:'` -> allowed exactly as today (pinned LAN, tailnet, public, relay).
// 3. otherwise (`http:`) -> allowed ONLY when the host is a TAILNET ADDRESS BY RANGE
//      (lib/lan-shared.js#isTailnetHost: 100.64.0.0/10 v4, fd7a:115c:a1e0::/48 v6). Everything else is
//      refused `machine_insecure_owner_channel` BEFORE a request object exists, so nothing carrying the
//      bearer is written. A `*.ts.net` (or `*.local`) NAME is not proof of a tailnet address: any row
//      can claim the label, so it is refused — this is what keeps the exemption by RANGE, not by name.
//
// The RFC1918 pre-existing rule keeps its narrow meaning: a `direct` `http:` PRIVATE LAN row is still
// refused `machine_plaintext_refused`, and a private-LAN `https:` row is still dialled ONLY against the
// row's published pin (`machine_tls_pin_missing` when there is none).
//
// HOW IT IS DRIVEN. No db, no server, no port: the REAL exported transport is called with a hand-built
// channel and an injected dial seam (`deps.httpRequest`), so an admitted case is asserted as "attempted
// exactly one dial, with/without the bearer" and a refused case as "no dial was attempted at all".
// `deps.buildPeerControlHeaders` is injected too, so no pool store is ever loaded.
// `ownerChannelRequest` builds its request object SYNCHRONOUSLY inside the promise executor, so
// `dials.length` is already final when the call returns; a refused case's promise has settled and is
// awaited, an admitted case's recorder never emits (that promise is deliberately left pending).

const test = require('node:test');
const assert = require('node:assert/strict');

const ownerChannel = require('../lib/owner-machine-channel');

// The fixed peer headers the ONE real builder produces (lib/remote-machine-create.js). A literal here:
// nothing in this file may load the pool store.
const PEER_HEADERS = Object.freeze({
  authorization: 'Bearer ctmpool1_fixture-not-a-real-token',
  'x-ctm-sync-peer': 'hub-1',
});
const PORT = 3456;
const PUBLIC_V4 = '203.0.113.7';            // TEST-NET-3 (RFC 5737): unambiguously not private, not tailnet
const TAILNET_V4 = '100.101.102.103';       // inside 100.64.0.0/10 — the WireGuard exemption
const TAILNET_V6_BRACKETED = '[fd7a:115c:a1e0::1]'; // the shape URL.hostname hands a resolver
const TAILNET_V6_BARE = 'fd7a:115c:a1e0::1';
const MAGIC_DNS_NAME = 'box.ts.net';        // a LABEL, not a proof — refused
const PRIVATE_LAN = '192.168.1.20';         // RFC1918: the pre-existing rule's own class
const PIN = 'ab'.repeat(32);                // 64 hex, the row-published `lanTls.fingerprint` form

const INSECURE = 'machine_insecure_owner_channel';

/** The dial seam: records every request options object and never emits, so nothing settles. */
function recorder() {
  const dials = [];
  const httpRequest = (options) => {
    dials.push(options);
    return {
      on() { return this; },
      once() { return this; },
      write() { return this; },
      end() { return this; },
      destroy() {},
    };
  };
  return { dials, httpRequest };
}

function deps(dials, httpRequest, row) {
  return {
    buildPeerControlHeaders: () => ({ ...PEER_HEADERS }),
    httpRequest,
    row: row || null,
    timeoutMs: 1000,
  };
}

/**
 * The dial seam for a NETWORK failure: the request object is built (so "a dial was attempted" is
 * recorded) and then fails on the next tick, exactly as a refused TCP connection does — the transport
 * answers its own `machine_unreachable`. The error is emitted from `end()`, after the transport has
 * registered its `on('error')` handler, which it does immediately before calling `end()`.
 */
function failingRecorder(message = 'ECONNREFUSED') {
  const dials = [];
  const httpRequest = (options) => {
    dials.push(options);
    const handlers = {};
    return {
      on(event, fn) { handlers[event] = fn; return this; },
      once(event, fn) { handlers[event] = fn; return this; },
      write() { return this; },
      end() {
        setImmediate(() => { if (typeof handlers.error === 'function') handlers.error(new Error(message)); });
        return this;
      },
      destroy() {},
    };
  };
  return { dials, httpRequest };
}

/**
 * A bounded await: a recorder-backed call settles iff no dial was attempted (a dial's stub request
 * never emits), so every awaited case is raced against a short timer and reports `null` instead of
 * wedging the file. The timer is always cleared, so no handle outlives the race.
 */
function bounded(promise, ms = 250) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    const settle = (value) => { clearTimeout(timer); resolve(value); };
    promise.then(settle, () => settle(null));
  });
}

/** The three routes every case runs: the two phone-auth replica verbs and one non-phone-auth owner route. */
const WATCHED_ROUTES = Object.freeze([
  Object.freeze({ label: 'phone-auth export', route: Object.freeze({ method: 'GET', path: '/api/phone-auth/export' }), body: undefined }),
  Object.freeze({ label: 'phone-auth import', route: Object.freeze({ method: 'POST', path: '/api/phone-auth/import' }), body: Object.freeze({ bundle: 'x' }) }),
  Object.freeze({ label: 'hub-role preflight', route: Object.freeze({ method: 'POST', path: '/api/hub-role/preflight' }), body: Object.freeze({ role: 'hub' }) }),
]);

const PINNED_ROW = Object.freeze({
  instanceId: 'box-lan',
  url: `https://${PRIVATE_LAN}:${PORT}/`,
  lanTls: Object.freeze({ fingerprint: PIN, urls: Object.freeze([`https://${PRIVATE_LAN}:${PORT}`]) }),
});

const direct = (host, protocol, targetInstanceId) => ({
  kind: 'direct', targetInstanceId: targetInstanceId || 'box-row', protocol, host, port: PORT,
});

// ---------------------------------------------------------------------------------------------
// The ten address classes. `dial: true` means "one dial was attempted"; `code` is the refusal.
// ---------------------------------------------------------------------------------------------
const CASES = Object.freeze([
  {
    name: '1. direct http: to a PUBLIC address',
    channel: direct(PUBLIC_V4, 'http:'),
    expect: { dial: false, code: INSECURE, status: 503 },
  },
  {
    name: '2. direct http: to a TAILNET v4 address (100.64/10)',
    channel: direct(TAILNET_V4, 'http:'),
    expect: { dial: true, bearer: true, pinned: false },
  },
  {
    name: '3. direct http: to a TAILNET v6 address (fd7a:115c:a1e0::/48)',
    channel: direct(TAILNET_V6_BRACKETED, 'http:'),
    expect: { dial: true, bearer: true, pinned: false },
  },
  {
    name: '4. direct http: to a MagicDNS NAME (box.ts.net) — a label is not proof',
    channel: direct(MAGIC_DNS_NAME, 'http:'),
    expect: { dial: false, code: INSECURE, status: 503 },
  },
  {
    name: '5. direct http: to a PRIVATE LAN address (unchanged)',
    channel: direct(PRIVATE_LAN, 'http:'),
    expect: { dial: false, code: 'machine_plaintext_refused', status: 503 },
  },
  {
    name: '6. direct https: to a PRIVATE LAN address with the row pin (unchanged)',
    channel: direct(PRIVATE_LAN, 'https:'),
    row: PINNED_ROW,
    expect: { dial: true, bearer: true, pinned: true },
  },
  {
    name: '7. direct https: to a PRIVATE LAN address with NO pin (unchanged)',
    channel: direct(PRIVATE_LAN, 'https:'),
    expect: { dial: false, code: 'machine_tls_pin_missing', status: 503 },
  },
  {
    name: '8. direct https: to a PUBLIC address (allowed as today, no pin off-LAN)',
    channel: direct(PUBLIC_V4, 'https:'),
    expect: { dial: true, bearer: true, pinned: false },
  },
  {
    name: '9. the forward channel (no credential, authorized by the target loopback)',
    channel: { kind: 'forward', targetInstanceId: 'box-fwd', host: '127.0.0.1', port: 4321, hostHeader: 'box.localhost:4321' },
    expect: { dial: true, bearer: false, pinned: false },
  },
  {
    name: '10. no channel at all',
    channel: { kind: 'none', targetInstanceId: 'box-none', reason: 'owner_channel_required' },
    expect: { dial: false, code: 'owner_channel_required', status: 403 },
  },
]);

test('the owner channel refuses a plaintext row outside the tailnet range, and every intended channel still dials', async () => {
  // Every (case, route) pair is evaluated before this test reports, so ONE failure list shows which
  // classes moved and which held — a bare first-assert abort would hide the other nine.
  const failures = [];
  const check = (condition, message) => { if (!condition) failures.push(message); };
  for (const spec of CASES) {
    for (const watched of WATCHED_ROUTES) {
      const where = `${spec.name} — ${watched.label}`;
      const { dials, httpRequest } = recorder();
      const promise = ownerChannel.ownerChannelRequest(
        spec.channel,
        watched.route,
        watched.body,
        deps(dials, httpRequest, spec.row),
      );
      if (spec.expect.dial) {
        check(dials.length === 1, `${where}: exactly one dial is attempted (got ${dials.length})`);
        const options = dials[0] || {};
        check(options.method === watched.route.method, `${where}: the fixed method (got ${options.method})`);
        check(options.path === watched.route.path, `${where}: the fixed path (got ${options.path})`);
        if (spec.expect.bearer) {
          check(options.headers && options.headers.authorization === PEER_HEADERS.authorization, `${where}: the pool bearer rides the admitted dial`);
          check(options.headers && options.headers['x-ctm-sync-peer'] === PEER_HEADERS['x-ctm-sync-peer'], `${where}: the peer identity rides it too`);
        } else {
          check(!options.headers || options.headers.authorization === undefined, `${where}: the forward presents NO credential`);
          check(options.headers && options.headers.host === 'box.localhost:4321', `${where}: the forward spells its Host`);
        }
        if (spec.expect.pinned) {
          check(options.rejectUnauthorized === false, `${where}: the pinned dial disables the trust store`);
          check(typeof options.createConnection === 'function', `${where}: the pinned handshake proves the fingerprint`);
        } else {
          check(options.createConnection === undefined, `${where}: only a private-LAN dial is pinned`);
        }
      } else if (dials.length > 0) {
        // A dial was attempted where a refusal was expected: the recorder never emits, so the promise
        // is deliberately NOT awaited here (it can never settle) — the dial itself is the failure.
        failures.push(`${where}: NO dial may be attempted (got ${dials.length}); expected refusal ${spec.expect.code}`);
      } else {
        const result = await promise;
        check(result.ok === false, `${where}: a refusal is never ok`);
        check(result.code === spec.expect.code, `${where}: the fixed refusal code (got ${result.code})`);
        check(result.status === spec.expect.status, `${where}: the fixed status (got ${result.status})`);
      }
    }
  }
  assert.deepEqual(failures, [], `${failures.length} case(s) disagreed:\n${failures.join('\n')}`);
});

test('the tailnet exemption is by ADDRESS RANGE, not by the bracketed/bare spelling of the literal', async () => {
  for (const host of [TAILNET_V6_BRACKETED, TAILNET_V6_BARE]) {
    const { dials, httpRequest } = recorder();
    ownerChannel.ownerChannelRequest(direct(host, 'http:'), { method: 'GET', path: '/api/phone-auth/export' }, undefined, deps(dials, httpRequest));
    assert.equal(dials.length, 1, `${host} is a tailnet address and dials`);
  }
  // The neighbouring v4 addresses stay OUTSIDE the exemption: 100.63/10 and 100.128/10 are not CGNAT.
  for (const host of ['100.63.255.255', '100.128.0.1']) {
    const { dials, httpRequest } = recorder();
    const result = await bounded(ownerChannel.ownerChannelRequest(direct(host, 'http:'), { method: 'GET', path: '/api/phone-auth/export' }, undefined, deps(dials, httpRequest)));
    assert.equal(dials.length, 0, `${host} is not a tailnet address: no dial`);
    assert.equal(result && result.code, INSECURE, `${host} is refused`);
  }
});

test('the resolver still answers `direct` — the refusal lives in the transport, so the row is what the owner is told about', () => {
  const channel = ownerChannel.resolveOwnerMachineChannel({
    machine: { instanceId: 'box-a', url: `http://${PUBLIC_V4}:${PORT}/` },
    selfInstanceId: 'hub-1',
    isPoolMember: () => true,
  });
  // Pinned decision: the resolver is NOT the guard. It keeps resolving the row to a `direct`
  // channel; `ownerChannelRequest` is the single choke point that refuses to dial it.
  assert.deepEqual(channel, { kind: 'direct', targetInstanceId: 'box-a', protocol: 'http:', host: PUBLIC_V4, port: PORT });
});

test('the identity PROBE itself is refused with no dial — nothing carrying the bearer leaves first', async () => {
  // Exactly the call lib/api/hub-role.js#_fetchManifestJson makes, on the route it builds: the probe
  // runs BEFORE the forward, so if the guard is anywhere else the bearer reaches the row first.
  const { dials, httpRequest } = recorder();
  const result = await bounded(ownerChannel.ownerChannelRequest(
    direct(PUBLIC_V4, 'http:', 'box-public'),
    { method: 'GET', path: '/api/sync/manifest' },
    undefined,
    deps(dials, httpRequest),
  ));
  assert.equal(dials.length, 0, 'the manifest probe must not dial an insecure row');
  assert.ok(result, 'the probe is answered without a dial');
  assert.equal(result.ok, false);
  assert.equal(result.code, INSECURE);
  assert.equal(result.status, 503);
});

test('the real forwardOwnerRoute orchestrator performs ZERO dials and names the row', async () => {
  const hubRoleApi = require('../lib/api/hub-role');
  const { dials, httpRequest } = recorder();
  hubRoleApi.configure({
    selfInstanceId: 'hub-1',
    // The roster seam only: the resolver itself is the production one.
    resolveOwnerMachineChannel: (options) => ownerChannel.resolveOwnerMachineChannel({ ...options, isPoolMember: () => true }),
    // The transport seam only: the production transport runs, with a recorder instead of a socket.
    ownerChannelRequest: (channel, route, body, callDeps) => ownerChannel.ownerChannelRequest(
      channel, route, body, { ...callDeps, buildPeerControlHeaders: () => ({ ...PEER_HEADERS }), httpRequest },
    ),
  });
  try {
    const machine = { instanceId: 'box-public', url: `http://${PUBLIC_V4}:${PORT}/` };
    const pending = hubRoleApi.forwardOwnerRoute('box-public', 'rolePreflight', { role: 'hub' }, { machine });
    // Synchronous: forwardOwnerRoute's probe dial is issued in the same tick as this call.
    assert.equal(dials.length, 0, 'the guard runs before the identity probe: no dial carries the bearer');
    const result = await bounded(pending);
    assert.ok(result, 'the orchestrator answers without a dial');
    assert.equal(result.ok, false, 'the forward is refused');
    assert.equal(result.status, 503, 'a refusal status, never a silent success');
    assert.equal(result.payload.machine, 'box-public', 'the answer NAMES the row the operator must re-pair');
    // …and the code the ORCHESTRATOR reports is the guard's OWN: the transport refusal travels out of
    // _fetchManifestJson on the thrown error (lib/api/hub-role.js) and forwardOwnerRoute's probe catch
    // answers it as itself, status included, naming the row — never flattened to machine_unreachable.
    assert.equal(result.payload.code, INSECURE, 'the probe refusal reaches the owner as itself');
    assert.equal(result.status, 503, 'with the refusal status the transport chose');
  } finally {
    hubRoleApi._resetForTests();
  }
});

test('a probe that fails at the NETWORK layer is still machine_unreachable', async () => {
  // The other half of the probe contract, and the reason the refusal passthrough must be a CLOSED set:
  // a refused connection (the transport's own `machine_unreachable`) proves nothing about the row, so
  // it must never be dressed up as a refusal an operator could act on.
  const hubRoleApi = require('../lib/api/hub-role');
  const { dials, httpRequest } = failingRecorder();
  hubRoleApi.configure({
    selfInstanceId: 'hub-1',
    resolveOwnerMachineChannel: (options) => ownerChannel.resolveOwnerMachineChannel({ ...options, isPoolMember: () => true }),
    ownerChannelRequest: (channel, route, body, callDeps) => ownerChannel.ownerChannelRequest(
      channel, route, body, { ...callDeps, buildPeerControlHeaders: () => ({ ...PEER_HEADERS }), httpRequest },
    ),
  });
  try {
    // An `https:` row the transport ADMITS, so the guard is not the subject here — the probe's own
    // failure is. Both shapes a genuine failure arrives in are covered: the transport ANSWERING its own
    // `machine_unreachable` (a refused connection), and the transport THROWING (what
    // tests-integration/machine-pool-pairing.test.js and tests-integration/machine-pool-routes.test.js
    // pin for the forward leg). Neither may be dressed up as a refusal.
    const machine = { instanceId: 'box-https', url: `https://${PUBLIC_V4}:${PORT}/` };

    const { dials, httpRequest } = failingRecorder();
    hubRoleApi.configure({
      ownerChannelRequest: (channel, route, body, callDeps) => ownerChannel.ownerChannelRequest(
        channel, route, body, { ...callDeps, buildPeerControlHeaders: () => ({ ...PEER_HEADERS }), httpRequest },
      ),
    });
    const refused = await bounded(hubRoleApi.forwardOwnerRoute('box-https', 'rolePreflight', { role: 'hub' }, { machine }));
    assert.equal(dials.length, 1, 'the probe really dialled');
    assert.ok(refused, 'the orchestrator answers');
    assert.equal(refused.ok, false, 'the forward is refused');
    assert.equal(refused.status, 503);
    assert.equal(refused.payload.code, 'machine_unreachable', 'a refused connection is never reported as a transport refusal');
    assert.equal(refused.payload.machine, 'box-https', 'and the row is still named');

    hubRoleApi.configure({ ownerChannelRequest: async () => { throw new Error('ECONNREFUSED'); } });
    const threw = await bounded(hubRoleApi.forwardOwnerRoute('box-https', 'rolePreflight', { role: 'hub' }, { machine }));
    assert.ok(threw, 'a transport that threw is still answered, never a 500');
    assert.equal(threw.status, 503);
    assert.equal(threw.payload.code, 'machine_unreachable', 'a thrown transport failure is unreachable, not a refusal');
    assert.equal(threw.payload.machine, 'box-https');
  } finally {
    hubRoleApi._resetForTests();
  }
});
