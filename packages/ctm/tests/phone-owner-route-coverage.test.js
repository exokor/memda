'use strict';

// The phone→box coverage for the HTTP verbs a mirror session needs, unit half.
//
//   GET  /api/session/prompts                  forwarded for a MIRROR id, local handler otherwise
//   POST /api/sessions/:id/attention-dismiss    forwarded for a MIRROR id, local handler otherwise
//
// The queue half of that work is narrower. The draft is HUB-LOCAL viewer state — the serving CTM reads and writes its
// own `queue_draft_<id>` row for any id, and no queue route is forwarded to a box — so the four
// handlers below answer exactly as they did before this change, with ONE exception: a DISPATCH verb
// (`start|resume|next`) on a queue this hub actually holds is refused for a mirror id.
//
//   queue draft GET/PUT/DELETE on a MIRROR id       200 — the hub's own pre-seeded row is served
//   POST /api/queues/:id/(next|start|resume)        no hub queue → 404; hub queue → 409 refusal
//   POST /api/queues/:id/(skip|pause|stop|mode|remove|reorder)  never 409
//   a LOCAL id on every one of those routes         unchanged
//   POST /api/sessions/:id/attention-dismiss        the DECODED id reaches the forwarder
//
// Hermetic by construction: no port is bound (`binds-real-port-listen`), no server boots, no
// real timer is armed — the upstream fetch, the peer credential and the deadline timer are INJECTED
// through lib/remote-session-forward.js's own deps seam, exactly as the shipped dispatcher calls it.
// The call sites themselves are driven from their REAL registration / REAL source: lib/api/sessions.js
// is loaded as its `parts/02-functions.js` split part with `S.registerApiRoutes` stubbed (no
// lib/api-router — a classed heavy module), and api-prompts.js's four queue handlers are sliced out with
// tests/helpers/source-slice.js and rebuilt with `new Function`, the whitebox convention
// tests/queue-panel-honesty.test.js and tests/draft-image-serve-fallback.test.js already use (requiring
// api-prompts.js from the unit tier classifies this file heavy — tools/classify-test-tier.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable, Readable } = require('node:stream');
const path = require('node:path');

const forward = require('../lib/remote-session-forward');
const { queueRemoteRefusal } = require('../lib/queue-remote-guard');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const MIRROR_ID = 'box-session-mirror-1';
const LOCAL_ID = 'local-session-1';
const BOX_ID = 'ctm-box-a';
const BOX_NAME = 'Box A';
const BOX_URL = 'http://127.0.0.1:9';
const PEER_HEADERS = Object.freeze({ Authorization: 'Bearer peer-token', 'X-CTM-Sync-Peer': 'ctm-hub' });

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

/** The response the seam writes into: a real Writable plus the two ServerResponse members it touches. */
class CaptureResponse extends Writable {
  constructor() {
    super();
    this.status = null;
    this.headers = null;
    this.chunks = [];
  }
  writeHead(status, headers) {
    this.status = status;
    this.headers = headers || {};
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
  get raw() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
  json() {
    try { return JSON.parse(this.raw); } catch { return null; /* expected: a non-JSON body */ }
  }
}

/** An IncomingMessage stand-in: never ends, so it never emits `close` mid-test. */
function fakeRequest(method = 'GET', headers = {}, body = null) {
  const req = new Readable({ read() {} });
  req.method = method;
  req.headers = headers;
  req.complete = true;
  if (body !== null) {
    req.push(Buffer.from(JSON.stringify(body), 'utf8'));
    req.push(null);
  }
  return req;
}

/** The deadline timer is INJECTED and only ever fired by hand — no real time passes in this file. */
function timerHarness() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimeoutFn: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  };
}

