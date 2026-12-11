'use strict';

// The browser used to send the CTM session id as
// `codingRunId` on both Interject entry points, but Memda's
// CodingRunController.steer() keys activeRuns/inputQueues by the per-turn
// runtimeTurnId (server.js resolveMemdaRuntimeTurnId → passed through as
// `codingRunId` on /api/memda/coding/turn, and as `turnId` on every
// runtimeWorkRegistry.startTurn/applyMemdaProgress call). The id-space
// mismatch made steer() miss structurally, every time (409 "run is not
// active"). The fix: the runtime-work-registry snapshot now carries a
// top-level `runtimeTurnId` (lib/runtime-work-registry.js), the client
// remembers it off the work-state push (memda-session.js handleWorkState),
// and both steer call sites (interjectQueuedItem, sendNow) send it instead
// of the session id.
//
// This test drives the REAL client functions via the exported test seams
// (`_interjectQueuedItemForTest`, `_sendNowForTest`, `handleWorkState`) —
// it does not reimplement the id-selection logic. It is a client-only unit
// test: it does not start a live Memda run or hit a real coding turn, so it
// cannot by itself confirm the server round-trip returns `ok:true` from a
// live coding session. See the report for what remains unverified live.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadMemdaSessionDependencies } = require('./helpers/load-memda-session-dependencies');

function classList() {
  const values = new Set();
  return {
    add(...names) { names.forEach((n) => values.add(n)); },
    remove(...names) { names.forEach((n) => values.delete(n)); },
    toggle(name, force) {
      if (force === undefined) force = !values.has(name);
      if (force) values.add(name); else values.delete(name);
      return force;
    },
    contains(name) { return values.has(name); },
  };
}

function makeTextarea(rootEl) {
  return {
    value: '',
    style: {},
    classList: classList(),
    scrollHeight: 40,
    selectionStart: 0,
    selectionEnd: 0,
    closest(selector) { return selector === '.memda-session' ? rootEl : null; },
    setAttribute() {},
    addEventListener() {},
  };
}

function makeContainer(id, textarea) {
  return {
    id: 'memda-session-' + id,
    querySelectorAll() { return []; },
    querySelector(selector) {
      if (selector === '.memda-input') return textarea;
      return null;
    },
  };
}

function loadMemdaSession(options = {}) {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  const state = { sessions: new Map(), activeTab: null, token: 'test-token' };
  const fetchCalls = [];
  const clientErrors = [];
  const elementsById = new Map();
  const window = { confirm: () => true };
  window.ClientErrors = {
    tail: (label) => (error) => clientErrors.push({ label, error }),
    report: (label, error) => clientErrors.push({ label, error }),
  };
  if (options.outbox) window.CTMPromptOutbox = options.outbox;
  const document = {
    activeElement: null,
    visibilityState: 'visible',
    getElementById(id) { return elementsById.get(id) || null; },
    createElement() { return { style: {}, classList: classList(), appendChild() {}, setAttribute() {} }; },
    addEventListener() {},
  };
  const sandbox = {
    window,
    document,
    navigator: { clipboard: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Date,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    // Every steer/queue-action fetch resolves ok:true — the assertions are on
    // WHAT was sent (the request body), which is the whole point.
    fetch(url, opts) {
      const call = { url, opts, body: opts && opts.body ? JSON.parse(opts.body) : null };
      fetchCalls.push(call);
      if (options.respond) return options.respond(call);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { ok: true } }) });
    },
    toast() {},
    send() {},
    state,
    escHtml: String,
    DOMPurify: { sanitize: String },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  loadMemdaSessionDependencies(sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/memda-goal-projection.js'), 'utf8'), sandbox);
  vm.runInNewContext(code, sandbox);
  return {
    WS: window.MemdaSession,
    state,
    fetchCalls,
    clientErrors,
    elementsById,
  };
}

