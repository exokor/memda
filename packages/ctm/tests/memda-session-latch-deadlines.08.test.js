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
// Namespace observation carrier propagation (§"Exact production wiring" items 3-5).
//
// The four names travel from the LOCAL transport reply into the operation
// controller's admission untouched by content: no cursor, latch, numeric
// recovery, HWM, store or DOM change. Most cases below are the intended RED
// today — public/js/history-view-observation-fields.js does not exist, and the
// existing HTTP reconstruction drops the fields. The exception is the
// missing-carrier compatibility case, which pins legacy behaviour that already
// holds on the base tree and is expected to pass there.
//
// HTTP boundary count: the fallback extracts the carrier from the response BODY
// onto its synthetic reply, and the ordinary handler then captures the carrier
// from that synthetic reply — two public resolutions per HTTP fallback reply,
// both bound to conversation-v2. A direct websocket handleHistory resolves the
// carrier exactly once. Whether BOTH private envelope-builder callsites receive
// the captured object is source-audit coverage, not something today's public API
// can discriminate (the reducer does not consume the metadata yet).
//
// Injection point: production resolves window.CTMHistoryViewObservation.
// historyViewObservationFields at CALL time, so the real CommonJS carrier is
// installed on the VM's window AFTER loadClient. The guarded LITERAL require
// supplies the execution closure; a MODULE_NOT_FOUND naming this exact path is
// the only tolerated absence, everything else rethrows.
//
// Admission observation: the operation controller returned by
// `createHistoryOperationController` is `Object.freeze`d, so no spy can be
// installed on `ws.historyOperationController.admit`. The controller's real
// admit calls `Registry.admitHistoryReply(registry, reply, transport)` by
// property lookup on the same registry object exposed at
// window.MemdaHistoryRequestRegistry, so the observer below sees the exact reply
// object the real admission consumes, records it, and forwards to the real
// implementation — no acceptance, refusal or settlement is faked. Its optional
// callback runs after the reply is recorded and BEFORE the real implementation,
// so a test can mutate the caller's own frame proof mid-admission.
//
// Scope: descriptor discipline applies to this NEW extraction only. The WS
// handler's existing later `Object.assign({}, msg, ...)` still reads enumerable
// getters; nothing here claims a getter-free websocket handler.
// ---------------------------------------------------------------------------

