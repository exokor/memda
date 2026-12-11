'use strict';

// The route's three contracts:
//   A second probe inside 2 s is 429; a session no local socket views is 404; a non-loopback
//          caller is refused (the auth rule + authorize()).
//   One `client-screen-probe` row is recorded per reply.
//   A box session viewed from the hub is a MIRROR here — the hub's route still answers,
//          because it matches on the page socket's own `ws.viewing` set (mirror ids included).
//
// The route (lib/api/misc-ops.js#handleScreenProbe) and the reply handler
// (lib/client-diag-handler.js) share ONE injected registry instance
// (lib/screen-probe-requests.js), so this file exercises the real join between the two halves with
// an injected clock — no test here sleeps.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createScreenProbeRequests } = require('../lib/screen-probe-requests');
const miscOps = require('../lib/api/misc-ops');
const { createClientDiagHandler } = require('../lib/client-diag-handler');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');

const SECTION_6_1_KEYS = [
  'rendererMode', 'hasRenderer', 'renderPaused', 'webglAddon',
  'glCanvases', 'glLost', 'canvasW', 'canvasH', 'screenW', 'screenH',
  'elementConnected', 'xtermsInContainer',
  'occluded', 'topTag', 'topClass',
  'hidden', 'historyReader', 'docHidden', 'activeTab',
  'cursorX', 'cursorY', 'cols', 'rows',
];

function makeClock() {
  let now = 2000000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + Number(ms || 0) }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
    pendingTimers: () => timers.size,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!next || timer.at < next.at)) next = { id, at: timer.at, fn: timer.fn };
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    },
  };
}

// A microtask/check-phase flush: the route and the client-diag handler are async, so their
// continuations run after the synchronous stack unwinds. Nothing here waits on wall-clock time.
const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeRegistry(clock) {
  return createScreenProbeRequests({ now: clock.now, setTimeout: clock.setTimeoutFn, clearTimeout: clock.clearTimeoutFn });
}

function fakeReq() {
  const handlers = {};
  return {
    on(type, fn) { (handlers[type] = handlers[type] || []).push(fn); return this; },
    _emit(type, arg) { for (const fn of handlers[type] || []) fn(arg); },
    pushBody(body) {
      if (body !== undefined) this._emit('data', Buffer.from(JSON.stringify(body)));
      this._emit('end');
    },
    resume() {},
    destroy() {},
  };
}

function captureRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    end(text) { this.body = JSON.parse(text); },
  };
}

function fakeClient(clientId, viewingIds, socketGeneration) {
  return {
    clientId,
    socketGeneration,
    readyState: 1,
    viewing: new Set(viewingIds),
    sent: [],
    send(raw) { this.sent.push(JSON.parse(raw)); },
  };
}

// A probe reply shaped exactly like what public/js/terminal/screen-truth.js#handleProbeRequest
// sends: flat scalars, hashes not text. Key order is the module's own — the probe's 23 keys
// followed by requestId, the region digest and the comparison fields (39 total). The
// drawn-model triple sits beside the informational pixel pair (the probe never fires a row).
function probeReply(id, requestId) {
  return {
    id,
    event: 'screen-probe',
    details: {
      rendererMode: 'webgl', webglAddon: true, cols: 80, rows: 24,
      hasRenderer: true, renderPaused: false,
      glCanvases: 1, glLost: 0, canvasW: 800, canvasH: 400,
      elementConnected: true, screenW: 800, screenH: 400, xtermsInContainer: 1,
      cursorX: 3, cursorY: 2,
      occluded: false, topTag: 'div', topClass: 'xterm-screen',
      hidden: false, historyReader: false, docHidden: false, activeTab: true,
      bufferRegionHash: 'deadbeef',
      requestId,
      screenHash1: 'aaaa1111', screenHash2: 'bbbb2222', screenChanged: true,
      screenComparable: true, changedPixCols: 1,
      drawnBy: 'webgl-model', drawnChanged: true, drawnComparable: true, changedDrawnCols: 1,
      cmpCells: 4, changedBufCols: 1, regionCount: 1,
      sampledBy: 'gl', rafAlive: true,
    },
  };
}

function screenProbeRows(recorded) {
  return recorded.filter((row) => row.event === 'client-screen-probe');
}

// ---------------------------------------------------------------------------------------------
// The auth rule

