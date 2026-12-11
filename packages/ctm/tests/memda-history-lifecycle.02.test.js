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
  const sandbox = {
    window: {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      addEventListener() {},
      CTM_MEMDA_HISTORY_HTTP_FALLBACK: options.httpFallback === true,
    },
    document: { visibilityState: 'visible', addEventListener() {}, getElementById() { return null; } },
    navigator: { clipboard: {}, platform: 'MacIntel' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: options.setTimeout || (() => 0),
    clearTimeout: options.clearTimeout || (() => {}),
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    fetch: options.fetch || (() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })),
    send: (message) => { sent.push(message); return true; },
    state,
    escHtml: (value) => value,
    DOMPurify: { sanitize: (value) => value },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(registryCode, sandbox);
  vm.runInNewContext(controllerCode, sandbox);
  vm.runInNewContext(runtimeHelpersCode, sandbox);
  vm.runInNewContext(code, sandbox);
  return { api: sandbox.window.MemdaSession, state, window: sandbox.window, sent };
}
function envelope(overrides = {}) {
  return {
    sessionId: 'session-1',
    historyRequestId: 1,
    request: { mode: 'replace', requestedCursor: null },
    timeline: { identity: 'timeline-1', generation: 1, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 1,
      lowerBound: null, upperBound: null, olderCursor: 'older-1', newerCursor: null, gaps: [],
    },
    items: [],
    result: { status: 'ok', source: 'rows', reason: '' },
    ...overrides,
  };
}
// The shadow/presentation flag-default checks formerly here are pinned declaratively in
// lint/source-pins.json as b3-memda-history-lifecycle-flag-default-server and
// b3-memda-history-lifecycle-flag-default-client.

