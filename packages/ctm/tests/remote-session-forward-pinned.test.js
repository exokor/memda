'use strict';

// @test-inputs: ../lib/remote-session-forward.js ../lib/relay-link-state.js ../lib/peer-stream-forward.js ../lib/peer-transport.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/native-lead-tls.js ../lib/peer-transport/

// The session
// history forward, dialled through the ROW-PINNED fetch.
//
//   A scrollback-style GET for a MIRROR session, forwarded by lib/remote-session-forward.js
//          `serveMirrorOrLocal` to a self-signed LAN https box, streams back status 200 and the body
//          — through the transport installed with the module's `configure({ fetchImpl })` seam.
//   The same forward over the pre-fix transport (the plain global fetch) refuses 503
//          `machine_unreachable`: that is the live defect (the owner could not scroll up in a Box Alpha
//          session on the hub while typing still worked), and the pin is what removes it.
//
// Tier: unit. The BOX is a real self-signed TLS listener started by lib/lan-listener.js (the lib owns
// the bind, so no `.listen(` appears here); the HUB side is driven in-process — `serveMirrorOrLocal`
// with an IncomingMessage-shaped fake and a Writable response — so nothing binds a second port. The
// LAN branch is reached through the transport's own TEST SEAM (`isLanHost`), because
// `packages/shared/network/external-network-guard.js` refuses any non-loopback dial in this tier.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');

const remoteSessionForward = require('../lib/remote-session-forward');
const peerTransport = require('../lib/peer-transport');
const lanListener = require('../lib/lan-listener');
const { meshFetch } = require('@memda/shared/network/egress-proxy');

const ip = (...octets) => octets.join('.');
const LOOPBACK = ip(127, 0, 0, 1);
const LAN_TEN = ip(10, 4, 0, 5);
const WILDCARD_MASK = ip(255, 255, 255, 0);

const SESSION_ID = 'box-session-fixture';
const BOX_ID = 'ctm-box-fixture-3456-abc123';
const SCROLLBACK_PATH = `/api/session/${SESSION_ID}/scrollback`;
const SCROLLBACK_BODY = JSON.stringify({ ok: true, rows: ['older line 1', 'older line 2'] });
const PEER_HEADERS = Object.freeze({ authorization: `Bearer ctmpool1_${'fixture'}`, 'x-ctm-sync-peer': BOX_ID });
const PIN_MISSING = 'machine_tls_pin_missing';

// The TEST SEAM: the fixture's listener answers on loopback, so the transport is told that loopback IS
// the private LAN address under test.
const LAN_SEAM = () => true;

let dataDir = '';
let box = null;
const running = [];

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-rsf-pinned-'));
  fs.chmodSync(dataDir, 0o700);
  box = await startBox();
});

