'use strict';

// The module that owns Memda's two POOL legs for `memda_search_sessions` /
// `memda_get_session` on a BOX session — moved out of mcp-server.js (which is under a file-size
// ratchet and keeps only the call sites):
//
//   searchSessionsAcrossPool  the local CTM search (`scope=pool`) + the hub's `session.search` op,
//                             fusing the two rank orders and naming every machine it heard from.
//   sessionContextViaHub      the hub leg, behaviour unchanged after the move.
//
// Unit-pure: the CTM client, the status probe and the bridge transport are stubbed at their module
// objects (that is how mcp-server.js resolves them at call time), so nothing here opens a socket.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const sessionPool = require('../memory/session-pool');
const ctmContextClient = require('../memory/ctm-context-client');
const hubBridgeClient = require('../memory/hub-bridge-client');
// The shared label policy's id predicate, so a machine label is asserted to be a
// name and never an id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');

const CALLER = 'caller-session-1';
const BOX_SELF = { instanceId: 'box-self', displayName: 'Box Self' };
const BOX_STATUS = { role: 'box', self: BOX_SELF, session: { hubInstanceId: 'hub-1', hubDisplayName: 'Hub B' } };
const LOCAL_ROW = { session_id: 'local-1', content_hash: 'hl', message_index: 0, role: 'user', snippet: 'local needle' };
const HUB_ROW = {
  session_id: 'hub-1', content_hash: 'hh', message_index: 0, role: 'user', snippet: 'hub needle',
  machine_id: 'hub-1', machine_name: 'Hub B',
};

/** Run `body` with the CTM search, the status probe and the bridge transport replaced. */
async function stubPool({ local, status = BOX_STATUS, bridge, searchThrows }, body) {
  const searches = [];
  const probes = [];
  const bridgeCalls = [];
  const originalSearch = ctmContextClient.searchSessions;
  const originalContext = ctmContextClient.getSessionContext;
  const originalStatus = hubBridgeClient.fetchStatus;
  const originalBridge = hubBridgeClient.callHubBridge;
  ctmContextClient.searchSessions = async (args) => {
    searches.push(args);
    if (searchThrows) throw new Error(searchThrows);
    return local;
  };
  ctmContextClient.getSessionContext = async (args) => { searches.push(args); return local; };
  hubBridgeClient.fetchStatus = async (options) => { probes.push(options); return status; };
  hubBridgeClient.callHubBridge = async (options) => {
    bridgeCalls.push(options);
    if (!bridge) throw new Error('callHubBridge must not be called in this case');
    return bridge;
  };
  try {
    return { searches, probes, bridgeCalls, result: await body() };
  } finally {
    ctmContextClient.searchSessions = originalSearch;
    ctmContextClient.getSessionContext = originalContext;
    hubBridgeClient.fetchStatus = originalStatus;
    hubBridgeClient.callHubBridge = originalBridge;
  }
}

test('the local CTM search always runs with scope=pool, and a fault is a NAMED result', async () => {
  const local = { ok: true, source: 'ctm-api', results: [LOCAL_ROW] };
  const ok = await stubPool({ local, status: { role: 'none', session: null } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 7, args: {}, context: { parentAgentSessionId: CALLER } }));
  assert.deepEqual(ok.searches[0], { query: 'parser', limit: 7, scope: 'pool', caller_session_id: CALLER });
  assert.deepEqual(ok.result.results.map((row) => row.session_id), ['local-1']);
  assert.deepEqual(ok.result.machines, [], 'no probe, no census — CTM sent none');

  // A CTM client that blows up is a named `ok:false` result, never a rejection that swallows the
  // tool call (and never a second hand-rolled client).
  const failed = await stubPool({ searchThrows: 'ctm_api_unavailable' },
    () => sessionPool.safeSearchLocal({ query: 'parser', limit: 7 }));
  assert.deepEqual(failed.result, { ok: false, source: 'ctm-db', results: [], reason: 'ctm_api_unavailable' });
});

