'use strict';

// A reach link whose carrier is dead
// must never stay "live".
//
// The signature was a dead carrier still reported `live:true` by the link. In lib/reach-links.js
// `attach()` two defects produced it:
//
//   - the ws 'close'/'error' handlers were registered AFTER `await _bindEgress(...)`, so a
//          carrier that died inside that await was never observed — and the state was then published
//          to `liveAttach` with no listener that could ever remove it.
//   - the h2 session had NO liveness handler at all ('error' was deliberately swallowed), so a
//          session that died without a WebSocket 'close' (a GOAWAY) left `liveAttach` populated for
//          ever. That is asymmetric with lib/reach-ingress.js, whose comment says "the mark of a dead
//          link is the session's 'close'".
//
// The fix under test: every liveness handler (ws 'close'/'error', session 'close'/'goaway') is
// installed BEFORE the bind is awaited, the link is published LAST, and a carrier that died during the
// bind closes the just-bound listener instead of publishing.
//
// Tier: hermetic and fast (<100 ms), but NOT the unit root. `net.createServer().listen(0)` in
// `deferredNet` below is the classifier's `binds-real-port-listen` signal (tools/classify-test-tier.js),
// which tags this file e2e, so tools/tier-placement-lint.js fails for as long as it sits in tests/ — its
// own fix text names the home: tests-integration/. That move is a plain `git mv` of this file with no
// content change. The h2 session and the WebSocket are event-recording fakes. The `net` module
// is WRAPPED rather than stubbed: its servers bind a REAL loopback port — which is how "the egress
// port is not listening" is measured, with a real TCP probe instead of a stub flag — but report
// 'listening' to the store only when the test releases them, which is what keeps `await
// _bindEgress(...)` pending deterministically (the whole premise). Every store runs over a
// mkdtemp'd dir in os.tmpdir() (the store's own test guard allows only those) with an injected
// no-op atomicWrite; nothing is written inside the tree and no listener outlives its test.

// @test-inputs: ../lib/reach-links.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { createLinkStore, onRouteChange } = require('../lib/reach-links');

// A test-side wait deadline is a HANG GUARD, not a verdict: it fails with a named label just under
// the runner's own ceiling for this file (tools/wait-for.js hangGuardMsFor).
const HANG_GUARD_MS = hangGuardMsFor(__filename) || 20_000;

// =============================================================================================
// Fixtures
// =============================================================================================

/** A temp data dir in os.tmpdir() (the test guard admits only those), removed after the test. */
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } });
  return dir;
}

/** The `ws` shape lib/reach-links.js records and terminates (no close frame is written on terminate). */
function fakeAttachWs() {
  const handlers = new Map();
  return {
    terminateCalls: 0,
    closeCalls: 0,
    closeArgs: null,
    on(event, fn) {
      const list = handlers.get(event) || [];
      list.push(fn);
      handlers.set(event, list);
      return this;
    },
    handlersFor: (event) => [...(handlers.get(event) || [])],
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args);
      return this;
    },
    terminate() {
      this.terminateCalls += 1;
    },
    close(code, reason) {
      this.closeCalls += 1;
      this.closeArgs = [code, reason];
    },
  };
}

/**
 * The h2 client session `http2.connect` hands back: it records the handlers lib/reach-links.js
 * installs and can emit them by hand. `destroy()` emits 'close', exactly as a real
 * ClientHttp2Session does, so the session leg is exercised the way production exercises it.
 */
function fakeSession() {
  const handlers = new Map();
  return {
    destroyed: false,
    destroyCalls: 0,
    on(event, fn) {
      const list = handlers.get(event) || [];
      list.push(fn);
      handlers.set(event, list);
      return this;
    },
    handlersFor: (event) => [...(handlers.get(event) || [])],
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args);
      return this;
    },
    destroy() {
      this.destroyCalls += 1;
      this.destroyed = true;
      this.emit('close');
      return this;
    },
    request() { throw new Error('no CONNECT stream is opened in this test'); },
  };
}