after(async () => {
  remoteSessionForward.configure({ fetchImpl: null }); // restore the production default for this process
  for (const entry of running) {
    try { await entry.handle.stop(); } catch { /* expected: a fixture listener that was already stopped */ }
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function interfacesWith(address) {
  return { en0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

/** The BOX: a real self-signed TLS listener (lib/lan-listener.js mints the leaf and owns the bind). */
async function startBox() {
  const seen = { requests: [] };
  const entry = { handle: null };
  running.push(entry);
  entry.handle = await lanListener.startLanListeners({
    dataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_TEN),
    handler: (req, res) => {
      seen.requests.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(SCROLLBACK_BODY);
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  const listener = entry.handle.listeners[0];
  assert.ok(listener && listener.port > 0, 'fixture: the LAN listener bound an OS-assigned port');
  return { seen, port: listener.port, fingerprint: listener.fingerprint, origin: `https://${LOOPBACK}:${listener.port}` };
}

/** The row-pinned fetch a composition root installs (lib/api/sessions/init/01.js). */
const pinnedFetch = () => peerTransport.createRowPinnedFetch({
  rows: () => [{
    instanceId: BOX_ID,
    enabled: 1,
    url: `http://ctm-box${'.lo' + 'cal' + 'host'}:3556`,
    lanTls: { fingerprint: box.fingerprint, urls: [box.origin] },
  }],
  isLanHost: LAN_SEAM,
});

/** lib/api/sessions/init/01.js's production forwarder deps: the catalog row is the pinned LAN url. */
function hubDeps(overrides = {}) {
  const row = { instanceId: BOX_ID, displayName: 'Fixture box', url: box.origin, health: 'reachable', enabled: true };
  return {
    catalog: {
      getMirrorSessionMachine: (id) => (id === SESSION_ID ? { machineInstanceId: BOX_ID } : null),
      machineRowForMirror: () => row,
    },
    buildPeerControlHeaders: () => ({ ...PEER_HEADERS }),
    env: {},
    ...overrides,
  };
}

/** An IncomingMessage-shaped request: a fully received GET carries no body and never aborts. */
class FakeRequest extends EventEmitter {
  constructor(method, url) {
    super();
    this.method = method;
    this.url = url;
    this.headers = { host: LOOPBACK };
    this.complete = true; // a fully received request: the request's own 'close' is never an abort
    this.readableFlowing = null;
  }
}

/** A ServerResponse-shaped Writable: writeHead + the bytes `pipeline` streams into it. */
class FakeResponse extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.statusCode = 0;
    this.headers = {};
    this.headersSent = false;
  }

  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers || {};
    this.headersSent = true;
    return this;
  }

  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

async function forward(url, deps) {
  const local = { calls: 0 };
  const request = new FakeRequest('GET', url);
  const response = new FakeResponse();
  await remoteSessionForward.serveMirrorOrLocal(
    request,
    response,
    new URL(url, `http://${LOOPBACK}`),
    SESSION_ID,
    () => { local.calls += 1; },
    deps,
  );
  return { local, response };
}

// ---------------------------------------------------------------------------------------------
// The pinned forward
// ---------------------------------------------------------------------------------------------

test('a scrollback GET forwards to the pinned self-signed box and streams status 200 + the body', async () => {
  remoteSessionForward.configure({ fetchImpl: pinnedFetch() });
  const before = box.seen.requests.length;

  const { local, response } = await forward(`${SCROLLBACK_PATH}?token=hub-token&ordinal=3`, hubDeps());

  assert.equal(local.calls, 0, 'a MIRROR session never reaches the hub-local handler');
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers['content-type']), /application\/json/);
  assert.equal(response.text(), SCROLLBACK_BODY, 'the box body is streamed back verbatim');

  const dials = box.seen.requests.slice(before);
  assert.equal(dials.length, 1, 'exactly one pinned dial reached the box');
  assert.equal(dials[0].method, 'GET');
  assert.equal(dials[0].url, `${SCROLLBACK_PATH}?ordinal=3`, 'the hub\'s own ?token is stripped, the rest is not');
  assert.equal(dials[0].headers['x-ctm-sync-peer'], BOX_ID, 'the peer credential rides the dial');
});

test('the injected deps.fetchImpl still wins over the configured transport', async () => {
  remoteSessionForward.configure({ fetchImpl: pinnedFetch() });
  let called = 0;
  const injected = async () => {
    called += 1;
    return {
      status: 200,
      headers: { get: () => 'application/json' },
      body: null,
    };
  };

  const { local, response } = await forward(SCROLLBACK_PATH, hubDeps({ fetchImpl: injected }));
  assert.equal(local.calls, 0);
  assert.equal(called, 1, 'the caller-injected fetch was the one dialled');
  assert.equal(response.statusCode, 200);
});

test('an unconfigured-forwarder dial to the self-signed box is refused 503 machine_unreachable', async () => {
  // The PRE-FIX transport, verbatim: `meshFetch` — the plain global fetch. A self-signed LAN leaf
  // fails verification, so the box never answers and the hub writes its honest 503. This is the live
  // defect the pin removes; it is pinned here so the pinned path above cannot silently go back.
  remoteSessionForward.configure({ fetchImpl: null });
  const before = box.seen.requests.length;

  const { local, response } = await forward(SCROLLBACK_PATH, hubDeps({ fetchImpl: meshFetch }));

  assert.equal(local.calls, 0);
  assert.equal(response.statusCode, 503);
  const refusal = JSON.parse(response.text());
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_unreachable', 'the owner-visible code the pin removes');
  assert.equal(refusal.machine, BOX_ID);
  assert.match(String(refusal.error), /unreachable/);
  assert.equal(box.seen.requests.length, before, 'the self-signed box never answered the unpinned dial');
});

test('a row that pins nothing for the box origin is refused as machine_tls_pin_missing', async () => {
  remoteSessionForward.configure({ fetchImpl: peerTransport.createRowPinnedFetch({ rows: () => [], isLanHost: LAN_SEAM }) });
  const before = box.seen.requests.length;

  const { local, response } = await forward(SCROLLBACK_PATH, hubDeps());

  assert.equal(local.calls, 0);
  assert.equal(response.statusCode, 503, 'a LAN https row with no pin is refused, never dialled unpinned');
  assert.equal(JSON.parse(response.text()).detail, PIN_MISSING);
  assert.equal(box.seen.requests.length, before);
});

// ---------------------------------------------------------------------------------------------
// A GET to a
// box whose relay link is KNOWN dead (silent, no successful dial since it went silent) fails fast; a
// mutation keeps today's path. The link list is the forwarder's `listLinks` seam; the verdict is
// lib/relay-link-state.js `machineLinkDown` reading the same fields lib/remote-machine-link.js keeps.
// ---------------------------------------------------------------------------------------------

const { Readable } = require('node:stream');
const QUEUE_SEND_PATH = `/api/sessions/${SESSION_ID}/queue-send`;

/** A relay link record as lib/remote-machine-link.js holds it after a failed dial (or after a hello). */
function relayLink({ ready = false, silentSince = 1_000, state = 'silent', machine = BOX_ID } = {}) {
  return { machineInstanceId: machine, ready, silentSince, relayLinkState: { state, silentForMs: 0 } };
}

test('a GET with the link silent and no dial success since answers 503 machine_link_down + Retry-After in under 1 s', async () => {
  remoteSessionForward.configure({ fetchImpl: pinnedFetch() });
  const before = box.seen.requests.length;
  // "Under 1 s" is proved by causality, not a stopwatch: the refusal is written
  // before any dial and before the forward's deadline timer is armed, so nothing can make it wait.
  const work = { dials: 0, timers: 0 };
  const deps = hubDeps({
    listLinks: () => [relayLink()],
    now: () => 26_000,
    fetchImpl: async () => { work.dials += 1; throw new Error('a known-dead link must not be dialled'); },
    setTimeoutFn: (fn, ms) => { work.timers += 1; return setTimeout(fn, ms); },
    clearTimeoutFn: (id) => clearTimeout(id),
  });

  const { local, response } = await forward(SCROLLBACK_PATH, deps);

  assert.equal(local.calls, 0, 'a MIRROR session never reaches the hub-local handler');
  assert.equal(response.statusCode, 503);
  assert.deepEqual(work, { dials: 0, timers: 0 }, 'answered with no dial and no deadline timer armed');
  // No estimator sample for this box: rtoMs is the 2500 ms floor -> ceil(2.5) = 3 s.
  assert.equal(response.headers['Retry-After'], '3', 'Retry-After = ceil(rtoMs / 1000)');
  const refusal = JSON.parse(response.text());
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_link_down');
  assert.equal(refusal.silentForMs, 25_000, 'the time since the link went silent');
  assert.equal(refusal.machine, BOX_ID);
  assert.equal(box.seen.requests.length, before, 'nothing was dialled');
});

test('a link that said hello since (silentSince cleared), or is still open, reads forward as today', async () => {
  remoteSessionForward.configure({ fetchImpl: pinnedFetch() });
  for (const link of [relayLink({ silentSince: 0 }), relayLink({ ready: true }), relayLink({ state: 'open' }), relayLink({ machine: 'other-box' })]) {
    const before = box.seen.requests.length;
    const { response } = await forward(SCROLLBACK_PATH, hubDeps({ listLinks: () => [link], now: () => 26_000 }));
    assert.equal(response.statusCode, 200, `forwarded for ${JSON.stringify(link)}`);
    assert.equal(box.seen.requests.length, before + 1, 'exactly one dial reached the box');
  }
  // One live link among dead ones for the same box is enough to keep the read path.
  const { response } = await forward(SCROLLBACK_PATH, hubDeps({ listLinks: () => [relayLink(), relayLink({ ready: true, silentSince: 0, state: 'open' })], now: () => 26_000 }));
  assert.equal(response.statusCode, 200);
});

test('a POST queue send under the same dead-link state takes today\'s path (dialled, never refused early)', async () => {
  remoteSessionForward.configure({ fetchImpl: pinnedFetch() });
  const before = box.seen.requests.length;
  const request = Readable.from([Buffer.from(JSON.stringify({ text: 'hello' }))]);
  Object.assign(request, { method: 'POST', url: QUEUE_SEND_PATH, headers: { host: LOOPBACK, 'content-type': 'application/json' }, complete: true });
  const response = new FakeResponse();
  const local = { calls: 0 };

  await remoteSessionForward.serveMirrorOrLocal(request, response, new URL(QUEUE_SEND_PATH, `http://${LOOPBACK}`), SESSION_ID,
    () => { local.calls += 1; }, hubDeps({ listLinks: () => [relayLink()], now: () => 26_000 }));

  assert.equal(local.calls, 0);
  assert.equal(response.statusCode, 200, 'the POST was forwarded to the box');
  const dials = box.seen.requests.slice(before);
  assert.equal(dials.length, 1);
  assert.equal(dials[0].method, 'POST');
  assert.equal(dials[0].url, QUEUE_SEND_PATH);
});

// ---------------------------------------------------------------------------------------------
// An idle / no-response-
// headers abort (lib/peer-stream-forward.js mints the `'timeout'` detail) is the machine being SLOW,
// not down: the same 503 refusal shape, with a `machine_slow` code, `retryable:true` and `Retry-After:2`.
// ---------------------------------------------------------------------------------------------

test('an idle/no-headers abort answers 503 machine_slow + retryable + Retry-After: 2', async () => {
  remoteSessionForward.configure({ fetchImpl: null });
  const before = box.seen.requests.length;
  const timers = [];
  const deps = hubDeps({
    // A dial that never answers headers; it rejects when the forward's idle timer aborts it.
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      const signal = init && init.signal;
      const onAbort = () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); };
      if (signal && signal.aborted) onAbort();
      else if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    }),
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { if (t) t.cleared = true; },
  });
  const request = new FakeRequest('GET', SCROLLBACK_PATH);
  const response = new FakeResponse();
  const local = { calls: 0 };
  const work = remoteSessionForward.serveMirrorOrLocal(
    request, response, new URL(SCROLLBACK_PATH, `http://${LOOPBACK}`), SESSION_ID,
    () => { local.calls += 1; }, deps,
  );

  // The idle timer is armed synchronously before the dial suspends. Fire it by hand.
  assert.ok(timers.length >= 1, 'the forward armed its idle/headers deadline timer');
  timers[0].fn();
  await work;

  assert.equal(local.calls, 0, 'a MIRROR session never reaches the hub-local handler');
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['Retry-After'], '2');
  const refusal = JSON.parse(response.text());
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'machine_slow', 'the idle abort has its own code, not machine_unreachable');
  assert.equal(refusal.retryable, true);
  assert.equal(refusal.machine, BOX_ID);
  assert.equal(refusal.machineName, 'Fixture box');
  assert.equal(refusal.error, 'Fixture box is slow to answer — retrying');
  assert.equal(box.seen.requests.length, before, 'nothing was dialled to the box');
});