// The resolved caller id has to survive the whole chain: `searchSessionsAcrossPool` -> `safeSearchLocal`
// -> the CTM client -> the HTTP query string. Only the transport (`global.fetch`) is stubbed here, so
// the assertion is about the wire request the client actually built — not about a stubbed client.
test('the resolved caller id reaches the CTM request as `caller_session_id`', async () => {
  const urls = [];
  const originalFetch = global.fetch;
  const originalStatus = hubBridgeClient.fetchStatus;
  const savedEnv = {
    base: process.env.CTM_API_BASE_URL,
    disabled: process.env.MEMDA_CTM_API_DISABLED,
    offApi: process.env.MEMDA_CTM_API,
    offSearch: process.env.CTM_SESSION_MEMORY_API,
  };
  process.env.CTM_API_BASE_URL = 'http://session-pool-caller.test';
  delete process.env.MEMDA_CTM_API_DISABLED;
  delete process.env.MEMDA_CTM_API;
  delete process.env.CTM_SESSION_MEMORY_API;
  ctmContextClient.resetApiState();
  global.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      statusText: '200',
      async text() { return JSON.stringify({ ok: true, source: 'ctm-api', results: [] }); },
    };
  };
  hubBridgeClient.fetchStatus = async () => ({ role: 'none', session: null });
  try {
    await sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 4, args: { session: CALLER } });
    await sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 4, args: {} });
  } finally {
    global.fetch = originalFetch;
    hubBridgeClient.fetchStatus = originalStatus;
    for (const [key, value] of Object.entries({
      CTM_API_BASE_URL: savedEnv.base,
      MEMDA_CTM_API_DISABLED: savedEnv.disabled,
      MEMDA_CTM_API: savedEnv.offApi,
      CTM_SESSION_MEMORY_API: savedEnv.offSearch,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    ctmContextClient.resetApiState();
  }

  assert.equal(urls.length, 2, 'one CTM search per pool call');
  const withCaller = new URL(urls[0]).searchParams;
  assert.equal(withCaller.get('caller_session_id'), CALLER, 'the id is on the wire');
  assert.equal(withCaller.get('q'), 'parser');
  assert.equal(withCaller.get('scope'), 'pool');
  assert.equal(new URL(urls[1]).searchParams.has('caller_session_id'), false,
    'no caller id -> the parameter is absent, never an empty one');

  // Failure path of the argument this change added: a caller id present must not turn a throwing
  // search into a rejection — it stays a named `ok:false` result, and the id still reached the client.
  const failed = await stubPool({ searchThrows: 'ctm_api_unavailable' },
    () => sessionPool.safeSearchLocal({ query: 'parser', limit: 4, callerSessionId: CALLER }));
  assert.deepEqual(failed.result, { ok: false, source: 'ctm-db', results: [], reason: 'ctm_api_unavailable' });
  assert.deepEqual(failed.searches[0], { query: 'parser', limit: 4, scope: 'pool', caller_session_id: CALLER });
});

test('a non-box caller relays CTM\'s answer verbatim and never probes or calls the bridge', async () => {
  const local = { ok: true, source: 'ctm-api', results: [LOCAL_ROW], machines: [{ machine_id: 'hub-1', status: 'ok', count: 2 }] };
  const { probes, bridgeCalls, result } = await stubPool({ local, status: { role: 'none', session: null } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 5, args: {}, context: { parentAgentSessionId: CALLER } }));

  assert.equal(probes.length, 1, 'the caller session is probed once for its box-ness');
  assert.deepEqual(probes[0], { sessionId: CALLER });
  assert.equal(bridgeCalls.length, 0);
  assert.deepEqual(result, local, "the CTM answer (census included) is relayed as is");
});

test('a box caller runs the hub session.search op once and fuses the two rank orders', async () => {
  const local = { ok: true, source: 'ctm-api', results: [LOCAL_ROW] };
  const hubResult = {
    ok: true,
    results: [HUB_ROW],
    machines: [{ machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 1 }],
  };
  const { bridgeCalls, result } = await stubPool({ local, bridge: { ok: true, result: hubResult } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 5, args: { session: CALLER } }));

  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].callerSessionId, CALLER, 'the caller id comes from the tool args');
  assert.equal(bridgeCalls[0].op, 'session.search');
  assert.equal(bridgeCalls[0].deadlineMs, sessionPool.HUB_DEADLINE_MS);
  assert.equal(sessionPool.HUB_DEADLINE_MS, 20000, 'the bounded bridge deadline');
  assert.deepEqual(bridgeCalls[0].args, { query: 'parser', limit: 5 });

  assert.deepEqual(result.results.map((row) => [row.session_id, row.machine_id]), [
    ['local-1', 'box-self'],
    ['hub-1', 'hub-1'],
  ]);
  assert.deepEqual(result.machines, [
    { machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 1 },
    { machine_id: 'box-self', machine_name: 'Box Self', status: 'ok', count: 1 },
  ]);
});

