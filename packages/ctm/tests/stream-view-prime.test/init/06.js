// @test-inputs: ../../../public/css/app.css
'use strict';
const S = require('../state');
const pmakeElement = require('../parts/01-make-element');
const assert = require('node:assert');



S.test('retired root stream-status QoS continuation cannot patch the same session under B', async () => {
  pmakeElement.resetState();
  const qosHarness = { tasks: [], now: 0 };
  globalThis.__rootStreamQosHarness = qosHarness;
  const socketA = { readyState: 1 };
  const rootA = await pmakeElement.prepareRealRootLease(socketA, 'owner-qos-a');
  const sid = 'same-qos-session';
  globalThis.state.sessions.set(sid, { _streamStatus: 'before-a' });
  S._fetchImpl = async () => ({ ok: true, text: async () => JSON.stringify({ sessions: [
    { sessionId: sid, status: 'idle', timestamp: 1 },
    { sessionId: 'other-a', status: 'running', timestamp: 1 },
  ] }) });
  const pendingA = S.SV.refreshStreamStatuses({ force: true, render: false, timeoutMs: 1000 });
  await S.sharedWaitFor(() => qosHarness.tasks.length > 0, { label: 'initial owner A status QoS slice' });
  qosHarness.tasks.shift()();
  await S.sharedWaitFor(() => qosHarness.tasks.length > 0, { label: 'yielded owner A status QoS continuation' });
  assert.equal(globalThis.state.sessions.get(sid)._streamStatus, 'idle');

  rootA.runtime.retire();
  const rootB = await pmakeElement.prepareRealRootLease({ readyState: 1 }, 'owner-qos-b');
  globalThis.state.sessions.set(sid, { _streamStatus: 'B-owned-before-old-continuation' });
  const staleContinuation = qosHarness.tasks.shift();
  assert.equal(typeof staleContinuation, 'function');
  staleContinuation();
  await pendingA;
  assert.equal(globalThis.state.sessions.get(sid)._streamStatus, 'B-owned-before-old-continuation');
  assert.equal(rootB.runtime.isCurrent(rootB.lease), true);
  rootB.runtime.retire();
  delete globalThis.window.CTMRootPrivateAccess;
  delete globalThis.__rootStreamQosHarness;
});

S.test('root WS stream-status frame carries its accepted lease into deferred render and retirement', async t => {
  pmakeElement.resetState();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const qosHarness = { tasks: [], now: 0 };
  globalThis.__rootStreamQosHarness = qosHarness;
  const socketA = { readyState: 1 };
  const rootA = await pmakeElement.prepareRealRootLease(socketA, 'owner-ws-stream-a');
  let leaseChecks = 0;
  const access = globalThis.window.CTMRootPrivateAccess;
  globalThis.window.CTMRootPrivateAccess = Object.freeze({
    capture: () => access.capture(),
    isCurrent: lease => { leaseChecks += 1; return access.isCurrent(lease); },
    registerDisposer: (lease, dispose) => access.registerDisposer(lease, dispose),
  });
  const sid = 'same-ws-status-session';
  globalThis.state.sessions.set(sid, { _streamStatus: 'before-a' });
  globalThis.getSessionStatus = () => ({ cls: 'idle' });
  const renders = [];
  globalThis.renderSessionStatusChrome = () => renders.push('chrome');
  globalThis.refreshSessionStatusTags = () => renders.push('tag');
  S.SV.handleStreamMessage({ type: 'stream-status', sessionId: sid, status: 'idle', timestamp: 8 }, {
    lease: rootA.lease, socket: socketA, isCurrent: () => rootA.runtime.isCurrent(rootA.lease),
  });
  assert.ok(leaseChecks > 0, 'the live browser status path validates the captured root lease');
  assert.equal(globalThis.state.sessions.get(sid)._streamStatus, 'idle');

  rootA.runtime.retire();
  const rootB = await pmakeElement.prepareRealRootLease({ readyState: 1 }, 'owner-ws-stream-b');
  globalThis.state.sessions.set(sid, { _streamStatus: 'B-before-retired-render' });
  t.mock.timers.tick(50);
  while (qosHarness.tasks.length) qosHarness.tasks.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(renders, [], 'A’s deferred row/render callbacks are canceled or stale under B');
  assert.equal(globalThis.state.sessions.get(sid)._streamStatus, 'B-before-retired-render');
  rootB.runtime.retire();
  delete globalThis.window.CTMRootPrivateAccess;
  delete globalThis.__rootStreamQosHarness;
});