function bffDeps({ mirror = true, fetchImpl } = {}) {
  const fetchCalls = [];
  const timers = timerHarness();
  return {
    fetchCalls,
    deps: {
      catalog: {
        getMirrorSessionMachine: (sessionId) => (mirror && sessionId === MIRROR_ID
          ? { machineInstanceId: BOX_ID, machineName: BOX_NAME, health: 'reachable', source: 'catalog', at: 0 }
          : null),
        machineRowForMirror: () => ({ instanceId: BOX_ID, displayName: BOX_NAME, url: BOX_URL, health: 'reachable', enabled: true }),
      },
      buildPeerControlHeaders: () => PEER_HEADERS,
      fetchImpl: (...args) => {
        fetchCalls.push(args);
        return (fetchImpl || (() => Promise.resolve(new Response(JSON.stringify({ ok: true, prompts: [] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        }))))(...args);
      },
      env: {},
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
    },
  };
}

// =============================================================================================
// GET /api/session/prompts
// =============================================================================================

test('/api/session/prompts is a forwarded member anchored on the fixed pathname', () => {
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/prompts'), true);
  assert.equal(forward.isForwardedSessionRoute('get', '/api/session/prompts'), true, 'the verb is case-insensitive');
  // The session id is the `?id=` QUERY value, so the PATHNAME is the whole lexical surface.
  const withQuery = new URL(`http://hub.test/api/session/prompts?id=${MIRROR_ID}&limit=200`);
  assert.equal(withQuery.pathname, '/api/session/prompts');
  assert.equal(forward.isForwardedSessionRoute('GET', withQuery.pathname), true);
  // Anchored: the wrong verb, a deeper path and the plural neighbourhood stay on this host.
  assert.equal(forward.isForwardedSessionRoute('POST', '/api/session/prompts'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/prompts/extra'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/sessions/prompts'), false);
  // Its neighbours are unchanged — no prefix sweep.
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/prompt-version'), false);
  assert.equal(forward.isForwardedSessionRoute('GET', '/api/session/message-content'), false);
});

test('a MIRROR id is answered by the box, byte-faithful, and the local handler never runs', async () => {
  const payload = { ok: true, prompts: [{ role: 'user', text: 'from the box' }] };
  const { deps, fetchCalls } = bffDeps({
    fetchImpl: () => Promise.resolve(new Response(JSON.stringify(payload), {
      status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })),
  });
  const localCalls = [];
  const res = new CaptureResponse();
  const req = fakeRequest('GET', { Authorization: 'Bearer hub-device-token' });
  const url = new URL(`http://hub.test/api/session/prompts?id=${MIRROR_ID}&limit=200`);

  // Driven exactly as the shipped dispatch line does it: the `?id=` value IS serveMirrorOrLocal's id.
  const handled = await forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), (r, s, u) => {
    localCalls.push(u.search);
    return 'local';
  }, deps);

  assert.equal(handled, undefined, 'the seam owned the request');
  assert.deepEqual(localCalls, [], 'the hub-local reader must not run for a box-owned session');
  assert.equal(fetchCalls.length, 1, 'exactly one dial to the box');
  assert.equal(String(fetchCalls[0][0]), `${BOX_URL}/api/session/prompts?id=${MIRROR_ID}&limit=200`,
    'the path and the caller\'s query cross unchanged');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), payload, 'the box\'s bytes are the phone\'s answer');
});

test('a LOCAL id runs the local handler in the same tick with no dial', async () => {
  const { deps, fetchCalls } = bffDeps();
  const localCalls = [];
  const res = new CaptureResponse();
  const req = fakeRequest('GET');
  const url = new URL(`http://hub.test/api/session/prompts?id=${LOCAL_ID}`);

  const returned = forward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), (r, s, u) => {
    localCalls.push(u.searchParams.get('id'));
    return 'local';
  }, deps);

  assert.equal(returned, 'local', 'the local handler\'s own return value is preserved');
  assert.deepEqual(localCalls, [LOCAL_ID]);
  assert.deepEqual(fetchCalls, [], 'a local id must never reach the box');
  assert.equal(res.writableEnded, false, 'the local handler owns the response');
});