function realOutboxFixture() {
  const values = new Map();
  let now = 1000;
  const outbox = require('../public/js/prompt-outbox').createPromptOutbox({
    storage: {
      getItem: (key) => values.get(key) || null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
    now: () => now, processEpoch: 'interject-fixture',
    setTimer: () => 0, clearTimer() {},
  });
  const calls = [];
  for (const name of ['append', 'markInflight', 'markQueued', 'fail']) {
    const actual = outbox[name];
    outbox[name] = (...args) => {
      calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
      return actual(...args);
    };
  }
  return { outbox, calls, setNow(value) { now = value; } };
}

function steeringSession(h, durable) {
  const id = 'ctm-delivery-controls';
  const ws = seedGeneratingSession(h, id);
  h.WS.handleWorkState({ id, state: { runtimeTurnId: 'runtime-delivery', tasks: [], counts: {},
    goal: durable ? { goalId: 'goal-delivery', version: 1, sessionId: id, activationTurnId: 'runtime-delivery', status: 'active' } : null } });
  return { id, ws };
}

function fixtureResponse(ok, body) {
  return Promise.resolve({ ok, json: () => Promise.resolve(body) });
}

for (const durable of [false, true]) {
  for (const accepted of [false, true]) {
    test(`queued ${durable ? 'durable' : 'ordinary'} interject removes its exact item only after acceptance=${accepted}`, async () => {
      let settle;
      const response = new Promise((resolve) => { settle = resolve; });
      const h = loadMemdaSession({ respond: (call) => call.url === '/api/memda/coding/steer'
        ? response : fixtureResponse(true, { sessionId: 'ctm-delivery-controls', items: [] }) });
      const { id, ws } = steeringSession(h, durable);
      const pending = h.WS._interjectQueuedItemForTest(id, { id: 'item-exact', clientMessageId: 'message-exact', text: 'Inspect parser' });
      const steer = h.fetchCalls[0];
      assert.deepEqual(steer.body, { codingRunId: 'runtime-delivery', ...(durable ? { ctmSessionId: id } : {}),
        text: 'Inspect parser', source: 'interject', clientMessageId: 'message-exact' });
      assert.equal(ws._deliveredQueueItemIds?.['item-exact'], undefined);
      assert.equal(h.fetchCalls.length, 1, 'no queue action precedes the accepted steer response');
      settle({ ok: accepted, json: () => Promise.resolve(accepted ? { data: { ok: true } } : { error: 'steer rejected' }) });
      await pending;
      const actions = h.fetchCalls.filter((call) => call.url.startsWith('/api/queues/'));
      if (accepted) {
        assert.equal(ws._deliveredQueueItemIds['item-exact'], true);
        assert.equal(actions.length, 1);
        assert.equal(actions[0].url, '/api/queues/' + id + '/remove');
        assert.equal(actions[0].opts.method, 'POST');
        assert.equal(actions[0].opts.headers.Authorization, 'Bearer test-token');
        assert.deepEqual(actions[0].body, { itemId: 'item-exact' });
      } else {
        assert.equal(ws._deliveredQueueItemIds?.['item-exact'], undefined);
        assert.deepEqual(actions, []);
      }
    });
  }
  for (const outcome of ['steer accepted', 'fallback accepted', 'fallback rejected']) {
    test(`sendNow ${durable ? 'durable' : 'ordinary'} preserves actual outbox and composer lifecycle: ${outcome}`, async () => {
      const fixture = realOutboxFixture();
      const id = 'ctm-delivery-controls';
      const fallbackRowsAtFetch = [];
      const h = loadMemdaSession({ outbox: fixture.outbox, respond(call) {
        if (call.url === '/api/memda/coding/steer') return {
          ok: outcome === 'steer accepted',
          json: async () => {
            if (outcome !== 'steer accepted') fixture.setNow(6000);
            return { error: 'steer rejected', data: { ok: true } };
          },
        };
        if (call.url === '/api/queues') {
          fallbackRowsAtFetch.push(fixture.outbox.list(id)[0]);
          return outcome === 'fallback accepted'
            ? fixtureResponse(true, { sessionId: id, status: 'queued', items: call.body.items })
            : fixtureResponse(false, { error: 'queue rejected' });
        }
        return fixtureResponse(true, {});
      } });
      const { ws } = steeringSession(h, durable);
      const container = makeContainer(id, null);
      const textarea = makeTextarea(container);
      textarea.value = 'Inspect parser';
      container.querySelector = (selector) => selector === '.memda-input' ? textarea : null;
      h.elementsById.set('memda-session-' + id, container);
      await h.WS._sendNowForTest(id);
      assert.deepEqual(h.clientErrors, [], 'draft completion has no hidden fixture exception');
      const steer = h.fetchCalls.find((call) => call.url === '/api/memda/coding/steer');
      const messageId = steer.body.clientMessageId;
      assert.ok(messageId.startsWith('umsg-'));
      assert.deepEqual(steer.body, { codingRunId: 'runtime-delivery', ...(durable ? { ctmSessionId: id } : {}),
        text: 'Inspect parser', source: 'interject', clientMessageId: messageId });
      const prefix = [{ name: 'append', args: [id, 'Inspect parser', [], { clientMessageId: messageId }] },
        { name: 'markInflight', args: [id, messageId] }];
      const fallbackMark = { name: 'markInflight', args: [id, messageId] };
      const queue = h.fetchCalls.filter((call) => call.url === '/api/queues');
      if (outcome === 'steer accepted') {
        assert.deepEqual(queue, []);
        assert.deepEqual(fixture.calls, [...prefix, { name: 'markQueued', args: [id, messageId] }]);
      } else {
        assert.equal(queue.length, 1);
        assert.equal(queue[0].opts.method, 'POST');
        assert.equal(queue[0].opts.headers.Authorization, 'Bearer test-token');
        assert.deepEqual(queue[0].body, { sessionId: id, mode: 'auto', append: true, strategy: 'append', autoStart: true,
          items: [{ id: messageId, clientMessageId: messageId, title: 'Inspect parser', text: 'Inspect parser', images: [] }] });
        const tail = outcome === 'fallback accepted' ? [{ name: 'markQueued', args: [id, messageId] }]
          : [{ name: 'fail', args: [id, messageId, 'queue_post_failed', true] },
            { name: 'fail', args: [id, messageId, 'queue rejected', true] }];
        assert.deepEqual(fixture.calls, [...prefix, fallbackMark, ...tail]);
        assert.equal(ws.isQueueingMessage, false);
        assert.equal(fallbackRowsAtFetch.length, 1);
        assert.equal(fallbackRowsAtFetch[0].clientMessageId, messageId);
        assert.equal(fallbackRowsAtFetch[0].attempts, 2);
        assert.equal(fallbackRowsAtFetch[0].ackDeadlineAt, 14000);
      }
      const rows = fixture.outbox.list(id);
      assert.equal(rows.length, 1, 'fallback reuses the same actual outbox identity');
      assert.equal(rows[0].clientMessageId, messageId);
      assert.equal(rows[0].attempts, outcome === 'steer accepted' ? 1 : 2);
      assert.equal(rows[0].state, outcome === 'fallback rejected' ? 'pending' : 'queued');
      assert.equal(rows[0].stateReason, outcome === 'fallback rejected' ? 'queue rejected' : '');
      assert.equal(textarea.value, outcome === 'fallback rejected' ? 'Inspect parser' : '');
    });
  }
}

function seedGeneratingSession(harness, id) {
  harness.state.sessions.set(id, { id, meta: { type: 'memda' } });
  const ws = harness.WS.getState(id);
  ws.isGenerating = true;
  ws._turnStartedAt = Date.now();
  return ws;
}

test('normalizeWorkState/handleWorkState surface runtimeTurnId from the work-state push', () => {
  const harness = loadMemdaSession();
  const id = 'session-1';
  const ws = seedGeneratingSession(harness, id);

  harness.WS.handleWorkState({
    id,
    state: {
      runtimeTurnId: 'turn-abc-123',
      tasks: [{ taskId: 't1', turnId: 'turn-abc-123', status: 'running', kind: 'turn' }],
      counts: { running: 1 },
    },
  });

  assert.equal(ws.workState.runtimeTurnId, 'turn-abc-123');
  assert.equal(ws._activeRuntimeTurnId, 'turn-abc-123');
});

test('interjectQueuedItem sends the runtimeTurnId as codingRunId, not the CTM session id', async () => {
  const harness = loadMemdaSession();
  const id = 'ctm-session-42';
  const ws = seedGeneratingSession(harness, id);

  harness.WS.handleWorkState({
    id,
    state: { runtimeTurnId: 'runtime-turn-999', tasks: [], counts: {} },
  });
  assert.equal(ws._activeRuntimeTurnId, 'runtime-turn-999', 'precondition: work-state delivered the runtime turn id');

  await harness.WS._interjectQueuedItemForTest(id, { id: 'q1', text: 'use the attached file' });

  const steerCall = harness.fetchCalls.find((c) => c.url === '/api/memda/coding/steer');
  assert.ok(steerCall, 'steer was called');
  assert.equal(steerCall.body.codingRunId, 'runtime-turn-999',
    'must send the id Memda CodingRunController.steer() actually keys activeRuns/inputQueues by');
  assert.notEqual(steerCall.body.codingRunId, id,
    'must NOT send the CTM session id — that is the exact structural 409 this change fixes');
});

test('interjectQueuedItem falls back to the session id if no work-state runtimeTurnId ever arrived (pre-fix behavior, now only a fallback)', async () => {
  const harness = loadMemdaSession();
  const id = 'ctm-session-77';
  seedGeneratingSession(harness, id);
  // No handleWorkState call at all — ws._activeRuntimeTurnId is unset.

  await harness.WS._interjectQueuedItemForTest(id, { id: 'q1', text: 'hello' });

  const steerCall = harness.fetchCalls.find((c) => c.url === '/api/memda/coding/steer');
  assert.ok(steerCall, 'steer was called');
  assert.equal(steerCall.body.codingRunId, id, 'fallback path still sends the session id when no turn id is known yet');
});

test('sendNow (Cmd/Ctrl+Enter soft-interject) sends the runtimeTurnId as codingRunId', async () => {
  const harness = loadMemdaSession();
  const id = 'ctm-session-8';
  const ws = seedGeneratingSession(harness, id);
  const container = makeContainer(id, null);
  const textarea = makeTextarea(container);
  container.querySelector = function(selector) { return selector === '.memda-input' ? textarea : null; };
  harness.elementsById.set('memda-session-' + id, container);
  textarea.value = 'please also check the other file';

  harness.WS.handleWorkState({
    id,
    state: { runtimeTurnId: 'runtime-turn-555', tasks: [], counts: {} },
  });
  assert.equal(ws._activeRuntimeTurnId, 'runtime-turn-555');

  await harness.WS._sendNowForTest(id);

  const steerCall = harness.fetchCalls.find((c) => c.url === '/api/memda/coding/steer');
  assert.ok(steerCall, 'steer was called');
  assert.equal(steerCall.body.codingRunId, 'runtime-turn-555');
  assert.notEqual(steerCall.body.codingRunId, id);
});

test('handleWorkState clears the remembered runtimeTurnId once the turn goes idle', () => {
  const harness = loadMemdaSession();
  const id = 'session-9';
  const ws = seedGeneratingSession(harness, id);

  harness.WS.handleWorkState({ id, state: { runtimeTurnId: 'turn-1', tasks: [{ taskId: 't', turnId: 'turn-1', status: 'running', kind: 'turn' }], counts: { running: 1 } } });
  assert.equal(ws._activeRuntimeTurnId, 'turn-1');

  harness.WS.handleWorkState({ id, state: { tasks: [], counts: {} } });
  assert.equal(ws._activeRuntimeTurnId, '', 'stale turn id must not leak into the next unrelated turn');
});

for (const site of ['queued', 'sendNow']) {
  for (const [label, patch, expected, runtimeTurnId = 'turn-current'] of [
    ['current active', {}, true],
    ['foreign session', { sessionId: 'foreign' }, false],
    ['different activation', { activationTurnId: 'old-turn' }, false],
    ['missing activation', { activationTurnId: '' }, false],
    ['missing goal identity', { goalId: '' }, false],
    ['no current runtime', {}, false, ''],
    ['terminal', { status: 'completed' }, false],
    ['array', [], false],
    ['absent', null, false],
  ]) {
    test(`${site} durable routing requires an exact current active goal: ${label}`, async () => {
      const h = loadMemdaSession();
      const id = 'ctm-durable-routing';
      const ws = seedGeneratingSession(h, id);
      h.WS.handleWorkState({ id, state: { runtimeTurnId: 'turn-current', tasks: [], counts: {},
        goal: { goalId: 'stale', version: 1, sessionId: id, activationTurnId: 'turn-current', status: 'active' } } });
      const goal = patch === null || Array.isArray(patch) ? patch : {
        goalId: 'goal-current', sessionId: id, activationTurnId: 'turn-current', status: 'active', ...patch,
      };
      h.WS.handleWorkState({ id, state: { runtimeTurnId, goal, tasks: [], counts: {} } });
      // A last-known projection must never upgrade a current goal-less snapshot.
      if (patch === null) assert.ok(ws.goalProjection, 'the previous work-state leaves a last-known projection');
      if (site === 'queued') {
        await h.WS._interjectQueuedItemForTest(id, { id: 'queue-current', text: 'check parser' });
      } else {
        const container = makeContainer(id, null);
        const textarea = makeTextarea(container);
        textarea.value = 'check parser';
        container.querySelector = (selector) => selector === '.memda-input' ? textarea : null;
        h.elementsById.set('memda-session-' + id, container);
        await h.WS._sendNowForTest(id);
        assert.equal(textarea.value, '', 'accepted interject clears the composer');
      }
      const body = h.fetchCalls.find((call) => call.url === '/api/memda/coding/steer').body;
      assert.equal(body.codingRunId, runtimeTurnId || id);
      assert.equal(body.ctmSessionId, expected ? id : undefined);
      assert.equal(body.codingIntent, undefined, 'plain composer does not invent a policy');
      assert.equal(body.intent, undefined);
      assert.equal(body.mode, undefined);
      if (site === 'queued') assert.equal(ws._deliveredQueueItemIds['queue-current'], true);
    });
  }
}

for (const site of ['queued', 'sendNow']) {
  test(`${site} keeps ordinary remembered turn routing when current active work omits runtimeTurnId`, async () => {
    const h = loadMemdaSession();
    const id = 'ctm-current-snapshot';
    const ws = seedGeneratingSession(h, id);
    const goal = { goalId: 'goal', version: 1, sessionId: id, activationTurnId: 'turn-remembered', status: 'active' };
    const tasks = [{ taskId: 'task', turnId: 'turn-remembered', status: 'running', kind: 'turn' }];
    h.WS.handleWorkState({ id, state: { runtimeTurnId: 'turn-remembered', goal, tasks, counts: { running: 1 } } });
    h.WS.handleWorkState({ id, state: { goal, tasks, counts: { running: 1 } } });
    assert.equal(ws.workState.runtimeTurnId, '');
    assert.equal(ws._activeRuntimeTurnId, 'turn-remembered', 'ordinary compatibility keeps the last-known live turn');
    if (site === 'queued') {
      await h.WS._interjectQueuedItemForTest(id, { id: 'queue', text: 'inspect parser' });
    } else {
      const container = makeContainer(id, null);
      const textarea = makeTextarea(container);
      textarea.value = 'inspect parser';
      container.querySelector = (selector) => selector === '.memda-input' ? textarea : null;
      h.elementsById.set('memda-session-' + id, container);
      await h.WS._sendNowForTest(id);
    }
    const body = h.fetchCalls.find((call) => call.url === '/api/memda/coding/steer').body;
    assert.equal(body.codingRunId, 'turn-remembered');
    assert.equal(body.ctmSessionId, undefined, 'remembered runtime identity is not current durable routing authority');
  });
}
