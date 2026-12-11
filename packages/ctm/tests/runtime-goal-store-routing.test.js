'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createServerRuntimeGoalStore } = require('../lib/runtime-goal-store-factory');

test('server goal store uses the post-flip core routed handle, never base getDb', () => {
  const core = { prepare() {}, transaction() {}, exec() {} };
  const dbModule = { getDb: () => { throw new Error('base handle must not be used'); }, dbFor: (table) => { assert.equal(table, 'ctm_runtime_goals'); return core; } };
  const store = createServerRuntimeGoalStore({ dbModule });
  assert.equal(store.db, core);
});

test('server goal store selects Postgres adapter when an authoritative pool is supplied', () => {
  const pool = { query() {}, connect() {} };
  const store = createServerRuntimeGoalStore({ dbModule: {}, pgPool: pool });
  assert.equal(store.pool, pool);
});

test('server goal store creates and owns authoritative Postgres pool from production CTM configuration', async () => {
  let ended = 0;
  const pool = { query() {}, connect() {}, end: async () => { ended += 1; } };
  let created;
  const store = createServerRuntimeGoalStore({
    dbModule: {},
    env: { CTM_DB_BACKEND: 'postgres', CTM_DB_PG_URL: 'postgres://goal/ctm' },
    createPgPool: (url, options) => { created = { url, options }; return pool; },
  });
  assert.equal(store.pool, pool);
  assert.equal(created.url, 'postgres://goal/ctm');
  assert.equal(created.options.applicationName, 'ctm-runtime-goals');
  await store.close();
  await store.close();
  assert.equal(ended, 1);
});

test('server goal store never closes an injected Postgres pool it does not own', async () => {
  let ended = 0;
  const pool = { query() {}, connect() {}, end: async () => { ended += 1; } };
  const store = createServerRuntimeGoalStore({ dbModule: {}, pgPool: pool });
  await store.close();
  assert.equal(ended, 0);
});

for (const backend of ['sqlite', 'postgres']) {
  test(`${backend} goal store returns domain rows and reveals only requested protected values`, async () => {
    const { createRuntimeGoalInputKeyring } = require('../lib/runtime-goal-input-keyring');
    const keyring = createRuntimeGoalInputKeyring({ activeKid: 'test', keys: { test: Buffer.alloc(32, 7) } });
    const goalId = 'goal-projection';
    const continuation = { command: 'resume', turnId: 'turn-2' };
    const waitInput = { text: 'approved', source: 'owner' };
    const row = {
      goal_id: goalId, contract_version: 1, requirement_id: 'requirement-1',
      requirement_json: JSON.stringify({ requirementId: 'requirement-1', rule: 'retain evidence' }),
      evidence_id: 'evidence-1', requirement_ids_json: '["requirement-1"]', subject_json: '{"file":"app.js"}',
      verification_id: 'verification-1', plan_json: '{"checks":["unit"]}',
      attempt_no: 2, start_revision: 3, end_revision: 4, evaluation_json: '{}',
      verification_plan_json: '{}', verification_result_json: '{}',
      result_json: JSON.stringify({ waitState: { detail: { protectedContinuation: keyring.protect(continuation, goalId) } } }),
      seq: 5, event_id: 'event-5', event_type: 'wait.resolved',
      payload_json: JSON.stringify({ protectedInput: keyring.protect(waitInput, goalId) }),
    };
    const calls = [];
    const handle = {
      exec() {}, transaction: fn => fn,
      prepare: statement => ({ all: (...params) => { calls.push({ statement, params }); return [row]; } }),
    };
    const pool = {
      query: async (statement, params) => { calls.push({ statement, params }); return { rows: [row] }; },
      connect() { throw new Error('read projections must not open a transaction'); },
    };
    const store = createServerRuntimeGoalStore({
      dbModule: { dbFor: () => handle }, pgPool: backend === 'postgres' ? pool : null, inputKeyring: keyring, env: {},
    });
    const requirements = await store.listRequirements(goalId, 1);
    assert.deepEqual(requirements[0].requirement, { requirementId: 'requirement-1', rule: 'retain evidence' });
    assert.deepEqual(calls.at(-1).params, [goalId, 1]);
    const evidence = await store.listEvidence(goalId);
    assert.equal(evidence[0].evidenceId, 'evidence-1');
    assert.deepEqual(evidence[0].requirementIds, ['requirement-1']);
    assert.deepEqual(evidence[0].subject, { file: 'app.js' });
    const verifications = await store.listVerificationFacts(goalId);
    assert.equal(verifications[0].verificationId, 'verification-1');
    assert.deepEqual(verifications[0].plan, { checks: ['unit'] });
    const publicAttempts = await store.listAttempts(goalId);
    assert.equal(publicAttempts[0].attemptNo, 2);
    assert.equal(publicAttempts[0].result.waitState.detail.protectedContinuation, undefined);
    assert.equal(publicAttempts[0].result.waitState.detail.continuation, undefined);
    const privateAttempts = await store.listAttempts(goalId, { includeProtectedContinuation: true });
    assert.deepEqual(privateAttempts[0].result.waitState.detail.continuation, continuation);
    assert.equal(privateAttempts[0].result.waitState.detail.protectedContinuation, undefined);
    const events = await store.listEvents(goalId, { afterSeq: 4, limit: 7 });
    assert.deepEqual(events[0].payload, { ...waitInput, protectedInput: undefined });
    assert.deepEqual(calls.at(-1).params, [goalId, 4, 7]);
  });
}
