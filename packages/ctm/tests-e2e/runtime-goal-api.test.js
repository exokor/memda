'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createRuntimeGoalApi, resolveRuntimeGoalToken,
  sequenceRuntimeGoalStartup } = require('../lib/runtime-goal-api');
const { createRuntimeInteractionActionResolver } = require('../lib/runtime-interaction-action-resolver');
const { testFetch } = require('../../../tools/test-http');

test('token resolver honors every established alias with one precedence order', () => {
  assert.equal(resolveRuntimeGoalToken({ CTM_TOKEN: 'a', MEMDA_CTM_TOKEN: 'b', CTM_API_TOKEN: 'c' }), 'a');
  assert.equal(resolveRuntimeGoalToken({ MEMDA_CTM_TOKEN: 'b', CTM_API_TOKEN: 'c' }), 'b');
  assert.equal(resolveRuntimeGoalToken({ CTM_API_TOKEN: 'c' }), 'c');
});

function fakeStore() {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'idle', version: 3, leaseExpiresAtMs: 0 };
  return {
    getGoal: (id) => id === 'g1' ? goal : null,
    getSnapshot: (id) => id === 'g1' ? { goal } : null,
    getOpenGoalForSession: (id) => id === 's1' ? goal : null,
    createOrResume: (body) => ({ ...goal, ctmSessionId: body.ctmSessionId }),
    addObjectiveVersion: () => ({ ...goal, version: 4, contractVersion: 2 }),
    acquireLease: (_id, body) => ({ acquired: true, leaseToken: body.leaseToken, goal: { ...goal, version: 4 } }),
    listEvents: () => [{ seq: 1, eventType: 'goal.created' }],
    transitionGoal: () => ({ ...goal, phase: 'waiting_input', version: 4 }),
    resumeGoal: () => ({ ...goal, phase: 'continuing', version: 4 }),
    cancelGoal: () => ({ ...goal, status: 'cancelled', version: 4 }),
    listRecoverableGoals: () => [goal],
  };
}

async function listen(api) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!await api.handle(req, res, url)) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('API rejects missing auth and cross-session goal access even with a valid token', async (t) => {
  const store = fakeStore();
  let snapshotReads = 0;
  store.getSnapshot = () => { snapshotReads += 1; return { goal: { objectiveText: 'TOP SECRET OBJECTIVE' } }; };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  let response = await testFetch(`${server.url}/api/internal/runtime-goals/g1`, { headers: { 'x-ctm-session-id': 's1' } });
  assert.equal(response.status, 401);
  response = await testFetch(`${server.url}/api/internal/runtime-goals/g1`, { headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's2' } });
  assert.equal(response.status, 403);
  assert.equal(snapshotReads, 0);
  assert.doesNotMatch(await response.text(), /TOP SECRET OBJECTIVE/);
});

test('API never attaches snapshots to missing-key, invalid-input, not-found, or ownership failures', async (t) => {
  const store = fakeStore();
  let snapshotReads = 0;
  store.getSnapshot = async () => {
    snapshotReads += 1;
    return { goal: { goalId: 'g1', objectiveText: 'PRIVATE OBJECTIVE' }, events: [{ payload: { text: 'PRIVATE WAIT ANSWER' } }] };
  };
  store.transitionGoal = async () => { throw Object.assign(new Error('key unavailable'), { code: 'GOAL_INPUT_KEY_UNAVAILABLE', status: 503 }); };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  const cases = [
    testFetch(`${server.url}/api/internal/runtime-goals/g1/pause`, { method: 'POST', headers, body: '{}' }),
    testFetch(`${server.url}/api/internal/runtime-goals/g1/events?limit=invalid`, { headers }),
    testFetch(`${server.url}/api/internal/runtime-goals/missing`, { headers }),
  ];
  for (const response of await Promise.all(cases)) {
    const text = await response.text();
    assert.doesNotMatch(text, /PRIVATE OBJECTIVE|PRIVATE WAIT ANSWER/);
    assert.equal(JSON.parse(text).current, undefined);
  }
  assert.equal(snapshotReads, 0);
});

