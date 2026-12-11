'use strict';
const S = require('../state');
const plisten = require('../parts/01-listen');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const SESSION_ID = 'm-1';
const BOX_ID = 'box-instance-wp2';
const BOX_NAME = 'Box A';
const BOX_B_ID = 'box-instance-wp1b';
const BOX_B_NAME = 'Box B';



S.test('a box-owned worker-transcript GET is forwarded; a box-owned native-subagents clear POST returns { ok, clearedAtMs } verbatim', async () => {
  // (a) the worker-transcript read — the same reader, the resolveTarget resolver path.
  {
    const payload = { ok: true, items: [{ role: 'assistant', text: 'hi' }], nextCursor: null };
    const box = await plisten.startBox((req, res, state) => {
      state.url = req.url;
      state.method = req.method;
      plisten.replyJson(res, 200, payload);
    });
    const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers: plisten.timerHarness() });
    const hub = await plisten.startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
    try {
      const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/worker-transcript/messages?limit=20`, {
        headers: { Authorization: 'Bearer hub-device-token' },
      });
      assert.equal(response.status, 200);
      assert.deepEqual(plisten.jsonOf(response), payload);
      assert.deepEqual(hub.seen.results, [true]);
      const boxUrl = new URL(box.state.url, 'http://box');
      assert.equal(boxUrl.pathname, `/api/sessions/${SESSION_ID}/worker-transcript/messages`);
      assert.deepEqual([...boxUrl.searchParams.keys()], ['limit']);
      assert.equal(box.state.method, 'GET');
      assert.deepEqual(hub.seen.errors, []);
    } finally {
      await plisten.stop(hub.server);
      await plisten.stop(box.server);
    }
  }

  // (b) the native clear cutoff — the write sibling, byte-faithful back.
  {
    const payload = { ok: true, clearedAtMs: 1761600000123 };
    const requestBody = Buffer.from(JSON.stringify({ reason: 'clear-finished' }));
    const box = await plisten.startBox((req, res, state) => {
      state.url = req.url;
      state.method = req.method;
      state.headers = req.headers;
      plisten.collectBody(req).then((body) => {
        state.body = body;
        plisten.replyJson(res, 200, payload);
      });
    });
    const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers: plisten.timerHarness() });
    const hub = await plisten.startHub(() => wire.deps, () => { throw new Error('local handler must not run'); });
    try {
      const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/native-subagents/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(requestBody.length) },
        body: requestBody,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(plisten.jsonOf(response), payload, 'the box body passes through verbatim');
      assert.deepEqual(hub.seen.results, [true]);
      assert.equal(box.state.method, 'POST');
      assert.equal(box.state.body.toString('utf8'), requestBody.toString('utf8'), 'the body crosses byte-identically');
      const boxUrl = new URL(box.state.url, 'http://box');
      assert.equal(boxUrl.pathname, `/api/sessions/${SESSION_ID}/native-subagents/clear`);
      assert.equal(boxUrl.search, '');
      assert.deepEqual(hub.seen.errors, []);
    } finally {
      await plisten.stop(hub.server);
      await plisten.stop(box.server);
    }
  }
});

S.test('a local id on the child-transcript review route takes the local path with the request stream untouched', async () => {
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine('http://127.0.0.1:1'), timers: plisten.timerHarness(), fetchImpl: plisten.forbiddenFetch() });
  const seen = { localRuns: 0, flowingWhenLocalRan: 'unset' };
  const localImpl = (req, res) => {
    seen.localRuns += 1;
    seen.flowingWhenLocalRan = req.readableFlowing;
    const body = JSON.stringify({ ok: false, code: 'local_handler' });
    res.writeHead(404, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const hub = await plisten.startHub(() => wire.deps, localImpl);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/local-9/native-subagents/claude%3Aabc/messages?limit=50`);
    assert.equal(response.status, 404);
    assert.equal(plisten.jsonOf(response).code, 'local_handler', 'the local handler ran');
    assert.deepEqual(hub.seen.results, [false], 'the hook declined for a local id');
    assert.deepEqual(hub.seen.flowingBefore, [null]);
    assert.deepEqual(hub.seen.flowingAfter, [null]);
    assert.equal(seen.localRuns, 1);
    assert.equal(seen.flowingWhenLocalRan, null,
      'the request stream is still virgin (readableFlowing === null) when the local handler runs');
    assert.equal(wire.fetchCalls.length, 0, 'fetch is never called for a local id');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
  }
});

