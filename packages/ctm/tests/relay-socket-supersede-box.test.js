'use strict';

// The BOX side of viewer-socket supersede: a client-info that names the box sockets its own hub
// abandoned terminates them (so the new socket is instantly the session's primary viewer), and a
// socket that starts viewing a session with a LIVE primary is told its role at attach.
//
// These tests drive SHIPPED code, not a copy of it:
//   * Dispatches the real 'client-info' handler through lib/ws/misc.js + lib/ws-router.js, so the
//     ordering contract (supersede runs BEFORE handleClientInfo), the diagnostic payload and the
//     terminate call are the production ones;
//   * the predicate that gated the refused keystrokes (`_isSecondaryViewer`) and the notifier's caller
//     (`_viewGainId`) are extracted verbatim from server/parts/36-image-delivery.js and lib/ws/lifecycle.js
//     with the repo's brace-matched `extractFunctionSource` helper;
//   * the last test is the regression guard for the reason this rework exists: server.js is a SPLIT
//     file, so every top-level statement in server/parts/*.js and server/init/*.js must keep its exact
//     line count (tools/logical-source.js pairs each statement with its stored range in
//     lint/split-plans/packages-ctm-server.json). A grown statement silently degrades the reader
//     to its load-order view, which fails every anchor-slicing test in the repo.
//
// The fake socket's `terminate()` models ws 8.22.0 (readyState = CLOSING synchronously,
// node_modules/ws/lib/websocket.js:513-516 — the fact the ordering depends on).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const retirement = require('../lib/relay-socket-retirement');
const misc = require('../lib/ws/misc');
const wsRouter = require('../lib/ws-router');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const imageDeliverySource = fs.readFileSync(path.join(ROOT, 'server', 'parts', '36-image-delivery.js'), 'utf8');
const lifecycleSource = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'lifecycle.js'), 'utf8');
const miscSource = fs.readFileSync(path.join(ROOT, 'lib', 'ws', 'misc.js'), 'utf8');
const clientPartSource = fs.readFileSync(path.join(ROOT, 'server', 'parts', '38-handle-client.js'), 'utf8');
const init03Source = fs.readFileSync(path.join(ROOT, 'server', 'init', '03.js'), 'utf8');
const initSource = fs.readFileSync(path.join(ROOT, 'server', 'init', '14.js'), 'utf8');