test('safe conflict snapshot is projection-only after async ownership succeeds', async (t) => {
  const store = fakeStore();
  store.getGoal = async () => ({ goalId: 'g1', ctmSessionId: 's1', version: 3 });
  store.getSnapshot = async () => ({
    goal: { goalId: 'g1', ctmSessionId: 's1', version: 3, contractVersion: 2, status: 'active', phase: 'waiting_input', objectiveText: 'PRIVATE OBJECTIVE' },
    events: [{ payload: { text: 'PRIVATE WAIT ANSWER', transcriptRef: 'private:transcript' } }],
  });
  store.transitionGoal = async () => { throw Object.assign(new Error('stale'), { code: 'GOAL_VERSION_CONFLICT' }); };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/internal/runtime-goals/g1/pause`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' }, body: '{}',
  });
  const text = await response.text();
  assert.equal(response.status, 409);
  assert.doesNotMatch(text, /PRIVATE OBJECTIVE|PRIVATE WAIT ANSWER|private:transcript|ctmSessionId/);
  assert.deepEqual(JSON.parse(text).current, { goal: { goalId: 'g1', status: 'active', phase: 'waiting_input', version: 3, contractVersion: 2 } });
});

test('API returns typed conflicts and validates bounded event replay', async (t) => {
  const store = fakeStore();
  store.transitionGoal = () => { throw Object.assign(new Error('stale'), { code: 'GOAL_VERSION_CONFLICT', actualVersion: 7 }); };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  const conflict = await testFetch(`${server.url}/api/internal/runtime-goals/g1/pause`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: 3 }) });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).current.goal.version, 3);
  const invalid = await testFetch(`${server.url}/api/internal/runtime-goals/g1/events?limit=10001`, { headers });
  assert.equal(invalid.status, 400);
});

test('startup recovery enqueues expired nonterminal goals once and skips live leases', async () => {
  const goals = [
    { goalId: 'expired', ctmSessionId: 's1', status: 'active', leaseExpiresAtMs: 9 },
    { goalId: 'live', ctmSessionId: 's1', status: 'active', leaseExpiresAtMs: 11 },
  ];
  const queued = [];
  const api = createRuntimeGoalApi({ store: { listRecoverableGoals: () => goals }, token: 'secret', now: () => 10, enqueueContinuation: (id) => queued.push(id) });
  await Promise.all([api.recoverStartup(), api.recoverStartup()]);
  assert.deepEqual(queued, ['expired']);
});

test('startup dispatch recovery settles before terminal browser reconciliation', async () => {
  const order = [];
  await sequenceRuntimeGoalStartup({
    recoverStartup: async () => { order.push('recover:start'); await Promise.resolve(); order.push('recover:end'); },
    reconcileTerminal: async () => { order.push('reconcile'); },
  });
  assert.deepEqual(order, ['recover:start', 'recover:end', 'reconcile']);
  const failedOrder = [];
  await assert.rejects(sequenceRuntimeGoalStartup({
    recoverStartup: async () => { failedOrder.push('recover'); throw new Error('dispatch unavailable'); },
    reconcileTerminal: async () => { failedOrder.push('reconcile'); },
  }), /dispatch unavailable/);
  assert.deepEqual(failedOrder, ['recover', 'reconcile'], 'cancelled/expired cleanup is not skipped by recovery failure');
});

test('API rejects oversized mutation bodies before calling the store', async (t) => {
  const api = createRuntimeGoalApi({ store: fakeStore(), token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/internal/runtime-goals/admit`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ padding: 'x'.repeat(300 * 1024) }),
  });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, 'GOAL_BODY_TOO_LARGE');
});

