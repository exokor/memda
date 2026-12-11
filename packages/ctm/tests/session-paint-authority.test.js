'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { createSessionPaintAuthority } = require('../lib/session-runtime/paint-authority');
const { createSessionPaintServerAdapter } = require('../lib/session-runtime/paint-server-adapter');
const { deriveAggregateObligations } = require('../lib/session-runtime/aggregate-obligations');

const SESSION_ID = 'session-1';

function connectViewer(registry, sessionId, clientId, socketGeneration = 1) {
  registry.dispatchSync(sessionId, { type: 'viewer-connected', clientId, socketGeneration });
  registry.dispatchSync(sessionId, {
    type: 'viewer-dimensions-observed', clientId, socketGeneration,
    cols: 120, rows: 40, source: 'measured', observedAtMs: 1,
  });
}

function driveActivationToPresented(registry, sessionId, client, {
  ownerGeneration = 1, epoch = 11, receiptToken = 'a'.repeat(32),
} = {}) {
  registry.dispatchSync(sessionId, {
    type: 'geometry-claimed',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    cols: 120,
    rows: 40,
    measurementId: 1,
    layoutEpoch: 1,
    claimedAtMs: 1,
    lastInteractionAtMs: 1,
    forcedConvergenceEpoch: 0,
  });
  registry.dispatchSync(sessionId, {
    type: 'activation-started',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
  });
  registry.dispatchSync(sessionId, {
    type: 'baseline-offered',
    sessionId,
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
    previousHistoryGeneration: 0,
    historyGeneration: 1,
    processGeneration: 7,
    transcriptHwm: 'rows:thread-1:9',
    lineage: 'lineage-1',
    seedId: 'seed-1',
    prefixFp: 'prefix-1',
    cols: 120,
    rowHwm: 900,
    sourceRowHwm: 91,
    disposition: 'seed',
    receiptToken,
  });
  const accepted = registry.dispatchSync(sessionId, {
    type: 'baseline-accepted',
    clientId: client.clientId,
    socketGeneration: client.socketGeneration,
    ownerGeneration,
    epoch,
    receiptToken,
    decision: 'seed',
  });
  assert.equal(accepted.status, 'applied');
  return { ownerGeneration, epoch };
}

function fixture() {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  return { registry, authority };
}

test('a visibility flip increments visibilityGeneration', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);

  const before = registry.snapshot(SESSION_ID).viewers.desktop.visibilityGeneration;
  const receipt = authority.observeVisibility({ sessionId: SESSION_ID, client, visible: true });
  assert.equal(receipt.status, 'applied');
  assert.equal(authority.visible(SESSION_ID, client), true);
  assert.equal(registry.snapshot(SESSION_ID).viewers.desktop.visibilityGeneration, before + 1);

  // no-op: same visibility again does not bump the generation
  const again = authority.observeVisibility({ sessionId: SESSION_ID, client, visible: true });
  assert.equal(again.status, 'noop');
  assert.equal(registry.snapshot(SESSION_ID).viewers.desktop.visibilityGeneration, before + 1);
});

test('a stale socketGeneration is rejected and readers return null', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);

  const stale = { clientId: 'desktop', socketGeneration: 0 };
  const receipt = authority.observeVisibility({ sessionId: SESSION_ID, client: stale, visible: true });
  assert.equal(receipt.status, 'rejected');
  assert.equal(authority.viewer(SESSION_ID, stale), null);
});

test('painted only becomes true after an accepted baseline while visible', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);
  const { ownerGeneration, epoch } = driveActivationToPresented(registry, SESSION_ID, client);

  // Not yet visible: paint-observed is expected to NOOP, not reject, and painted stays false.
  const hiddenPaint = authority.observePainted({
    sessionId: SESSION_ID, client, ownerGeneration, epoch,
  });
  assert.equal(hiddenPaint.status, 'noop');
  assert.equal(authority.painted(SESSION_ID, client), false);

  authority.observeVisibility({ sessionId: SESSION_ID, client, visible: true });
  const visiblePaint = authority.observePainted({
    sessionId: SESSION_ID, client, ownerGeneration, epoch,
  });
  assert.equal(visiblePaint.status, 'applied');
  assert.equal(authority.painted(SESSION_ID, client), true);
  assert.equal(authority.phase(SESSION_ID, client), 'ready');

  const obligations = deriveAggregateObligations(registry.snapshot(SESSION_ID));
  const cover = obligations.find(row => row.type === 'set-cover' && row.clientId === 'desktop');
  assert.equal(cover.desired, 'none');
});

