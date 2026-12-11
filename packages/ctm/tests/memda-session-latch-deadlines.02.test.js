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
function historyHttpEcho(request) {
  const values = {
    'X-CTM-History-Request-Id': String(request.historyRequestId),
    'X-CTM-History-Contract-Version': String(request.historyContractVersion),
    'X-CTM-History-Cycle-Id': String(request.historyCycleId),
    'X-CTM-History-Mode': request.historyMode,
    'X-CTM-History-Cursor': encodeURIComponent(request.historyCursor || ''),
    'X-CTM-History-Requested-Generation': String(request.requestedGeneration),
    'X-CTM-History-Requested-Ordering-Generation': String(request.requestedOrderingGeneration),
  };
  return { get: (name) => values[name] ?? null };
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
// A stale callback must emit nothing at all: no history request and no diag or
// telemetry frame alongside it.
function sendEffects(client) {
  return { total: client.sent.length, historyRequests: historyRequests(client).length };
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
test('HTTP fallback admits an older server response by its exact local request id', async () => {
  const client = loadClient({
    sendResult: false,
    fetch: async (url) => ({
      ok: true,
      headers: { get() { return null; } },
      json: async () => String(url).startsWith('/api/session/messages?')
        ? ({
          messages: [{ role: 'user', content: 'legacy restored', historyRowUuid: 'legacy-1' }],
          total: 1,
          has_more: false,
        })
        : ({}),
    }),
  });
  const id = 'memda-http-legacy-heal';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });

  client.api.requestHistory(id, 'http-legacy-heal', { force: true });
  await new Promise((resolve) => setImmediate(resolve));

  const ws = client.api.getState(id);
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.messages[0].content, 'legacy restored');
  assert.equal(
    client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some(
      (event) => event.event === 'history_reply_legacy_contract',
    ),
    true,
  );
});
test('HTTP fallback carries projection epochs into an admitted healthy replacement', async () => {
  let fallbackUrl;
  const diagnostics = { anchors: { newest: 'restored-projection-row' }, warnings: [] };
  const client = loadClient({
    sendResult: false,
    fetch: async (url) => {
      if (!String(url).startsWith('/api/session/messages?')) return { ok: true, json: async () => ({}) };
      fallbackUrl = new URL(String(url), 'http://ctm.test');
      const params = fallbackUrl.searchParams;
      const headers = {
        'X-CTM-History-Request-Id': params.get('historyRequestId'),
        'X-CTM-History-Contract-Version': params.get('historyContractVersion'),
        'X-CTM-History-Cycle-Id': params.get('historyCycleId'),
        'X-CTM-History-Mode': params.get('historyMode'),
        'X-CTM-History-Cursor': encodeURIComponent(params.get('historyCursor') || ''),
        'X-CTM-History-Requested-Generation': params.get('requestedGeneration'),
        'X-CTM-History-Requested-Ordering-Generation': params.get('requestedOrderingGeneration'),
      };
      return {
        ok: true, headers: { get: (name) => headers[name] ?? null },
        json: async () => ({
          messages: [{ role: 'user', content: 'projected', historyRowUuid: 'restored-projection-row' }],
          total: '1', has_more: false,
          projection: { valid: true, epoch: 17, orderingEpoch: 6, status: 'healthy', diagnostics },
          epochAdvanced: true,
          // Body transport fields must not replace the registered operation or echoed headers.
          mode: 'prepend', historyRequestId: 12345, historyCycleId: 12345,
        }),
      };
    },
  });
  const id = 'memda-http-projection';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'http-projection', { force: true, watermark: false });
  await new Promise((resolve) => setImmediate(resolve));

  const ws = client.api.getState(id);
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.messages[0].historyRowUuid, 'restored-projection-row');
  assert.equal(ws._historyProjectionEpoch, 17, 'HTTP reconstruction retains the served projection epoch');
  assert.equal(ws._historyOrderingEpoch, 6);
  assert.equal(ws._historyProjectionStatus, 'healthy');
  assert.deepEqual(ws._historyProjectionDiagnostics, diagnostics);
  assert.equal(ws.historyOperationController.operation(Number(fallbackUrl.searchParams.get('historyRequestId'))).status, 'succeeded');
});
test('HTTP cursor-expired reply retains last-good rows and requests one watermark-free replacement', async () => {
  let fetches = 0;
  const client = loadClient({
    fetch: async (url) => {
      if (!String(url).startsWith('/api/session/messages?')) return { ok: true, json: async () => ({}) };
      fetches += 1;
      const params = new URL(String(url), 'http://ctm.test').searchParams;
      const headers = {
        'X-CTM-History-Request-Id': params.get('historyRequestId'),
        'X-CTM-History-Contract-Version': params.get('historyContractVersion'),
        'X-CTM-History-Cycle-Id': params.get('historyCycleId'),
        'X-CTM-History-Mode': params.get('historyMode'),
        'X-CTM-History-Cursor': encodeURIComponent(params.get('historyCursor') || ''),
        'X-CTM-History-Requested-Generation': params.get('requestedGeneration'),
        'X-CTM-History-Requested-Ordering-Generation': params.get('requestedOrderingGeneration'),
      };
      return {
        ok: true, headers: { get: (name) => headers[name] ?? null },
        json: async () => ({
          messages: [], total: 1, cursorStale: true, watermarkStale: true,
          error: 'cursor_expired', expiredReason: 'ordering_epoch_changed',
          projection: { valid: true, epoch: 8, orderingEpoch: 5 },
          resume: { mode: 'replace', projectionEpoch: 8, orderingEpoch: 5, newestKey: 'last-good', total: 1 },
        }),
      };
    },
  });
  const id = 'memda-http-expired';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'seed', { force: true, watermark: false });
  client.api.handleHistory({
    type: 'memda-history', id, historyRequestId: client.api.getState(id).historyRequestId,
    messages: [{ role: 'user', content: 'last good', historyRowUuid: 'last-good' }], total: 1,
    projection: { valid: true, epoch: 4, orderingEpoch: 3 },
  });
  client.api.requestHistory(id, 'http-expired', { force: true });
  assert.equal(client.sent.at(-1).mode, 'append');
  const requestsBefore = client.sent.filter((message) => message.type === 'memda-history-request').length;
  client.fireDeadline(15_000);
  await new Promise((resolve) => setImmediate(resolve));

  const ws = client.api.getState(id);
  const recovery = client.sent.filter((message) => message.type === 'memda-history-request').slice(requestsBefore);
  assert.equal(fetches, 1);
  assert.equal(recovery.length, 1, 'the HTTP expiry keeps the existing single replacement recovery');
  assert.equal(recovery[0].mode, 'replace');
  assert.equal(recovery[0].reason, 'memda-history-cursor-expired', 'resume metadata selects the existing expiry recovery');
  assert.equal(recovery[0].historyWatermark, undefined);
  assert.equal(recovery[0].around, undefined);
  assert.equal(ws.messages[0].historyRowUuid, 'last-good');
  assert.equal(ws._durableHistoryRows[0].historyRowUuid, 'last-good');
  assert.equal(ws.historyStatus, 'loading');
  assert.notEqual(ws.historyConfirmedEmpty, true);
});
test('HTTP fallback retains legacy success with absent or malformed optional recovery metadata', async () => {
  for (const optional of [
    {},
    { projection: [], resume: [], expiredReason: {}, error: 4, cursorStale: 'true', watermarkStale: 1, epochAdvanced: 'true' },
    { projection: null, resume: 'replace', expiredReason: '', error: '', cursorStale: false, watermarkStale: false, epochAdvanced: false },
  ]) {
    const client = loadClient({
      sendResult: false,
      fetch: async () => ({
        ok: true, headers: { get: () => null },
        json: async () => ({
          messages: [{ role: 'user', content: 'legacy', historyRowUuid: 'optional-legacy' }],
          total: 1, has_more: false, ...optional,
        }),
      }),
    });
    const id = 'memda-http-optional';
    client.state.sessions.set(id, { id, meta: { type: 'memda' } });
    client.api.requestHistory(id, 'http-optional', { force: true, watermark: false });
    await new Promise((resolve) => setImmediate(resolve));
    const ws = client.api.getState(id);
    assert.equal(ws.historyStatus, 'loaded');
    assert.equal(ws.messages[0].historyRowUuid, 'optional-legacy');
    assert.equal(ws._historyOrderingEpoch, 0);
    assert.equal(ws._historyProjectionStatus, undefined);
    assert.equal(client.sent.filter((message) => message.type === 'memda-history-request').length, 1);
  }
});
test('HTTP fallback breaker stops after two consecutive transport failures', async () => {
  let fetches = 0;
  const client = loadClient({
    sendResult: false,
    fetch: async () => {
      fetches += 1;
      return { ok: false, status: 503, json: async () => ({}) };
    },
  });
  const id = 'memda-http-breaker';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    client.api.requestHistory(id, `attempt-${attempt}`, { force: true });
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.equal(fetches, 2);
  assert.equal(client.api.getState(id)._historyFallbackFailures, 2);
});
// fetchHistoryFallbackHttp serves a DIFFERENT store (`/api/session/messages?
// compact=conversation`) than the WS-driven memda-history push, and it does not
// necessarily echo importProgress even when the last known state was mid-import.
// handleHistory sets lifecycle.importProgress to null whenever the message it is given
// lacks the field — the fallback must forward the LAST known non-null value instead of
// letting an in-progress-import banner flicker to "unknown" just because a reply happened
// to take the fallback path.
test('HTTP fallback preserves the last known importProgress when its own reply omits it', async () => {
  let importingBody = true;
  const client = loadClient({
    sendResult: false,
    fetch: async () => ({
      ok: true,
      headers: { get() { return null; } },
      json: async () => (importingBody
        ? {
          messages: [{ role: 'user', content: 'mid-import row', historyRowUuid: 'import-row-1' }],
          total: 1,
          has_more: false,
          importProgress: { state: 'importing', ingestedBytes: 100, totalBytes: 1000 },
        }
        : {
          messages: [{ role: 'user', content: 'mid-import row', historyRowUuid: 'import-row-1' }],
          total: 1,
          has_more: false,
        }),
    }),
  });
  const id = 'memda-http-import-progress';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });

  client.api.requestHistory(id, 'import-progress-seed', { force: true });
  await new Promise((resolve) => setImmediate(resolve));
  let ws = client.api.getState(id);
  assert.equal(ws.historyLifecycle.importProgress.state, 'importing');

  importingBody = false;
  client.api.requestHistory(id, 'import-progress-refetch', { force: true });
  await new Promise((resolve) => setImmediate(resolve));
  ws = client.api.getState(id);
  assert.ok(ws.historyLifecycle.importProgress, 'a fallback reply lacking importProgress must not null it out');
  assert.equal(ws.historyLifecycle.importProgress.state, 'importing');
});
test('returning to a visible tab immediately retries degraded history', () => {
  const client = loadClient();
  const id = 'memda-visible-heal';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'visible-heal', { force: true });
  client.api.handleHistory({
    type: 'memda-history', id,
    historyRequestId: client.api.getState(id).historyRequestId,
    messages: [{ role: 'user', content: 'stale but usable', historyRowUuid: 'visible-stale-1' }], total: 1,
    degraded: true, degradedReason: 'freshness_gate',
  });
  const before = client.sent.filter((message) => message.type === 'memda-history-request').length;

  client.document.visibilityState = 'visible';
  client.listeners.get('visibilitychange')();

  assert.equal(
    client.sent.filter((message) => message.type === 'memda-history-request').length,
    before + 1,
  );
  assert.equal(client.sent.at(-1).type, 'memda-history-request');
  assert.match(client.sent.at(-1).reason, /visible-retry/);
  // (client half): noCache:true was making this retry skip the
  // exact fresh row-store lane that could heal the degraded read — the
  // visibility retry's emitted memda-history-request payload no longer
  // carries a noCache key at all.
  assert.equal('noCache' in client.sent.at(-1), false);
});
test('automatic degraded-history retries stop after four attempts', () => {
  const client = loadClient();
  const id = 'memda-bounded-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'bounded-retry-initial', { force: true });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    client.api.handleHistory({
      type: 'memda-history', id,
      historyRequestId: client.api.getState(id).historyRequestId || 1,
      messages: [{ role: 'user', content: 'stale', historyRowUuid: 'bounded-stale-1' }], total: 1,
      degraded: true, degradedReason: 'pool_paused',
    });
    assert.equal(client.hasTimer(30_000), true);
    client.fireDeadline(30_000);
    // (client half): the auto-retry used to send noCache:true,
    // which made the server skip the exact fresh row-store lane that could
    // heal the degraded read (server half: options.noCache === true skips
    // that read entirely) — cadence/cap unchanged, but the emitted payload
    // no longer asks to skip it.
    const retryRequest = client.sent.filter((message) => message.type === 'memda-history-request').at(-1);
    assert.match(retryRequest.reason, /history-auto-retry/);
    assert.equal('noCache' in retryRequest, false);
  }

  client.api.handleHistory({
    type: 'memda-history', id,
    historyRequestId: client.api.getState(id).historyRequestId,
    messages: [{ role: 'user', content: 'still stale', historyRowUuid: 'bounded-stale-1' }], total: 1,
    degraded: true, degradedReason: 'pool_paused',
  });
  assert.equal(client.hasTimer(30_000), false);
  assert.equal(client.api.getState(id)._historyAutoRetryAttempts, 4);
});
test('a superseded HTTP response cannot adopt the newer websocket operation echoed by v3 headers', async () => {
  const { client, id, ws, controller, heldFetch, supersede } = supersededHttpFallbackFixture();
  const newer = supersede();
  const before = ownedHistorySnapshot(client, id);

  // Adversarial transport reply: these headers intentionally echo the newer WS owner.
  heldFetch.resolve({
    ok: true,
    headers: historyHttpEcho(newer),
    json: async () => ({
      messages: [{ role: 'user', content: 'obsolete HTTP rows', historyRowUuid: 'obsolete-http-row' }],
      total: 1, has_more: false,
      projection: { valid: true, epoch: 19, orderingEpoch: 11, status: 'healthy' },
      importProgress: { state: 'complete', ingestedBytes: 1000, totalBytes: 1000 },
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(ownedHistorySnapshot(client, id), before);
  assert.equal(controller.operation(newer.historyRequestId).status, 'pending');
  assert.equal(client.hasTimer(15_000), true);
  assert.equal(ws._historyFallbackInFlight, false, 'only the obsolete attempt marker releases');
});
for (const boundary of ['fetch', 'json']) {
  test(`a superseded HTTP ${boundary} rejection cannot mutate the newer history owner`, async () => {
    const { client, id, ws, controller, heldFetch, supersede } = supersededHttpFallbackFixture();
    const heldJson = heldHistoryPromise();
    if (boundary === 'json') {
      const jsonEntered = heldHistoryPromise();
      heldFetch.resolve({
        ok: true, headers: { get: () => null },
        json: () => { jsonEntered.resolve(); return heldJson.promise; },
      });
      await jsonEntered.promise;
    }
    const newer = supersede();
    const before = ownedHistorySnapshot(client, id);

    (boundary === 'fetch' ? heldFetch : heldJson).reject(new Error(`obsolete_${boundary}_failure`));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(ownedHistorySnapshot(client, id), before);
    assert.equal(controller.operation(newer.historyRequestId).status, 'pending');
    assert.equal(client.hasTimer(15_000), true);
    assert.equal(ws._historyFallbackInFlight, false);
  });
}
test('an old legacy HTTP body cannot enter a replacement same-SID controller with recurring request ids', async () => {
  const heldJson = heldHistoryPromise();
  const jsonEntered = heldHistoryPromise();
  const options = {
    sendResult: false,
    fetch: async (url) => String(url).startsWith('/api/session/messages?')
      ? {
        ok: true, headers: { get: () => null },
        json: () => { jsonEntered.resolve(); return heldJson.promise; },
      }
      : { ok: true, json: async () => ({}) },
  };
  const client = loadClient(options);
  const id = 'memda-http-replaced-session';
  const originalSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, originalSession);
  client.api.requestHistory(id, 'old-session-http', { force: true, watermark: false });
  await jsonEntered.promise;
  const originalWs = originalSession.memdaState;
  const originalController = originalWs.historyOperationController;
  const originalOperation = originalController.pendingOperations()[0];
  assert.equal(originalOperation.transport, 'http');

  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  options.sendResult = true;
  seedOwnedHistory(client, id, 'replacement-owned-row');
  client.api.requestHistory(id, 'replacement-pending', { force: true, watermark: false });
  const replacementWs = replacementSession.memdaState;
  const replacementController = replacementWs.historyOperationController;
  const replacementOperation = replacementController.pendingOperations()[0];
  assert.notEqual(replacementSession, originalSession);
  assert.notEqual(replacementWs, originalWs);
  assert.notEqual(replacementController, originalController);
  assert.equal(replacementOperation.requestId, originalOperation.requestId, 'numeric ids recur across controllers');
  const before = ownedHistorySnapshot(client, id);
  const replacementInflight = replacementWs._historyFallbackInFlight;

  heldJson.resolve({
    messages: [{ role: 'user', content: 'removed session rows', historyRowUuid: 'removed-session-row' }],
    total: 1, has_more: false,
    projection: { valid: true, epoch: 99, orderingEpoch: 99 },
    importProgress: { state: 'complete', ingestedBytes: 1000, totalBytes: 1000 },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(ownedHistorySnapshot(client, id), before);
  assert.equal(replacementController.operation(replacementOperation.requestId).status, 'pending');
  assert.equal(replacementWs._historyFallbackInFlight, replacementInflight);
  assert.equal(originalWs._historyFallbackInFlight, true, 'a removed session is no longer the inflight owner');
});
test('an owned HTTP response with a mismatched v3 request id fails only its captured fallback', async () => {
  const { client, id, ws, controller, fallbackId, heldFetch } = supersededHttpFallbackFixture();
  const failedWebsocket = client.sent.filter((message) => message.type === 'memda-history-request').at(-1);
  assert.notEqual(failedWebsocket.historyRequestId, fallbackId);
  const before = ownedHistorySnapshot(client, id);

  heldFetch.resolve({
    ok: true, headers: historyHttpEcho(failedWebsocket),
    json: async () => ({
      messages: [{ role: 'user', content: 'wrong HTTP owner', historyRowUuid: 'wrong-owner-row' }],
      total: 1, has_more: false,
      projection: { valid: true, epoch: 22, orderingEpoch: 15 },
      importProgress: { state: 'complete', ingestedBytes: 1000, totalBytes: 1000 },
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  const after = ownedHistorySnapshot(client, id);
  assert.deepEqual(after.messages, before.messages);
  assert.deepEqual(after.durableRows, before.durableRows);
  assert.deepEqual(after.lifecycle.importProgress, before.lifecycle.importProgress);
  assert.equal(after.projectionEpoch, before.projectionEpoch);
  assert.equal(after.orderingEpoch, before.orderingEpoch);
  assert.deepEqual(after.projectionDiagnostics, before.projectionDiagnostics);
  assert.equal(ws._historyFallbackFailures, 1);
  assert.equal(ws.historyStatus, 'error');
  assert.equal(controller.operation(fallbackId).status, 'failed');
  assert.equal(controller.operation(failedWebsocket.historyRequestId).status, 'failed');
  assert.equal(ws._historyFallbackInFlight, false);
});
// Regression (latch-deadline gate): the fixture's DEFAULT clock has to be
// deterministic too, not only the explicit `options.now` path. Production
// setHistoryRepairState reads Date.now() twice — once to stamp
// `_historyRepairStateSince` and once for the remaining escalation delay — so a
// real VM Date makes the armed delay `10000 - (real elapsed ms)`. Canonical RED
// on the unchanged fixture failed on the epoch half (actual stateSince
// 1792120139016 / 1792120139517 against expected 1700000000000) while both
// attempts read the same millisecond, so both delays were 10000; the delay half
// is the same defect's timing-dependent half and read 9999 only under the
// separate injected +1ms-per-Date.now() diagnostic. One fixed synthetic epoch
// settles both halves without touching the delay arithmetic.
test('the default loadClient VM clock is a fixed synthetic epoch, so a genuine repair escalation arms exactly 10000ms', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-repair-banner-default-clock';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armRepairEscalation(client, id, 'default-clock-escalation');
  const escalationDelays = client.timerEntries()
    .filter((entry) => entry.handle === ws._historyRepairTimer)
    .map((entry) => entry.delay);
  assert.deepEqual(
    { stateSince: ws._historyRepairStateSince, escalationDelays },
    { stateSince: 1_700_000_000_000, escalationDelays: [10_000] },
    'the default VM clock is the fixed synthetic epoch, so the escalation deadline is exactly 10000ms',
  );
});
test('a detached repair deadline callback cannot clear or complete a same-SID replacement repair slot', () => {
  const client = seededClient();
  const id = client.id;
  const original = armRepairOwner(client, id, 'detached-repair-owner');
  const staleTimer = client.takeTimer(30_000);
  assert.equal(staleTimer.handle, original.entry.timer);

  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  const replacement = armRepairOwner(client, id, 'replacement-repair-owner');
  assert.notEqual(replacement.ws, original.ws);
  assert.equal(
    replacement.operation.requestId,
    original.operation.requestId,
    'repair request ids genuinely recur per owner',
  );
  assert.equal(
    replacement.operation.deadlineKey,
    original.operation.deadlineKey,
    'the replacement arms under the exact same deadline key',
  );
  const sendsBefore = sendEffects(client);
  const before = ownerEffects(client, id);

  client.invokeTimer(staleTimer);

  assert.equal(
    replacement.ws._requestDeadlines[replacement.operation.deadlineKey],
    replacement.entry,
    'the replacement keeps its exact current deadline entry and handle',
  );
  assert.equal(replacement.ws._historyReprojectPending, true, 'the replacement repair stays pending');
  assert.equal(replacement.operation.status, 'pending', 'the replacement repair registry is not completed');
  assert.equal(replacement.ws._historyRepairRegistry.activeRequestId, replacement.operation.requestId);
  assert.deepEqual(sendEffects(client), sendsBefore, 'an obsolete repair callback sends nothing');
  assert.deepEqual(ownerEffects(client, id), before);
});
test('a completed and rearmed repair deadline keeps its exact new slot when the old callback fires', () => {
  const client = seededClient();
  const id = client.id;
  const first = armRepairOwner(client, id, 'rearm-first-repair');
  const staleTimer = client.takeTimer(30_000);
  assert.equal(staleTimer.handle, first.entry.timer);

  client.api.handleHistoryReprojectResult({
    type: 'memda-history-reproject-result',
    id,
    requestId: first.operation.requestId,
    status: 'repaired',
  });
  assert.equal(
    first.ws._requestDeadlines[first.operation.deadlineKey],
    undefined,
    'normal completion releases the old exact entry',
  );

  const second = armRepairOwner(client, id, 'rearm-second-repair');
  assert.notEqual(second.operation.requestId, first.operation.requestId);
  assert.notEqual(second.operation.deadlineKey, first.operation.deadlineKey);
  const sendsBefore = sendEffects(client);
  const before = ownerEffects(client, id);

  client.invokeTimer(staleTimer);

  assert.equal(second.ws._requestDeadlines[second.operation.deadlineKey], second.entry);
  assert.equal(second.operation.status, 'pending');
  assert.equal(second.ws._historyReprojectPending, true);
  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback sends nothing for the rearmed repair');
  assert.deepEqual(ownerEffects(client, id), before);
});
test('an attached and refreshed repair deadline owner still times out and releases its exact slot', () => {
  const client = seededClient();
  const id = client.id;
  const session = client.state.sessions.get(id);
  const attached = armRepairOwner(client, id, 'attached-repair-owner');
  const attachedTimer = client.takeTimer(30_000);

  client.fireTimer(attachedTimer);

  assert.equal(attached.ws._requestDeadlines[attached.operation.deadlineKey], undefined);
  assert.equal(attached.operation.status, 'timed_out');
  assert.equal(attached.ws._historyReprojectPending, false);
  assert.equal(attached.ws.historyRepairState, 'failed');
  assert.match(attached.ws.historyIntegrityError, /timed out/i);

  const refreshed = { ...session, meta: { ...session.meta, label: 'refreshed presentation' } };
  client.state.sessions.set(id, refreshed);
  assert.notEqual(refreshed, session);
  assert.equal(refreshed.memdaState, attached.ws, 'the refreshed shell retains the exact ws');

  const refreshedRepair = armRepairOwner(client, id, 'refreshed-repair-owner');
  const refreshedTimer = client.takeTimer(30_000);

  client.fireTimer(refreshedTimer);

  assert.equal(refreshedRepair.ws._requestDeadlines[refreshedRepair.operation.deadlineKey], undefined);
  assert.equal(refreshedRepair.operation.status, 'timed_out');
  assert.equal(refreshedRepair.ws._historyReprojectPending, false);
  assert.match(refreshedRepair.ws.historyIntegrityError, /timed out/i);
});
test('a stale automatic degraded-history retry callback cannot dispatch into a same-SID replacement', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-auto-retry-detached';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const original = armDegradedAutoRetry(client, id, 'auto-retry-detached');
  const staleTimer = client.takeTimer(30_000);
  assert.equal(original._historyAutoRetryTimer, staleTimer.handle);

  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  // Deliberately no getState(id) here: getState always provisions the session's
  // private state and its history operation controller before returning
  // (memda-session.js:688), so reading it would itself create the very state
  // this test says the stale callback must not create.
  assert.equal(
    replacementSession.memdaState === undefined,
    true,
    'a fresh replacement session has no private state yet',
  );
  const sendsBefore = sendEffects(client);
  const timersBefore = timerHandles(client);
  const before = ownerEffects(client, id);
  assert.equal(before.present, false, 'the untouched replacement has no private state to snapshot');

  client.invokeTimer(staleTimer);

  assert.equal(
    replacementSession.memdaState === undefined,
    true,
    'the stale callback never initializes the replacement private state or its controller',
  );
  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback dispatches nothing to the replacement');
  assert.deepEqual(timerHandles(client), timersBefore, 'the stale callback arms nothing for the replacement');
  assert.deepEqual(ownerEffects(client, id), before);
  assert.equal(original._historyAutoRetryAttempts || 0, 0, 'a callback that lost its owner never spends an attempt');
  assert.equal(original._historyAutoRetryTimer, staleTimer.handle, 'a callback that lost its owner keeps its own slot');
});
test('a stale automatic degraded-history retry callback cannot recreate or mutate a removed session', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-auto-retry-removed';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const original = armDegradedAutoRetry(client, id, 'auto-retry-removed');
  const staleTimer = client.takeTimer(30_000);
  const sendsBefore = sendEffects(client);
  const timersBefore = timerHandles(client);

  client.state.sessions.delete(id);

  client.invokeTimer(staleTimer);

  assert.equal(client.state.sessions.has(id), false, 'a removed session is not recreated');
  assert.deepEqual(sendEffects(client), sendsBefore, 'a removed session dispatches nothing');
  assert.deepEqual(timerHandles(client), timersBefore, 'a removed session arms nothing');
  assert.equal(original._historyAutoRetryAttempts || 0, 0, 'a removed owner is not mutated');
  assert.equal(original._historyAutoRetryTimer, staleTimer.handle, 'a removed owner keeps its own slot');
});
