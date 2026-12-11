'use strict';

// @test-inputs: ../lib/api/session-wait-clear.js ../server/parts/30-wait-state.js ../server/parts/03-complete-restore.js ../server/parts/19-mark-server.js

// Acceptance (stale-wait operator escape hatch): POST /api/sessions/:id/wait-clear.
//
// Tier: unit. No listener, no port, no DB, no server boot: the handler is called in-process exactly
// as lib/api-router.js calls it (the `configure()` + counted-fakes pattern
// tests/landing-owner-merge-route.test.js uses). A `tests/` file must not `require('../lib/api-router')`
// -- tools/classify-test-tier.js reads that require as an integration signal -- so the router is stubbed
// in require.cache for ONE registration and the group's real route table is captured, then both cache
// entries are restored.
//
// TWO kinds of dependency, deliberately:
//   * the response/body/audit seams are counted fakes (nothing below writes a response socket, a
//     diagnostic ring or a log line);
//   * the 200 case runs the REAL wait-state stack -- `waitState._clearWaitCard`,
//     `completeRestore._isServerWaitingForInput`, `markServer._standupWaitingReason` /
//     `_standupIsBlockingWaitingReason` -- with the handful of `server/state.js` boot bindings those
//     parts read installed below. That is what makes "afterwards the session is not waiting any more"
//     a statement about the real clearer rather than about the test's own double.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const S = require('../server/state');
const waitState = require('../server/parts/30-wait-state');
const completeRestore = require('../server/parts/03-complete-restore');
const markServer = require('../server/parts/19-mark-server');
const waitClearApi = require('../lib/api/session-wait-clear');

const SESSION_ID = 'sess-wait-1';
const REQUESTER = 'example-user pid=4242 tty=/dev/ttys001';

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function fakeRes() {
  const res = { statusCode: null, body: '' };
  res.writeHead = (status) => { res.statusCode = status; };
  res.end = (body) => { res.body = body; };
  return res;
}

const bodyOf = (res) => JSON.parse(res.body);

// A request the handler can read: the raw body readJsonRequestBody is faked over, plus the
// restart-ledger requester header /api/restart/ctm reads.
const post = (rawBody, headers = { 'x-ctm-restart-requester': REQUESTER }) => ({ rawBody: JSON.stringify(rawBody), headers });

// The `server/state.js` bindings the real parts read, in the shape server/init/02.js, 03.js and
// 09.js install at boot (each cited). Only the bindings these three parts actually touch are set.
function installBootBindings(calls = {}) {
  S.serverConfig = S.serverConfig || {};                                          // init/03.js
  S.SessionPhase = require('../public/js/session-phase');                         // init/03.js:119
  S.getSession = (id) => S.sessions.get(id);                                      // init/02.js
  S.sessions = new Map();                                                         // server-state.js
  S.idleNotifyState = new Map();                                                  // init/09.js:676
  S._waitStateFp = require('../lib/generation-scoped-map').createGenerationScopedMap(); // init/09.js:749
  S.wss = { clients: new Set() };                                                 // _clearWaitCard's broadcast
  S._settleShadowRuntimeApproval = () => {};                                      // init/08.js:782
  S.publishApprovalAttention = () => {};                                          // init/06.js:520
  S._recordWaitCleared = (...args) => { (calls.recordWaitCleared ||= []).push(args); };
  S._sessionDiagnosticCoalescer = { record: () => false };                        // ws-outbound
  S.sessionDiagnostics = { record: () => null };
  S.errorSink = { report: () => {} };
  S._reconnectDiagLogger = { maybeLog: () => {} };
  return S;
}

// A latched session exactly as the incident describes it: the server-side approval wait is set,
// ownership is with the escalation card, and the session is in the live map.
function latchedSession(calls) {
  const session = {
    id: SESSION_ID,
    _waitingForInput: true,
    _waitingForInputReason: 'approval',
    _waitingForInputMessage: 'Bash(rm -rf /tmp/x)',
    _waitingForInputAt: Date.now() - 90_000,
    _launchPlanGeneration: 1,
  };
  S.sessions.set(SESSION_ID, session);
  waitState._waitStateSet(SESSION_ID, session, { fp: 'esc:rm -rf', owner: 'escalation', raisedAt: session._waitingForInputAt });
  calls.recordWaitCleared = [];
  return session;
}