test('a hidden viewer paint-observed is a noop, never a rejection', () => {
  const { registry, authority } = fixture();
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, SESSION_ID, client.clientId, client.socketGeneration);
  const { ownerGeneration, epoch } = driveActivationToPresented(registry, SESSION_ID, client);

  const receipt = authority.observePainted({ sessionId: SESSION_ID, client, ownerGeneration, epoch });
  assert.equal(receipt.status, 'noop');
  assert.notEqual(receipt.status, 'rejected');
});

test('a disconnected/unknown viewer paint-observed is rejected, never throws', () => {
  const { authority } = fixture();
  const client = { clientId: 'ghost', socketGeneration: 1 };
  assert.doesNotThrow(() => {
    const receipt = authority.observePainted({
      sessionId: SESSION_ID, client, ownerGeneration: 1, epoch: 1,
    });
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.violations[0].code, 'unknown-viewer');
  });
});

test('adapter applyVisibleSet diffs the mirror and dispatches one event per change', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const diagnostics = [];
  const adapter = createSessionPaintServerAdapter({
    authority,
    getSession: () => null,
    geometryLease: () => null,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, 's1', client.clientId, client.socketGeneration);
  connectViewer(registry, 's2', client.clientId, client.socketGeneration);
  connectViewer(registry, 's3', client.clientId, client.socketGeneration);
  const ws = client;

  const first = adapter.applyVisibleSet(ws, new Set(['s1', 's2']));
  assert.deepEqual(first.added.sort(), ['s1', 's2']);
  assert.deepEqual(first.removed, []);
  assert.deepEqual(first.rejected, []);
  assert.deepEqual([...ws.viewing].sort(), ['s1', 's2']);
  assert.equal(authority.status().visibilityChanges, 2);

  // second identical call dispatches nothing
  const second = adapter.applyVisibleSet(ws, new Set(['s1', 's2']));
  assert.deepEqual(second.added, []);
  assert.deepEqual(second.removed, []);
  assert.equal(authority.status().visibilityChanges, 2);

  const third = adapter.applyVisibleSet(ws, new Set(['s2', 's3']));
  assert.deepEqual(third.added, ['s3']);
  assert.deepEqual(third.removed, ['s1']);
  assert.deepEqual([...ws.viewing].sort(), ['s2', 's3']);
  assert.equal(authority.status().visibilityChanges, 4);
});

test('adapter initVisible seeds an empty mirror without dispatching', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const ws = { clientId: 'desktop', socketGeneration: 1 };
  adapter.initVisible(ws);
  assert.deepEqual([...ws.viewing], []);
  assert.equal(authority.status().observations, 0);
});

test('adapter observePainted on a disconnected viewer records a diagnostic and never throws', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const diagnostics = [];
  const adapter = createSessionPaintServerAdapter({
    authority,
    getSession: () => null,
    geometryLease: () => null,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  const ws = { clientId: 'ghost', socketGeneration: 1 };
  const record = { sessionId: SESSION_ID, activationEpoch: 1, geometryFence: { ownerGeneration: 1 } };
  assert.doesNotThrow(() => {
    const receipt = adapter.observePainted(ws, record);
    assert.equal(receipt.status, 'rejected');
  });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0][0], SESSION_ID);
  assert.equal(diagnostics[0][1], 'terminal-paint-authority-rejected');
  assert.equal(diagnostics[0][2].violation, 'unknown-viewer');
});

// Finding 1: a viewer the aggregate no
// longer has connected already reads 'hidden' -- the reducer forces this the moment
// viewer-disconnected lands -- so a removal dispatch for it is not a real divergence, it
// is a guaranteed rejection on every normal socket close and every reconnect-manifest
// narrowing (both detach the retiring session(s) BEFORE calling applyVisibleSet/clearVisible).

