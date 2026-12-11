'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildChatOptionsFromRequestBody, _memdaSessionJsonlCandidateIds } = require('../http/chat-api');
const { LEGACY, CURRENT } = require('create-memda/lib/brand.js');

// Session-prefix reader (EM round 3, condition 2): the jsonl candidate ids must accept BOTH brands,
// with the id it was GIVEN first. Prefixes come from the brand table, so this is trivially true in
// tools (LEGACY === CURRENT) and is the real proof in the export layout.
const BARE_ID = '00000000-0000-4000-8000-00000000000a';
const CARRIED_ID = `${LEGACY.identityPrefix}${BARE_ID}`;
const FRESH_ID = `${CURRENT.identityPrefix}${BARE_ID}`;

test('_memdaSessionJsonlCandidateIds: a carried legacy id keeps its own spelling FIRST', () => {
  const ids = _memdaSessionJsonlCandidateIds(CARRIED_ID);
  assert.equal(ids[0], CARRIED_ID, 'the id it was given comes first');
  assert.ok(ids.includes(FRESH_ID), 'the current spelling is probed too');
  assert.ok(ids.includes(BARE_ID), 'the bare alias file is probed last');
  assert.equal(new Set(ids).size, ids.length, 'de-duplicated');
});

test('_memdaSessionJsonlCandidateIds: a bare id yields itself, then the current prefix, then the bare form', () => {
  const ids = _memdaSessionJsonlCandidateIds(BARE_ID);
  assert.equal(ids[0], BARE_ID);
  assert.ok(ids.includes(FRESH_ID));
  assert.deepEqual(_memdaSessionJsonlCandidateIds(''), []);
});

test('chat API forwards explicit Memda runtime identity fields', () => {
  const abortController = new AbortController();
  const opts = buildChatOptionsFromRequestBody({
    channel: 'ctm-session',
    session_id: 'memda-ctm-1',
    agentMode: 'coding',
    agentKind: 'memda-coding',
    taskType: 'coding',
    ctmSessionId: 'ctm-1',
    agentSessionId: 'memda-ctm-1',
    chatSessionId: 'memda-ctm-1',
    jsonlPath: '/tmp/memda-ctm-1.jsonl',
    context: {
      cwd: '/tmp/project',
      projectPath: '/tmp/project',
      ctmSessionId: 'ctm-1',
    },
  }, {
    req: { headers: {} },
    parsedAttachments: [{ id: 'att-1' }],
    abortSignal: abortController.signal,
  });

  assert.equal(opts.channel, 'ctm-session');
  assert.equal(opts.agentMode, 'coding');
  assert.equal(opts.agentKind, 'memda-coding');
  assert.equal(opts.taskType, 'coding');
  assert.equal(opts.ctmSessionId, 'ctm-1');
  assert.equal(opts.agentSessionId, 'memda-ctm-1');
  assert.equal(opts.chatSessionId, 'memda-ctm-1');
  assert.equal(opts.jsonlPath, '/tmp/memda-ctm-1.jsonl');
  assert.equal(opts.cwd, '/tmp/project');
  assert.equal(opts.attachments.length, 1);
  assert.equal(opts.abortSignal, abortController.signal);
});

test('chat API forwards the durable branch-tree identity (clientMessageId + parentUuid)', () => {
  // Normal turn: neither field present → undefined (server defaults the user uuid +
  // head parent in insertChatMessage).
  const plain = buildChatOptionsFromRequestBody({ session_id: 's' }, { req: { headers: {} } });
  assert.equal(plain.clientMessageId, undefined);
  assert.equal(plain.parentUuid, undefined);

  // Direct send: a client-minted id, no parent (linear append).
  const direct = buildChatOptionsFromRequestBody(
    { session_id: 's', clientMessageId: 'umsg-abc' }, { req: { headers: {} } });
  assert.equal(direct.clientMessageId, 'umsg-abc');
  assert.equal(direct.parentUuid, undefined);

  // Edit-resend: a sibling under an explicit parent (snake or camel case).
  const edit = buildChatOptionsFromRequestBody(
    { session_id: 's', clientMessageId: 'umsg-xyz', parentUuid: 'a1' }, { req: { headers: {} } });
  assert.equal(edit.clientMessageId, 'umsg-xyz');
  assert.equal(edit.parentUuid, 'a1');

  // Explicit null parent (edit the first prompt → a fresh root) is preserved, not dropped.
  const root = buildChatOptionsFromRequestBody(
    { session_id: 's', parent_uuid: null }, { req: { headers: {} } });
  assert.equal(root.parentUuid, null);

  const intent = buildChatOptionsFromRequestBody({
    session_id: 's', branchEdit: true, projectionRequested: true,
    editOfMessageId: 'user-old', retryOfMessageId: 'user-failed',
    contextPolicy: 'inherit_parent_context', branchId: 'branch-2',
    forkedFromMessageId: 'user-old',
  }, { req: { headers: {} } });
  assert.equal(intent.branchEdit, true);
  assert.equal(intent.projectionRequested, true);
  assert.equal(intent.editOfMessageId, 'user-old');
  assert.equal(intent.retryOfMessageId, 'user-failed');
  assert.equal(intent.contextPolicy, 'inherit_parent_context');
  assert.equal(intent.branchId, 'branch-2');
  assert.equal(intent.forkedFromMessageId, 'user-old');
});