function registeredHistoryReply(id, operation, overrides = {}) {
  return {
    type: 'memda-history', id,
    historyRequestId: operation.requestId,
    historyContractVersion: operation.contractVersion,
    historyCycleId: operation.cycleId,
    historyMode: operation.mode,
    requestedCursor: operation.cursor,
    requestedGeneration: operation.requestedGeneration,
    requestedOrderingGeneration: operation.requestedOrderingGeneration,
    mode: operation.mode,
    messages: [{ role: 'user', content: 'resident history row', historyRowUuid: 'admission-resident-row' }],
    total: 1,
    projection: { valid: true, epoch: 4, orderingEpoch: 2, status: 'healthy' },
    ...overrides,
  };
}
function residentHistoryEffects(client, id) {
  const session = client.state.sessions.get(id);
  const ws = session.memdaState;
  const diagnostics = ws.historyOperationController.diagnostics();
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
    cursorRecoveryPending: ws._historyCursorRecoveryPending,
    reprojectPending: ws._historyReprojectPending,
    lifecycleIndicator: ws._historyLifecycleIndicator,
    sessionLoading: session._memdaHistoryLoading,
    sessionLoaded: session._memdaHistoryLoaded,
    projectionEpoch: ws._historyProjectionEpoch,
    orderingEpoch: ws._historyOrderingEpoch,
    projectionStatus: ws._historyProjectionStatus,
    projectionDiagnostics: ws._historyProjectionDiagnostics,
    fallbackFailures: ws._historyFallbackFailures,
    fallbackInflight: ws._historyFallbackInFlight,
    autoRetryAttempts: ws._historyAutoRetryAttempts,
    // Admission rejections intentionally increment diagnostics; ownership must stay unchanged.
    pendingByLane: diagnostics.pendingByLane,
    activeRequestByLane: diagnostics.activeRequestByLane,
    deadlines: diagnostics.deadlines,
    pendingOperations: ws.historyOperationController.pendingOperations(),
    sent: client.sent.filter((message) => message.type !== 'client-diag'),
  }));
}
const rejectedHistoryFields = [
  { name: 'unknown request', reason: 'request_unknown', change: (current) => ({ historyRequestId: current.requestId + 100 }) },
  { name: 'retired request', reason: 'request_duplicate', change: (_current, seed) => ({ historyRequestId: seed.requestId }) },
  { name: 'wrong cycle', reason: 'cycle_mismatch', change: (current) => ({ historyCycleId: current.cycleId + 1 }) },
  { name: 'wrong mode', reason: 'mode_mismatch', change: () => ({ historyMode: 'prepend' }) },
  { name: 'wrong cursor', reason: 'cursor_mismatch', change: () => ({ requestedCursor: 'unowned-cursor' }) },
  { name: 'wrong generation', reason: 'generation_mismatch', change: (current) => ({ requestedGeneration: current.requestedGeneration + 1 }) },
  { name: 'wrong ordering generation', reason: 'ordering_generation_mismatch', change: (current) => ({ requestedOrderingGeneration: current.requestedOrderingGeneration + 1 }) },
];
function capturedDeadlineClient(options = {}) {
  const timers = new Map();
  let timerSequence = 0;
  const client = loadClient({
    ...options,
    setTimeout(callback, delay) {
      const handle = ++timerSequence;
      timers.set(handle, { callback, delay });
      return handle;
    },
    clearTimeout(handle) { timers.delete(handle); },
  });
  return { client, timers };
}
test('lifecycle telemetry compares against the captured controller presentation', () => {
  const { api, state } = loadClient();
  const id = 'session-shadow-snapshot';
  state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = api.getState(id);
  ws.historyLifecycle = api._createHistoryLifecycleForTest(id);
  ws.historyLifecycle.coverage = {
    level: 'complete', authoritative: true, complete: true, generation: 4,
    lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
  };
  ws.historyStatus = 'loaded';
  ws.historyConfirmedEmpty = true;
  const event = api._recordHistoryLifecycleTelemetryForTest(id, ws, {
    reason: 'ok',
    presentationBefore: { mode: 'loading', stale: false, pending: true },
  });
  assert.equal(event.mismatchReason, 'loading_vs_empty');
});
// A bigger-but-older replace page must not erase identity-bearing items
// (user echoes, terminal cards, assistant rows) that are strictly newer than anything
// the incoming page proves it saw. Before this fix, a higher-generation replace always
// called resetHistoryProjectionInPlace and then only merged the incoming page — any live
// item that arrived between the last authoritative page and this stale-but-higher-
// generation refetch was silently wiped.
test('a bigger-but-older replace page preserves newer identity-bearing items instead of wiping them', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['user-1'] = {
    uuid: 'user-1', role: 'user', content: 'keep going', timestamp: 5000,
  };
  // The canonical store keys a liveActivity item by historyLifecycleItemId's
  // 'turn-activity:'+ownerMessageUuid derivation (not item.uuid) — item.uuid's
  // 'turn_terminal:' prefix is a separate identity used by historyMessageIdentity
  // for the ws.messages-level dedupe paths, not this canonical store.
  history.canonical.itemsById['turn-activity:user-1'] = {
    uuid: 'turn_terminal:user-1', role: 'system', liveActivity: true, content: 'activity',
    timestamp: 5500, metadata: { ownerMessageUuid: 'user-1', stopped: true },
  };
  history.canonical.orderedIds.push('user-1', 'turn-activity:user-1');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 1,
    orderingGeneration: 1, lowerBound: null, upperBound: null,
    olderCursor: null, newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 1,
  });

  // Five stale rows, all strictly older than the live items above, but the page's own
  // generation is HIGHER (2 > 1) — the exact non-authoritative-refetch shape that used
  // to trigger resetHistoryProjectionInPlace and lose the live tail.
  const staleItems = [0, 1, 2, 3, 4].map((i) => ({
    id: 'stale-' + i, historyIndex: i, content: 'stale row ' + i, timestamp: 1000 + i,
  }));
  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 2,
      orderingGeneration: 1, lowerBound: null, upperBound: null,
      olderCursor: null, newerCursor: null, gaps: [],
    },
    items: staleItems,
  }));

  assert.equal(result.applied, true);
  const orderedIds = Array.from(history.canonical.orderedIds);
  // The stale page lands first (it is the authoritative "replace"), the preserved live
  // tail is re-appended after it, in its original relative order.
  assert.deepEqual(orderedIds, [
    'stale-0', 'stale-1', 'stale-2', 'stale-3', 'stale-4', 'user-1', 'turn-activity:user-1',
  ]);
  assert.equal(history.canonical.itemsById['user-1'].content, 'keep going');
  assert.equal(
    history.canonical.itemsById['turn-activity:user-1'].metadata.ownerMessageUuid,
    'user-1',
  );
  const maxTimestamp = orderedIds.reduce((max, id) => {
    const item = history.canonical.itemsById[id];
    return Math.max(max, Number(item && item.timestamp) || 0);
  }, 0);
  assert.equal(maxTimestamp, 5500); // the rendered tail never regresses below the live turn card
});
test('a higher-generation answer page preserves its equal-timestamp completed activity sidecar exactly once', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['user-1'] = {
    uuid: 'user-1', role: 'user', content: 'fix it', timestamp: 1000, orderKey: '0001',
  };
  history.canonical.itemsById['turn-activity:user-1'] = {
    role: 'system', liveActivity: true,
    content: 'Memda activity log for this prompt.',
    timestamp: 2000,
    orderKey: '0002',
    toolCalls: [{ name: 'read_file', status: 'done' }],
    metadata: {
      source: 'memda-live-completed-turn-activity',
      completed: true,
      ownerMessageUuid: 'user-1',
    },
  };
  history.canonical.itemsById['assistant-1'] = {
    uuid: 'assistant-1', role: 'assistant', content: 'done', timestamp: 2000, orderKey: '0003',
  };
  history.canonical.orderedIds.push('user-1', 'turn-activity:user-1', 'assistant-1');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 1,
    orderingGeneration: 1, lowerBound: null, upperBound: null,
    olderCursor: null, newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 1,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 2,
      orderingGeneration: 1, lowerBound: null, upperBound: null,
      olderCursor: null, newerCursor: null, gaps: [],
    },
    // The durable answer shares its completion timestamp with the live activity sidecar.
    // A projection-generation flip may expose the answer before the sidecar, but that
    // cannot erase tool evidence already delivered for the same retained prompt.
    items: [
      { uuid: 'user-1', role: 'user', content: 'fix it', timestamp: 1000, orderKey: '0001' },
      { uuid: 'assistant-1', role: 'assistant', content: 'done', timestamp: 2000, orderKey: '0003' },
    ],
  }));

  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), [
    'user-1', 'turn-activity:user-1', 'assistant-1',
  ]);
  assert.equal(
    history.canonical.orderedIds.filter((id) => id === 'turn-activity:user-1').length,
    1,
  );
});
// Anonymous (no stable identity) canonical items were never reachable here in the first
// place — mergeHistoryLifecycleItems skips itemless entries on insert — so the
// preservation pass has nothing to consider for them. This locks that scope guard in.
test('a bigger-but-older replace page still drops newer items once they are no longer newer than the incoming page', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['user-1'] = {
    uuid: 'user-1', role: 'user', content: 'keep going', timestamp: 1000,
  };
  history.canonical.orderedIds.push('user-1');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 1,
    orderingGeneration: 1, lowerBound: null, upperBound: null,
    olderCursor: null, newerCursor: null, gaps: [],
  };
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'replace', cursor: null, requestedGeneration: 1,
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    timeline: { identity: 'timeline-1', generation: 2, freshness: 'durable' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 2,
      orderingGeneration: 1, lowerBound: null, upperBound: null,
      olderCursor: null, newerCursor: null, gaps: [],
    },
    // This page's own max timestamp (2000) is newer than the canonical 'user-1' row
    // (1000) — nothing qualifies for preservation, matching the "growth" case that must
    // still pass through unmodified.
    items: [{ id: 'fresh-row', historyIndex: 1, content: 'fresh', timestamp: 2000 }],
  }));

  assert.equal(result.applied, true);
  assert.deepEqual(Array.from(history.canonical.orderedIds), ['fresh-row']);
  assert.equal(history.canonical.itemsById['user-1'], undefined);
});
// The additive-merge relaxation is scoped to "ordering generation
// established on both sides and unchanged" -- an old server that never sends orderingEpoch
// (coverage.orderingGeneration stays 0 on both sides) must keep the ORIGINAL destructive
// reset for a served append/prepend whose raw generation advanced (the no-`resume`
// old-server path is unchanged). Before this fix `orderingGenerationChanged` required BOTH
// sides > 0 to be true, so an unknown ordering generation silently fell into the SAME
// additive-merge branch as a proven-unchanged one.
test('an append with a raw generation advance and no ordering generation on either side still resets (old-server path)', () => {
  const { api } = loadClient();
  const history = api._createHistoryLifecycleForTest('session-1');
  history.canonical.itemsById['old-row'] = { id: 'old-row', historyIndex: 1 };
  history.canonical.orderedIds.push('old-row');
  history.coverage = {
    level: 'tail', authoritative: true, complete: false, generation: 1,
    lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    // orderingGeneration omitted -- normalizes to 0, exactly like a server that has never
    // sent orderingEpoch.
  };
  // requestedGeneration deliberately unset: an old server never sent an epoch for the
  // client to echo back, so the admission's generation_changed rejection (which only fires
  // when the client DID request a generation) never applies here -- this isolates the
  // destructive-merge decision this test targets.
  api._beginHistoryLifecycleRequestForTest(history, {
    requestId: 1, mode: 'append', cursor: 'watermark-1',
  });

  const result = api._applyHistoryLifecycleEnvelopeForTest(history, envelope({
    historyRequestId: 1,
    request: { mode: 'append', requestedCursor: 'watermark-1' },
    coverage: {
      level: 'tail', authoritative: true, complete: false, generation: 2,
      lowerBound: null, upperBound: null, olderCursor: null, newerCursor: null, gaps: [],
    },
    items: [{ id: 'new-row', historyIndex: 2 }],
  }));

  assert.equal(result.applied, true);
  assert.deepEqual(
    Array.from(history.canonical.orderedIds), ['new-row'],
    'a raw generation advance with no ordering generation established must still destructively reset'
  );
  assert.equal(history.canonical.itemsById['old-row'], undefined);
});
for (const rejection of rejectedHistoryFields) {
  for (const suppliesProgress of [true, false]) {
    test(`transport rejection for ${rejection.name} preserves resident progress when the body ${suppliesProgress ? 'conflicts' : 'omits progress'}`, () => {
      const client = loadClient();
      const id = 'memda-admission-progress';
      client.state.sessions.set(id, { id, meta: { type: 'memda' } });
      assert.equal(client.api.requestHistory(id, 'admission-seed', { force: true, watermark: false }), true);
      const ws = client.api.getState(id);
      const controller = ws.historyOperationController;
      const seed = controller.operation(ws.historyRequestId);
      const importing = { state: 'importing', ingestedBytes: 100, totalBytes: 1000 };
      client.api.handleHistory(registeredHistoryReply(id, seed, { importProgress: importing }));
      assert.equal(controller.operation(seed.requestId).status, 'succeeded');
      assert.equal(ws.historyLifecycle.importProgress, importing);

      assert.equal(client.api.requestHistory(id, 'admission-current', { force: true, watermark: false }), true);
      const current = controller.operation(ws.historyRequestId);
      assert.equal(current.status, 'pending');
      const reply = registeredHistoryReply(id, current);
      const before = residentHistoryEffects(client, id);
      const rejectedBefore = controller.diagnostics().counters.rejected;
      const conflictingProgress = suppliesProgress
        ? { importProgress: { state: 'complete', ingestedBytes: 1000, totalBytes: 1000 } }
        : {};
      client.api.handleHistory({
        ...reply,
        ...conflictingProgress,
        ...rejection.change(current, seed),
      });

      assert.equal(ws.historyLifecycle.importProgress, importing, 'rejected bodies do not replace or clear resident progress');
      assert.deepEqual(residentHistoryEffects(client, id), before);
      assert.equal(controller.operation(current.requestId).status, 'pending');
      assert.equal(controller.diagnostics().counters.rejected, rejectedBefore + 1);
      assert.equal(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.at(-1).reason, rejection.reason);

      const active = { state: 'active', ingestedBytes: 300, totalBytes: 1000 };
      client.api.handleHistory({ ...reply, importProgress: active });
      assert.equal(controller.operation(current.requestId).status, 'succeeded');
      assert.equal(ws.historyLifecycle.importProgress, active, 'admitted progress still updates normally');
      assert.equal(client.api.requestHistory(id, 'admission-no-progress', { force: true, watermark: false }), true);
      const withoutProgress = controller.operation(ws.historyRequestId);
      client.api.handleHistory(registeredHistoryReply(id, withoutProgress));
      assert.equal(controller.operation(withoutProgress.requestId).status, 'succeeded');
      assert.equal(ws.historyLifecycle.importProgress, null, 'fresh admitted omission retains the existing null policy');
    });
  }
}
test('an old controller deadline transitions its own request without effects on a same-SID replacement', () => {
  const { client, timers } = capturedDeadlineClient();
  const id = 'memda-obsolete-deadline-owner';
  const originalSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, originalSession);
  assert.equal(client.api.requestHistory(id, 'original-deadline', { force: true, watermark: false }), true);
  const originalWs = originalSession.memdaState;
  const originalController = originalWs.historyOperationController;
  const originalOperation = originalController.operation(originalWs.historyRequestId);
  const originalDeadline = originalController.diagnostics().deadlines[0];
  const originalTimer = timers.get(originalDeadline.handle);
  assert.equal(originalOperation.status, 'pending');
  assert.equal(originalTimer.delay, 15_000);

  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  client.api.handleUser({ id, content: 'replacement live row', messageUuid: 'replacement-live-row', timestamp: 1000 });
  const replacementWs = replacementSession.memdaState;
  replacementWs.historyLifecycle.importProgress = { state: 'importing', ingestedBytes: 250, totalBytes: 1000 };
  assert.equal(client.api.requestHistory(id, 'replacement-deadline', { force: true, watermark: false }), true);
  const replacementController = replacementWs.historyOperationController;
  const replacementOperation = replacementController.operation(replacementWs.historyRequestId);
  const replacementDeadline = replacementController.diagnostics().deadlines[0];
  const replacementTimer = timers.get(replacementDeadline.handle);
  assert.notEqual(replacementSession, originalSession);
  assert.notEqual(replacementWs, originalWs);
  assert.notEqual(replacementController, originalController);
  assert.equal(replacementOperation.requestId, originalOperation.requestId, 'real first-operation numeric IDs recur');
  const before = residentHistoryEffects(client, id);
  const protocolBefore = JSON.stringify(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS);
  const sendsBefore = JSON.stringify(client.sent);
  const retainedTimersBefore = Array.from(timers.keys()).filter((handle) => handle !== originalDeadline.handle);

  // Invoke the actual production-created callback as an adversarial missing-disposal case.
  timers.delete(originalDeadline.handle);
  originalTimer.callback();

  assert.equal(originalController.operation(originalOperation.requestId).status, 'timed_out');
  assert.equal(originalController.diagnostics().deadlineCount, 0);
  assert.equal(originalController.diagnostics().counters.timedOut, 1);
  assert.deepEqual(residentHistoryEffects(client, id), before);
  assert.equal(JSON.stringify(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS), protocolBefore, 'obsolete callbacks do not publish replacement-scope telemetry');
  assert.equal(JSON.stringify(client.sent), sendsBefore);
  assert.deepEqual(Array.from(timers.keys()), retainedTimersBefore);
  assert.equal(timers.get(replacementDeadline.handle), replacementTimer, 'the replacement retains its exact live timer');
  assert.equal(replacementController.operation(replacementOperation.requestId).status, 'pending');
});
test('the current controller deadline retains ordinary timeout presentation and transition telemetry', () => {
  const { client, timers } = capturedDeadlineClient();
  const id = 'memda-current-deadline-owner';
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  assert.equal(client.api.requestHistory(id, 'current-deadline', { force: true, watermark: false }), true);
  const ws = session.memdaState;
  const controller = ws.historyOperationController;
  const operation = controller.operation(ws.historyRequestId);
  const deadline = controller.diagnostics().deadlines[0];
  const timer = timers.get(deadline.handle);
  assert.equal(timer.delay, 15_000);
  const requestsBefore = client.sent.filter((message) => message.type === 'memda-history-request').length;

  timers.delete(deadline.handle);
  timer.callback();

  assert.equal(controller.operation(operation.requestId).status, 'timed_out');
  assert.equal(controller.diagnostics().deadlineCount, 0);
  assert.equal(controller.diagnostics().pendingCount, 0);
  assert.equal(ws.historyStatus, 'error');
  assert.equal(ws.historyLifecycle.lastError.code, 'pool_timeout');
  assert.equal(ws.historyLifecycle.freshness.state, 'stale');
  assert.equal(session._memdaHistoryLoading, false);
  assert.equal(ws._historyCursorRecoveryPending, false);
  assert.equal(client.sent.filter((message) => message.type === 'memda-history-request').length, requestsBefore);
  assert.equal(Array.from(timers.values()).filter((entry) => entry.delay === 30_000).length, 1);
  assert.ok(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some((event) => (
    event.event === 'history_operation_transition'
      && event.requestId === operation.requestId && event.reason === 'deadline'
  )));
  assert.ok(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some((event) => (
    event.event === 'history_request_timed_out' && event.requestId === operation.requestId
  )));
});
test('a current controller deadline remains effective after presentation-shell refresh retaining its owner', () => {
  const { client, timers } = capturedDeadlineClient();
  const id = 'memda-refreshed-deadline-owner';
  const session = { id, meta: { type: 'memda', label: 'original presentation' } };
  client.state.sessions.set(id, session);
  assert.equal(client.api.requestHistory(id, 'retained-deadline', { force: true, watermark: false }), true);
  const ws = session.memdaState;
  const controller = ws.historyOperationController;
  const operation = controller.operation(ws.historyRequestId);
  const deadline = controller.diagnostics().deadlines[0];
  const timer = timers.get(deadline.handle);
  assert.equal(timer.delay, 15_000);
  const refreshed = { ...session, meta: { ...session.meta, label: 'refreshed presentation' } };
  client.state.sessions.set(id, refreshed);
  assert.notEqual(refreshed, session);
  assert.equal(refreshed.memdaState, ws);
  assert.equal(refreshed.memdaState.historyOperationController, controller);
  assert.equal(controller.operation(operation.requestId).status, 'pending');
  const requestsBefore = client.sent.filter((message) => message.type === 'memda-history-request').length;

  timers.delete(deadline.handle);
  timer.callback();

  assert.equal(controller.operation(operation.requestId).status, 'timed_out');
  assert.equal(controller.diagnostics().deadlineCount, 0);
  assert.equal(controller.diagnostics().pendingCount, 0);
  assert.equal(timers.has(deadline.handle), false);
  assert.equal(ws.historyStatus, 'error');
  assert.equal(ws.historyLifecycle.lastError.code, 'pool_timeout');
  assert.equal(ws.historyLifecycle.freshness.state, 'stale');
  assert.equal(refreshed._memdaHistoryLoading, false);
  assert.equal(refreshed._memdaHistoryLoaded, false);
  assert.equal(ws._historyCursorRecoveryPending, false);
  assert.equal(client.sent.filter((message) => message.type === 'memda-history-request').length, requestsBefore);
  assert.equal(Array.from(timers.values()).filter((entry) => entry.delay === 30_000).length, 1);
  assert.ok(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some((event) => (
    event.event === 'history_operation_transition'
      && event.requestId === operation.requestId && event.reason === 'deadline'
  )));
  assert.ok(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some((event) => (
    event.event === 'history_request_timed_out' && event.requestId === operation.requestId
  )));
});
test('healthy HTTP fallback commits and releases its retained owner after presentation-shell refresh', async () => {
  let releaseFetch;
  const heldFetch = new Promise((resolve) => { releaseFetch = resolve; });
  let fallbackUrl;
  const { client, timers } = capturedDeadlineClient({
    httpFallback: true,
    fetch: (url) => {
      if (!String(url).startsWith('/api/session/messages?')) {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      fallbackUrl = new URL(String(url), 'http://ctm.test');
      return heldFetch;
    },
  });
  const id = 'memda-refreshed-http-owner';
  const session = { id, meta: { type: 'memda', label: 'original HTTP presentation' } };
  client.state.sessions.set(id, session);
  assert.equal(client.api.requestHistory(id, 'retained-http-fallback', { force: true, watermark: false }), true);
  const ws = session.memdaState;
  const controller = ws.historyOperationController;
  const originalOperation = controller.operation(ws.historyRequestId);
  const deadline = controller.diagnostics().deadlines[0];
  const timer = timers.get(deadline.handle);
  assert.equal(timer.delay, 15_000);
  ws._historyFallbackFailures = 1;
  timers.delete(deadline.handle);
  timer.callback();
  assert.equal(controller.operation(originalOperation.requestId).status, 'timed_out');
  assert.ok(fallbackUrl, 'the actual current timeout starts an HTTP fallback before refresh');
  const params = fallbackUrl.searchParams;
  const fallbackId = Number(params.get('historyRequestId'));
  assert.equal(controller.operation(fallbackId).transport, 'http');
  assert.equal(controller.operation(fallbackId).status, 'pending');
  assert.equal(ws._historyFallbackInFlight, true);

  const refreshed = { ...session, meta: { ...session.meta, label: 'refreshed HTTP presentation' } };
  client.state.sessions.set(id, refreshed);
  assert.notEqual(refreshed, session);
  assert.equal(refreshed.memdaState, ws);
  assert.equal(refreshed.memdaState.historyOperationController, controller);
  assert.equal(controller.operation(fallbackId).status, 'pending');
  const headers = {
    'X-CTM-History-Request-Id': params.get('historyRequestId'),
    'X-CTM-History-Contract-Version': params.get('historyContractVersion'),
    'X-CTM-History-Cycle-Id': params.get('historyCycleId'),
    'X-CTM-History-Mode': params.get('historyMode'),
    'X-CTM-History-Cursor': encodeURIComponent(params.get('historyCursor') || ''),
    'X-CTM-History-Requested-Generation': params.get('requestedGeneration'),
    'X-CTM-History-Requested-Ordering-Generation': params.get('requestedOrderingGeneration'),
  };
  releaseFetch({
    ok: true, headers: { get: (name) => headers[name] ?? null },
    json: async () => ({
      messages: [{ role: 'user', content: 'retained-owner HTTP row', historyRowUuid: 'retained-owner-http-row' }],
      total: 1, has_more: false,
      projection: { valid: true, epoch: 7, orderingEpoch: 3, status: 'healthy' },
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(controller.operation(fallbackId).status, 'succeeded');
  assert.equal(client.state.sessions.get(id), refreshed);
  assert.equal(client.api.getState(id), ws);
  assert.equal(ws.historyOperationController, controller);
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.messages.length, 1);
  assert.equal(ws.messages[0].content, 'retained-owner HTTP row');
  assert.equal(ws.messages[0].historyRowUuid, 'retained-owner-http-row');
  assert.equal(ws._historyProjectionEpoch, 7);
  assert.equal(ws._historyOrderingEpoch, 3);
  assert.equal(ws._historyFallbackInFlight, false);
  assert.equal(ws._historyFallbackFailures, 0);
  assert.equal(refreshed._memdaHistoryLoading, false);
  assert.equal(refreshed._memdaHistoryLoaded, true);
});