/** The production read-only predicate (server/parts/36-image-delivery.js), extracted verbatim. */
function realIsSecondaryViewer() {
  const body = extractFunctionSource(imageDeliverySource, '_isSecondaryViewer', { kind: 'function' }).text;
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn _isSecondaryViewer;`)();
}

/** The production _viewGainId (lib/ws/lifecycle.js), extracted verbatim behind its configure() seam. */
function realViewGainId() {
  const body = extractFunctionSource(lifecycleSource, '_viewGainId', { kind: 'function' }).text;
  // eslint-disable-next-line no-new-func
  return new Function('_deps', `${body}\nreturn _viewGainId;`);
}

/** A box-side socket double: `terminate()` sets CLOSING synchronously, exactly as ws 8.22.0 does. */
function fakeBoxWs({ clientId, socketGeneration, auth, readyState = 1 }) {
  return {
    clientId, socketGeneration, auth, readyState,
    terminate() { this.readyState = 2; }, // CLOSING
  };
}

// The shape lib/auth-context.js mints for a relaying hub: authenticated, with the peer-control scope.
// relayPeerPrincipalKey needs both, so a bare
// {source, peerInstanceId} object is no principal.
const peerAuth = (source, peerInstanceId) => ({
  authenticated: true, isLoopback: false, source, peerInstanceId, scopes: new Set(['sync', 'peer-control']),
});
const PEER = peerAuth('sync-peer-token', 'ctm-hub');

// lib/ws/misc.js registers into the process-wide lib/ws-router singleton exactly once at boot; a test
// that calls register() twice throws ("duplicate WS type registration"). Registration is therefore
// lazy and idempotent, and it must NOT configure() — every handler reads `_deps` at CALL time, so each
// test configures its own fakes immediately before dispatching.
let _miscRegistered = false;
function ensureMiscRegistered() {
  if (_miscRegistered) return;
  misc.register();
  _miscRegistered = true;
}

/** Dispatch a frame through the real lib/ws-router into the real lib/ws/misc.js 'client-info' handler. */
function dispatchClientInfo(ctx, msg) {
  ensureMiscRegistered();
  return wsRouter.dispatchWs(ctx, msg);
}

// =============================================================================================
// The client-info handler terminates the listed same-principal socket, ONCE, BEFORE
// handleClientInfo, and the new socket is no longer judged a secondary viewer of the session it just
// took over.
// =============================================================================================

describe('client-info supersedes the abandoned socket before handleClientInfo', () => {
  test('a listed open same-principal socket that is _primaryWs is terminated once and recorded', async () => {
    // The diagnostic truncates each client id to 12 chars (clientId.slice(0, 12)): assert on the
    // slice of THESE constants rather than re-spelling the prefix, so the two can never drift.
    const staleClientId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const freshClientId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stale = fakeBoxWs({ clientId: staleClientId, socketGeneration: 651, auth: PEER });
    const fresh = fakeBoxWs({ clientId: freshClientId, socketGeneration: 654, auth: PEER });
    const sessionX = { id: 'X', clients: [stale], _primaryWs: stale };
    const sessions = new Map([['X', sessionX]]);
    const terminated = [];
    const diagnostics = [];
    const order = [];
    let staleReadyStateInsideHandleClientInfo = null;

    misc.configure({
      handleClientInfo: () => { order.push('handleClientInfo'); staleReadyStateInsideHandleClientInfo = stale.readyState; },
      sessions,
      getWsClients: () => [stale, fresh],
      recordSessionDiagnostic: (...args) => diagnostics.push(args),
      terminateSupersededSocket: (target) => { order.push('terminate'); terminated.push(target); target.terminate(); },
    });

    await dispatchClientInfo({ ws: fresh }, { type: 'client-info', supersedesSocketGenerations: [651] });

    assert.equal(terminated.length, 1, 'exactly one socket was terminated');
    assert.equal(terminated[0], stale, 'and it is the abandoned one');
    assert.equal(stale.readyState, 2, 'ws.terminate() leaves the socket CLOSING synchronously');
    assert.deepEqual(order, ['terminate', 'handleClientInfo'], 'the box is told BEFORE the new socket is judged');
    assert.equal(staleReadyStateInsideHandleClientInfo, 2,
      'so handleClientInfo already sees the abandoned socket as CLOSING, not as the primary');

    assert.deepEqual(diagnostics, [['X', 'relay-socket-superseded', {
      socketGeneration: 651,
      clientId: staleClientId.slice(0, 12),
      wasPrimary: true,
      byClientId: freshClientId.slice(0, 12),
    }]]);

    // The point of the whole exercise: the SAME production predicate that gated the refused
    // keystrokes now says the reloaded socket is not a secondary viewer.
    const isSecondaryViewer = realIsSecondaryViewer();
    assert.equal(isSecondaryViewer(sessionX, fresh), false, 'the reloaded tab can type immediately');
    assert.equal(isSecondaryViewer(sessionX, stale), false, 'and the retired socket is no longer "open"');
  });

  test('only sessions that actually held the stale socket get a row', async () => {
    const stale = fakeBoxWs({ clientId: 'stale-client-id-0001', socketGeneration: 651, auth: PEER });
    const fresh = fakeBoxWs({ clientId: 'fresh-client-id-0002', socketGeneration: 654, auth: PEER });
    const watched = { id: 'W', clients: [stale], _primaryWs: null };
    const other = { id: 'O', clients: [fresh], _primaryWs: fresh };
    const terminated = [];
    const diagnostics = [];

    misc.configure({
      handleClientInfo: () => {},
      sessions: new Map([['W', watched], ['O', other]]),
      getWsClients: () => [stale, fresh],
      recordSessionDiagnostic: (...args) => diagnostics.push(args),
      terminateSupersededSocket: (target) => { terminated.push(target); target.terminate(); },
    });

    await dispatchClientInfo({ ws: fresh }, { type: 'client-info', supersedesSocketGenerations: [651] });

    assert.deepEqual(terminated, [stale]);
    assert.deepEqual(diagnostics.map(([sessionId, event, details]) => [sessionId, event, details.wasPrimary]),
      [['W', 'relay-socket-superseded', false]],
      'the stale socket was a client of W only, and was not its primary');
    assert.equal(other._primaryWs, fresh, 'a session the stale socket never joined is untouched');
  });

  test('a client-info with no (or a foreign) list changes nothing', async () => {
    const stale = fakeBoxWs({ clientId: 'stale-client-id-0001', socketGeneration: 651, auth: PEER });
    const fresh = fakeBoxWs({ clientId: 'fresh-client-id-0002', socketGeneration: 654, auth: PEER });
    const foreign = fakeBoxWs({ clientId: 'foreign-client-id-03', socketGeneration: 652, auth: peerAuth('machine-pool', 'other-hub') });
    const local = fakeBoxWs({ clientId: 'local-tab-client-004', socketGeneration: 653, auth: { source: 'loopback', isLoopback: true } });
    const sessionX = { id: 'X', clients: [stale, foreign, local], _primaryWs: stale };
    const terminated = [];
    let handleClientInfoCalls = 0;

    misc.configure({
      handleClientInfo: () => { handleClientInfoCalls += 1; },
      sessions: new Map([['X', sessionX]]),
      getWsClients: () => [stale, fresh, foreign, local],
      recordSessionDiagnostic: () => {},
      terminateSupersededSocket: (target) => { terminated.push(target); target.terminate(); },
    });

    await dispatchClientInfo({ ws: fresh }, { type: 'client-info' });
    assert.deepEqual(terminated, [], 'no list means no supersede');

    await dispatchClientInfo({ ws: fresh }, { type: 'client-info', supersedesSocketGenerations: [652, 653] });
    assert.deepEqual(terminated, [], "another hub's socket and a local loopback tab are never superseded");
    assert.equal(stale.readyState, 1, 'and the same-principal socket was not in the list');

    await dispatchClientInfo({ ws: fresh }, { type: 'client-info', supersedesSocketGenerations: [651, 652] });
    assert.deepEqual(terminated, [stale], 'the same-principal open socket in the list is the only one terminated');

    assert.equal(handleClientInfoCalls, 3, 'the local handler still runs for every client-info');
  });

  test('supersedeOnClientInfo tolerates a missing sessions map or socket set', () => {
    const fresh = fakeBoxWs({ clientId: 'fresh-client-id-0002', socketGeneration: 654, auth: PEER });
    const calls = [];
    assert.deepEqual(retirement.supersedeOnClientInfo({
      requester: fresh, msg: { supersedesSocketGenerations: [651] }, sessions: null, sockets: null,
      recordSessionDiagnostic: (...args) => calls.push(args), terminate: () => calls.push('terminate'),
    }), []);
    assert.deepEqual(calls, [], 'nothing to iterate means nothing happens — never a TypeError');
  });

  test('the wiring sites exist: the module is required by lib/ws/misc.js, not by a split server file', () => {
    assert.match(miscSource, /require\('\.\.\/relay-socket-retirement'\)/,
      'lib/ws/misc.js owns the mechanism (unsplit file — the split server files must not grow)');
    assert.match(miscSource, /relaySocketRetirement\.supersedeOnClientInfo\(\{/,
      "the 'client-info' handler calls it");
    assert.ok(miscSource.indexOf('supersedeOnClientInfo({') < miscSource.indexOf('_deps.handleClientInfo(ctx.ws, msg)'),
      'and calls it BEFORE the local handler');
    assert.doesNotMatch(clientPartSource, /relay-socket-retirement|_relaySocketRetirement/,
      'server/parts/38-handle-client.js is byte-for-byte at HEAD');
    assert.doesNotMatch(init03Source, /relay-socket-retirement/,
      'server/init/03.js is byte-for-byte at HEAD');
    assert.match(initSource,
      /sessions: S\.sessions, getWsClients: \(\) => \(S\.wss \? S\.wss\.clients : \[\]\), recordSessionDiagnostic: wsOutbound\.recordSessionDiagnostic, terminateSupersededSocket: \(target\) => S\._attributedTerminate\(target, \{ initiator: 'relay-superseded', clientId: target\.clientId, beacon: S\._wsCloseBeacon \}\),/,
      'init/14 threads the three deps on the EXISTING sessions line (a new line would break the split)');
  });
});

// =============================================================================================
// _viewGainId tells a gaining socket its role when another LIVE socket is primary.
// =============================================================================================

describe('role on attach', () => {
  function driveViewGainId({ session, ws }) {
    const sends = [];
    const deps = {
      _subscribeStateSyncClient: () => true,
      _runtimeWorkSnapshotForSession: () => ({ state: 'idle' }),
      _lifecycleVisibilityObserved: new Set(),
      _lifecycleVisibilityGrace: new Map(),
      _cancelGeometryRevokeGrace: () => {},
      replayParkedGeometryClaim: () => {},
      // The REAL production predicate and the REAL dep names the wiring passes (server/init/14.js).
      isSecondaryViewer: realIsSecondaryViewer(),
      notifyViewerRole: (socket, id, role) => { sends.push({ socket, id, role }); },
    };
    const ctx = { ws, getSession: () => session, send: () => {} };
    realViewGainId()(deps)(ctx, 'S');
    return sends;
  }

  test('another OPEN socket is the primary: exactly one secondary role is sent to the gaining socket', () => {
    const primary = fakeBoxWs({ clientId: 'primary-client-0001', socketGeneration: 1, auth: PEER });
    const gainer = fakeBoxWs({ clientId: 'gainer-client-0002', socketGeneration: 2, auth: PEER });
    const session = { id: 'S', type: 'terminal', clients: [primary], _primaryWs: primary };

    const sends = driveViewGainId({ session, ws: gainer });

    assert.equal(sends.length, 1, 'exactly one viewer-role frame');
    assert.deepEqual([sends[0].socket, sends[0].id, sends[0].role], [gainer, 'S', 'secondary']);
    assert.deepEqual(session.clients, [primary, gainer], 'the gaining socket is attached before the decision');
  });

  test('no primary, or the gaining socket is the primary: nothing is sent', () => {
    const gainer = fakeBoxWs({ clientId: 'gainer-client-0002', socketGeneration: 2, auth: PEER });
    assert.deepEqual(driveViewGainId({ session: { id: 'S', clients: [], _primaryWs: null }, ws: gainer }), [],
      'with nobody driving the PTY there is no role to announce');
    assert.deepEqual(driveViewGainId({ session: { id: 'S', clients: [], _primaryWs: gainer }, ws: gainer }), [],
      'a socket that IS the primary is never told it is secondary');

    // A primary that is no longer attached, or no longer open, is not a primary (the production rule).
    const gone = fakeBoxWs({ clientId: 'gone-client-000003', socketGeneration: 3, auth: PEER, readyState: 3 });
    assert.deepEqual(driveViewGainId({ session: { id: 'S', clients: [gone], _primaryWs: gone }, ws: gainer }), [],
      'a CLOSED socket is not a live primary');
  });

  test('the lifecycle dep contract and the init/14 wiring carry both deps', () => {
    const configure = extractFunctionSource(lifecycleSource, 'configure', { kind: 'function' }).text;
    assert.match(configure, /^\s+isSecondaryViewer = \(\) => false,\s*$/m, 'isSecondaryViewer is a declared, defaulted dep');
    assert.match(configure, /^\s+notifyViewerRole = \(\) => \{\},\s*$/m, 'notifyViewerRole is a declared, defaulted dep');
    assert.match(lifecycleSource, /_deps\.isSecondaryViewer\(session, ctx\.ws\)/);
    assert.match(initSource,
      /CTM_STALE_GRID_EMBARGO_ENABLED: S\.CTM_STALE_GRID_EMBARGO_ENABLED, isSecondaryViewer: imageDelivery\._isSecondaryViewer, notifyViewerRole: executeGeometry\._notifyViewerRole,/,
      'init/14 appends them to the pinned CTM_STALE_GRID_EMBARGO_ENABLED line — after the marker, so the source-pin window is untouched');
  });
});

// =============================================================================================
// The regression guard for the reason the split had to be reworked: tools/logical-source.js must keep
// reassembling server.js in SOURCE order. It falls back to its load-order view the moment any
// top-level statement of a split server/ file does not fit its stored line range, and that fallback
// fails every anchor-slicing test in the repo (e.g. tests/pty-resize-guard.test.js).
// =============================================================================================

describe('Rework guard: the split reader still reassembles server.js in source order', () => {
  test('readLogicalSource("packages/ctm/server.js") does not fall back to the load-order view', () => {
    const { readLogicalSource } = require('../../../tools/logical-source.js');
    const chunks = [];
    const originalWrite = process.stderr.write;
    let text = '';
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      text = readLogicalSource('packages/ctm/server.js');
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.ok(text.length > 0, 'the reader produced a program');
    const fallbacks = chunks.filter((line) => line.includes('source order unavailable'));
    assert.deepEqual(fallbacks, [],
      `tools/logical-source.js fell back to the load-order view:\n${fallbacks.join('')}`);
  });
});