test('API awaits Postgres-style async ownership and conflict snapshots', async (t) => {
  const store = fakeStore();
  store.getGoal = async (id) => id === 'g1' ? { goalId: 'g1', ctmSessionId: 's1', version: 3 } : null;
  store.getSnapshot = async () => ({ goal: { goalId: 'g1', ctmSessionId: 's1', version: 3 } });
  store.transitionGoal = async () => { throw Object.assign(new Error('stale'), { code: 'GOAL_VERSION_CONFLICT' }); };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  const read = await testFetch(`${server.url}/api/internal/runtime-goals/g1`, { headers });
  assert.equal(read.status, 200);
  const conflict = await testFetch(`${server.url}/api/internal/runtime-goals/g1/pause`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: 2 }) });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).current.goal.version, 3);
});

test('HTTP steering advances version so an older completion CAS loses with current snapshot', async (t) => {
  let goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', version: 3, contractVersion: 1 };
  const store = {
    getGoal: async () => goal,
    getSnapshot: async () => ({ goal }),
    addObjectiveVersion: async (_id, input) => { goal = { ...goal, version: 4, contractVersion: input.contract.contractVersion }; return goal; },
    applyControllerDecision: async (_id, input) => {
      if (input.expectedVersion !== goal.version) throw Object.assign(new Error('stale completion'), { code: 'GOAL_VERSION_CONFLICT' });
      return { ...goal, status: input.status };
    },
  };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  const steer = await testFetch(`${server.url}/api/internal/runtime-goals/g1/objective-versions`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: 3, contract: { contractVersion: 2 } }) });
  assert.equal(steer.status, 200);
  const completion = await testFetch(`${server.url}/api/internal/runtime-goals/g1/decision`, { method: 'POST', headers, body: JSON.stringify({ expectedVersion: 3, status: 'completed' }) });
  assert.equal(completion.status, 409);
  assert.equal((await completion.json()).current.goal.version, 4);
});

test('successful admissions and mutations publish the committed goal after the store write', async (t) => {
  const store = fakeStore();
  const published = [];
  const api = createRuntimeGoalApi({
    store,
    token: 'secret',
    onGoalChanged: async (change) => published.push(change),
  });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };

  const admitted = await testFetch(`${server.url}/api/internal/runtime-goals/admit`, {
    method: 'POST', headers, body: JSON.stringify({ goalId: 'g1' }),
  });
  assert.equal(admitted.status, 200);
  const paused = await testFetch(`${server.url}/api/internal/runtime-goals/g1/pause`, {
    method: 'POST', headers, body: '{}',
  });
  assert.equal(paused.status, 200);

  assert.deepEqual(published, [
    { sessionId: 's1', goalId: 'g1', goal: { ...fakeStore().getGoal('g1'), ctmSessionId: 's1' }, action: 'admit' },
    { sessionId: 's1', goalId: 'g1', goal: { ...fakeStore().getGoal('g1'), phase: 'waiting_input', version: 4 }, action: 'pause' },
  ]);
});

test('host interaction action route keeps takeover pending and terminalizes only completed hand-back', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  const interaction = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'external_auth', status: 'waiting_user_auth', browser: { contextId: 'ctx', controlOwner: 'none' } };
  const writes = [];
  const actionWrites = [];
  let handBacks = 0;
  const store = { getGoal: async () => goal, getExternalInteraction: async () => interaction,
    getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async (_id, input) => { actionWrites.push(input); return {
      ...interaction, version: interaction.version + actionWrites.length,
      lifecycle: { actionState: input.state, pendingReason: input.pendingReason }, browser: input.browser,
    }; },
    resolveExternalInteraction: async (_id, input) => { writes.push(input); return { ...interaction, status: 'resolved' }; } };
  const api = createRuntimeGoalApi({ store, token: 'secret', onGoalChanged: async () => {
    throw new Error('projection unavailable after committed interaction action');
  }, resolveInteractionAction: async ({ action, ctmSessionId, interaction: owned }) => {
    assert.equal(ctmSessionId, 's1');
    assert.equal(owned.interactionId, 'i1');
    if (action === 'take_control') return { terminal: false, state: 'user_operating_sensitive',
      browser: { contextId: 'ctx', controlOwner: 'user' }, pendingReason: 'user_authentication_required' };
    handBacks += 1;
    return handBacks === 1 ? { terminal: false, state: 'user_operating_sensitive',
      browser: interaction.browser, pendingReason: 'identity_not_changed' }
      : { terminal: true, action: 'hand_back', text: 'authenticated', source: 'browser_predicate', metadata: {} };
  } });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  const act = (action) => testFetch(`${server.url}/api/internal/runtime-interactions/i1/action`, {
    method: 'POST', headers, body: JSON.stringify({ action, idempotencyKey: `id-${action}-${handBacks}`,
      ctmSessionId: 'spoofed', interaction: { interactionId: 'spoofed' } }),
  });
  let response = await act('take_control');
  assert.equal((await response.json()).interaction.browser.controlOwner, 'user');
  assert.equal(actionWrites.length, 1);
  assert.equal(actionWrites[0].state, 'user_operating_sensitive');
  assert.equal(writes.length, 0);
  response = await act('hand_back'); await response.json(); assert.equal(writes.length, 0);
  response = await act('hand_back'); assert.equal((await response.json()).interaction.status, 'resolved');
  assert.equal(writes.length, 1);
});

