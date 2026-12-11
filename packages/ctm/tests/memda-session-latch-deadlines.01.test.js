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
function rejectingPromptOutbox(markInflightResult = true) {
  return {
    appends: 0,
    marks: 0,
    append() { this.appends += 1; return null; },
    markInflight() { this.marks += 1; return markInflightResult; },
    fail() {},
    markQueued() {},
  };
}
function admittingPromptOutbox(markInflightResult = true) {
  return {
    appends: 0,
    marks: 0,
    append(sessionId, text, attachments, options) {
      this.appends += 1;
      return { sessionId, clientMessageId: options.clientMessageId, text, attachments };
    },
    markInflight() { this.marks += 1; return markInflightResult; },
    fail() {},
    markQueued() { return true; },
  };
}
const historyLatchCases = [
  {
    name: 'initial/replace history',
    prepare(client) {
      assert.equal(client.api.requestHistory(client.id, 'deadline-test', { force: true }), true);
    },
    latch: (ws) => ws.historyStatus === 'loading',
    released: (ws) => ws.historyStatus === 'error',
  },
  {
    name: 'older-page prepend',
    prepare(client) {
      client.ws.historyRequestId = 1;
      client.ws._histHasOlder = true;
      assert.equal(client.api._requestOlderHistoryForTest(client.id), true);
    },
    latch: (ws) => ws.historyOperationController.isLanePending('older'),
    released: (ws) => !ws.historyOperationController.isLanePending('older'),
  },
  {
    name: 'newer-page cursor',
    prepare(client) {
      client.ws.historyRequestId = 1;
      client.ws._histHasNewer = true;
      client.ws._histNewerCursor = 'cursor';
      assert.equal(client.api._requestNewerHistoryForTest(client.id, client.ws), true);
    },
    latch: (ws) => ws.historyOperationController.isLanePending('newer'),
    released: (ws) => !ws.historyOperationController.isLanePending('newer'),
  },
];
test('direct Memda send is blocked when durable outbox append is rejected', async () => {
  const outbox = rejectingPromptOutbox();
  const client = loadClient({ outbox, sendResult: true });
  const id = 'memda-outbox-direct';
  client.state.tabOrder = [];
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });

  const result = await client.api.sendExternalMessage(id, 'private prompt', []);

  assert.equal(result.ok, false);
  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(client.sent.length, 0);
  assert.equal(outbox.appends, 1);
  assert.equal(outbox.marks, 0);
});
test('generated Memda queue send is blocked when durable outbox append is rejected', async () => {
  const outbox = rejectingPromptOutbox();
  let fetches = 0;
  const client = loadClient({
    outbox,
    fetch: async () => { fetches += 1; return { ok: true, json: async () => ({ sessionId: 'memda-outbox-queue' }) }; },
  });
  const id = 'memda-outbox-queue';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.getState(id).isGenerating = true;

  const result = await client.api.sendExternalMessage(id, 'private prompt', []);

  assert.equal(result.ok, false);
  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(fetches, 0);
  assert.equal(client.sent.length, 0);
  assert.equal(outbox.marks, 0);
});
test('composer queue admission failure preserves input without a notification', async () => {
  const outbox = rejectingPromptOutbox();
  let notifications = 0;
  const textarea = { value: 'private prompt' };
  const container = { querySelector: () => textarea };
  const client = loadClient({
    outbox,
    getElementById: (id) => id === 'memda-session-memda-outbox-composer' ? container : null,
    toast: () => { notifications += 1; },
  });
  const id = 'memda-outbox-composer';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.getState(id).isGenerating = true;

  await client.api.sendMessage(id);

  assert.equal(textarea.value, 'private prompt');
  assert.equal(notifications, 0);
});
test('soft-interject send is blocked when durable outbox append is rejected', async () => {
  const outbox = rejectingPromptOutbox();
  let fetches = 0;
  const textarea = { value: 'private prompt' };
  const container = { querySelector: () => textarea };
  const client = loadClient({
    outbox,
    getElementById: (id) => id === 'memda-session-memda-outbox-interject' ? container : null,
    fetch: async () => { fetches += 1; return { ok: true, json: async () => ({}) }; },
  });
  const id = 'memda-outbox-interject';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.getState(id).isGenerating = true;

  await client.api._sendNowForTest(id);

  assert.equal(fetches, 0);
  assert.equal(textarea.value, 'private prompt');
  assert.equal(outbox.marks, 0);
});
test('session replacement from markInflight callback blocks soft-interject transport', async () => {
  const outbox = admittingPromptOutbox();
  let fetches = 0;
  const textarea = { value: 'private prompt' };
  const container = { querySelector: () => textarea };
  const client = loadClient({
    outbox,
    getElementById: (id) => id === 'memda-session-memda-steer-mark-replace' ? container : null,
    fetch: async () => { fetches += 1; return { ok: true, json: async () => ({}) }; },
  });
  const id = 'memda-steer-mark-replace';
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  client.api.getState(id).isGenerating = true;
  outbox.markInflight = () => {
    session.memdaState = { messages: [], inputAttachments: [], inputHistory: [] };
    return true;
  };

  await client.api._sendNowForTest(id);

  assert.equal(fetches, 0);
  assert.equal(textarea.value, 'private prompt');
});
test('outbox attempt rejection prevents direct transport, queue fetch, and steer fetch', async () => {
  let fetches = 0;
  const outbox = admittingPromptOutbox(false);
  const textarea = { value: 'private prompt' };
  const client = loadClient({
    outbox,
    sendResult: true,
    getElementById: (id) => id === 'memda-mark-steer' ? { querySelector: () => textarea } : null,
    fetch: async () => { fetches += 1; return { ok: true, json: async () => ({ sessionId: 'queued' }) }; },
  });
  const directId = 'memda-mark-direct';
  const queueId = 'memda-mark-queue';
  const steerId = 'memda-mark-steer';
  client.state.tabOrder = [];
  client.state.sessions.set(directId, { id: directId, meta: { type: 'memda' } });
  client.state.sessions.set(queueId, { id: queueId, meta: { type: 'memda' } });
  client.state.sessions.set(steerId, { id: steerId, meta: { type: 'memda' } });
  client.api.getState(queueId).isGenerating = true;
  client.api.getState(steerId).isGenerating = true;

  assert.equal((await client.api.sendExternalMessage(directId, 'private prompt', [])).error, 'private_prompt_unavailable');
  assert.equal((await client.api.sendExternalMessage(queueId, 'private prompt', [])).error, 'private_prompt_unavailable');
  await client.api._sendNowForTest(steerId);
  assert.equal(client.sent.length, 0);
  assert.equal(fetches, 0);
  assert.equal(textarea.value, 'private prompt');
});
test('successful direct and queued sends retain the admitted client message id', async () => {
  const outbox = admittingPromptOutbox();
  const client = loadClient({
    outbox,
    sendResult: true,
    fetch: async (_url, request) => ({
      ok: true,
      json: async () => ({ sessionId: 'memda-success-queue', requestBody: JSON.parse(request.body) }),
    }),
  });
  client.state.tabOrder = [];
  const directId = 'memda-success-direct';
  const queueId = 'memda-success-queue';
  client.state.sessions.set(directId, { id: directId, meta: { type: 'memda' } });
  client.state.sessions.set(queueId, { id: queueId, meta: { type: 'memda' } });
  client.api.getState(queueId).isGenerating = true;

  const direct = await client.api.sendExternalMessage(directId, 'direct prompt', []);
  const queued = await client.api.sendExternalMessage(queueId, 'queued prompt', []);

  assert.equal(direct.ok, true);
  assert.equal(client.sent.at(-1).clientMessageId, direct.clientMessageId);
  assert.equal(queued.ok, true);
  assert.equal(queued.state.requestBody.items[0].clientMessageId, queued.clientMessageId);
  assert.equal(outbox.marks, 2);
});
test('replacing the captured outbox during queue fetch denies completion effects', async () => {
  const outbox = admittingPromptOutbox();
  let resolveFetch;
  const client = loadClient({ outbox, fetch: () => new Promise((resolve) => { resolveFetch = resolve; }) });
  const id = 'memda-stale-queue-outbox';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = client.api.getState(id);
  ws.isGenerating = true;

  const pending = client.api.sendExternalMessage(id, 'private prompt', []);
  assert.equal(typeof resolveFetch, 'function');
  client.window.CTMPromptOutbox = admittingPromptOutbox();
  resolveFetch({ ok: true, json: async () => ({ sessionId: id, items: [{ id: 'queued' }] }) });
  const result = await pending;

  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(ws.queueState, null);
  assert.equal(ws.inputHistory.length, 0);
});
test('replacing the captured outbox during steer fetch preserves composer and skips fallback', async () => {
  const outbox = admittingPromptOutbox();
  let resolveFetch;
  let fetches = 0;
  const textarea = { value: 'private prompt' };
  const container = { querySelector: () => textarea };
  const client = loadClient({
    outbox,
    getElementById: (id) => id === 'memda-session-memda-stale-steer-outbox' ? container : null,
    fetch: () => { fetches += 1; return new Promise((resolve) => { resolveFetch = resolve; }); },
  });
  const id = 'memda-stale-steer-outbox';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.getState(id).isGenerating = true;

  const pending = client.api._sendNowForTest(id);
  assert.equal(typeof resolveFetch, 'function');
  client.window.CTMPromptOutbox = admittingPromptOutbox();
  resolveFetch({ ok: true, json: async () => ({}) });
  await pending;

  assert.equal(fetches, 1);
  assert.equal(textarea.value, 'private prompt');
});
test('replacing the captured outbox during location preflight prevents late websocket send', async () => {
  const outbox = admittingPromptOutbox();
  let resolveLocation;
  const client = loadClient({ outbox, sendResult: true });
  const id = 'memda-stale-location-outbox';
  client.state.tabOrder = [];
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.window.MemdaShell = { location: { prepareForMessage: () => new Promise((resolve) => { resolveLocation = resolve; }) } };

  const pending = client.api.sendExternalMessage(id, 'private prompt', []);
  assert.equal(typeof resolveLocation, 'function');
  client.window.CTMPromptOutbox = admittingPromptOutbox();
  resolveLocation();
  const result = await pending;

  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(client.sent.length, 0);
});
test('an isCurrent callback that replaces the global outbox cannot admit location work', async () => {
  let client;
  let currentCalls = 0;
  let locationCalls = 0;
  const replacement = admittingPromptOutbox();
  const outbox = admittingPromptOutbox();
  outbox.isCurrent = () => {
    currentCalls += 1;
    if (currentCalls === 2) client.window.CTMPromptOutbox = replacement;
    return true;
  };
  client = loadClient({ outbox, sendResult: true });
  const id = 'memda-predicate-replaces-outbox';
  client.state.tabOrder = [];
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.window.MemdaShell = { location: { prepareForMessage() { locationCalls += 1; } } };

  const result = await client.api.sendExternalMessage(id, 'private prompt', []);

  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(locationCalls, 0);
  assert.equal(client.sent.length, 0);
});
test('session-state replacement during location preflight denies the captured prompt', async () => {
  const outbox = admittingPromptOutbox();
  let resolveLocation;
  const client = loadClient({ outbox, sendResult: true });
  const id = 'memda-replaced-location-session';
  client.state.tabOrder = [];
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  const oldWs = client.api.getState(id);
  client.window.MemdaShell = { location: { prepareForMessage: () => new Promise((resolve) => { resolveLocation = resolve; }) } };

  const pending = client.api.sendExternalMessage(id, 'private prompt', []);
  const replacementWs = { messages: [], inputHistory: [], isGenerating: false };
  session.memdaState = replacementWs;
  resolveLocation();
  const result = await pending;

  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(client.sent.length, 0);
  assert.equal(oldWs.inputHistory.length, 0);
  assert.equal(replacementWs.inputHistory.length, 0);
});
test('rejected stale location preflight does not log after scope loss', async () => {
  const outbox = admittingPromptOutbox();
  let rejectLocation;
  let warnings = 0;
  const client = loadClient({ outbox, warn: () => { warnings += 1; } });
  const id = 'memda-stale-location-rejection';
  client.state.tabOrder = [];
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  client.api.getState(id);
  client.window.MemdaShell = { location: { prepareForMessage: () => new Promise((_resolve, reject) => { rejectLocation = reject; }) } };

  const pending = client.api.sendExternalMessage(id, 'private prompt', []);
  session.memdaState = { messages: [], inputHistory: [] };
  client.window.CTMPromptOutbox = admittingPromptOutbox();
  rejectLocation(new Error('private location failure'));
  const result = await pending;

  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(warnings, 0);
});
test('session-state replacement during queue response denies queue state and history', async () => {
  const outbox = admittingPromptOutbox();
  let resolveJson;
  const client = loadClient({
    outbox,
    fetch: () => ({ ok: true, json: () => new Promise((resolve) => { resolveJson = resolve; }) }),
  });
  const id = 'memda-replaced-queue-session';
  const session = { id, meta: { type: 'memda' } };
  client.state.sessions.set(id, session);
  const oldWs = client.api.getState(id);
  oldWs.isGenerating = true;

  const pending = client.api.sendExternalMessage(id, 'private prompt', []);
  await Promise.resolve();
  assert.equal(typeof resolveJson, 'function');
  const replacementWs = { queueState: null, inputHistory: [], isQueueingMessage: false };
  session.memdaState = replacementWs;
  resolveJson({ sessionId: id, items: [{ id: 'accepted' }] });
  const result = await pending;

  assert.equal(result.error, 'private_prompt_unavailable');
  assert.equal(oldWs.queueState, null);
  assert.equal(oldWs.inputHistory.length, 0);
  assert.equal(replacementWs.queueState, null);
  assert.equal(replacementWs.inputHistory.length, 0);
});
for (const latchCase of historyLatchCases) {
  test(`${latchCase.name} owns a deadline that releases its latch`, () => {
    const client = seededClient();
    latchCase.prepare(client);
    assert.equal(latchCase.latch(client.ws), true);
    assert.equal(client.sent.at(-1).type, 'memda-history-request');
    client.fireDeadline(15_000);
    assert.equal(latchCase.released(client.ws), true);
    assert.equal(client.ws.historyStatus, 'error');
  });
}
test('a superseded history deadline cannot overwrite a newer request', () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'first', { force: true }), true);
  assert.equal(client.ws.historyRequestId, 1);
  assert.equal(client.api.requestHistory(client.id, 'second', { force: true }), true);
  assert.equal(client.ws.historyRequestId, 2);
  assert.equal(client.timerCount(15_000), 1, 'superseded deadline is cleared synchronously');
  client.api._markHistoryRequestTimedOutForTest(client.id, client.ws, {
    requestId: 1, mode: 'replace', latch: 'history',
  });
  assert.equal(client.ws.historyStatus, 'loading');
  assert.equal(client.ws.historyRequestId, 2);
});
test('content reset fences the old reply and retains one monotonic replacement deadline', () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'before-reset', { force: true }), true);
  const staleRequest = { ...client.sent.at(-1) };

  client.api.handleContentGenerationChanged({ id: client.id, reason: 'test-reset' });

  const replacement = client.sent.at(-1);
  assert.ok(replacement.historyRequestId > staleRequest.historyRequestId);
  assert.ok(replacement.historyCycleId > staleRequest.historyCycleId);
  assert.equal(client.timerCount(15_000), 1);

  client.api.handleHistory({
    type: 'memda-history',
    id: client.id,
    historyRequestId: staleRequest.historyRequestId,
    historyContractVersion: staleRequest.historyContractVersion,
    historyCycleId: staleRequest.historyCycleId,
    historyMode: staleRequest.historyMode,
    requestedGeneration: staleRequest.requestedGeneration,
    requestedOrderingGeneration: staleRequest.requestedOrderingGeneration,
    requestedCursor: staleRequest.historyCursor,
    messages: [{ historyRowUuid: 'stale-after-reset', role: 'user', content: 'stale' }],
  });

  assert.equal(client.ws.messages.some((message) => message.historyRowUuid === 'stale-after-reset'), false);
  assert.equal(client.ws.historyOperationController.isLanePending('history'), true);
  assert.equal(client.timerCount(15_000), 1);
});
test('historyMode-only degraded older reply settles the exact older operation', () => {
  const client = seededClient();
  client.ws._histHasOlder = true;
  client.ws._histOlderCursor = 'older-alias';
  assert.equal(client.api._requestOlderHistoryForTest(client.id), true);
  const request = client.sent.at(-1);

  client.api.handleHistory({
    type: 'memda-history',
    id: client.id,
    historyRequestId: request.historyRequestId,
    historyContractVersion: request.historyContractVersion,
    historyCycleId: request.historyCycleId,
    historyMode: request.historyMode,
    requestedGeneration: request.requestedGeneration,
    requestedOrderingGeneration: request.requestedOrderingGeneration,
    requestedCursor: request.historyCursor,
    messages: [],
    degraded: true,
    degradedReason: 'pool_timeout',
  });

  assert.equal(client.ws.historyOperationController.operation(request.historyRequestId).status, 'failed');
  assert.equal(client.ws.historyOperationController.isLanePending('older'), false);
});
test('disposing a session controller cancels every owned deadline', () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'dispose-test', { force: true }), true);
  client.ws._histHasOlder = true;
  assert.equal(client.api._requestOlderHistoryForTest(client.id), true);
  assert.equal(client.timerCount(15_000), 2);

  assert.equal(client.api.disposeSession(client.id, 'test-delete'), true);

  assert.equal(client.timerCount(15_000), 0);
  assert.equal(client.ws.historyOperationController.diagnostics().disposed, true);
});
test('external interaction clients close exactly once on replacement, removal, and pagehide without history state', () => {
  const client = loadClient();
  const closes = { first: 0, second: 0, page: 0 };
  client.api._setExternalInteractionClientForTest('replace', { close() { closes.first += 1; } });
  client.api._setExternalInteractionClientForTest('replace', { close() { closes.second += 1; } });
  assert.equal(closes.first, 1);
  assert.equal(client.api.disposeSession('replace', 'removed'), true);
  assert.equal(client.api.disposeSession('replace', 'removed-again'), false);
  assert.equal(closes.second, 1);
  client.api._setExternalInteractionClientForTest('page', { close() { closes.page += 1; } });
  client.listeners.get('pagehide')();
  client.listeners.get('pagehide')();
  assert.equal(closes.page, 1);
});
test('BFCache suspension preserves history controller and recreates one converging interaction client', async () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'bfcache-before', { force: true }), true);
  const controller = client.ws.historyOperationController;
  client.ws.goalProjection = { goalId: 'goal-1', interaction: { interactionId: 'int-1', goalId: 'goal-1', version: 1 } };
  let suspendedCloses = 0;
  client.api._setExternalInteractionClientForTest(client.id, { close() { suspendedCloses += 1; } });
  let creates = 0; let subscribes = 0; let hydrates = 0; let listener;
  client.window.MemdaExternalInteraction = {
    normalize: (value) => value,
    createClient() {
      creates += 1;
      return {
        subscribe(fn) { subscribes += 1; listener = fn; return () => {}; },
        async hydrate() { hydrates += 1; listener({ interactionId: 'int-1', goalId: 'goal-1', version: 2 }); },
        close() {},
      };
    },
  };
  client.listeners.get('pagehide')({ persisted: true });
  assert.equal(suspendedCloses, 1);
  assert.equal(controller.diagnostics().disposed, false);
  client.listeners.get('pageshow')({ persisted: true });
  client.listeners.get('pageshow')({ persisted: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(creates, 1);
  assert.equal(subscribes, 1);
  assert.equal(hydrates, 2);
  assert.equal(client.ws.goalProjection.interaction.version, 2);
  assert.equal(client.api.requestHistory(client.id, 'bfcache-after', { force: true }), true);
  assert.equal(controller.diagnostics().disposed, false);
});
test('older and newer pagination sends use distinct transport request ids', () => {
  const client = seededClient();
  client.ws.historyRequestId = 7;
  client.ws._histHasOlder = true;
  client.ws._histOlderCursor = 'older-cursor';
  client.ws._histHasNewer = true;
  client.ws._histNewerCursor = 'newer-cursor';

  assert.equal(client.api._requestOlderHistoryForTest(client.id), true);
  assert.equal(client.api._requestNewerHistoryForTest(client.id, client.ws), true);

  const [older, newer] = client.sent.filter(
    (message) => message.type === 'memda-history-request',
  ).slice(-2);
  assert.equal(older.mode, 'prepend');
  assert.equal(newer.mode, 'newer');
  assert.ok(Number(older.historyRequestId) > 0);
  assert.ok(Number(newer.historyRequestId) > 0);
  assert.notEqual(older.historyRequestId, newer.historyRequestId);
});
test('watermark refresh registers only the append operation that is sent', () => {
  const client = seededClient();
  client.ws._historyProjectionEpoch = 4;
  client.ws._durableHistoryRows = [{ historyRowUuid: 'watermark-row' }];

  assert.equal(client.api.requestHistory(client.id, 'watermark-refresh', { force: true }), true);

  const pending = client.ws.historyOperationController.pendingOperations();
  assert.equal(client.sent.at(-1).mode, 'append');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].mode, 'append');
});
test('a history deadline releases cursor-recovery ownership', () => {
  const client = seededClient();
  client.ws._historyCursorRecoveryPending = true;
  assert.equal(client.api.requestHistory(client.id, 'cursor-recovery', {
    force: true,
    watermark: false,
  }), true);

  client.fireDeadline(15_000);
  assert.equal(client.ws._historyCursorRecoveryPending, false);
  assert.equal(client.ws.historyStatus, 'error');
});
test('history reprojection owns its 30 second deadline', () => {
  const client = seededClient();
  client.ws.id = client.id;
  assert.equal(client.api._requestHistoryReprojectionForTest(client.ws, 'deadline-test'), true);
  assert.equal(client.ws._historyReprojectPending, true);
  assert.equal(client.sent.at(-1).type, 'memda-history-reproject');
  client.fireDeadline(30_000);
  assert.equal(client.ws._historyReprojectPending, false);
  assert.notEqual(client.ws.historyStatus, 'error', 'repair timeout does not fail transcript history');
  assert.match(client.ws.historyIntegrityError, /timed out/i);
});
test('missing and zero repair ids cannot terminate the active repair', () => {
  for (const requestId of [undefined, 0]) {
    const client = seededClient();
    client.ws.id = client.id;
    assert.equal(client.api._requestHistoryReprojectionForTest(client.ws, 'ownership-test'), true);
    const activeId = client.ws._historyReprojectRequestId;

    client.api.handleHistoryReprojectResult({
      type: 'memda-history-reproject-result',
      id: client.id,
      requestId,
      status: 'failed',
      error: 'uncorrelated',
    });

    assert.equal(client.ws._historyReprojectRequestId, activeId);
    assert.equal(client.ws._historyReprojectPending, true);
    assert.equal(client.hasTimer(30_000), true);
  }
});
test('a stale repair result cannot terminate a newer repair', () => {
  const client = seededClient();
  client.ws.id = client.id;
  assert.equal(client.api._requestHistoryReprojectionForTest(client.ws, 'first-repair'), true);
  const firstId = client.ws._historyReprojectRequestId;
  client.api.handleHistoryReprojectResult({
    id: client.id, requestId: firstId, status: 'failed', error: 'first failed',
  });
  assert.equal(client.api._requestHistoryReprojectionForTest(client.ws, 'second-repair'), true);
  const secondId = client.ws._historyReprojectRequestId;
  assert.notEqual(secondId, firstId);

  client.api.handleHistoryReprojectResult({
    id: client.id, requestId: firstId, status: 'repaired',
  });

  assert.equal(client.ws._historyReprojectRequestId, secondId);
  assert.equal(client.ws._historyReprojectPending, true);
  assert.equal(client.hasTimer(30_000), true);
});
test('an owned repair result clears only its exact repair deadline', () => {
  const client = seededClient();
  client.ws.id = client.id;
  assert.equal(client.api.requestHistory(client.id, 'parallel-history', { force: true }), true);
  assert.equal(client.api._requestHistoryReprojectionForTest(client.ws, 'owned-repair'), true);
  const repairId = client.ws._historyReprojectRequestId;

  client.api.handleHistoryReprojectResult({
    id: client.id, requestId: repairId, status: 'repaired',
  });

  assert.equal(client.ws._historyReprojectPending, false);
  assert.equal(client.hasTimer(30_000), false);
  assert.equal(client.hasTimer(15_000), true, 'history operation deadline remains armed');
});
test('wrong version 3 correlation cannot clear the owner deadline or mutate history', () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'strict-v3', { force: true }), true);
  const request = client.sent.find((message) => message.type === 'memda-history-request');

  client.api.handleHistory({
    type: 'memda-history', id: client.id,
    historyRequestId: request.historyRequestId,
    historyContractVersion: request.historyContractVersion,
    historyCycleId: request.historyCycleId,
    historyMode: request.historyMode,
    requestedCursor: 'wrong-cursor',
    requestedGeneration: request.requestedGeneration + 1,
    requestedOrderingGeneration: request.requestedOrderingGeneration,
    mode: request.mode,
    messages: [{ role: 'user', content: 'must not apply', historyRowUuid: 'wrong-v3' }],
  });

  const operation = client.ws.historyOperationController.operation(request.historyRequestId);
  assert.equal(operation.status, 'pending');
  assert.equal(client.hasTimer(15_000), true);
  assert.equal(client.ws.messages.length, 0);
});
test('duplicate history delivery is a no-op with an explicit rejection classification', () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'duplicate-v3', { force: true }), true);
  const request = client.sent.find((message) => message.type === 'memda-history-request');
  const reply = {
    type: 'memda-history', id: client.id,
    historyRequestId: request.historyRequestId,
    historyContractVersion: request.historyContractVersion,
    historyCycleId: request.historyCycleId,
    historyMode: request.historyMode,
    requestedCursor: request.historyCursor,
    requestedGeneration: request.requestedGeneration,
    requestedOrderingGeneration: request.requestedOrderingGeneration,
    mode: request.mode,
    messages: [{ role: 'user', content: 'once', historyRowUuid: 'duplicate-row' }],
  };
  client.api.handleHistory(reply);
  client.api.handleHistory(reply);

  assert.deepEqual(Array.from(client.ws.messages, (message) => message.content), ['once']);
  assert.ok(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some(
    (event) => event.event === 'history_reply_rejected'
      && event.reason === 'request_duplicate',
  ));
});
test('a higher timeline generation emits one content-free reset diagnostic', () => {
  const client = seededClient();
  const deliver = (request, generation, rowId) => client.api.handleHistory({
    type: 'memda-history', id: client.id,
    historyRequestId: request.historyRequestId,
    historyContractVersion: request.historyContractVersion,
    historyCycleId: request.historyCycleId,
    historyMode: request.historyMode,
    requestedCursor: request.historyCursor,
    requestedGeneration: request.requestedGeneration,
    requestedOrderingGeneration: request.requestedOrderingGeneration,
    mode: request.mode,
    timeline: { identity: 'timeline-1', generation },
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation,
    },
    projection: { valid: true, status: 'valid', epoch: generation },
    messages: [{ role: 'user', content: `generation ${generation}`, historyRowUuid: rowId }],
  });

  client.api.requestHistory(client.id, 'generation-1', { force: true });
  deliver(client.sent.find((message) => message.type === 'memda-history-request'), 1, 'row-1');
  client.api.requestHistory(client.id, 'generation-2', { force: true, noCache: true });
  const requests = client.sent.filter((message) => message.type === 'memda-history-request');
  deliver(requests.at(-1), 2, 'row-2');

  const resets = client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.filter(
    (event) => event.event === 'history_generation_reset_total',
  );
  assert.equal(
    resets.length,
    1,
    JSON.stringify(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS),
  );
  assert.equal(resets[0].oldGeneration, 1);
  assert.equal(resets[0].newGeneration, 2);
  assert.match(resets[0].oldIdentityHash, /^[0-9a-f]{8}$/);
  assert.match(resets[0].newIdentityHash, /^[0-9a-f]{8}$/);
  assert.equal(resets[0].pendingOperationsFenced, 0);
  assert.equal('content' in resets[0], false);
  assert.equal('messages' in resets[0], false);
});
test('legacy exact-id replies remain bounded and emit compatibility telemetry', () => {
  const client = seededClient();
  assert.equal(client.api.requestHistory(client.id, 'legacy-owner', { force: true }), true);
  const first = client.sent.find((message) => message.type === 'memda-history-request');
  client.api.handleHistory({
    type: 'memda-history', id: client.id,
    historyRequestId: first.historyRequestId,
    mode: first.mode,
    messages: [{ role: 'user', content: 'legacy accepted', historyRowUuid: 'legacy-row' }],
  });
  assert.equal(client.ws.messages[0].content, 'legacy accepted');
  assert.ok(client.window.__CTM_MEMDA_HISTORY_PROTOCOL_EVENTS.some(
    (event) => event.event === 'history_reply_legacy_contract',
  ));

  assert.equal(client.api.requestHistory(client.id, 'next-owner', { force: true }), true);
  const requests = client.sent.filter((message) => message.type === 'memda-history-request');
  assert.notEqual(requests[0].historyRequestId, requests[1].historyRequestId);
});
test('history request propagates its deadline budget to the server', () => {
  const client = seededClient();
  client.api.requestHistory(client.id, 'deadline-budget', { force: true });
  assert.equal(client.sent.at(-1).deadlineMs, 15_000);
});
test('a failed websocket send falls through immediately instead of arming a skeleton', async () => {
  let fetches = 0;
  const client = loadClient({
    sendResult: false,
    fetch: async () => {
      fetches += 1;
      return { ok: false, status: 503, json: async () => ({}) };
    },
  });
  const id = 'memda-send-dropped';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  assert.equal(client.api.requestHistory(id, 'send-drop', { force: true }), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetches, 1);
  assert.equal(client.api.getState(id).historyStatus, 'error');
});
test('a degraded empty reply is unavailable, not a confirmed empty conversation', async () => {
  let fetches = 0;
  const client = loadClient({
    fetch: async () => {
      fetches += 1;
      return { ok: false, status: 503, json: async () => ({}) };
    },
  });
  const id = 'memda-degraded-empty';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'degraded-empty', { force: true });
  client.api.handleHistory({
    type: 'memda-history', id,
    historyRequestId: client.api.getState(id).historyRequestId,
    messages: [], total: 0,
    degraded: true, degradedReason: 'pool_paused',
  });
  await new Promise((resolve) => setImmediate(resolve));
  const ws = client.api.getState(id);
  assert.equal(ws.historyStatus, 'error');
  assert.match(ws.historyError, /paused/i);
  assert.equal(fetches, 1, 'one failed ws attempt gets one HTTP fallback');
  assert.notEqual(ws.historyConfirmedEmpty, true);
});
test('only a fresh successful empty reply confirms an empty conversation', () => {
  const client = loadClient();
  const id = 'memda-fresh-empty';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'fresh-empty', { force: true });
  client.api.handleHistory({
    type: 'memda-history', id,
    historyRequestId: client.api.getState(id).historyRequestId,
    messages: [], total: 0,
    coverage: {
      level: 'complete', authoritative: true, complete: true, generation: 1,
      olderCursor: null, newerCursor: null, gaps: [],
    },
  });
  const ws = client.api.getState(id);
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.historyConfirmedEmpty, true);
});
test('HTTP fallback success is ingested through the ordinary history handler', async () => {
  let fetches = 0;
  let fallbackUrl = null;
  const client = loadClient({
    sendResult: false,
    fetch: async (url) => {
      if (String(url).startsWith('/api/session/messages?')) {
        fetches += 1;
        fallbackUrl = new URL(String(url), 'http://ctm.test');
      }
      const params = fallbackUrl && fallbackUrl.searchParams;
      return {
        ok: true,
        headers: {
          get(name) {
            const values = {
              'X-CTM-History-Request-Id': params?.get('historyRequestId'),
              'X-CTM-History-Contract-Version': params?.get('historyContractVersion'),
              'X-CTM-History-Cycle-Id': params?.get('historyCycleId'),
              'X-CTM-History-Mode': params?.get('historyMode'),
              'X-CTM-History-Cursor': encodeURIComponent(params?.get('historyCursor') || ''),
              'X-CTM-History-Requested-Generation': params?.get('requestedGeneration'),
              'X-CTM-History-Requested-Ordering-Generation': params?.get('requestedOrderingGeneration'),
            };
            return values[name] ?? null;
          },
        },
        json: async () => String(url).startsWith('/api/session/messages?')
          ? ({ messages: [{ role: 'user', content: 'restored', historyRowUuid: 'restored-1' }], total: 1, has_more: false })
          : ({}),
      };
    },
  });
  const id = 'memda-http-heal';
  client.state.sessions.set(id, { id, meta: { type: 'memda' } });
  client.api.requestHistory(id, 'http-heal', { force: true });
  const websocketRequest = client.sent.find((message) => message.type === 'memda-history-request');
  await new Promise((resolve) => setImmediate(resolve));
  const ws = client.api.getState(id);
  assert.equal(fetches, 1);
  assert.equal(fallbackUrl.searchParams.get('historyContractVersion'), '3');
  assert.notEqual(
    Number(fallbackUrl.searchParams.get('historyRequestId')),
    websocketRequest.historyRequestId,
  );
  assert.equal(ws.historyStatus, 'loaded');
  assert.equal(ws.messages[0].content, 'restored');

  client.api.handleHistory({
    type: 'memda-history',
    id,
    historyRequestId: websocketRequest.historyRequestId,
    historyContractVersion: websocketRequest.historyContractVersion,
    historyCycleId: websocketRequest.historyCycleId,
    historyMode: websocketRequest.historyMode,
    requestedCursor: websocketRequest.historyCursor,
    requestedGeneration: websocketRequest.requestedGeneration,
    requestedOrderingGeneration: websocketRequest.requestedOrderingGeneration,
    mode: websocketRequest.mode,
    messages: [{ role: 'user', content: 'late websocket', historyRowUuid: 'late-ws-1' }],
  });
  assert.equal(ws.messages[0].content, 'restored', 'late websocket reply cannot replace HTTP result');
});