test('POST /api/debug/screen-probe is a loopback-only read rule (a non-loopback caller is refused)', () => {
  const rule = getHttpAuthRule('POST', '/api/debug/screen-probe');
  assert.ok(rule, 'the route has an auth rule');
  assert.equal(rule.scope, 'read');
  assert.equal(rule.loopbackOnly, true);
  assert.equal(rule.mutation, true, 'a non-GET row declares mutation so the browser-origin gate runs');

  const nonLoopback = authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']) }, rule);
  assert.deepEqual({ ok: nonLoopback.ok, status: nonLoopback.status, code: nonLoopback.code },
    { ok: false, status: 403, code: 'loopback_only' });
  const loopback = authorize({ authenticated: true, isLoopback: true, scopes: new Set(['read']) }, rule);
  assert.equal(loopback.ok, true, 'a loopback caller with read scope is admitted');
});

test('the route itself refuses a non-loopback caller with 403', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => false,
    isLocalhost: () => false,
    wss: { clients: new Set([fakeClient('c1', ['s1'], 1)]) },
    screenProbeRequests: registry,
  });
  const req = fakeReq();
  const res = captureRes();
  const promise = miscOps.handleScreenProbe(req, res);
  req.pushBody({ sessionId: 's1' });
  await promise;
  assert.equal(res.status, 403);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error, 'localhost_or_owner_required');
});

// ---------------------------------------------------------------------------------------------
// 404 for an unviewed session

test('a session no local socket views answers 404', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => true,
    wss: { clients: new Set([fakeClient('c1', ['other-session'], 1)]) },
    screenProbeRequests: registry,
  });
  const req = fakeReq();
  const res = captureRes();
  const promise = miscOps.handleScreenProbe(req, res);
  req.pushBody({ sessionId: 'unviewed' });
  await promise;
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'no_local_viewer');
  assert.equal(registry.tooSoon('unviewed'), false, 'a refused probe does not stamp the rate window');
});

// ---------------------------------------------------------------------------------------------
// 429 inside 2 s

test('a second probe for the session inside 2 s answers 429', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  const ws = fakeClient('c1', ['s1'], 1);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => true,
    wss: { clients: new Set([ws]) },
    screenProbeRequests: registry,
  });
  const handler = createClientDiagHandler({ recordDiagnostic: () => {}, screenProbeRequests: registry });

  const firstReq = fakeReq();
  const firstRes = captureRes();
  const first = miscOps.handleScreenProbe(firstReq, firstRes);
  firstReq.pushBody({ sessionId: 's1' });
  await tick();
  assert.equal(ws.sent.length, 1, 'the probe request went out to the viewing socket');
  assert.equal(ws.sent[0].type, 'screen-probe-request');
  assert.equal(ws.sent[0].id, 's1');
  handler(ws, probeReply('s1', ws.sent[0].requestId));
  await first;
  assert.equal(firstRes.status, 200, 'the first probe is admitted');
  assert.equal(firstRes.body.sockets, 1);
  assert.equal(firstRes.body.replies.length, 1);
  assert.equal(typeof firstRes.body.requestId, 'string');

  // Still inside the 2 s window: refused, and the window is NOT extended.
  const secondReq = fakeReq();
  const secondRes = captureRes();
  const second = miscOps.handleScreenProbe(secondReq, secondRes);
  secondReq.pushBody({ sessionId: 's1' });
  await second;
  assert.equal(secondRes.status, 429);
  assert.equal(secondRes.body.error, 'probe_too_soon');
  assert.equal(ws.sent.length, 1, 'a refused probe sends nothing to the page');

  // Past the window, the next probe is admitted again.
  clock.advance(2000);
  const thirdReq = fakeReq();
  const thirdRes = captureRes();
  const third = miscOps.handleScreenProbe(thirdReq, thirdRes);
  thirdReq.pushBody({ sessionId: 's1' });
  await tick();
  assert.equal(ws.sent.length, 2);
  handler(ws, probeReply('s1', ws.sent[1].requestId));
  await third;
  assert.equal(thirdRes.status, 200, 'past 2 s the probe is admitted');
});

// ---------------------------------------------------------------------------------------------
// One client-screen-probe row per reply