S.test('{ lead } naming a BOX-owned lead is forwarded to the owning box with the same JSON body', async () => {
  const MIRROR_LEAD = 'lead-on-box';
  const payload = { retired: ['w-1'], refused: [] };
  const box = await plisten.startBox((req, res, state) => {
    state.url = req.url;
    state.method = req.method;
    state.headers = req.headers;
    plisten.collectBody(req).then((body) => {
      state.body = body;
      plisten.replyJson(res, 200, payload);
    });
  });
  S.catalog._resetForTests();
  const machines = [{ instanceId: BOX_ID, displayName: BOX_NAME, url: box.url, health: 'reachable', enabled: true }];
  const wire = plisten.retireDeps({ machines, mirrorOwner: new Map([[MIRROR_LEAD, BOX_ID]]) });
  const hub = await plisten.startRetireHub(wire.deps, () => { throw new Error('local handler must not run for a box-owned lead'); });
  try {
    const requestBody = JSON.stringify({ lead: MIRROR_LEAD });
    const response = await plisten.callHub(`${hub.url}/api/sessions/workers/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(requestBody)) },
      body: Buffer.from(requestBody),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(plisten.jsonOf(response), payload, "the box's own answer comes back verbatim");
    assert.deepEqual(hub.seen.results, [true], 'the forwarder answered, the local path did not run');
    assert.equal(box.state.requests, 1);
    assert.equal(box.state.method, 'POST');
    assert.equal(box.state.headers['content-type'], 'application/json', 'the forwarded POST is a JSON body');
    assert.equal(box.state.headers.authorization, S.PEER_HEADERS.Authorization, 'the peer credential is the only authorization');
    assert.equal(box.state.body.toString('utf8'), requestBody, 'the same JSON body crosses');

    assert.equal(wire.fetchCalls.length, 1);
    const target = new URL(String(wire.fetchCalls[0][0]));
    assert.equal(target.origin, box.url);
    assert.equal(target.pathname, '/api/sessions/workers/retire');
    assert.equal(target.search, '', 'the collection route carries no query');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
    S.catalog._resetForTests();
  }
});

S.test('{ ids } that are all LOCAL is never forwarded — the byte-identical local path runs', async () => {
  const LOCAL_LEAD = 'lead-on-hub';
  S.catalog._resetForTests();
  const wire = plisten.retireDeps({ machines: [], localIds: new Set([LOCAL_LEAD]) });
  const hub = await plisten.startRetireHub(wire.deps);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/workers/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ ids: [LOCAL_LEAD] })),
    });
    assert.equal(response.status, 404);
    assert.equal(plisten.jsonOf(response).code, 'local_handler', 'the local path handled it');
    assert.deepEqual(hub.seen.results, [false], 'the forwarder declined');
    assert.equal(wire.fetchCalls.length, 0, 'a local id must never be dialled to a box');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    S.catalog._resetForTests();
  }
});

S.test('ids owned by different machines (or a mix of local and mirror) answer 400 mixed_owners', async () => {
  const MIRROR_A = 'w-box-a';
  const MIRROR_B = 'w-box-b';
  const LOCAL_ID = 'w-local';
  const machines = [
    { instanceId: BOX_ID, displayName: BOX_NAME, url: 'http://127.0.0.1:1', health: 'reachable', enabled: true },
    { instanceId: BOX_B_ID, displayName: BOX_B_NAME, url: 'http://127.0.0.1:1', health: 'reachable', enabled: true },
  ];
  S.catalog._resetForTests();
  const wire = plisten.retireDeps({
    machines,
    mirrorOwner: new Map([[MIRROR_A, BOX_ID], [MIRROR_B, BOX_B_ID]]),
    localIds: new Set([LOCAL_ID]),
  });
  const hub = await plisten.startRetireHub(wire.deps, () => { throw new Error('a mixed owner set is refused, never run locally'); });
  try {
    for (const ids of [[MIRROR_A, MIRROR_B], [MIRROR_A, LOCAL_ID]]) {
      const response = await plisten.callHub(`${hub.url}/api/sessions/workers/retire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify({ ids })),
      });
      assert.equal(response.status, 400, `${ids.join(',')} must be refused`);
      assert.deepEqual(plisten.jsonOf(response), {
        ok: false, code: 'mixed_owners', message: 'Retire ids must all belong to one machine.',
      });
    }
    assert.deepEqual(hub.seen.results, [true, true]);
    assert.equal(wire.fetchCalls.length, 0, 'a mixed set is never split across machines');
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    S.catalog._resetForTests();
  }
});