test('browser interaction presentation and terminal action emit production lifecycle telemetry and metrics', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  let interaction = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'external_auth', source: 'connector', status: 'waiting_user_auth', createdAtMs: 100,
    allowedActions: ['take_control', 'cancel'], browser: { contextId: 'ctx', controlOwner: 'none', mode: 'managed' } };
  const events = [];
  const metrics = [];
  const store = {
    getGoal: async () => goal,
    getExternalInteraction: async () => interaction,
    getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => interaction,
    cancelExternalInteraction: async () => {
      interaction = { ...interaction, status: 'cancelled', version: 2, resolution: { source: 'cancelled' } };
      return interaction;
    },
  };
  const api = createRuntimeGoalApi({ store, token: 'secret', now: () => 1100,
    resolveInteractionAction: async () => ({ terminal: true, cancel: true, action: 'cancel', source: 'cancelled' }),
    telemetry: {
      emit: (event) => events.push(event),
      increment: (name, value, labels) => metrics.push({ name, kind: 'counter', value, labels }),
      observe: (name, value, labels) => metrics.push({ name, kind: 'histogram', value, labels }),
    } });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  let response = await testFetch(`${server.url}/api/memda/coding/interactions/i1`, { headers });
  assert.equal(response.status, 200);
  response = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, { method: 'POST', headers,
    body: JSON.stringify({ action: 'cancel', expectedVersion: 1, idempotencyKey: 'cancel-once' }) });
  assert.equal(response.status, 200);
  assert.deepEqual(events.map((event) => event.type), ['interaction.presented', 'interaction.resolved']);
  assert.deepEqual(events[0].allowedActions, ['take_control', 'cancel']);
  assert.equal(events[1].latencyMs, 1000);
  assert.deepEqual(metrics.map(({ name, kind, value }) => ({ name, kind, value })), [
    { name: 'pending_auth_age_ms', kind: 'histogram', value: 1000 },
    { name: 'interaction_resolution', kind: 'counter', value: 1 },
  ]);
});

test('generic interaction POST and resolve cannot bypass host authority for either multistep kind', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  let kind = 'external_auth';
  const interaction = () => ({ interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind, status: kind === 'external_auth' ? 'waiting_user_auth' : 'pending_origin_consent' });
  let genericResolveCalls = 0;
  const store = {
    getGoal: async () => goal,
    getExternalInteraction: async () => interaction(),
    resolveExternalInteraction: async () => { genericResolveCalls += 1; return { ...interaction(), status: 'resolved' }; },
  };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  for (kind of ['external_auth', 'pending_origin_consent']) {
    for (const suffix of ['', '/resolve']) {
      const response = await testFetch(`${server.url}/api/internal/runtime-interactions/i1${suffix}`, {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'paste', text: 'forged', source: 'user', expectedVersion: 1,
          idempotencyKey: `generic-bypass-${kind}-${suffix || 'base'}` }),
      });
      const body = await response.json();
      assert.equal(response.status, 409, `${kind}${suffix || '/'} must be host routed`);
      assert.equal(body.code, 'GOAL_INTERACTION_HOST_ACTION_REQUIRED');
    }
  }
  assert.equal(genericResolveCalls, 0);
});

