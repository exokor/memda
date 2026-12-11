'use strict';

// `GET /api/ctm/session-memory/search` carries the artifact leg through the pool envelope.
//
//   `caller_session_id=<id>` names the caller's OWN CTM session, so the LOCAL search worker also
//   answers that session's ledger rows (`own_session_artifacts`). It is CTM-local state and must
//   never become a fan-out argument, so it is folded into the worker args only — the locator still
//   fans out with `{query, limit, scope}` alone.
//
// The route is driven directly (no server, no socket, no child process) with a `runHeavy` runner and
// an empty member registry, so nothing leaves the process and no machine registry is read. Every id
// here is synthetic (`example-…`, example.com hosts).

const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const { handleCtmSessionContextApi } = require('../lib/ctm-session-context-api');

// An empty member registry keeps the fan-out local and deterministic — the fixture the sibling
// route test uses for the same reason. `liveMembers` is injected too: the production one reads the
// hub-link map and this machine's identity store, which a unit test must not open.
const LOCAL_ONLY_LOCATOR_DEPS = {
  getMirrorSessionMachine: () => null,
  machineRows: () => [],
  liveMembers: () => [],
  localIdentity: () => ({ instanceId: 'ctm-test-self', displayName: 'test-host' }),
};

/** Drive one request through the route and resolve what it wrote. */
function callApi(route, options = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = 'GET';
    req.headers = { 'content-type': 'application/json' };
    req.destroy = () => {};
    const res = {
      status: 0,
      headers: {},
      writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
      end(data) {
        resolve({ handled: true, status: this.status, body: data ? JSON.parse(data) : null });
      },
    };
    const handled = handleCtmSessionContextApi(req, res, new URL(route, 'http://localhost'), options);
    process.nextTick(() => req.emit('end'));
    if (handled === false) resolve({ handled: false, status: 0, body: null });
  });
}

const ARTIFACT_ROW = {
  session_id: 'example-session-0001',
  title: 'Inventory audit document',
  key: 'gdoc:EXAMPLEDOCID0001',
  kind: 'gdoc',
  url: 'https://docs.example.com/document/d/EXAMPLEDOCID0001',
  action: 'created',
  labels: ['Inventory audit tab'],
  last_seen_ms: 1_700_000_000_000,
  context_snippet: 'the new tab',
};
const OWN_ARTIFACT_ROW = {
  session_id: 'example-caller-0001',
  title: 'Caller session title',
  key: 'issue:EX-42',
  kind: 'issue',
  url: 'https://tracker.example.com/EX-42',
  action: 'edited',
  labels: [],
  last_seen_ms: 1_700_000_000_500,
  context_snippet: '',
};

/** A `runHeavy` recorder: the search op answers one artifact leg and one own-session leg. */
function recordingRunHeavy(calls) {
  return async (op, args) => {
    calls.push({ op, args });
    return {
      ok: true,
      source: 'ctm-db',
      artifacts: [ARTIFACT_ROW],
      own_session_artifacts: [OWN_ARTIFACT_ROW],
      results: [],
    };
  };
}

test('the search route folds `caller_session_id` into the worker args, and only when it names one', async () => {
  const calls = [];
  const runHeavy = recordingRunHeavy(calls);

  const named = await callApi(
    '/api/ctm/session-memory/search?q=inventory&limit=5&caller_session_id=example-caller-0001',
    { runHeavy, locatorDeps: LOCAL_ONLY_LOCATOR_DEPS },
  );
  assert.equal(named.handled, true);
  assert.equal(named.status, 200);
  assert.equal(calls.at(-1).op, 'ctmSessionMemorySearch');
  assert.deepEqual(calls.at(-1).args, { query: 'inventory', limit: 5, caller_session_id: 'example-caller-0001' });
  // The route-level scope key is the locator's, never the worker's.
  assert.equal(calls.at(-1).args.scope, undefined);

  const bare = await callApi('/api/ctm/session-memory/search?q=inventory&limit=5',
    { runHeavy, locatorDeps: LOCAL_ONLY_LOCATOR_DEPS });
  assert.equal(bare.status, 200);
  assert.deepEqual(calls.at(-1).args, { query: 'inventory', limit: 5 });

  // An empty value is "no caller", not a session named ''.
  const empty = await callApi('/api/ctm/session-memory/search?q=inventory&caller_session_id=',
    { runHeavy, locatorDeps: LOCAL_ONLY_LOCATOR_DEPS });
  assert.equal(empty.status, 200);
  assert.equal(Object.prototype.hasOwnProperty.call(calls.at(-1).args, 'caller_session_id'), false);
});

test('the pool envelope carries `artifacts` and `own_session_artifacts` through untouched', async () => {
  const calls = [];
  const runHeavy = recordingRunHeavy(calls);

  const local = await callApi('/api/ctm/session-memory/search?q=inventory&caller_session_id=example-caller-0001',
    { runHeavy, locatorDeps: LOCAL_ONLY_LOCATOR_DEPS });
  assert.equal(local.status, 200);
  assert.equal(local.body.source, 'ctm-api');
  assert.equal(local.body.authority, 'ctm');
  assert.deepEqual(local.body.artifacts, [ARTIFACT_ROW]);
  assert.deepEqual(local.body.own_session_artifacts, [OWN_ARTIFACT_ROW]);
  // The envelope the locator adds is still there beside them.
  assert.deepEqual(local.body.machines,
    [{ machine_id: 'ctm-test-self', machine_name: 'test-host', status: 'ok', count: 0 }]);

  const scoped = await callApi('/api/ctm/session-memory/search?q=inventory&scope=local&caller_session_id=example-caller-0001',
    { runHeavy, locatorDeps: LOCAL_ONLY_LOCATOR_DEPS });
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.artifacts, [ARTIFACT_ROW], 'scope=local keeps the artifact leg too');
  assert.deepEqual(scoped.body.own_session_artifacts, [OWN_ARTIFACT_ROW]);
});