test('the pool merge carries the caller\'s own-session hits through (local wins)', async () => {
  const localOwn = [{ session_id: 'local-1', role: 'assistant', snippet: 'local own' }];
  const hubOwn = [{ session_id: 'hub-1', role: 'assistant', snippet: 'hub own' }];
  const local = { ok: true, source: 'ctm-api', results: [LOCAL_ROW], own_session_results: localOwn };
  const hubResult = {
    ok: true,
    results: [HUB_ROW],
    machines: [{ machine_id: 'hub-1', machine_name: 'Hub B', status: 'ok', count: 1 }],
    own_session_results: hubOwn,
  };

  const boxed = await stubPool({ local, bridge: { ok: true, result: hubResult } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 5, args: { session: CALLER } }));
  assert.deepEqual(boxed.result.own_session_results, localOwn, 'the caller session lives locally, so local wins');

  // A non-box caller relays the CTM answer as is, own-session hits included.
  const nonBox = await stubPool({ local, status: { role: 'none', session: null } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 5, args: {}, context: { parentAgentSessionId: CALLER } }));
  assert.deepEqual(nonBox.result.own_session_results, localOwn);

  // The hub's list is the fallback only when the local leg returned none.
  const localNoOwn = { ok: true, source: 'ctm-api', results: [LOCAL_ROW] };
  const fallback = await stubPool({ local: localNoOwn, bridge: { ok: true, result: hubResult } },
    () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 5, args: { session: CALLER } }));
  assert.deepEqual(fallback.result.own_session_results, hubOwn);
});

test('a failed hub keeps the local rows and names it "another machine" when it has no label', async () => {
  const local = { ok: true, source: 'ctm-api', results: [LOCAL_ROW] };
  const { result } = await stubPool({
    local,
    // No hub display name is reported at all: the label degrades to the shared
    // "another machine" word (ANOTHER), never the literal 'hub' and never ''.
    status: { role: 'box', self: BOX_SELF },
    bridge: { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } },
  }, () => sessionPool.searchSessionsAcrossPool({ query: 'parser', limit: 5, args: { session: CALLER } }));

  assert.deepEqual(result.results.map((row) => row.session_id), ['local-1']);
  assert.deepEqual(result.machines, [
    { machine_id: 'box-self', machine_name: 'Box Self', status: 'ok', count: 1 },
    { machine_name: 'another machine', status: 'hub_unreachable' },
  ]);
  assert.equal(
    result.machines.every((row) => !looksLikeMachineId(String(row.machine_name || ''))),
    true,
    'every machine label is a name, never an id',
  );
});

test('regression: sessionContextViaHub is unchanged after the move out of mcp-server.js', async () => {
  // A hit (or a non-miss) never probes: the local answer is returned untouched.
  const hit = await stubPool({ local: { ok: true, found: true }, status: BOX_STATUS },
    () => sessionPool.sessionContextViaHub({ ok: true, found: true }, { ref: 'abc' }, { parentAgentSessionId: CALLER }));
  assert.deepEqual(hit.result, { ok: true, found: true });
  assert.equal(hit.probes.length, 0);

  // A miss on a NON-box session: the local miss stands, path unchanged.
  const nonBox = await stubPool({ local: { ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] },
    status: { role: 'none', session: null } },
  () => sessionPool.sessionContextViaHub({ ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] },
    { ref: 'abc' }, { parentAgentSessionId: CALLER }));
  assert.equal(nonBox.bridgeCalls.length, 0);
  assert.deepEqual(nonBox.result.searched, [{ machine_id: 'box-self', status: 'miss' }]);

  // A box miss: one session.context call, and the hub's answer (with its own `searched`) wins.
  const hubResult = { ok: true, found: true, searched: [{ machine_id: 'hub-1', status: 'owner' }] };
  const box = await stubPool({ local: { ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] },
    bridge: { ok: true, result: hubResult } },
  () => sessionPool.sessionContextViaHub({ ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] },
    { ref: 'abc' }, { parentAgentSessionId: CALLER }));
  assert.equal(box.bridgeCalls.length, 1);
  assert.equal(box.bridgeCalls[0].op, 'session.context');
  assert.deepEqual(box.result.searched, [{ machine_id: 'hub-1', status: 'owner' }, { machine_id: 'box-self', status: 'miss' }]);
});