test('the registered row dispatches the ?id= value through serveMirrorOrLocal', () => {
  // The REAL registration, lifted from lib/api/sessions.js's split part with its own module seam —
  // the assertion is about the bytes that ship, not about a re-implementation.
  const src = readLogicalSource(path.join(__dirname, '..', 'lib/api/sessions/parts/02-functions.js'));
  const row = /path: '\/api\/session\/prompts', handler: (.*)\n/.exec(src);
  assert.ok(row, 'the prompts row must exist');
  assert.match(row[1], /serveMirrorOrLocal\(req, res, url, url\.searchParams\.get\('id'\)/,
    'the row must pass the ?id= query value as serveMirrorOrLocal\'s encoded session id');
  assert.match(row[1], /_deps\.apiSessionPrompts/, 'the local handler is still apiSessionPrompts');
});

// =============================================================================================
// POST /api/sessions/:id/attention-dismiss
// =============================================================================================

/** The REAL attention-dismiss row, from the real registration (route table + handler). */
function attentionDismissRow() {
  const S = require('../lib/api/sessions/state');
  const part = require('../lib/api/sessions/parts/02-functions');
  const originalRegister = S.registerApiRoutes;
  let rows = null;
  S.registerApiRoutes = (group, list) => { if (group === 'sessions') rows = list; };
  try { part.register(); } finally { S.registerApiRoutes = originalRegister; }
  const row = rows.find((r) => r.regex && r.regex.test(`/api/sessions/${MIRROR_ID}/attention-dismiss`));
  assert.ok(row, 'the attention-dismiss row must be registered');
  return row;
}

test('a MIRROR id forwards the lifecycle verb and the local handler never runs', async () => {
  const S = require('../lib/api/sessions/state');
  const row = attentionDismissRow();
  const forwards = [];
  const localCalls = [];
  const originalCatalog = S.remoteMachineCatalog;
  const originalDeps = S._deps;
  S.remoteMachineCatalog = {
    forwardLifecycleRequest: async (req, res, sessionId, verb) => {
      forwards.push({ sessionId, verb });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, from: 'box' }));
      return true;
    },
  };
  S._deps = { apiSessionAttentionDismiss: (req, res) => { localCalls.push('local'); return 'local'; } };
  try {
    const res = new CaptureResponse();
    const req = fakeRequest('POST', { 'content-type': 'application/json' });
    await row.handler(req, res, new URL(`http://hub.test/api/sessions/${MIRROR_ID}/attention-dismiss`), { '1': MIRROR_ID });
    assert.deepEqual(forwards, [{ sessionId: MIRROR_ID, verb: 'attention-dismiss' }],
      'the box is dialled with the caller\'s id and the attention-dismiss verb');
    assert.deepEqual(localCalls, [], 'no hub-local attention write for a session this hub does not own');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json(), { ok: true, from: 'box' }, 'the box\'s answer is the phone\'s answer');
  } finally {
    S.remoteMachineCatalog = originalCatalog;
    S._deps = originalDeps;
  }
});

test('a LOCAL id is not a mirror — the row falls through to the local handler, id unchanged', async () => {
  const S = require('../lib/api/sessions/state');
  const row = attentionDismissRow();
  const forwards = [];
  const localCalls = [];
  const originalCatalog = S.remoteMachineCatalog;
  const originalDeps = S._deps;
  S.remoteMachineCatalog = {
    forwardLifecycleRequest: async (req, res, sessionId, verb) => { forwards.push({ sessionId, verb }); return false; },
  };
  S._deps = {
    apiSessionAttentionDismiss: (req, res, url, encodedId) => { localCalls.push(encodedId); return 'local'; },
  };
  try {
    const res = new CaptureResponse();
    const req = fakeRequest('POST');
    const handled = await row.handler(req, res, new URL(`http://hub.test/api/sessions/${LOCAL_ID}/attention-dismiss`), { '1': LOCAL_ID });
    assert.equal(handled, 'local', 'the local handler\'s own return value is preserved');
    assert.deepEqual(localCalls, [LOCAL_ID], 'the RAW path segment reaches the handler, exactly as before the forwarding change');
    assert.equal(res.writableEnded, false, 'the local handler owns the response');
  } finally {
    S.remoteMachineCatalog = originalCatalog;
    S._deps = originalDeps;
  }
});

