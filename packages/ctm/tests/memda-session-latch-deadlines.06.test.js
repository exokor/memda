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
function liveTurnFixture() {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'live-turn-admission', { force: true }), true);
  const request = client.sent.filter((message) => message.type === 'memda-history-request').at(-1);
  const ws = client.ws;
  const controller = ws.historyOperationController;
  const assistant = {
    toolCalls: [{ id: 'live-tool', name: 'Read', status: 'running', input: { file: 'a.txt' } }],
    segments: [{ kind: 'narration', text: 'live narration', messageId: 'live-narration' }],
    providerAttempts: [],
    turnState: { state: 'running' },
  };
  ws.isGenerating = true;
  ws._openTurnPromptUuid = null;
  ws._currentAssistant = assistant;
  // Prove the fixture reaches the real capture mechanism with that exact object:
  // the live path is only meaningful when captureLiveTurnState hands back the
  // assistant object the assertions below watch.
  const captured = client.api._captureLiveTurnStateForTest(client.id, ws);
  assert.ok(captured, 'the fixture is inside a live turn');
  assert.equal(captured.currentAssistant, assistant, 'captureLiveTurnState yields the exact live assistant');
  return { client, id: client.id, ws, controller, request, assistant };
}
function openTurnActivityMessage(text, suffix) {
  return {
    role: 'system',
    liveActivity: true,
    content: 'Memda is working on this prompt.',
    metadata: {
      source: 'memda-open-turn-activity',
      turnSegments: [{ kind: 'reasoning', text, messageId: `${suffix}-segment` }],
      providerAttempts: [{ id: `${suffix}-provider` }],
    },
    toolCalls: [],
  };
}
function websocketRequestFrame(client, request, overrides = {}) {
  return {
    type: 'memda-history',
    id: client.id,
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
// ---------------------------------------------------------------------------
// Runtime replacements for the deleted tests/conv-memda-transient-parity.test.js.
// That carrier pinned the same six contracts as regexes over the source text of
// public/js/memda-session.js (the pattern used by conv-diagnostics-beacons-wiring),
// which the intentional local-transport signature change — `handleHistory(msg,
// transport)` — broke, and which AGENTS H-5 forbids re-widening with another source
// parser. Context: conv-blank-and-stale-chip-truth
// (HTTP fallback transient rejection, WS degraded/transient
// propagation, catching-up copy keys, auto-retry accounting).
//
// The six names are retained verbatim so the move can be audited as a name
// multiset, but every assertion below now executes the REAL production paths: the
// actual `requestHistory` -> `handleHistory` websocket pipeline (and the actual
// `fetchHistoryFallbackHttp` closure), the actual operation controller the module
// builds, and the actual platform timers the fixture registered. No production
// export, test-only hook or widened signature regex is introduced.
// ---------------------------------------------------------------------------

// Dispatch a genuine websocket history request, then deliver a v3-correlated reply
// for the operation the controller actually registered, carrying the v2 envelope's
// `result.transient` marker and deliberately NO legacy `msg.degraded` flag. Returns
// the live ws/controller plus the pre-settle operation snapshot (the snapshot is
// frozen, so status assertions re-query `controller.operation(requestId)`).
function deliverTransientHistoryReply(client, id, overrides) {
  assert.equal(
    client.api.requestHistory(id, 'transient-parity', { force: true, watermark: false }),
    true,
    'the genuine history request is dispatched on the real websocket transport',
  );
  const ws = client.api.getState(id);
  const controller = ws.historyOperationController;
  const pending = controller.pendingOperations();
  assert.equal(pending.length, 1, 'exactly one genuine operation is pending before its reply');
  const operation = pending[0];
  assert.equal(operation.transport, 'websocket', 'the pending operation owns the websocket transport');
  client.api.handleHistory(v3OperationFrame(id, operation, overrides));
  return { ws, controller, operation };
}
test('a rejected reply never mutates the live assistant before transport admission', () => {
  const { client, ws, controller, request, assistant } = liveTurnFixture();
  try {
    const assistantBefore = JSON.parse(JSON.stringify(assistant));
    const toolCallsRef = assistant.toolCalls;
    const segmentsRef = assistant.segments;
    const providerAttemptsRef = assistant.providerAttempts;
    const deadlinesBefore = controller.diagnostics().deadlineCount;

    client.api.handleHistory(websocketRequestFrame(client, request, {
      // Wrong local correlation: this frame owns no pending operation.
      historyRequestId: request.historyRequestId + 500,
      messages: [openTurnActivityMessage('UNADMITTED ACTIVITY', 'unadmitted')],
    }));

    assert.equal(ws.isGenerating, true, 'the live turn is still generating');
    assert.equal(ws._currentAssistant, assistant, 'the exact live assistant object is retained');
    assert.equal(assistant.toolCalls, toolCallsRef, 'a rejected reply never re-assigns the live tool call list');
    assert.equal(assistant.segments, segmentsRef, 'a rejected reply never re-assigns the live segment list');
    assert.equal(assistant.providerAttempts, providerAttemptsRef, 'a rejected reply never re-assigns provider attempts');
    assert.deepEqual(
      JSON.parse(JSON.stringify(assistant)), assistantBefore,
      'no live assistant field is mutated before transport admission',
    );
    assert.equal(
      assistant.segments.some((segment) => segment.text === 'UNADMITTED ACTIVITY'), false,
      'the unadmitted open-turn segment is never merged into live segments',
    );
    assert.equal(
      assistant.providerAttempts.some((attempt) => attempt.id === 'unadmitted-provider'), false,
      'unadmitted provider attempts are never adopted',
    );
    assert.equal(
      ws.messages.some((message) => message && message.metadata
        && message.metadata.source === 'memda-open-turn-activity'), false,
      'the open-turn activity row is never committed as history',
    );
    assert.equal(
      controller.operation(request.historyRequestId).status, 'pending',
      'the genuine pending request survives the rejected delivery',
    );
    assert.equal(controller.diagnostics().deadlineCount, deadlinesBefore, 'the genuine deadline is untouched');
    assert.equal(client.timerCount(15_000), deadlinesBefore);
  } finally {
    controller.dispose('worker-test-teardown');
  }
});
// Positive control: the same open-turn activity delivered by the operation's own
// transport still hydrates the live assistant, so the oracle above cannot be
// satisfied by simply never hydrating.
test('an admitted open-turn activity still hydrates the live assistant', () => {
  const { client, ws, controller, request, assistant } = liveTurnFixture();
  try {
    client.api.handleHistory(websocketRequestFrame(client, request, {
      messages: [openTurnActivityMessage('ADMITTED ACTIVITY', 'admitted')],
    }));

    assert.equal(ws._currentAssistant, assistant, 'admission keeps the exact live assistant object');
    assert.equal(
      assistant.segments.some((segment) => segment.text === 'ADMITTED ACTIVITY'), true,
      'admitted activity still hydrates the live segments',
    );
    assert.equal(
      assistant.providerAttempts.some((attempt) => attempt.id === 'admitted-provider'), true,
      'admitted provider attempts still hydrate',
    );
    assert.equal(
      controller.operation(request.historyRequestId).status, 'succeeded',
      'the admitted reply settles its own operation',
    );
    assert.equal(
      controller.diagnostics().deadlines.some(
        (deadline) => deadline.requestId === request.historyRequestId,
      ),
      false,
      'the admitted reply clears its own deadline',
    );
  } finally {
    controller.dispose('worker-test-teardown');
  }
});
test('HTTP fallback rejects a transient/degraded body instead of accepting it as history', async () => {
  let owner = null;
  try {
    owner = pendingHttpFallbackOwner();
    const syntheticRowId = 'transient-http-synthetic-row';
    owner.heldFetch.resolve({
      ok: true,
      headers: { get: () => null },
      json: async () => ({
        messages: [{ role: 'user', content: 'synthetic transient row', historyRowUuid: syntheticRowId }],
        total: 1,
        has_more: false,
        result: { status: 'degraded', transient: true, reason: 'pool_paused' },
      }),
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      owner.controller.operation(owner.operation.requestId).status, 'failed',
      'a transient/degraded 200 body fails the genuine HTTP fallback operation that owned it',
    );
    assert.equal(
      owner.ws._historyFallbackFailures, 1,
      'the transient body is counted as one failed fallback attempt',
    );
    assert.equal(
      (Array.isArray(owner.ws.messages) ? owner.ws.messages : []).some(
        (message) => message && message.historyRowUuid === syntheticRowId,
      ),
      false,
      'a content-bearing transient body is never ingested as history',
    );
    assert.notEqual(
      owner.ws.historyConfirmedEmpty, true,
      'a transient body is never an affirmative empty conversation',
    );
    assert.equal(owner.controller.pendingOperations().length, 0, 'no history operation is left pending');
    assert.equal(owner.ws._historyFallbackInFlight, false, 'the HTTP closure released its own in-flight marker');
    assert.equal(
      owner.controller.diagnostics().deadlines.some(
        (deadline) => deadline.requestId === owner.operation.requestId,
      ),
      false,
      'the failed fallback cleared its own deadline',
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
test('a transient fallback failure reaches markHistoryUnavailable with its reason, not accepted silently', async () => {
  let owner = null;
  try {
    owner = pendingHttpFallbackOwner();
    assert.equal(
      owner.ws.historyLifecycle.lastError.code, 'meta_unavailable',
      'the initial dropped websocket send already reported its own meta_unavailable reason',
    );
    owner.heldFetch.resolve({
      ok: true,
      headers: { get: () => null },
      json: async () => ({
        messages: [],
        total: 0,
        has_more: false,
        result: { status: 'degraded', transient: true, reason: 'canonical_reader_unavailable' },
      }),
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(owner.ws.historyStatus, 'error', 'the transient fallback failure lands the error surface');
    assert.equal(owner.ws.historyDegradedReason, 'canonical_reader_unavailable');
    assert.equal(
      owner.ws.historyLifecycle.lastError.code, 'canonical_reader_unavailable',
      'the transient reason, not the dropped-send meta_unavailable, reaches markHistoryUnavailable',
    );
    assert.notEqual(
      owner.ws.historyLifecycle.lastError.code, 'meta_unavailable',
      'the fallback failure is not silently folded into the initial dropped-send reason',
    );
    assert.equal(
      owner.ws.historyError,
      'The server is catching up after a restart. Retrying…',
      'the real reason flow selects the reason-specific unavailable copy',
    );
    assert.equal(
      owner.controller.operation(owner.operation.requestId).status, 'failed',
      'the owning HTTP operation is terminal, not accepted',
    );
    assert.equal(owner.ws._historyFallbackFailures, 1);
  } finally {
    if (owner) {
      owner.heldFetch.resolve({
        ok: true, headers: { get: () => null }, json: async () => ({ messages: [], total: 0 }),
      });
      owner.controller.dispose('worker-test-teardown');
    }
  }
});
test('handleHistory propagates result.transient into the degraded/auto-retry path', () => {
  const client = seededClient();
  const id = client.id;
  let controller = null;
  try {
    const delivered = deliverTransientHistoryReply(client, id, {
      messages: [],
      result: { status: 'degraded', transient: true, reason: 'pool_paused' },
    });
    controller = delivered.controller;
    const ws = delivered.ws;

    assert.equal(ws.historyStatus, 'error', 'a non-catch-up transient reply lands the error surface');
    assert.equal(ws._historyDegraded, true, 'the v2 result.transient marker latches the degraded owner');
    assert.equal(ws.historyDegradedReason, 'pool_paused');
    assert.notEqual(ws.historyConfirmedEmpty, true, 'a transient page is never an affirmative empty');
    assert.equal(
      controller.operation(delivered.operation.requestId).status, 'failed',
      'the transient reply terminalizes its own genuine operation',
    );
    assert.ok(ws._historyAutoRetryTimer, 'the degraded reply armed the real auto-retry handle');
    assert.equal(
      client.timerEntries(30_000).some((entry) => entry.handle === ws._historyAutoRetryTimer),
      true,
      'the armed auto-retry handle is a genuinely registered platform timer',
    );

    // Positive control (catch-up exclusion): the SAME v2 transient marker on a
    // genuine catch-up page is transient CONTENT, not a fault, so it must retain its
    // rows and never enter the error/degraded/auto-retry path. Driven through the same
    // real pipeline on its own client so the exclusion is proven by behavior, not text.
    const control = seededClient();
    const catchUp = deliverTransientHistoryReply(control, control.id, {
      messages: [{ role: 'user', content: 'catch-up row', historyRowUuid: 'catchup-transient-row' }],
      catchingUp: true,
      coverage: {
        level: 'tail', authoritative: false, complete: false,
        catchingUp: true, lag: { bytes: 2048, seconds: 2 }, gaps: [],
      },
      result: { status: 'partial', transient: true, reason: 'rows_behind' },
    });
    try {
      assert.equal(
        catchUp.ws.messages.some(
          (message) => message && message.historyRowUuid === 'catchup-transient-row',
        ),
        true,
        'a transient catch-up page retains its content',
      );
      assert.notEqual(catchUp.ws.historyStatus, 'error', 'a transient catch-up page never lands the error surface');
      assert.notEqual(catchUp.ws._historyDegraded, true, 'a transient catch-up page never latches degraded');
      assert.notEqual(catchUp.ws.historyConfirmedEmpty, true);
      assert.equal(catchUp.ws._historyAutoRetryTimer, 0, 'a transient catch-up page arms no auto-retry');
      assert.equal(catchUp.ws._historyAutoRetryAttempts, 0, 'a transient catch-up page takes no auto-retry attempt');
      assert.equal(
        control.timerEntries(30_000).length, 0,
        'a transient catch-up page registers no 30s auto-retry platform timer at all',
      );
    } finally {
      catchUp.controller.dispose('worker-test-teardown');
    }
  } finally {
    if (controller) controller.dispose('worker-test-teardown');
  }
});
test('historyUnavailableCopy has neutral copy for unknown_miss (a served-stale page, not a failed request)', () => {
  const client = seededClient();
  let controller = null;
  try {
    const delivered = deliverTransientHistoryReply(client, client.id, {
      messages: [],
      result: { status: 'degraded', transient: true, reason: 'unknown_miss' },
    });
    controller = delivered.controller;
    const ws = delivered.ws;

    assert.equal(ws.historyDegradedReason, 'unknown_miss', 'the served-stale reason is carried, not rewritten');
    assert.equal(
      ws.historyError,
      'The newest rows could not be confirmed fresh; showing what is available.',
      'unknown_miss selects its own neutral served-stale copy through the normal handler',
    );
    assert.notEqual(
      ws.historyError,
      'The request did not complete. Your existing messages are unchanged.',
      'a served-stale page must not fall through to the generic failed-request copy',
    );
  } finally {
    if (controller) controller.dispose('worker-test-teardown');
  }
});
test('historyUnavailableCopy has copy for canonical_reader_unavailable', () => {
  const client = seededClient();
  let controller = null;
  try {
    const delivered = deliverTransientHistoryReply(client, client.id, {
      messages: [],
      result: { status: 'degraded', transient: true, reason: 'canonical_reader_unavailable' },
    });
    controller = delivered.controller;
    const ws = delivered.ws;

    assert.equal(ws.historyDegradedReason, 'canonical_reader_unavailable');
    assert.equal(
      ws.historyError,
      'The server is catching up after a restart. Retrying…',
      'canonical_reader_unavailable selects its restart-specific catching-up copy',
    );
  } finally {
    if (controller) controller.dispose('worker-test-teardown');
  }
});
test('a degraded/transient reply still schedules the existing auto-retry accounting', () => {
  const client = seededClient();
  let controller = null;
  try {
    const delivered = deliverTransientHistoryReply(client, client.id, {
      messages: [],
      result: { status: 'degraded', transient: true, reason: 'pool_paused' },
    });
    controller = delivered.controller;
    const ws = delivered.ws;
    const requestsBefore = historyRequests(client).length;
    assert.equal(requestsBefore, 1, 'the fixture has sent exactly its one genuine history request');
    assert.equal(
      Number(historyRequests(client)[0].historyRequestId), delivered.operation.requestId,
      'the sent request and the registered operation are the same genuine operation',
    );

    const retryHandle = ws._historyAutoRetryTimer;
    assert.ok(retryHandle, 'the degraded reply armed the real auto-retry handle');
    const armed = client.timerEntries(30_000).filter((entry) => entry.handle === retryHandle);
    assert.equal(armed.length, 1, 'exactly one registered platform timer owns the auto-retry handle');
    assert.equal(client.timerEntries(30_000).length, 1, 'only the auto-retry owns the 30s platform slot');

    client.fireTimer(armed[0]);

    assert.equal(ws._historyAutoRetryAttempts, 1, 'the fired auto-retry advanced the attempt counter by one');
    assert.equal(ws._historyAutoRetryTimer, 0, 'the auto-retry released its own handle when it fired');
    assert.equal(
      client.timerEntries().some((entry) => entry.handle === retryHandle),
      false,
      'the timer that fired no longer exists in the platform map',
    );
    assert.equal(
      historyRequests(client).length, requestsBefore + 1,
      'the auto-retry sent exactly one additional history request',
    );

    const retryRequest = historyRequests(client).at(-1);
    assert.match(String(retryRequest.reason), /history-auto-retry/);
    assert.equal(
      controller.operation(delivered.operation.requestId).status, 'failed',
      'the superseded operation keeps its terminal failure',
    );
    const pending = controller.pendingOperations();
    assert.equal(pending.length, 1, 'the auto-retry registered exactly one new genuine pending operation');
    assert.notEqual(
      pending[0].requestId, delivered.operation.requestId,
      'the retried operation owns its own request id',
    );
    assert.equal(
      Number(retryRequest.historyRequestId), pending[0].requestId,
      'the sent retry request carries the new genuine operation id',
    );
    assert.equal(pending[0].status, 'pending');
    assert.equal(
      controller.diagnostics().deadlines.some(
        (deadline) => deadline.requestId === pending[0].requestId,
      ),
      true,
      'the new operation owns its own deadline',
    );
  } finally {
    if (controller) controller.dispose('worker-test-teardown');
  }
});
// ---------------------------------------------------------------------------
// Controller incarnation on the REAL client wire path. The controller suite
// (tests/memda-history-operation-controller.test.js) pins the controller's own
// admit/settle contract; these cases drive that same contract through the actual
// client entry points — `requestHistory`, `handleHistory`, the operation
// controller the module builds, and the genuine `fetchHistoryFallbackHttp`
// closure — so a retired incarnation's reply cannot be normalized back into the
// live owner by the client wiring.
//
// Frames are marked by hand from `diagnostics()` rather than from a sent field,
// so the refusal assertions stand whether or not the outgoing wire field exists
// yet. Cross-realm observations are normalized with Array.from/plain objects;
// own-undefined markers are asserted with hasOwnProperty, never JSON.
// ---------------------------------------------------------------------------

test('actual history normalization preserves controller incarnation across recreation', () => {
  const client = seededClient();
  const id = client.id;
  // Local to this case: the exact deadline handles the live controller owns.
  const deadlineHandles = (controller) => Array.from(
    controller.diagnostics().deadlines,
    (deadline) => ({ requestId: deadline.requestId, handle: deadline.handle }),
  );
  let retiredController = null;
  let liveController = null;
  try {
    // Genuine A1 baseline: the operation A dispatched, answered by a frame whose
    // incarnation marker is read from A's own diagnostics.
    assert.equal(
      client.api.requestHistory(id, 'incarnation-baseline-a1', { force: true, watermark: false }),
      true,
    );
    const a1Request = historyRequests(client).at(-1);
    retiredController = client.api.getState(id).historyOperationController;
    assert.ok(retiredController, 'the genuine A1 dispatch built the session controller');
    const aInstanceId = retiredController.diagnostics().instanceId;
    assert.equal(Number.isInteger(aInstanceId), true, 'the controller publishes a primitive incarnation');
    client.api.handleHistory(websocketRequestFrame(client, a1Request, {
      historyControllerInstanceId: aInstanceId,
      messages: [{ role: 'user', content: 'A baseline rows', historyRowUuid: 'a1-baseline-row' }],
      total: 1,
      projection: {
        valid: true, epoch: 5, orderingEpoch: 2, status: 'healthy',
        diagnostics: { anchors: { newest: 'a1-baseline-row' }, warnings: [] },
      },
      importProgress: { state: 'complete', ingestedBytes: 100, totalBytes: 100 },
    }));
    assert.equal(
      retiredController.operation(a1Request.historyRequestId).status, 'succeeded',
      'the A1 baseline is genuinely admitted, so the refusal below is measured against a working baseline',
    );

    // A2 stays pending for the whole case: its numbers are what the retired
    // incarnation's delayed reply will claim.
    assert.equal(
      client.api.requestHistory(id, 'incarnation-pending-a2', { force: true, watermark: false }),
      true,
    );
    const a2Request = historyRequests(client).at(-1);
    assert.equal(retiredController.operation(a2Request.historyRequestId).status, 'pending');

    // Retire A and rebuild the session state from scratch: `getState` rehydrates a
    // null `memdaState`, allocating a controller whose request/cycle counters
    // restart at the same numbers.
    client.api.disposeSession(id, 'incarnation-recreation');
    assert.equal(
      retiredController.diagnostics().disposed, true,
      'disposeSession retired the A controller before the state was rebuilt',
    );
    const session = client.state.sessions.get(id);
    session.memdaState = null;
    const recreatedWs = client.api.getState(id);
    assert.equal(session.memdaState, recreatedWs, 'getState reconstructed the session state');

    // Genuine B1 baseline on the recreated owner, then B2 pending.
    assert.equal(
      client.api.requestHistory(id, 'incarnation-baseline-b1', { force: true, watermark: false }),
      true,
    );
    const b1Request = historyRequests(client).at(-1);
    liveController = recreatedWs.historyOperationController;
    assert.ok(liveController, 'the genuine B1 dispatch built the recreated session controller');
    const bInstanceId = liveController.diagnostics().instanceId;
    assert.notEqual(bInstanceId, aInstanceId, 'the recreated session owns a different incarnation');
    assert.notEqual(liveController, retiredController, 'the recreated owner is a different controller');
    client.api.handleHistory(websocketRequestFrame(client, b1Request, {
      historyControllerInstanceId: bInstanceId,
      messages: [{ role: 'user', content: 'B baseline rows', historyRowUuid: 'b1-baseline-row' }],
      total: 1,
      // The B baseline deliberately carries the SAME projection/ordering
      // generations as A's (only the content row and import progress differ), so
      // the generations B2 requests are decided by the same numbers A2 requested.
      projection: {
        valid: true, epoch: 5, orderingEpoch: 2, status: 'healthy',
        diagnostics: { anchors: { newest: 'b1-baseline-row' }, warnings: [] },
      },
      importProgress: { state: 'complete', ingestedBytes: 200, totalBytes: 200 },
    }));
    assert.equal(liveController.operation(b1Request.historyRequestId).status, 'succeeded');

    // The recreated baseline is the only genuine content committed on the recreated
    // owner so far, so its durable high-watermark is exactly the server total it
    // served (1). Captured locally: every REFUSED reply below must leave this exact
    // value untouched, however large its forged server total is.
    assert.equal(
      recreatedWs._durableHistoryWatermark, 1,
      'the recreated baseline raises the durable high-watermark to its server total',
    );
    const recreatedWatermark = recreatedWs._durableHistoryWatermark;

    assert.equal(
      client.api.requestHistory(id, 'incarnation-pending-b2', { force: true, watermark: false }),
      true,
    );
    const b2Request = historyRequests(client).at(-1);
    assert.equal(liveController.operation(b2Request.historyRequestId).status, 'pending');
    // Two baselines on each controller, then the explicit proof that the retired
    // A2 and the live B2 genuinely reuse EVERY actual correlation input — id,
    // request, contract version, cycle, mode, cursor and both generations — so
    // the incarnation is the only input that separates them and the refusal below
    // cannot be explained by any pre-existing correlation check. Nothing captured
    // is rewritten after dispatch: these are the sent requests as the client built
    // them.
    for (const field of [
      'id',
      'historyRequestId',
      'historyContractVersion',
      'historyCycleId',
      'historyMode',
      'historyCursor',
      'requestedGeneration',
      'requestedOrderingGeneration',
      'mode',
    ]) {
      assert.equal(
        a2Request[field], b2Request[field],
        `the retired A2 and live B2 requests must genuinely agree on ${field}`,
      );
    }

    const contentBefore = historyContentSnapshot(client, id);
    const deadlinesBefore = deadlineHandles(liveController);
    const sendsBefore = historyRequests(client).length;
    assert.deepEqual(
      contentBefore.importProgress, { state: 'complete', ingestedBytes: 200, totalBytes: 200 },
      'the content snapshot observes the live import-progress channel',
    );
    assert.ok(deadlinesBefore.length >= 1, 'the live B2 operation owns a genuine deadline');

    // The retired A2 frame, carrying A's own incarnation and forged content: its
    // numbers correlate exactly with the live B2 operation.
    const forgedRowId = 'forged-a2-incarnation-row';
    const retiredFrame = websocketRequestFrame(client, a2Request, {
      historyControllerInstanceId: aInstanceId,
      messages: [{ role: 'user', content: 'forged A2 commit', historyRowUuid: forgedRowId }],
      total: 999,
      coverage: {
        level: 'complete', authoritative: true, complete: true, generation: 99, orderingGeneration: 99,
      },
      projection: { valid: true, epoch: 99, orderingEpoch: 99, status: 'healthy' },
      importProgress: { state: 'complete', ingestedBytes: 999, totalBytes: 999 },
    });
    assert.equal(retiredFrame.historyRequestId, b2Request.historyRequestId);
    assert.equal(retiredFrame.historyCycleId, b2Request.historyCycleId);
    assert.equal(retiredFrame.id, id);

    client.api.handleHistory(retiredFrame);

    assert.equal(
      liveController.operation(b2Request.historyRequestId).status, 'pending',
      'the retired incarnation cannot settle the live operation that reuses its numbers',
    );
    assert.equal(liveController.pendingOperations().length, 1);
    assert.deepEqual(
      historyContentSnapshot(client, id), contentBefore,
      'a refused incarnation commits no rows, projection or progress',
    );
    assert.deepEqual(
      deadlineHandles(liveController), deadlinesBefore,
      'no genuine deadline handle is replaced or cleared by the refusal',
    );
    assert.equal(
      recreatedWs.messages.some((message) => message && message.historyRowUuid === forgedRowId), false,
      'the forged row is never rendered',
    );
    assert.equal(
      historyRequests(client).length, sendsBefore,
      'a refused incarnation requests no recovery',
    );
    assert.equal(
      recreatedWs._durableHistoryWatermark, recreatedWatermark,
      'a refused incarnation cannot raise the durable high-watermark',
    );

    // Explicit malformed/foreign incarnations are presence, not omission: each is
    // taken through the same actual client normalization path and must stay inert.
    const probes = [
      { label: 'an own null marker', value: null, rowSuffix: 'null' },
      { label: 'an own undefined marker', value: undefined, rowSuffix: 'undefined' },
      { label: 'a numeric string of the live incarnation', value: String(bInstanceId), rowSuffix: 'text' },
    ];
    for (const probe of probes) {
      const probeRowId = `forged-${probe.rowSuffix}-incarnation-row`;
      const probeFrame = websocketRequestFrame(client, b2Request, {
        historyControllerInstanceId: probe.value,
        messages: [{ role: 'user', content: `forged ${probe.label} commit`, historyRowUuid: probeRowId }],
        total: 999,
        projection: { valid: true, epoch: 99, orderingEpoch: 99, status: 'healthy' },
        importProgress: { state: 'complete', ingestedBytes: 999, totalBytes: 999 },
      });
      assert.equal(
        Object.prototype.hasOwnProperty.call(probeFrame, 'historyControllerInstanceId'), true,
        `${probe.label} must be an own frame property, not an omission`,
      );
      const normalized = client.api._historyLifecycleEnvelopeFromMessageForTest(
        id, probeFrame, probeFrame.messages,
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(normalized, 'historyControllerInstanceId'), true,
        `the actual normalizer keeps ${probe.label} as explicit presence`,
      );

      client.api.handleHistory(probeFrame);

      assert.equal(
        liveController.operation(b2Request.historyRequestId).status, 'pending',
        `${probe.label} must not settle the live operation`,
      );
      assert.deepEqual(
        historyContentSnapshot(client, id), contentBefore,
        `${probe.label} commits nothing`,
      );
      assert.deepEqual(
        deadlineHandles(liveController), deadlinesBefore,
        `${probe.label} keeps every genuine deadline`,
      );
      assert.equal(
        recreatedWs.messages.some((message) => message && message.historyRowUuid === probeRowId), false,
        `${probe.label} never renders its forged row`,
      );
      assert.equal(historyRequests(client).length, sendsBefore, `${probe.label} requests no recovery`);
      assert.equal(
        recreatedWs._durableHistoryWatermark, recreatedWatermark,
        `${probe.label} cannot raise the durable high-watermark`,
      );
    }

    // The genuine matching B2 reply finally commits, exactly once, and clears only
    // its own deadline.
    const genuineRowId = 'genuine-b2-incarnation-row';
    client.api.handleHistory(websocketRequestFrame(client, b2Request, {
      historyControllerInstanceId: bInstanceId,
      messages: [{ role: 'user', content: 'genuine B2 rows', historyRowUuid: genuineRowId }],
      total: 2,
      projection: {
        valid: true, epoch: 7, orderingEpoch: 4, status: 'healthy',
        diagnostics: { anchors: { newest: genuineRowId }, warnings: [] },
      },
      importProgress: { state: 'complete', ingestedBytes: 300, totalBytes: 300 },
    }));

    assert.equal(
      liveController.operation(b2Request.historyRequestId).status, 'succeeded',
      'the genuine incarnation still admits its own reply',
    );
    assert.equal(liveController.pendingOperations().length, 0);
    assert.equal(
      recreatedWs.messages.filter((message) => message && message.historyRowUuid === genuineRowId).length, 1,
      'the genuine reply commits its own row exactly once',
    );
    assert.equal(
      recreatedWs.messages.some((message) => message && message.historyRowUuid === forgedRowId), false,
      'the forged row stayed out of the committed content',
    );
    const deadlinesAfter = deadlineHandles(liveController);
    assert.equal(
      deadlinesAfter.some((deadline) => deadline.requestId === b2Request.historyRequestId), false,
      'the committed reply clears its own deadline',
    );
    assert.deepEqual(
      deadlinesAfter,
      deadlinesBefore.filter((deadline) => deadline.requestId !== b2Request.historyRequestId),
      'exactly the owned deadline was cleared and every other handle was left alone',
    );
    assert.equal(
      recreatedWs._durableHistoryWatermark, 2,
      'the genuine page raises the durable high-watermark to its server total',
    );
  } finally {
    if (liveController) liveController.dispose('worker-test-teardown');
    if (retiredController) retiredController.dispose('worker-test-teardown');
  }
});