const historyObservationSourcePath = path.join(
  __dirname, '../public/js/history-view-observation-fields.js'
);
const HISTORY_OBSERVATION_NAMES = [
  'historyViewProof',
  'historyViewProofError',
  'resumeHistoryViewProof',
  'resumeHistoryViewProofError',
];
function loadHistoryViewObservationFields() {
  try {
    return require('../public/js/history-view-observation-fields');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND'
      && error.message.includes("'../public/js/history-view-observation-fields'")
      && !fs.existsSync(historyObservationSourcePath)) return null;
    throw error;
  }
}
function requireHistoryViewObservationFields() {
  const api = loadHistoryViewObservationFields();
  assert.ok(api, 'history-view-observation-fields carrier must exist');
  assert.deepEqual(Object.keys(api).sort(), ['historyViewObservationFields']);
  return api;
}
// The REAL carrier, wrapped only in a call counter: production resolves this
// object from the VM window, so the count is of real production resolutions.
function installHistoryObservationCarrier(client, api) {
  const calls = [];
  client.window.CTMHistoryViewObservation = {
    historyViewObservationFields(source, expectedView) {
      calls.push({ source, expectedView });
      return api.historyViewObservationFields(source, expectedView);
    },
  };
  return calls;
}
// `onReply`, when given, runs after the reply has been recorded and BEFORE the real admission
// implementation — the only window in which a test can mutate the caller's own reply object and
// still be sure the admission and the later nested envelope build have not run yet.
function observeHistoryAdmissions(client, onReply) {
  const registry = client.window.MemdaHistoryRequestRegistry;
  const realAdmitHistoryReply = registry.admitHistoryReply;
  const admissions = [];
  registry.admitHistoryReply = function admitHistoryReplyObserver(state, reply, transport) {
    admissions.push({ reply, transport });
    if (typeof onReply === 'function') onReply(reply, transport);
    return realAdmitHistoryReply.call(registry, state, reply, transport);
  };
  return admissions;
}
function observationProof(overrides = {}) {
  return {
    version: 1,
    serverBootId: '5e557795-5e55-1063-841b-da6060024cbf',
    storeEpoch: '0123456789abcdef0123456789abcdef',
    canonicalSessionId: 'session\u0000identity',
    view: 'conversation-v2',
    population: 'materialized',
    historyLifetimeId: 'fedcba9876543210fedcba9876543210',
    orderingRevision: '9007199254740993',
    ...overrides,
  };
}
function httpCarrierClient(id, body, extraOptions = {}) {
  const client = loadClient({
    sendResult: false,
    fetch: async (url) => (String(url).startsWith('/api/session/messages?')
      ? { ok: true, headers: { get: () => null }, json: async () => body }
      : { ok: true, json: async () => ({}) }),
    ...extraOptions,
  });
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  return client;
}
function carrierResponseBody() {
  return {
    messages: [{ role: 'user', content: 'http discipline row', historyRowUuid: 'http-discipline-1' }],
    total: 1,
    has_more: false,
  };
}
for (const variant of [
  {
    label: 'a wrong-view proof is an own null',
    body: () => Object.assign(carrierResponseBody(), {
      historyViewProof: observationProof({ view: 'conversation-v4' }),
    }),
    expect: { historyViewProof: 'null' },
  },
  {
    label: 'an invalid proof is an own null',
    body: () => Object.assign(carrierResponseBody(), {
      historyViewProof: { view: 'conversation-v2' },
    }),
    expect: { historyViewProof: 'null' },
  },
  {
    label: 'inherited metadata is omitted',
    body: () => Object.create(
      { historyViewProof: observationProof(), resumeHistoryViewProofError: 'namespace_read_failed' },
      {
        messages: {
          value: [{ role: 'user', content: 'http discipline row', historyRowUuid: 'http-discipline-1' }],
          enumerable: true,
        },
        total: { value: 1, enumerable: true },
        has_more: { value: false, enumerable: true },
      },
    ),
    expect: {},
  },
  {
    label: 'an orphan marker is omitted',
    body: () => Object.assign(carrierResponseBody(), { historyViewProofError: 'namespace_read_failed' }),
    expect: {},
  },
  {
    label: 'own accessor metadata is omitted without running its getter',
    body: (counter) => {
      const withAccessors = carrierResponseBody();
      Object.defineProperty(withAccessors, 'historyViewProof', {
        enumerable: true,
        configurable: true,
        get() { counter.reads += 1; return observationProof(); },
      });
      Object.defineProperty(withAccessors, 'resumeHistoryViewProofError', {
        enumerable: true,
        configurable: true,
        get() { counter.reads += 1; return 'namespace_read_failed'; },
      });
      return withAccessors;
    },
    expect: {},
  },
  {
    label: 'both pairs unqualified keep both own nulls and both literal markers',
    body: () => Object.assign(carrierResponseBody(), {
      historyViewProof: 7,
      historyViewProofError: 'namespace_read_failed',
      resumeHistoryViewProof: observationProof({ view: 'conversation-v4' }),
      resumeHistoryViewProofError: 'namespace_read_failed',
    }),
    expect: {
      historyViewProof: 'null',
      historyViewProofError: 'namespace_read_failed',
      resumeHistoryViewProof: 'null',
      resumeHistoryViewProofError: 'namespace_read_failed',
    },
  },
  {
    label: 'a qualified served pair drops only its own marker while the target keeps both',
    body: () => Object.assign(carrierResponseBody(), {
      historyViewProof: observationProof({ view: 'conversation-v2' }),
      historyViewProofError: 'namespace_read_failed',
      resumeHistoryViewProof: 7,
      resumeHistoryViewProofError: 'namespace_read_failed',
    }),
    expect: {
      historyViewProof: observationProof({ view: 'conversation-v2' }),
      resumeHistoryViewProof: 'null',
      resumeHistoryViewProofError: 'namespace_read_failed',
    },
  },
  {
    label: 'a qualified target drops only the target marker while the served pair keeps both',
    body: () => Object.assign(carrierResponseBody(), {
      historyViewProof: 7,
      historyViewProofError: 'namespace_read_failed',
      resumeHistoryViewProof: observationProof({ view: 'conversation-v2' }),
      resumeHistoryViewProofError: 'namespace_read_failed',
    }),
    expect: {
      historyViewProof: 'null',
      historyViewProofError: 'namespace_read_failed',
      resumeHistoryViewProof: observationProof({ view: 'conversation-v2' }),
    },
  },
  {
    label: 'the inverse cross-pair marker never manufactures a served pair',
    body: () => Object.assign(carrierResponseBody(), {
      resumeHistoryViewProof: observationProof({ view: 'conversation-v4' }),
      historyViewProofError: 'namespace_read_failed',
    }),
    expect: { resumeHistoryViewProof: 'null' },
  },
]) {
  test(`HTTP fallback metadata discipline: ${variant.label}`, async () => {
    const api = requireHistoryViewObservationFields();
    const counter = { reads: 0 };
    const body = variant.body(counter);
    const client = httpCarrierClient('memda-http-discipline', body);
    const calls = installHistoryObservationCarrier(client, api);
    const admissions = observeHistoryAdmissions(client);

    assert.equal(client.api.requestHistory('memda-http-discipline', 'http-discipline', { force: true }), false);
    await new Promise((resolve) => setImmediate(resolve));

    const ws = client.api.getState('memda-http-discipline');
    assert.equal(calls.length, 2, variant.label);
    assert.equal(calls[0].source, body, `${variant.label}: the body boundary`);
    assert.notEqual(calls[1].source, body, `${variant.label}: the synthetic-reply boundary`);
    assert.deepEqual(
      calls.map((call) => call.expectedView), ['conversation-v2', 'conversation-v2'], variant.label,
    );
    assert.equal(admissions.length, 1, variant.label);
    const reply = admissions[0].reply;
    for (const name of HISTORY_OBSERVATION_NAMES) {
      const want = variant.expect[name] || 'absent';
      if (want === 'absent') assert.equal(name in reply, false, `${variant.label}: ${name}`);
      else if (want === 'null') assert.equal(reply[name], null, `${variant.label}: ${name}`);
      else if (typeof want === 'string') assert.equal(reply[name], want, `${variant.label}: ${name}`);
      else assert.deepEqual({ ...reply[name] }, { ...want }, `${variant.label}: ${name}`);
    }
    assert.equal(counter.reads, 0, `${variant.label}: no BODY optional getter is invoked`);
    assert.equal(ws.historyStatus, 'loaded', variant.label);
    assert.equal(ws.messages[0].content, 'http discipline row', variant.label);
    assert.equal(ws._historyFallbackFailures, 0, variant.label);
  });
}
test('HTTP fallback without the carrier keeps exact legacy content and adds no namespace fields', async () => {
  const body = {
    messages: [{ role: 'user', content: 'legacy carrier row', historyRowUuid: 'legacy-carrier-1' }],
    total: 1,
    has_more: false,
    historyViewProof: observationProof({ view: 'conversation-v2' }),
    resumeHistoryViewProof: observationProof({ view: 'conversation-v2' }),
  };
  const client = httpCarrierClient('memda-http-legacy-carrier', body);
  const admissions = observeHistoryAdmissions(client);

  // Declared compatibility facade, NOT a proof about a real mixed old bundle:
  // the carrier simply is not on the VM window here.
  assert.equal(client.window.CTMHistoryViewObservation, undefined);
  assert.equal(client.api.requestHistory('memda-http-legacy-carrier', 'legacy-carrier', { force: true }), false);
  await new Promise((resolve) => setImmediate(resolve));

  const ws = client.api.getState('memda-http-legacy-carrier');
  assert.equal(admissions.length, 1);
  const reply = admissions[0].reply;
  for (const name of HISTORY_OBSERVATION_NAMES) {
    assert.equal(name in reply, false, `missing carrier invents no ${name}`);
  }
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.messages[0].content, 'legacy carrier row');
  assert.equal(ws._historyFallbackFailures, 0);
});
test('a retired HTTP fallback body never reaches the carrier or admission', async () => {
  const api = requireHistoryViewObservationFields();
  const heldJson = heldHistoryPromise();
  const jsonEntered = heldHistoryPromise();
  const options = {
    sendResult: false,
    fetch: async (url) => (String(url).startsWith('/api/session/messages?')
      ? {
        ok: true,
        headers: { get: () => null },
        json: () => { jsonEntered.resolve(); return heldJson.promise; },
      }
      : { ok: true, json: async () => ({}) }),
  };
  const client = loadClient(options);
  const id = 'memda-http-retired-carrier';
  const originalSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, originalSession);
  client.api.requestHistory(id, 'retired-http-carrier', { force: true, watermark: false });
  await jsonEntered.promise;
  const originalWs = originalSession.memdaState;
  assert.equal(originalWs._historyFallbackInFlight, true);

  // Retire and replace the session owner BEFORE the held body is released.
  const replacementSession = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, replacementSession);
  options.sendResult = true;
  seedOwnedHistory(client, id, 'replacement-carrier-row');
  const replacementWs = replacementSession.memdaState;
  assert.notEqual(replacementWs, originalWs);
  assert.notEqual(replacementWs.historyOperationController, originalWs.historyOperationController);

  const calls = installHistoryObservationCarrier(client, api);
  const admissions = observeHistoryAdmissions(client);
  const before = ownedHistorySnapshot(client, id);

  heldJson.resolve({
    messages: [{ role: 'user', content: 'retired carrier row', historyRowUuid: 'retired-carrier-1' }],
    total: 1,
    has_more: false,
    historyViewProof: observationProof({ view: 'conversation-v2' }),
    resumeHistoryViewProof: observationProof({ view: 'conversation-v2' }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 0, 'a retired HTTP owner never inspects the late body');
  assert.equal(admissions.length, 0, 'a retired HTTP owner never reaches admission');
  assert.deepEqual(ownedHistorySnapshot(client, id), before);
  assert.equal(originalWs._historyFallbackInFlight, true, 'the retired owner keeps its own in-flight marker');
});
test('a websocket reply binds its own memda-messages-v2 view and captures the frame proof once', () => {
  const api = requireHistoryViewObservationFields();
  const client = seededClient();
  const calls = installHistoryObservationCarrier(client, api);
  // The caller's own frame proof is mutated from INSIDE the forwarding admission observer, i.e.
  // before the real admission implementation runs and before the later nested applyLifecycle
  // envelope is built — the strongest ordering this public API can observe.
  let frameForMutation = null;
  const duringAdmission = [];
  const admissions = observeHistoryAdmissions(client, (reply, transport) => {
    if (!frameForMutation) return;
    const target = frameForMutation;
    frameForMutation = null;
    const before = { ...reply.historyViewProof };
    const record = {
      transport,
      before,
      helperCallsAtAdmission: calls.length,
      aliasesFrameProof: reply.historyViewProof === target.historyViewProof,
    };
    target.historyViewProof.view = 'conversation-v2';
    target.historyViewProof.orderingRevision = '2';
    target.historyViewProof.canonicalSessionId = 'mutated-during-admission';
    record.afterOriginalMutation = { ...reply.historyViewProof };
    record.helperCallsAfterMutation = calls.length;
    duringAdmission.push(record);
  });

  assert.equal(client.api.requestHistory(client.id, 'ws-carrier', { force: true, watermark: false }), true);
  const frame = websocketRequestFrame(client, lastHistoryRequest(client), {
    messages: [{ role: 'user', content: 'ws carrier row', historyRowUuid: 'ws-carrier-1' }],
    // Forged wire labels: the ACTUAL invocation is a direct websocket delivery.
    source: 'http-fallback',
    transport: 'http',
    historyViewProof: observationProof({ view: 'memda-messages-v2', orderingRevision: '9007199254740993' }),
    resumeHistoryViewProof: observationProof({ view: 'conversation-v2' }),
  });
  frameForMutation = frame;
  client.api.handleHistory(frame);

  assert.equal(
    calls.length, 1,
    'one captured carrier per direct handleHistory; that both private envelope builders receive it is'
    + ' source-audit coverage, not observable through this API',
  );
  assert.equal(calls[0].expectedView, 'memda-messages-v2', 'a wire label cannot choose the served view');
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0].transport, 'websocket');
  const reply = admissions[0].reply;
  assert.equal(Object.isFrozen(reply.historyViewProof), true);
  assert.deepEqual({ ...reply.historyViewProof }, { ...observationProof({ view: 'memda-messages-v2' }) });
  assert.equal(reply.historyViewProof.orderingRevision, '9007199254740993');
  assert.equal(reply.resumeHistoryViewProof, null, 'a conversation-v2 proof is unqualified for a websocket reply');
  assert.equal('resumeHistoryViewProofError' in reply, false);
  assert.equal(client.ws.messages[0].content, 'ws carrier row');
  assert.equal(
    client.ws.historyOperationController.operation(Number(reply.historyRequestId)).status, 'succeeded',
  );

  // The mutation provably happened inside the admission window, and the admitted frozen copy is
  // unaffected by it.
  assert.equal(duringAdmission.length, 1);
  assert.equal(duringAdmission[0].transport, 'websocket');
  assert.equal(duringAdmission[0].aliasesFrameProof, false, 'the admitted proof is a copy, never the frame object');
  assert.deepEqual(duringAdmission[0].before, { ...observationProof({ view: 'memda-messages-v2' }) });
  assert.deepEqual(
    duringAdmission[0].afterOriginalMutation, duringAdmission[0].before,
    'mutating the original frame proof mid-admission leaves the captured bytes untouched',
  );
  assert.equal(duringAdmission[0].helperCallsAtAdmission, 1);
  assert.equal(duringAdmission[0].helperCallsAfterMutation, 1, 'no re-read is caused by the mutation');
  assert.equal(reply.historyViewProof.view, 'memda-messages-v2');
  assert.equal(reply.historyViewProof.orderingRevision, '9007199254740993');
  assert.equal(reply.historyViewProof.canonicalSessionId, 'session\u0000identity');
  assert.equal(frame.historyViewProof.view, 'conversation-v2', 'the frame object really was mutated');
  assert.equal(calls.length, 1);

  // All four names on one direct invocation: the served pair is unqualified for this transport
  // and keeps its literal marker, the resume pair qualifies and drops its own marker.
  assert.equal(client.api.requestHistory(client.id, 'ws-carrier-cross', { force: true, watermark: false }), true);
  client.api.handleHistory(websocketRequestFrame(client, lastHistoryRequest(client), {
    messages: [{ role: 'user', content: 'ws cross-view row', historyRowUuid: 'ws-cross-1' }],
    historyViewProof: observationProof({ view: 'conversation-v2' }),
    historyViewProofError: 'namespace_read_failed',
    resumeHistoryViewProof: observationProof({ view: 'memda-messages-v2' }),
    resumeHistoryViewProofError: 'namespace_read_failed',
  }));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].expectedView, 'memda-messages-v2');
  assert.equal(admissions.length, 2);
  const crossReply = admissions[1].reply;
  assert.equal(crossReply.historyViewProof, null);
  assert.equal(crossReply.historyViewProofError, 'namespace_read_failed');
  assert.deepEqual(
    { ...crossReply.resumeHistoryViewProof }, { ...observationProof({ view: 'memda-messages-v2' }) },
  );
  assert.equal(Object.isFrozen(crossReply.resumeHistoryViewProof), true);
  assert.equal('resumeHistoryViewProofError' in crossReply, false);
  assert.equal(
    client.ws.messages.some((message) => message.content === 'ws cross-view row'), true,
    'the cross-view content itself is still accepted',
  );

  // Third direct invocation: an own null proof beside an own literal marker on BOTH pairs. The
  // qualified-target arm above correctly DROPS its paired marker, so this arm is the one that keeps
  // the target-pair marker observable in the websocket lane at all. It is also a NEGATIVE CONTROL
  // on the PRE-EXISTING append-only durable-floor guard: the snapshot is one row with no `total`,
  // so once two durable rows are held its truthful incoming count (1) is below the held floor (2)
  // and the existing guard refuses it. That refusal is the old guard's behaviour, not a new
  // content-refusal policy, and the fourth arm below proves the same metadata passes when the
  // server total is truthful.
  const heldRows = client.ws.messages;
  const heldRowsBytes = JSON.stringify(heldRows);
  assert.equal(client.ws._durableHistoryWatermark, 2, 'two durable rows are held before the third arm');
  assert.equal(heldRows.length, 2);
  assert.equal(client.api.requestHistory(client.id, 'ws-carrier-both-null', { force: true, watermark: false }), true);
  client.api.handleHistory(websocketRequestFrame(client, lastHistoryRequest(client), {
    messages: [{ role: 'user', content: 'ws both-null carrier row', historyRowUuid: 'ws-both-null-1' }],
    historyViewProof: null,
    historyViewProofError: 'namespace_read_failed',
    resumeHistoryViewProof: null,
    resumeHistoryViewProofError: 'namespace_read_failed',
  }));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].expectedView, 'memda-messages-v2');
  assert.equal(admissions.length, 3);
  assert.equal(admissions[2].transport, 'websocket');
  const bothNullReply = admissions[2].reply;
  for (const name of HISTORY_OBSERVATION_NAMES) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(bothNullReply, name), true,
      `the both-null reply owns ${name}`,
    );
  }
  assert.equal(bothNullReply.historyViewProof, null);
  assert.equal(bothNullReply.historyViewProofError, 'namespace_read_failed');
  assert.equal(bothNullReply.resumeHistoryViewProof, null);
  assert.equal(bothNullReply.resumeHistoryViewProofError, 'namespace_read_failed');
  const bothNullOperation = client.ws.historyOperationController
    .operation(Number(bothNullReply.historyRequestId));
  assert.equal(bothNullOperation.status, 'failed');
  assert.equal(bothNullOperation.terminalReason, 'durable_floor_preserved');
  assert.equal(client.ws.messages, heldRows, 'the held row array object is the one retained');
  assert.equal(JSON.stringify(client.ws.messages), heldRowsBytes, 'the held rows stay byte-identical');
  assert.equal(client.ws._durableHistoryWatermark, 2, 'a refused snapshot cannot raise the watermark');
  assert.equal(
    client.ws.messages.some((message) => message.content === 'ws both-null carrier row'), false,
    'the refused one-row snapshot is never rendered',
  );

  // Fourth direct invocation: the SAME rejected row id and content and the SAME four metadata
  // fields, but with a truthful server total (2 held + 1 window row), so the pre-existing guard
  // passes. Together the two arms keep the new metadata neutral with respect to that guard.
  assert.equal(client.api.requestHistory(client.id, 'ws-carrier-both-null-window', { force: true, watermark: false }), true);
  client.api.handleHistory(websocketRequestFrame(client, lastHistoryRequest(client), {
    messages: [{ role: 'user', content: 'ws both-null carrier row', historyRowUuid: 'ws-both-null-1' }],
    total: 3,
    historyViewProof: null,
    historyViewProofError: 'namespace_read_failed',
    resumeHistoryViewProof: null,
    resumeHistoryViewProofError: 'namespace_read_failed',
  }));
  assert.equal(calls.length, 4);
  assert.equal(calls[3].expectedView, 'memda-messages-v2');
  assert.equal(admissions.length, 4);
  assert.equal(admissions[3].transport, 'websocket');
  const truthfulReply = admissions[3].reply;
  for (const name of HISTORY_OBSERVATION_NAMES) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(truthfulReply, name), true,
      `the truthful-window reply owns ${name}`,
    );
  }
  assert.equal(truthfulReply.historyViewProof, null);
  assert.equal(truthfulReply.historyViewProofError, 'namespace_read_failed');
  assert.equal(truthfulReply.resumeHistoryViewProof, null);
  assert.equal(truthfulReply.resumeHistoryViewProofError, 'namespace_read_failed');
  const truthfulOperation = client.ws.historyOperationController
    .operation(Number(truthfulReply.historyRequestId));
  assert.equal(truthfulOperation.status, 'succeeded');
  // Existing success contract (not new metadata): handleHistory settles the accepted reply with
  // `reason: result.reason || result.status`, and the default envelope builder emits
  // `result: { status: 'ok', reason: '' }`, so the registry stores the literal 'ok'.
  assert.equal(truthfulOperation.terminalReason, 'ok');
  assert.equal(client.ws.messages.length, 3);
  assert.equal(client.ws._durableHistoryWatermark, 3);
  const settledContents = client.ws.messages.map((message) => message.content);
  assert.equal(settledContents.includes('ws both-null carrier row'), true, 'the truthful window row is visible');
  assert.equal(settledContents.includes('ws carrier row'), true, 'the first held row is retained');
  assert.equal(settledContents.includes('ws cross-view row'), true, 'the second held row is retained');
  assert.equal(
    client.ws.messages.filter((message) => HISTORY_OBSERVATION_NAMES
      .some((name) => Object.prototype.hasOwnProperty.call(message, name))).length,
    0,
    'no rendered row carries an observation field',
  );

  const proofKeysInStore = [...(client.ws.messages || []), ...(client.ws._durableHistoryRows || [])]
    .flatMap((row) => Object.keys(row))
    .filter((key) => HISTORY_OBSERVATION_NAMES.includes(key));
  assert.deepEqual(proofKeysInStore, [], 'no consumer adopts the proof into the row store in this batch');
});