test('the attention-dismiss row forwards the DECODED id and 400s a bad escape', async () => {
  const S = require('../lib/api/sessions/state');
  const row = attentionDismissRow();
  const forwards = [];
  const localCalls = [];
  const originalCatalog = S.remoteMachineCatalog;
  const originalDeps = S._deps;
  S.remoteMachineCatalog = {
    forwardLifecycleRequest: async (req, res, sessionId, verb) => { forwards.push({ sessionId, verb }); return false; },
  };
  S._deps = {
    apiSessionAttentionDismiss: (req, res, url, encodedId) => { localCalls.push(encodedId); return 'local'; },
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
  };
  try {
    // `abc%2Ddef` is ONE path segment whose decoded form is a plain id. The forwarder's mirror lookup
    // is keyed on the real id, so the row must decode before dialling — the park/revive/pin/wake row
    // already does, and this one has to match it.
    const res = new CaptureResponse();
    const handled = await row.handler(fakeRequest('POST'), res,
      new URL('http://hub.test/api/sessions/abc%2Ddef/attention-dismiss'), { '1': 'abc%2Ddef' });
    assert.deepEqual(forwards, [{ sessionId: 'abc-def', verb: 'attention-dismiss' }],
      'the DECODED id reaches the forwarder, not the raw segment');
    assert.equal(handled, 'local', 'a non-mirror id falls through to the local handler');
    assert.deepEqual(localCalls, ['abc%2Ddef'], 'the local handler keeps the RAW segment — it decodes itself');
    assert.equal(res.writableEnded, false, 'the local handler owns the response');

    // A malformed escape is answered 400 with the shared error shape BEFORE any lookup: a raw id can
    // never reach the forwarder, and it can never reach the local writer either.
    const badRes = new CaptureResponse();
    await row.handler(fakeRequest('POST'), badRes,
      new URL('http://hub.test/api/sessions/%E0%A4%A/attention-dismiss'), { '1': '%E0%A4%A' });
    assert.equal(badRes.status, 400, `an undecodable id is a 400: ${badRes.raw}`);
    assert.deepEqual(badRes.json(), { ok: false, error: 'invalid_session_id' });
    assert.equal(forwards.length, 1, 'no lookup was attempted for the undecodable id');
  } finally {
    S.remoteMachineCatalog = originalCatalog;
    S._deps = originalDeps;
  }
});

// ---------------------------------------------------------------------------------------------
// The forwarder half of attention-dismiss.
//
// lib/remote-machine-catalog-forward.js's forwardLifecycleRequest gates the verbs it forwards. The call
// site in lib/api/sessions/parts/02-functions.js passes 'attention-dismiss', so if that verb list ever
// loses it, the forwarder answers false and the row above falls through to the LOCAL handler — the
// forwarding half silently stops happening. This test pins that the forwarder dials the box for it.
// ---------------------------------------------------------------------------------------------
test('the lifecycle forwarder dials the box for the attention-dismiss verb', async () => {
  const catalog = require('../lib/remote-machine-catalog');
  const machine = { instanceId: BOX_ID, displayName: BOX_NAME, url: BOX_URL, enabled: true, health: 'reachable' };
  const calls = [];
  catalog._resetForTests();
  const deps = {
    registry: { listMachines: () => ({ machines: [machine], hubNetworkSuspect: false }) },
    link: {
      openLink: (row) => ({ machineInstanceId: row.instanceId }),
      requestSessionList: async () => ({ ok: true, rows: [{ id: MIRROR_ID, label: 'Box', type: 'pty', status: 'running' }], frame: {} }),
    },
    localSession: () => false,
    localInstanceId: () => 'hub-instance-1',
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => 1000,
    log: { warn() {}, error() {}, log() {} },
  };
  catalog.configure(deps);
  await catalog.fetchCatalog(BOX_ID, deps);
  deps.proxy = {
    forwardMachineHttp: async (call) => {
      calls.push(call);
      return { ok: true, status: 200, text: '{"ok":true}' };
    },
  };
  const req = Readable.from([Buffer.from(JSON.stringify({ dismissed: true }), 'utf8')]);
  req.method = 'POST';
  req.headers = {};
  const res = new CaptureResponse();
  try {
    const handled = await catalog.forwardLifecycleRequest(req, res, MIRROR_ID, 'attention-dismiss', deps);
    assert.equal(handled, true, 'the forwarder owns the request for a mirror id');
    assert.equal(calls.length, 1, 'exactly one dial');
    assert.equal(calls[0].pathname, `/api/sessions/${MIRROR_ID}/attention-dismiss`);
    assert.equal(calls[0].method, 'POST');
  } finally {
    catalog._resetForTests();
  }
});

