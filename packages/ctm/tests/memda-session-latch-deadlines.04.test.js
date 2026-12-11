'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function loadClient(options = {}) {
  const registryCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-request-registry.js'), 'utf8');
  const controllerCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-history-operation-controller.js'), 'utf8');
  const runtimeHelpersCode = fs.readFileSync(path.join(__dirname, '../public/js/memda-session-runtime-helpers.js'), 'utf8');
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null };
  const sent = [];
  const timers = new Map();
  const takenTimers = new Set();
  let nextTimerId = 1;
  const sandbox = {
    window: {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener(type, handler) { listeners.set(type, handler); },
      confirm: () => true,
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: options.httpFallback !== false,
      CTMPromptOutbox: options.outbox || null,
    },
    document: {
      visibilityState: 'visible',
      addEventListener(type, handler) { listeners.set(type, handler); },
      getElementById(id) { return options.getElementById ? options.getElementById(id) : null; },
    },
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: options.fetch || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    send(message) { sent.push(message); return options.sendResult; },
    toast: options.toast || (() => {}),
    state,
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console: { ...console, warn: options.warn || (() => {}) },
  };
  const listeners = new Map();
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  // Per-VM fake clock, always installed on this sandbox. An explicit
  // `options.now` provider drives it (each advancing-clock test passes one and
  // advances it by hand); without one the VM realm gets a single fixed synthetic
  // epoch. The default has to be deterministic too, not just the injected path:
  // production setHistoryRepairState reads Date.now() twice — once to stamp
  // `_historyRepairStateSince` and once to compute the remaining escalation
  // delay — so a real VM Date arms `10000 - (real elapsed ms)` instead of the
  // exact 10000ms this file's deadline assertions search for. Only this
  // sandbox's `Date` is replaced; constructors, `new Date()`, and string
  // parsing all keep their native behaviour.
  const clockNow = typeof options.now === 'function' ? options.now : () => 1_700_000_000_000;
  class FixtureDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clockNow()]));
    }
    static now() { return clockNow(); }
  }
  sandbox.Date = FixtureDate;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return {
    api: sandbox.window.MemdaSession,
    window: sandbox.window,
    state,
    sent,
    listeners,
    document: sandbox.document,
    timerEntries(delay) {
      return Array.from(timers.entries())
        .filter(([, timer]) => delay == null || timer.delay === delay)
        .map(([handle, timer]) => ({ handle, callback: timer.callback, delay: timer.delay }));
    },
    // Hands back the next genuinely registered timer for `delay` that this test
    // has not taken yet, so a positive control can walk a re-armed family one
    // arm at a time even though every arm keeps its own map entry.
    takeTimer(delay) {
      const entry = Array.from(timers.entries())
        .find(([handle, timer]) => (delay == null || timer.delay === delay) && !takenTimers.has(handle));
      assert.ok(entry, `expected an untaken ${delay}ms request deadline`);
      takenTimers.add(entry[0]);
      return { handle: entry[0], callback: entry[1].callback, delay: entry[1].delay };
    },
    // The platform delivers this timer: the entry leaves the fixture's map the
    // way a real firing removes it, then the production callback runs.
    fireTimer(entry) {
      assert.ok(entry && typeof entry.callback === 'function', 'a captured timer callback is required');
      timers.delete(entry.handle);
      entry.callback();
    },
    // Direct callback-admission stress: runs a captured production callback
    // while bypassing the platform delivery step and the fixture's map. This
    // does NOT claim the platform can be escaped — WHATWG HTML timers steps
    // 9.2/9.3 abort a cleared (or reused-id) timer before its callback runs —
    // it asks what the callback itself does once its originating owner/slot no
    // longer matches, which is the state a cancelled/replaced/reused slot
    // leaves behind.
    invokeTimer(entry) {
      assert.ok(entry && typeof entry.callback === 'function', 'a captured timer callback is required');
      entry.callback();
    },
    hasTimer(delay) {
      return Array.from(timers.values()).some((timer) => timer.delay === delay);
    },
    timerCount(delay) {
      return Array.from(timers.values()).filter((timer) => delay == null || timer.delay === delay).length;
    },
    fireDeadline(delay) {
      const entry = Array.from(timers.entries()).find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `expected a ${delay}ms request deadline`);
      timers.delete(entry[0]);
      entry[1].callback();
    },
  };
}
function seededClient() {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-deadline-session';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  return { ...client, id, ws: client.api.getState(id) };
}
function heldHistoryPromise() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
function seedOwnedHistory(client, id, rowId) {
  client.api.requestHistory(id, 'ownership-seed', { force: true, watermark: false });
  client.api.handleHistory({
    type: 'memda-history', id,
    historyRequestId: client.api.getState(id).historyRequestId,
    messages: [{ role: 'user', content: 'current rows', historyRowUuid: rowId }],
    total: 1,
    projection: {
      valid: true, epoch: 7, orderingEpoch: 3, status: 'healthy',
      diagnostics: { anchors: { newest: rowId }, warnings: [] },
    },
    importProgress: { state: 'importing', ingestedBytes: 200, totalBytes: 1000 },
  });
}
function ownedHistorySnapshot(client, id) {
  const session = client.state.sessions.get(id);
  const ws = session.memdaState;
  return JSON.parse(JSON.stringify({
    messages: ws.messages,
    durableRows: ws._durableHistoryRows,
    lifecycle: ws.historyLifecycle,
    status: ws.historyStatus,
    error: ws.historyError,
    degraded: ws._historyDegraded,
    degradedReason: ws.historyDegradedReason,
    confirmedEmpty: ws.historyConfirmedEmpty,
    requestId: ws.historyRequestId,
    requestPending: ws._historyRequestPending,
    cursorRecoveryPending: ws._historyCursorRecoveryPending,
    reprojectPending: ws._historyReprojectPending,
    lifecycleIndicator: ws._historyLifecycleIndicator,
    sessionLoading: session._memdaHistoryLoading,
    sessionLoaded: session._memdaHistoryLoaded,
    projectionEpoch: ws._historyProjectionEpoch,
    orderingEpoch: ws._historyOrderingEpoch,
    projectionStatus: ws._historyProjectionStatus,
    projectionDiagnostics: ws._historyProjectionDiagnostics,
    failures: ws._historyFallbackFailures,
    attemptKey: ws._historyFallbackAttemptKey,
    autoRetryAttempts: ws._historyAutoRetryAttempts,
    controller: ws.historyOperationController.diagnostics(),
    timerCount: client.timerCount(),
    sentCount: client.sent.length,
  }));
}
function supersededHttpFallbackFixture() {
  const heldFetch = heldHistoryPromise();
  let fallbackUrl;
  const options = {
    sendResult: true,
    fetch: (url) => {
      if (!String(url).startsWith('/api/session/messages?')) {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      fallbackUrl = new URL(String(url), 'http://ctm.test');
      return heldFetch.promise;
    },
  };
  const client = loadClient(options);
  const id = 'memda-http-owned-cycle';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  seedOwnedHistory(client, id, 'current-owned-row');
  options.sendResult = false;
  assert.equal(client.api.requestHistory(id, 'held-http', { force: true, watermark: false }), false);
  const ws = client.api.getState(id);
  const controller = ws.historyOperationController;
  const fallbackId = Number(fallbackUrl.searchParams.get('historyRequestId'));
  assert.equal(controller.operation(fallbackId).transport, 'http');
  assert.equal(controller.operation(fallbackId).status, 'pending');
  assert.equal(ws._historyFallbackInFlight, true);
  const supersede = () => {
    options.sendResult = true;
    assert.equal(client.api.requestHistory(id, 'newer-owner', { force: true, watermark: false }), true);
    const newer = client.sent.filter((message) => message.type === 'memda-history-request').at(-1);
    assert.equal(controller.operation(fallbackId).status, 'superseded');
    assert.equal(controller.operation(newer.historyRequestId).status, 'pending');
    return newer;
  };
  return { client, id, ws, controller, fallbackId, heldFetch, supersede };
}
// ---------------------------------------------------------------------------
// Phase A regressions (D4/D6/H2 history-continuation boundary). Contract under
// test: a callback that runs after it has lost its originating owner or its
// exact slot must be inert, while a genuinely retained owner — the attached
// session state, or a refreshed presentation shell that keeps the same
// ws/controller — keeps its exact deadline authority.
//
// How each arm reaches that state matters. Positive controls use the platform
// delivery path (`fireTimer`). Negatives use `invokeTimer`, a deliberate direct
// callback-admission stress: the platform's own timer steps (WHATWG HTML
// timers 9.2/9.3) abort a cleared or reused-id timer before its callback, so
// the negatives do not claim native cancellation can be escaped — they assert
// what the callback itself does when its owner/slot no longer matches. That
// state is real today: `disposeSession` cancels only controller-owned
// deadlines, not the generic wsRequest repair timer, and session replacement
// leaves the old owner's repair deadline armed.
//
// Production is deliberately untouched in this phase; these four timer families
// are the intended RED.
// ---------------------------------------------------------------------------

function historyRequests(client) {
  return client.sent.filter((message) => message.type === 'memda-history-request');
}
// A stale callback must emit nothing at all: no history request and no diag or
// telemetry frame alongside it.
function sendEffects(client) {
  return { total: client.sent.length, historyRequests: historyRequests(client).length };
}
function timerHandles(client) {
  return client.timerEntries().map((entry) => `${entry.handle}:${entry.delay}`);
}
// Everything a stale callback must leave alone on the *current* owner of a
// session id: its flags, error, history rows, registries, sends and timers.
function ownerEffects(client, id) {
  const session = client.state.sessions.get(id);
  const ws = session && session.memdaState;
  if (!ws) return { present: false };
  return JSON.parse(JSON.stringify({
    present: true,
    historyStatus: String(ws.historyStatus || ''),
    sessionLoading: session._memdaHistoryLoading === true,
    sessionLoaded: session._memdaHistoryLoaded === true,
    degraded: ws._historyDegraded === true,
    degradedReason: String(ws.historyDegradedReason || ''),
    autoRetryAttempts: Number(ws._historyAutoRetryAttempts || 0),
    autoRetryTimer: Number(ws._historyAutoRetryTimer || 0),
    floorRetryCount: Number(ws._historyFloorRetryCount || 0),
    floorRetryTimer: Number(ws._historyFloorRetryTimer || 0),
    floorRetryGeneration: Number(ws._historyFloorRetryGeneration || 0),
    reprojectPending: ws._historyReprojectPending === true,
    reprojectRequestId: Number(ws._historyReprojectRequestId || 0),
    repairState: String(ws.historyRepairState || ''),
    repairWarning: String(ws.historyRepairWarning || ''),
    repairTimer: Number(ws._historyRepairTimer || 0),
    repairEscalated: ws._historyRepairEscalated === true,
    historyView: String(ws.historyView || ''),
    integrityError: String(ws.historyIntegrityError || ''),
    messages: Array.isArray(ws.messages) ? ws.messages.length : -1,
    durableRows: Array.isArray(ws._durableHistoryRows) ? ws._durableHistoryRows.length : -1,
    watermark: Number(ws._durableHistoryWatermark || 0),
    repairOps: ws._historyRepairRegistry
      ? Array.from(ws._historyRepairRegistry.requestsById.values()).map((op) => `${op.requestId}:${op.status}`)
      : [],
    repairActive: ws._historyRepairRegistry ? Number(ws._historyRepairRegistry.activeRequestId || 0) : 0,
    controllerPending: ws.historyOperationController
      ? ws.historyOperationController.diagnostics().pendingCount : null,
    sends: client.sent.length,
    historyRequests: historyRequests(client).length,
    timers: client.timerEntries().map((entry) => `${entry.handle}:${entry.delay}`),
  }));
}
// Family 1 — the generic wsRequest-owned repair deadline (30_000ms).
function armRepairOwner(client, id, reason) {
  const ws = client.api.getState(id);
  ws.id = id;
  assert.equal(client.api._requestHistoryReprojectionForTest(ws, reason), true);
  const operation = ws._historyRepairRegistry.requestsById.get(ws._historyReprojectRequestId);
  const entry = ws._requestDeadlines[operation.deadlineKey];
  assert.ok(entry, 'the repair request registered its exact deadline entry');
  assert.equal(entry.requestId, operation.requestId);
  return { ws, operation, entry };
}
// ---------------------------------------------------------------------------
// Final design-review controls. Terminal retirement must keep the USEFUL
// cancellation diagnostics a current owner emits, must stay silent for an owner
// that was detached by replacement, and must finish every later cleanup group
// when an earlier published-controller adapter faults. None of these claims is
// about native timer cancellation.
// ---------------------------------------------------------------------------

function historyProtocolEntries(client) {
  const events = client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS;
  return Array.isArray(events) ? events.slice() : [];
}
function historyProtocolFrames(client) {
  return client.sent.filter((message) => message.type === 'client-diag'
    && message.event === 'memda-history-protocol');
}
// ---------------------------------------------------------------------------
// Private-root owner retirement (this composition is still proposed, so these are the
// causal qualification cases and not a claim
// that the composition has landed). The real exported root factory is composed
// with an optional `disposeSessionHistory(id)` adapter ahead of the existing
// surface/map/reset pass. Only the exported `retireRootResources()` is invoked:
// the factory has no network or storage effect at construction, and no
// prepare/fetch/prepared-bootstrap/logout, auth, cookie or storage path runs
// here. These cases qualify direct resource composition, never native timer
// cancellation, BFCache, cryptographic auth or an actual logout.
// ---------------------------------------------------------------------------

const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const PrivateStateScope = require('../public/js/private-state-scope');
// Real root runtime over the Memda fixture's own `state` object. The history
// adapter is exactly the production composition
// (`window.MemdaSession?.disposeSession?.(id, 'private-root-retired')`) bound to
// the real Memda client under test. `observeSurface` may RECORD — never assert —
// what the surface adapter sees inside the root's caught boundary; a throw from
// it is a genuine surface-adapter fault.
function rootOwnerRetirement(client, options = {}) {
  const historyKeys = [];
  const surfaceSeen = [];
  const retirementReports = [];
  const rootResources = { state: client.state };
  if (!options.omitHistoryAdapter) {
    rootResources.disposeSessionHistory = (id) => {
      historyKeys.push(id);
      return client.api.disposeSession(id, 'private-root-retired');
    };
  }
  rootResources.disposeSessionClientSurface = (session) => {
    surfaceSeen.push(session);
    if (typeof options.observeSurface === 'function') options.observeSurface(session);
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: client.window,
    scopeApi: PrivateStateScope,
    rootResources,
    onRetirementErrors: (errors) => { retirementReports.push(errors); },
  });
  return { runtime, rootResources, historyKeys, surfaceSeen, retirementReports };
}
// What the surface adapter actually observes for one fixture owner: the exact
// published Map entry and the real controller/timer/repair state at that instant.
// Pure observation — the result is asserted only after the root pass returns.
function observeOwnerAtSurface(client, id, owner) {
  return {
    sameFacade: client.state.sessions.get(id) === owner.session,
    mapStillOwnsKey: client.state.sessions.has(id),
    controllerDisposed: owner.ws.historyOperationController.diagnostics().disposed === true,
    timerRegistered: client.timerEntries().some((entry) => entry.handle === owner.timerHandle),
    repairStatus: owner.operation ? owner.operation.status : null,
    repairSlotArmed: owner.operation
      ? owner.ws._requestDeadlines[owner.operation.deadlineKey] !== undefined
      : null,
  };
}
// The shared post-pass obligations for a single private owner: the retired
// controller/timer, the one external close, the map/navigation reset and the
// clean reporter. Only observations the surface callback recorded are read here —
// nothing asserts inside the root's caught boundary.
function assertPrivateRootOwnerRetired(client, fixture, owner) {
  const { observations, closes } = owner;
  assert.equal(observations.length, 1, 'the surface adapter ran exactly once for the one private owner');
  assert.equal(observations[0].sameFacade, true, 'the surface adapter saw the exact published facade');
  assert.equal(observations[0].mapStillOwnsKey, true, 'the surface adapter ran before the root cleared its map');
  assert.equal(observations[0].controllerDisposed, true, 'the surface adapter saw an already-retired controller');
  assert.equal(observations[0].timerRegistered, false, 'the surface adapter saw the family timer already released');
  assert.equal(owner.ws.historyOperationController.diagnostics().disposed, true, 'the real controller is retired');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === owner.timerHandle),
    false,
    'the genuine family timer is cleared',
  );
  assert.equal(closes.count, 1, 'the published external client closed exactly once');
  assert.equal(client.state.sessions.size, 0, 'the root clears the private session map');
  assert.deepEqual(client.state.tabOrder, [], 'the root resets its navigation order');
  assert.equal(client.state.activeTab, '', 'the root resets the active tab');
  assert.equal(client.state.reviewingSessionId, null);
  assert.equal(client.state.splitRoot, null);
  assert.equal(client.state._reconnecting, false);
  assert.deepEqual(fixture.retirementReports, [], 'a clean retirement reports no errors');
}
// Preservation control (may already pass on the baseline): a current owner still
// reports its own cancellation once, in both the bounded in-page event array and
// the sent client-diag frame, without dispatching any history work.
test('disposing a session preserves current-owner cancellation diagnostics', () => {
  const client = seededClient();
  const id = client.id;
  const reason = 'owner-cancellation-diagnostics';
  assert.equal(client.api.requestHistory(id, 'owner-cancel-diagnostics', { force: true }), true);
  const ws = client.ws;
  const controller = ws.historyOperationController;
  const requestId = ws.historyRequestId;
  assert.equal(controller.operation(requestId).status, 'pending', 'a genuine normal operation is pending');
  assert.equal(client.timerCount(15_000), 1, 'the normal operation owns its genuine 15s deadline');
  const cancelledBefore = controller.diagnostics().counters.cancelled;
  const entriesBefore = historyProtocolEntries(client).length;
  const framesBefore = historyProtocolFrames(client).length;
  const historyRequestsBefore = historyRequests(client).length;
  const reprojectSendsBefore = client.sent
    .filter((message) => message.type === 'memda-history-reproject').length;

  assert.equal(client.api.disposeSession(id, reason), true);

  assert.equal(ws.historyOperationController, controller, 'the same ws/controller stays published');
  assert.equal(
    controller.diagnostics().counters.cancelled,
    cancelledBefore + 1,
    'the current owner counts exactly one cancellation',
  );

  const addedEntries = historyProtocolEntries(client).slice(entriesBefore);
  const transitionEntries = addedEntries.filter((entry) => entry.event === 'history_operation_transition'
    && entry.requestId === requestId
    && entry.reason === reason);
  assert.equal(transitionEntries.length, 1, 'one transition diagnostic names the captured request and reason');
  assert.equal('status' in transitionEntries[0], false, 'the recorded entry carries no status field');
  const retainedEntries = addedEntries.filter((entry) => entry.event === 'history_operation_retained'
    && entry.requestId === requestId);
  assert.equal(retainedEntries.length, 1, 'the retained-state diagnostic names the same request');
  assert.ok(
    historyProtocolEntries(client).length <= 200,
    'the diagnostic array stays the bounded one',
  );

  const addedFrames = historyProtocolFrames(client).slice(framesBefore);
  const transitionFrames = addedFrames.filter((frame) => frame.details
    && frame.details.event === 'history_operation_transition'
    && frame.details.requestId === requestId
    && frame.details.reason === reason);
  assert.equal(transitionFrames.length, 1, 'the sent client-diag carries the transition exactly once');
  const retainedFrames = addedFrames.filter((frame) => frame.details
    && frame.details.event === 'history_operation_retained'
    && frame.details.requestId === requestId);
  assert.equal(retainedFrames.length, 1, 'the sent client-diag carries the retained event for the same request');

  assert.equal(historyRequests(client).length, historyRequestsBefore, 'disposal dispatches no history request');
  assert.equal(
    client.sent.filter((message) => message.type === 'memda-history-reproject').length,
    reprojectSendsBefore,
    'disposal dispatches no reprojection',
  );
});
// Denial control (may already pass on the baseline): after a real same-SID
// replacement, the detached controller still counts its own cancellation but
// emits nothing under the reused session id, and the replacement owner's pending
// work/deadline is untouched.
test('a detached owner controller cancels its own work without emitting under the reused session id', () => {
  const client = seededClient();
  const id = client.id;
  const originalWs = client.ws;
  assert.equal(client.api.requestHistory(id, 'detached-cancel-diagnostics', { force: true }), true);
  const originalController = originalWs.historyOperationController;
  const originalRequestId = originalWs.historyRequestId;
  assert.equal(originalController.operation(originalRequestId).status, 'pending');
  const originalTimerHandle = client.timerEntries(15_000).at(-1).handle;

  // Real replacement: a new session facade whose private state and controller are
  // created by the real getState/attach path (not a retained-state facade).
  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  const replacementWs = client.api.getState(id);
  assert.notEqual(replacementWs, originalWs, 'the replacement owns fresh private state');
  assert.equal(replacementSession.memdaState, replacementWs);
  assert.equal(client.api.requestHistory(id, 'detached-replacement-owner', { force: true }), true);
  const replacementController = replacementWs.historyOperationController;
  assert.notEqual(replacementController, originalController, 'each owner keeps its own controller');
  assert.equal(replacementController.diagnostics().disposed, false);
  assert.equal(replacementController.pendingOperations().length, 1);
  const replacementRequestId = replacementWs.historyRequestId;
  const replacementTimerHandle = client.timerEntries(15_000).at(-1).handle;
  assert.notEqual(replacementTimerHandle, originalTimerHandle, 'each owner keeps its own deadline handle');

  const entriesAfterReplacement = historyProtocolEntries(client);
  const sendsAfterReplacement = client.sent.length;
  const framesAfterReplacement = historyProtocolFrames(client).length;
  assert.equal(client.timerCount(15_000), 2, 'both owners hold a genuine deadline before the detach');

  const cancelled = originalController.dispose('detached-owner-disposal');

  assert.equal(cancelled.cancelled.length, 1, 'the detached controller still cancels its own operation');
  assert.equal(originalController.diagnostics().counters.cancelled, 1);
  assert.equal(originalController.diagnostics().disposed, true);
  assert.deepEqual(
    historyProtocolEntries(client),
    entriesAfterReplacement,
    'no protocol event is emitted under the reused session id',
  );
  assert.equal(client.sent.length, sendsAfterReplacement, 'no frame is sent under the reused session id');
  assert.equal(historyProtocolFrames(client).length, framesAfterReplacement);
  assert.equal(
    client.timerEntries(15_000).some((entry) => entry.handle === originalTimerHandle),
    false,
    'the detached owner releases only its own deadline',
  );
  assert.equal(client.timerCount(15_000), 1, 'no extra deadline is armed under the reused session id');

  assert.equal(replacementController.diagnostics().disposed, false, 'the replacement controller stays active');
  assert.equal(replacementController.pendingOperations().length, 1, 'the replacement keeps its pending work');
  assert.equal(replacementController.operation(replacementRequestId).status, 'pending');
  assert.equal(replacementWs.historyRequestId, replacementRequestId);
  assert.equal(
    client.timerEntries(15_000).some((entry) => entry.handle === replacementTimerHandle),
    true,
    'the replacement keeps its own genuine deadline',
  );
});
// Fan-out control: a REAL disposed-controller adapter fault (the published
// controller's dispose throws after the real disposal ran) must not skip the
// later owned cleanup groups, and the external close — which is last — must
// observe that cleanup. Deliberate adapter-fault seam: no hostile field/getter,
// no native timer fault, no owner-admission fabrication.
test('an adapter fault during session disposal still completes the later cleanup groups', async () => {
  const id = 'memda-within-session-fanout';
  const heldFetch = heldHistoryPromise();
  const options = {
    sendResult: false,
    fetch: (url) => (String(url).startsWith('/api/session/messages?')
      ? heldFetch.promise
      : Promise.resolve({ ok: true, json: async () => ({}) })),
  };
  const client = loadClient(options);
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.getState(id);

  // Genuine held HTTP fallback: the websocket send drops, so the fallback holds.
  assert.equal(client.api.requestHistory(id, 'held-http-fallback', { force: true, watermark: false }), false);
  const ws = client.api.getState(id);
  assert.equal(ws._historyFallbackInFlight, true, 'the HTTP fallback is genuinely in flight');

  // Genuine pending normal websocket operation on the same controller.
  options.sendResult = true;
  assert.equal(client.api.requestHistory(id, 'pending-normal-operation', { force: true }), true);
  const normalRequestId = ws.historyRequestId;
  const actualController = ws.historyOperationController;
  assert.equal(actualController.operation(normalRequestId).status, 'pending');
  assert.equal(actualController.operation(normalRequestId).transport, 'websocket');

  // Genuine pending local repair owner with its generic 30s deadline.
  const repair = armRepairOwner(client, id, 'within-session-fanout-repair');
  assert.equal(repair.ws, ws);
  // The earlier held-HTTP/degraded setup legitimately arms its own 30s automatic
  // retry, so the repair deadline is selected by its exact captured handle rather
  // than assumed to be the next untaken 30s timer.
  const repairTimer = client.timerEntries(30_000)
    .find((entry) => entry.handle === repair.entry.timer);
  assert.ok(repairTimer, 'the genuine repair deadline is registered in the platform timer map');
  assert.equal(repairTimer.handle, repair.entry.timer);
  assert.equal(repair.operation.status, 'pending');

  // Published-controller adapter fault: a frozen facade copying the REAL
  // controller's methods, with only dispose() overridden.
  const earlyError = new Error('controller adapter fault: dispose');
  const realDispose = actualController.dispose;
  const facade = {};
  Object.keys(actualController).forEach((key) => {
    const value = actualController[key];
    facade[key] = typeof value === 'function' ? value.bind(actualController) : value;
  });
  facade.dispose = (reason) => {
    actualController.dispose(reason);
    throw earlyError;
  };
  Object.freeze(facade);
  ws.historyOperationController = facade;
  assert.equal(Object.isFrozen(facade), true, 'the published facade is frozen');
  assert.equal(ws.historyOperationController, facade);
  assert.equal(Object.isFrozen(actualController), true, 'the real controller adapter stays frozen');
  assert.equal(actualController.dispose, realDispose, 'the real adapter method is not replaced');
  assert.deepEqual(Object.keys(facade).sort(), Object.keys(actualController).sort());

  const lateError = new Error('external close fault: after cleanup');
  const closed = [];
  client.api._setExternalInteractionClientForTest(id, {
    close() {
      closed.push({
        disposed: actualController.diagnostics().disposed,
        genericDeadlineReleased: ws._requestDeadlines[repair.operation.deadlineKey] === undefined,
        repairStatus: repair.operation.status,
        httpInFlight: ws._historyFallbackInFlight,
      });
      throw lateError;
    },
  });

  let caught = null;
  try {
    client.api.disposeSession(id, 'adapter-fault-disposal');
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, 'the public disposal surfaces its failures');
  assert.equal(caught.name, 'AggregateError', 'both faults surface as one AggregateError');
  const errors = Array.from(caught.errors);
  assert.equal(errors.length, 2);
  assert.equal(errors[0], earlyError, 'the earlier adapter fault is reported first');
  assert.equal(errors[1], lateError, 'the later close fault is reported after it');
  assert.equal(closed.length, 1, 'the external client closed exactly once');
  assert.equal(closed[0].disposed, true, 'close observed an already-retired controller');
  assert.equal(closed[0].genericDeadlineReleased, true, 'close observed the released generic repair slot');
  assert.equal(closed[0].repairStatus, 'cancelled', 'close observed the terminalized local repair');
  assert.equal(closed[0].httpInFlight, false, 'close observed the released HTTP in-flight marker');

  // The earlier adapter fault did not skip the remaining owned cleanup groups.
  assert.equal(actualController.diagnostics().disposed, true);
  assert.ok(actualController.diagnostics().counters.cancelled >= 1);
  assert.equal(ws._requestDeadlines[repair.operation.deadlineKey], undefined);
  assert.equal(repair.operation.status, 'cancelled');
  assert.equal(ws._historyRepairRegistry.activeRequestId, null);
  assert.equal(ws._historyReprojectPending, false);
  assert.equal(client.timerEntries(30_000).length, 0, 'the generic repair timer is cleared');
  assert.equal(client.timerEntries(15_000).length, 0, 'the normal operation deadline is cleared');
  assert.equal(ws._historyFallbackInFlight, false);
  assert.equal(ws.historyOperationController, facade, 'no replacement controller is published');

  // Teardown owns the held in-flight release; the retired owner may not read it.
  let jsonCalls = 0;
  heldFetch.resolve({
    ok: true,
    headers: { get: () => null },
    json: async () => {
      jsonCalls += 1;
      return { messages: [], total: 0 };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(jsonCalls, 0, 'the retired owner never reads the held response body');
  assert.equal(ws._historyFallbackInFlight, false, 'the released marker stays released');
});
// ---------------------------------------------------------------------------
// Terminal retirement dependencies (D4/D6/H2). Beyond releasing timers, public
// session disposal must terminalize the local repair registry, refuse new repair
// work and late repair replies from the retired (still-published) owner, release
// a held HTTP fallback before its body is read, and report every close failure
// from a bulk teardown. No claim is made here about server-side cancellation.
// ---------------------------------------------------------------------------

test('disposing a session terminalizes the pending local repair registry operation', () => {
  const client = seededClient();
  const id = client.id;
  const reason = 'terminal-repair-disposal';
  const armed = armRepairOwner(client, id, 'terminal-repair-registry');
  const operation = armed.operation;
  const registry = armed.ws._historyRepairRegistry;
  const reprojectCompletedBefore = armed.ws._historyReprojectCompleted;
  const repairTimer = client.takeTimer(30_000);
  assert.equal(repairTimer.handle, armed.entry.timer);
  assert.equal(operation.status, 'pending', 'the local repair operation is genuinely pending');
  assert.equal(registry.activeRequestId, operation.requestId);
  assert.equal(operation.terminalReason, null);

  assert.equal(client.api.disposeSession(id, reason), true);

  assert.equal(operation.status, 'cancelled', 'the pending local repair operation is terminalized');
  assert.equal(operation.terminalReason, reason, 'the supplied disposal reason is recorded verbatim');
  assert.equal(registry.activeRequestId, null, 'the repair registry has no active owner');
  assert.equal(armed.ws._historyReprojectPending, false, 'the pending-repair latch is released');
  assert.equal(
    armed.ws._historyReprojectCompleted,
    reprojectCompletedBefore,
    'terminal disposal never claims the view repair completed',
  );
  assert.equal(armed.ws._requestDeadlines[operation.deadlineKey], undefined, 'the repair slot is released');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === repairTimer.handle),
    false,
    'the genuine repair timer is cleared',
  );
  // Local registry terminalization only: nothing here claims the server cancelled
  // any in-flight reprojection work.
});
test('a retired still-published owner refuses new repair dispatch', () => {
  const client = seededClient();
  const id = client.id;
  const retired = armRepairOwner(client, id, 'retired-repair-owner');
  const registry = retired.ws._historyRepairRegistry;
  const controller = retired.ws.historyOperationController;

  assert.equal(client.api.disposeSession(id, 'retired-repair-disposal'), true);

  const sendsBefore = sendEffects(client);
  const timersBefore = timerHandles(client);
  const registryBefore = {
    requestSeq: registry.requestSeq,
    activeRequestId: registry.activeRequestId,
    entries: Array.from(registry.requestsById.values()).map((item) => `${item.requestId}:${item.status}`),
  };
  const reprojectPendingBefore = retired.ws._historyReprojectPending;
  const reprojectRequestIdBefore = retired.ws._historyReprojectRequestId;

  assert.equal(
    client.api._requestHistoryReprojectionForTest(retired.ws, 'retired-repair'),
    false,
    'a retired owner refuses new repair dispatch',
  );

  assert.deepEqual(sendEffects(client), sendsBefore, 'a refused repair dispatch sends nothing');
  assert.deepEqual(timerHandles(client), timersBefore, 'a refused repair dispatch arms nothing');
  assert.equal(registry.requestSeq, registryBefore.requestSeq, 'the repair request sequence is untouched');
  assert.equal(registry.activeRequestId, registryBefore.activeRequestId);
  assert.deepEqual(
    Array.from(registry.requestsById.values()).map((item) => `${item.requestId}:${item.status}`),
    registryBefore.entries,
    'the terminalized repair registry is not mutated',
  );
  assert.equal(retired.ws._historyReprojectPending, reprojectPendingBefore);
  assert.equal(retired.ws._historyReprojectRequestId, reprojectRequestIdBefore);
  assert.equal(retired.ws.historyOperationController, controller, 'the original controller is retained');
  assert.equal(controller.diagnostics().disposed, true);
  // Compatibility control: on the pre-terminalization baseline the pending-repair
  // latch alone already refuses this call, so this case is not guaranteed to be a
  // causal RED. Its job is to pin that terminalization must not reopen the old
  // owner to new repair work.
});
test('a late repair result cannot revive or re-dispatch for a terminated owner', () => {
  const client = seededClient();
  const id = client.id;
  const armed = armRepairOwner(client, id, 'late-repair-result');
  const operation = armed.operation;
  const registry = armed.ws._historyRepairRegistry;
  const controller = armed.ws.historyOperationController;
  const repairTimer = client.takeTimer(30_000);
  assert.equal(repairTimer.handle, armed.entry.timer);

  assert.equal(client.api.disposeSession(id, 'late-repair-disposal'), true);

  const effectsBefore = ownerEffects(client, id);
  const sendsBefore = sendEffects(client);
  const timersBefore = timerHandles(client);
  const registryBefore = {
    requestSeq: registry.requestSeq,
    activeRequestId: registry.activeRequestId,
    entries: Array.from(registry.requestsById.values()).map((item) => `${item.requestId}:${item.status}`),
  };

  client.api.handleHistoryReprojectResult({
    type: 'memda-history-reproject-result',
    id,
    requestId: operation.requestId,
    status: 'repaired',
  });

  assert.deepEqual(sendEffects(client), sendsBefore, 'a late repair result dispatches nothing');
  assert.deepEqual(ownerEffects(client, id), effectsBefore, 'a late repair result revives no owner state');
  assert.deepEqual(timerHandles(client), timersBefore, 'a late repair result arms nothing');
  assert.equal(registry.requestSeq, registryBefore.requestSeq);
  assert.equal(registry.activeRequestId, registryBefore.activeRequestId);
  assert.deepEqual(
    Array.from(registry.requestsById.values()).map((item) => `${item.requestId}:${item.status}`),
    registryBefore.entries,
    'the terminalized repair registry is not mutated by a late result',
  );
  assert.equal(armed.ws.historyOperationController, controller, 'the original controller is retained');
  assert.equal(controller.diagnostics().disposed, true);
});
test('disposing a session releases a held HTTP fallback before its body is read', async () => {
  const { client, id, ws, controller, fallbackId, heldFetch } = supersededHttpFallbackFixture();
  // Deliberately no supersede(): the HTTP operation is genuinely pending and held.
  assert.equal(ws._historyFallbackInFlight, true, 'the HTTP fallback is genuinely in flight');
  // The attempt key belongs to the ORIGINATING websocket operation that handed off
  // to the fallback, so it is not the fallback operation's own request id.
  assert.equal(typeof ws._historyFallbackAttemptKey, 'string');
  assert.notEqual(ws._historyFallbackAttemptKey, '');
  assert.equal(controller.operation(fallbackId).status, 'pending');
  assert.equal(controller.operation(fallbackId).transport, 'http');

  assert.equal(client.api.disposeSession(id, 'held-http-retirement'), true);

  assert.equal(ws._historyFallbackInFlight, false, 'terminal disposal owns the in-flight release');
  const afterDispose = {
    snapshot: ownedHistorySnapshot(client, id),
    inFlight: ws._historyFallbackInFlight,
    attemptKey: ws._historyFallbackAttemptKey,
    failures: ws._historyFallbackFailures,
    messageCount: Array.isArray(ws.messages) ? ws.messages.length : -1,
    controllerDisposed: controller.diagnostics().disposed,
  };

  let jsonCalls = 0;
  heldFetch.resolve({
    ok: true,
    headers: { get: () => null },
    json: async () => {
      jsonCalls += 1;
      return {
        messages: [{ role: 'user', content: 'held http rows', historyRowUuid: 'held-http-row' }],
        total: 1,
      };
    },
  });
  // Existing sanctioned fixture barrier: one explicit macrotask, no sleep.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(jsonCalls, 0, 'a retired owner never reads the held response body');
  assert.equal(ws._historyFallbackInFlight, false, 'the released in-flight marker stays released');
  assert.equal(ws._historyFallbackAttemptKey, afterDispose.attemptKey);
  assert.equal(ws._historyFallbackFailures, afterDispose.failures);
  assert.equal(Array.isArray(ws.messages) ? ws.messages.length : -1, afterDispose.messageCount);
  assert.equal(controller.diagnostics().disposed, true, 'the controller stays retired');
  assert.deepEqual(ownedHistorySnapshot(client, id), afterDispose.snapshot);
  assert.deepEqual(
    { inFlight: ws._historyFallbackInFlight, attemptKey: ws._historyFallbackAttemptKey, failures: ws._historyFallbackFailures },
    { inFlight: afterDispose.inFlight, attemptKey: afterDispose.attemptKey, failures: afterDispose.failures },
    'the retired owner mutates no fallback flag once its held promise settles',
  );
});
test('bulk disposal reports every close failure as an AggregateError in occurrence order', () => {
  const client = loadClient({ httpFallback: false });
  const firstId = 'memda-aggregate-bulk-first';
  const secondId = 'memda-aggregate-bulk-second';
  client.state.sessions.set(firstId, { id: firstId, meta: { type: 'memda' } });
  client.state.sessions.set(secondId, { id: secondId, meta: { type: 'memda' } });
  const first = armRepairOwner(client, firstId, 'aggregate-bulk-first');
  const second = armRepairOwner(client, secondId, 'aggregate-bulk-second');
  const firstController = first.ws.historyOperationController;
  const secondController = second.ws.historyOperationController;
  const firstTimer = client.takeTimer(30_000);
  assert.equal(firstTimer.handle, first.entry.timer);
  const secondTimer = client.takeTimer(30_000);
  assert.equal(secondTimer.handle, second.entry.timer);
  const firstError = new Error('aggregate close failed: first');
  const secondError = new Error('aggregate close failed: second');
  let firstCloses = 0;
  let secondCloses = 0;
  client.api._setExternalInteractionClientForTest(firstId, {
    close() { firstCloses += 1; throw firstError; },
  });
  client.api._setExternalInteractionClientForTest(secondId, {
    close() { secondCloses += 1; throw secondError; },
  });

  let caught = null;
  try {
    client.api._disposeAllSessionsForTest('aggregate-bulk-disposal');
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, 'bulk disposal surfaces its failures');
  assert.equal(caught.name, 'AggregateError', 'multiple failures surface as one AggregateError');
  const errors = Array.from(caught.errors);
  assert.equal(errors.length, 2);
  assert.equal(errors[0], firstError, 'the first failure is reported first');
  assert.equal(errors[1], secondError, 'the second failure is reported second');
  assert.equal(firstCloses, 1);
  assert.equal(secondCloses, 1, 'the second external client closed exactly once');
  assert.equal(firstController.diagnostics().disposed, true, 'the first controller is retired');
  assert.equal(secondController.diagnostics().disposed, true, 'the second controller is retired');
  assert.equal(first.ws._requestDeadlines[first.operation.deadlineKey], undefined, 'the first repair slot is released');
  assert.equal(second.ws._requestDeadlines[second.operation.deadlineKey], undefined, 'the second repair slot is released');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === firstTimer.handle || entry.handle === secondTimer.handle),
    false,
    'both genuine repair timers are cleared',
  );
});
// Family 1 — the generic wsRequest-owned repair deadline (30_000ms).
test('private-root retirement disposes a genuine generic repair-deadline owner through the real history adapter', () => {
  const client = seededClient();
  const id = client.id;
  const armed = armRepairOwner(client, id, 'private-root-repair-deadline');
  const controller = armed.ws.historyOperationController;
  const session = client.state.sessions.get(id);
  const repairTimer = client.timerEntries(30_000).find((entry) => entry.handle === armed.entry.timer);
  assert.ok(repairTimer, 'the generic repair deadline is registered in the platform timer map');
  assert.equal(repairTimer.delay, 30_000);
  assert.equal(armed.operation.status, 'pending', 'the local repair operation is genuinely pending');
  assert.equal(armed.ws._historyReprojectPending, true, 'the pending-repair latch is genuinely set');
  const lastGoodMessages = armed.ws.messages;
  const closes = { count: 0 };
  client.api._setExternalInteractionClientForTest(id, { close() { closes.count += 1; } });
  const observations = [];
  const fixture = rootOwnerRetirement(client, {
    observeSurface: () => {
      observations.push(observeOwnerAtSurface(client, id, {
        session, ws: armed.ws, timerHandle: repairTimer.handle, operation: armed.operation,
      }));
    },
  });

  fixture.runtime.retireRootResources();

  assert.deepEqual(fixture.historyKeys, [id], 'the history adapter received the exact private Map key');
  assertPrivateRootOwnerRetired(client, fixture, {
    ws: armed.ws, timerHandle: repairTimer.handle, observations, closes,
  });
  assert.equal(observations[0].repairStatus, 'cancelled', 'the surface adapter saw the terminalized local repair');
  assert.equal(observations[0].repairSlotArmed, false, 'the surface adapter saw the released repair slot');
  assert.equal(armed.operation.status, 'cancelled', 'the pending local repair operation is terminalized');
  assert.equal(armed.operation.terminalReason, 'private-root-retired', 'the neutral root reason is recorded verbatim');
  assert.equal(armed.ws._historyRepairRegistry.activeRequestId, null, 'the repair registry has no active owner');
  assert.equal(armed.ws._historyReprojectPending, false, 'the pending-repair latch is released');
  assert.equal(armed.ws._requestDeadlines[armed.operation.deadlineKey], undefined, 'the repair slot is released');
  assert.equal(armed.ws.messages, lastGoodMessages, 'last-good owner data survives under its captured private ref');
  assert.equal(armed.ws.historyOperationController, controller, 'the exact controller stays published');

  fixture.runtime.retireRootResources();

  assert.equal(closes.count, 1, 'a repeated root pass closes the external client no further time');
  assert.deepEqual(fixture.retirementReports, [], 'a repeated root pass reports nothing new');
});