test('every reply is recorded as a client-screen-probe row (one per reply, one per socket)', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  const wsA = fakeClient('client-A', ['s1'], 11);
  const wsB = fakeClient('client-B', ['s1'], 22);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => true,
    wss: { clients: new Set([wsA, wsB]) },
    screenProbeRequests: registry,
  });
  const recorded = [];
  const handler = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? {} : null),
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
    screenProbeRequests: registry,
    now: clock.now,
  });

  const req = fakeReq();
  const res = captureRes();
  const promise = miscOps.handleScreenProbe(req, res);
  req.pushBody({ sessionId: 's1' });
  await tick();
  assert.equal(wsA.sent.length, 1);
  assert.equal(wsB.sent.length, 1);
  const requestId = wsA.sent[0].requestId;
  assert.equal(wsB.sent[0].requestId, requestId, 'both sockets are asked about the same request');

  handler(wsA, probeReply('s1', requestId));
  handler(wsB, probeReply('s1', requestId));
  await promise;

  assert.equal(res.status, 200);
  assert.equal(res.body.sockets, 2);
  assert.equal(res.body.replies.length, 2, 'every socket that answered is in the response');
  assert.deepEqual(res.body.replies.map((reply) => reply.clientId).sort(), ['client-A', 'client-B']);
  assert.deepEqual(res.body.replies.map((reply) => reply.socketGeneration).sort(), [11, 22]);
  for (const reply of res.body.replies) {
    for (const key of [...SECTION_6_1_KEYS, 'requestId']) {
      assert.ok(key in reply.details, `the reply carries the field ${key}`);
    }
  }

  const rows = screenProbeRows(recorded);
  assert.equal(rows.length, 2, 'one recorded row per reply');
  assert.ok(rows.every((row) => row.id === 's1'));
  assert.ok(rows.every((row) => row.details.requestId === requestId));
  assert.ok(rows.every((row) => row.details.cursorX === 3), 'the row keeps its flat scalars');
  assert.ok(rows.every((row) => row.details.screenChanged === true));
});

test('a reply with no matching live request is still recorded (late evidence is never dropped)', () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  const recorded = [];
  const handler = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? {} : null),
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
    screenProbeRequests: registry,
    now: clock.now,
  });
  handler(fakeClient('client-A', ['s1'], 11), probeReply('s1', 'a-request-nobody-opened'));
  const rows = screenProbeRows(recorded);
  assert.equal(rows.length, 1, 'the row is recorded even though no route is waiting for it');
  assert.equal(rows[0].details.requestId, 'a-request-nobody-opened');
});

// ---------------------------------------------------------------------------------------------
// The screen-truth detail cap (rows are ~39 keys; the generic passthrough stays at 32)

test('a 39-key screen-probe reply is recorded AND returned whole; an unlisted event still caps at 32', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  const ws = fakeClient('client-A', ['s1'], 11);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => true,
    wss: { clients: new Set([ws]) },
    screenProbeRequests: registry,
  });
  const recorded = [];
  const handler = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? {} : null),
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
    screenProbeRequests: registry,
    now: clock.now,
  });

  const reply = probeReply('s1', 'r-39');
  const sentKeys = Object.keys(reply.details);
  assert.equal(sentKeys.length, 39, 'the fixture is the module\'s full 39-key reply');

  const req = fakeReq();
  const res = captureRes();
  const promise = miscOps.handleScreenProbe(req, res);
  req.pushBody({ sessionId: 's1' });
  await tick();
  // The reply must carry the requestId the route opened, so fill the fixture's placeholder in.
  reply.details.requestId = ws.sent[0].requestId;
  handler(ws, reply);
  await promise;

  assert.equal(res.status, 200);
  assert.equal(res.body.replies.length, 1);
  assert.deepEqual(Object.keys(res.body.replies[0].details), sentKeys,
    'the route hands back the reply with all 39 keys, in the page\'s own order');

  const rows = screenProbeRows(recorded);
  assert.equal(rows.length, 1, 'one recorded row per reply');
  assert.deepEqual(Object.keys(rows[0].details), sentKeys, 'the recorded row keeps all 39 keys too');
  // The fields the 32-key generic cap used to cut off the tail of this payload.
  for (const key of ['screenComparable', 'changedPixCols', 'drawnChanged', 'drawnComparable',
    'changedDrawnCols', 'cmpCells', 'changedBufCols', 'regionCount', 'sampledBy', 'rafAlive']) {
    assert.ok(key in rows[0].details, `the trailing field ${key} survived the passthrough`);
  }

  // A 39-key payload on any OTHER event is still capped at the generic 32 — the higher cap is the
  // two screen-truth events' own, not a change to the passthrough.
  handler(fakeClient('client-B', ['s1'], 12), {
    id: 's1', event: 'unlisted-detail-cap', details: { ...reply.details },
  });
  const other = recorded.filter((row) => row.event === 'client-unlisted-detail-cap');
  assert.equal(other.length, 1);
  assert.equal(Object.keys(other[0].details).length, 32, 'an unlisted event still caps at 32 keys');
  assert.ok(!('rafAlive' in other[0].details), 'and its trailing fields are the ones dropped');
});