test('Finding 1a: clearVisible after a disconnect dispatches nothing and never rejects', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const diagnostics = [];
  const adapter = createSessionPaintServerAdapter({
    authority,
    getSession: () => null,
    geometryLease: () => null,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, 's1', client.clientId, client.socketGeneration);
  const ws = client;
  adapter.applyVisibleSet(ws, new Set(['s1']));
  assert.equal(authority.status().rejected, 0);

  // server.js's disconnect handler runs _notifyStateSyncClientDetached (which dispatches
  // viewer-disconnected) BEFORE calling clearVisible -- reproduce that ordering.
  registry.dispatchSync('s1', {
    type: 'viewer-disconnected', clientId: client.clientId, socketGeneration: client.socketGeneration,
  });
  const rejectedBefore = authority.status().rejected;
  const visibilityChangesBefore = authority.status().visibilityChanges;

  adapter.clearVisible(ws);

  assert.equal(authority.status().rejected, rejectedBefore, 'clearVisible must not dispatch, so nothing can reject');
  assert.equal(authority.status().visibilityChanges, visibilityChangesBefore);
  assert.deepEqual([...ws.viewing], []);
  assert.equal(diagnostics.length, 0);
});

// Carried from Task 4 review: clearVisible/initVisible reset ws.viewing but used to
// leave ws._declaredViewingSessions (the declared-set mirror, read by reapplyForAttach)
// untouched. A ws object reused across a reconnect (or a socket that never actually declared
// visibility again after clearVisible) could then have reapplyForAttach re-project a session
// the CURRENT connection never declared, purely because a PRIOR connection on the same object
// once had.
test('clearVisible resets the declared-visible mirror so reapplyForAttach cannot resurrect a stale declaration', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, 's1', client.clientId, client.socketGeneration);
  adapter.applyVisibleSet(client, new Set(['s1']));
  assert.equal(client._declaredViewingSessions.has('s1'), true);

  registry.dispatchSync('s1', {
    type: 'viewer-disconnected', clientId: client.clientId, socketGeneration: client.socketGeneration,
  });
  adapter.clearVisible(client);
  assert.deepEqual([...client._declaredViewingSessions], [], 'clearVisible must also wipe the declared-set mirror');

  // Same ws object reconnects but the client never re-declares s1 visible this time.
  registry.dispatchSync('s1', {
    type: 'viewer-connected', clientId: client.clientId, socketGeneration: client.socketGeneration,
  });
  const receipt = adapter.reapplyForAttach(client, 's1');
  assert.equal(receipt.status, 'noop', 'a wiped declared-set mirror must not let reapplyForAttach resurrect the stale s1 declaration');
});

test('initVisible resets the declared-visible mirror on socket construction', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const ws = { clientId: 'desktop', socketGeneration: 1, _declaredViewingSessions: new Set(['stale']) };
  adapter.initVisible(ws);
  assert.deepEqual([...ws._declaredViewingSessions], [], 'initVisible must not carry a stale declared-set forward onto a fresh socket');
});

test('Finding 1a: initVisible is mirror-only and never dispatches', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const ws = { clientId: 'desktop', socketGeneration: 1 };
  const before = authority.status();
  adapter.initVisible(ws);
  assert.deepEqual([...ws.viewing], []);
  assert.deepEqual(authority.status(), before);
});

test('Finding 1b: reconnect-manifest narrowing skips the already-detached viewer and only dispatches for the newly desired session', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, 'a', client.clientId, client.socketGeneration);
  connectViewer(registry, 'b', client.clientId, client.socketGeneration);
  const ws = client;

  adapter.applyVisibleSet(ws, new Set(['a']));
  assert.equal(authority.visible('a', client), true);
  assert.equal(authority.visible('b', client), false);

  // handleTerminalReconnectManifest's prior loop detaches every session no longer
  // desired -- dispatching viewer-disconnected -- BEFORE calling applyVisibleSet with the
  // narrowed set. Reproduce that ordering exactly.
  registry.dispatchSync('a', {
    type: 'viewer-disconnected', clientId: client.clientId, socketGeneration: client.socketGeneration,
  });

  const result = adapter.applyVisibleSet(ws, new Set(['b']));
  assert.equal(result.skippedRetired, 1, 'no dispatch attempted for the already-detached A');
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.added, ['b']);
  assert.equal(authority.visible('b', client), true);
  assert.deepEqual([...ws.viewing], ['b']);
});

