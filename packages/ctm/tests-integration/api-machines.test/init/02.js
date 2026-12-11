'use strict';
const S = require('../state');
const createFake = require('../parts/01-create-fake');
const test = require('node:test');
const assert = require('node:assert/strict');
const T0 = 1_700_000_000_000;
const COPY_KEY = 'sk-fixture-copy-key-do-not-log';



test('the route serves its cache and re-probes only on ?refresh=1, at most once per 60 s', async () => {
  let probes = 0;
  createFake.configure(createFake.createFakeDb(), {
    memdaClient: {
      requestJson: async () => ({
        status: 200,
        json: {
          providers: [{
            id: 'r1', type: 'deepseek', enabled: 1, has_credential: true, base_url: 'https://refresh.example.test/v1',
          }],
        },
      }),
    },
    probeLoginState: async () => ({ claude: { signedIn: false }, codex: { signedIn: false } }),
    delegateDefaults: async () => [],
    probe: async () => {
      probes += 1;
      return { reach: 'reachable', status: 200, connectMs: 1, probedAt: new Date(T0).toISOString() };
    },
  });

  await createFake.call('GET', '/api/models/availability');
  assert.equal(probes, 1);
  await createFake.call('GET', '/api/models/availability');
  assert.equal(probes, 1, 'a second read inside ORIGIN_TTL_MS is served from the box\'s own cache');

  const refreshed = await createFake.call('GET', '/api/models/availability?refresh=1');
  assert.equal(refreshed.res.status, 200);
  assert.equal(probes, 2, '?refresh=1 re-probes');
  await createFake.call('GET', '/api/models/availability?refresh=1');
  assert.equal(probes, 2, 'but not twice inside the 60 s window, however often the caller asks');
});

test('a box-local Memda that cannot be read is a 500, never a fabricated "nothing is reachable"', async () => {
  createFake.configure(createFake.createFakeDb(), {
    memdaClient: {
      requestJson: async () => {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:3457');
        error.code = 'ECONNREFUSED';
        throw error;
      },
    },
    probeLoginState: async () => ({ claude: { signedIn: false }, codex: { signedIn: false } }),
    delegateDefaults: async () => [],
    probe: async () => {
      throw new Error('an unreadable route table must not be probed at all');
    },
  });

  const { handled, res } = await createFake.call('GET', '/api/models/availability');
  assert.equal(handled, true);
  assert.equal(res.status, 500);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'availability_failed');
});

test('after one sweep the hub row carries the box\'s own models block (null until then)', async () => {
  const db = createFake.createFakeDb([{
    instanceId: 'box-models', displayName: 'box-a', url: 'http://127.0.0.1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0,
  }]);
  createFake.configure(db);

  // (a) never swept: the row says nothing about models rather than claiming the box reaches nothing.
  const never = await createFake.call('GET', '/api/machines');
  assert.equal(never.res.body.machines[0].models, null);

  // (b) one sweep over a box that answers: the DERIVED block lands on the row.
  const savedFetch = global.fetch;
  const availability = {
    ok: true,
    instanceId: 'box-models',
    checkedAt: new Date(T0).toISOString(),
    routes: [
      // usable = enabled && (keyed || ollama) && reachable.
      { id: 'live', type: 'deepseek', enabled: true, keyed: true, origin: 'https://api.deepseek.com', reach: 'reachable', status: 401, connectMs: 9, probedAt: new Date(T0).toISOString() },
      { id: 'corporate', type: 'openai', enabled: true, keyed: true, origin: 'https://gw.corp.test', reach: 'unreachable', status: null, connectMs: 3000, probedAt: new Date(T0).toISOString() },
      { id: 'keyless', type: 'moonshot', enabled: true, keyed: false, origin: 'https://api.moonshot.ai', reach: 'reachable', status: 401, connectMs: 8, probedAt: new Date(T0).toISOString() },
    ],
    delegateDefaults: [
      { agent: 'claude', lane: 'routed', routeId: 'live', model: 'deepseek-v4p1-flash', reach: 'reachable' },
    ],
    native: { claude: { signedIn: true }, codex: { signedIn: false } },
  };
  global.fetch = async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/models/availability') return { ok: true, status: 200, json: async () => availability };
    if (pathname === '/api/providers/login-state') {
      return { ok: true, status: 200, json: async () => ({ providers: { claude: { account: { signedIn: true } }, codex: { account: { signedIn: false } } } }) };
    }
    // The inventory read is a route this fixture box does not have: 404 = "no inventory".
    if (pathname === '/api/agent-skills/inventory') return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: 'box-models' } }) };
  };
  try {
    await S.registry.probeMachinesOnce({ fetchImpl: global.fetch }, { db, now: () => T0 });
  } finally {
    if (savedFetch === undefined) delete global.fetch; else global.fetch = savedFetch;
  }

  const swept = await createFake.call('GET', '/api/machines');
  const block = swept.res.body.machines[0].models;
  assert.equal(block.usable, 1, 'only the live, keyed, enabled route counts as usable');
  assert.deepEqual(block.unreachable, [{ id: 'corporate', type: 'openai', origin: 'https://gw.corp.test' }]);
  assert.deepEqual(block.delegate, [{ agent: 'claude', routeId: 'live', model: 'deepseek-v4p1-flash', reach: 'reachable' }]);
  assert.deepEqual(block.native, { claude: { signedIn: true }, codex: { signedIn: false } });
  assert.equal(block.checkedAt, new Date(T0).toISOString());
  assert.equal(swept.res.payload.includes('sk-'), false, 'the row carries verdicts, never key bytes');
});

test('both model-removal rows carry the reviewed tuples — the box one is a peer mutation', () => {
  // BOX row: the paired hub deletes THIS machine's own route rows. Same tuple as
  // POST /api/agent-skills/retire, and the peer-control flag is what makes the dialled leg possible.
  const boxRule = S.getHttpAuthRule('POST', '/api/models/remove');
  assert.ok(boxRule, 'POST /api/models/remove must have an auth rule (a missing rule is 403 auth_rule_missing)');
  assert.equal(boxRule.exact, true, 'an EXACT row — never the /^\\/api\\/models/ catch-all');
  assert.equal(boxRule.scope, 'admin');
  assert.equal(boxRule.mutation, true, 'it deletes rows on this machine');
  assert.equal(boxRule.stepUp, 'remote');
  assert.equal(boxRule.peerControl, true, 'the paired hub calls it with the peer bearer');
  const peer = S.authorize({ authenticated: true, isLoopback: false, scopes: ['peer-control'] }, boxRule, { enforceStepUp: true });
  assert.equal(peer.ok, true, 'a machine credential cannot run a passkey ceremony, so the peer bearer must reach it');
  const readOnly = S.authorize({ authenticated: true, isLoopback: true, scopes: ['read'] }, boxRule, { enforceStepUp: true });
  assert.equal(readOnly.code, 'insufficient_scope');

  // HUB row: a hub-local user act — admin, NOT loopbackOnly (the phone reaches a member through the
  // hub), and NOT peerControl. Step-up was retired 12-01, so the phone needs no ceremony.
  const hubRule = S.getHttpAuthRule('POST', '/api/machines/box-models/models/remove');
  assert.ok(hubRule, 'POST /api/machines/:id/models/remove must have an auth rule');
  assert.equal(hubRule.scope, 'admin');
  assert.equal(hubRule.mutation, true);
  assert.equal(hubRule.stepUp, 'remote');
  assert.notEqual(hubRule.peerControl, true, 'the peer bearer is for machine-to-machine calls, not this card action');
  assert.notEqual(hubRule.loopbackOnly, true, 'a phone may remove a route from a box');
  // The hub route is admin — a phone with the scope is admitted with no passkey ceremony
  // (step-up retired 12-01).
  const phone = S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: false }, hubRule, { enforceStepUp: true });
  assert.equal(phone.ok, true);
  assert.equal(S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: true }, hubRule, { enforceStepUp: true }).ok, true);
});

test('the hub dials the box once with the ids and relays its status/body verbatim', async () => {
  const db = createFake.modelsRow();
  const box = createFake.boxAnswer({ status: 200, body: { ok: true, removed: ['corporate', 'ollama-local'], missing: ['ghost'] } });
  const forgotten = [];
  const realForget = S.registry.forgetMachineModelRoutes;
  S.registry.forgetMachineModelRoutes = (instanceId, routeIds) => { forgotten.push([instanceId, routeIds]); };
  try {
    createFake.configure(db, { fetchImpl: box });
    const { handled, res } = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/remove',
      JSON.stringify({ routeIds: ['corporate', 'ollama-local', 'ghost'] })));
    assert.equal(handled, true, 'the hub route is registered');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, removed: ['corporate', 'ollama-local'], missing: ['ghost'] }, 'the box\'s body, byte for byte');

    assert.equal(box.calls.length, 1, 'exactly one dial — the box owns the deletes, the hub does not fan out');
    const dial = box.calls[0];
    assert.equal(dial.method, 'POST');
    assert.equal(dial.url, 'http://127.0.0.1:3556/api/models/remove', 'the box\'s own removal route');
    assert.deepEqual(JSON.parse(dial.body), { routeIds: ['corporate', 'ollama-local', 'ghost'] }, 'the ids travel unchanged');
    assert.match(String(dial.headers.Authorization || ''), /^Bearer /, 'the dial carries THIS hub\'s credential for that box');

    // The cache the Machines card reads is told what the box just deleted, in the same call.
    assert.deepEqual(forgotten, [['box-models', ['corporate', 'ollama-local']]], 'forgetMachineModelRoutes gets the instance id and the box\'s removed ids');
  } finally {
    S.registry.forgetMachineModelRoutes = realForget;
  }
});