// =============================================================================================
// The queue verbs
// =============================================================================================

/** The four REAL api-prompts.js handlers, sliced from the shipped source and rebuilt with stubs. */
function queueHandlers() {
  const source = readLogicalSource(path.join(__dirname, '..', 'api-prompts.js'));
  const slice = (name) => extractFunctionSource(source, name, { sourcePath: path.join(__dirname, '..', 'api-prompts.js') }).text;
  // The dispatch set is module scope in the shipped file. source-slice's kinds are functions only,
  // so the declaration line is lifted by pattern — the harness then drives the REAL set, never a
  // re-typed copy that could drift from the shipped one.
  const dispatchSet = /^const QUEUE_DISPATCH_ACTIONS = .*$/m.exec(source);
  assert.ok(dispatchSet, 'api-prompts.js must declare QUEUE_DISPATCH_ACTIONS at module scope');
  const body = [
    dispatchSet[0],
    // The draft PUT's merge is shipped logic too (it is what keeps a stored `sent` from being
    // un-sent by a stale client write), so it is lifted rather than re-implemented.
    slice('queueDraftStatusTimestamp'),
    slice('mergeQueueDraftItemsByStatusTimestamp'),
    slice('handleGetQueueDraft'),
    slice('handleSaveQueueDraft'),
    slice('handleDeleteQueueDraft'),
    slice('handleQueueAction'),
    'return { handleGetQueueDraft, handleSaveQueueDraft, handleDeleteQueueDraft, handleQueueAction };',
  ].join('\n');
  // eslint-disable-next-line no-new-func -- whitebox: the shipped source, driven with stub collaborators
  return new Function(
    'queueRemoteRefusal', 'jsonResponse', 'db', '_getPublishedSetting', 'overlayQueueDraftStatuses',
    'queueEngine', 'readBody', 'promptRouteError', 'queueDraftStore',
    body,
  );
}

/** The hub row the serving CTM already holds for MIRROR_ID — the pre-existing state the draft test is about. */
function seedDraft() {
  return {
    items: [
      { id: 'p1', type: 'prompt', promptId: 7, text: 'stranded item', status: 'sent', statusUpdatedAt: 2000 },
      { id: 'p2', type: 'image', path: '/tmp/one.png', status: 'pending' },
    ],
    mode: 'manual',
    savedAt: 1000,
  };
}

/**
 * One stub world.
 *   `mirror`          what the shipped guard answers for MIRROR_ID.
 *   `seededSettings`  rows this CTM ALREADY holds, keyed by setting name (the pre-existing state the
 *                     regression made unreachable).
 *   `hubQueue`        the hub's own LIVE queue for the id — `queueEngine.getState`.
 *   `savedQueue`      the hub's persisted queue for the id — `queueEngine.getPersistedState`.
 * Recording: `engineCalls` is every engine call in order, `queueReads` is the `getState` /
 * `getPersistedState` subset (the dispatch gate probes through both, and `dispatched` below is the
 * complement — the verbs that can mark an item sent). `store` is the stub DB, so a write is visible
 * as the row the next read returns.
 */