// applyVisibleSet must record a diagnostic for every rejected
// dispatch, in both directions, the same way observePainted already does.

test('Finding 2: a rejected addition dispatch is recorded as a bounded diagnostic', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const diagnostics = [];
  const adapter = createSessionPaintServerAdapter({
    authority,
    getSession: () => null,
    geometryLease: () => null,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  const ws = { clientId: 'ghost', socketGeneration: 1 };

  const result = adapter.applyVisibleSet(ws, new Set(['s1']));

  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].sessionId, 's1');
  assert.equal(result.rejected[0].receipt.violations[0].code, 'unknown-viewer');
  // `diagnostics` also receives the viewing-mirror-divergence row for the same dropped
  // declared ID (this test's ws has no aggregate viewer row), so count by event. The capture is
  // `(...args) => diagnostics.push(args)`, i.e. [sessionId, event, details] -- index 1 is the name.
  const rejectedRows = diagnostics.filter((d) => d[1] === 'terminal-paint-authority-rejected');
  assert.equal(rejectedRows.length, 1);
  assert.equal(rejectedRows[0][0], 's1');
  assert.deepEqual(rejectedRows[0][2], { violation: 'unknown-viewer', kind: 'visibility', visible: true });
});

// Permanent cutover: the aggregate transition happens first and the compatibility mirror is
// rebuilt from accepted aggregate projection. A rejected/throwing transition must never make
// the legacy mirror claim visibility the authority did not accept.

test('permanent paint authority refuses a mirror-only visibility addition when dispatch throws', () => {
  const diagnostics = [];
  const authority = {
    observeVisibility: () => { throw new Error('boom'); },
    observePainted: () => ({ status: 'noop' }),
    viewer: () => ({ connected: true, visibility: 'hidden' }),
    status: () => ({}),
  };
  const adapter = createSessionPaintServerAdapter({
    authority,
    getSession: () => null,
    geometryLease: () => null,
    recordDiagnostic: (...args) => diagnostics.push(args),
  });
  const ws = { clientId: 'desktop', socketGeneration: 1 };

  let result;
  assert.doesNotThrow(() => { result = adapter.applyVisibleSet(ws, new Set(['s1'])); });

  assert.deepEqual([...ws.viewing], [], 'the mirror must stay at aggregate hidden truth');
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].receipt.violations[0].code, 'dispatch-threw');
  // As above: the same dropped declared ID also yields a viewing-mirror-divergence row, so filter
  // by event ([sessionId, event, details] -- index 1 is the name).
  const rejectedRows = diagnostics.filter((d) => d[1] === 'terminal-paint-authority-rejected');
  assert.equal(rejectedRows.length, 1);
  assert.equal(rejectedRows[0][2].violation, 'dispatch-threw');
});

test('permanent paint authority retains aggregate-visible mirror state when removal dispatch throws', () => {
  const authority = {
    observeVisibility: () => { throw new Error('boom'); },
    observePainted: () => ({ status: 'noop' }),
    viewer: () => ({ connected: true, visibility: 'visible' }),
    status: () => ({}),
  };
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const ws = { clientId: 'desktop', socketGeneration: 1, viewing: new Set(['s1']) };

  const result = adapter.applyVisibleSet(ws, new Set());

  assert.equal(result.rejected.length, 1);
  assert.deepEqual([...ws.viewing], ['s1'], 'the mirror must retain aggregate visible truth');
});