test('a box error status is relayed as the box\'s own, and a silent box is a named 503', async () => {
  // A box that answers an error is relayed verbatim: the hub never re-codes a box's answer.
  const failing = createFake.boxAnswer({ status: 502, body: { ok: false, code: 'memda_unavailable' } });
  createFake.configure(createFake.modelsRow(), { fetchImpl: failing });
  const relayed = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/remove', JSON.stringify({ routeIds: ['a'] })));
  assert.equal(relayed.res.status, 502, 'the box\'s own status');
  assert.deepEqual(relayed.res.body, { ok: false, code: 'memda_unavailable' });

  // A box that never answers is the named 503 the rest of the machine forwards write.
  createFake.configure(createFake.modelsRow(), { fetchImpl: createFake.boxAnswer({ refuse: true }) });
  const down = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/remove', JSON.stringify({ routeIds: ['a'] })));
  assert.equal(down.res.status, 503);
  assert.equal(down.res.body.code, 'machine_unreachable');
  assert.equal(down.res.body.machine, 'box-models');
  assert.equal(down.res.body.machineName, 'models-box', 'the refusal NAMES the machine the user clicked');

  // A box that answers 2xx with nothing parseable is not a success either — a named 502, never a
  // 200 the client would read as "removed nothing".
  createFake.configure(createFake.modelsRow(), { fetchImpl: createFake.boxAnswer({ status: 200, body: null }) });
  const empty = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/remove', JSON.stringify({ routeIds: ['a'] })));
  assert.equal(empty.res.status, 502);
  assert.equal(empty.res.body.code, 'machine_unreachable');
});

test('a bad body is 400 and nothing is dialled; an unknown machine is 404 and a credential-less hub is 409', async () => {
  const box = createFake.boxAnswer({ status: 200, body: { ok: true, removed: ['a'], missing: [] } });
  createFake.configure(createFake.modelsRow(), { fetchImpl: box });
  for (const bad of ['{}', '{"routeIds":"a"}', '{"routeIds":[]}', '{"routeIds":["a",7]}', JSON.stringify({ routeIds: Array.from({ length: 65 }, (_, i) => `r-${i}`) })]) {
    const answer = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/remove', bad));
    assert.equal(answer.res.status, 400, bad);
    assert.equal(answer.res.body.code, 'invalid_request', bad);
    assert.equal(typeof answer.res.body.message, 'string', bad);
  }
  assert.equal(box.calls.length, 0, 'a malformed list never dials the box');

  // 404 first (the same answer the skills legs give), then the credential gate.
  const unknown = await createFake.withCredential(() => createFake.call('POST', '/api/machines/ghost/models/remove', JSON.stringify({ routeIds: ['a'] })));
  assert.equal(unknown.res.status, 404);
  assert.equal(unknown.res.body.error, 'machine_not_found');

  createFake.configure(createFake.modelsRow(), { fetchImpl: box });
  const noCredential = await createFake.call('POST', '/api/machines/box-models/models/remove', JSON.stringify({ routeIds: ['a'] }));
  assert.equal(noCredential.res.status, 409, 'no credential to dial WITH is a 409 the user can act on, not a 502');
  assert.equal(noCredential.res.body.error, 'agent_skill_no_credential');
  assert.equal(box.calls.length, 0, 'the credential gate runs BEFORE the dial');
});

test('the BOX route removes through its own Memda, and a broken Memda is 502 memda_unavailable', async () => {
  const providers = [
    { id: 'corporate', type: 'openai', enabled: 1, has_credential: true, api_key_encrypted: 'sk-BOX-fixture-key', base_url: 'https://gw.corp.test/v1' },
  ];
  const calls = [];
  createFake.configure(createFake.createFakeDb(), {
    memdaClient: {
      requestJson: async (pathname, options = {}) => {
        calls.push({ method: String((options && options.method) || 'GET'), pathname });
        if (String((options && options.method) || 'GET') === 'DELETE') return { status: 200, json: { ok: true } };
        return { status: 200, json: { providers } };
      },
    },
  });
  const removed = await createFake.call('POST', '/api/models/remove', JSON.stringify({ routeIds: ['corporate', 'ghost'] }));
  assert.equal(removed.res.status, 200);
  assert.deepEqual(removed.res.body, { ok: true, removed: ['corporate'], missing: ['ghost'] }, 'an id the box does not have is missing, never deleted');
  assert.deepEqual(calls, [
    { method: 'GET', pathname: '/api/models/providers' },
    { method: 'DELETE', pathname: '/api/models/providers/corporate' },
  ]);
  assert.equal(removed.res.payload.includes('sk-BOX-fixture-key'), false, 'no key bytes in the removal answer');

  // A Memda that cannot be read, or that refuses the delete, is one named 502.
  createFake.configure(createFake.createFakeDb(), { memdaClient: { requestJson: async () => ({ status: 500, json: {} }) } });
  const broken = await createFake.call('POST', '/api/models/remove', JSON.stringify({ routeIds: ['corporate'] }));
  assert.equal(broken.res.status, 502);
  assert.equal(broken.res.body.code, 'memda_unavailable');

  // A malformed list is the module's own 400 (a junk `routeIds` never reaches Memda).
  const junk = await createFake.call('POST', '/api/models/remove', JSON.stringify({ routeIds: 'corporate' }));
  assert.equal(junk.res.status, 400);
  assert.equal(junk.res.body.code, 'invalid_request');
});

// ---------------------------------------------------------------------------------------------
// "Use on <box>".
//
//   HUB  GET  /api/machines/:instanceId/models/copyable -> the hub's rows this box lacks
//   HUB  POST /api/machines/:instanceId/models/copy     -> read ONE row (key included) over
//                                                           loopback, hand it to the box, relay
//   BOX  POST /api/models/import                        -> validate the row, write it locally
//
// The fake key below is obviously fake and is asserted NEVER to appear in a response body, in a
// relayed box answer, or in a log line: the in-memory request to the box is its only carrier.
// ---------------------------------------------------------------------------------------------


S.COPY_HUB_ROW = {
  id: 'corporate-gw',
  name: 'Corporate gateway',
  type: 'openai',
  base_url: 'https://gw.corp.test/v1',
  auth_method: 'api_key',
  api_key: COPY_KEY,
  enabled: true,
  max_output_tokens: 8192,
  reasoning_field: 'reasoning_effort',
  reasoning_effort_default: 'medium',
};

test('the "Use on <box>" rows carry the reviewed tuples', () => {
  const hubCopy = S.getHttpAuthRule('POST', '/api/machines/box-models/models/copy');
  assert.ok(hubCopy, 'POST /api/machines/:id/models/copy must have an auth rule');
  assert.equal(hubCopy.scope, 'admin');
  assert.equal(hubCopy.mutation, true);
  assert.equal(hubCopy.stepUp, 'remote', 'the positional tuple is unchanged (step-up retired 12-01)');
  assert.notEqual(hubCopy.peerControl, true, 'the peer bearer is for machine-to-machine calls, not this card action');
  assert.equal(S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: false }, hubCopy, { enforceStepUp: true }).ok, true, 'a remote admin with the scope is admitted with no ceremony');

  const copyable = S.getHttpAuthRule('GET', '/api/machines/box-models/models/copyable');
  assert.ok(copyable, 'GET /api/machines/:id/models/copyable must have an auth rule');
  assert.equal(copyable.scope, 'admin');
  assert.equal(copyable.mutation, false, 'the list writes nothing on either machine');
  assert.equal(copyable.stepUp, 'never');
  assert.notEqual(copyable.peerControl, true);

  const boxImport = S.getHttpAuthRule('POST', '/api/models/import');
  assert.ok(boxImport, 'POST /api/models/import must have an auth rule');
  assert.equal(boxImport.exact, true, 'an EXACT row — never the /^\\/api\\/models/ catch-all');
  assert.equal(boxImport.scope, 'admin');
  assert.equal(boxImport.mutation, true);
  assert.equal(boxImport.stepUp, 'remote');
  assert.equal(boxImport.peerControl, true, 'the paired hub calls it with the peer bearer');
  assert.equal(S.authorize({ authenticated: true, isLoopback: false, scopes: ['peer-control'] }, boxImport, { enforceStepUp: true }).ok, true);
});

test('copyable lists the hub rows this box lacks — dropping its own, disabled, and out-of-reach origins', async () => {
  const db = createFake.modelsRow();
  await createFake.sweepBox(db, 'box-models', createFake.boxAvailability([
    createFake.boxRoute('already-there'),
    createFake.boxRoute('corp-a', { origin: 'https://gw.corp.test', reach: 'unreachable' }),
    createFake.boxRoute('local-ollama', { type: 'ollama', origin: 'http://127.0.0.1:11434', reach: 'no_server' }),
    createFake.boxRoute('unprobed-origin', { origin: 'https://other.corp.test', reach: 'unknown' }),
  ]));
  const memdaClient = createFake.hubMemdaStub({
    providers: [
      { id: 'already-there', name: 'On the box', type: 'openai', base_url: 'https://gw.corp.test/v1', enabled: 1, has_credential: true },
      { id: 'live-route', name: 'Live', type: 'deepseek', base_url: null, enabled: 1, has_credential: true, model: 'deepseek-v4p1-flash' },
      { id: 'off-route', name: 'Disabled', type: 'openai', base_url: 'https://idle.test/v1', enabled: 0, has_credential: true },
      { id: 'corp-route', name: 'Corporate', type: 'openai', base_url: 'https://gw.corp.test/v2', enabled: 1, has_credential: true },
      { id: 'ollama-route', name: 'Local', type: 'ollama', base_url: null, enabled: 1, has_credential: false },
    ],
  });
  createFake.configure(db, { memdaClient });
  const { handled, res } = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-models/models/copyable'));
  assert.equal(handled, true, 'the hub route is registered');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    ok: true,
    routes: [
      // 'already-there' is on the box; 'off-route' is disabled; 'corp-route' shares the unreachable
      // origin; 'ollama-route' resolves to the origin the box answered `no_server` for.
      { id: 'live-route', type: 'deepseek', name: 'Live', origin: 'https://api.deepseek.com', model: 'deepseek-v4p1-flash' },
    ],
  });
  assert.deepEqual(memdaClient.calls.map((entry) => entry.pathname), ['/api/models/providers'], 'the list reads the hub\'s own rows, once');
  assert.equal(res.payload.includes(COPY_KEY), false, 'and never a key');
});

test('copyable is empty for a box the hub has never read, and 404/409 come first', async () => {
  const db = createFake.modelsRow();
  createFake.configure(db, { memdaClient: createFake.hubMemdaStub({ providers: [{ id: 'r', name: 'R', type: 'openai', base_url: null, enabled: 1 }] }) });
  const never = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-models/models/copyable'));
  assert.deepEqual(never.res.body, { ok: true, routes: [] }, 'no block: the hub cannot qualify a list, so it offers none');

  const unknown = await createFake.withCredential(() => createFake.call('GET', '/api/machines/ghost/models/copyable'));
  assert.equal(unknown.res.status, 404);
  assert.equal(unknown.res.body.error, 'machine_not_found');

  createFake.configure(db, { memdaClient: createFake.hubMemdaStub() });
  const noCredential = await createFake.call('GET', '/api/machines/box-models/models/copyable');
  assert.equal(noCredential.res.status, 409, 'no credential to dial with is a 409, not an empty list');
  assert.equal(noCredential.res.body.error, 'agent_skill_no_credential');
});