test('terminal action replay finishes a recorded auth candidate without repeating browser hand-back', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  let interaction = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'external_auth', status: 'waiting_user_auth', providerTurnId: 'turn', toolCallId: 'call',
    browser: { contextId: 'ctx', controlOwner: 'user' }, lifecycle: {} };
  let resolveAttempts = 0;
  let browserHandBacks = 0;
  let recordedInput = null;
  const store = {
    getGoal: async () => goal,
    getExternalInteraction: async () => interaction,
    getExternalInteractionActionReplay: async (_id, input) => {
      if (interaction.lifecycle.lastAction?.idempotencyKey !== input.idempotencyKey) return null;
      if (recordedInput.action !== input.action || recordedInput.text !== input.text) {
        throw Object.assign(new Error('idempotency conflict'), { code: 'GOAL_IDEMPOTENCY_CONFLICT' });
      }
      return interaction;
    },
    recordExternalInteractionAction: async (_id, input) => {
      recordedInput = { action: input.action, text: input.text };
      interaction = { ...interaction, version: interaction.version + 1, browser: input.browser,
        lifecycle: { actionState: input.state, lastAction: { action: input.action, idempotencyKey: input.idempotencyKey } } };
      return interaction;
    },
    resolveExternalInteraction: async () => {
      resolveAttempts += 1;
      if (resolveAttempts === 1) throw Object.assign(new Error('post-action store unavailable'), { status: 503 });
      interaction = { ...interaction, status: 'resolved', version: interaction.version + 1 };
      return interaction;
    },
  };
  const resolveInteractionAction = createRuntimeInteractionActionResolver({
    browserBroker: { completeAuthHandoff: async () => {
      browserHandBacks += 1;
      return { state: 'resolved', ref: { contextId: 'ctx', controlOwner: 'agent' } };
    } },
    externalAuthResolver: { resolveFallback: async () => { throw Object.assign(new Error('pending'), { code: 'EXTERNAL_AUTH_PENDING' }); } },
  });
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction });
  const server = await listen(api); t.after(server.close);
  const request = (body = { action: 'hand_back', expectedVersion: 1, idempotencyKey: 'hand-back-once' }) => testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await request()).status, 503);
  const replay = await request();
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).interaction.status, 'resolved');
  assert.equal(browserHandBacks, 1);
  assert.equal((await request({ action: 'hand_back', text: 'changed', expectedVersion: 1,
    idempotencyKey: 'hand-back-once' })).status, 409);
  assert.equal((await request({ action: 'hand_back', expectedVersion: 1,
    idempotencyKey: 'never-executed' })).status, 409);
  assert.equal(browserHandBacks, 1);
});

test('terminal action enqueues only after commit and exact replay recovers a missed durable dispatch', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_approval', version: 4 };
  let interaction = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'approval', status: 'waiting_approval', allowedActions: ['approve', 'deny', 'cancel'],
    completion: { retryOperationRef: 'browser-action' }, lifecycle: {} };
  let committed = false;
  const durableQueued = new Set();
  let dispatchCalls = 0;
  const store = {
    getGoal: async () => goal,
    getExternalInteraction: async () => interaction,
    getExternalInteractionActionReplay: async (_id, input) => interaction.lifecycle.lastAction?.idempotencyKey === input.idempotencyKey
      ? interaction : null,
    recordExternalInteractionAction: async (_id, input) => {
      interaction = { ...interaction, version: 2, lifecycle: { actionState: input.state,
        lastAction: { action: input.action, idempotencyKey: input.idempotencyKey } } };
      return interaction;
    },
    resolveExternalInteraction: async () => {
      committed = true;
      interaction = { ...interaction, version: 3, status: 'resolved', deliveryStatus: 'available' };
      return interaction;
    },
  };
  const api = createRuntimeGoalApi({ store, token: 'secret',
    resolveInteractionAction: async () => ({ terminal: true, action: 'approve', source: 'user_consent', text: 'approved' }),
    enqueueContinuation: async (goalId) => {
      dispatchCalls += 1;
      assert.equal(committed, true, 'continuation cannot be observable before terminal DB commit');
      if (dispatchCalls === 1) throw new Error('crash after commit before durable enqueue');
      if (durableQueued.has(goalId)) return false;
      durableQueued.add(goalId); return true;
    },
  });
  const server = await listen(api); t.after(server.close);
  const request = () => testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, { method: 'POST',
    headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'approve', expectedVersion: 1, idempotencyKey: 'approve-once' }),
  });
  assert.equal((await request()).status, 500);
  assert.equal(interaction.status, 'resolved');
  assert.equal((await request()).status, 200);
  assert.deepEqual([...durableQueued], ['g1']);
  assert.equal((await request()).status, 200);
  assert.deepEqual([...durableQueued], ['g1'], 'exact replay is admitted by the durable dispatcher once');
});