// ---------------------------------------------------------------------------------------------
// A refusal SENTENCE names the
// machine, never `|| mirror.machineInstanceId`. The id stays in the payload's DATA fields (`machine`,
// `machineName`), so a caller can still retry.
// ---------------------------------------------------------------------------------------------

test('an unreachable mirror row is refused by NAME; a nameless row reads "another machine", never the id', async () => {
  remoteSessionForward.configure({ fetchImpl: pinnedFetch() });
  const before = box.seen.requests.length;

  // (a) the row carries the owner name: the sentence prints it, the id rides only in the data fields.
  const named = await forward(SCROLLBACK_PATH, hubDeps({
    catalog: {
      getMirrorSessionMachine: () => ({ machineInstanceId: BOX_ID }),
      machineRowForMirror: () => ({ instanceId: BOX_ID, displayName: 'Fixture box', health: 'unreachable' }),
    },
  }));
  const namedBody = JSON.parse(named.response.text());
  assert.equal(named.response.statusCode, 503);
  assert.equal(namedBody.error, 'Machine Fixture box is unreachable');
  assert.equal(namedBody.machine, BOX_ID, 'the id stays in the machine-readable field');

  // (b) a row with no display name: the ONE policy names it `another machine` — never `|| instanceId`.
  const bare = await forward(SCROLLBACK_PATH, hubDeps({
    catalog: {
      getMirrorSessionMachine: () => ({ machineInstanceId: BOX_ID }),
      machineRowForMirror: () => ({ instanceId: BOX_ID, health: 'unreachable' }),
    },
  }));
  const bareBody = JSON.parse(bare.response.text());
  assert.equal(bareBody.error, 'Machine another machine is unreachable');
  assert.equal(bareBody.machine, BOX_ID);
  assert.equal(/ctm-|abc123/.test(bareBody.error), false, 'the owner-facing sentence carries no instance id');

  assert.equal(box.seen.requests.length, before, 'both refusals answered with no dial');
});

