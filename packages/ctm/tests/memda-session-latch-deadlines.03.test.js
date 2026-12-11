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
// Terminal-session cleanup (D4/D6/H2). `disposeSession` is the public terminal
// boundary for a session: it must release every legacy history deadline the
// session owns — the generic wsRequest repair deadline, the automatic degraded
// retry, the durable-floor retry, and the repair-banner escalation — and not
// only the controller's own per-operation deadlines, while keeping the exact
// published ws/controller pointer for compatibility.
//
// Each family is its own test so an early failure cannot hide another family's
// failure. The "inert callback" step is a deliberate callback-admission stress
// (`invokeTimer`): it runs the captured production callback after its owner/slot
// was released and asserts the callback itself is inert. It is NOT a proof about
// native timer cancellation — the platform's own timer steps abort a cleared
// timer before its callback runs.
// ---------------------------------------------------------------------------

function historyCleanupSnapshot(client, id) {
  return {
    effects: ownerEffects(client, id),
    sends: sendEffects(client),
    timers: timerHandles(client),
  };
}
function assertReleasedCallbackIsInert(client, id, entry) {
  const before = historyCleanupSnapshot(client, id);
  assert.doesNotThrow(() => client.invokeTimer(entry), 'a released callback must not throw');
  assert.deepEqual(
    historyCleanupSnapshot(client, id),
    before,
    'a released callback admits no further effects',
  );
}
test('a cancelled automatic retry callback cannot clear or dispatch for a rearmed degraded owner', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-auto-retry-rearmed';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armDegradedAutoRetry(client, id, 'auto-retry-rearmed-first');
  const staleTimer = client.takeTimer(30_000);
  assert.equal(ws._historyAutoRetryTimer, staleTimer.handle);

  // A valid healthy replace answers the next request and cancels the armed retry.
  assert.equal(client.api.requestHistory(id, 'healthy-after-degraded', { force: true, watermark: false }), true);
  client.api.handleHistory(historyReplyFor(lastHistoryRequest(client), {
    total: 1,
    messages: [{ role: 'user', content: 'healthy row', historyRowUuid: 'auto-retry-healthy-row' }],
  }));
  assert.equal(ws._historyAutoRetryTimer, 0, 'a healthy reply cancels the armed retry');
  assert.equal(client.timerEntries(30_000).length, 0);

  // A second genuine degraded reply re-arms the retry on the same owner.
  assert.equal(client.api.requestHistory(id, 'degraded-again', { force: true, watermark: false }), true);
  deliverDegradedHistory(client, id, 'auto-retry-rearmed-row');
  const rearmed = client.takeTimer(30_000);
  assert.notEqual(rearmed.handle, staleTimer.handle);
  assert.equal(ws._historyAutoRetryTimer, rearmed.handle);
  const sendsBefore = sendEffects(client);

  client.invokeTimer(staleTimer);

  assert.equal(ws._historyAutoRetryTimer, rearmed.handle, 'the rearmed slot is not cleared by the stale callback');
  assert.equal(ws._historyAutoRetryAttempts || 0, 0, 'the stale callback never spends a retry attempt');
  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback never dispatches an extra retry');
  assert.deepEqual(client.timerEntries(30_000).map((entry) => entry.handle), [rearmed.handle]);
});
test('an attached and refreshed automatic retry owner dispatches one ordinary bounded retry', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-auto-retry-retained';
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  const ws = armDegradedAutoRetry(client, id, 'auto-retry-retained');

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt === 3) {
      const refreshed = { ...session, meta: { ...session.meta, label: 'refreshed presentation' } };
      client.state.sessions.set(id, refreshed);
      assert.notEqual(refreshed, session);
      assert.equal(refreshed.memdaState, ws, 'the refreshed shell retains the exact ws');
      assert.equal(refreshed.memdaState.historyOperationController, ws.historyOperationController);
    }
    const timer = client.takeTimer(30_000);
    // A retry legitimately emits its history request and may also emit a
    // client-diag frame alongside it, so count the actual history requests —
    // the ordinary retry is exactly one of them per attempt.
    const requestsBefore = historyRequests(client).length;

    client.fireTimer(timer);

    assert.equal(
      historyRequests(client).length,
      requestsBefore + 1,
      `attempt ${attempt} dispatches exactly one retry`,
    );
    const retry = lastHistoryRequest(client);
    assert.match(retry.reason, /^history-auto-retry:/);
    assert.equal('noCache' in retry, false, 'the ordinary retry keeps its existing payload policy');
    assert.equal(ws._historyAutoRetryAttempts, attempt);
    if (attempt < 4) deliverDegradedHistory(client, id, `auto-retry-bound-${attempt}`);
  }

  deliverDegradedHistory(client, id, 'auto-retry-bound-fifth');
  assert.equal(client.timerEntries(30_000).length, 0, 'the fifth degraded reply is refused by the four-attempt bound');
  assert.equal(ws._historyAutoRetryAttempts, 4);
});
test('a stale durable-floor retry callback cannot dispatch into a same-SID replacement', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-floor-retry-detached';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const original = armFloorRetry(client, id, 'floor-detached');
  const staleTimer = client.takeTimer(1500);
  assert.equal(original._historyFloorRetryTimer, staleTimer.handle);

  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  const sendsBefore = sendEffects(client);
  const before = ownerEffects(client, id);
  const timersBefore = timerHandles(client);

  client.invokeTimer(staleTimer);

  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback dispatches nothing to the replacement');
  assert.deepEqual(ownerEffects(client, id), before);
  assert.deepEqual(timerHandles(client), timersBefore, 'the stale callback arms nothing for the replacement');
  assert.equal(original._historyFloorRetryTimer, staleTimer.handle, 'a callback that lost its owner keeps its own slot');
  assert.equal(original._historyFloorRetryCount, 1, 'a callback that lost its owner never spends an attempt');
});
test('a stale durable-floor retry callback cannot recreate or dispatch for a removed session', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-floor-retry-removed';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const original = armFloorRetry(client, id, 'floor-removed');
  const staleTimer = client.takeTimer(1500);
  const sendsBefore = sendEffects(client);
  const timersBefore = timerHandles(client);

  client.state.sessions.delete(id);

  client.invokeTimer(staleTimer);

  assert.equal(client.state.sessions.has(id), false, 'a removed session is not recreated');
  assert.deepEqual(sendEffects(client), sendsBefore, 'a removed session dispatches nothing');
  assert.deepEqual(timerHandles(client), timersBefore, 'a removed session arms nothing');
  assert.equal(original._historyFloorRetryTimer, staleTimer.handle, 'a removed owner is not mutated');
  assert.equal(original._historyFloorRetryCount, 1, 'a removed owner never spends an attempt');
});
test('a stale durable-floor retry callback cannot clear a rearmed slot', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-floor-retry-rearmed';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armFloorRetry(client, id, 'floor-rearmed');
  const staleTimer = client.takeTimer(1500);

  rejectDurableFloor(client, id, 'floor-rearmed-second');
  const rearmed = client.takeTimer(4500);
  assert.equal(ws._historyFloorRetryCount, 2);
  assert.equal(ws._historyFloorRetryTimer, rearmed.handle);
  assert.equal(client.timerEntries(1500).length, 0, 'the superseded 1500ms slot was genuinely cleared');
  const sendsBefore = sendEffects(client);
  const rowsBefore = ws.messages;

  client.invokeTimer(staleTimer);

  assert.equal(ws._historyFloorRetryTimer, rearmed.handle, 'the rearmed slot is not cleared by the stale callback');
  assert.equal(ws._historyFloorRetryCount, 2);
  assert.equal(ws.messages, rowsBefore, 'the stale callback does not rebuild the current rows');
  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback never dispatches an extra retry');
  assert.equal(client.timerEntries(4500).length, 1);
});
test('an attached and refreshed durable-floor retry owner keeps its watermark-free noCache payload', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-floor-retry-retained';
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  const ws = armFloorRetry(client, id, 'floor-retained');
  const attachedTimer = client.takeTimer(1500);

  client.fireTimer(attachedTimer);

  let retry = lastHistoryRequest(client);
  assert.equal(retry.reason, 'history-floor-retry:durable_floor_preserved');
  assert.equal(retry.mode, 'replace', 'watermark:false keeps the retry a newest-page replace');
  assert.equal(retry.noCache, true);
  assert.equal('historyWatermark' in retry, false);
  assert.equal(ws._historyFloorRetryTimer, null);
  assert.equal(ws._historyFloorRetryCount, 1, 'dispatching the retry never spends an extra attempt');

  const refreshed = { ...session, meta: { ...session.meta, label: 'refreshed presentation' } };
  client.state.sessions.set(id, refreshed);
  assert.notEqual(refreshed, session);
  assert.equal(refreshed.memdaState, ws, 'the refreshed shell retains the exact ws');

  rejectDurableFloor(client, id, 'floor-retained-second');
  const rearmedTimer = client.takeTimer(4500);
  client.fireTimer(rearmedTimer);

  retry = lastHistoryRequest(client);
  assert.equal(retry.reason, 'history-floor-retry:durable_floor_preserved');
  assert.equal(retry.mode, 'replace');
  assert.equal(retry.noCache, true);
  assert.equal('historyWatermark' in retry, false);
  assert.equal(ws._historyFloorRetryCount, 2);
});
test('a detached repair-escalation callback cannot escalate or touch a same-SID replacement owner', () => {
  const clock = { now: 1_700_000_000_000 };
  const client = loadClient({ httpFallback: false, now: () => clock.now });
  const id = 'memda-repair-banner-detached';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const original = armRepairEscalation(client, id, 'banner-detached');
  const staleTimer = client.takeTimer(10_000);

  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  const replacement = armRepairEscalation(client, id, 'banner-replacement');
  const replacementTimer = client.takeTimer(10_000);
  assert.notEqual(replacement, original);
  assert.equal(replacement._historyRepairTimer, replacementTimer.handle);
  const sendsBefore = sendEffects(client);
  const before = ownerEffects(client, id);
  const timersBefore = timerHandles(client);

  clock.now += 10_000;
  client.invokeTimer(staleTimer);

  assert.equal(replacement._historyRepairTimer, replacementTimer.handle, 'the replacement keeps its exact escalation slot');
  assert.equal(replacement.historyRepairWarning, 'Refreshing view…');
  assert.equal(replacement._historyRepairEscalated, false, 'the replacement is not escalated');
  assert.equal(replacement.historyRepairState, 'rebuilding');
  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback sends nothing for the replacement');
  assert.deepEqual(timerHandles(client), timersBefore, 'the stale callback re-arms nothing');
  assert.deepEqual(ownerEffects(client, id), before);
  assert.equal(original._historyRepairEscalated, false, 'a callback that lost its owner is inert');
  assert.equal(original.historyRepairWarning, 'Refreshing view…');
  assert.equal(original._historyRepairTimer, staleTimer.handle);
});
test('a detached repair-escalation callback cannot escalate a removed session owner', () => {
  const clock = { now: 1_700_000_000_000 };
  const removedClient = loadClient({ httpFallback: false, now: () => clock.now });
  const removedId = 'memda-repair-banner-removed';
  removedClient.state.sessions.set(removedId, { id: removedId, meta: { type: 'memda' } });
  const removedOwner = armRepairEscalation(removedClient, removedId, 'banner-removed');
  const removedTimer = removedClient.takeTimer(10_000);
  const removedSendsBefore = sendEffects(removedClient);
  const removedTimersBefore = timerHandles(removedClient);

  removedClient.state.sessions.delete(removedId);
  clock.now += 10_000;
  removedClient.invokeTimer(removedTimer);

  assert.equal(removedClient.state.sessions.has(removedId), false, 'a removed session is not recreated');
  assert.deepEqual(sendEffects(removedClient), removedSendsBefore, 'a removed session sends nothing');
  assert.deepEqual(timerHandles(removedClient), removedTimersBefore, 'a removed session re-arms nothing');
  assert.equal(removedOwner._historyRepairEscalated, false, 'a removed owner is not escalated by its old callback');
  assert.equal(removedOwner.historyRepairWarning, 'Refreshing view…');
  assert.equal(removedOwner._historyRepairTimer, removedTimer.handle);
});
test('a stale repair-escalation callback cannot clear or overwrite a rearmed slot and warning', () => {
  const clock = { now: 1_700_000_000_000 };
  const client = loadClient({ httpFallback: false, now: () => clock.now });
  const id = 'memda-repair-banner-rearmed';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armRepairEscalation(client, id, 'banner-rearm-first');
  const staleTimer = client.takeTimer(10_000);
  const stateSince = ws._historyRepairStateSince;

  armRepairEscalation(client, id, 'banner-rearm-second');
  const rearmed = client.takeTimer(10_000);
  assert.notEqual(rearmed.handle, staleTimer.handle);
  assert.equal(ws._historyRepairTimer, rearmed.handle);
  assert.equal(ws._historyRepairStateSince, stateSince, 'the same-state rearm keeps the escalation clock');
  const sendsBefore = sendEffects(client);

  clock.now += 10_000;
  client.invokeTimer(staleTimer);

  assert.equal(ws._historyRepairTimer, rearmed.handle, 'the rearmed escalation slot survives the stale callback');
  assert.equal(ws._historyRepairEscalated, false, 'the stale callback never escalates');
  assert.equal(ws.historyRepairWarning, 'Refreshing view…', 'the stale callback never overwrites the warning');
  assert.equal(ws.historyRepairState, 'rebuilding');
  assert.deepEqual(sendEffects(client), sendsBefore, 'the stale callback sends nothing for the rearmed warning');
  assert.equal(client.timerEntries(10_000).length, 1, 'only the genuine rearmed escalation timer remains');
});
test('an attached and refreshed repair-escalation owner still escalates and releases its exact slot', () => {
  const clock = { now: 1_700_000_000_000 };
  const client = loadClient({ httpFallback: false, now: () => clock.now });
  const id = 'memda-repair-banner-retained';
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  const ws = armRepairEscalation(client, id, 'banner-retained');
  const attachedTimer = client.takeTimer(10_000);

  clock.now += 10_000;
  client.fireTimer(attachedTimer);

  assert.equal(ws._historyRepairTimer, 0, 'the attached escalation releases its exact slot');
  assert.equal(ws._historyRepairEscalated, true);
  assert.equal(ws.historyRepairWarning, 'Still refreshing');
  assert.equal(ws.historyRepairState, 'rebuilding');
  assert.equal(client.timerEntries(10_000).length, 0);

  const refreshedClock = { now: 1_700_000_000_000 };
  const refreshedClient = loadClient({ httpFallback: false, now: () => refreshedClock.now });
  const refreshedSession = { id, meta: { type: 'memda', label: 'original presentation' } };
  refreshedClient.state.sessions.set(id, refreshedSession);
  const refreshedWs = armRepairEscalation(refreshedClient, id, 'banner-refreshed');
  const refreshedTimer = refreshedClient.takeTimer(10_000);
  const refreshed = { ...refreshedSession, meta: { ...refreshedSession.meta, label: 'refreshed presentation' } };
  refreshedClient.state.sessions.set(id, refreshed);
  assert.notEqual(refreshed, refreshedSession);
  assert.equal(refreshed.memdaState, refreshedWs);

  refreshedClock.now += 10_000;
  refreshedClient.fireTimer(refreshedTimer);

  assert.equal(refreshedWs._historyRepairTimer, 0, 'the refreshed owner still releases its exact slot');
  assert.equal(refreshedWs._historyRepairEscalated, true);
  assert.equal(refreshedWs.historyRepairWarning, 'Still refreshing');
  assert.equal(refreshedWs.historyRepairState, 'rebuilding');
});
test('disposeSession releases the generic repair deadline and retires its exact controller', () => {
  const client = seededClient();
  const id = client.id;
  const armed = armRepairOwner(client, id, 'dispose-generic-repair');
  const controller = armed.ws.historyOperationController;
  const repairTimer = client.takeTimer(30_000);
  assert.equal(repairTimer.handle, armed.entry.timer, 'the captured handle is the genuine registered deadline');
  assert.equal(armed.ws._historyReprojectPending, true, 'the repair request is genuinely pending');
  assert.equal(armed.ws._requestDeadlines[armed.operation.deadlineKey], armed.entry);

  assert.equal(client.api.disposeSession(id, 'terminal-cleanup'), true);

  assert.equal(armed.ws._requestDeadlines[armed.operation.deadlineKey], undefined, 'the repair slot is released');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === repairTimer.handle),
    false,
    'the genuine repair timer is cleared',
  );
  assert.equal(armed.ws.historyOperationController, controller, 'the exact controller stays published');
  assert.equal(controller.diagnostics().disposed, true, 'the controller is retired');
  assert.equal(controller.diagnostics().deadlineCount, 0);

  assertReleasedCallbackIsInert(client, id, repairTimer);
});
test('disposeSession releases the admitted degraded automatic retry and retires its controller', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-dispose-auto-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armDegradedAutoRetry(client, id, 'dispose-auto-retry');
  const controller = ws.historyOperationController;
  const retryTimer = client.takeTimer(30_000);
  assert.equal(ws._historyAutoRetryTimer, retryTimer.handle, 'the bounded retry is genuinely armed');
  assert.equal(ws._historyDegraded, true, 'the reply that armed the retry was an admitted degraded reply');
  assert.equal(Number(ws._historyAutoRetryAttempts || 0), 0);

  assert.equal(client.api.disposeSession(id, 'terminal-cleanup'), true);

  assert.equal(Number(ws._historyAutoRetryTimer || 0), 0, 'the retry slot is released');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === retryTimer.handle),
    false,
    'the genuine retry timer is cleared',
  );
  assert.equal(ws.historyOperationController, controller, 'the exact controller stays published');
  assert.equal(controller.diagnostics().disposed, true, 'the controller is retired');

  assertReleasedCallbackIsInert(client, id, retryTimer);
});
test('disposeSession releases the admitted durable-floor retry and retires its controller', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-dispose-floor-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armFloorRetry(client, id, 'dispose-floor-retry');
  const controller = ws.historyOperationController;
  const floorTimer = client.takeTimer(1500);
  assert.equal(ws._historyFloorRetryTimer, floorTimer.handle, 'the first floor retry is genuinely armed');
  assert.equal(ws._historyFloorRetryCount, 1, 'an actual admitted floor regression armed the retry');

  assert.equal(client.api.disposeSession(id, 'terminal-cleanup'), true);

  assert.equal(Number(ws._historyFloorRetryTimer || 0), 0, 'the floor retry slot is released');
  assert.equal(client.timerEntries(1500).length, 0, 'the genuine floor retry timer is cleared');
  assert.equal(ws.historyOperationController, controller, 'the exact controller stays published');
  assert.equal(controller.diagnostics().disposed, true, 'the controller is retired');

  assertReleasedCallbackIsInert(client, id, floorTimer);
});
test('disposeSession releases the deferred repair-banner escalation and retires its controller', () => {
  const clock = { now: 1_700_000_000_000 };
  const client = loadClient({ httpFallback: false, now: () => clock.now });
  const id = 'memda-dispose-repair-banner';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armRepairEscalation(client, id, 'dispose-repair-banner');
  const controller = ws.historyOperationController;
  const escalationTimer = client.takeTimer(10_000);
  assert.equal(ws._historyRepairTimer, escalationTimer.handle, 'the escalation deadline is genuinely armed');
  assert.equal(ws.historyRepairState, 'rebuilding', 'the owner is genuinely in the rebuilding state');

  assert.equal(client.api.disposeSession(id, 'terminal-cleanup'), true);

  assert.equal(Number(ws._historyRepairTimer || 0), 0, 'the escalation slot is released');
  assert.equal(client.timerEntries(10_000).length, 0, 'the genuine escalation timer is cleared');
  assert.equal(ws.historyOperationController, controller, 'the exact controller stays published');
  assert.equal(controller.diagnostics().disposed, true, 'the controller is retired');

  assertReleasedCallbackIsInert(client, id, escalationTimer);
});
// Controller-retirement admission controls: retiring the controller directly is
// NOT session disposal, so the legacy slot stays armed. These isolate canonical
// disposed-owner rejection from slot cleanup: the callback must still be inert
// because its owner is retired, even though nothing cleared its slot yet.
test('a directly-retired controller cannot act through a still-armed generic repair deadline', () => {
  const client = seededClient();
  const id = client.id;
  const armed = armRepairOwner(client, id, 'owner-retired-generic-repair');
  const controller = armed.ws.historyOperationController;
  const repairTimer = client.takeTimer(30_000);
  assert.equal(repairTimer.handle, armed.entry.timer);

  controller.dispose('owner-retired');

  assert.equal(client.state.sessions.get(id).memdaState, armed.ws, 'the same ws stays published');
  assert.equal(armed.ws.historyOperationController, controller, 'the same controller stays published');
  assert.equal(
    armed.ws._requestDeadlines[armed.operation.deadlineKey],
    armed.entry,
    'the legacy repair slot is still armed',
  );

  assertReleasedCallbackIsInert(client, id, repairTimer);
});
test('a directly-retired controller cannot act through a still-armed automatic retry', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-owner-retired-auto-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armDegradedAutoRetry(client, id, 'owner-retired-auto-retry');
  const controller = ws.historyOperationController;
  const retryTimer = client.takeTimer(30_000);
  assert.equal(ws._historyAutoRetryTimer, retryTimer.handle);

  controller.dispose('owner-retired');

  assert.equal(client.state.sessions.get(id).memdaState, ws, 'the same ws stays published');
  assert.equal(ws.historyOperationController, controller, 'the same controller stays published');
  assert.equal(ws._historyAutoRetryTimer, retryTimer.handle, 'the legacy retry slot is still armed');

  assertReleasedCallbackIsInert(client, id, retryTimer);
});
test('a directly-retired controller cannot act through a still-armed durable-floor retry', () => {
  const client = loadClient({ httpFallback: false });
  const id = 'memda-owner-retired-floor-retry';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armFloorRetry(client, id, 'owner-retired-floor-retry');
  const controller = ws.historyOperationController;
  const floorTimer = client.takeTimer(1500);
  assert.equal(ws._historyFloorRetryTimer, floorTimer.handle);

  controller.dispose('owner-retired');

  assert.equal(client.state.sessions.get(id).memdaState, ws, 'the same ws stays published');
  assert.equal(ws.historyOperationController, controller, 'the same controller stays published');
  assert.equal(ws._historyFloorRetryTimer, floorTimer.handle, 'the legacy floor slot is still armed');

  assertReleasedCallbackIsInert(client, id, floorTimer);
});
test('a directly-retired controller cannot act through a still-armed repair-banner escalation', () => {
  const clock = { now: 1_700_000_000_000 };
  const client = loadClient({ httpFallback: false, now: () => clock.now });
  const id = 'memda-owner-retired-repair-banner';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = armRepairEscalation(client, id, 'owner-retired-repair-banner');
  const controller = ws.historyOperationController;
  const escalationTimer = client.takeTimer(10_000);
  assert.equal(ws._historyRepairTimer, escalationTimer.handle);
  assert.equal(ws.historyRepairState, 'rebuilding');

  controller.dispose('owner-retired');

  assert.equal(client.state.sessions.get(id).memdaState, ws, 'the same ws stays published');
  assert.equal(ws.historyOperationController, controller, 'the same controller stays published');
  assert.equal(ws._historyRepairTimer, escalationTimer.handle, 'the legacy escalation slot is still armed');

  assertReleasedCallbackIsInert(client, id, escalationTimer);
});
// External-close ordering: the published interaction client's `close` observes
// the session's history state at the moment it is torn down. It must see an
// already-retired controller and released history timers, so nothing it does
// during close can drive live history work. The observations are recorded, not
// asserted, inside close itself.
test('an external interaction client close observes a retired controller and released repair timers', () => {
  const client = seededClient();
  const id = client.id;
  const armed = armRepairOwner(client, id, 'external-close-ordering');
  const controller = armed.ws.historyOperationController;
  const repairTimer = client.takeTimer(30_000);
  assert.equal(repairTimer.handle, armed.entry.timer);
  const lastGoodMessages = armed.ws.messages;
  const lastGoodStatus = String(armed.ws.historyStatus || '');
  const closed = [];
  client.api._setExternalInteractionClientForTest(id, {
    close() {
      closed.push({
        disposed: controller.diagnostics().disposed,
        repairSlotArmed: armed.ws._requestDeadlines[armed.operation.deadlineKey] === armed.entry,
        repairTimerRegistered: client.timerEntries()
          .some((entry) => entry.handle === repairTimer.handle),
      });
    },
  });

  assert.equal(client.api.disposeSession(id, 'external-close-ordering'), true);

  assert.equal(closed.length, 1, 'the published interaction client closed exactly once');
  assert.equal(closed[0].disposed, true, 'close observed an already-retired controller');
  assert.equal(closed[0].repairSlotArmed, false, 'close observed a released repair slot');
  assert.equal(closed[0].repairTimerRegistered, false, 'close observed a cleared platform timer');
  assert.equal(client.state.sessions.get(id).memdaState, armed.ws, 'the same ws stays published');
  assert.equal(armed.ws.historyOperationController, controller, 'the same controller stays published');
  assert.equal(controller.diagnostics().disposed, true);
  assert.equal(armed.ws.messages, lastGoodMessages, 'last-good messages are preserved');
  assert.equal(String(armed.ws.historyStatus || ''), lastGoodStatus, 'last-good status is preserved');

  assertReleasedCallbackIsInert(client, id, repairTimer);
});
// A throwing close must not swallow the failure, and must not skip the session's
// history retirement: the exact error stays observable to the caller, and the
// controller/timers are still retired/cleared.
test('a throwing external close still retires the controller and releases its history timers', () => {
  const client = seededClient();
  const id = client.id;
  const armed = armRepairOwner(client, id, 'throwing-external-close');
  const controller = armed.ws.historyOperationController;
  const repairTimer = client.takeTimer(30_000);
  assert.equal(repairTimer.handle, armed.entry.timer);
  const thrown = new Error('interaction close failed: throwing-external-close');
  client.api._setExternalInteractionClientForTest(id, {
    close() { throw thrown; },
  });

  let caught = null;
  try {
    client.api.disposeSession(id, 'throwing-external-close');
  } catch (error) {
    caught = error;
  }

  assert.equal(caught, thrown, 'the exact close error stays observable');
  assert.equal(controller.diagnostics().disposed, true, 'the controller is retired despite the close failure');
  assert.equal(armed.ws._requestDeadlines[armed.operation.deadlineKey], undefined, 'the repair slot is released');
  assert.equal(
    client.timerEntries().some((entry) => entry.handle === repairTimer.handle),
    false,
    'the genuine repair timer is cleared',
  );
  assert.equal(armed.ws.historyOperationController, controller, 'the exact controller stays published');
});
// Bulk disposal must complete for every session even when one external close
// throws, and must surface exactly that one error. Two real sessions with real
// controllers and real repair deadlines live in the same fixture.
test('bulk disposal retires both sessions and rethrows the first close error exactly once', () => {
  const client = loadClient({ httpFallback: false });
  const firstId = 'memda-bulk-disposal-first';
  const secondId = 'memda-bulk-disposal-second';
  client.state.sessions.set(firstId, { id: firstId, meta: { type: 'memda' } });
  client.state.sessions.set(secondId, { id: secondId, meta: { type: 'memda' } });
  const first = armRepairOwner(client, firstId, 'bulk-disposal-first');
  const second = armRepairOwner(client, secondId, 'bulk-disposal-second');
  const firstController = first.ws.historyOperationController;
  const secondController = second.ws.historyOperationController;
  assert.notEqual(firstController, secondController, 'each session owns its own controller');
  const firstTimer = client.takeTimer(30_000);
  assert.equal(firstTimer.handle, first.entry.timer);
  const secondTimer = client.takeTimer(30_000);
  assert.equal(secondTimer.handle, second.entry.timer);
  const thrown = new Error('bulk close failed: memda-bulk-disposal-first');
  let firstCloses = 0;
  let secondCloses = 0;
  client.api._setExternalInteractionClientForTest(firstId, {
    close() { firstCloses += 1; throw thrown; },
  });
  client.api._setExternalInteractionClientForTest(secondId, {
    close() { secondCloses += 1; },
  });

  let caught = null;
  try {
    client.api._disposeAllSessionsForTest('bulk-disposal');
  } catch (error) {
    caught = error;
  }

  assert.equal(caught, thrown, 'exactly the first close error stays observable');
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