S.test('an unreachable owning box refuses the retired POST with the shared 503 machine_unreachable', async () => {
  const MIRROR_LEAD = 'lead-on-box';
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { retired: [], refused: [] }));
  const deadUrl = box.url;
  await plisten.stop(box.server); // nothing is listening any more: a real ECONNREFUSED
  S.catalog._resetForTests();
  const machines = [{ instanceId: BOX_ID, displayName: BOX_NAME, url: deadUrl, health: 'reachable', enabled: true }];
  const wire = plisten.retireDeps({ machines, mirrorOwner: new Map([[MIRROR_LEAD, BOX_ID]]) });
  const hub = await plisten.startRetireHub(wire.deps, () => { throw new Error('a down box must not fall through to the local path'); });
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/workers/retire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ lead: MIRROR_LEAD })),
    });
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable');
    assert.equal(body.machine, BOX_ID);
    assert.equal(body.machineName, BOX_NAME);
    assert.deepEqual(hub.seen.results, [true]);
    assert.deepEqual(hub.seen.errors, []);
  } finally {
    await plisten.stop(hub.server);
    S.catalog._resetForTests();
  }
});

S.test('a mirror id POST to /images reaches the owning box byte-identically with the token stripped', async () => {
  const box = await plisten.startBox((req, res, state) => {
    state.url = req.url; state.headers = req.headers;
    plisten.collectBody(req).then((body) => { state.body = body; plisten.replyJson(res, 201, { ok: true, path: `/box/images/${plisten.sha256(body)}.png` }); });
  });
  const payload = crypto.randomBytes(96 * 1024);
  const timers = plisten.timerHarness();
  const wire = plisten.hubDeps({ machine: plisten.reachableMachine(box.url), timers });
  const localCalls = [];
  const hub = await plisten.startImageHub(() => wire.deps, localCalls);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/images?token=HUBTOKEN&filename=a.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(payload.length), 'X-CTM-Upload-Request-Id': 'materialize:m-1:a.png', Authorization: 'Bearer hub-device-token' },
      body: payload,
    });
    assert.equal(response.status, 201); assert.equal(plisten.jsonOf(response).ok, true);
    assert.equal(box.state.requests, 1);
    assert.deepEqual(localCalls, [], "a mirror id is never answered by the hub's own handler");
    assert.equal(plisten.sha256(box.state.body), plisten.sha256(payload), 'the bytes cross whole and identical'); assert.equal(box.state.body.length, payload.length, 'whole, not truncated');
    const boxUrl = new URL(box.state.url, 'http://box');
    assert.equal(boxUrl.pathname, `/api/sessions/${SESSION_ID}/images`);
    assert.equal(boxUrl.searchParams.has('token'), false, "the first hop's token is stripped");
    assert.equal(boxUrl.searchParams.get('filename'), 'a.png');
    assert.equal(box.state.headers['content-type'], 'image/png'); assert.equal(box.state.headers.authorization, S.PEER_HEADERS.Authorization);
    assert.equal(box.state.headers['x-ctm-upload-request-id'], 'materialize:m-1:a.png');
    assert.deepEqual(timers.pending(), []);
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});

S.test('an unreachable owning box refuses /images 503 machine_unreachable and never runs the local handler', async () => {
  const box = await plisten.startBox((req, res) => plisten.replyJson(res, 200, { ok: true }));
  const wire = plisten.hubDeps({ machine: { ...plisten.reachableMachine(box.url), health: 'unreachable' }, timers: plisten.timerHarness(), fetchImpl: plisten.forbiddenFetch() });
  const localCalls = [];
  const hub = await plisten.startImageHub(() => wire.deps, localCalls);
  try {
    const response = await plisten.callHub(`${hub.url}/api/sessions/${SESSION_ID}/images?token=t&filename=a.png`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from('bytes that must never be stored on the hub'),
    });
    assert.equal(response.status, 503);
    const body = plisten.jsonOf(response);
    assert.equal(body.code, 'machine_unreachable'); assert.equal(body.machine, BOX_ID);
    assert.equal(response.headers['retry-after'], '2');
    assert.equal(wire.fetchCalls.length, 0, 'a down box must not be dialled');
    assert.equal(box.state.requests, 0);
    assert.deepEqual(localCalls, [], 'nothing is stored on the hub for a mirror id whose box is down');
  } finally {
    await plisten.stop(hub.server);
    await plisten.stop(box.server);
  }
});