// A `set-visible` that arrives before `subscribe` cannot dispatch
// viewer-visibility-changed (the aggregate has no viewer row yet -- unknown-viewer), so
// the mirror stays empty forever even after the viewer later subscribes, and `painted`
// never becomes true because paint-observed no-ops while hidden. reapplyForAttach is the
// choke-point fix: called right after a successful subscribe, it re-projects the client's
// last DECLARED visible set onto the now-connected viewer.
test('reapplyForAttach re-projects a set-visible that arrived before subscribe', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  const ws = client;

  // set-visible arrives first: the viewer is not connected yet, so the dispatch is
  // rejected (unknown-viewer) and the mirror stays empty.
  const early = adapter.applyVisibleSet(ws, new Set(['s']));
  assert.equal(early.rejected.length, 1);
  assert.equal(early.rejected[0].receipt.violations[0].code, 'unknown-viewer');
  assert.deepEqual([...ws.viewing], []);
  assert.equal(authority.viewer('s', ws), null);

  // subscribe lands afterward: the server's choke point calls reapplyForAttach right
  // after the successful subscribe.
  connectViewer(registry, 's', client.clientId, client.socketGeneration);
  const receipt = adapter.reapplyForAttach(ws, 's');

  assert.notEqual(receipt.status, 'rejected');
  assert.equal(authority.viewer('s', ws).visibility, 'visible');
  assert.deepEqual([...ws.viewing], ['s']);
});

test('reapplyForAttach is a noop when the client never declared that session visible', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, 's', client.clientId, client.socketGeneration);

  const receipt = adapter.reapplyForAttach(client, 's');
  assert.notEqual(receipt.status, 'rejected');
  assert.equal(authority.viewer('s', client).visibility, 'hidden');
  assert.deepEqual([...(client.viewing || [])], []);
});

test('reapplyForAttach does not re-dispatch a viewer that is already visible', () => {
  const registry = createSessionRuntimeRegistry();
  const authority = createSessionPaintAuthority({ registry });
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const client = { clientId: 'desktop', socketGeneration: 1 };
  connectViewer(registry, 's', client.clientId, client.socketGeneration);
  adapter.applyVisibleSet(client, new Set(['s']));
  assert.equal(authority.status().visibilityChanges, 1);

  const receipt = adapter.reapplyForAttach(client, 's');
  assert.notEqual(receipt.status, 'rejected');
  assert.equal(authority.status().visibilityChanges, 1, 'already-visible viewer must not be re-dispatched');
});

test('Finding 3: observePainted never throws even when the authority dispatch throws', () => {
  const authority = {
    observeVisibility: () => ({ status: 'noop' }),
    observePainted: () => { throw new Error('boom'); },
    viewer: () => null,
    status: () => ({}),
  };
  const adapter = createSessionPaintServerAdapter({
    authority, getSession: () => null, geometryLease: () => null,
  });
  const ws = { clientId: 'desktop', socketGeneration: 1 };

  let receipt;
  assert.doesNotThrow(() => {
    receipt = adapter.observePainted(ws, { sessionId: SESSION_ID, activationEpoch: 1 });
  });
  assert.equal(receipt.status, 'rejected');
  assert.equal(receipt.violations[0].code, 'dispatch-threw');
});

// These pin the SLO owner -- lib/typing-interaction-trace.js's getWindowSummary() feeding
// lib/golden-signals.js's computeGoldenSignals() -- as pure functions. Repurposed into
// this file alongside the other session-runtime paint-authority tests.
const { createTypingInteractionTraceStore } = require('../lib/typing-interaction-trace');
const { computeGoldenSignals, TYPING_SLO_P95_MS, TYPING_SLO_MIN_COUNT, TYPING_SLO_WINDOW_MS } = require('../lib/golden-signals');

// Drives `count` closed (painted) interactions into the store, each with keystroke-to-paint
// latency `ktpMs`, spaced 1ms apart starting at `startAt` on the injected clock.
function driveClosedInteractions(store, count, ktpMs, startAt = 1000) {
  for (let i = 0; i < count; i += 1) {
    const at = startAt + i;
    const id = store.begin({ sessionId: 's1', inputSeq: i, clientId: 'c1', socketGeneration: 1, at });
    store.note({ interactionId: id, stage: 'painted', at: at + ktpMs });
  }
}

test('getWindowSummary reports count/p95Ms/unpainted/gateTop over painted interactions in the window', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 64, ttlMs: 600_000 });
  driveClosedInteractions(store, 20, 400, now);
  now += 20;
  const summary = store.getWindowSummary(TYPING_SLO_WINDOW_MS);
  assert.equal(summary.count, 20);
  assert.equal(summary.p95Ms, 400);
  assert.equal(summary.unpainted, 0);
  assert.equal(summary.gateTop, '');
});