// ---------------------------------------------------------------------------------------------
// A box session viewed from the hub is a mirror here

test('the hub\'s route answers for a MIRROR session id (its page socket is the hub\'s)', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  const hubSocket = fakeClient('hub-client', ['mirror-1'], 7);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => true,
    wss: { clients: new Set([hubSocket, fakeClient('other', ['s1'], 3)]) },
    screenProbeRequests: registry,
  });
  // The hub has no LOCAL session named mirror-1: only the mirror holder knows it.
  const recorded = [];
  const handler = createClientDiagHandler({
    getSession: (id) => (id === 's1' ? {} : null),
    getMirrorSession: (id) => (id === 'mirror-1' ? {} : null),
    recordDiagnostic: (id, event, details) => recorded.push({ id, event, details }),
    screenProbeRequests: registry,
    now: clock.now,
  });

  const req = fakeReq();
  const res = captureRes();
  const promise = miscOps.handleScreenProbe(req, res);
  req.pushBody({ sessionId: 'mirror-1' });
  await tick();
  assert.equal(hubSocket.sent.length, 1, 'the hub page socket that views the mirror is the one asked');
  assert.equal(hubSocket.sent[0].id, 'mirror-1');
  handler(hubSocket, probeReply('mirror-1', hubSocket.sent[0].requestId));
  await promise;

  assert.equal(res.status, 200, 'the hub route answers for a box-owned session');
  assert.equal(res.body.sockets, 1);
  assert.equal(res.body.replies.length, 1);
  assert.equal(res.body.replies[0].clientId, 'hub-client');
  const rows = screenProbeRows(recorded);
  assert.equal(rows.length, 1, 'and the mirror reply is recorded too');
  assert.equal(rows[0].id, 'mirror-1');
});

// ---------------------------------------------------------------------------------------------
// Deadline: a silent page is not a hung route

test('a page that never answers still settles the route at the 3000 ms deadline', async () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  const silent = fakeClient('silent', ['s1'], 1);
  miscOps.configure({
    isLocalOrVerifiedOwner: () => true,
    wss: { clients: new Set([silent]) },
    screenProbeRequests: registry,
  });
  const req = fakeReq();
  const res = captureRes();
  let settled = false;
  const promise = miscOps.handleScreenProbe(req, res).then(() => { settled = true; });
  req.pushBody({ sessionId: 's1' });
  await tick();
  assert.equal(settled, false, 'the route is waiting for the page');
  assert.equal(registry.pendingCount(), 1, 'and the request is registered');
  clock.advance(3000);
  await promise;
  assert.equal(res.status, 200, 'a silent page is reported as zero replies, not a hung request');
  assert.equal(res.body.sockets, 1);
  assert.deepEqual(res.body.replies, []);
  assert.equal(registry.pendingCount(), 0, 'the pending request was released at the deadline');
});

// ---------------------------------------------------------------------------------------------
// The registry's own rate-window contract

test('Registry: tooSoon is per session, and an aborted request leaves no pending row', () => {
  const clock = makeClock();
  const registry = makeRegistry(clock);
  assert.equal(registry.tooSoon('s1'), false);
  const { requestId, done } = registry.begin('s1', 1);
  assert.equal(typeof requestId, 'string');
  assert.equal(registry.tooSoon('s1'), true, 'the accepted probe stamps its own session window');
  assert.equal(registry.tooSoon('s2'), false, 'another session is unaffected');
  assert.equal(registry.pendingCount(), 1);
  clock.advance(2000);
  assert.equal(registry.tooSoon('s1'), false, 'the window is 2000 ms');
  clock.advance(1000);
  return done.then((replies) => {
    assert.deepEqual(replies, []);
    assert.equal(registry.pendingCount(), 0);
    assert.equal(clock.pendingTimers(), 0, 'the deadline timer was cleared, not leaked');
  });
});