function queueWorld({ mirror, seededSettings = {}, hubQueue = null, savedQueue = null } = {}) {
  const answers = [];
  const engineCalls = [];
  const queueReads = [];
  const settings = [];
  const store = new Map(Object.entries(seededSettings));
  const build = queueHandlers();
  const call = (name, ...args) => { engineCalls.push([name, ...args]); return null; };
  const handlers = build(
    (sessionId) => queueRemoteRefusal(sessionId, {
      getMirrorSessionMachine: (id) => (mirror && id === MIRROR_ID ? { machineInstanceId: BOX_ID, machineName: BOX_NAME } : null),
    }),
    (res, status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); answers.push(status); },
    {
      setSetting: async (key, value) => { settings.push(key); store.set(key, value); },
      // An empty draft / DELETE removes the row.
      deleteSetting: async (key) => { settings.push(key); store.delete(key); },
    },
    (key, fallback) => { settings.push(key); return store.has(key) ? store.get(key) : fallback; },
    (draft) => draft,
    {
      getItemStatusMap: (id) => { call('getItemStatusMap', id); return {}; },
      getState: (id) => { call('getState', id); queueReads.push(['getState', id]); return hubQueue; },
      getPersistedState: (id) => { call('getPersistedState', id); queueReads.push(['getPersistedState', id]); return savedQueue; },
      wake: (id, why) => call('wake', id, why),
      skip: (id) => call('skip', id),
      start: (id) => call('start', id),
      resume: (id) => call('resume', id),
      pause: (id) => call('pause', id),
      stop: (id) => call('stop', id),
      setMode: (id, mode) => call('setMode', id, mode),
      removeItem: (id, itemId) => call('removeItem', id, itemId),
      reorderItems: (id, ids) => call('reorderItems', id, ids),
    },
    // The real readBody, over the test's own request stream: a PUT's `items` are the bytes the caller
    // sent, never a fixture — which is the whole point of the draft test's PUT arm.
    async (req) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    },
    (res, error) => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(error) })); },
    require('../lib/queue-draft-store'),
  );
  return {
    ...handlers,
    answers,
    engineCalls,
    queueReads,
    settings,
    store,
    res: () => new CaptureResponse(),
  };
}

/** The engine calls that can MUTATE a queue — `engineCalls` minus the three probe/read verbs. */
function dispatched(world) {
  return world.engineCalls.filter(([name]) => !['getState', 'getPersistedState', 'getItemStatusMap'].includes(name));
}

test('the hub serves, merges and resets the queue draft it ALREADY holds for a MIRROR id', async () => {
  const key = `queue_draft_${MIRROR_ID}`;

  // GET — the stored row is READ, never refused, and never rewritten (a read-only projection).
  const get = queueWorld({ mirror: true, seededSettings: { [key]: seedDraft() } });
  const getRes = get.res();
  await get.handleGetQueueDraft(fakeRequest('GET'), getRes, MIRROR_ID);
  assert.equal(getRes.status, 200, `GET must serve the hub's own row: ${getRes.raw}`);
  assert.deepEqual(getRes.json().items, seedDraft().items, 'the stored items come back');
  assert.deepEqual(get.settings, [key], 'exactly one read of the hub row — a GET writes nothing');
  assert.equal(get.store.get(key).items.length, 2, 'the stored row is untouched by the read');

  // PUT — merges into the stored row (a stale client write cannot un-send an item) and writes it back.
  const put = queueWorld({ mirror: true, seededSettings: { [key]: seedDraft() } });
  const putRes = put.res();
  await put.handleSaveQueueDraft(fakeRequest('PUT', {}, {
    items: [
      { id: 'p1', type: 'prompt', promptId: 7, text: 'stranded item', status: 'pending', statusUpdatedAt: 1000 },
      { id: 'p3', type: 'prompt', promptId: 9, status: 'pending' },
    ],
    mode: 'auto',
    savedAt: 3000,
  }), putRes, MIRROR_ID);
  assert.equal(putRes.status, 200, `PUT must write the hub row: ${putRes.raw}`);
  assert.deepEqual(putRes.json(), { ok: true });
  const written = put.store.get(key);
  assert.deepEqual(written.items.map((item) => item.id), ['p1', 'p3'], 'the incoming items are the merge result');
  assert.equal(written.items[0].status, 'sent', 'the newer stored status wins over the stale incoming one');
  assert.equal(written.mode, 'auto', 'the mode the caller sent lands in the row');
  assert.equal(written.savedAt, 3000);
  assert.deepEqual(put.settings, [key, key], 'one read of the hub row, then one write of it');

  // DELETE — resets the row to the empty manual draft, exactly as for a local id.
  const del = queueWorld({ mirror: true, seededSettings: { [key]: seedDraft() } });
  const delRes = del.res();
  await del.handleDeleteQueueDraft(fakeRequest('DELETE'), delRes, MIRROR_ID);
  assert.equal(delRes.status, 200, `DELETE must reset the hub row: ${delRes.raw}`);
  assert.equal(del.store.has(key), false, 'DELETE removes the hub row (GET then reads the empty default)');

  // No refusal was ever produced on these three routes: 200 is the only status written.
  assert.deepEqual([get.answers, put.answers, del.answers], [[200], [200], [200]]);
});