/** The wrapped-duplex stand-in the session is built over; it never actually carries bytes here. */
function duplexStub() {
  return { on() {}, pipe() {}, destroy() {} };
}

/**
 * A `net` module whose `createServer` binds a REAL loopback port but reports 'listening' to the store
 * only when the test calls `release()` on it (immediately, when `autoRelease` is set). That is what
 * makes the bind window deterministic: the listener really owns a port, and the store really
 * is still waiting on `_listenOnce`'s 'listening' promise when the carrier dies.
 *
 * @returns {{mod: {createServer: (handler: Function) => object}, servers: object[]}}
 */
function deferredNet({ autoRelease = true } = {}) {
  const servers = [];
  const mod = {
    createServer(handler) {
      const real = net.createServer(handler);
      const emitter = new EventEmitter();
      const wrapper = {
        real,
        listenCalls: 0,
        closeCalls: 0,
        released: false,
        _release: null,
        on: (event, fn) => { emitter.on(event, fn); return wrapper; },
        once: (event, fn) => { emitter.once(event, fn); return wrapper; },
        removeListener: (event, fn) => { emitter.removeListener(event, fn); return wrapper; },
        address: () => real.address(),
        close: (cb) => { wrapper.closeCalls += 1; real.close(cb); return wrapper; },
        listen(port, host) {
          wrapper.listenCalls += 1;
          real.listen(port, host, () => {
            wrapper._release = () => {
              wrapper.released = true;
              emitter.emit('listening');
            };
            if (autoRelease) wrapper._release();
          });
          // The one error the store can be told about (a failed bind); after 'listening' the store
          // has removed its own listener, so the guard avoids an unhandled 'error' emission.
          real.on('error', (error) => {
            if (emitter.listenerCount('error')) emitter.emit('error', error);
          });
          return wrapper;
        },
        /** Report 'listening' to the store: a pending bind resolves now. */
        release() { if (wrapper._release) wrapper._release(); },
        /** The REAL bound port, or 0 while the bind has not completed. */
        boundPort() {
          const address = real.address();
          return address && typeof address === 'object' ? address.port : 0;
        },
      };
      servers.push(wrapper);
      return wrapper;
    },
  };
  return { mod, servers };
}

/** A link store over `dir` with fake http2 + wrapped net; one session fake per `attach()` call. */
function makeStore(dir, { autoRelease = true, log } = {}) {
  const sessions = [];
  const { mod, servers } = deferredNet({ autoRelease });
  const store = createLinkStore({
    dataDir: dir,
    now: () => 1_000_000,
    randomBytes: (n) => Buffer.alloc(n, 7),
    atomicWrite: () => {},
    readFile: async () => '',
    http2: { connect: () => { const session = fakeSession(); sessions.push(session); return session; } },
    net: mod,
    log, // undefined keeps the store's own console.warn default
  });
  return { store, sessions, servers };
}

/**
 * One macrotask turn. The route-change signal is dispatched in a `queueMicrotask` (a listener must
 * never run inside attach/detach), so a handler has run once the next macrotask turn starts.
 */
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Collect this store's route-change events; the subscription is dropped at test teardown. */
function routeEvents(t) {
  const events = [];
  const off = onRouteChange((event) => events.push(event));
  t.after(() => off());
  return events;
}

/** A real TCP connect to `port`: `'connected'`, or the socket's error code ('ECONNREFUSED', …). */
function probePort(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* expected: already gone */ }
      resolve(outcome);
    };
    sock.setTimeout(5_000, () => settle('timeout'));
    sock.once('connect', () => settle('connected'));
    sock.once('error', (error) => settle(String((error && error.code) || 'error')));
  });
}

// =============================================================================================
// A carrier that dies while the egress bind is pending is never published live.
// =============================================================================================