test('chat API forwards external action approval envelopes', () => {
  const approval = { decision: 'allow', actionId: 'external_action_1', payloadHash: 'hash_1' };
  const opts = buildChatOptionsFromRequestBody({
    message: 'go ahead',
    externalActionApprovals: [approval],
  });

  assert.deepEqual(opts.externalActionApprovals, [approval]);
});

test('chat API forwards active branch context messages', () => {
  const contextMessages = [
    { role: 'user', content: 'edited prompt' },
    { role: 'assistant', content: 'edited answer' },
  ];
  const opts = buildChatOptionsFromRequestBody({
    message: 'continue',
    contextMessages,
  });

  assert.equal(opts.contextMessages, contextMessages);
});

test('chat API accepts snake_case identity fields from legacy callers', () => {
  const opts = buildChatOptionsFromRequestBody({
    session_id: 'agent-2',
    agent_mode: 'assistant',
    agent_kind: 'memda-chat',
    task_type: 'chat',
    ctm_session_id: 'ctm-2',
    agent_session_id: 'agent-2',
    chat_session_id: 'agent-2',
    jsonl_path: '/tmp/agent-2.jsonl',
  });

  assert.equal(opts.agentMode, 'assistant');
  assert.equal(opts.agentKind, 'memda-chat');
  assert.equal(opts.taskType, 'chat');
  assert.equal(opts.ctmSessionId, 'ctm-2');
  assert.equal(opts.agentSessionId, 'agent-2');
  assert.equal(opts.chatSessionId, 'agent-2');
  assert.equal(opts.jsonlPath, '/tmp/agent-2.jsonl');
});

// ── IP-based location lookup is opt-in (MEMDA_IP_LOCATION_LOOKUP). With it unset, a
// location-shaped message sends nothing to any geolocation service; with it set, the lookup
// behaves as before. fetch is stubbed: no real network.
const location = require('../location-inference');

const FLAG = 'MEMDA_IP_LOCATION_LOOKUP';
const GEO_HOSTS = ['ipinfo.io', 'ipwho.is', 'ipapi.co', 'api.ipwho.org'];

async function withLookupEnv(value, fn) {
  const saved = { flag: process.env[FLAG], url: process.env.MEMDA_IP_LOCATION_URL, fetch: globalThis.fetch };
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  delete process.env.MEMDA_IP_LOCATION_URL;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify({ city: 'Springfield', region: 'IL', country: 'US', loc: '39.78,-89.64' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  try {
    return await fn(requests);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.flag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = saved.flag;
    if (saved.url === undefined) delete process.env.MEMDA_IP_LOCATION_URL;
    else process.env.MEMDA_IP_LOCATION_URL = saved.url;
  }
}

function fakeBrain() {
  const stored = [];
  return { stored, getCurrentLocation: async () => null, setCurrentLocation: async (value) => { stored.push(value); } };
}

const REQ = { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '203.0.113.9' } };

test('with the option unset, "restaurants near me" sends no geolocation request', async () => {
  await withLookupEnv(undefined, async (requests) => {
    assert.equal(location.networkLocationLookupEnabled(), false);
    assert.equal(buildChatOptionsFromRequestBody({ session_id: 's' }, { req: REQ }).allowNetworkLocationInference, false);
    const brain = fakeBrain();
    const result = await location.ensureLocationForMessage(REQ, brain, 'restaurants near me', { log: false });
    assert.equal(result, null);
    assert.deepEqual(requests, []);
    assert.deepEqual(brain.stored, []);
  });
});

test('with the option set, the lookup runs as before', async () => {
  await withLookupEnv('1', async (requests) => {
    assert.equal(location.networkLocationLookupEnabled(), true);
    assert.equal(buildChatOptionsFromRequestBody({ session_id: 's' }, { req: REQ }).allowNetworkLocationInference, true);
    const brain = fakeBrain();
    const result = await location.ensureLocationForMessage(REQ, brain, 'restaurants near me', { log: false });
    assert.ok(result, 'a location summary is returned');
    assert.equal(requests.length, 1);
    assert.ok(GEO_HOSTS.some((host) => new URL(requests[0]).hostname === host), requests[0]);
    assert.equal(brain.stored.length, 1);
  });
});