function configure(overrides = {}) {
  const calls = { cleared: [], clearedIdle: [], diagnostics: [], logs: [] };
  const session = overrides.session || null;
  const deps = {
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody === undefined ? '{}' : req.rawBody),
    log: (line) => calls.logs.push(line),
    getSession: (id) => (session && session.id === id ? session : null),
    isServerWaitingForInput: () => false,
    waitingReasonForSession: () => '',
    isBlockingWaitingReason: () => false,
    hookApprovalPark: { has: () => false },
    waitStateGet: () => null,
    clearWaitCard: (id, s, reason, prevOwner) => calls.cleared.push({ id, session: s, reason, prevOwner }),
    clearServerWaitingForInput: (id, s, st) => calls.clearedIdle.push({ id, state: st }),
    idleNotifyState: new Map(),
    recordSessionDiagnostic: (id, event, details) => calls.diagnostics.push({ id, event, details }),
    ...overrides,
  };
  waitClearApi.configure(deps);
  return calls;
}

// Same trick tests/landing-owner-merge-route.test.js uses: capture the group's route table without
// this test file ever requiring lib/api-router.
function captureRoutes() {
  const Module = require('node:module');
  const routerPath = require.resolve('../lib/api-router');
  const modulePath = require.resolve('../lib/api/session-wait-clear');
  const savedRouter = require.cache[routerPath];
  const savedModule = require.cache[modulePath];
  const captured = [];
  const stub = new Module(routerPath, null);
  stub.filename = routerPath;
  stub.loaded = true;
  stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
  require.cache[routerPath] = stub;
  delete require.cache[modulePath];
  try {
    require('../lib/api/session-wait-clear').register();
  } finally {
    if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    if (savedModule) require.cache[modulePath] = savedModule; else delete require.cache[modulePath];
  }
  return captured;
}

// ---------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------

describe('/api/sessions/:id/wait-clear (registration)', () => {
  test('registers one POST route matching the operator path, in its own group', () => {
    const routes = captureRoutes();
    assert.equal(routes.length, 1);
    assert.equal(routes[0].group, 'session-wait-clear');
    assert.equal(routes[0].method, 'POST');
    assert.ok(routes[0].regex instanceof RegExp, 'the route must be a regex (the id is a capture group)');
    const match = routes[0].regex.exec(`/api/sessions/${SESSION_ID}/wait-clear`);
    assert.ok(match, 'the registered regex must match the operator path');
    assert.equal(match[1], SESSION_ID);
    assert.equal(routes[0].regex.exec('/api/sessions/x/wait-clear/extra'), null);
  });
});

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

describe('/api/sessions/:id/wait-clear (refusals)', () => {
  test('404 session_not_found for an unknown session', async () => {
    const calls = configure({ session: null });
    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear(post({ reason: 'operator unstick' }), res, 'nope');
    assert.equal(res.statusCode, 404);
    assert.deepEqual(bodyOf(res), { error: 'session_not_found' });
    assert.deepEqual(calls.cleared, [], 'nothing may be cleared for an unknown session');
  });

  test('400 reason_required for a missing, blank or over-long reason', async () => {
    const session = { id: SESSION_ID, _waitingForInput: true, _waitingForInputReason: 'approval' };
    for (const body of [{}, { reason: '' }, { reason: 'ab' }, { reason: 'x'.repeat(501) }, { reason: 42 }]) {
      const calls = configure({ session });
      const res = fakeRes();
      await waitClearApi.handleSessionWaitClear(post(body), res, SESSION_ID);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(bodyOf(res).error, 'reason_required');
      assert.deepEqual(calls.cleared, []);
    }
  });

  test('400 invalid_json for an unparseable body', async () => {
    configure({ session: { id: SESSION_ID } });
    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear({ rawBody: 'not json', headers: {} }, res, SESSION_ID);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(bodyOf(res), { error: 'invalid_json' });
  });

  test('409 not_waiting when the session holds no blocking wait', async () => {
    // (a) not waiting at all, (b) waiting only on a non-blocking (finished-turn idle) reason.
    const session = { id: SESSION_ID };
    for (const overrides of [
      { isServerWaitingForInput: () => false, waitingReasonForSession: () => '', isBlockingWaitingReason: () => false },
      { isServerWaitingForInput: () => true, waitingReasonForSession: () => 'finished-turn', isBlockingWaitingReason: () => false },
    ]) {
      const calls = configure({ session, ...overrides });
      const res = fakeRes();
      await waitClearApi.handleSessionWaitClear(post({ reason: 'operator unstick' }), res, SESSION_ID);
      assert.equal(res.statusCode, 409);
      assert.deepEqual(bodyOf(res), { error: 'not_waiting' });
      assert.deepEqual(calls.cleared, []);
      assert.deepEqual(calls.diagnostics, []);
    }
  });

  test('409 hook_park_owns while a live hook approval is parked on the session', async () => {
    const session = { id: SESSION_ID };
    const calls = configure({
      session,
      isServerWaitingForInput: () => true,
      waitingReasonForSession: () => 'approval',
      isBlockingWaitingReason: () => true,
      hookApprovalPark: { has: (id) => id === SESSION_ID },
    });
    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear(post({ reason: 'operator unstick' }), res, SESSION_ID);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(bodyOf(res), { error: 'hook_park_owns' });
    assert.deepEqual(calls.cleared, [], 'a parked hook approval must be resolved through its own path');
  });

  test('503 service_unavailable when nothing is wired', async () => {
    waitClearApi.configure({});
    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear(post({ reason: 'operator unstick' }), res, SESSION_ID);
    assert.equal(res.statusCode, 503);
  });
});