test('a carrier that closes during the egress bind is never published live', async (t) => {
  const dir = tempDir(t, 'ctm-reach-liveness-bind-');
  const { store, sessions, servers } = makeStore(dir, { autoRelease: false });
  await store.load();
  // This path returns BEFORE the publish, so it must publish no route change either —
  // a live:true here would re-aim the hub's dial onto an egress that is already gone.
  const events = routeEvents(t);

  const created = store.create({ grantorInstanceId: 'hub-live-a', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  const pending = store.attach(store.get(created.linkId), duplexStub(), ws);

  // The bind is mid-flight: the listener owns a REAL loopback port, and the store is still waiting for
  // the 'listening' report this fixture withholds until release().
  await waitFor(() => servers.length === 1 && servers[0].boundPort() > 0,
    { timeoutMs: HANG_GUARD_MS, label: 'egress listener bound (bind still pending)' });
  const port = servers[0].boundPort();
  assert.equal(store.live('hub-live-a'), null, 'nothing is published while the bind is pending');
  assert.equal(sessions[0].destroyed, false, 'the session is still up while the bind is pending');

  // The carrier dies INSIDE the bind window. On the pre-fix order no ws 'close' handler existed
  // yet, so this close was never observed and the state was published live one await later.
  ws.emit('close', 1006, 'carrier died during the bind');
  assert.equal(store.live('hub-live-a'), null, 'still nothing published, mid-flight');
  servers[0].release(); // the bind now completes — one event too late

  const result = await pending;
  assert.equal(result.egressUrl, '', 'attach resolves with no egress URL: there is no link');
  assert.equal(store.live('hub-live-a'), null, 'the dead attach was never published live');
  assert.equal(store.list()[0].live, false, 'the public projection reports not live');
  assert.equal(store.list()[0].egressUrl, null, 'no egress URL is handed to any reader');
  assert.equal(store.list()[0].egressPort, null, 'nothing was persisted for the dead attach');
  assert.equal(ws.terminateCalls, 0, 'a socket that already closed is not terminated again');
  assert.equal(servers[0].closeCalls, 1, 'the just-bound egress listener was closed');
  assert.equal(await probePort(port), 'ECONNREFUSED', 'the egress port is not listening');
  assert.equal(sessions[0].destroyCalls, 1, 'the carrier-less h2 session is destroyed, not left hanging');
  await tick();
  assert.deepEqual(events, [], 'a carrier that died during the bind publishes no route change');

  await store.flush();
});

// =============================================================================================
// The route-change
// signal. The store is the one place that knows a machine's route just went live (or died); the hub's
// dialer is the one subscriber (lib/remote-machine-link.js `retargetMachine`). The incident is the
// whole reason the signal exists: the coordinator's control link was still dialling a
// black-holed direct url when the member's pool uplink re-attached and made the loopback egress the
// machine's live view url, and nothing told the in-flight dial.
// =============================================================================================

test('a published attach emits ONE live:true (instanceId/kind/egressUrl) and a detach ONE live:false', async (t) => {
  const dir = tempDir(t, 'ctm-reach-route-');
  const { store, servers } = makeStore(dir);
  await store.load();
  const events = routeEvents(t);

  const created = store.create({ grantorInstanceId: 'hub-route-a', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  const attached = await store.attach(store.get(created.linkId), duplexStub(), ws);
  await tick();
  assert.deepEqual(events, [{
    instanceId: 'hub-route-a',
    kind: 'grant', // a stored row with no kind is a grant link (KIND_GRANT)
    live: true,
    egressUrl: attached.egressUrl,
  }], 'exactly one live:true, naming the machine (the id `live(id)` keys on), the kind and the egress url');

  store.detach(created.linkId, { carrier: 'terminate' });
  await tick();
  assert.deepEqual(events[1], { instanceId: 'hub-route-a', kind: 'grant', live: false, egressUrl: '' },
    'the detach publishes live:false with no url');
  assert.equal(events.length, 2, 'nothing else was published');

  // A POOL uplink is the incident's own leg: its kind rides the signal, so a subscriber can tell the
  // session-plane reach leg from the full-plane uplink without reading the credential.
  const pool = store.create({ grantorInstanceId: 'hub-route-pool', grantorName: 'Member', kind: 'pool' });
  await store.attach(store.get(pool.linkId), duplexStub(), fakeAttachWs());
  await tick();
  assert.equal(events.length, 3, 'the pool attach published');
  assert.equal(events[2].kind, 'pool');
  assert.equal(events[2].instanceId, 'hub-route-pool');
  assert.equal(events[2].live, true);
  assert.match(events[2].egressUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

  // Tear the pool link down too: its egress listener is a REAL loopback socket, and a fixture that
  // leaves one listening keeps the test process alive after its last assertion.
  store.detach(pool.linkId, { carrier: 'terminate' });
  await tick();
  assert.equal(events.length, 4, 'the pool detach published too');
  assert.equal(events[3].live, false);
  assert.equal(servers[1].closeCalls, 1, 'the pool egress listener is closed');
  assert.equal(servers[0].closeCalls, 1, 'and so is the first link\'s');

  await store.flush();
});

test('a throwing listener breaks neither the attach/detach nor the other listeners', async (t) => {
  const dir = tempDir(t, 'ctm-reach-route-throw-');
  const warnings = [];
  const { store } = makeStore(dir, { log: (line) => warnings.push(String(line)) });
  await store.load();

  const seen = [];
  const offBad = onRouteChange(() => { throw new Error('listener exploded'); });
  const offSecondBad = onRouteChange(() => { throw new Error('listener exploded too'); });
  const offGood = onRouteChange((event) => seen.push(event));
  t.after(() => { offBad(); offSecondBad(); offGood(); });

  const created = store.create({ grantorInstanceId: 'hub-route-b', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  const attached = await store.attach(store.get(created.linkId), duplexStub(), ws);
  await tick();
  // The attach itself is untouched by the fault: the link is published and its egress url is real.
  assert.match(attached.egressUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(store.live('hub-route-b').egressUrl, attached.egressUrl, 'the link still went live');
  assert.equal(seen.length, 1, 'the good listener ran after the throwing ones');
  assert.equal(seen[0].live, true);
  assert.equal(warnings.filter((line) => line.includes('route-change listener failed')).length, 2,
    'each faulty listener is reported once');

  store.detach(created.linkId, { carrier: 'terminate' });
  await tick();
  assert.equal(seen.length, 2, 'and the detach still reached it');
  assert.equal(seen[1].live, false);
  assert.equal(store.live('hub-route-b'), null, 'the detach happened: a listener fault is not a teardown failure');

  await store.flush();
});

// =============================================================================================
// An attached link whose h2 session goes away detaches and stops listening.
// =============================================================================================

test('an h2 GOAWAY tears a published link down and stops its egress listener', async (t) => {
  const dir = tempDir(t, 'ctm-reach-liveness-goaway-');
  const { store, sessions, servers } = makeStore(dir);
  await store.load();

  const created = store.create({ grantorInstanceId: 'hub-live-b', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  const attached = await store.attach(store.get(created.linkId), duplexStub(), ws);
  const port = Number(new URL(attached.egressUrl).port);
  assert.ok(store.live('hub-live-b'), 'fixture: the link is live');
  assert.equal(sessions[0].handlersFor('goaway').length, 1, 'fixture: a session liveness handler is installed');
  assert.equal(sessions[0].handlersFor('close').length, 1, 'fixture: so is the session close handler');
  assert.notEqual(await probePort(port), 'ECONNREFUSED', 'fixture: the egress port really is listening');

  // The session dies on its own (a GOAWAY), with no WebSocket close to observe.
  sessions[0].emit('goaway', 0, '');

  assert.equal(store.live('hub-live-b'), null, 'a GOAWAY detaches the link');
  assert.equal(store.list()[0].live, false, 'the public projection reports not live');
  assert.equal(servers[0].closeCalls, 1, 'the egress listener is closed');
  assert.equal(await probePort(port), 'ECONNREFUSED', 'the egress port stopped listening');
  // The carrier is asked to CLOSE, not hard-killed: H tears the h2 session down one frame before it
  // writes the WebSocket close frame that carries the 4403, so destroying the socket here would
  // throw that frame away and B would never forget the revoked link.
  assert.deepEqual(ws.closeArgs, [1001, 'reach_detached'], 'the carrier is asked to close');
  assert.equal(ws.terminateCalls, 0, 'a carrier whose own close frame may be in flight is not killed');
  assert.equal(sessions[0].destroyCalls, 1, 'the session is destroyed exactly once (re-entry is a no-op)');
  assert.ok(store.get(created.linkId), 'the record stays — H re-dials (revocation cleanup is forget()\'s job)');

  await store.flush();
});

test('a session that is destroyed (its own close) tears a published link down', async (t) => {
  const dir = tempDir(t, 'ctm-reach-liveness-destroy-');
  const { store, sessions, servers } = makeStore(dir);
  await store.load();

  const created = store.create({ grantorInstanceId: 'hub-live-b2', grantorName: 'Hub' });
  const ws = fakeAttachWs();
  const attached = await store.attach(store.get(created.linkId), duplexStub(), ws);
  const port = Number(new URL(attached.egressUrl).port);
  assert.ok(store.live('hub-live-b2'), 'fixture: the link is live');

  sessions[0].destroy(); // emits 'close', as a real ClientHttp2Session does

  assert.equal(store.live('hub-live-b2'), null, 'the session close detaches the link');
  assert.equal(servers[0].closeCalls, 1, 'the egress listener is closed');
  assert.equal(await probePort(port), 'ECONNREFUSED', 'the egress port stopped listening');
  assert.deepEqual(ws.closeArgs, [1001, 'reach_detached'], 'the carrier is asked to close with it');
  assert.ok(store.get(created.linkId), 'the record stays — H re-dials');

  await store.flush();
});

// =============================================================================================
// The identity guard — only the state that still OWNS the link may tear it down.
// =============================================================================================

test('a REPLACED attach\'s own carrier death never detaches the current link', async (t) => {
  const dir = tempDir(t, 'ctm-reach-liveness-replace-');
  const { store, sessions, servers } = makeStore(dir);
  await store.load();

  const created = store.create({ grantorInstanceId: 'hub-live-c', grantorName: 'Hub' });
  const ws1 = fakeAttachWs();
  await store.attach(store.get(created.linkId), duplexStub(), ws1);
  const ws2 = fakeAttachWs();
  const second = await store.attach(store.get(created.linkId), duplexStub(), ws2); // REPLACES the first
  const port2 = Number(new URL(second.egressUrl).port);
  assert.equal(servers.length, 2, 'fixture: the replacement bound its own listener');
  assert.ok(store.live('hub-live-c'), 'fixture: the replacement attach owns the link');
  assert.equal(ws1.terminateCalls, 1, 'fixture: the first carrier was torn down by the replacement');

  // The FIRST attach's session and carrier die now. The link belongs to the SECOND attach, so neither
  // may tear it down — the guard `liveAttach.get(id) === state` (the old `current.ws === ws`).
  sessions[0].emit('close');
  ws1.emit('close', 1006, '');
  assert.ok(store.live('hub-live-c'), 'a replaced carrier does not detach the current link');
  assert.equal(servers[1].closeCalls, 0, 'the current egress listener is untouched');
  // A probe while the listener is bound returns 'connected' (then the store's request() throws and
  // destroys the socket) or 'ECONNRESET' — never ECONNREFUSED, which is what "not listening" is.
  assert.notEqual(await probePort(port2), 'ECONNREFUSED', 'the current egress port is still listening');

  // ...and the current carrier still tears its OWN link down.
  sessions[1].emit('goaway', 0, '');
  assert.equal(store.live('hub-live-c'), null, 'the current session still detaches');
  assert.equal(servers[1].closeCalls, 1, 'the current egress listener is closed');
  assert.equal(await probePort(port2), 'ECONNREFUSED', 'the current egress port stopped listening');

  await store.flush();
});
