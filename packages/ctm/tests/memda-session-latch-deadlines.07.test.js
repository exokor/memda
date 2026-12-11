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
// ---------------------------------------------------------------------------
// Local transport ownership (D4/H2 history continuation). `handleHistory` is the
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
// ---------------------------------------------------------------------------
// HTTP incarnation refusal must be inert BEFORE every response-consuming step.
// The genuine fallback fetch is held, so the controller/operation below is a real
// pending HTTP owner; a response that echoes a FOREIGN incarnation must be
// ignored outright — before `response.ok`, before the body is read, before the
// transient envelope, and before fallback failure accounting — rather than
// thrown into the ordinary catch, which would fail the operation and count a
// fallback attempt. One case per variant so a single failure cannot hide the rest.
// ---------------------------------------------------------------------------

for (const variant of ['non-ok', 'transient', 'invalid-json', 'healthy-body']) {
  test(`HTTP incarnation refusal is inert before ${variant} handling`, async () => {
    // Local to this case: the exact deadline handles the live controller owns.
    const deadlineHandles = (controller) => Array.from(
      controller.diagnostics().deadlines,
      (deadline) => ({ requestId: deadline.requestId, handle: deadline.handle }),
    );
    let owner = null;
    try {
      owner = pendingHttpFallbackOwner();
      owner.ws._historyFallbackFailures = 7;
      const lifecycle = owner.ws.historyLifecycle;
      assert.ok(lifecycle, 'the fixture has a genuine history lifecycle');
      lifecycle.importProgress = { phase: 'last-good', processed: 3 };

      const contentBefore = historyContentSnapshot(owner.client, owner.id);
      const deadlinesBefore = deadlineHandles(owner.controller);
      assert.ok(deadlinesBefore.length >= 1, 'the genuine HTTP operation owns a deadline');
      // This fixture commits no prior real page, so its durable high-watermark is a
      // genuine 0 — asserted and captured, never fabricated, seeded or assigned.
      assert.equal(
        owner.ws._durableHistoryWatermark, 0,
        'the genuine HTTP fixture starts from an untouched durable high-watermark',
      );
      const watermarkBefore = owner.ws._durableHistoryWatermark;
      assert.deepEqual(
        contentBefore.importProgress, { phase: 'last-good', processed: 3 },
        'the content snapshot observes the import-progress channel the refusal must not disturb',
      );

      const echo = historyEchoHeadersFromQuery(owner.fallbackUrl);
      const responseHeaders = {
        get: (name) => (name === 'X-CTM-History-Controller-Instance-Id'
          ? String(owner.controller.diagnostics().instanceId + 1000)
          : echo.get(name)),
      };
      const forgedRowId = `forged-http-incarnation-${variant}-row`;
      const forgedRow = {
        role: 'user', content: 'forged HTTP incarnation commit', historyRowUuid: forgedRowId,
      };
      let jsonCalls = 0;

      owner.heldFetch.resolve({
        ok: variant !== 'non-ok',
        status: variant === 'non-ok' ? 503 : 200,
        headers: responseHeaders,
        json: async () => {
          jsonCalls += 1;
          if (variant === 'invalid-json') throw new Error('synthetic invalid json body');
          if (variant === 'transient') {
            return {
              messages: [forgedRow],
              total: 999,
              has_more: false,
              result: { status: 'degraded', transient: true, reason: 'pool_paused' },
            };
          }
          return {
            messages: [forgedRow],
            total: 999,
            has_more: false,
            projection: { valid: true, epoch: 99, orderingEpoch: 99, status: 'healthy' },
            importProgress: { state: 'complete', ingestedBytes: 999, totalBytes: 999 },
          };
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(
        owner.controller.operation(owner.operation.requestId).status, 'pending',
        'the genuine pending HTTP operation is not settled by a foreign incarnation',
      );
      assert.equal(owner.controller.pendingOperations().length, 1);
      assert.deepEqual(
        deadlineHandles(owner.controller), deadlinesBefore,
        'every genuine deadline handle survives the ignored response',
      );
      assert.equal(
        owner.ws._historyFallbackFailures, 7,
        'an ignored response is not fallback failure accounting',
      );
      assert.deepEqual(
        historyContentSnapshot(owner.client, owner.id), contentBefore,
        'an ignored response commits no rows, projection or progress',
      );
      assert.deepEqual(
        owner.ws.historyLifecycle.importProgress, { phase: 'last-good', processed: 3 },
        'the last-good import progress is untouched',
      );
      assert.equal(
        (owner.ws.messages || []).some(
          (message) => message && message.historyRowUuid === forgedRowId,
        ),
        false,
        'the forged row is never rendered',
      );
      assert.equal(jsonCalls, 0, 'the incarnation guard precedes the body read');
      assert.equal(
        owner.ws._durableHistoryWatermark, watermarkBefore,
        'an ignored incarnation cannot raise the untouched durable high-watermark (0)',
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
// The genuine HTTP request must carry its own incarnation, and a response echoing
// that same canonical text must still be admitted through the normal content
// path. The old headerless/v3 controls elsewhere in this file are deliberately
// untouched: the shared header helper does NOT supply the new field, so legacy
// content compatibility stays exactly what it was.
test('genuine HTTP controller marker is sent and admits its own response', async () => {
  let owner = null;
  try {
    owner = pendingHttpFallbackOwner();
    const instanceId = owner.controller.diagnostics().instanceId;
    const sentMarker = owner.fallbackUrl.searchParams.get('historyControllerInstanceId');
    assert.equal(
      sentMarker, String(instanceId),
      'the genuine HTTP request carries its own controller incarnation as canonical text',
    );
    assert.equal(
      owner.operation.controllerInstanceId, instanceId,
      'the genuine HTTP operation carries the same owned incarnation',
    );
    assert.equal(
      owner.ws._durableHistoryWatermark, 0,
      'the genuine fixture starts from an untouched durable high-watermark',
    );

    const genuineRowId = 'genuine-http-incarnation-row';
    const echo = historyEchoHeadersFromQuery(owner.fallbackUrl);
    owner.heldFetch.resolve({
      ok: true,
      headers: {
        get: (name) => (name === 'X-CTM-History-Controller-Instance-Id'
          ? sentMarker
          : echo.get(name)),
      },
      json: async () => ({
        messages: [{ role: 'user', content: 'genuine HTTP rows', historyRowUuid: genuineRowId }],
        total: 2,
        has_more: false,
        projection: { valid: true, epoch: 31, orderingEpoch: 11, status: 'healthy' },
        importProgress: { state: 'complete', ingestedBytes: 400, totalBytes: 400 },
      }),
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(
      (owner.ws.messages || []).filter(
        (message) => message && message.historyRowUuid === genuineRowId,
      ).length,
      1,
      'the genuine incarnation commits its own row exactly once',
    );
    assert.equal(
      owner.controller.operation(owner.operation.requestId).status, 'succeeded',
      'the genuine incarnation admits its own response',
    );
    assert.equal(
      owner.controller.diagnostics().deadlines.some(
        (deadline) => deadline.requestId === owner.operation.requestId,
      ),
      false,
      'the genuine response releases its own deadline',
    );
    assert.equal(
      owner.ws._historyFallbackFailures, 0,
      'the admitted response resets the fallback failure counter',
    );
    assert.equal(
      owner.ws._durableHistoryWatermark, 2,
      'the admitted page raises the durable high-watermark to its server total',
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
// ---------------------------------------------------------------------------
// Legacy dispatch-metadata compatibility (H2 follow-up). The uncommitted adapter
// currently (a) swallows ANY `headers.get` failure as "no marker", so a read
// fault becomes a headerless success, and (b) refuses a headerless response
// whenever the captured fallback owner has no controller identity — even though
// the marker is OPTIONAL for legacy/unknown traffic. The cases below pin both
// halves, and the read fault's own half, through the real client fetch closure.
//
// Cases 1/2 publish a DECLARED MECHANISM-COMPATIBILITY facade over the ACTUAL
// controller: every public method is the real one, bound, and only `dispatch` is
// overridden to hand back a CLONE with the controller-identity metadata removed —
// the dispatch-metadata SHAPE a pre-incarnation client snapshot produced. That
// clone is what the client captures as its fallback operation. The actual
// controller, its registry, the real normalizer and the real fetch fallback are
// untouched, and the actual controller still knows its owner: this is not a real
// old bundle and no native or served-oracle proof is claimed.
// ---------------------------------------------------------------------------

for (const variant of ['admits headerless content', 'cannot qualify a present controller header']) {
  const headerless = variant === 'admits headerless content';
  test(`legacy-shaped dispatch snapshot ${variant}`, async () => {
    const held = heldHistoryPromise();
    let fallbackUrl = null;
    const options = {
      sendResult: true,
      fetch: (url) => {
        if (!String(url).startsWith('/api/session/messages?')) {
          return Promise.resolve({ ok: true, json: async () => ({}) });
        }
        fallbackUrl = new URL(String(url), 'http://ctm.test');
        return held.promise;
      },
    };
    const client = loadClient(options);
    const id = 'memda-legacy-dispatch-shape';
    client.state.sessions.set(id, { id, meta: { type: 'memda' } });
    let published = false;
    try {
      const ws = client.api.getState(id);

      // Genuine baseline through the ACTUAL controller: one real dispatch and one
      // real matching v3 reply, so the session has content and a live owner.
      assert.equal(
        client.api.requestHistory(id, 'legacy-shape-baseline', { force: true, watermark: false }),
        true,
      );
      const baselineRequest = historyRequests(client).at(-1);
      const actualController = ws.historyOperationController;
      assert.ok(actualController, 'the genuine baseline dispatch built the real controller');
      const actualInstanceId = actualController.diagnostics().instanceId;
      client.api.handleHistory(v3OperationFrame(id, actualController.operation(baselineRequest.historyRequestId), {
        messages: [{ role: 'user', content: 'baseline rows', historyRowUuid: 'legacy-shape-baseline-row' }],
        total: 1,
        projection: {
          valid: true, epoch: 4, orderingEpoch: 2, status: 'healthy',
          diagnostics: { anchors: { newest: 'legacy-shape-baseline-row' }, warnings: [] },
        },
        importProgress: { state: 'complete', ingestedBytes: 100, totalBytes: 100 },
      }));
      assert.equal(
        actualController.operation(baselineRequest.historyRequestId).status, 'succeeded',
        'the baseline reply is genuinely admitted by the real controller',
      );
      const realDispatch = actualController.dispatch;

      // Declared metadata-only facade: identity is removed from the DISPATCH RETURN
      // VALUE only, so the client captures a legacy-shaped operation snapshot while
      // the real controller keeps its own owner record.
      const maskedDispatches = [];
      const facade = {};
      Object.keys(actualController).forEach((key) => {
        const value = actualController[key];
        facade[key] = typeof value === 'function' ? value.bind(actualController) : value;
      });
      facade.dispatch = (spec) => {
        const dispatched = actualController.dispatch(spec);
        const operation = Object.assign({}, dispatched.operation);
        const envelope = Object.assign({}, dispatched.envelope);
        delete operation.controllerInstanceId;
        delete operation.historyControllerInstanceId;
        delete envelope.controllerInstanceId;
        delete envelope.historyControllerInstanceId;
        Object.freeze(operation);
        Object.freeze(envelope);
        const masked = Object.freeze({ operation, envelope, superseded: dispatched.superseded });
        maskedDispatches.push(masked);
        return masked;
      };
      Object.freeze(facade);
      ws.historyOperationController = facade;
      published = true;
      assert.equal(Object.isFrozen(facade), true, 'the published facade is frozen');
      assert.equal(ws.historyOperationController, facade, 'the facade is the published controller');
      assert.equal(actualController.dispatch, realDispatch, 'the real controller dispatch is not replaced');
      assert.equal(Object.isFrozen(actualController), true, 'the real controller adapter stays frozen');

      // Genuine held HTTP fallback, dispatched through the published facade.
      options.sendResult = false;
      assert.equal(
        client.api.requestHistory(id, 'legacy-shape-http', { force: true, watermark: false }),
        false,
        'a dropped websocket send is reported as unsent',
      );
      assert.ok(fallbackUrl, 'requestHistory synchronously reached the HTTP fallback');
      const fallbackRequestId = Number(fallbackUrl.searchParams.get('historyRequestId'));
      const fallbackOperation = facade.pendingOperations()
        .find((operation) => operation.requestId === fallbackRequestId);
      assert.ok(fallbackOperation, 'the published facade owns the genuine pending HTTP operation');
      assert.equal(fallbackOperation.transport, 'http');
      assert.equal(fallbackOperation.status, 'pending');
      assert.equal(ws._historyFallbackInFlight, true, 'the HTTP closure is genuinely in flight');
      const maskedDispatch = maskedDispatches
        .find((entry) => entry.operation.requestId === fallbackRequestId);
      assert.ok(maskedDispatch, 'the fallback dispatch is the legacy-shaped one');
      assert.equal(
        Object.prototype.hasOwnProperty.call(maskedDispatch.operation, 'controllerInstanceId'), false,
        'the legacy-shaped dispatch snapshot carries no controller identity',
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(maskedDispatch.envelope, 'historyControllerInstanceId'), false,
        'the legacy-shaped request envelope carries no controller identity',
      );
      assert.equal(
        fallbackUrl.searchParams.has('historyControllerInstanceId'), false,
        'a legacy-shaped dispatch snapshot cannot put a controller marker on the query',
      );

      // Failure accounting is seeded AFTER the genuine fetch has started.
      ws._historyFallbackFailures = 7;
      const deadlinesBefore = Array.from(
        actualController.diagnostics().deadlines,
        (deadline) => ({ requestId: deadline.requestId, handle: deadline.handle }),
      );
      const contentBefore = historyContentSnapshot(client, id);
      const echo = historyEchoHeadersFromQuery(fallbackUrl);
      let jsonCalls = 0;
      held.resolve({
        ok: true,
        headers: {
          get: (name) => (name === 'X-CTM-History-Controller-Instance-Id'
            ? (headerless ? null : String(actualInstanceId))
            : echo.get(name)),
        },
        json: async () => {
          jsonCalls += 1;
          return {
            messages: [{
              role: 'user', content: 'legacy-shaped rows', historyRowUuid: 'legacy-shape-http-row',
            }],
            total: 1,
            has_more: false,
            projection: { valid: true, epoch: 8, orderingEpoch: 3, status: 'healthy' },
            importProgress: { state: 'complete', ingestedBytes: 300, totalBytes: 300 },
          };
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      if (headerless) {
        // Causal assertion first: the uncommitted owner-known guard leaves this
        // genuine operation pending instead of admitting the legacy content.
        assert.equal(
          actualController.operation(fallbackRequestId).status, 'succeeded',
          'a headerless response still admits for a legacy-shaped fallback owner',
        );
        assert.equal(jsonCalls, 1, 'the legacy response body is read exactly once');
        assert.equal(
          ws.messages.filter(
            (message) => message && message.historyRowUuid === 'legacy-shape-http-row',
          ).length,
          1,
          'the legacy response commits its row exactly once',
        );
        assert.equal(
          ws._historyFallbackFailures, 0,
          'an admitted response resets the fallback failure counter',
        );
        assert.equal(
          actualController.diagnostics().deadlines.some(
            (deadline) => deadline.requestId === fallbackRequestId,
          ),
          false,
          'the admitted response releases its own deadline',
        );
      } else {
        // Deliberately matching the DIAGNOSTIC incarnation, which is not captured
        // operation authority: it may never be borrowed as a fallback identity.
        assert.equal(
          actualController.operation(fallbackRequestId).status, 'pending',
          'a diagnostic-matching header cannot qualify a legacy-shaped fallback owner',
        );
        assert.deepEqual(
          Array.from(
            actualController.diagnostics().deadlines,
            (deadline) => ({ requestId: deadline.requestId, handle: deadline.handle }),
          ),
          deadlinesBefore,
          'every genuine deadline survives the unqualified response',
        );
        assert.equal(
          ws._historyFallbackFailures, 7,
          'an unqualified response is not fallback failure accounting',
        );
        assert.deepEqual(
          historyContentSnapshot(client, id), contentBefore,
          'an unqualified response commits no rows, projection or progress',
        );
        assert.equal(jsonCalls, 0, 'the qualification check precedes the body read');
      }
    } finally {
      held.resolve({
        ok: true, headers: { get: () => null }, json: async () => ({ messages: [], total: 0 }),
      });
      if (published) client.api.disposeSession(id, 'legacy-shape-teardown');
    }
  });
}
// ---------------------------------------------------------------------------
// The new marker read must not be able to downgrade its own transport fault into
// "headerless success". A `headers.get` failure is an owned HTTP error that runs
// through the PRE-EXISTING owned catch (counted, surfaced on the error surface,
// deadline released) and never reaches the body. No facade is involved here: the
// controller is the real one the client built, and it knows its owner.

test('a controller header read fault is an owned HTTP error, never headerless success', async () => {
  const fault = new Error('synthetic controller header read fault');
  let owner = null;
  try {
    owner = pendingHttpFallbackOwner();
    assert.equal(owner.ws._historyFallbackInFlight, true, 'the HTTP closure is genuinely in flight');
    owner.ws._historyFallbackFailures = 7;
    const echo = historyEchoHeadersFromQuery(owner.fallbackUrl);
    let jsonCalls = 0;
    owner.heldFetch.resolve({
      ok: true,
      headers: {
        get: (name) => {
          if (name === 'X-CTM-History-Controller-Instance-Id') throw fault;
          return echo.get(name);
        },
      },
      json: async () => {
        jsonCalls += 1;
        return {
          messages: [{
            role: 'user', content: 'forged healthy rows', historyRowUuid: 'forged-header-fault-row',
          }],
          total: 1,
          has_more: false,
          projection: { valid: true, epoch: 12, orderingEpoch: 5, status: 'healthy' },
          importProgress: { state: 'complete', ingestedBytes: 500, totalBytes: 500 },
        };
      },
    });
    await new Promise((resolve) => setImmediate(resolve));

    // Causal assertion first: the uncommitted inner catch downgrades this fault to
    // "no marker" and lets the forged healthy body through as a success.
    assert.equal(
      owner.controller.operation(owner.operation.requestId).status, 'failed',
      'a header read fault is an owned failure, never a headerless success',
    );
    assert.equal(owner.ws._historyFallbackFailures, 8, 'the owned failure is counted exactly once');
    assert.equal(owner.ws.historyStatus, 'error', 'the owned failure lands the error surface');
    assert.equal(jsonCalls, 0, 'the fault is resolved as an owned error before any body read');
    assert.equal(
      (owner.ws.messages || []).some(
        (message) => message && message.historyRowUuid === 'forged-header-fault-row',
      ),
      false,
      'no forged row from a faulted header read is ever rendered',
    );
    assert.equal(
      owner.controller.diagnostics().deadlines.some(
        (deadline) => deadline.requestId === owner.operation.requestId,
      ),
      false,
      'the owned failure releases its own deadline',
    );
  } finally {
    if (owner) {
      owner.heldFetch.resolve({
        ok: true, headers: { get: () => null }, json: async () => ({ messages: [], total: 0 }),
      });
      owner.client.api.disposeSession(owner.id, 'header-fault-teardown');
    }
  }
});
test('HTTP fallback carries a qualified conversation-v2 observation into admission without disturbing content', async () => {
  const api = requireHistoryViewObservationFields();
  const body = {
    messages: [{ role: 'user', content: 'http carrier row', historyRowUuid: 'http-carrier-1' }],
    total: 1,
    has_more: false,
    // Forged wire labels: the ACTUAL local transport decides the expected view.
    source: 'websocket',
    transport: 'websocket',
    historyViewProof: observationProof({ view: 'conversation-v2', orderingRevision: '9007199254740993' }),
    resumeHistoryViewProof: observationProof({ view: 'memda-messages-v2' }),
  };
  const client = httpCarrierClient('memda-http-carrier', body);
  const calls = installHistoryObservationCarrier(client, api);
  const admissions = observeHistoryAdmissions(client);

  assert.equal(client.api.requestHistory('memda-http-carrier', 'http-carrier', { force: true }), false);
  await new Promise((resolve) => setImmediate(resolve));

  const ws = client.api.getState('memda-http-carrier');
  // Two adapter boundaries, in this order: the fallback extracts the carrier from
  // the actual response BODY, then the ordinary handler captures it from the
  // synthetic reply the fallback built. Both bind the transport's own view.
  assert.equal(calls.length, 2, 'one carrier resolution per adapter boundary');
  assert.equal(calls[0].source, body, 'the first resolution reads the actual HTTP response body');
  assert.notEqual(calls[1].source, body, 'the second resolution reads the synthetic reply, not the body');
  assert.equal(calls[1].source.type, 'memda-history');
  assert.equal(calls[1].source.source, 'http-fallback');
  assert.equal(calls[1].source.messages, body.messages, 'the synthetic reply carries the served rows');
  assert.deepEqual(
    calls.map((call) => call.expectedView), ['conversation-v2', 'conversation-v2'],
    'the HTTP origin binds the conversation-v2 view at both boundaries',
  );
  assert.equal(admissions.length, 1, 'exactly one reply reaches the real admission');
  const reply = admissions[0].reply;
  assert.equal(admissions[0].transport, 'http');
  assert.equal(Object.isFrozen(reply.historyViewProof), true);
  assert.notEqual(reply.historyViewProof, body.historyViewProof, 'the admitted proof is a copy, never the body object');
  assert.deepEqual({ ...reply.historyViewProof }, { ...observationProof({ view: 'conversation-v2' }) });
  assert.equal(reply.historyViewProof.orderingRevision, '9007199254740993');
  assert.equal(reply.historyViewProof.canonicalSessionId, 'session\u0000identity');
  assert.equal(reply.resumeHistoryViewProof, null, 'a proof for another view is only an own null marker');
  assert.equal('resumeHistoryViewProofError' in reply, false);
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.messages[0].content, 'http carrier row');
  assert.equal(ws._historyFallbackFailures, 0, 'the metadata never turns valid content into a failure');
  assert.equal(
    ws.historyOperationController.operation(Number(reply.historyRequestId)).status, 'succeeded',
  );
});
