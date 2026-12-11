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
function heldHistoryPromise() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
// ---------------------------------------------------------------------------
// Phase A regressions (history-continuation boundary). Contract under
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
function lastHistoryRequest(client) {
  return historyRequests(client).at(-1);
}
function historyReplyFor(request, overrides = {}) {
  return {
    type: 'memda-history',
    id: request.id,
    historyRequestId: request.historyRequestId,
    historyContractVersion: request.historyContractVersion,
    historyCycleId: request.historyCycleId,
    historyMode: request.historyMode,
    requestedCursor: request.historyCursor,
    requestedGeneration: request.requestedGeneration,
    requestedOrderingGeneration: request.requestedOrderingGeneration,
    mode: request.mode,
    ...overrides,
  };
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
// Family 2 — the automatic degraded-history retry (30_000ms), armed through the
// real requestHistory + an admitted degraded handleHistory reply. The reply is
// built from the actual immutable request payload (v3 correlations included),
// and admission is asserted against the operation the registry actually holds,
// so a reply that silently fell through on a legacy path could not pass.
function deliverDegradedHistory(client, id, rowId) {
  const ws = client.api.getState(id);
  const request = lastHistoryRequest(client);
  assert.ok(request && Number(request.historyRequestId) > 0, 'a registered history request is in flight');
  const controller = ws.historyOperationController;
  const registered = controller.operation(Number(request.historyRequestId));
  assert.equal(registered.status, 'pending', 'the registered operation is pending before its reply');
  const countersBefore = controller.diagnostics().counters;

  client.api.handleHistory(historyReplyFor(request, {
    messages: [{ role: 'user', content: 'stale', historyRowUuid: rowId }],
    total: 1,
    degraded: true,
    degradedReason: 'pool_paused',
  }));

  const countersAfter = controller.diagnostics().counters;
  assert.equal(
    countersAfter.admitted,
    countersBefore.admitted + 1,
    'the degraded reply was admitted against the registered operation',
  );
  assert.equal(countersAfter.rejected, countersBefore.rejected, 'the degraded reply was not rejected');
  assert.notEqual(
    controller.operation(Number(request.historyRequestId)).status,
    'pending',
    'the admitted operation reached a terminal status',
  );
  assert.equal(ws._historyDegraded, true, 'the admitted degraded reply latches the degraded owner');
  return ws;
}
function armDegradedAutoRetry(client, id, rowId) {
  const ws = client.api.getState(id);
  assert.equal(client.api.requestHistory(id, 'degraded-' + rowId, { force: true }), true);
  deliverDegradedHistory(client, id, rowId);
  assert.equal(client.timerEntries(30_000).length, 1, 'the degraded reply armed its bounded retry');
  return ws;
}
// Family 3 — the durable-floor retry (1500ms then 4500ms), reached only through
// an admitted public replace that regresses below the established durable window.
function floorRows(count, label) {
  return Array.from({ length: count }, (_value, index) => ({
    role: 'user',
    content: `${label} row ${index}`,
    historyRowUuid: `${label}-row-${index}`,
  }));
}
function establishDurableFloor(client, id, label) {
  const ws = client.api.getState(id);
  assert.equal(client.api.requestHistory(id, 'floor-seed:' + label, { force: true }), true);
  client.api.handleHistory(historyReplyFor(lastHistoryRequest(client), {
    total: 5,
    messages: floorRows(5, label),
  }));
  assert.equal(ws._durableHistoryWatermark, 5, 'the admitted replace established the durable window');
  assert.equal(client.timerEntries(1500).length, 0, 'no floor retry before a genuine regression');
  return ws;
}
function rejectDurableFloor(client, id, label) {
  const ws = client.api.getState(id);
  const before = Number(ws._historyFloorRetryCount || 0);
  assert.equal(
    client.api.requestHistory(id, 'floor-regression:' + label, { force: true, watermark: false }),
    true,
  );
  client.api.handleHistory(historyReplyFor(lastHistoryRequest(client), {
    total: 2,
    messages: floorRows(2, label),
  }));
  assert.equal(ws._historyFloorRetryCount, before + 1, 'the floor guard dispatched its bounded retry');
  return ws;
}
function armFloorRetry(client, id, label) {
  establishDurableFloor(client, id, label);
  const ws = rejectDurableFloor(client, id, label);
  assert.equal(client.timerEntries(1500).length, 1, 'the durable-floor guard armed its first retry');
  return ws;
}
// Family 4 — the repair-banner escalation deadline (10_000ms), armed by a genuine
// repair request followed by an admitted deferred repair result.
function armRepairEscalation(client, id, reason) {
  const ws = client.api.getState(id);
  ws.id = id;
  assert.equal(client.api._requestHistoryReprojectionForTest(ws, reason), true);
  client.api.handleHistoryReprojectResult({
    type: 'memda-history-reproject-result',
    id,
    requestId: ws._historyReprojectRequestId,
    status: 'deferred',
  });
  assert.equal(ws.historyRepairState, 'rebuilding');
  assert.ok(ws._historyRepairTimer, 'the deferred repair armed its escalation timer');
  return ws;
}
// ---------------------------------------------------------------------------
// Private-root owner retirement: these are the causal qualification cases,
// not a claim that the composition has landed. The real exported root factory is composed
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
// ---------------------------------------------------------------------------
// Local transport ownership (history continuation). `handleHistory` is the
// WebSocket entry point; `fetchHistoryFallbackHttp` owns the HTTP one. A frame's
// own `source`/`transport` fields are provenance metadata supplied by the wire,
// never proof of which local transport delivered it — so the WebSocket entry must
// not be able to settle (or mutate live-turn presentation for) an operation the
// HTTP fallback genuinely owns, and vice versa. The genuine HTTP closure must
// still commit its own content and clear its own deadline.
// ---------------------------------------------------------------------------

function historyEchoHeadersFromQuery(query) {
  const params = query.searchParams;
  const values = {
    'X-CTM-History-Request-Id': params.get('historyRequestId'),
    'X-CTM-History-Contract-Version': params.get('historyContractVersion'),
    'X-CTM-History-Cycle-Id': params.get('historyCycleId'),
    'X-CTM-History-Mode': params.get('historyMode'),
    'X-CTM-History-Cursor': encodeURIComponent(params.get('historyCursor') || ''),
    'X-CTM-History-Requested-Generation': params.get('requestedGeneration'),
    'X-CTM-History-Requested-Ordering-Generation': params.get('requestedOrderingGeneration'),
  };
  return { get: (name) => values[name] ?? null };
}
// A fully matching contract-3 frame for an operation the controller already
// dispatched on a local transport. `overrides` is how a test forges the wire
// provenance (`source`/`transport`) the frame claims.
function v3OperationFrame(id, operation, overrides = {}) {
  return {
    type: 'memda-history',
    id,
    historyRequestId: operation.requestId,
    historyContractVersion: operation.contractVersion,
    historyCycleId: operation.cycleId,
    historyMode: operation.mode,
    requestedCursor: operation.cursor,
    requestedGeneration: operation.requestedGeneration,
    requestedOrderingGeneration: operation.requestedOrderingGeneration,
    mode: operation.mode,
    ...overrides,
  };
}
// The same delivery with no contract-3 envelope at all: the pre-v3 exact-id
// shape the leaf compatibility path still admits.
function legacyOperationFrame(id, operation, overrides = {}) {
  return {
    type: 'memda-history',
    id,
    historyRequestId: operation.requestId,
    mode: operation.mode,
    requestedCursor: operation.cursor,
    requestedGeneration: operation.requestedGeneration,
    requestedOrderingGeneration: operation.requestedOrderingGeneration,
    ...overrides,
  };
}
// Content-only view of the session: what a foreign-transport frame must leave
// exactly as it found it. Deliberately excludes telemetry (`sent`), protocol
// events and controller counters, which a refused delivery is allowed to record.
function historyContentSnapshot(client, id) {
  const ws = client.api.getState(id);
  const lifecycle = ws.historyLifecycle || {};
  return JSON.parse(JSON.stringify({
    messages: ws.messages || [],
    durableRows: ws._durableHistoryRows || null,
    importProgress: lifecycle.importProgress || null,
    coverage: lifecycle.coverage || null,
    status: ws.historyStatus,
    degraded: ws._historyDegraded,
    confirmedEmpty: ws.historyConfirmedEmpty,
    projectionEpoch: ws._historyProjectionEpoch,
    orderingEpoch: ws._historyOrderingEpoch,
    projectionStatus: ws._historyProjectionStatus,
    projectionDiagnostics: ws._historyProjectionDiagnostics,
    historyRequestId: ws.historyRequestId,
    cursorRecoveryPending: ws._historyCursorRecoveryPending,
  }));
}
// `sendResult: false` makes requestHistory fail its own websocket operation
// synchronously and fall through to the HTTP fallback, whose fetch is held here,
// so the HTTP operation it registers stays genuinely pending for the whole
// negative phase.
function pendingHttpFallbackOwner() {
  const heldFetch = heldHistoryPromise();
  let fallbackUrl = null;
  const client = loadClient({
    sendResult: false,
    fetch: (url) => {
      if (!String(url).startsWith('/api/session/messages?')) {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      fallbackUrl = new URL(String(url), 'http://ctm.test');
      return heldFetch.promise;
    },
  });
  const id = 'memda-http-transport-owner';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  assert.equal(
    client.api.requestHistory(id, 'held-http-owner', { force: true, watermark: false }),
    false,
    'a dropped websocket send is reported as unsent',
  );
  const ws = client.api.getState(id);
  const controller = ws.historyOperationController;
  assert.ok(fallbackUrl, 'requestHistory synchronously reached the HTTP fallback');
  const pending = controller.pendingOperations();
  assert.equal(pending.length, 1, 'exactly one genuine pending operation remains');
  const operation = pending[0];
  assert.equal(operation.transport, 'http');
  assert.equal(operation.status, 'pending');
  assert.equal(Number(fallbackUrl.searchParams.get('historyRequestId')), operation.requestId);
  assert.equal(ws._historyFallbackInFlight, true, 'the HTTP closure is genuinely in flight');
  return { client, id, ws, controller, operation, heldFetch, fallbackUrl };
}
// Family 2 — the automatic degraded-history retry (30_000ms), armed through the
// real requestHistory + an admitted degraded handleHistory reply.
test('private-root retirement disposes a genuine admitted automatic-retry owner through the real history adapter', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'example-session-auto-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armDegradedAutoRetry(client, id, 'private-root-auto-retry');
  const controller = ws.historyOperationController;
  const session = client.state.sessions.get(id);
  const retryTimer = client.timerEntries(30_000).find((entry) => entry.handle === ws._historyAutoRetryTimer);
  assert.ok(retryTimer, 'the bounded degraded retry is registered in the platform timer map');
  assert.equal(ws._historyDegraded, true, 'the reply that armed the retry was an admitted degraded reply');
  assert.equal(Number(ws._historyAutoRetryAttempts || 0), 0);
  const closes = { count: 0 };
  client.api._setExternalInteractionClientForTest(id, { close() { closes.count += 1; } });
  const observations = [];
  const fixture = rootOwnerRetirement(client, {
    observeSurface: () => {
      observations.push(observeOwnerAtSurface(client, id, {
        session, ws, timerHandle: retryTimer.handle, operation: null,
      }));
    },
  });

  fixture.runtime.retireRootResources();

  assert.deepEqual(fixture.historyKeys, [id], 'the history adapter received the exact private Map key');
  assertPrivateRootOwnerRetired(client, fixture, {
    ws, timerHandle: retryTimer.handle, observations, closes,
  });
  assert.equal(Number(ws._historyAutoRetryTimer || 0), 0, 'the bounded retry slot is released');
  assert.equal(ws.historyOperationController, controller, 'the exact controller stays published');

  fixture.runtime.retireRootResources();

  assert.equal(closes.count, 1, 'a repeated root pass closes the external client no further time');
  assert.deepEqual(fixture.retirementReports, [], 'a repeated root pass reports nothing new');
});
// Family 3 — the durable-floor retry (1500ms first slot).
test('private-root retirement disposes a genuine admitted floor-retry owner through the real history adapter', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'example-session-floor-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armFloorRetry(client, id, 'private-root-floor-retry');
  const controller = ws.historyOperationController;
  const session = client.state.sessions.get(id);
  const floorTimer = client.timerEntries(1500).find((entry) => entry.handle === ws._historyFloorRetryTimer);
  assert.ok(floorTimer, 'the first floor retry is registered in the platform timer map');
  assert.equal(ws._historyFloorRetryCount, 1, 'an actual admitted floor regression armed the retry');
  const closes = { count: 0 };
  client.api._setExternalInteractionClientForTest(id, { close() { closes.count += 1; } });
  const observations = [];
  const fixture = rootOwnerRetirement(client, {
    observeSurface: () => {
      observations.push(observeOwnerAtSurface(client, id, {
        session, ws, timerHandle: floorTimer.handle, operation: null,
      }));
    },
  });

  fixture.runtime.retireRootResources();

  assert.deepEqual(fixture.historyKeys, [id], 'the history adapter received the exact private Map key');
  assertPrivateRootOwnerRetired(client, fixture, {
    ws, timerHandle: floorTimer.handle, observations, closes,
  });
  assert.equal(Number(ws._historyFloorRetryTimer || 0), 0, 'the floor retry slot is released');
  assert.equal(client.timerEntries(1500).length, 0, 'the genuine floor retry timer is cleared');
  assert.equal(ws.historyOperationController, controller, 'the exact controller stays published');

  fixture.runtime.retireRootResources();

  assert.equal(closes.count, 1, 'a repeated root pass closes the external client no further time');
  assert.deepEqual(fixture.retirementReports, [], 'a repeated root pass reports nothing new');
});
// Family 4 — the repair-banner escalation deadline (10_000ms), armed by a genuine
// repair request followed by an admitted deferred repair result.
test('private-root retirement disposes a genuine deferred repair-escalation owner through the real history adapter', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'example-session-repair-banner';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armRepairEscalation(client, id, 'private-root-repair-banner');
  const controller = ws.historyOperationController;
  const session = client.state.sessions.get(id);
  const escalationTimer = client.timerEntries(10_000).find((entry) => entry.handle === ws._historyRepairTimer);
  assert.ok(escalationTimer, 'the escalation deadline is registered in the platform timer map');
  assert.equal(ws.historyRepairState, 'rebuilding', 'the owner is genuinely in the rebuilding state');
  const closes = { count: 0 };
  client.api._setExternalInteractionClientForTest(id, { close() { closes.count += 1; } });
  const observations = [];
  const fixture = rootOwnerRetirement(client, {
    observeSurface: () => {
      observations.push(observeOwnerAtSurface(client, id, {
        session, ws, timerHandle: escalationTimer.handle, operation: null,
      }));
    },
  });

  fixture.runtime.retireRootResources();

  assert.deepEqual(fixture.historyKeys, [id], 'the history adapter received the exact private Map key');
  assertPrivateRootOwnerRetired(client, fixture, {
    ws, timerHandle: escalationTimer.handle, observations, closes,
  });
  assert.equal(Number(ws._historyRepairTimer || 0), 0, 'the escalation slot is released');
  assert.equal(client.timerEntries(10_000).length, 0, 'the genuine escalation timer is cleared');
  assert.equal(ws.historyOperationController, controller, 'the exact controller stays published');

  fixture.runtime.retireRootResources();

  assert.equal(closes.count, 1, 'a repeated root pass closes the external client no further time');
  assert.deepEqual(fixture.retirementReports, [], 'a repeated root pass reports nothing new');
});
// Authoritative-key composition: the private root resolves each owner from the
// actual Map key, never from a facade's `id`/`_id`. One facade carries neither
// field, the other carries deliberately wrong values for both; both are real
// owners with a genuine pending normal operation and a genuine local repair
// owner. The wrong facade fields are test INPUTS, never production authority.
test('private-root retirement retires owners by their actual Map key, not guessed facade id fields', () => {
  const client = loadClient({ httpFallback: false });
  const noIdKey = 'example-session-key-no-id-fields';
  const wrongIdKey = 'example-session-key-wrong-id-fields';
  const noIdFacade = { meta: { type: 'memda' } };
  const wrongIdFacade = { id: 'not-the-map-key', _id: 'also-not-the-map-key', meta: { type: 'memda' } };
  client.state.sessions.set(noIdKey, noIdFacade);
  client.state.sessions.set(wrongIdKey, wrongIdFacade);
  const noIdWs = client.api.getState(noIdKey);
  const wrongIdWs = client.api.getState(wrongIdKey);
  assert.equal(noIdFacade.id, undefined, 'the first facade has no id field at all');
  assert.equal(noIdFacade._id, undefined, 'the first facade has no _id field at all');
  assert.notEqual(wrongIdFacade.id, wrongIdKey, 'the second facade id does not match its Map key');
  assert.notEqual(wrongIdFacade._id, wrongIdKey, 'the second facade _id does not match its Map key');
  assert.equal(client.state.sessions.get(noIdKey), noIdFacade, 'no real owner is deleted before the pass');
  assert.equal(client.state.sessions.get(wrongIdKey), wrongIdFacade, 'no real owner is deleted before the pass');

  // Genuine pending normal operations plus genuine local repair owners.
  assert.equal(client.api.requestHistory(noIdKey, 'normal-no-id', { force: true }), true);
  assert.equal(client.api.requestHistory(wrongIdKey, 'normal-wrong-id', { force: true }), true);
  const noIdNormalRequestId = noIdWs.historyRequestId;
  const wrongIdNormalRequestId = wrongIdWs.historyRequestId;
  const noIdRepair = armRepairOwner(client, noIdKey, 'repair-no-id');
  const wrongIdRepair = armRepairOwner(client, wrongIdKey, 'repair-wrong-id');
  assert.equal(noIdRepair.ws, noIdWs);
  assert.equal(wrongIdRepair.ws, wrongIdWs);
  const noIdController = noIdWs.historyOperationController;
  const wrongIdController = wrongIdWs.historyOperationController;
  assert.notEqual(noIdController, wrongIdController, 'each owner keeps its own controller');
  const noIdRepairTimer = client.timerEntries(30_000).find((entry) => entry.handle === noIdRepair.entry.timer);
  const wrongIdRepairTimer = client.timerEntries(30_000).find((entry) => entry.handle === wrongIdRepair.entry.timer);
  assert.ok(noIdRepairTimer, 'the first genuine repair deadline is registered');
  assert.ok(wrongIdRepairTimer, 'the second genuine repair deadline is registered');
  const controllers = new Map([[noIdKey, noIdController], [wrongIdKey, wrongIdController]]);
  const owners = new Map([[noIdKey, noIdWs], [wrongIdKey, wrongIdWs]]);
  const repairTimers = new Map([[noIdKey, noIdRepairTimer], [wrongIdKey, wrongIdRepairTimer]]);
  const repairOperations = new Map([[noIdKey, noIdRepair.operation], [wrongIdKey, wrongIdRepair.operation]]);

  const surface = [];
  const fixture = rootOwnerRetirement(client, {
    observeSurface: (session) => {
      const owned = Array.from(client.state.sessions.entries()).find(([, candidate]) => candidate === session);
      const key = owned ? owned[0] : null;
      surface.push({
        key,
        sameFacade: client.state.sessions.get(key) === session,
        controllerDisposed: controllers.get(key).diagnostics().disposed === true,
        repairSlotArmed: owners.get(key)._requestDeadlines[repairOperations.get(key).deadlineKey] !== undefined,
        timerRegistered: client.timerEntries().some((entry) => entry.handle === repairTimers.get(key).handle),
        repairStatus: repairOperations.get(key).status,
      });
    },
  });

  // Immediately before the root pass the real terminal truth is read through the
  // public controller API: each owner holds exactly its one genuine pending normal
  // operation plus that operation's controller deadline. Disposal clears the
  // operation registry and the deadline map, so the cancellation counter is
  // captured here and compared after the pass.
  assert.equal(noIdController.operation(noIdNormalRequestId).status, 'pending');
  assert.equal(wrongIdController.operation(wrongIdNormalRequestId).status, 'pending');
  assert.equal(noIdController.pendingOperations().length, 1, 'the first controller holds its one pending normal operation');
  assert.equal(wrongIdController.pendingOperations().length, 1, 'the second controller holds its one pending normal operation');
  assert.equal(noIdController.diagnostics().pendingCount, 1, 'the first controller reports one pending operation');
  assert.equal(wrongIdController.diagnostics().pendingCount, 1, 'the second controller reports one pending operation');
  assert.equal(noIdController.diagnostics().deadlineCount, 1, 'the first normal operation owns its controller deadline');
  assert.equal(wrongIdController.diagnostics().deadlineCount, 1, 'the second normal operation owns its controller deadline');
  const noIdCancelledBefore = noIdController.diagnostics().counters.cancelled;
  const wrongIdCancelledBefore = wrongIdController.diagnostics().counters.cancelled;

  fixture.runtime.retireRootResources();

  assert.deepEqual(
    fixture.historyKeys,
    [noIdKey, wrongIdKey],
    'the history adapter received the actual Map keys in Map order, never facade fields',
  );
  assert.equal(surface.length, 2, 'the surface adapter ran once per real owner');
  assert.equal(surface[0].key, noIdKey, 'the first surface call resolved the no-id facade by its Map key');
  assert.equal(surface[1].key, wrongIdKey, 'the second surface call resolved the wrong-id facade by its Map key');
  for (const observed of surface) {
    assert.equal(observed.sameFacade, true, 'the surface adapter saw the exact published facade');
    assert.equal(observed.controllerDisposed, true, 'the surface adapter saw an already-retired controller');
    assert.equal(observed.timerRegistered, false, 'the surface adapter saw the released family timer');
    assert.equal(observed.repairSlotArmed, false, 'the surface adapter saw the released repair slot');
    assert.equal(observed.repairStatus, 'cancelled', 'the surface adapter saw the terminalized local repair');
  }
  assert.equal(noIdController.diagnostics().disposed, true);
  assert.equal(wrongIdController.diagnostics().disposed, true);
  assert.equal(noIdRepair.operation.status, 'cancelled');
  assert.equal(wrongIdRepair.operation.status, 'cancelled');
  assert.equal(noIdController.operation(noIdNormalRequestId), null, 'the first normal operation is no longer retained');
  assert.equal(wrongIdController.operation(wrongIdNormalRequestId), null, 'the second normal operation is no longer retained');
  assert.equal(noIdController.pendingOperations().length, 0, 'the first controller retains no pending operation');
  assert.equal(wrongIdController.pendingOperations().length, 0, 'the second controller retains no pending operation');
  assert.equal(noIdController.diagnostics().deadlineCount, 0, 'the first controller deadline is cleared');
  assert.equal(wrongIdController.diagnostics().deadlineCount, 0, 'the second controller deadline is cleared');
  assert.equal(
    noIdController.diagnostics().counters.cancelled,
    noIdCancelledBefore + 1,
    'the first controller counted exactly its one cancelled normal operation',
  );
  assert.equal(
    wrongIdController.diagnostics().counters.cancelled,
    wrongIdCancelledBefore + 1,
    'the second controller counted exactly its one cancelled normal operation',
  );
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === noIdRepairTimer.handle || entry.handle === wrongIdRepairTimer.handle),
    false,
    'both genuine repair timers are cleared',
  );
  assert.equal(client.state.sessions.size, 0, 'the final private Map is empty');
  assert.equal(fixture.historyKeys.length, 2, 'no other owner was created or disposed');
  assert.deepEqual(fixture.retirementReports, [], 'a clean two-owner retirement reports no errors');
  assert.deepEqual(client.state.tabOrder, [], 'the root resets its navigation order');
  assert.equal(client.state.activeTab, '');

  fixture.runtime.retireRootResources();

  assert.equal(fixture.historyKeys.length, 2, 'a repeated root pass disposes nothing again');
  assert.deepEqual(fixture.retirementReports, [], 'a repeated root pass reports nothing new');
});
// Failure fan-out and ordering: the first published interaction client throws
// AFTER the real public disposer already deleted it from its own map and retired
// the controller/timers, and the first surface adapter records that cleanup and
// then throws a separate fault. The root keeps its report-not-throw policy: the
// later real owner still retires, the map/navigation reset completes, and the
// original errors reach the reporter exactly once in occurrence order.
test('private-root retirement fans out past a history fault and a surface fault, reporting both once in order', () => {
  const client = loadClient({ httpFallback: false });
  const firstId = 'example-session-fanout-first';
  const secondId = 'example-session-fanout-second';
  client.state.sessions.set(firstId, { id: firstId, meta: { type: 'memda' } });
  client.state.sessions.set(secondId, { id: secondId, meta: { type: 'memda' } });
  const firstSession = client.state.sessions.get(firstId);
  const first = armRepairOwner(client, firstId, 'private-root-fanout-first');
  const second = armRepairOwner(client, secondId, 'private-root-fanout-second');
  const firstController = first.ws.historyOperationController;
  const secondController = second.ws.historyOperationController;
  const firstRepairTimer = client.timerEntries(30_000).find((entry) => entry.handle === first.entry.timer);
  const secondRepairTimer = client.timerEntries(30_000).find((entry) => entry.handle === second.entry.timer);
  assert.ok(firstRepairTimer, 'the first genuine repair deadline is registered');
  assert.ok(secondRepairTimer, 'the second genuine repair deadline is registered');

  const historyError = new Error('history disposal failed: private-root-fanout-first');
  const surfaceError = new Error('surface retirement failed: private-root-fanout-first');
  const closes = { first: 0, second: 0 };
  const closeObservations = [];
  client.api._setExternalInteractionClientForTest(firstId, {
    close() {
      closes.first += 1;
      closeObservations.push({
        disposed: firstController.diagnostics().disposed === true,
        repairSlotArmed: first.ws._requestDeadlines[first.operation.deadlineKey] !== undefined,
        repairStatus: first.operation.status,
        timerRegistered: client.timerEntries().some((entry) => entry.handle === firstRepairTimer.handle),
      });
      throw historyError;
    },
  });
  client.api._setExternalInteractionClientForTest(secondId, { close() { closes.second += 1; } });

  const surfaceObservations = [];
  const fixture = rootOwnerRetirement(client, {
    observeSurface: (session) => {
      const isFirst = session === firstSession;
      const owner = isFirst ? first : second;
      const timer = isFirst ? firstRepairTimer : secondRepairTimer;
      surfaceObservations.push({
        controllerDisposed: owner.ws.historyOperationController.diagnostics().disposed === true,
        repairSlotArmed: owner.ws._requestDeadlines[owner.operation.deadlineKey] !== undefined,
        repairStatus: owner.operation.status,
        timerRegistered: client.timerEntries().some((entry) => entry.handle === timer.handle),
        mapStillOwnsKey: client.state.sessions.get(isFirst ? firstId : secondId) === session,
      });
      if (isFirst) throw surfaceError;
    },
  });

  assert.doesNotThrow(
    () => fixture.runtime.retireRootResources(),
    'the root reports collected faults through the reporter instead of throwing',
  );

  assert.deepEqual(fixture.historyKeys, [firstId, secondId], 'both real owners were attempted in Map order');
  assert.equal(closeObservations.length, 1, 'the faulting external client closed exactly once');
  assert.equal(closeObservations[0].disposed, true, 'the first close observed an already-retired controller');
  assert.equal(closeObservations[0].repairSlotArmed, false, 'the first close observed the released repair slot');
  assert.equal(closeObservations[0].repairStatus, 'cancelled', 'the first close observed the terminalized local repair');
  assert.equal(closeObservations[0].timerRegistered, false, 'the first close observed the cleared platform timer');
  assert.equal(surfaceObservations.length, 2, 'both real surface cleanups ran despite the first fault');
  assert.equal(surfaceObservations[0].controllerDisposed, true, 'the faulting surface pass recorded the real cleanup first');
  assert.equal(surfaceObservations[0].repairSlotArmed, false);
  assert.equal(surfaceObservations[0].repairStatus, 'cancelled');
  assert.equal(surfaceObservations[0].timerRegistered, false);
  assert.equal(surfaceObservations[0].mapStillOwnsKey, true, 'the surface pass ran before the root cleared its map');
  assert.equal(surfaceObservations[1].controllerDisposed, true, 'the second real owner retired too');
  assert.equal(surfaceObservations[1].repairSlotArmed, false);
  assert.equal(surfaceObservations[1].repairStatus, 'cancelled');
  assert.equal(surfaceObservations[1].timerRegistered, false);
  assert.equal(closes.first, 1, 'the faulting external client closed exactly once');
  assert.equal(closes.second, 1, 'the second external client closed exactly once');
  assert.equal(firstController.diagnostics().disposed, true, 'the first controller is retired');
  assert.equal(secondController.diagnostics().disposed, true, 'the second controller is retired');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === firstRepairTimer.handle || entry.handle === secondRepairTimer.handle),
    false,
    'both genuine repair timers are cleared',
  );
  assert.equal(client.state.sessions.size, 0, 'the final private map is cleared');
  assert.deepEqual(client.state.tabOrder, [], 'the root resets its navigation order');
  assert.equal(client.state.activeTab, '');
  assert.equal(client.state._reconnecting, false);

  assert.equal(fixture.retirementReports.length, 1, 'the reporter ran exactly once');
  const reported = fixture.retirementReports[0];
  assert.equal(reported.length, 2, 'the reporter received exactly the two collected faults');
  assert.equal(reported[0], historyError, 'the history fault is reported first, in occurrence order');
  assert.equal(reported[1], surfaceError, 'the surface fault is reported second, in occurrence order');

  assert.doesNotThrow(() => fixture.runtime.retireRootResources(), 'a repeated root pass also reports rather than throws');
  assert.equal(fixture.retirementReports.length, 1, 'a repeated root pass adds no report');
  assert.equal(closes.first, 1, 'a repeated root pass never closes the retired channel again');
  assert.equal(closes.second, 1, 'a repeated root pass never closes the second channel again');
  assert.equal(client.state.sessions.size, 0);
});
// Compatibility control (expected to already pass on the baseline): with the
// optional adapter absent, the existing surface/map/navigation reset still runs
// and a non-Memda facade is never turned into a Memda owner.
test('private-root retirement without a history adapter keeps the existing surface/map reset and creates no Memda owner', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'example-session-ordinary-session';
  const facade = { id, title: 'ordinary session', meta: { type: 'terminal' } };
  client.state.sessions.set(id, facade);
  client.state.tabOrder = [id];
  client.state.activeTab = id;

  // The public Memda disposer has no owner for this facade and for a genuinely
  // absent id: it reports that it did nothing and must not initialize state.
  assert.equal(client.api.disposeSession(id, 'private-root-retired'), false, 'a non-Memda facade is not a Memda owner');
  assert.equal(client.api.disposeSession('example-session-absent-owner', 'private-root-retired'), false);
  assert.equal(facade.memdaState, undefined, 'ordinary disposal never creates private state');

  const fixture = rootOwnerRetirement(client, { omitHistoryAdapter: true });
  assert.equal(fixture.rootResources.disposeSessionHistory, undefined, 'the optional adapter is deliberately absent');

  fixture.runtime.retireRootResources();

  assert.equal(fixture.surfaceSeen.length, 1, 'the existing surface pass still ran for the one session');
  assert.equal(fixture.surfaceSeen[0], facade, 'the surface pass received the exact published facade');
  assert.equal(facade.memdaState, undefined, 'the root pass creates no Memda owner for a non-Memda facade');
  assert.equal(fixture.historyKeys.length, 0, 'no history adapter means no history retirement is attempted');
  assert.equal(client.state.sessions.size, 0, 'the existing map clear still happens');
  assert.deepEqual(client.state.tabOrder, [], 'the existing navigation reset still happens');
  assert.equal(client.state.activeTab, '');
  assert.equal(client.state.reviewingSessionId, null);
  assert.equal(client.state._reconnecting, false);
  assert.deepEqual(fixture.retirementReports, [], 'the compatible path reports no errors');

  fixture.runtime.retireRootResources();

  assert.equal(client.state.sessions.size, 0, 'a repeated compatible pass still clears nothing new');
  assert.deepEqual(fixture.retirementReports, [], 'a repeated compatible pass reports nothing new');
});
for (const frameShape of ['contract-3', 'legacy']) {
  test(`the websocket history entry cannot settle an HTTP fallback owner through a ${frameShape} frame`, async () => {
    let owner = null;
    try {
      owner = pendingHttpFallbackOwner();
      const forgedRowId = `forged-${frameShape}-websocket-row`;
      const before = historyContentSnapshot(owner.client, owner.id);
      const deadlinesBefore = owner.controller.diagnostics().deadlineCount;
      const historyRequestsBefore = historyRequests(owner.client).length;
      assert.ok(deadlinesBefore >= 1, 'the genuine HTTP operation owns a deadline');

      const frame = frameShape === 'contract-3'
        ? v3OperationFrame(owner.id, owner.operation, {
          messages: [{ role: 'user', content: 'forged websocket commit', historyRowUuid: forgedRowId }],
          coverage: { level: 'complete', authoritative: true, complete: true, generation: 41 },
          projection: { valid: true, epoch: 41, orderingEpoch: 17, status: 'healthy' },
          importProgress: { state: 'complete', ingestedBytes: 900, totalBytes: 900 },
        })
        : legacyOperationFrame(owner.id, owner.operation, {
          messages: [{ role: 'user', content: 'forged legacy websocket commit', historyRowUuid: forgedRowId }],
        });
      // Wire-supplied provenance claiming the delivery came from the HTTP fallback.
      // The default handleHistory entry is the WebSocket transport, so these fields
      // must not be able to choose the adapter.
      frame.source = 'http-fallback';
      frame.transport = 'http';

      owner.client.api.handleHistory(frame);

      assert.equal(
        owner.controller.operation(owner.operation.requestId).status, 'pending',
        'the genuine pending HTTP operation survives the foreign delivery',
      );
      assert.equal(owner.controller.pendingOperations().length, 1);
      assert.equal(
        owner.controller.diagnostics().deadlineCount, deadlinesBefore,
        'the genuine deadline count is unchanged',
      );
      assert.equal(
        owner.client.timerCount(15_000), deadlinesBefore,
        'no orphan 15s timer is armed or cleared by the foreign delivery',
      );
      assert.deepEqual(
        historyContentSnapshot(owner.client, owner.id), before,
        'a foreign-transport frame commits no messages, progress, projection or coverage',
      );
      assert.equal(
        owner.ws.messages.some((message) => message.historyRowUuid === forgedRowId), false,
        'the forged row is never rendered',
      );
      assert.equal(
        historyRequests(owner.client).length, historyRequestsBefore,
        'a foreign-transport frame requests no recovery',
      );

      // Positive control: the genuine HTTP closure still commits its own content
      // and clears its own deadline once the real response arrives.
      owner.heldFetch.resolve({
        ok: true,
        headers: frameShape === 'contract-3'
          ? historyEchoHeadersFromQuery(owner.fallbackUrl)
          : { get: () => null },
        json: async () => ({
          messages: [{ role: 'user', content: 'real HTTP owner rows', historyRowUuid: `real-${frameShape}-http-row` }],
          total: 1,
          has_more: false,
          ...(frameShape === 'contract-3'
            ? {
              projection: { valid: true, epoch: 52, orderingEpoch: 23, status: 'healthy' },
              importProgress: { state: 'complete', ingestedBytes: 1000, totalBytes: 1000 },
            }
            : {}),
        }),
      });
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(
        owner.ws.messages.some((message) => message.historyRowUuid === `real-${frameShape}-http-row`), true,
        'the real HTTP closure commits its own content',
      );
      assert.equal(
        owner.controller.operation(owner.operation.requestId).status, 'succeeded',
        'the real HTTP closure closes its own operation',
      );
      assert.equal(
        owner.controller.diagnostics().deadlines.some(
          (deadline) => deadline.requestId === owner.operation.requestId,
        ),
        false,
        'the real HTTP closure clears its own deadline',
      );
    } finally {
      if (owner) {
        owner.heldFetch.resolve({
          ok: true, headers: { get: () => null }, json: async () => ({ messages: [], total: 0 }),
        });
        owner.controller.dispose('worker-test-teardown');
      }
    }
  });
}