// ─────────────────────────────────────────────────────────────────────────────
// Stale conversation async landings (the history-continuation prerequisite).
//
// An elided-turn expansion (`entries=`) and an overflow hydration
// (`message-content`) are ASYNC landings: the record they were started for can be
// replaced while the request is in flight. These regressions pin the ownership
// rule — a landing may write back only into the record it was started for.
// Everything is asserted through the real store, the real window projection and
// the real event listeners (never through production source text).
// ─────────────────────────────────────────────────────────────────────────────
S.describe('stale conversation async landings', () => {
  S.beforeEach(() => { pmakeElement.resetState(); });

  const v4Page = (turns, extra = {}) => ({
    contractVersion: 4, status: 'ready', generation: '2', hasOlder: false, hasNewer: false,
    turnCount: turns.length, turns, ...extra,
  });
  const v4TurnRecord = (ordinal, extra = {}) => ({
    turnId: `t${ordinal}`, ordinal, kind: 'human', firstPositionKey: `0000${ordinal}|a`,
    cursor: `0000${ordinal}|a|t${ordinal}|2`, startedAtMs: 1000 + ordinal, endedAtMs: 1000 + ordinal,
    rowCount: 2, byteCount: 20,
    prompt: { stableKey: `p${ordinal}`, text: `prompt ${ordinal}`, createdAtMs: 1000 + ordinal, provenance: 'human' },
    entries: [{ kind: 'answer', stableKeys: [`a${ordinal}`], text: `answer ${ordinal}`, createdAtMs: 1001 + ordinal, final: true, hiddenReasoningCount: 0 }],
    ...extra,
  });
  const jsonResponse = (body) => ({ ok: true, status: 200, headers: { get() { return null; } }, json: async () => body });
  const turnNode = (container, turnId) => pmakeElement.findAllByClass(container, 'prompt-turn').find(node => node.dataset.turnId === turnId);

  // A benign FAILURE payload for a test-scoped cleanup: it drives the loader's failure path and can
  // never become an unhandled rejection the way rejecting an unawaited held promise would.
  const failedResponse = () => ({ ok: false, status: 503, headers: { get() { return null; } }, json: async () => ({ error: 'test cleanup' }) });
  const benignEntries = (turnId) => jsonResponse({ contractVersion: 4, turnId, entries: [] });

  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  // A held promise's continuation chain is pure microtasks, so one setImmediate hop is a
  // deterministic completion barrier (not a sleep, not a wall-clock budget); settleProjection then
  // commits whatever window that continuation published.
  async function completeHeldWork(sessionId) {
    await new Promise(resolve => setImmediate(resolve));
    await pmakeElement.settleProjection(sessionId);
  }

  // The elided turn, its marker and the one entry the page already carries.
  const elidedTurn = (entriesCursor, finalKey, extra = {}) => v4TurnRecord(1, {
    elided: { count: 1, bytes: 50, entriesCursor },
    entries: [{ kind: 'answer', stableKeys: [finalKey], text: 'the final answer', createdAtMs: 1005, final: true, hiddenReasoningCount: 0 }],
    ...extra,
  });

  // The real row handler marks the row in flight and dispatches a bubbling CustomEvent. The fake DOM
  // cannot re-target a native CustomEvent (`Event.target` is a getter-only accessor) and does not
  // bubble, so the click runs under a plain-object CustomEvent shim. The event the row REALLY emitted
  // is captured here, checked against what the row is supposed to carry, and then forwarded UNCHANGED
  // to where the real delegated listener lives (the turn list) — detail is never re-fabricated.
  function expandElidedRow(container, row, turnId, entriesCursor) {
    const nativeCustomEvent = globalThis.CustomEvent;
    let emitted = null;
    const capture = (event) => { emitted = event; };
    globalThis.CustomEvent = function PlainCustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
      this.bubbles = !!(init && init.bubbles);
    };
    row.addEventListener('conversation-elided-expand', capture);
    try {
      row.click();
    } finally {
      row.removeEventListener('conversation-elided-expand', capture);
      globalThis.CustomEvent = nativeCustomEvent;
    }
    assert.equal(row.disabled, true, 'the row shows its in-flight state before the request lands');
    assert.ok(emitted, 'the row emitted its own expand event');
    assert.equal(emitted.type, 'conversation-elided-expand');
    assert.equal(emitted.detail.turnId, turnId, 'the emitted event names the turn the row belongs to');
    assert.equal(emitted.detail.entriesCursor, entriesCursor, 'and the cursor the row carries');
    assert.strictEqual(emitted.detail.row, row, 'and the row element itself');
    container._ctmConversationStructure.turnList.dispatchEvent(emitted);
  }

  S.test('a held entries success never lands in a replacement record that reused the turnId and entriesCursor', async (t) => {
    const sid = 'sess-stale-elided-replaced';
    const entriesCursor = 'stale1|00001|b';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const order = [];
    const held = deferred();
    t.after(async () => { held.resolve(benignEntries('t1')); await completeHeldWork(sid); });
    S._fetchImpl = async (url) => {
      if (/entries=/.test(String(url))) { order.push('entries-request-started'); return held.promise; }
      order.push('page');
      return jsonResponse(v4Page([elidedTurn(entriesCursor, 'stale1-final')]));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    const controller = S.SV._conversationController(sid, container);
    const row = pmakeElement.findByClass(container, 'conversation-elided-row');
    assert.ok(row, 'the elided turn shows its row');
    assert.equal(row.textContent, 'Show 1 more entry');
    const original = controller.store.turnById('t1');
    assert.ok(original && original.elided, 'the resident record is the elided one');

    expandElidedRow(container, row, 't1', entriesCursor);

    assert.ok(order.includes('entries-request-started'), 'the entries request really started');
    assert.equal(order.indexOf('replacement-delivered'), -1, 'and nothing has replaced the record yet');

    // The SAME controller re-reads t1 (same turnId, same entries cursor, different rows) while the
    // expansion is still in flight: a new resident record now owns that identity.
    controller.deliverPage(v4Page([elidedTurn(entriesCursor, 'stale1-final', {
      rowCount: 12, byteCount: 4096, endedAtMs: 1200,
      prompt: { stableKey: 'p1', text: 'prompt one, re-read', createdAtMs: 1000, provenance: 'human' },
      entries: [{ kind: 'answer', stableKeys: ['stale1-final'], text: 'the replacement final answer', createdAtMs: 1005, final: true, hiddenReasoningCount: 0 }],
    })], { turnCount: 1 }));
    order.push('replacement-delivered');
    await pmakeElement.settleProjection(sid);
    assert.ok(order.indexOf('entries-request-started') < order.indexOf('replacement-delivered'),
      'the held request began before the replacement');

    const replacement = controller.store.turnById('t1');
    assert.notStrictEqual(replacement, original, 'the replacement is a new stored record');
    assert.ok(replacement.elided, 'the replacement is elided too: nothing expanded it');
    assert.equal(replacement.elided.entriesCursor, entriesCursor, 'the replacement reuses the cursor');
    assert.match(turnNode(container, 't1').textContent, /the replacement final answer/);

    held.resolve(jsonResponse({ contractVersion: 4, turnId: 't1', entries: [
      { kind: 'answer', stableKeys: ['stale1-elided'], text: 'an earlier answer that was elided', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 },
    ] }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.ok(settled.elided, 'the replacement keeps its elided marker');
    assert.equal(settled.elided.entriesCursor, entriesCursor);
    assert.deepEqual(settled.entries.map(entry => (entry.stableKeys || [entry.stableKey])[0]), ['stale1-final'],
      'the stale entries are not merged into the replacement');
    assert.doesNotMatch(JSON.stringify(settled), /an earlier answer that was elided/);
    const rendered = turnNode(container, 't1').textContent;
    assert.doesNotMatch(rendered, /an earlier answer that was elided/, 'the stale entries never render');
    assert.match(rendered, /the replacement final answer/);
    assert.ok(pmakeElement.findByClass(container, 'conversation-elided-row'), 'the replacement still shows its own marker');
  });

  S.test('a held entries failure after disposal and same-SID re-creation stays silent', async (t) => {
    const sid = 'sess-stale-elided-failure';
    const entriesCursor = 'stale2|00001|b';
    const reports = [];
    const previousClientErrors = globalThis.window.ClientErrors;
    globalThis.window.ClientErrors = { report: (...args) => reports.push(args) };
    try {
      const container = S.SV.createConversationView(sid);
      S.fakeDocument.body.appendChild(container);
      const held = deferred();
      t.after(async () => { held.resolve(failedResponse()); await completeHeldWork(sid); });
      let entriesRequests = 0;
      S._fetchImpl = async (url) => {
        if (/entries=/.test(String(url))) { entriesRequests += 1; return held.promise; }
        return jsonResponse(v4Page([elidedTurn(entriesCursor, 'stale2-final')]));
      };
      await S.SV._primeConversationView(sid, container);
      await pmakeElement.settleProjection(sid);
      const row = pmakeElement.findByClass(container, 'conversation-elided-row');
      assert.ok(row, 'the elided turn shows its row');
      expandElidedRow(container, row, 't1', entriesCursor);
      assert.equal(entriesRequests, 1, 'the entries request began before the surface was torn down');
      const rowBefore = { text: row.textContent, disabled: row.disabled };

      // The tab is torn down, then the same session is re-opened on a fresh surface.
      const registry = S.SV._streamState._conversationControllers;
      registry.dispose(sid, 'tab-destroyed');
      const container2 = S.SV.createConversationView(sid);
      S.fakeDocument.body.appendChild(container2);
      const replacement = S.SV._conversationController(sid, container2);
      replacement.activate(S.SV._ensureConversationWindowStructure(container2));
      replacement.deliverPage(v4Page([v4TurnRecord(1, {
        entries: [{ kind: 'answer', stableKeys: ['stale2-final'], text: 'replacement content', createdAtMs: 9, final: true, hiddenReasoningCount: 0 }],
      })]));
      const replacementInstanceId = replacement.diagnostics().instanceId;
      assert.equal(registry.diagnostics().controllerCount, 1, 'only the re-opened surface owns a controller');

      held.reject(new Error('entries request failed (503)'));
      await completeHeldWork(sid);

      assert.equal(row.textContent, rowBefore.text, 'the obsolete row keeps its in-flight label');
      assert.equal(row.disabled, rowBefore.disabled, 'the obsolete row is not re-enabled');
      assert.doesNotMatch(row.textContent, /Could not load entries/, 'the obsolete row gets no retry copy');
      assert.deepEqual(reports, [], 'a superseded request is silent, not a client error');
      assert.equal(registry.diagnostics().controllerCount, 1, 'the obsolete row adopted no controller');
      assert.equal(registry.diagnostics().controllers[0].instanceId, replacementInstanceId,
        'the re-opened controller was not swapped out');
      assert.equal(replacement.diagnostics().lifecycle, 'active');
      assert.equal(replacement.store.turnById('t1').entries[0].text, 'replacement content');
    } finally {
      if (previousClientErrors === undefined) delete globalThis.window.ClientErrors;
      else globalThis.window.ClientErrors = previousClientErrors;
    }
  });

  S.test('a held entries success for an unchanged resident turn still expands it once, in order', async (t) => {
    const sid = 'sess-elided-unchanged';
    const entriesCursor = 'happy1|00001|b';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    let started = 0;
    const held = deferred();
    t.after(async () => { held.resolve(benignEntries('t1')); await completeHeldWork(sid); });
    S._fetchImpl = async (url) => {
      if (/entries=/.test(String(url))) { started += 1; return held.promise; }
      return jsonResponse(v4Page([elidedTurn(entriesCursor, 'happy1-final')]));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    const controller = S.SV._conversationController(sid, container);
    const row = pmakeElement.findByClass(container, 'conversation-elided-row');
    assert.ok(row, 'the elided turn shows its row');
    const original = controller.store.turnById('t1');
    expandElidedRow(container, row, 't1', entriesCursor);
    assert.equal(started, 1, 'exactly one entries request');

    held.resolve(jsonResponse({ contractVersion: 4, turnId: 't1', entries: [
      { kind: 'answer', stableKeys: ['happy1-earlier'], text: 'an earlier answer', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 },
    ] }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.notStrictEqual(settled, original, 'the expansion wrote a new resident record');
    assert.equal(settled.elided, undefined, 'the elided marker is consumed');
    assert.equal(settled._expanded, true);
    assert.deepEqual(settled.entries.map(entry => (entry.stableKeys || [entry.stableKey])[0]),
      ['happy1-earlier', 'happy1-final'], 'both entries, once each, in position order');
    assert.equal(started, 1, 'still exactly one entries request');
    assert.equal(pmakeElement.findByClass(container, 'conversation-elided-row'), null, 'the row is gone once the entries landed');
    const rendered = turnNode(container, 't1').textContent;
    assert.ok(rendered.indexOf('an earlier answer') >= 0
      && rendered.indexOf('an earlier answer') < rendered.indexOf('the final answer'),
    'merged back in position order');
  });

  S.test('a held entries success survives an unrelated turn update (target identity, not a global version)', async (t) => {
    const sid = 'sess-elided-unrelated-update';
    const entriesCursor = 'keep1|00001|b';
    const container = S.SV.createConversationView(sid);
    S.fakeDocument.body.appendChild(container);
    const held = deferred();
    t.after(async () => { held.resolve(benignEntries('t1')); await completeHeldWork(sid); });
    S._fetchImpl = async (url) => {
      if (/entries=/.test(String(url))) return held.promise;
      return jsonResponse(v4Page([elidedTurn(entriesCursor, 'keep1-final'), v4TurnRecord(2)]));
    };
    await S.SV._primeConversationView(sid, container);
    await pmakeElement.settleProjection(sid);
    const controller = S.SV._conversationController(sid, container);
    const row = pmakeElement.findByClass(container, 'conversation-elided-row');
    assert.ok(row, 'the elided turn shows its row');
    expandElidedRow(container, row, 't1', entriesCursor);
    const targetBefore = controller.store.turnById('t1');
    const otherBefore = controller.store.turnById('t2');
    assert.ok(targetBefore && otherBefore);

    // An unrelated turn update lands while the target's entries request is in flight.
    controller.deliverPage(v4Page([v4TurnRecord(2, {
      rowCount: 5, byteCount: 90, endedAtMs: 3000,
      entries: [{ kind: 'answer', stableKeys: ['keep1-updated-2'], text: 'answer two, updated', createdAtMs: 2005, final: true, hiddenReasoningCount: 0 }],
    })], { turnCount: 2 }));
    await pmakeElement.settleProjection(sid);
    assert.strictEqual(controller.store.turnById('t1'), targetBefore,
      'the target record object is untouched by an unrelated turn update');
    assert.notStrictEqual(controller.store.turnById('t2'), otherBefore, 'the unrelated turn did change');
    assert.match(controller.store.turnById('t2').entries[0].text, /updated/);

    held.resolve(jsonResponse({ contractVersion: 4, turnId: 't1', entries: [
      { kind: 'answer', stableKeys: ['keep1-earlier'], text: 'an earlier answer', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 },
    ] }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.equal(settled.elided, undefined, 'the useful target load still succeeded');
    assert.deepEqual(settled.entries.map(entry => (entry.stableKeys || [entry.stableKey])[0]),
      ['keep1-earlier', 'keep1-final'], 'the target expanded in position order');
    assert.equal(controller.store.turnById('t2').entries[0].text, 'answer two, updated',
      'the unrelated turn is not disturbed');
  });

  const overflowEvent = (sessionId, rowId, text, messageIndex = 42) => ({
    type: 'assistant', id: rowId, sessionId, timestamp: '2026-07-16T18:00:00.000Z',
    data: { text, contentOverflow: { sessionId, messageIndex, originalBytes: 500000 } },
  });

  const overflowTurn = (ordinal, rowId, text, extra = {}) => v4TurnRecord(ordinal, {
    entries: [{ kind: 'answer', stableKeys: [rowId], text, createdAtMs: 2, final: true, hiddenReasoningCount: 0 }],
    ...extra,
  });

  function mountConversation(sessionId) {
    const container = pmakeElement.mkContainer(sessionId);
    container.dataset.turnMode = 'conversation';
    const controller = S.SV._conversationController(sessionId, container);
    controller.activate(S.SV._ensureConversationWindowStructure(container));
    return { container, controller };
  }

  S.test('a held overflow success never overwrites a replacement record that reused the turnId and stable key', async (t) => {
    const sid = 'sess-stale-overflow-replaced';
    const rowId = 'stale5-overflow-row';
    const { container, controller } = mountConversation(sid);
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    await pmakeElement.settleProjection(sid);
    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    assert.strictEqual(card.closest('.conversation-view'), container,
      'the card stays inside its conversation container');
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    const order = [];
    const held = deferred();
    t.after(async () => { held.resolve(jsonResponse({ message: { text: '' } })); await completeHeldWork(sid); });
    S._fetchImpl = async (url) => {
      assert.match(String(url), /\/api\/session\/message-content\?/);
      assert.match(String(url), /index=42/);
      order.push('content-request-started');
      return held.promise;
    };
    button.click();
    assert.deepEqual(order, ['content-request-started'], 'the content request began');
    const original = controller.store.turnById('t1');

    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'the replacement text', { rowCount: 7, byteCount: 700 })], { turnCount: 1 }));
    order.push('replacement-delivered');
    await pmakeElement.settleProjection(sid);
    const replacement = controller.store.turnById('t1');
    assert.notStrictEqual(replacement, original, 'the replacement is a new stored record');
    assert.equal(replacement.entries[0].text, 'the replacement text');
    assert.ok(order.indexOf('content-request-started') < order.indexOf('replacement-delivered'),
      'the held request began before the replacement');

    held.resolve(jsonResponse({ message: { role: 'assistant', text: 'the stale full text' } }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.equal(settled.entries[0].text, 'the replacement text', 'the stale body did not overwrite the replacement');
    assert.equal(settled.entries.length, 1, 'no duplicate entry was appended');
    assert.doesNotMatch(turnNode(container, 't1').textContent, /the stale full text/);
    assert.match(turnNode(container, 't1').textContent, /the replacement text/);
  });

  S.test('a held overflow failure after disposal never mutates the obsolete button or adopts a controller', async (t) => {
    const sid = 'sess-stale-overflow-failure';
    const rowId = 'stale6-overflow-row';
    const { container, controller } = mountConversation(sid);
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    await pmakeElement.settleProjection(sid);
    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    let started = false;
    const held = deferred();
    t.after(async () => { held.resolve(failedResponse()); await completeHeldWork(sid); });
    S._fetchImpl = async () => { started = true; return held.promise; };
    button.click();
    assert.equal(started, true, 'the content request began');
    const buttonBefore = { text: button.textContent, disabled: button.disabled };

    // The tab is torn down, then the same session is re-opened on a fresh surface.
    const registry = S.SV._streamState._conversationControllers;
    registry.dispose(sid, 'tab-destroyed');
    const container2 = pmakeElement.mkContainer(sid);
    container2.dataset.turnMode = 'conversation';
    const replacement = S.SV._conversationController(sid, container2);
    replacement.activate(S.SV._ensureConversationWindowStructure(container2));
    replacement.deliverPage(v4Page([overflowTurn(1, rowId, 'replacement content')], { turnCount: 1 }));
    const replacementInstanceId = replacement.diagnostics().instanceId;

    held.reject(new Error('message-content request failed (503)'));
    await completeHeldWork(sid);

    assert.equal(button.textContent, buttonBefore.text, 'the obsolete button keeps its in-flight label');
    assert.equal(button.disabled, buttonBefore.disabled, 'the obsolete button is not re-enabled');
    assert.doesNotMatch(button.textContent, /Retry full content/, 'the obsolete button gets no retry copy');
    assert.equal(registry.diagnostics().controllerCount, 1, 'the obsolete row adopted no controller');
    assert.equal(registry.diagnostics().controllers[0].instanceId, replacementInstanceId,
      'the re-opened controller was not swapped out');
    assert.equal(replacement.diagnostics().lifecycle, 'active');
    assert.equal(replacement.store.turnById('t1').entries[0].text, 'replacement content');
  });

  S.test('a held overflow body that lands after an unrelated turn update still hydrates its own record exactly once', async (t) => {
    const sid = 'sess-overflow-unrelated-update';
    const rowId = 'stale7-overflow-row';
    const { container, controller } = mountConversation(sid);
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview'), v4TurnRecord(2)], { turnCount: 2 }));
    await pmakeElement.settleProjection(sid);
    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    const held = deferred();
    t.after(async () => { held.resolve(jsonResponse({ message: { text: '' } })); await completeHeldWork(sid); });
    S._fetchImpl = async () => held.promise;
    button.click();
    const targetBefore = controller.store.turnById('t1');
    const otherBefore = controller.store.turnById('t2');
    assert.ok(targetBefore && otherBefore);

    controller.deliverPage(v4Page([v4TurnRecord(2, {
      rowCount: 6, byteCount: 120, endedAtMs: 4000,
      entries: [{ kind: 'answer', stableKeys: ['stale7-updated-2'], text: 'answer two, updated', createdAtMs: 2005, final: true, hiddenReasoningCount: 0 }],
    })], { turnCount: 2 }));
    await pmakeElement.settleProjection(sid);
    assert.strictEqual(controller.store.turnById('t1'), targetBefore,
      'the target record object is untouched by the unrelated update');
    assert.notStrictEqual(controller.store.turnById('t2'), otherBefore, 'the unrelated turn did change');

    held.resolve(jsonResponse({ message: { role: 'assistant', text: 'the complete hydrated body' } }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.equal(settled.entries[0].text, 'the complete hydrated body', 'the useful load still succeeds');
    assert.equal(settled.entries.length, 1, 'exactly one entry: no duplicate was appended');
    assert.equal(settled.prompt.text, 'prompt 1', 'the rest of the target record is intact');
    assert.equal(controller.store.turnById('t2').entries[0].text, 'answer two, updated',
      'the unrelated turn is not disturbed');
  });

  S.test('an overflow body held after headers cannot overwrite a replacement record', async (t) => {
    const sid = 'sess-stale-overflow-body';
    const rowId = 'stale8-overflow-row';
    const { container, controller } = mountConversation(sid);
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    await pmakeElement.settleProjection(sid);
    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    const bodyGate = deferred();
    t.after(async () => { bodyGate.resolve({ message: { text: '' } }); await completeHeldWork(sid); });
    let jsonRequested = false;
    S._fetchImpl = async () => ({
      ok: true, status: 200, headers: { get() { return null; } },
      json: async () => { jsonRequested = true; return bodyGate.promise; },
    });
    button.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(jsonRequested, true, 'the response headers landed: the held continuation is the BODY');

    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'the replacement text', { rowCount: 7, byteCount: 700 })], { turnCount: 1 }));
    await pmakeElement.settleProjection(sid);
    assert.equal(controller.store.turnById('t1').entries[0].text, 'the replacement text');

    bodyGate.resolve({ message: { role: 'assistant', text: 'the stale full text' } });
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.equal(settled.entries[0].text, 'the replacement text', 'the stale body did not overwrite the replacement');
    assert.equal(settled.entries.length, 1, 'no duplicate entry was appended');
    assert.doesNotMatch(turnNode(container, 't1').textContent, /the stale full text/);
  });

  S.test('a captured-null target never adopts a record that later reuses the pointer key', async (t) => {
    const sid = 'sess-overflow-captured-null';
    const rowId = 'captured-null-row';
    const { container, controller } = mountConversation(sid);
    // Only an unrelated turn is resident: the pointer's key has no target AT ALL at click time.
    controller.deliverPage(v4Page([v4TurnRecord(2)], { turnCount: 1 }));
    await pmakeElement.settleProjection(sid);
    assert.equal(controller.store.turnById('t1'), null, 'nothing with the pointer key is resident');
    assert.equal(controller.store.turnIdForKey(rowId), null);

    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    let started = false;
    const held = deferred();
    t.after(async () => { held.resolve(jsonResponse({ message: { text: '' } })); await completeHeldWork(sid); });
    S._fetchImpl = async () => { started = true; return held.promise; };
    button.click();
    assert.equal(started, true, 'the content request began');
    assert.equal(button.disabled, true, 'and the row is in flight');
    assert.equal(controller.store.turnIdForKey(rowId), null, 'while the pointer key still has no target');

    // A LATER record reuses the pointer key with different content: it must not become the target of a
    // request that started before it existed.
    controller.deliverPage(v4Page([v4TurnRecord(1, {
      entries: [{ kind: 'answer', stableKeys: [rowId], text: 'the newly delivered text', createdAtMs: 50, final: true, hiddenReasoningCount: 0 }],
    })], { turnCount: 2 }));
    await pmakeElement.settleProjection(sid);
    assert.equal(controller.store.turnIdForKey(rowId), 't1', 'the key is resident now');
    assert.match(turnNode(container, 't1').textContent, /the newly delivered text/);

    held.resolve(jsonResponse({ message: { role: 'assistant', text: 'the old full text' } }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.equal(settled.entries[0].text, 'the newly delivered text', 'the old body did not adopt the new record');
    assert.equal(settled.entries.length, 1, 'no duplicate entry was appended');
    assert.doesNotMatch(turnNode(container, 't1').textContent, /the old full text/);
    assert.equal(button.textContent, 'Retry full content', 'the refused hydration reaches the existing retry affordance');
    assert.equal(button.disabled, false);
  });

  S.test('the store-hydration helper never allocates a controller for a session that has none', () => {
    const sid = 'sess-hydrate-without-controller';
    const rowId = 'hydrate-without-controller-row';
    const container = pmakeElement.mkContainer(sid);
    container.dataset.turnMode = 'conversation';
    const controller = S.SV._conversationController(sid, container);
    controller.activate(S.SV._ensureConversationWindowStructure(container));
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    const registry = S.SV._streamState._conversationControllers;
    registry.dispose(sid, 'tab-destroyed');
    assert.equal(registry.diagnostics().controllerCount, 0, 'the surface is gone');

    const hydrated = S.SV._hydrateConversationStoreRecord(sid, container, {
      id: rowId, data: { text: 'the full text' },
    });
    assert.equal(hydrated, false, 'with no controller there is nothing to hydrate');
    assert.equal(registry.diagnostics().controllerCount, 0, 'and the helper must not allocate one');
  });

  S.test('the overflow loader falls back to the pointer sessionId when the render event carries none', async (t) => {
    const sid = 'sess-overflow-pointer-sid';
    const rowId = 'pointer-sid-row';
    const { container, controller } = mountConversation(sid);
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    await pmakeElement.settleProjection(sid);

    const event = overflowEvent(sid, rowId, 'bounded preview');
    delete event.sessionId; // the render call carries no outer session id: the pointer must supply it
    const card = S.SV.renderConversationEvent(event);
    container.appendChild(card);
    assert.strictEqual(card.closest('.conversation-view'), container);
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    const held = deferred();
    t.after(async () => { held.resolve(jsonResponse({ message: { text: '' } })); await completeHeldWork(sid); });
    S._fetchImpl = async () => held.promise;
    button.click();
    assert.equal(button.disabled, true, 'the content request began');

    held.resolve(jsonResponse({ message: { role: 'assistant', text: 'the complete pointer body' } }));
    await completeHeldWork(sid);

    const settled = controller.store.turnById('t1');
    assert.equal(settled.entries[0].text, 'the complete pointer body', 'the pointer SID fallback reached the store');
    assert.equal(settled.entries.length, 1, 'no duplicate entry was appended');
    assert.strictEqual(S.SV._conversationController(sid, container), controller, 'the same controller was used');
  });

  S.test('a current-owner entries failure reports once, re-arms the row, and a retry still expands', async (t) => {
    const sid = 'sess-elided-error-retry';
    const entriesCursor = 'retry1|00001|b';
    const reports = [];
    const previousClientErrors = globalThis.window.ClientErrors;
    globalThis.window.ClientErrors = { report: (...args) => reports.push(args) };
    try {
      const container = S.SV.createConversationView(sid);
      S.fakeDocument.body.appendChild(container);
      const attempts = [];
      S._fetchImpl = async (url) => {
        if (/entries=/.test(String(url))) {
          const held = deferred();
          attempts.push(held);
          return held.promise;
        }
        return jsonResponse(v4Page([elidedTurn(entriesCursor, 'retry1-final')]));
      };
      t.after(async () => {
        for (const attempt of attempts) attempt.resolve(failedResponse());
        await completeHeldWork(sid);
      });
      await S.SV._primeConversationView(sid, container);
      await pmakeElement.settleProjection(sid);
      const controller = S.SV._conversationController(sid, container);
      const row = pmakeElement.findByClass(container, 'conversation-elided-row');
      assert.ok(row, 'the elided turn shows its row');
      assert.equal(row.textContent, 'Show 1 more entry');
      assert.ok(controller.store.turnById('t1').elided, 'the resident record is the elided one');

      // Attempt 1: the CURRENT owner's entries request really starts, then answers 503.
      expandElidedRow(container, row, 't1', entriesCursor);
      assert.equal(attempts.length, 1, 'the entries request began while the owner is current');
      attempts[0].resolve(failedResponse());
      await completeHeldWork(sid);

      assert.equal(reports.length, 1, 'exactly one client error is reported');
      const [scope, error, details] = reports[0];
      assert.equal(scope, 'conversation-expand-elided');
      assert.equal(error.message, 'entries request failed (503)', 'the original error is reported');
      assert.equal(details.sessionId, sid, 'against the same session');
      assert.equal(details.turnId, 't1', 'and the same turn');
      assert.equal(row.disabled, false, 'the row is re-enabled');
      assert.equal(row.textContent, 'Could not load entries. Retry');
      assert.ok(controller.store.turnById('t1').elided, 'a failed attempt changed nothing in the store');
      assert.equal(attempts.length, 1, 'and issued no further request on its own');

      // Attempt 2: the same current owner retries through the real row event and succeeds.
      expandElidedRow(container, row, 't1', entriesCursor);
      assert.equal(attempts.length, 2, 'the retry really issued a second entries request');
      attempts[1].resolve(jsonResponse({ contractVersion: 4, turnId: 't1', entries: [
        { kind: 'answer', stableKeys: ['retry1-earlier'], text: 'an earlier answer', createdAtMs: 1001, final: false, hiddenReasoningCount: 0 },
      ] }));
      await completeHeldWork(sid);

      const settled = controller.store.turnById('t1');
      assert.equal(settled.elided, undefined, 'the retry consumed the elided marker');
      assert.equal(settled._expanded, true);
      assert.deepEqual(settled.entries.map(entry => (entry.stableKeys || [entry.stableKey])[0]),
        ['retry1-earlier', 'retry1-final'], 'both entries, once each, in position order');
      assert.equal(attempts.length, 2, 'still exactly two requests: the retry happened once');
      assert.equal(pmakeElement.findByClass(container, 'conversation-elided-row'), null, 'the row is gone once the entries landed');
      const rendered = turnNode(container, 't1').textContent;
      assert.ok(rendered.indexOf('an earlier answer') >= 0
        && rendered.indexOf('an earlier answer') < rendered.indexOf('the final answer'),
      'merged back in position order');
      assert.equal(reports.length, 1, 'the successful retry adds no second report');
    } finally {
      if (previousClientErrors === undefined) delete globalThis.window.ClientErrors;
      else globalThis.window.ClientErrors = previousClientErrors;
    }
  });

  S.test('an overflow render failure after its own store write still reaches the retry UI, and the retry still fetches', async (t) => {
    const sid = 'sess-overflow-self-invalidated-render';
    const rowId = 'overflow-self-invalidated-row';
    const sentinelError = new Error('overflow render exploded after the store write');
    const registry = S.SV._streamState._conversationControllers;
    let throwEnabled = true;
    let renderThrows = 0;
    const renderReasons = [];
    // Built through the registry with an EXPLICIT fixture instance: calling SV._conversationController
    // afterwards would mint a different instance id and replace this controller (and its store).
    const controller = registry.getOrCreate(sid, 4242, {
      render: (window, context) => {
        renderReasons.push(context?.reason);
        if (context?.reason === 'overflow-hydration' && throwEnabled) { renderThrows += 1; throw sentinelError; }
        return { committed: true, revision: window.revision };
      },
    });
    const releases = [];
    t.after(async () => {
      for (const release of releases) release();
      await completeHeldWork(sid);
      registry.dispose(sid, 'test');
    });

    controller.activate({});
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    const container = pmakeElement.mkContainer(sid);
    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    assert.strictEqual(card.closest('.conversation-view'), container, 'the card sits in its conversation container');
    assert.strictEqual(registry.get(sid), controller, 'the mounted card resolves THIS controller, not a new one');
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');
    assert.equal(controller.store.turnById('t1').entries[0].text, 'bounded preview');

    let started = 0;
    const firstFetch = deferred();
    releases.push(() => firstFetch.resolve(failedResponse()));
    S._fetchImpl = async () => { started += 1; return firstFetch.promise; };

    button.click();
    assert.equal(started, 1, 'the first content request began');
    firstFetch.resolve(jsonResponse({ message: { role: 'assistant', text: 'the complete overflow body' } }));
    await completeHeldWork(sid);

    assert.equal(controller.store.turnById('t1').entries[0].text, 'the complete overflow body',
      'the hydration write reached the store');
    assert.equal(renderThrows, 1, 'and the render callback really threw for that landing');
    assert.ok(renderReasons.includes('overflow-hydration'));
    assert.equal(button.textContent, 'Retry full content', 'the genuine render failure still reaches the retry UI');
    assert.equal(button.disabled, false);
    assert.equal(button.title, sentinelError.message, 'with the exact failure message');

    // The row's own write must not retire the row: a retry on the SAME current owner still works.
    throwEnabled = false;
    const secondFetch = deferred();
    releases.push(() => secondFetch.resolve(failedResponse()));
    S._fetchImpl = async () => { started += 1; return secondFetch.promise; };
    button.click();
    assert.equal(started, 2, 'the retry issued a second real request');
    secondFetch.resolve(jsonResponse({ message: { role: 'assistant', text: 'the second overflow body' } }));
    await completeHeldWork(sid);

    assert.equal(controller.store.turnById('t1').entries[0].text, 'the second overflow body',
      'the retry hydrated the current record');
    assert.equal(registry.diagnostics().controllerCount, 1, 'no second controller was adopted');
    assert.strictEqual(registry.get(sid), controller);
  });

  S.test('a stale overflow retry after a foreign replacement of the same key neither fetches nor overwrites', async (t) => {
    const sid = 'sess-overflow-foreign-replacement';
    const rowId = 'overflow-foreign-replacement-row';
    const sentinelError = new Error('overflow render exploded before the foreign replacement');
    const registry = S.SV._streamState._conversationControllers;
    const renderReasons = [];
    let renderThrows = 0;
    const controller = registry.getOrCreate(sid, 4243, {
      render: (window, context) => {
        renderReasons.push(context?.reason);
        if (context?.reason === 'overflow-hydration') { renderThrows += 1; throw sentinelError; }
        return { committed: true, revision: window.revision };
      },
    });
    const releases = [];
    t.after(async () => {
      for (const release of releases) release();
      await completeHeldWork(sid);
      registry.dispose(sid, 'test');
    });

    controller.activate({});
    controller.deliverPage(v4Page([overflowTurn(1, rowId, 'bounded preview')], { turnCount: 1 }));
    const container = pmakeElement.mkContainer(sid);
    const card = S.SV.renderConversationEvent(overflowEvent(sid, rowId, 'bounded preview'));
    container.appendChild(card);
    assert.strictEqual(registry.get(sid), controller, 'the mounted card resolves THIS controller, not a new one');
    const button = pmakeElement.findByClass(card, 'conversation-overflow-load');
    assert.ok(button, 'the overflow row exposes its loader');

    let started = 0;
    const firstFetch = deferred();
    releases.push(() => firstFetch.resolve(failedResponse()));
    S._fetchImpl = async () => { started += 1; return firstFetch.promise; };

    button.click();
    assert.equal(started, 1, 'the first content request began');
    firstFetch.resolve(jsonResponse({ message: { role: 'assistant', text: 'the complete overflow body' } }));
    await completeHeldWork(sid);

    assert.equal(controller.store.turnById('t1').entries[0].text, 'the complete overflow body',
      'the hydration write reached the store');
    assert.equal(renderThrows, 1, 'and the render callback really threw for that landing');
    assert.ok(renderReasons.includes('overflow-hydration'));
    assert.equal(button.textContent, 'Retry full content', 'the genuine render failure still reaches the retry UI');
    assert.equal(button.disabled, false);
    assert.equal(button.title, sentinelError.message, 'with the exact failure message');

    // The SAME key is replaced by a real page delivery (different rows and text): the stored turn is a
    // new object, so the retry button now belongs to a row whose record is gone.
    const hydratedTurn = controller.store.turnById('t1');
    controller.deliverPage(v4Page([
      overflowTurn(1, rowId, 'the foreign replacement text', { rowCount: 9, byteCount: 900 }),
    ], { turnCount: 1 }));
    const replacedTurn = controller.store.turnById('t1');
    assert.notStrictEqual(replacedTurn, hydratedTurn, 'the replacement is a new stored turn object');
    assert.strictEqual(controller.store.turnById('t1'), replacedTurn, 'and that object is the resident one');
    assert.equal(replacedTurn.entries[0].text, 'the foreign replacement text');

    const fetchesBefore = started;
    // A wrong fetch is detected by the dispatch counter alone: the shim must not mint an untracked
    // never-resolving promise, so it answers immediately with a non-ok response.
    S._fetchImpl = async () => { started += 1; return failedResponse(); };
    button.click();
    await completeHeldWork(sid);

    assert.equal(started, fetchesBefore, 'a row whose record was replaced must not fetch again');
    assert.equal(controller.store.turnById('t1').entries[0].text, 'the foreign replacement text',
      'and must never overwrite the replacement');
    assert.equal(button.textContent, 'Retry full content', 'the stale button is left as the reader found it');
    assert.equal(button.disabled, false);
    assert.equal(registry.diagnostics().controllerCount, 1, 'no second controller was adopted');
  });
});