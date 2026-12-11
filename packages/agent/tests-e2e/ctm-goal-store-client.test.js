'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { CtmGoalStoreClient, CtmGoalStoreError } = require('../coding/goal/ctm-goal-store-client');

async function server(handler) {
  const instance = http.createServer(handler);
  await new Promise((resolve) => instance.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${instance.address().port}`,
    close: () => new Promise((resolve) => instance.close(resolve)),
  };
}

test('client authenticates, scopes every request to its CTM session, and forwards lease identity', async (t) => {
  const seen = [];
  const api = await server(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, goal: { goalId: 'g1', version: 2 } }));
  });
  t.after(api.close);
  const client = new CtmGoalStoreClient({ baseUrl: api.url, token: 'secret', sessionId: 's1' });
  await client.acquireLease('g1', { expectedVersion: 1, owner: 'worker', leaseToken: 'lease', idempotencyKey: 'k1' });
  assert.equal(seen[0].headers.authorization, 'Bearer secret');
  assert.equal(seen[0].headers['x-ctm-session-id'], 's1');
  assert.deepEqual(seen[0].body, { expectedVersion: 1, owner: 'worker', leaseToken: 'lease', idempotencyKey: 'k1' });
});

test('client exposes typed version conflicts with the current snapshot', async (t) => {
  const api = await server((_req, res) => {
    res.writeHead(409, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'GOAL_VERSION_CONFLICT', current: { goal: { goalId: 'g1', version: 4 } } }));
  });
  t.after(api.close);
  const client = new CtmGoalStoreClient({ baseUrl: api.url, token: 'secret', sessionId: 's1' });
  await assert.rejects(client.pauseGoal('g1', { expectedVersion: 3, idempotencyKey: 'pause-1' }), (error) => {
    assert.ok(error instanceof CtmGoalStoreError);
    assert.equal(error.code, 'GOAL_VERSION_CONFLICT');
    assert.equal(error.status, 409);
    assert.equal(error.current.goal.version, 4);
    return true;
  });
});

test('client retries safe reads but never retries a non-idempotent command', async (t) => {
  let reads = 0;
  let writes = 0;
  const api = await server((req, res) => {
    if (req.method === 'GET') reads += 1; else writes += 1;
    if ((req.method === 'GET' && reads === 1) || req.method !== 'GET') {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ code: 'UNAVAILABLE' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ goal: { goalId: 'g1' } }));
  });
  t.after(api.close);
  const client = new CtmGoalStoreClient({ baseUrl: api.url, token: 'secret', sessionId: 's1', maxReadRetries: 1 });
  await client.getGoal('g1');
  await assert.rejects(client.pauseGoal('g1', { expectedVersion: 1 }));
  assert.equal(reads, 2);
  assert.equal(writes, 1);
});

test('adapter covers controller lifecycle and event replay paths', () => {
  const names = Object.getOwnPropertyNames(CtmGoalStoreClient.prototype);
  for (const name of [
    'createOrResume', 'getGoal', 'getSnapshot', 'getOpenGoalForSession', 'addObjectiveVersion',
    'acquireLease', 'renewLease', 'startAttempt', 'finishAttempt', 'appendEvidence',
    'recordVerification', 'recordEvaluation', 'applyControllerDecision', 'transitionGoal',
    'resolveWait', 'resumeGoal', 'pauseGoal', 'cancelGoal', 'listEvents', 'recoverExpiredAttempt', 'recoverStartup',
  ]) assert.ok(names.includes(name), `missing ${name}`);
});

test('client resolves all CTM token aliases with server precedence', () => {
  const common = { sessionId: 's1', baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => {} };
  assert.equal(new CtmGoalStoreClient({ ...common, env: { CTM_TOKEN: 'a', MEMDA_CTM_TOKEN: 'b', CTM_API_TOKEN: 'c' } }).token, 'a');
  assert.equal(new CtmGoalStoreClient({ ...common, env: { MEMDA_CTM_TOKEN: 'b', CTM_API_TOKEN: 'c' } }).token, 'b');
  assert.equal(new CtmGoalStoreClient({ ...common, env: { CTM_API_TOKEN: 'c' } }).token, 'c');
});