test('copy reads ONE hub row (key included) over loopback and hands it to the box — nothing else crosses', async () => {
  const db = createFake.modelsRow();
  await createFake.sweepBox(db, 'box-models', createFake.boxAvailability([createFake.boxRoute('unprobed-origin', { origin: 'https://gw.corp.test', reach: 'reachable' })]));
  const memdaClient = createFake.hubMemdaStub({
    providers: [{ id: 'corporate-gw', name: 'Corporate gateway', type: 'openai', base_url: 'https://gw.corp.test/v1', enabled: 1, has_credential: true }],
  });
  const box = createFake.boxAnswer({ status: 200, body: { ok: true, routeId: 'corporate-gw' } });
  createFake.configure(db, { memdaClient, fetchImpl: box });
  const marked = [];
  const realMark = S.registry.markMachineModelsStale;
  S.registry.markMachineModelsStale = (instanceId) => { marked.push(instanceId); };
  const logged = [];
  const realLog = console.log;
  const realErr = console.error;
  console.log = (...args) => logged.push(args.map(String).join(' '));
  console.error = (...args) => logged.push(args.map(String).join(' '));
  try {
    const { handled, res } = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy',
      JSON.stringify({ routeId: 'corporate-gw', expectOrigin: 'https://gw.corp.test' })));
    assert.equal(handled, true, 'the hub route is registered');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, routeId: 'corporate-gw' }, 'the box\'s own answer, verbatim — never a key');
    assert.equal(res.payload.includes(COPY_KEY), false, 'no key bytes in the hub response');

    // The row the BOX received: the same id/type/base_url/auth_method, and the key.
    assert.equal(box.calls.length, 1, 'exactly one dial');
    assert.equal(box.calls[0].url, 'http://127.0.0.1:3556/api/models/import', 'the box\'s own import route');
    assert.match(String(box.calls[0].headers.Authorization || ''), /^Bearer /, 'the dial carries THIS hub\'s credential for that box');
    const sent = JSON.parse(box.calls[0].body);
    assert.deepEqual(sent.row, {
      id: 'corporate-gw', name: 'Corporate gateway', type: 'openai', base_url: 'https://gw.corp.test/v1',
      auth_method: 'api_key', api_key: COPY_KEY, enabled: true, max_output_tokens: 8192,
      reasoning_field: 'reasoning_effort', reasoning_effort_default: 'medium',
    });
    // The credential came from the loopback export leaf, once.
    assert.equal(memdaClient.exports().length, 1);
    assert.equal(memdaClient.exports()[0].pathname, '/api/memda/internal/provider-export?id=corporate-gw');
    assert.equal(memdaClient.exports()[0].method, 'GET');
    // No log line, on either side of the dial, ever carries the key.
    assert.equal(logged.join('\n').includes(COPY_KEY), false, 'the key never reaches a log line');
    assert.deepEqual(marked, ['box-models'], 'the box has one more row: the next tick re-reads it');
  } finally {
    console.log = realLog;
    console.error = realErr;
    S.registry.markMachineModelsStale = realMark;
  }
});

test('a route the box cannot recreate (non-default auth method) is neither offered nor copied — and nothing is dialled', async () => {
  const db = createFake.modelsRow();
  await createFake.sweepBox(db, 'box-models', createFake.boxAvailability([createFake.boxRoute('other', { origin: 'https://gw.corp.test', reach: 'reachable' })]));
  const providers = [
    { id: 'oauth-route', name: 'OAuth route', type: 'openai', base_url: 'https://gw.corp.test/v1', enabled: 1, auth_method: 'oauth' },
    { id: 'plain-route', name: 'Plain route', type: 'openai', base_url: 'https://gw.corp.test/v1', enabled: 1, auth_method: 'api_key' },
  ];
  const memdaClient = createFake.hubMemdaStub({ providers, exportRow: { ...S.COPY_HUB_ROW, id: 'oauth-route', auth_method: 'oauth' } });
  const box = createFake.boxAnswer({ status: 200, body: { ok: true, routeId: 'oauth-route' } });
  createFake.configure(db, { memdaClient, fetchImpl: box });

  const listed = await createFake.withCredential(() => createFake.call('GET', '/api/machines/box-models/models/copyable'));
  assert.deepEqual(listed.res.body.routes.map((route) => route.id), ['plain-route'], 'only a route the box can recreate is offered');

  const copied = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy',
    JSON.stringify({ routeId: 'oauth-route', expectOrigin: 'https://gw.corp.test' })));
  assert.equal(copied.res.status, 409);
  assert.equal(copied.res.body.code, 'auth_method_not_supported');
  assert.equal(box.calls.length, 0, 'the box never sees the credential of a route it could not recreate');
  assert.equal(copied.res.payload.includes(COPY_KEY), false);
});

test('a route whose origin the box reports unreachable is refused BEFORE anything is read or dialled', async () => {
  const db = createFake.modelsRow();
  await createFake.sweepBox(db, 'box-models', createFake.boxAvailability([
    createFake.boxRoute('corp-existing', { origin: 'https://gw.corp.test', reach: 'unreachable' }),
  ]));
  const memdaClient = createFake.hubMemdaStub({
    providers: [{ id: 'corporate-gw', name: 'Corporate gateway', type: 'openai', base_url: 'https://gw.corp.test/v1', enabled: 1, has_credential: true }],
  });
  const box = createFake.boxAnswer({ status: 200, body: { ok: true, routeId: 'corporate-gw' } });
  createFake.configure(db, { memdaClient, fetchImpl: box });

  const refused = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy',
    JSON.stringify({ routeId: 'corporate-gw', expectOrigin: 'https://gw.corp.test' })));
  assert.equal(refused.res.status, 409);
  assert.deepEqual(refused.res.body, { ok: false, code: 'route_unreachable_on_machine' });
  assert.equal(box.calls.length, 0, 'NOTHING is dialled — the box never sees the credential');
  assert.deepEqual(memdaClient.exports(), [], 'and the export leaf is never read, so no key is even loaded');
  assert.equal(refused.res.payload.includes(COPY_KEY), false);

  // A box that has NOT probed that origin (reach 'unknown') is a different case: the copy proceeds.
  await createFake.sweepBox(db, 'box-models', createFake.boxAvailability([createFake.boxRoute('corp-existing', { origin: 'https://gw.corp.test', reach: 'unknown' })]));
  const allowed = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy',
    JSON.stringify({ routeId: 'corporate-gw', expectOrigin: 'https://gw.corp.test' })));
  assert.equal(allowed.res.status, 200, 'an unprobed origin is not a refusal');
  assert.equal(box.calls.length, 1);
});

test('copy validates its body, refuses a stale origin, and 404s an unknown route or machine', async () => {
  const db = createFake.modelsRow();
  await createFake.sweepBox(db, 'box-models', createFake.boxAvailability([createFake.boxRoute('live', { origin: 'https://api.deepseek.com' })]));
  const memdaClient = createFake.hubMemdaStub({
    providers: [{ id: 'corporate-gw', name: 'Corporate gateway', type: 'openai', base_url: 'https://gw.corp.test/v1', enabled: 1, has_credential: true }],
  });
  const box = createFake.boxAnswer({ status: 200, body: { ok: true, routeId: 'corporate-gw' } });
  createFake.configure(db, { memdaClient, fetchImpl: box });

  for (const bad of ['{}', '{"routeId":"corporate-gw"}', '{"expectOrigin":"https://gw.corp.test"}', '{"routeId":7,"expectOrigin":"x"}', '{"routeId":"a","expectOrigin":"b","routeIds":[]}']) {
    const answer = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy', bad));
    assert.equal(answer.res.status, 400, bad);
    assert.equal(answer.res.body.code, 'invalid_request', bad);
  }
  assert.equal(box.calls.length, 0, 'a malformed body never dials');
  assert.deepEqual(memdaClient.exports(), [], 'and never reads a key');

  const changed = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy',
    JSON.stringify({ routeId: 'corporate-gw', expectOrigin: 'https://somewhere.else.test' })));
  assert.equal(changed.res.status, 409);
  assert.deepEqual(changed.res.body, { ok: false, code: 'origin_changed' });
  assert.equal(box.calls.length, 0, 'the row moved under the client: nothing is dialled');

  const unknownRoute = await createFake.withCredential(() => createFake.call('POST', '/api/machines/box-models/models/copy',
    JSON.stringify({ routeId: 'ghost', expectOrigin: 'https://gw.corp.test' })));
  assert.equal(unknownRoute.res.status, 404);
  assert.deepEqual(unknownRoute.res.body, { ok: false, code: 'route_not_found' });

  const unknownMachine = await createFake.withCredential(() => createFake.call('POST', '/api/machines/ghost/models/copy',
    JSON.stringify({ routeId: 'corporate-gw', expectOrigin: 'https://gw.corp.test' })));
  assert.equal(unknownMachine.res.status, 404);
  assert.equal(unknownMachine.res.body.error, 'machine_not_found');

  createFake.configure(db, { memdaClient, fetchImpl: box });
  const noCredential = await createFake.call('POST', '/api/machines/box-models/models/copy',
    JSON.stringify({ routeId: 'corporate-gw', expectOrigin: 'https://gw.corp.test' }));
  assert.equal(noCredential.res.status, 409);
  assert.equal(noCredential.res.body.error, 'agent_skill_no_credential');
  assert.equal(box.calls.length, 0, 'the credential gate runs BEFORE the dial');
});