test('an interaction outside the window is excluded from the summary', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 64, ttlMs: 600_000 });
  driveClosedInteractions(store, 5, 50, now);
  now += TYPING_SLO_WINDOW_MS + 1000; // slide the clock past the window entirely
  const summary = store.getWindowSummary(TYPING_SLO_WINDOW_MS);
  assert.equal(summary.count, 0);
  assert.equal(summary.p95Ms, 0);
});

test('20 interactions at p95 400ms => golden-signals typing state breach, ok:false', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 64, ttlMs: 600_000 });
  driveClosedInteractions(store, 20, 400, now);
  now += 20;
  const summary = store.getWindowSummary(TYPING_SLO_WINDOW_MS);
  assert.equal(summary.count, 20, 'precondition: 20 samples, at least TYPING_SLO_MIN_COUNT');
  assert.ok(summary.count >= TYPING_SLO_MIN_COUNT);
  assert.ok(summary.p95Ms > TYPING_SLO_P95_MS);

  const { golden_signals: goldenSignals } = computeGoldenSignals({
    typingCount: summary.count, typingP95Ms: summary.p95Ms,
    typingUnpainted: summary.unpainted, typingGateTop: summary.gateTop,
  });
  assert.deepEqual(goldenSignals.typing, { state: 'breach', p95Ms: 400, unpainted: 0, gateTop: '', breachedOn: 'p95' });
});

test('19 interactions (below TYPING_SLO_MIN_COUNT) => golden-signals typing state insufficient', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 64, ttlMs: 600_000 });
  driveClosedInteractions(store, 19, 400, now);
  now += 20;
  const summary = store.getWindowSummary(TYPING_SLO_WINDOW_MS);
  assert.equal(summary.count, 19);
  assert.ok(summary.count < TYPING_SLO_MIN_COUNT);

  const { golden_signals: goldenSignals } = computeGoldenSignals({
    typingCount: summary.count, typingP95Ms: summary.p95Ms,
    typingUnpainted: summary.unpainted, typingGateTop: summary.gateTop,
  });
  assert.equal(goldenSignals.typing.state, 'insufficient');
});

test('20 interactions at p95 100ms => golden-signals typing state ok', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 64, ttlMs: 600_000 });
  driveClosedInteractions(store, 20, 100, now);
  now += 20;
  const summary = store.getWindowSummary(TYPING_SLO_WINDOW_MS);
  assert.equal(summary.count, 20);
  assert.ok(summary.p95Ms <= TYPING_SLO_P95_MS);

  const { golden_signals: goldenSignals } = computeGoldenSignals({
    typingCount: summary.count, typingP95Ms: summary.p95Ms,
    typingUnpainted: summary.unpainted, typingGateTop: summary.gateTop,
  });
  assert.deepEqual(goldenSignals.typing, { state: 'ok', p95Ms: 100, unpainted: 0, gateTop: '', breachedOn: '' });
});

test('an unpainted (TTL-expired) interaction counts toward unpainted, not count/p95Ms', () => {
  let now = 1000;
  const store = createTypingInteractionTraceStore({ now: () => now, limit: 64, ttlMs: 5_000 });
  driveClosedInteractions(store, 20, 100, now);
  now += 20;
  // Begin one more interaction that never paints, then push the clock past its TTL so prune()
  // (called from getWindowSummary via snapshot-adjacent paths -- here directly via begin()'s own
  // prune call on the NEXT begin) captures it as expired.
  store.begin({ sessionId: 's1', inputSeq: 999, clientId: 'c1', socketGeneration: 1, at: now });
  now += 6_000; // past the 5s ttlMs
  store.begin({ sessionId: 's1', inputSeq: 1000, clientId: 'c1', socketGeneration: 1, at: now }); // triggers prune()

  const summary = store.getWindowSummary(TYPING_SLO_WINDOW_MS);
  assert.equal(summary.count, 20, 'the unpainted interaction must not be counted as a closed sample');
  assert.equal(summary.unpainted, 1);
});