test('connector action stores a bounded public summary and separate protected fallback payload', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  const interaction = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'external_auth', status: 'waiting_user_auth', source: 'atlassian_equivalent', browser: {} };
  const content = `rubric\n${'row\n'.repeat(5_000)}`;
  let resolutionInput;
  const store = { getGoal: async () => goal, getExternalInteraction: async () => interaction,
    getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => ({ ...interaction, version: 2 }),
    resolveExternalInteraction: async (_id, input) => { resolutionInput = input; return { ...interaction,
      status: 'resolved', resolution: { text: input.text, fallbackPayload: { ...input.fallbackPayload, content: undefined } } }; } };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async () => ({
    terminal: true, action: 'retry', source: 'connector', text: content,
    metadata: { revision: 'connector-r1', bypassOriginalOperation: true },
  }) });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/internal/runtime-interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', idempotencyKey: 'connector-retry' }),
  });
  assert.equal(response.status, 200);
  assert.ok(resolutionInput.text.length < 16_384);
  assert.equal(resolutionInput.fallbackPayload.content, content);
  assert.equal(resolutionInput.fallbackPayload.source, 'connector');
  assert.doesNotMatch(JSON.stringify(await response.json()), /row\\nrow/);
});

test('connector outcome recorded before terminalization is replayed without rerunning the connector', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  let interaction = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 1,
    kind: 'external_auth', status: 'waiting_user_auth', source: 'atlassian_equivalent', browser: {}, lifecycle: {} };
  let connectorCalls = 0;
  let resolutions = 0;
  const store = { getGoal: async () => goal, getExternalInteraction: async () => interaction,
    getExternalInteractionActionReplay: async (_id, input) => interaction.lifecycle.lastAction?.idempotencyKey === input.idempotencyKey
      ? interaction : null,
    recordExternalInteractionAction: async (_id, input) => {
      interaction = { ...interaction, version: interaction.version + 1, lifecycle: {
        actionState: input.state, lastAction: { action: input.action, idempotencyKey: input.idempotencyKey },
        actionOutcome: { ...input.fallbackPayload },
      } };
      return interaction;
    },
    resolveExternalInteraction: async () => {
      resolutions += 1;
      if (resolutions === 1) throw Object.assign(new Error('simulated terminal store crash'), { status: 503 });
      interaction = { ...interaction, status: 'resolved', version: interaction.version + 1 };
      return interaction;
    } };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async () => {
    connectorCalls += 1;
    return { terminal: true, action: 'retry', source: 'connector', text: 'authoritative rubric',
      metadata: { revision: 'connector-r1', bypassOriginalOperation: true } };
  } });
  const server = await listen(api); t.after(server.close);
  const request = () => testFetch(`${server.url}/api/internal/runtime-interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', idempotencyKey: 'connector-once' }),
  });
  assert.equal((await request()).status, 503);
  assert.equal((await request()).status, 200);
  assert.equal(connectorCalls, 1);
});

test('browser interaction API returns only the owner-safe projection for reads and actions', async (t) => {
  const goal = { goalId: 'g1', ctmSessionId: 's1', status: 'active', phase: 'waiting_input', version: 4 };
  const raw = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 2,
    kind: 'external_auth', status: 'waiting_user_auth', source: 'docs', origin: 'https://docs.example.test',
    displayUrl: 'https://docs.example.test/private?token=secret', message: 'Sign in.',
    providerTurnId: 'turn-secret', toolCallId: 'call-secret', requestId: 'request-secret',
    allowedActions: ['take_control', 'cancel'],
    browser: { mode: 'managed', controlOwner: 'none', contextId: 'ctx-secret', pageId: 'page-secret',
      profilePath: '/private/profile' }, completion: { retryOperationRef: 'op-secret' },
    lifecycle: { actionState: 'waiting_user_auth', pendingReason: 'authentication_required' },
    resolution: { text: 'protected text', continuation: { args: { password: 'secret' } } }, updatedAtMs: 20 };
  const store = { getGoal: async () => goal, getExternalInteraction: async () => raw,
    getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => ({ ...raw, version: 3,
      browser: { ...raw.browser, controlOwner: 'user' },
      lifecycle: { actionState: 'user_operating_sensitive', pendingReason: 'user_authentication_required' } }) };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async () => ({
    terminal: false, state: 'user_operating_sensitive', browser: { ...raw.browser, controlOwner: 'user' },
    pendingReason: 'user_authentication_required',
  }) });
  const server = await listen(api); t.after(server.close);
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  let response = await testFetch(`${server.url}/api/memda/coding/interactions/i1`, { headers });
  assert.equal(response.status, 200);
  let text = await response.text();
  assert.doesNotMatch(text, /turn-secret|call-secret|request-secret|ctx-secret|page-secret|private\/profile|op-secret|protected text|token=secret/);
  assert.equal(JSON.parse(text).interaction.interactionId, 'i1');
  response = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'take_control', expectedVersion: 2,
      idempotencyKey: 'ui-take-control' }),
  });
  text = await response.text();
  assert.equal(response.status, 200);
  assert.doesNotMatch(text, /turn-secret|call-secret|request-secret|ctx-secret|page-secret|private\/profile|op-secret|protected text|token=secret/);
  assert.equal(JSON.parse(text).interaction.state, 'user_operating_sensitive');
});

test('browser interaction conflict returns the current safe interaction projection only', async (t) => {
  const raw = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 7,
    kind: 'external_auth', status: 'waiting_user_auth', source: 'docs', origin: 'https://docs.example.test',
    message: 'Sign in.', providerTurnId: 'turn-secret', allowedActions: ['take_control'],
    browser: { mode: 'managed', controlOwner: 'user', contextId: 'ctx-secret' },
    lifecycle: { actionState: 'user_operating_sensitive' }, updatedAtMs: 20 };
  const store = { getGoal: async () => ({ goalId: 'g1', ctmSessionId: 's1' }),
    getExternalInteraction: async () => raw, getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => { throw Object.assign(new Error('stale'), {
      code: 'GOAL_INTERACTION_CONFLICT',
    }); } };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async () => ({
    terminal: false, state: 'user_operating_sensitive', browser: raw.browser,
  }) });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'take_control', expectedVersion: 7, idempotencyKey: 'stale' }),
  });
  const text = await response.text();
  assert.equal(response.status, 409);
  assert.equal(JSON.parse(text).current.interaction.version, 7);
  assert.doesNotMatch(text, /turn-secret|ctx-secret/);
});

test('stale browser interaction version conflicts before invoking the host effect', async (t) => {
  const raw = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 7,
    kind: 'external_auth', status: 'waiting_user_auth', allowedActions: ['take_control'],
    browser: { mode: 'managed', controlOwner: 'user' }, lifecycle: { actionState: 'user_operating_sensitive' } };
  let effects = 0;
  const store = { getGoal: async () => ({ goalId: 'g1', ctmSessionId: 's1' }),
    getExternalInteraction: async () => raw, getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => raw };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async () => {
    effects += 1; return { terminal: false, state: 'user_operating_sensitive', browser: raw.browser };
  } });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'take_control', expectedVersion: 6, idempotencyKey: 'stale-browser-action' }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).current.interaction.version, 7);
  assert.equal(effects, 0);
});

test('browser interaction action accepts a bounded inline text upload while internal mutations stay small', async (t) => {
  const raw = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 2,
    kind: 'external_auth', status: 'waiting_user_auth', source: 'docs', origin: 'https://docs.example.test',
    message: 'Upload.', allowedActions: ['upload'], browser: { mode: 'managed', controlOwner: 'none' },
    lifecycle: { actionState: 'fallback' }, updatedAtMs: 20 };
  const store = { getGoal: async () => ({ goalId: 'g1', ctmSessionId: 's1' }),
    getExternalInteraction: async () => raw, getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => ({ ...raw, status: 'resolved', version: 3 }) ,
    resolveExternalInteraction: async () => ({ ...raw, status: 'resolved', version: 4 }) };
  let bytes = 0;
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async ({ text }) => {
    bytes = Buffer.byteLength(text); return { terminal: true, action: 'upload', source: 'manual', text,
      metadata: { revision: 'sha256:test', bypassOriginalOperation: true } };
  } });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upload', expectedVersion: 2, idempotencyKey: 'large-upload', text: 'x'.repeat(300 * 1024),
      metadata: { revision: 'sha256:test' } }),
  });
  assert.equal(response.status, 200);
  assert.equal(bytes, 300 * 1024);
  const worstCase = '\u0000'.repeat(2 * 1024 * 1024);
  const expanded = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upload', expectedVersion: 2, idempotencyKey: 'worst-case-json', text: worstCase,
      metadata: { revision: 'sha256:worst' } }),
  });
  assert.equal(expanded.status, 200, 'wire cap accepts worst-case JSON escaping at the decoded limit');
  const tooLarge = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'upload', expectedVersion: 2, idempotencyKey: 'decoded-too-large',
      text: `${worstCase}x`, metadata: { revision: 'sha256:too-large' } }),
  });
  assert.equal(tooLarge.status, 413);
});

test('browser interaction maps owner-safe store not-found without leaking identity', async (t) => {
  const store = { getExternalInteraction: async () => { throw Object.assign(new Error('secret owner mismatch'), {
    code: 'GOAL_INTERACTION_NOT_FOUND',
  }); } };
  const api = createRuntimeGoalApi({ store, token: 'secret' });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/memda/coding/interactions/private-id`, {
    headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1' },
  });
  const text = await response.text();
  assert.equal(response.status, 404);
  assert.equal(JSON.parse(text).error, 'This interaction is unavailable.');
  assert.doesNotMatch(text, /secret owner mismatch|current/);
});