test('the BOX import route writes through its own Memda and answers { ok, routeId } only', async () => {
  const writes = [];
  createFake.configure(createFake.createFakeDb(), {
    memdaClient: {
      requestJson: async (pathname, options = {}) => {
        writes.push({ pathname, method: String((options && options.method) || 'GET'), body: (options && options.body) || null });
        return { status: 200, json: { ok: true, id: S.COPY_HUB_ROW.id } };
      },
    },
  });
  const row = {
    id: 'corporate-gw', name: 'Corporate gateway', type: 'openai', base_url: 'https://gw.corp.test/v1',
    auth_method: 'api_key', api_key: COPY_KEY, enabled: true,
  };
  const imported = await createFake.call('POST', '/api/models/import', JSON.stringify({ row }));
  assert.equal(imported.res.status, 200);
  assert.deepEqual(imported.res.body, { ok: true, routeId: 'corporate-gw' }, 'never the row, never the key');
  assert.equal(imported.res.payload.includes(COPY_KEY), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].pathname, '/api/models/providers', 'the box\'s own raw upsert');
  assert.equal(writes[0].method, 'POST');
  assert.equal(writes[0].body.apiKeyEncrypted, COPY_KEY, 'the key crosses exactly once, to loopback Memda');

  // An unknown key is a 400 — never a silent drop, and never a write.
  const unknownKey = await createFake.call('POST', '/api/models/import', JSON.stringify({ row: { ...row, custom_headers: { a: 'b' } } }));
  assert.equal(unknownKey.res.status, 400);
  assert.equal(unknownKey.res.body.code, 'invalid_request');
  assert.equal(writes.length, 1);

  // No row at all, and a Memda that refuses, are both typed.
  const missing = await createFake.call('POST', '/api/models/import', JSON.stringify({}));
  assert.equal(missing.res.status, 400);
  assert.equal(missing.res.body.code, 'invalid_request');
  createFake.configure(createFake.createFakeDb(), { memdaClient: { requestJson: async () => ({ status: 500, json: {} }) } });
  const broken = await createFake.call('POST', '/api/models/import', JSON.stringify({ row }));
  assert.equal(broken.res.status, 502);
  assert.equal(broken.res.body.code, 'memda_unavailable');
  assert.equal(broken.res.payload.includes(COPY_KEY), false);
});
// ---------------------------------------------------------------------------------------------
// The cloud-box add
// over SSH — `POST /api/machines/ssh-add` (route), lib/cloud-add.js, lib/ssh-agent-socket.js and
// lib/installer-pack.js.
//
// Every exec runs through ONE injected seam — the launcher (`execFile`, brokered in production) for
// ssh-keyscan/ssh-keygen/ssh-add/npm/relay-ops AND for the ssh session itself — so no test, here or in
// production code, ever ssh/keyscan a real host. The pairing core is a stub here (a real second CTM
// child is far too heavy for this suite): the module's DEFAULT core reuses
// `handleMachinesPair` verbatim through a synthesized `{ pairingString }` request, which is covered by
// the pair suite; this file pins the ROUTE, the host-key gate, the framed stdin Buffer and the
// argv/stdin secret rule.
// ---------------------------------------------------------------------------------------------

const cloudAdd = require('../../../lib/cloud-add');
const sshAgentSocket = require('../../../lib/ssh-agent-socket');
const installerPack = require('../../../lib/installer-pack');
const realFs = require('node:fs');
const nodeCrypto = require('node:crypto');
const path = require('node:path');
const { projectDirs, NAME_TO_PROJECT } = require('../../../../../tools/lib-repo-layout');
// C: the box's pairing string is built with the SAME encoder the box uses, so the relay-origin
// candidates the CAA slug is taken from are the real shape, not a hand-rolled JSON blob.
const { encodePairingString } = require('../../../lib/machine-pairing');

// The repo root, and the installer project's directory, come from the tree's own layout resolver —
// never a literal spelling of either (tools/layout-literal-lint.js: the oss export renames
// packages/installer/ to packages/installer/).
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const CREATE_MEMDA_DIR = projectDirs(REPO_ROOT)[NAME_TO_PROJECT.get('@memda/installer')];

test.afterEach(() => cloudAdd._resetForTests());

/** A fake execFile (the ONE launcher seam): dispatches by command; every call is recorded. The ssh
 * session reaches it too — `options.input` is the framed stdin Buffer, and the canned stdout lines are
 * handed back on the callback exactly as the broker would. */
function makeFakeExec(handlers, calls) {
  return (cmd, args, options, cb) => {
    calls.push({ cmd, args, options });
    const handler = handlers[cmd];
    if (!handler) return cb(Object.assign(new Error(`unexpected exec: ${cmd}`), { code: 1 }), '', '');
    const result = handler(args, options) || {};
    if (result.error) return cb(Object.assign(new Error('failed'), result.error), result.stdout || '', result.stderr || '');
    return cb(null, result.stdout || '', result.stderr || '');
  };
}

/**
 * A promises-shaped fs whose stat can report a synthetic unix socket, delegating everything else to
 * the real promises API (the module's fs seam is promises-shaped: nothing blocks the main thread).
 *
 * `options.only` is a path -> `{ uid }` map that CLOSES the fs for stat: every path outside the
 * synthetic socket map and outside `only` answers ENOENT. A test that must prove "no ssh-agent is
 * reachable here" passes it, so a live agent on the machine running the suite cannot change the verdict.
 */
function makeFakeFs(sockets, { only = null } = {}) {
  return {
    ...realFs.promises,
    async stat(p, ...rest) {
      if (Object.prototype.hasOwnProperty.call(sockets, p)) {
        return { isSocket: () => sockets[p].isSocket, uid: sockets[p].uid, mode: 0o140777 };
      }
      if (only) {
        if (Object.prototype.hasOwnProperty.call(only, p)) {
          return { isSocket: () => false, uid: only[p].uid, mode: 0o040755 };
        }
        const missing = new Error(`ENOENT: no such file or directory, stat '${p}'`);
        missing.code = 'ENOENT';
        throw missing; // expected: this test's fs holds no agent — the module must see absence
      }
      return realFs.promises.stat(p, ...rest);
    },
  };
}

/**
 * A deterministic FIXTURE bootstrap script written into the test's OWN tmp data dir, and its path.
 *
 * The ssh-add flow reads the bootstrap by PATH (lib/cloud-add.js `bootstrapScriptPath`, whose default
 * is `<repoRoot>/create-memda/bin/bootstrap-node.sh`) and frames its bytes onto ssh stdin. The REAL
 * tools script is not a safe fixture source: the OSS export renames `packages/installer/` to
 * `packages/installer/` and excludes its `bin/` (the export routing registry), so reading the real path
 * makes the ssh-add cases fail ENOENT / `bootstrap_script_missing` in the export layout. Every test
 * here therefore points the route at this fixture (same file the route reads) instead.
 */
const FIXTURE_BOOTSTRAP_BYTES = Buffer.from(
  '#!/bin/sh\n'
  + '# fixture bootstrap-node.sh — deterministic bytes for api-machines.test/init/02.js\n'
  + 'echo "fixture bootstrap"\n',
);

function writeFixtureBootstrap(dataDir) {
  const dir = path.join(dataDir, 'fixture-bin');
  realFs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'bootstrap-node.sh');
  realFs.writeFileSync(scriptPath, FIXTURE_BOOTSTRAP_BYTES);
  return scriptPath;
}

test('(parsing): a target must be exactly `user@host[:port]` — an option-shaped one is refused', () => {
  assert.deepEqual(cloudAdd.parseTarget('ubuntu@box.example'), { user: 'ubuntu', host: 'box.example', port: 22, target: 'ubuntu@box.example', hostArg: 'ubuntu@box.example' });
  assert.equal(cloudAdd.parseTarget('ubuntu@box.example:2222').port, 2222);
  // B: a bracketed IPv6 literal travels UNBRACKETED into ssh-keyscan and `user@host` — ssh does not
  // strip brackets in that form (`[host]:port` survives only as the known_hosts key).
  assert.deepEqual(cloudAdd.parseTarget('ubuntu@[2001:db8::1]:2222'),
    { user: 'ubuntu', host: '2001:db8::1', port: 2222, target: 'ubuntu@[2001:db8::1]:2222', hostArg: 'ubuntu@2001:db8::1' });
  assert.deepEqual(cloudAdd.parseTarget('ubuntu@[2001:db8::1]'),
    { user: 'ubuntu', host: '2001:db8::1', port: 22, target: 'ubuntu@[2001:db8::1]', hostArg: 'ubuntu@2001:db8::1' });
  // Every refusal path: an option-shaped target, no user, no host, a bad port, a non-string, and (B)
  // a host or user whose FIRST character cannot start an address / a login.
  for (const bad of [
    '-oProxyCommand=touch /tmp/x', 'box.example', 'ubuntu@', '@box.example', 'ubuntu@box:0', 'ubuntu@box:99999',
    'ubuntu@box:abc', 42, '', '  ',
    'u@-oFoo', 'u@-oProxyCommand=ssh x', 'u@.x', '-u@host', '.u@host', 'u@-', 'u@.', 'u@[not-an-ip]',
  ]) {
    assert.equal(cloudAdd.parseTarget(bad), null, `parseTarget(${JSON.stringify(bad)})`);
  }
});

test('resolveAgentSocket: the explicit Settings socket wins, then env, and a non-qualifying one is skipped', async () => {
  const tmp = realFs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ctm-agent-'));
  const ownerUid = realFs.statSync(tmp).uid;
  const settingsPath = path.join(tmp, 'settings.json');
  realFs.writeFileSync(settingsPath, JSON.stringify({ machines: { sshAgentSocket: '/run/explicit.sock' } }));

  const sshAddCalls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ stdout: '' }) }, sshAddCalls);
  const fs = makeFakeFs({
    '/run/explicit.sock': { isSocket: true, uid: ownerUid },
    '/run/env.sock': { isSocket: true, uid: ownerUid },
  });

  const settingsFirst = await sshAgentSocket.resolveAgentSocket({
    env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsPath, fs, execFile, dataDir: tmp,
  });
  assert.deepEqual(settingsFirst, { socket: '/run/explicit.sock', source: 'settings' }, 'the explicit Settings value wins over env');
  assert.equal(sshAddCalls.filter((call) => call.cmd === 'ssh-add').length, 1, 'only the winner is probed with ssh-add');

  // A settings value that is not a live socket is skipped; env is then the qualifier.
  const fsNoSettings = makeFakeFs({ '/run/env.sock': { isSocket: true, uid: ownerUid } });
  const envSecond = await sshAgentSocket.resolveAgentSocket({
    env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsPath, fs: fsNoSettings, execFile, dataDir: tmp,
  });
  assert.deepEqual(envSecond, { socket: '/run/env.sock', source: 'env' });

  // A socket NOT owned by the CTM user never qualifies, and the refusal names everything tried.
  const fsOtherUid = makeFakeFs({ '/run/env.sock': { isSocket: true, uid: ownerUid + 1 } });
  const refused = await sshAgentSocket.resolveAgentSocket({
    env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsPath: '', fs: fsOtherUid, execFile, dataDir: tmp,
  });
  assert.equal(refused.socket, null);
  assert.deepEqual(refused.tried, ['/run/env.sock']);

  // ssh-add exiting non-zero (e.g. 2) disqualifies a socket that IS owned and a real socket.
  const execRefuses = makeFakeExec({ 'ssh-add': () => ({ error: { code: 2 } }) }, []);
  const agentRefused = await sshAgentSocket.resolveAgentSocket({
    env: { SSH_AUTH_SOCK: '/run/env.sock' }, platform: 'linux', settingsPath: '', fs, execFile: execRefuses, dataDir: tmp,
  });
  assert.equal(agentRefused.socket, null);
  realFs.rmSync(tmp, { recursive: true, force: true });
});