test('a dispatch verb on a MIRROR id — 404 with no hub queue, 409 with one, never a dispatch', async () => {
  for (const action of ['next', 'start', 'resume']) {
    // No queue on this hub for the id: the tail before the guard answers its own 404 — the client's
    // existing recovery path (root-queue-builder-lifetime.js). The engine's own verb still runs and
    // still answers null, exactly as it did before the guard existed.
    const bare = queueWorld({ mirror: true });
    const bareRes = bare.res();
    await bare.handleQueueAction(fakeRequest('POST'), bareRes, MIRROR_ID, action);
    assert.equal(bareRes.status, 404, `${action}: a queue-less mirror id keeps its 404: ${bareRes.raw}`);
    assert.equal(bareRes.json().error, 'No queue for this session');
    assert.deepEqual(bare.queueReads, [['getState', MIRROR_ID], ['getPersistedState', MIRROR_ID], ['getPersistedState', MIRROR_ID]],
      `${action}: the gate probed, found nothing, and the tail read the persisted queue for itself`);
    assert.equal(dispatched(bare).length, 1, `${action}: the engine's own verb still ran, as it did before the guard`);

    // A queue this hub actually holds — live or persisted — is the one pair that can mark an item
    // sent with no send function (queue-engine.js sendNext), so it is the one pair that is refused.
    for (const [label, held] of [
      ['live', { hubQueue: { sessionId: MIRROR_ID, status: 'running', items: [] } }],
      ['persisted', { savedQueue: { sessionId: MIRROR_ID, status: 'done', items: [] } }],
    ]) {
      const world = queueWorld({ mirror: true, ...held });
      const res = world.res();
      await world.handleQueueAction(fakeRequest('POST'), res, MIRROR_ID, action);
      assert.equal(res.status, 409, `${action} on a hub-${label} queue must be refused: ${res.raw}`);
      assert.equal(res.json().code, 'queue_remote_session_unsupported');
      assert.deepEqual(dispatched(world), [], `${action}: no engine dispatch for a queue the hub cannot deliver`);
      assert.deepEqual(world.queueReads[0], ['getState', MIRROR_ID], `${action}: the hub-queue gate is what refused`);
    }
  }
});

test('the refusal body is the shipped guard\'s body, driven through the real handler', async () => {
  const world = queueWorld({ mirror: true, hubQueue: { sessionId: MIRROR_ID, status: 'running', items: [] } });
  const res = world.res();
  await world.handleQueueAction(fakeRequest('POST'), res, MIRROR_ID, 'next');
  assert.equal(res.status, 409);
  assert.deepEqual(res.json(), {
    ok: false,
    code: 'queue_remote_session_unsupported',
    error: 'Auto queue is not available for sessions on another machine yet',
    machine: BOX_ID,
    machineName: BOX_NAME,
  });
});

test('skip|pause|stop|mode|remove|reorder on a MIRROR id are never refused', async () => {
  for (const action of ['skip', 'pause', 'stop', 'mode', 'remove', 'reorder']) {
    // A hub queue is present, so the refusal is reachable here — the verb alone decides.
    const world = queueWorld({ mirror: true, hubQueue: { sessionId: MIRROR_ID, status: 'running', items: [] } });
    const res = world.res();
    await world.handleQueueAction(fakeRequest('POST', {}, {}), res, MIRROR_ID, action);
    assert.notEqual(res.status, 409, `${action} is not a dispatch verb — it must not be refused: ${res.raw}`);
    assert.equal(res.status, 404, `${action}: the pre-change tail answer`);
    assert.equal(res.json().error, 'No queue for this session');
  }
});