test('browser interaction errors use typed generic copy and never expose host details', async (t) => {
  const raw = { interactionId: 'i1', goalId: 'g1', ctmSessionId: 's1', version: 2,
    kind: 'external_auth', status: 'waiting_user_auth', allowedActions: ['retry'], browser: {}, lifecycle: {} };
  const store = { getGoal: async () => ({ goalId: 'g1', ctmSessionId: 's1' }),
    getExternalInteraction: async () => raw, getExternalInteractionActionReplay: async () => null,
    recordExternalInteractionAction: async () => raw };
  const api = createRuntimeGoalApi({ store, token: 'secret', resolveInteractionAction: async () => {
    throw Object.assign(new Error('connector token=secret at /private/profile'), {
      code: 'EXTERNAL_AUTH_CONNECTOR_FAILED', status: 503,
    });
  } });
  const server = await listen(api); t.after(server.close);
  const response = await testFetch(`${server.url}/api/memda/coding/interactions/i1/action`, {
    method: 'POST', headers: { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'retry', expectedVersion: 2, idempotencyKey: 'retry-safe' }),
  });
  const text = await response.text();
  assert.equal(response.status, 503);
  assert.match(text, /External browser action could not be completed/);
  assert.doesNotMatch(text, /token=secret|private\/profile|connector token/);
});