test('resolveAgentSocket: `ssh-add -l` exiting 1 (reachable, no keys) still qualifies; nothing reads a key file', async () => {
  const tmp = realFs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ctm-agent-'));
  const ownerUid = realFs.statSync(tmp).uid;
  const fs = makeFakeFs({ '/run/agent.sock': { isSocket: true, uid: ownerUid } });
  const calls = [];
  const execFile = makeFakeExec({ 'ssh-add': () => ({ error: { code: 1 } }) }, calls);
  const resolved = await sshAgentSocket.resolveAgentSocket({ env: { SSH_AUTH_SOCK: '/run/agent.sock' }, platform: 'linux', settingsPath: '', fs, execFile, dataDir: tmp });
  assert.deepEqual(resolved, { socket: '/run/agent.sock', source: 'env' });
  assert.deepEqual(calls.find((call) => call.cmd === 'ssh-add').args, ['-l'], 'only `ssh-add -l` runs — identities are listed, never read');
  realFs.rmSync(tmp, { recursive: true, force: true });
});

test('ensureInstallerPack: the pack is built once and cached; a checkout-less hub falls back to npm', async () => {
  const tmp = realFs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ctm-pack-'));
  const dataDir = path.join(tmp, 'data');
  const repoRoot = path.join(tmp, 'repo');
  realFs.mkdirSync(path.join(repoRoot, CREATE_MEMDA_DIR), { recursive: true });
  realFs.writeFileSync(path.join(repoRoot, CREATE_MEMDA_DIR, 'package.json'), JSON.stringify({ version: '9.9.9' }));

  const tarball = Buffer.from('FAKE-CREATE-MEMDA-TARBALL-BYTES');
  const calls = [];
  const execFile = makeFakeExec({
    [process.execPath]: () => ({ stdout: '' }),
    npm: (args) => {
      const dest = args[args.indexOf('--pack-destination') + 1];
      realFs.writeFileSync(path.join(dest, 'create-memda-9.9.9.tgz'), tarball);
      return { stdout: JSON.stringify([{ filename: 'create-memda-9.9.9.tgz' }]) };
    },
  }, calls);

  const first = await installerPack.ensureInstallerPack({ repoRoot, dataDir, version: '9.9.9', gitSha: 'deadbeefcafe1234', execFile });
  assert.equal(first.sha256, nodeCrypto.createHash('sha256').update(tarball).digest('hex'));
  assert.equal(first.bytes, tarball.length);
  assert.equal(first.version, '9.9.9');
  assert.equal(realFs.existsSync(first.path), true, 'the pack is cached under <dataDir>/installer-cache');

  const callsAfterFirst = calls.length;
  const second = await installerPack.ensureInstallerPack({ repoRoot, dataDir, version: '9.9.9', gitSha: 'deadbeefcafe1234', execFile });
  assert.equal(second.cached, true, 'a second call is a cache hit');
  assert.equal(calls.length, callsAfterFirst, 'a cache hit rebuilds NOTHING');

  // No checkout: the npm fallback, with an injected registry probe.
  const bareRoot = path.join(tmp, 'bare');
  realFs.mkdirSync(bareRoot, { recursive: true });
  const fallback = await installerPack.ensureInstallerPack({ repoRoot: bareRoot, dataDir, version: '9.9.9', gitSha: 'x', execFile });
  assert.deepEqual(fallback, { fallback: 'npm', version: '9.9.9' });
  const viewCalls = [];
  const published = await installerPack.checkPublishedVersion({ version: '9.9.9', execFile: makeFakeExec({ npm: () => ({ stdout: '9.9.9\n' }) }, viewCalls) });
  assert.equal(published, true);
  assert.deepEqual(viewCalls[0].args, ['view', 'create-memda@9.9.9', 'version']);
  const unpublished = await installerPack.checkPublishedVersion({ version: '0.0.0', execFile: makeFakeExec({ npm: () => ({ error: { code: 1 } }) }, []) });
  assert.equal(unpublished, false);
  realFs.rmSync(tmp, { recursive: true, force: true });
});

test('the ssh-add auth row is admin, never loopbackOnly, never peerControl', () => {
  const rule = S.getHttpAuthRule('POST', '/api/machines/ssh-add');
  assert.ok(rule, 'POST /api/machines/ssh-add must have an auth rule (a missing rule is 403 auth_rule_missing)');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'remote', 'the positional tuple is unchanged (step-up retired 12-01)');
  assert.notEqual(rule.loopbackOnly, true, 'a phone may add a cloud box (phone parity)');
  assert.notEqual(rule.peerControl, true, 'the peer bearer is for machine-to-machine calls, not this card action');
  assert.equal(S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: false }, rule, { enforceStepUp: true }).ok, true, 'a remote admin is admitted with no ceremony');
  assert.equal(S.authorize({ authenticated: true, isLoopback: false, scopes: ['admin'], stepUpFresh: true }, rule, { enforceStepUp: true }).ok, true);
});