// ---------------------------------------------------------------------------------------------
// The clear itself (real wait-state stack)
// ---------------------------------------------------------------------------------------------

describe('/api/sessions/:id/wait-clear (the clear)', () => {
  test('200 clears the latched wait through the one clearer and leaves the session not waiting', async () => {
    const calls = { cleared: [], clearedIdle: [], diagnostics: [], logs: [] };
    installBootBindings(calls);
    const session = latchedSession(calls);
    assert.equal(completeRestore._isServerWaitingForInput(SESSION_ID, session), true, 'fixture must start latched');

    configure({
      session,
      isServerWaitingForInput: completeRestore._isServerWaitingForInput,
      waitingReasonForSession: markServer._standupWaitingReason,
      isBlockingWaitingReason: markServer._standupIsBlockingWaitingReason,
      waitStateGet: waitState._waitStateGet,
      clearWaitCard: waitState._clearWaitCard,
      clearServerWaitingForInput: completeRestore._clearServerWaitingForInput,
      idleNotifyState: S.idleNotifyState,
      log: (line) => calls.logs.push(line),
      recordSessionDiagnostic: (id, event, details) => calls.diagnostics.push({ id, event, details }),
    });

    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear(post({ reason: 'latched approval, no card' }), res, SESSION_ID);

    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(bodyOf(res), { ok: true, cleared: true, prevReason: 'approval', prevOwner: 'escalation' });
    // The real stack: the delivery refusal's own predicate is false now, and the wait fingerprint is gone.
    assert.equal(completeRestore._isServerWaitingForInput(SESSION_ID, session), false);
    assert.equal(session._waitingForInput, false);
    assert.equal(session._waitingForInputReason, '');
    assert.equal(waitState._waitStateGet(SESSION_ID, session), undefined);
    // The one clearer ran, with the operator reason and the previous owner.
    assert.deepEqual(calls.recordWaitCleared.map((args) => args[1]), ['reconcile-clear:operator-wait-clear']);
    // The audit row and the one log line.
    assert.equal(calls.diagnostics.length, 1);
    assert.equal(calls.diagnostics[0].id, SESSION_ID);
    assert.equal(calls.diagnostics[0].event, 'wait-clear-operator');
    assert.equal(calls.diagnostics[0].details.reason, 'latched approval, no card');
    assert.equal(calls.diagnostics[0].details.requester, REQUESTER);
    assert.equal(calls.diagnostics[0].details.prevReason, 'approval');
    assert.equal(calls.diagnostics[0].details.prevOwner, 'escalation');
    assert.ok(calls.diagnostics[0].details.waitingSinceMs >= 90_000, `waitingSinceMs=${calls.diagnostics[0].details.waitingSinceMs}`);
    assert.equal(calls.logs.length, 1);
    assert.match(calls.logs[0], /^\[wait-clear\] session=sess-wai reason="latched approval, no card" requester="example-user pid=4242/);
  });

  test('clears a stale idle-notify row too when the card clear leaves it set', async () => {
    const session = { id: SESSION_ID };
    const idle = new Map([[SESSION_ID, { notified: true, reason: 'approval', notifiedAt: Date.now() }]]);
    const calls = configure({
      session,
      isServerWaitingForInput: () => true,
      waitingReasonForSession: () => 'approval',
      isBlockingWaitingReason: () => true,
      idleNotifyState: idle,
    });
    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear(post({ reason: 'operator unstick' }), res, SESSION_ID);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls.cleared, [{ id: SESSION_ID, session, reason: 'operator-wait-clear', prevOwner: '' }]);
    assert.equal(calls.clearedIdle.length, 1, 'the idle-notify row must be cleared as _clearServerWaitingForInput does');
    assert.equal(calls.clearedIdle[0].state, idle.get(SESSION_ID));
  });

  test('does not touch idle-notify state when the card clear left none', async () => {
    const session = { id: SESSION_ID };
    const calls = configure({
      session,
      isServerWaitingForInput: () => true,
      waitingReasonForSession: () => 'approval',
      isBlockingWaitingReason: () => true,
    });
    const res = fakeRes();
    await waitClearApi.handleSessionWaitClear(post({ reason: 'operator unstick' }), res, SESSION_ID);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls.clearedIdle, []);
  });
});