// --- The coordinator-replica fallback -----------------------------------------------------

const BOX_UUID = 'aaaaaaaa-1111-4111-8111-111111111111';

/**
 * Run `body` with the CTM base URL and the local `requestJson` transport replaced. The replica leg
 * calls `GET /api/pool/replica-sessions/:box/:session` on THIS machine's CTM; the stub answers the
 * parsed page and records the URLs — nothing opens a socket.
 */
async function stubReplica(page, body) {
  const originalJson = hubBridgeClient.requestJson;
  const originalBase = ctmContextClient.resolveApiBaseUrl;
  const urls = [];
  ctmContextClient.resolveApiBaseUrl = () => 'http://ctm.test';
  hubBridgeClient.requestJson = async (url) => { urls.push(url); return page; };
  try {
    return { urls, result: await body() };
  } finally {
    hubBridgeClient.requestJson = originalJson;
    ctmContextClient.resolveApiBaseUrl = originalBase;
  }
}

const REPLICA_PAGE = {
  ok: true,
  found: true,
  box_uuid: BOX_UUID,
  box_name: 'test-box-a',
  session_id: 'test-session-1',
  as_of_ms: 1_700_000_000_000,
  as_of: '2023-11-14T22:13:20.000Z',
  items: [{ text: 'from the replica' }],
  messages: [{ text: 'from the replica' }],
  searched: [{ machine_id: BOX_UUID, machine_name: 'test-box-a', status: 'replica' }],
};

test('a box-session miss falls back to the coordinator replica page, labelled with box_name and as_of', async () => {
  const localMiss = { ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] };
  const { urls, result: pool } = await stubReplica(REPLICA_PAGE, () => stubPool({
    local: localMiss,
    bridge: { ok: true, result: { ok: true, found: false, searched: [{ machine_id: 'hub-1', status: 'owner' }] } },
  }, () => sessionPool.sessionContextViaHub(localMiss, { session_id: 'test-session-1', box_uuid: BOX_UUID }, { parentAgentSessionId: CALLER })));

  assert.equal(urls.length, 1, 'exactly one replica read, after both the local and hub legs missed');
  assert.equal(urls[0], `http://ctm.test/api/pool/replica-sessions/${BOX_UUID}/test-session-1`);
  assert.equal(pool.result.box_name, 'test-box-a', 'labelled with the box name');
  assert.equal(pool.result.as_of, '2023-11-14T22:13:20.000Z', 'labelled with the as_of');
  assert.deepEqual(pool.result.messages, [{ text: 'from the replica' }]);
  assert.deepEqual(pool.result.searched, [
    { machine_id: BOX_UUID, machine_name: 'test-box-a', status: 'replica' },
    { machine_id: 'hub-1', status: 'owner' },
    { machine_id: 'box-self', status: 'miss' },
  ]);
});

test('a COORDINATOR-role caller (not a box) still gets the replica page, with no box_uuid', async () => {
  // The main case: a coordinator session reads a box session while the box is offline. The
  // caller has no hub of its own and does not know the box, so the replica leg runs on the ID-ONLY route.
  const localMiss = { ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] };
  const { urls, result: pool } = await stubReplica(REPLICA_PAGE, () => stubPool({
    local: localMiss,
    status: { role: 'none', session: null },
    searchThrows: undefined,
  }, () => sessionPool.sessionContextViaHub(localMiss, { session_id: 'test-session-1' }, { parentAgentSessionId: CALLER })));

  assert.equal(pool.bridgeCalls.length, 0, 'a non-box caller never calls the hub bridge');
  assert.equal(urls.length, 1, 'the replica is consulted anyway');
  assert.equal(urls[0], 'http://ctm.test/api/pool/replica-sessions/_/test-session-1', 'the ID-ONLY form: the box is resolved from the replicas');
  assert.equal(pool.result.box_name, 'test-box-a', 'labelled with the resolved box name');
  assert.equal(pool.result.as_of, '2023-11-14T22:13:20.000Z', 'labelled with the as_of');
  assert.deepEqual(pool.result.messages, [{ text: 'from the replica' }]);
});