test('a LOCAL id is unchanged — no refusal, the handler proceeds', async () => {
  const get = queueWorld({ mirror: false });
  const getRes = get.res();
  await get.handleGetQueueDraft(fakeRequest('GET'), getRes, LOCAL_ID);
  assert.equal(getRes.status, 200, 'a local draft read still answers 200');
  assert.deepEqual(get.engineCalls, [['getItemStatusMap', LOCAL_ID]]);

  const del = queueWorld({ mirror: false });
  const delRes = del.res();
  await del.handleDeleteQueueDraft(fakeRequest('DELETE'), delRes, LOCAL_ID);
  assert.equal(delRes.status, 200, 'a local draft delete still answers 200');
  assert.deepEqual(del.settings, [`queue_draft_${LOCAL_ID}`]);

  const action = queueWorld({ mirror: false });
  const actionRes = action.res();
  await action.handleQueueAction(fakeRequest('POST'), actionRes, LOCAL_ID, 'next');
  assert.equal(actionRes.status, 404, 'the local engine still answers its own "No queue for this session"');
  // The one thing the dispatch gate adds on this path is the gate's own probe (getState, then the persisted arm)
  // before the switch — the switch and the tail run exactly as they did, in the same order.
  assert.deepEqual(dispatched(action), [['wake', LOCAL_ID, 'manual-next']], 'the local engine still runs its own wake');
  assert.deepEqual(action.queueReads,
    [['getState', LOCAL_ID], ['getPersistedState', LOCAL_ID], ['getPersistedState', LOCAL_ID]],
    'the gate probes once and the tail still reads the persisted queue for itself');
});

// The native sub-agent clear ROUTE's own body parsing, called directly with a fake req/res. Lives here (beside this file's other sessions-parts
// route tests) so no sub-agent test widens the import reach of lib/api/sessions/** (test-reach-lint).
test('clear body contract — {} group clear, {keys} per-row hide, 400 invalid_keys, 404, 503', async () => {
  const { handleNativeSubagentsClear } = require('../lib/api/sessions/parts/02-functions');
  const { configure } = require('../lib/api/sessions/parts/01-functions');
  const many = (n) => Array.from({ length: n }, (_, i) => `k${i}`);
  // The last three rows are refusal modes, not bodies: THROW = unreadable body, DEAD = no live lead,
  // NORUNTIME = no runtime registered. Everything else is a request body.
  const cases = [
    [undefined, 200, { ok: true, clearedAtMs: 123 }], [{}, 200, { ok: true, clearedAtMs: 123 }],
    [{ keys: ['a', 'b'] }, 200, { ok: true, hidden: 2 }], [{ keys: [] }, 200, { ok: true, hidden: 0 }],
    [{ keys: many(200) }, 200, { ok: true, hidden: 200 }],
    ...[{ keys: 'a' }, { keys: [1] }, { keys: [''] }, { keys: [null] }, { keys: many(201) }].map((b) => [b, 400, { error: 'invalid_keys' }]),
    ['THROW', 400, { error: 'bad_request', reason: 'invalid_json' }], ['DEAD', 404, { error: 'not_found' }], ['NORUNTIME', 503, { error: 'unavailable' }],
  ];
  let sent = null; let leadLive = true; let runtime = null;
  const runtimeStub = { async clear(leadId, options = {}) {
    sent = { leadId, options };
    return Array.isArray(options.keys) ? { hidden: options.keys.length } : { clearedAtMs: 123 };
  } };
  runtime = runtimeStub;
  configure({
    sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
    readJsonRequestBody: async (req) => { if (req._throws) throw new Error('bad json'); return req._body === undefined ? {} : req._body; },
    getSession: (id) => (leadLive && id === 'L' ? { id } : null),
    nativeSubagentRuntime: () => runtime,
  });
  for (const [body, status, expected] of cases) {
    sent = null; leadLive = body !== 'DEAD'; runtime = body === 'NORUNTIME' ? null : runtimeStub;
    const res = {};
    await handleNativeSubagentsClear({ _body: body, _throws: body === 'THROW' }, res, 'L');
    assert.equal(res.statusCode, status, `body=${JSON.stringify(body)} -> ${res.statusCode} ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body, expected);
    const wantOptions = status === 200 ? (body && Array.isArray(body.keys) ? { keys: body.keys } : {}) : null;
    assert.deepEqual(sent && sent.options, wantOptions, 'the runtime sees the parsed body, never a refusal');
  }
  require('../lib/api/sessions/state')._deps = null; // leave no stub deps for any later caller in this process
});