test('an unknown host key is 409 with the fingerprint, and the ssh session NEVER launches', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-5c-data');
  createFake.configure(createFake.createFakeDb(), { dataDir });

  const execCalls = [];
  const execFile = makeFakeExec({
    'ssh-keyscan': () => ({ stdout: 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX\n' }),
    'ssh-keygen': () => ({ stdout: '256 SHA256:Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg box.test (ED25519)\n' }),
  }, execCalls);
  cloudAdd.configure({
    fs: makeFakeFs({}),
    execFile,
    knownHostsPath: path.join(dataDir, 'ssh', 'known_hosts'),
    repoRoot: REPO_ROOT,
  });

  const { handled, res } = await createFake.call('POST', '/api/machines/ssh-add',
    JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-5c' }));
  assert.equal(handled, true, 'the ssh-add route is registered');
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'ssh_host_key_unknown');
  assert.equal(res.body.fingerprint, 'SHA256:Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg');
  assert.equal(res.body.keyType, 'ed25519', 'A: the 409 names the key type the fingerprint belongs to');
  assert.equal(execCalls.some((call) => call.cmd === 'ssh'), false,
    'the ONE ssh session is never launched until the host key is confirmed');
});

test('a host answering with several key types pins ONLY the confirmed key, and the 409 prefers ed25519', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-multikey-data');
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const knownHosts = path.join(dataDir, 'ssh', 'known_hosts');

  // The host answers with BOTH types — rsa FIRST, so a "first line wins" implementation would be
  // caught, and an on-path attacker relaying the rsa probe cannot get that key trusted.
  const rsaLine = 'box.test ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQ';
  const edLine = 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX';
  // ssh-keygen's SHA256 fingerprint of ONE key line — the fake derives it from the file the module
  // wrote, so a per-line spool is provable: the module must never fingerprint two lines at once.
  const fpOf = (line) => `SHA256:${nodeCrypto.createHash('sha256').update(line).digest('base64').replace(/=+$/, '')}`;
  const seenFiles = [];
  const execCalls = [];
  const execFile = makeFakeExec({
    'ssh-keyscan': () => ({ stdout: `${rsaLine}\n${edLine}\n` }),
    'ssh-keygen': (args) => {
      const text = realFs.readFileSync(args[1], 'utf8');
      seenFiles.push(text);
      return { stdout: `256 ${fpOf(text.trim())} box.test (ED25519)\n` };
    },
  }, execCalls);
  // `only` mode: stat succeeds for the synthetic map and the data dir ONLY, so this test proves the
  // host-key gate deterministically even if the machine running it happens to hold a live agent.
  cloudAdd.configure({
    fs: makeFakeFs({}, { only: { [dataDir]: { uid: 4242 } } }),
    execFile,
    knownHostsPath: knownHosts,
    repoRoot: REPO_ROOT,
  });

  const first = await createFake.call('POST', '/api/machines/ssh-add',
    JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-multikey' }));
  assert.equal(first.res.status, 409);
  assert.equal(first.res.body.error, 'ssh_host_key_unknown');
  assert.equal(first.res.body.fingerprint, fpOf(edLine), 'A: the 409 names the PREFERRED type (ed25519), not the first line');
  assert.equal(first.res.body.keyType, 'ed25519');
  assert.deepEqual(seenFiles, [`${rsaLine}\n`, `${edLine}\n`], 'A: each key line is fingerprinted on its own');

  // The owner confirms the ed25519 fingerprint: only that line may land in known_hosts.
  const second = await createFake.call('POST', '/api/machines/ssh-add',
    JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-multikey', hostKeyConfirm: fpOf(edLine) }));
  assert.notEqual(second.res.body.error, 'ssh_host_key_unknown', 'the confirmed fingerprint passes the gate');
  const pinned = realFs.readFileSync(knownHosts, 'utf8');
  assert.equal(pinned, `${edLine}\n`, 'A: ONLY the confirmed key is trusted — the rsa line is never appended');
});

test('a `hostKeyConfirm` matching NO line\'s own fingerprint is refused, and nothing is pinned', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-multikey-refuse-data');
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const rsaLine = 'box.test ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQ';
  const edLine = 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX';
  const fpOf = (line) => `SHA256:${nodeCrypto.createHash('sha256').update(line).digest('base64').replace(/=+$/, '')}`;
  const execFile = makeFakeExec({
    'ssh-keyscan': () => ({ stdout: `${rsaLine}\n${edLine}\n` }),
    'ssh-keygen': (args) => ({ stdout: `256 ${fpOf(realFs.readFileSync(args[1], 'utf8').trim())} box.test (ED25519)\n` }),
  }, []);
  cloudAdd.configure({
    fs: makeFakeFs({}, { only: { [dataDir]: { uid: 4242 } } }),
    execFile,
    knownHostsPath: path.join(dataDir, 'ssh', 'known_hosts'),
    repoRoot: REPO_ROOT,
  });
  // A fingerprint that belongs to NEITHER line — the classic stale/relayed answer.
  const res = (await createFake.call('POST', '/api/machines/ssh-add',
    JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-multikey2', hostKeyConfirm: fpOf('someone-else') }))).res;
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'ssh_host_key_unknown');
  assert.equal(res.body.fingerprint, fpOf(edLine), 'the refusal still names the preferred type');
  assert.equal(res.body.keyType, 'ed25519');
  assert.equal(realFs.existsSync(path.join(dataDir, 'ssh', 'known_hosts')), false, 'nothing is pinned without a match');
});

test('a non-default port is pinned ONLY by `[host]:port` — a bare-host line is not a pin', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-port-gate-data');
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const sshDir = path.join(dataDir, 'ssh');
  realFs.mkdirSync(sshDir, { recursive: true });
  const knownHosts = path.join(sshDir, 'known_hosts');
  const line = 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX';
  const calls = [];
  const execFile = makeFakeExec({
    'ssh-keyscan': () => ({ stdout: `${line}\n` }),
    'ssh-keygen': () => ({ stdout: '256 SHA256:Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg box.test (ED25519)\n' }),
  }, calls);
  cloudAdd.configure({
    fs: makeFakeFs({}, { only: { [dataDir]: { uid: 4242 } } }),
    execFile,
    knownHostsPath: knownHosts,
    repoRoot: REPO_ROOT,
  });

  // A port-22 pin of the same host must NOT satisfy the gate for :2222 — ssh-keyscan has to run.
  realFs.writeFileSync(knownHosts, `${line}\n`);
  const bare = await createFake.call('POST', '/api/machines/ssh-add',
    JSON.stringify({ target: 'ubuntu@box.test:2222', invitation: 'ctmrelay1:invite-port' }));
  assert.equal(bare.res.status, 409);
  assert.equal(bare.res.body.error, 'ssh_host_key_unknown', 'a bare-host line pins port 22, never :2222');
  assert.equal(calls.filter((call) => call.cmd === 'ssh-keyscan').length, 1, 'the gate really ran');

  // The bracketed key DOES pin :2222, so the gate is skipped and the flow moves to the agent step.
  realFs.writeFileSync(knownHosts, `[box.test]:2222 ${line.split(' ').slice(1).join(' ')}\n`);
  const pinned = await createFake.call('POST', '/api/machines/ssh-add',
    JSON.stringify({ target: 'ubuntu@box.test:2222', invitation: 'ctmrelay1:invite-port' }));
  assert.equal(pinned.res.body.error, 'ssh_agent_unavailable', 'the `[host]:port` pin satisfies the gate');
  assert.equal(calls.filter((call) => call.cmd === 'ssh-keyscan').length, 1, 'a pinned host is never keyscanned again');
});

test('the framed stdin carries the bootstrap, the pack frame and the invitation; argv carries no secret', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-5b-data');
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const repoRoot = REPO_ROOT;
  // The route reads the bootstrap from `bootstrapScriptPath`; point it at the fixture (the same bytes
  // the framed-stdin assertions below compare against), never the real packages/installer/bin script.
  const scriptPath = writeFixtureBootstrap(dataDir);
  const scriptBytes = realFs.readFileSync(scriptPath);

  // Pin the host so no keyscan is attempted, and pre-seed the installer cache so no build runs.
  const sshDir = path.join(dataDir, 'ssh');
  realFs.mkdirSync(sshDir, { recursive: true });
  realFs.writeFileSync(path.join(sshDir, 'known_hosts'), 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX\n');
  const version = '9.9.9';
  const gitSha = 'deadbeefcafe1234';
  const tarball = Buffer.from('FAKE-CACHED-CREATE-MEMDA-TARBALL');
  const cacheDir = path.join(dataDir, 'installer-cache');
  realFs.mkdirSync(cacheDir, { recursive: true });
  realFs.writeFileSync(path.join(cacheDir, `${version}-deadbeefcafe.tgz`), tarball);

  const opsHome = path.join(dataDir, 'ctm-relay-admin');
  realFs.mkdirSync(opsHome, { recursive: true });
  realFs.writeFileSync(path.join(opsHome, 'admin.token'), 'fixture-token\n');

  // C: the box's own pairing string, carrying a private-LAN candidate FIRST and its relay origin
  // second — the CAA slug must come from the relay origin (`box-a`), never the ssh hostname (`box`).
  const PAIRING = encodePairingString({
    instanceId: 'box-cloud',
    displayName: 'cloud box',
    urls: [`https://${'192.168.1.50'}:8443`, 'https://box-a.r.example.test'],
    code: 'BCDF-GHJK',
  });

  const execCalls = [];
  const execFile = makeFakeExec({
    'ssh-add': () => ({ stdout: '' }),
    // The ONE ssh session: the framed stream is `options.input`, and the box's lines come back on the
    // callback exactly as the broker delivers them.
    ssh: () => ({ stdout: `installing…\nCTM_PAIRING_STRING ${PAIRING}\n` }),
    bash: () => ({ stdout: 'CAA line added\n' }), // relay-ops dns-apply → exit 0
  }, execCalls);
  const paired = [];
  cloudAdd.configure({
    fs: makeFakeFs({ '/run/test-agent.sock': { isSocket: true, uid: realFs.statSync(dataDir).uid } }),
    execFile,
    repoRoot,
    version,
    gitSha,
    knownHostsPath: path.join(sshDir, 'known_hosts'),
    settingsPath: '',
    relayOpsHome: opsHome,
    bootstrapScriptPath: scriptPath,
    pairing: async ({ pairingString }) => { paired.push(pairingString); return { ok: true, machine: { instanceId: 'box-cloud', url: 'https://r.example.test' } }; },
  });
  const INVITATION = 'ctmrelay1:invite-5b';
  const savedSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/run/test-agent.sock';
  try {
    const { handled, res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@box.test', invitation: INVITATION, attemptId: 'sshattempt5b01' }));
    assert.equal(handled, true);
    assert.equal(res.status, 201);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.machine.instanceId, 'box-cloud');
    assert.equal(res.body.caa, 'applied', 'the CAA line was applied (relay-ops exit 0)');
    assert.deepEqual(paired, [PAIRING], 'the pairing core received the string off the last matching line');

    // C: dns-apply is called with the box's RELAY name (the first label of the relay origin), never the
    // ssh hostname — and the private-LAN candidate ahead of it in the url list is skipped.
    const caaCalls = execCalls.filter((call) => call.cmd === 'bash');
    assert.equal(caaCalls.length, 1, 'relay-ops runs exactly once');
    assert.deepEqual(caaCalls[0].args.slice(1), ['dns-apply', '--name', 'box-a']);
    assert.equal(caaCalls[0].args.join(' ').includes('box.test'), false, 'the ssh hostname is never the relay name');

    // The ONE ssh session, through the brokered launcher.
    const sshCalls = execCalls.filter((call) => call.cmd === 'ssh');
    assert.equal(sshCalls.length, 1);
    const [call] = sshCalls;
    assert.equal(call.options.env.SSH_AUTH_SOCK, '/run/test-agent.sock', 'the discovered agent rides in env, never argv');
    assert.ok(call.args.some((arg) => arg.includes(`count=${scriptBytes.length}`)), 'the dd-spool reads the script by its exact byte count');
    assert.ok(call.args.some((arg) => arg.includes('dd of=$HOME/.memda/installer/bootstrap.sh bs=1')));
    assert.equal(call.args.join(' ').includes(INVITATION), false, 'argv carries no invitation');
    assert.equal(call.args.join(' ').includes('ctmrelay1:'), false, 'argv carries no invitation-shaped token');

    // The framed stdin stream: ONE Buffer handed to the broker as `options.input`.
    const buf = call.options.input;
    assert.ok(Buffer.isBuffer(buf), 'the framed stream is the broker stdin Buffer (`options.input`)');
    assert.ok(buf.subarray(0, scriptBytes.length).equals(scriptBytes), 'stdin starts with the bootstrap script bytes');
    const rest = buf.subarray(scriptBytes.length);
    const nl = rest.indexOf(0x0a);
    const frame = rest.subarray(0, nl).toString('utf8');
    const match = /^CTM_TARBALL (\d+) ([0-9a-f]{64}) (\S+)$/.exec(frame);
    assert.ok(match, `the frame header is well formed: ${frame}`);
    assert.equal(Number(match[1]), tarball.length, 'the frame byte count matches the pack');
    assert.equal(match[2], nodeCrypto.createHash('sha256').update(tarball).digest('hex'), 'the frame sha256 matches the cached pack');
    assert.equal(match[3], version);
    const afterFrame = rest.subarray(nl + 1);
    assert.ok(afterFrame.subarray(0, tarball.length).equals(tarball), 'the tarball bytes follow the frame');
    assert.equal(afterFrame.subarray(tarball.length).toString('utf8'), `${INVITATION}\n`, 'the invitation is the last line');

    // The attempt the route opened ended `done`.
    const attempts = require('../../../lib/api/machine-directory-pairing').machinePairAttempts();
    const snapshot = attempts.get('sshattempt5b01');
    assert.equal(snapshot.state, 'done', 'the attempt registry records the cloud add as done');
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
  }
});

test('no relay origin in the pairing string means no relay-ops call — `caa: relay_slug_unknown`', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-noslug-data');
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const sshDir = path.join(dataDir, 'ssh');
  realFs.mkdirSync(sshDir, { recursive: true });
  // The box's ssh host is an IP LITERAL (so a `_slugFromHost` implementation would produce `203`), and
  // it is pinned, so no keyscan is attempted.
  realFs.writeFileSync(path.join(sshDir, 'known_hosts'), '203.0.113.9 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX\n');
  const version = '9.9.9';
  const cacheDir = path.join(dataDir, 'installer-cache');
  realFs.mkdirSync(cacheDir, { recursive: true });
  realFs.writeFileSync(path.join(cacheDir, `${version}-deadbeefcafe.tgz`), Buffer.from('TARBALL'));

  const opsHome = path.join(dataDir, 'ctm-relay-admin');
  realFs.mkdirSync(opsHome, { recursive: true });
  realFs.writeFileSync(path.join(opsHome, 'admin.token'), 'fixture-token\n');

  // A LAN-only box: it has no relay origin, and its ssh hostname is an IP literal (the exact case that
  // used to produce the bogus slug `203`).
  const LAN_ONLY = encodePairingString({
    instanceId: 'box-lan',
    displayName: 'cloud box',
    urls: [`https://${'192.168.1.50'}:8443`],
    code: 'BCDF-GHJK',
  });
  const execCalls = [];
  const execFile = makeFakeExec({
    'ssh-add': () => ({ stdout: '' }),
    ssh: () => ({ stdout: `CTM_PAIRING_STRING ${LAN_ONLY}\n` }),
    bash: () => ({ stdout: 'CAA line added\n' }),
  }, execCalls);
  cloudAdd.configure({
    fs: makeFakeFs({ '/run/noslug-agent.sock': { isSocket: true, uid: realFs.statSync(dataDir).uid } }),
    execFile,
    repoRoot: REPO_ROOT,
    version,
    gitSha: 'deadbeefcafe1234',
    knownHostsPath: path.join(sshDir, 'known_hosts'),
    settingsPath: '',
    relayOpsHome: opsHome,
    bootstrapScriptPath: writeFixtureBootstrap(dataDir),
    pairing: async () => ({ ok: true, machine: { instanceId: 'box-lan', url: `https://${'192.168.1.50'}:8443` } }),
  });
  const savedSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/run/noslug-agent.sock';
  try {
    const { res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@203.0.113.9', invitation: 'ctmrelay1:invite-noslug' }));
    assert.equal(res.status, 201, 'the add itself still succeeds');
    assert.deepEqual(res.body.caa, { error: 'relay_slug_unknown' }, 'C: no relay origin, no slug');
    assert.equal(execCalls.some((call) => call.cmd === 'bash'), false, 'C: relay-ops is never launched');
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
  }
});

// ---------------------------------------------------------------------------------------------
// The explicit
// Settings value `machines.sshAgentSocket` is what the ssh-add path uses. CTM stores Settings rows in
// its OWN DB, so the route (lib/api/machines/parts/02-handle-machine.js#handleMachinesSshAdd) reads
// `db.getSetting('machines.sshAgentSocket')` and hands the VALUE to lib/cloud-add.js, which passes it to
// lib/ssh-agent-socket.js#resolveAgentSocket as candidate #1. The resolver's order/qualification rule is
// covered by the unit suite (tests/ssh-agent-socket.test.js); these tests pin the ROUTE → cloud-add
// wiring over a fake db, a fake fs and the ONE exec seam — no real agent, no real ssh.
// ---------------------------------------------------------------------------------------------

const SSHADD_PAIRING = encodePairingString({
  instanceId: 'box-cloud',
  displayName: 'cloud box',
  urls: ['https://box-a.r.example.test'],
  code: 'BCDF-GHJK',
});

/** A db double whose getSetting serves exactly the route's one read (`machines.sshAgentSocket`). */
function settingsDb(sshAgentSocket) {
  const db = createFake.createFakeDb();
  db.getSetting = (key, fallback) => (key === 'machines.sshAgentSocket' ? sshAgentSocket : fallback);
  return db;
}

/**
 * Configure cloudAdd + the machines route for a full successful ssh-add: host pinned (no keyscan),
 * installer pack cached (no build), relay-ops + pairing stubbed. `fsSockets` is the synthetic socket map
 * the agent resolver sees; `settingsValue` is what the fake db's getSetting returns. Returns the exec
 * call log so a test can read the ONE ssh session's env.
 */
function sshAddD9aFixture(tag, { settingsValue, fsSockets }) {
  const dataDir = path.join(S.wpTmpDir, `sshadd-d9a-${tag}`);
  realFs.rmSync(dataDir, { recursive: true, force: true });
  createFake.configure(settingsDb(settingsValue), { dataDir });
  const sshDir = path.join(dataDir, 'ssh');
  realFs.mkdirSync(sshDir, { recursive: true });
  realFs.writeFileSync(path.join(sshDir, 'known_hosts'), 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX\n');
  const cacheDir = path.join(dataDir, 'installer-cache');
  realFs.mkdirSync(cacheDir, { recursive: true });
  realFs.writeFileSync(path.join(cacheDir, `9.9.9-deadbeefcafe.tgz`), Buffer.from('TARBALL'));
  const opsHome = path.join(dataDir, 'ctm-relay-admin');
  realFs.mkdirSync(opsHome, { recursive: true });
  realFs.writeFileSync(path.join(opsHome, 'admin.token'), 'fixture-token\n');

  const execCalls = [];
  const execFile = makeFakeExec({
    'ssh-add': () => ({ stdout: '' }),
    ssh: () => ({ stdout: `CTM_PAIRING_STRING ${SSHADD_PAIRING}\n` }),
    bash: () => ({ stdout: 'CAA line added\n' }),
  }, execCalls);
  cloudAdd.configure({
    fs: makeFakeFs(fsSockets),
    execFile,
    repoRoot: REPO_ROOT,
    version: '9.9.9',
    gitSha: 'deadbeefcafe1234',
    knownHostsPath: path.join(sshDir, 'known_hosts'),
    settingsPath: '',
    relayOpsHome: opsHome,
    bootstrapScriptPath: writeFixtureBootstrap(dataDir),
    pairing: async () => ({ ok: true, machine: { instanceId: 'box-cloud', url: 'https://r.example.test' } }),
  });
  return execCalls;
}

test('the route hands the Settings socket to the ssh session — it wins over a different SSH_AUTH_SOCK', async () => {
  const uid = realFs.statSync(S.wpTmpDir).uid;
  const execCalls = sshAddD9aFixture('winner', {
    settingsValue: '/run/settings.sock',
    fsSockets: {
      '/run/settings.sock': { isSocket: true, uid },
      '/run/env.sock': { isSocket: true, uid },
    },
  });
  const savedSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/run/env.sock';
  try {
    const { handled, res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-d2a' }));
    assert.equal(handled, true);
    assert.equal(res.status, 201, `the add succeeds; body ${JSON.stringify(res.body)}`);
    const sshCalls = execCalls.filter((call) => call.cmd === 'ssh');
    assert.equal(sshCalls.length, 1, 'exactly one ssh session');
    assert.equal(sshCalls[0].options.env.SSH_AUTH_SOCK, '/run/settings.sock',
      'the ssh call carries the SETTINGS socket, not SSH_AUTH_SOCK');
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
  }
});

test('an EMPTY Settings value falls back to SSH_AUTH_SOCK on the ssh session', async () => {
  const uid = realFs.statSync(S.wpTmpDir).uid;
  const execCalls = sshAddD9aFixture('fallback', {
    settingsValue: '',
    fsSockets: { '/run/env.sock': { isSocket: true, uid } },
  });
  const savedSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/run/env.sock';
  try {
    const { res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-d2b' }));
    assert.equal(res.status, 201, `the add succeeds; body ${JSON.stringify(res.body)}`);
    const sshCalls = execCalls.filter((call) => call.cmd === 'ssh');
    assert.equal(sshCalls.length, 1);
    assert.equal(sshCalls[0].options.env.SSH_AUTH_SOCK, '/run/env.sock', 'an empty setting is unset — env wins');
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
  }
});

test('a Settings socket that does not qualify is 409 ssh_agent_unavailable and named in `tried`', async () => {
  // `only: true` closes the fs to everything outside the (empty) socket map, so no candidate qualifies
  // and the refusal must still name the Settings path the user set.
  const execCalls = sshAddD9aFixture('refusal', { settingsValue: '/run/missing.sock', fsSockets: {} });
  const savedSock = process.env.SSH_AUTH_SOCK;
  const savedXdg = process.env.XDG_RUNTIME_DIR;
  delete process.env.SSH_AUTH_SOCK;
  process.env.XDG_RUNTIME_DIR = '';
  try {
    const { res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-d2c' }));
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'ssh_agent_unavailable');
    assert.equal(res.body.tried[0], '/run/missing.sock', 'the refusal names the Settings socket FIRST');
    assert.ok(res.body.tried.includes('/run/missing.sock'));
    assert.equal(execCalls.some((call) => call.cmd === 'ssh'), false, 'no ssh session without a usable agent');
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
    if (savedXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedXdg;
  }
});

// ---------------------------------------------------------------------------------------------
// The box's ONE ssh session streams
// its OWN install output LIVE. The launcher hands the ssh call an `options.onChunk(fd, data)`; the
// module assembles lines, REDACTES them at the producer (before anything is stored), and pushes them
// to the attempt registry the Add dialog polls. Nothing here ssh-es anywhere: the exec seam is a fake
// that calls `options.onChunk` exactly as the broker would and then calls back with the buffered
// stdout — so parse-on-exit is provably unchanged.
// ---------------------------------------------------------------------------------------------

const SSHADD_PROGRESS_PAIRING = encodePairingString({
  instanceId: 'box-cloud',
  displayName: 'cloud box',
  urls: ['https://box-a.r.example.test'],
  code: 'BCDF-GHJK',
});

test('the ssh session streams redacted human lines into the attempt; the add still pairs (201)', async () => {
  const dataDir = path.join(S.wpTmpDir, 'sshadd-d1b-data');
  realFs.rmSync(dataDir, { recursive: true, force: true });
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const sshDir = path.join(dataDir, 'ssh');
  realFs.mkdirSync(sshDir, { recursive: true });
  realFs.writeFileSync(path.join(sshDir, 'known_hosts'), 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX\n');
  const cacheDir = path.join(dataDir, 'installer-cache');
  realFs.mkdirSync(cacheDir, { recursive: true });
  realFs.writeFileSync(path.join(cacheDir, '9.9.9-deadbeefcafe.tgz'), Buffer.from('TARBALL'));
  const opsHome = path.join(dataDir, 'ctm-relay-admin');
  realFs.mkdirSync(opsHome, { recursive: true });
  realFs.writeFileSync(path.join(opsHome, 'admin.token'), 'fixture-token\n');

  // The box's ssh output, split ACROSS chunk boundaries exactly as a pipe delivers it: a line broken
  // mid-word, a bare-`\r` progress meter, a join code, a relay token, and the final CTM_PAIRING_STRING
  // credentials line (which must be dropped whole AND still drive the pairing core off the buffered
  // stdout).
  const CHUNKS = [
    ['stdout', 'Bootstrap: node v'],
    ['stdout', '22.0.0\nFetching create-memda\n'],
    ['stderr', 'warning: deprecated flag\n'],
    ['stdout', 'Downloading 45%\rDownloading 100%\n'],
    ['stdout', 'Join code: BCDF-GHJK-LMNP\n'],
    ['stdout', 'relay: ctmrelay1:abc_DEF-123 registered\n'],
    ['stdout', `CTM_PAIRING_STRING ${SSHADD_PROGRESS_PAIRING}\n`],
  ];

  const execCalls = [];
  const execFile = makeFakeExec({
    'ssh-add': () => ({ stdout: '' }),
    // The ONE ssh session: it replays every chunk through `options.onChunk` and THEN returns the full
    // buffered stdout, exactly as the broker's `chunk` messages precede its final `result`.
    ssh: (args, options) => {
      for (const [fd, data] of CHUNKS) options.onChunk(fd, Buffer.from(data));
      return { stdout: `installing…\nCTM_PAIRING_STRING ${SSHADD_PROGRESS_PAIRING}\n` };
    },
    bash: () => ({ stdout: 'CAA line added\n' }),
  }, execCalls);

  const paired = [];
  cloudAdd.configure({
    fs: makeFakeFs({ '/run/d1b-agent.sock': { isSocket: true, uid: realFs.statSync(dataDir).uid } }),
    execFile,
    repoRoot: REPO_ROOT,
    version: '9.9.9',
    gitSha: 'deadbeefcafe1234',
    knownHostsPath: path.join(sshDir, 'known_hosts'),
    settingsPath: '',
    relayOpsHome: opsHome,
    bootstrapScriptPath: writeFixtureBootstrap(dataDir),
    pairing: async ({ pairingString }) => { paired.push(pairingString); return { ok: true, machine: { instanceId: 'box-cloud', url: 'https://r.example.test' } }; },
  });

  const savedSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/run/d1b-agent.sock';
  try {
    const { handled, res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-d1b', attemptId: 'sshattemptd1b01' }));
    assert.equal(handled, true, 'the ssh-add route is registered');
    assert.equal(res.status, 201, `the add still succeeds; body ${JSON.stringify(res.body)}`);
    assert.equal(res.body.machine.instanceId, 'box-cloud');
    assert.deepEqual(paired, [SSHADD_PROGRESS_PAIRING], 'parse-on-exit is unchanged: the pairing core still gets the buffered string');

    const snapshot = require('../../../lib/api/machine-directory-pairing').machinePairAttempts().get('sshattemptd1b01');
    assert.ok(snapshot, 'the attempt is still registered');
    assert.ok(Array.isArray(snapshot.lines), 'the snapshot carries an install-lines array');
    assert.deepEqual(snapshot.lines, [
      'Bootstrap: node v22.0.0',
      'Fetching create-memda',
      'warning: deprecated flag',
      'Downloading 45%',
      'Downloading 100%',
      'Join code: [redacted]',
      'relay: [redacted] registered',
    ], 'the box\'s human lines, in order, redacted at the producer (the CTM_PAIRING_STRING line is dropped whole)');

    // No secret survives in the SNAPSHOT (the thing the poller reads). The 201 BODY still carries
    // `pairingString` — that is its documented contract (lib/cloud-add.js:644, the client pairs with
    // it) and this change does not alter it — but the join-code VALUE never rides along anywhere.
    const snapshotText = JSON.stringify(snapshot);
    assert.equal(snapshotText.includes('BCDF-GHJK-LMNP'), false, 'the join code value never appears in the snapshot');
    assert.equal(snapshotText.includes('ctmpair1:'), false, 'a pairing string never appears in the snapshot');
    assert.equal(snapshotText.includes('ctmrelay1:'), false, 'a relay token never appears in the snapshot');
    assert.equal(snapshotText.includes('ctmrelay1:abc_DEF-123'), false, 'the exact relay token never appears in the snapshot');
    assert.equal(String(res.payload || '').includes('BCDF-GHJK-LMNP'), false, 'the join code value never appears in the response either');
    // …and the redaction is VISIBLE: the label survives, only the value is gone.
    assert.ok(snapshot.lines.includes('Join code: [redacted]'), 'the join-code line keeps its label, loses its value');
    assert.ok(snapshot.lines.includes('relay: [redacted] registered'), 'the relay token is redacted in place');
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
  }
});

// ---------------------------------------------------------------------------------------------
// (overflow hardening): the leak a plain "emit the head" guard would leave behind. A
// credential line with NO break (the box's `CTM_PAIRING_STRING ctmpair1:<long>` is 700+ chars) is
// fed in several chunks; the head is dropped, and every byte up to the NEXT break must be DROPPED
// too, so the token's TAIL never arrives prefix-less — where the redaction could not see it.
// ---------------------------------------------------------------------------------------------

/** A distinctive 2000-char token. The alphabet's period (37) exceeds the 20-char probe, so every
 *  20-char window is unique — a hit in the snapshot could only have come from the token itself. */
const PROGRESS_TOKEN_ALPHA = 'abcdefghijklmnopqrstuvwxyz0123456789-_';
const PROGRESS_TOKEN = Array.from({ length: 2000 }, (_, i) => PROGRESS_TOKEN_ALPHA[i % PROGRESS_TOKEN_ALPHA.length]).join('');

/** No 20-char window of `token` may appear in any stored line. */
function assertNoTokenWindow(lines, token, label) {
  const leaked = [];
  for (let i = 0; i + 20 <= token.length; i += 1) {
    const window = token.slice(i, i + 20);
    if (lines.some((line) => line.includes(window))) leaked.push(window);
  }
  assert.deepEqual(leaked, [], `${label}: no 20-char window of the credential tail may survive`);
}

/** A full successful ssh-add whose ONE ssh session replays `script(options)` through the launcher's
 *  `onChunk` seam, then returns the full buffered stdout (so parse-on-exit stays provable). */
async function sshAddWithChunks(tag, attemptId, script) {
  const dataDir = path.join(S.wpTmpDir, `sshadd-d1b-${tag}`);
  realFs.rmSync(dataDir, { recursive: true, force: true });
  createFake.configure(createFake.createFakeDb(), { dataDir });
  const sshDir = path.join(dataDir, 'ssh');
  realFs.mkdirSync(sshDir, { recursive: true });
  realFs.writeFileSync(path.join(sshDir, 'known_hosts'), 'box.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBOX\n');
  const cacheDir = path.join(dataDir, 'installer-cache');
  realFs.mkdirSync(cacheDir, { recursive: true });
  realFs.writeFileSync(path.join(cacheDir, '9.9.9-deadbeefcafe.tgz'), Buffer.from('TARBALL'));
  const opsHome = path.join(dataDir, 'ctm-relay-admin');
  realFs.mkdirSync(opsHome, { recursive: true });
  realFs.writeFileSync(path.join(opsHome, 'admin.token'), 'fixture-token\n');

  const execFile = makeFakeExec({
    'ssh-add': () => ({ stdout: '' }),
    ssh: (args, options) => { script(options); return { stdout: `CTM_PAIRING_STRING ${SSHADD_PROGRESS_PAIRING}\n` }; },
    bash: () => ({ stdout: 'CAA line added\n' }),
  }, []);
  cloudAdd.configure({
    fs: makeFakeFs({ '/run/d1b.sock': { isSocket: true, uid: realFs.statSync(dataDir).uid } }),
    execFile,
    repoRoot: REPO_ROOT,
    version: '9.9.9',
    gitSha: 'deadbeefcafe1234',
    knownHostsPath: path.join(sshDir, 'known_hosts'),
    settingsPath: '',
    relayOpsHome: opsHome,
    bootstrapScriptPath: writeFixtureBootstrap(dataDir),
    pairing: async () => ({ ok: true, machine: { instanceId: 'box-cloud', url: 'https://r.example.test' } }),
  });

  const savedSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/run/d1b.sock';
  try {
    const { handled, res } = await createFake.call('POST', '/api/machines/ssh-add',
      JSON.stringify({ target: 'ubuntu@box.test', invitation: 'ctmrelay1:invite-d1b', attemptId }));
    assert.equal(handled, true, 'the ssh-add route is registered');
    assert.equal(res.status, 201, `the add still succeeds; body ${JSON.stringify(res.body)}`);
    const snapshot = require('../../../lib/api/machine-directory-pairing').machinePairAttempts().get(attemptId);
    assert.ok(snapshot && Array.isArray(snapshot.lines), 'the attempt snapshot carries an install-lines array');
    return { res, snapshot };
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = savedSock;
  }
}

test('(overflow): a break-less over-long CTM_PAIRING_STRING leaks no tail, and the next line survives', async () => {
  const { snapshot } = await sshAddWithChunks('ovf', 'sshattemptd1bovf', (options) => {
    options.onChunk('stdout', Buffer.from('CTM_PAIRING_STRING ctmpair1:'));
    for (let i = 0; i < PROGRESS_TOKEN.length; i += 250) {
      options.onChunk('stdout', Buffer.from(PROGRESS_TOKEN.slice(i, i + 250)));
    }
    options.onChunk('stdout', Buffer.from('\ndone\n'));
  });
  assert.ok(snapshot.lines.includes('done'), 'the normal line AFTER the over-long one still arrives');
  assert.equal(JSON.stringify(snapshot).includes('ctmpair1:'), false, 'no pairing-string label survives');
  assertNoTokenWindow(snapshot.lines, PROGRESS_TOKEN, 'break-less CTM_PAIRING_STRING');
});

test('(overflow): a mid-line ctmpair1 token longer than the cap is redacted in its head and dropped in its tail', async () => {
  const { snapshot } = await sshAddWithChunks('mid', 'sshattemptd1bmid', (options) => {
    // (a) a >600-char line that DOES break — the head is kept, the token redacted in place;
    options.onChunk('stdout', Buffer.from(`fetching ctmpair1:${PROGRESS_TOKEN}\n`));
    // (b) a >600-char line with NO break until later — the kept head is redacted, the tail dropped.
    options.onChunk('stdout', Buffer.from(`pulling ctmpair1:${PROGRESS_TOKEN}`));
    options.onChunk('stdout', Buffer.from('\ndone2\n'));
  });
  assert.ok(snapshot.lines.includes('fetching [redacted]'), 'a >600 line with a break keeps its label and redacts the token');
  assert.ok(snapshot.lines.includes('pulling [redacted]'), 'a break-less >600 line redacts the token in its kept head');
  assert.ok(snapshot.lines.includes('done2'), 'the line after the break-less one still arrives');
  assert.equal(JSON.stringify(snapshot).includes('ctmpair1:'), false, 'no pairing-string label survives');
  assertNoTokenWindow(snapshot.lines, PROGRESS_TOKEN, 'mid-line ctmpair1');
});