test('an explicit box_uuid uses the box form; no session id, or a replica miss, keeps the miss', async () => {
  const localMiss = { ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] };

  // An explicit box names the box in the path (no find needed).
  const boxed = await stubReplica(REPLICA_PAGE, () => stubPool({
    local: localMiss,
    bridge: { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } },
  }, () => sessionPool.sessionContextViaHub(localMiss, { session_id: 'test-session-1', box_uuid: BOX_UUID }, { parentAgentSessionId: CALLER })));
  assert.equal(boxed.urls[0], `http://ctm.test/api/pool/replica-sessions/${BOX_UUID}/test-session-1`);

  // A call that names NO session id never reaches the replica (a bare `ref` is an identity string).
  const noId = await stubReplica(REPLICA_PAGE, () => stubPool({
    local: localMiss,
    bridge: { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } },
  }, () => sessionPool.sessionContextViaHub(localMiss, { ref: 'abc' }, { parentAgentSessionId: CALLER })));
  assert.equal(noId.urls.length, 0, 'no session id — no replica read');

  // A replica miss keeps the caller's envelope byte-for-byte.
  const noHit = await stubReplica({ ok: true, found: false }, () => stubPool({
    local: localMiss,
    bridge: { ok: true, result: { ok: true, found: false, searched: [{ machine_id: 'hub-1', status: 'owner' }] } },
  }, () => sessionPool.sessionContextViaHub(localMiss, { session_id: 'test-session-1', box_uuid: BOX_UUID }, { parentAgentSessionId: CALLER })));
  assert.equal(noHit.urls.length, 1);
  assert.equal(noHit.result.result.found, false, 'a replica miss keeps the caller\'s envelope');
  assert.deepEqual(noHit.result.result.searched, [{ machine_id: 'hub-1', status: 'owner' }, { machine_id: 'box-self', status: 'miss' }]);
});

test('a local miss with a session id keeps its envelope — the replica leg never throws when ctm-context-client exports no apiDisabled', async () => {
  // The REAL ctm-context-client is loaded here (nothing stubs its `apiDisabled`): the module has no
  // such export, so `fetchReplicaSessionPage` must keep its OWN copy of the check. On the pre-fix
  // code this test throws `ctmContextClient.apiDisabled is not a function`, which the tool caller
  // would surface as an MCP error instead of the clean miss envelope. The base URL is made truthy
  // through the client's own env reader (`CTM_SESSION_MEMORY_API_BASE_URL`) so the buggy branch is
  // reached; only the network transport is replaced (requestJson -> null: an unreachable / older CTM,
  // so nothing opens a socket).
  const originalJson = hubBridgeClient.requestJson;
  const savedBase = process.env.CTM_SESSION_MEMORY_API_BASE_URL;
  hubBridgeClient.requestJson = async () => null;
  process.env.CTM_SESSION_MEMORY_API_BASE_URL = 'http://ctm.test';
  try {
    const localMiss = { ok: true, found: false, searched: [{ machine_id: 'box-self', status: 'miss' }] };
    assert.equal(ctmContextClient.apiDisabled, undefined, 'the client module still exports no apiDisabled — the fix is local to session-pool');
    const { result } = await stubPool({ local: localMiss, status: { role: 'none', session: null } },
      () => sessionPool.sessionContextViaHub(localMiss, { session_id: 'test-session-1' }, { parentAgentSessionId: CALLER }));
    assert.deepEqual(result, localMiss, 'a replica miss keeps the caller\'s miss envelope, never a thrown TypeError');
  } finally {
    hubBridgeClient.requestJson = originalJson;
    if (savedBase === undefined) delete process.env.CTM_SESSION_MEMORY_API_BASE_URL;
    else process.env.CTM_SESSION_MEMORY_API_BASE_URL = savedBase;
  }
});
