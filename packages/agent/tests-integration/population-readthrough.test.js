'use strict';

// The memory
// read-through integration proof. Everything is exercised through the REAL surfaces — mcp-server's
// executeTool / lookupMemdaContext, lib/brain-service's readBrain/readApi, the home dispatcher and
// the home HTTP handler — over a DI transport (a stand-in CTM that forwards to the real home
// dispatcher) and a sanctioned isolated brain fixture (tests/helpers/temp-brain-db.js cloneDb).
// No server is listened on, no port is chosen, no peer/DB is copied and no sleep synchronizes
// anything: every assertion is on a value, a count or a protocol order.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const readthrough = require('../memory/population-readthrough');
const storageReads = require('../memory/population-storage-reads');
const { ROUTE_PATH, MAX_BODY_BYTES, handlePopulationReadApi } = require('../http/population-read-api');
const { routeMemdaApi } = require('../api-memda');
const brainService = require('../lib/brain-service');
const mcpServer = require('../mcp-server');
const brainOwnerClient = require('../lib/brain-owner-worker-client');

const PRIMARY = 'primary-1';
const MEMBER = 'member-1';
const DIGEST = 'digest-a';
const TOKEN = 'ctm-test-token';
const HOME_MARKER = 'Orion launch plan with Alice Example';
// The CTM-side read route the member dials (its own CTM), distinct from this machine's home route.
const CTM_READ_PATH = '/api/population/read';

let testDir = null;
let clock = 1_000_000;

function statusBody(runtime = {}) {
  return {
    ok: true,
    runtime: {
      configured: true,
      self: MEMBER,
      roots: [PRIMARY],
      assignmentDigest: DIGEST,
      revision: 3,
      ...runtime,
    },
  };
}

function jsonTransport(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

// The stand-in CTM: it answers the LOCAL status read and forwards every read to the REAL home
// dispatcher. `calls` is the counter the "exactly one primary request / zero recursive requests"
// assertions read.
function createStandInCtm({ status = statusBody(), readOverride = null, statusStatus = 200, digest = DIGEST } = {}) {
  const state = { calls: [], status, readOverride, statusStatus, failTransport: false, digest };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    if (init.signal && init.signal.aborted) { const err = new Error('aborted'); err.name = 'AbortError'; throw err; }
    if (state.failTransport) throw new Error('connect ECONNREFUSED 127.0.0.1:3456');
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === '/api/population/status') return jsonTransport(state.statusStatus, state.status);
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (state.readOverride) return state.readOverride(body, state);
    const outcome = await storageReads.dispatchPopulationRead(body);
    return outcome.ok
      // CTM is the assignment authority: it stamps the digest it pinned (and the operation) on the
      // response the member verifies. The home's own inner envelope carries neither as authority.
      ? jsonTransport(200, { ok: true, operation: outcome.operation, result: outcome.result, assignmentDigest: state.digest })
      : jsonTransport(outcome.status || 500, { ok: false, code: outcome.code, error: outcome.error });
  }
  return {
    state,
    fetch: fetchStub,
    reads: () => state.calls.filter((call) => call.method === 'POST'),
    statuses: () => state.calls.filter((call) => call.path === '/api/population/status'),
  };
}

function installClient(ctm, extra = {}) {
  return readthrough.configureForTests({
    fetch: ctm.fetch,
    baseUrl: 'http://127.0.0.1:3456',
    token: TOKEN,
    now: () => clock,
    // These tests pin the home read-through contract, which is the
    // MEMDA_POOL_MEMORY_FANOUT=0 path; the fan-out has its own tests (population-readthrough-partial).
    env: { MEMDA_POOL_MEMORY_FANOUT: '0' },
    ...extra,
  });
}

// A home-only test still configures the singleton, so an accidental dial would throw here instead of
// reaching a CTM at all (the standalone/legacy shape: no credential, nothing to dial).
function installLegacyClient() {
  return readthrough.configureForTests({
    fetch: async () => { throw new Error('unexpected dial from a home-only test'); },
    baseUrl: 'http://127.0.0.1:3456',
    token: '',
    now: () => clock,
  });
}

function fakeReq({ body, token = 'memda-local-token', host = '127.0.0.1:3457', remoteAddress = '127.0.0.1', headers = {}, raw = null, proof = true } = {}) {
  const chunk = raw === null ? Buffer.from(JSON.stringify(body === undefined ? {} : body)) : Buffer.from(raw);
  const req = Readable.from([chunk]);
  req.method = 'POST';
  req.complete = true;
  const proofHeader = token && proof ? { [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(token) } : {};
  req.headers = { host, ...(token ? { authorization: `Bearer ${token}` } : {}), ...proofHeader, ...headers };
  req.socket = { remoteAddress };
  return req;
}

function fakeRes() {
  const res = {};
  res.status = 0;
  res.body = '';
  res.done = new Promise((resolve) => {
    res.writeHead = (status) => { res.status = status; };
    res.end = (chunk) => { res.body = chunk === undefined ? '' : String(chunk); resolve(); };
  });
  res.json = () => JSON.parse(res.body || 'null');
  return res;
}

function homeCall(body, deps) {
  const req = fakeReq({ body });
  const res = fakeRes();
  return handlePopulationReadApi(req, res, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: 'memda-local-token' }, ...deps })
    .then((handled) => res.done.then(() => ({ handled, status: res.status, body: res.json() })));
}

describe('population read-through (member -> local CTM -> home)', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-population-readthrough-'));
    cloneDb(testDir);
    // The sanctioned isolated-brain fixture for brain-service: the read pool/child roles are not
    // configured in a test process, so the embedded fixture brain is the local read backend.
    brainService.setBrainServiceTestOverride(brain);
    brain.setOwner('name', 'Test User');
    brain.insertMemory({ source: 'slack', source_id: 'orion-1', memory_type: 'message', content: HOME_MARKER, timestamp: new Date().toISOString() });
    brain.insertMemory({ source: 'slack', source_id: 'orion-2', memory_type: 'message', content: 'Orion retrospective notes', timestamp: new Date().toISOString() });
    // A recall-accounted type (memory/recall-accounting.js RECALL_MEMORY_TYPES): the home's
    // memory.search is what records the recall, the member must not record a second one.
    brain.insertMemory({ source: 'diary', source_id: 'orion-3', memory_type: 'agent_diary', content: 'Orion diary entry with Alice Example about the launch', timestamp: new Date().toISOString() });
  });

  after(() => {
    readthrough._resetForTests();
    try { brainService.setBrainServiceTestOverride(null); } catch { /* expected: the override is refused only inside the daemon */ }
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => { clock = 1_000_000; });
  afterEach(() => { readthrough._resetForTests(); });

  it('classifies the local CTM status into legacy | primary | readthrough | unknown', () => {
    assert.equal(readthrough.interpretStatus({ runtime: { configured: false } }).mode, 'legacy');
    assert.equal(readthrough.interpretStatus({ runtime: { configured: true, self: PRIMARY, roots: [PRIMARY] } }).mode, 'primary');
    const member = readthrough.interpretStatus(statusBody());
    assert.equal(member.mode, 'readthrough');
    assert.equal(member.primaryInstanceId, PRIMARY);
    assert.equal(member.assignmentDigest, DIGEST);
    assert.equal(readthrough.interpretStatus({ runtime: { configured: true, self: MEMBER, roots: [] } }).mode, 'unknown');
    assert.equal(readthrough.interpretStatus(statusBody({ assignmentDigest: null })).mode, 'unknown', 'a non-primary assignment with no pinned digest is unreadable, not readable');
    assert.equal(readthrough.interpretStatus(statusBody({ assignmentDigest: 7 })).mode, 'unknown');
    assert.equal(readthrough.interpretStatus({ nope: true }).mode, 'unknown');
    assert.equal(readthrough.interpretStatus(null).mode, 'unknown');
  });

  it('stays local with no CTM credential (standalone legacy) and never dials', async () => {
    const ctm = createStandInCtm();
    installClient(ctm, { token: '' });
    const route = await readthrough.getClient().route();
    assert.equal(route.mode, 'legacy');
    assert.equal(ctm.state.calls.length, 0, 'no credential means no CTM traffic at all');
    assert.equal(await readthrough.remoteMemorySearch({ query: 'Orion' }), null);
    assert.equal((await readthrough.basicToolPrelude('entity_search', { name: 'Orion' })).handled, false);
    assert.equal(await readthrough.readBrainPrelude('listPeople'), null);
  });

  it('refuses a non-loopback CTM base instead of exporting the credential', async () => {
    const ctm = createStandInCtm();
    installClient(ctm, { baseUrl: 'http://ctm.example.com:3456' });
    const route = await readthrough.getClient().route();
    assert.equal(route.mode, 'unknown');
    assert.equal(route.reason, 'population_ctm_base_not_loopback');
    assert.equal(ctm.state.calls.length, 0);
    const outcome = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'population_read_unavailable');
  });

  it('serves the assignment primary locally with zero read requests', async () => {
    const ctm = createStandInCtm({ status: statusBody({ self: PRIMARY }) });
    installClient(ctm);
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 0, 'the primary IS the home: no peer read');
    assert.ok(result.results.some((row) => row.content === HOME_MARKER));
    assert.equal(result.source.readThrough, undefined);
  });

  it('reads memory from the exact primary and returns raw home rows with bounded provenance', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 1, 'EXACTLY one primary request');
    const [call] = ctm.reads();
    assert.equal(call.body.operation, 'memory.search');
    assert.equal(call.body.v, 1);
    assert.equal(call.body.targetInstanceId, PRIMARY);
    assert.equal(call.body.assignmentDigest, DIGEST);
    assert.equal(Object.prototype.hasOwnProperty.call(call.body.payload, 'plugins'), false, 'plugin providers are never forwarded to the home');
    assert.ok(result.results.some((row) => row.content === HOME_MARKER), 'the home row reaches the caller');
    assert.equal(result.source.ok, true);
    assert.equal(result.source.readThrough.ok, true);
    assert.equal(result.source.readThrough.operation, 'memory.search');
    assert.equal(result.source.readThrough.instanceId, PRIMARY);
    assert.equal(typeof result.vector_search_used, 'boolean');
    assert.equal(typeof (result.sources_plugins || {}), 'object', 'the LOCAL plugin fanout runs at the member');
    assert.ok(Array.isArray(result.warnings));
  });

  it('keeps context/knowledge/entities on the home while session legs stay local and untouched', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const context = await mcpServer.lookupMemdaContext({
      query: 'do you know Orion',
      limit: 3,
      force_memory: true,
      include_sessions: false,
      include_ctm_operational: false,
    });
    const operations = ctm.reads().map((call) => call.body.operation);
    assert.deepEqual([...operations].sort(), ['context.entities', 'context.knowledge', 'memory.search']);
    assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER));
    assert.equal(context.sources.memories.readThrough.instanceId, PRIMARY);
    assert.equal(context.sources.knowledge.readThrough.ok, true);
    assert.equal(context.sources.entities.readThrough.ok, true);
    assert.equal(context.sources.entities.source, 'memda-entities');
    // The session leg is local-only: `include_sessions:false` keeps its existing local contract
    // shape, and the home operations above are exactly the three remote legs — no session read was
    // turned into a home read (and no local session behavior changed).
    assert.deepEqual(context.sources.ctm_sessions, { searched: false, count: 0 }, 'the session leg keeps its local opt-out contract and is not turned into a home read');
    assert.deepEqual(context.session_results, []);
    assert.equal(context.ctm_operational_context, null);
  });

  it('routes the closed basic tools and chat/api reads home, and leaves everything else local', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const people = await mcpServer.executeTool('list_people', { limit: 5 });
    assert.equal(ctm.reads().length, 1);
    assert.equal(ctm.reads()[0].body.operation, 'basic.tool');
    assert.equal(ctm.reads()[0].body.payload.name, 'list_people');
    assert.equal(people.readThrough.ok, true);

    const apiRead = await brainService.readApi('people', {});
    assert.equal(ctm.reads().length, 2);
    assert.equal(ctm.reads()[1].body.operation, 'api.read');
    assert.equal(ctm.reads()[1].body.payload.operation, 'people');
    assert.ok(Array.isArray(apiRead));

    const brainRead = await brainService.readBrain('listPeople', [{ limit: 3 }]);
    assert.equal(ctm.reads().length, 3);
    assert.equal(ctm.reads()[2].body.operation, 'brain.read');
    assert.equal(ctm.reads()[2].body.payload.method, 'listPeople');
    assert.ok(Array.isArray(brainRead), 'the home returns the raw array the caller always got');

    const stats = await brainService.readApi('stats', {});
    assert.equal(ctm.reads().length, 3, 'a non-allowlisted read never leaves the machine');
    assert.ok(stats && typeof stats === 'object');
    const localRead = await brainService.readBrain('getDb', []);
    assert.equal(ctm.reads().length, 3);
    assert.equal(typeof localRead.prepare, 'function', 'a non-allowlisted read is still served locally');
  });

  it('refuses to forward mutations, hub tools, notes and unknown methods (client side)', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    for (const name of ['remember', 'memda_memory_record', 'hub_exec', 'hub_mcp_call', 'ask_memda', 'memda_lookup_context', 'brain_stats']) {
      assert.deepEqual(await readthrough.basicToolPrelude(name, {}), { handled: false }, `${name} is never forwarded`);
    }
    assert.equal(ctm.state.calls.length, 0, 'no request was even built for a non-allowlisted tool');
  });

  it('refuses every unknown or forbidden operation on the home side before any dispatch', async () => {
    const calls = [];
    const deps = { rawMemorySearch: async () => { calls.push('search'); return { results: [], source: { ok: true } }; }, brain: brain };
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'ask_memda', payload: { question: 'x' } }, deps)).code, 'population_read_operation_not_allowed');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'memory.search', payload: { query: 'x', plugins: true } }, deps)).code, 'population_read_forbidden_field');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'memory.search', method: 'GET', payload: { query: 'x' } }, deps)).code, 'population_read_forbidden_field');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 2, operation: 'memory.search', payload: { query: 'x' } }, deps)).code, 'population_read_unsupported_version');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'memory.search', payload: [] }, deps)).code, 'population_read_payload_invalid');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'basic.tool', payload: { name: 'ask_memda', args: {} } }, deps)).code, 'population_read_tool_not_allowed');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'brain.read', payload: { method: 'insertMemory', args: [] } }, deps)).code, 'population_read_method_not_allowed');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'api.read', payload: { operation: 'readBody' } }, deps)).code, 'population_read_operation_not_allowed');
    assert.equal((await storageReads.dispatchPopulationRead({ v: 1, operation: 'brain.read', payload: { method: 'listPeople', sql: 'select 1' } }, deps)).code, 'population_read_forbidden_field');
    assert.deepEqual(calls, [], 'a refused request never reads memory');
  });

  it('serves the closed operations through the real home handlers under the internal bypass', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    await readthrough.getClient().route();
    const before = ctm.state.calls.length;
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.ok(result.results.some((row) => row.content === HOME_MARKER));
    assert.equal(ctm.state.calls.length - before, 1, 'the home handler produced ZERO recursive CTM requests');
    assert.equal(readthrough.isHomeRead(), false, 'the internal flag is never set by a wire request');
  });

  it('answers from the local replica, marked partial, when the home is unreachable', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    ctm.state.failTransport = true;
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 0);
    // A local answer is marked partial with the home's typed refusal, NEVER counted as
    // the home's complete answer — and never zero rows for a query the replica can answer.
    assert.equal(result.source.ok, true, 'the LOCAL answer is ok');
    assert.equal(result.source.partial, true, 'the local answer is LOUDLY partial');
    assert.equal(result.source.readThrough.ok, true);
    assert.equal(result.source.readThrough.partial, true);
    assert.equal(result.source.readThrough.home_refusal, 'population_read_unavailable');
    assert.ok(result.results.length > 0, 'the local brain holds Orion rows and answers with them');
    assert.ok(result.results.some((row) => row.content === HOME_MARKER), 'the replica row reaches the caller');
  });

  it('reports a typed partial when CTM refuses the read', async () => {
    const ctm = createStandInCtm({ readOverride: () => jsonTransport(409, { ok: false, code: 'population_digest_stale' }) });
    installClient(ctm);
    const outcome = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'population_digest_stale');
  });

  it('refuses a response whose assignment digest moved, and re-reads the status afterwards', async () => {
    const ctm = createStandInCtm({ readOverride: (body) => jsonTransport(200, { ok: true, operation: body.operation, result: { results: [] }, assignmentDigest: 'digest-b' }) });
    installClient(ctm);
    const first = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(first.ok, false);
    assert.equal(first.code, 'population_read_digest_mismatch');
    const statusBefore = ctm.statuses().length;
    await readthrough.getClient().route();
    assert.equal(ctm.statuses().length, statusBefore + 1, 'a mismatch invalidates the cached routing snapshot');
  });

  it('refuses a response that carries no (or a non-string) assignment digest, and one for another operation', async () => {
    for (const [label, response] of [
      ['missing', { ok: true, operation: 'memory.search', result: { results: [] } }],
      ['non-string', { ok: true, operation: 'memory.search', result: { results: [] }, assignmentDigest: 7 }],
      ['empty', { ok: true, operation: 'memory.search', result: { results: [] }, assignmentDigest: '   ' }],
    ]) {
      const ctm = createStandInCtm({ readOverride: (body) => jsonTransport(200, { ...response, operation: response.operation || body.operation }) });
      installClient(ctm);
      const outcome = await readthrough.getClient().read('memory.search', { query: 'Orion' });
      assert.equal(outcome.ok, false, `${label} digest is never a clean result`);
      assert.equal(outcome.code, 'population_read_digest_missing', label);
      assert.equal(outcome.result, undefined);
      const statusBefore = ctm.statuses().length;
      await readthrough.getClient().route();
      assert.equal(ctm.statuses().length, statusBefore + 1, `${label}: the cached snapshot was invalidated`);
    }

    const wrongOperation = createStandInCtm({ readOverride: () => jsonTransport(200, { ok: true, operation: 'context.entities', result: { results: [] }, assignmentDigest: DIGEST }) });
    installClient(wrongOperation);
    const mismatch = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'population_read_operation_mismatch');

    const noOperation = createStandInCtm({ readOverride: () => jsonTransport(200, { ok: true, result: { results: [] }, assignmentDigest: DIGEST }) });
    installClient(noOperation);
    const unnamed = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(unnamed.ok, true, 'an unnamed operation is accepted: CTM need not echo it');
    assert.deepEqual(unnamed.result, { results: [] });
  });

  it('answers locally, marked partial, when CTM reports a non-primary assignment with no pinned digest', async () => {
    const ctm = createStandInCtm({ status: statusBody({ assignmentDigest: null }) });
    installClient(ctm);
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 0);
    assert.equal(result.source.ok, true);
    assert.equal(result.source.partial, true);
    assert.equal(result.source.readThrough.ok, true);
    assert.equal(result.source.readThrough.partial, true);
    assert.equal(result.source.readThrough.home_refusal, 'population_read_unavailable');
    assert.ok(result.results.length > 0, 'an unreadable assignment still answers from the local replica');
  });

  it('propagates a caller abort and bounds the request and response sizes', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const controller = new AbortController();
    controller.abort();
    const aborted = await readthrough.getClient().read('memory.search', { query: 'Orion' }, { signal: controller.signal });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.code, 'population_read_aborted');

    const oversize = await readthrough.getClient().read('memory.search', { query: 'x'.repeat(MAX_BODY_BYTES + 1) });
    assert.equal(oversize.ok, false);
    assert.equal(oversize.code, 'population_read_request_too_large');

    const bigCtm = createStandInCtm({ readOverride: () => jsonTransport(200, { ok: true, operation: 'memory.search', result: { results: [], pad: 'y'.repeat(3 * 1024 * 1024) } }) });
    installClient(bigCtm);
    const tooLarge = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.code, 'population_read_response_too_large');
  });

  it('gates the local home route on loopback + the local Memda token', async () => {
    installLegacyClient();
    const token = 'memda-local-token';
    const okReq = fakeReq({ body: { v: 1, operation: 'memory.search', payload: { query: 'Orion' } } });
    const okRes = fakeRes();
    await handlePopulationReadApi(okReq, okRes, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: token } });
    await okRes.done;
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json().ok, true);
    assert.ok(okRes.json().result.results.some((row) => row.content === HOME_MARKER));

    // A documentation-only (RFC 5737) remote peer on a reserved (RFC 2606) host: still a real
    // NON-loopback principal, so the local-only route refuses it with 403 before any dispatch.
    const remote = fakeReq({ body: { v: 1, operation: 'memory.search', payload: { query: 'Orion' } }, remoteAddress: '203.0.113.44', host: 'reader.example.test:3457' });
    const remoteRes = fakeRes();
    await handlePopulationReadApi(remote, remoteRes, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: token } });
    await remoteRes.done;
    assert.equal(remoteRes.status, 403);
    assert.equal(remoteRes.json().code, 'loopback_required');

    const noToken = fakeReq({ body: {}, token: 'wrong' });
    const noTokenRes = fakeRes();
    await handlePopulationReadApi(noToken, noTokenRes, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: {} });
    await noTokenRes.done;
    assert.equal(noTokenRes.status, 503);
    assert.equal(noTokenRes.json().code, 'memda_token_unconfigured');

    const missing = fakeReq({ body: {}, token: '' });
    const missingRes = fakeRes();
    await handlePopulationReadApi(missing, missingRes, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: token } });
    await missingRes.done;
    assert.equal(missingRes.status, 401);
    assert.equal(missingRes.json().code, 'memda_token_required');

    const wrong = fakeReq({ body: {}, token: 'nope' });
    const wrongRes = fakeRes();
    await handlePopulationReadApi(wrong, wrongRes, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: token } });
    await wrongRes.done;
    assert.equal(wrongRes.status, 403);
    assert.equal(wrongRes.json().code, 'memda_token_invalid');

    // The right bearer is not enough: a proxy relays it for remote callers. Without the proof, or with a
    // proof forged under another token, the read is refused and the body carries no proof material.
    for (const [label, extra] of [['no proof', { proof: false }], ['forged proof', { proof: false, headers: { [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof('attacker-token') } }]]) {
      const unproven = fakeReq({ body: {}, token, ...extra });
      const unprovenRes = fakeRes();
      await handlePopulationReadApi(unproven, unprovenRes, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: token } });
      await unprovenRes.done;
      assert.equal(unprovenRes.status, 403, label);
      assert.deepEqual(unprovenRes.json(), { ok: false, code: 'internal_caller_proof_required' }, label);
    }
  });

  it('bounds the home body (64 KiB) and the home result (2 MiB) and answers 400 for an unknown op', async () => {
    installLegacyClient();
    const big = await homeCall({ v: 1, operation: 'memory.search', payload: { query: 'x'.repeat(MAX_BODY_BYTES + 1) } });
    assert.equal(big.status, 413);
    assert.equal(big.body.code, 'population_read_request_too_large');

    const huge = await homeCall({ v: 1, operation: 'memory.search', payload: { query: 'Orion' } }, {
      dispatch: { rawMemorySearch: async () => ({ results: [{ id: 'x', content: 'z'.repeat(3 * 1024 * 1024) }], source: { ok: true } }) },
    });
    assert.equal(huge.status, 413);
    assert.equal(huge.body.code, 'population_read_result_too_large');

    const unknown = await homeCall({ v: 1, operation: 'ask_memda', payload: { question: 'x' } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.code, 'population_read_operation_not_allowed');
    assert.equal(unknown.body.result, undefined, 'a refusal carries no result');
  });

  it('records the recall at the home and not at the leaf', async () => {
    const recalls = [];
    brainOwnerClient.setSharedBrainOwnerClient({
      markMemoriesRecalled: async (ids, options) => { recalls.push({ ids: [...ids], options }); return { touched: ids.length }; },
    });
    try {
      const ctm = createStandInCtm();
      installClient(ctm);
      const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
      assert.ok(result.results.length >= 1);
      assert.equal(ctm.reads().length, 1);
      assert.equal(recalls.length, 1, 'exactly one recall record — the home recorded it');
      assert.ok(recalls[0].ids.length >= 1);
    } finally {
      brainOwnerClient.setSharedBrainOwnerClient(null);
    }
  });

  it('reports only a VERIFIED assignment digest from the home, never an echo of the request', async () => {
    installLegacyClient();
    const echoed = await homeCall({ v: 1, operation: 'memory.search', payload: { query: 'Orion' }, assignmentDigest: 'caller-supplied' });
    assert.equal(echoed.status, 200);
    assert.equal(echoed.body.assignmentDigest, null, 'the home is not the assignment authority: an unverified request digest is never its answer');
    assert.equal(echoed.body.operation, 'memory.search');
    const verified = await homeCall(
      { v: 1, operation: 'memory.search', payload: { query: 'Orion' }, assignmentDigest: 'caller-supplied' },
      { dispatch: { currentAssignmentDigest: () => DIGEST } },
    );
    assert.equal(verified.body.assignmentDigest, DIGEST, 'an injected verifier is the only source of the home digest');
  });

  it('serves memda://profile/compact from the home on a member, locally on the primary, and from the local profile on a home fault', async () => {
    const ctm = createStandInCtm({
      readOverride: (body) => jsonTransport(200, { ok: true, operation: body.operation, result: { owner: 'HOME-PRIMARY', aspects: {}, evidence: [], updated_at: 'home' }, assignmentDigest: DIGEST }),
    });
    installClient(ctm);
    const resource = await mcpServer.readMcpResource('memda://profile/compact');
    assert.equal(resource.mimeType, 'application/json');
    assert.equal(ctm.reads().length, 1, 'EXACTLY one primary request for the profile resource');
    assert.equal(ctm.reads()[0].body.operation, 'basic.tool');
    assert.equal(ctm.reads()[0].body.payload.name, 'memda_user_profile');
    assert.equal(ctm.reads()[0].body.payload.args.limit, 6);
    assert.equal(JSON.parse(resource.text).owner, 'HOME-PRIMARY', 'the resource is the home profile, not a local computation');

    const primary = createStandInCtm({ status: statusBody({ self: PRIMARY }) });
    installClient(primary);
    const localResource = await mcpServer.readMcpResource('memda://profile/compact');
    assert.equal(primary.reads().length, 0, 'on the primary the profile resource stays local');
    assert.equal(JSON.parse(localResource.text).owner, 'Test User');

    const down = createStandInCtm();
    installClient(down);
    down.state.failTransport = true;
    const unavailable = await mcpServer.readMcpResource('memda://profile/compact');
    assert.equal(JSON.parse(unavailable.text).owner, 'Test User', 'a home fault is answered with the LOCAL profile, marked partial');
  });

  // The personal_facts
  // aspect rides the EXISTING profileLeg read-through — served by the home on a member, and falling
  // back to the member's own local profile read when the home refuses. All values are SYNTHETIC.
  it('the personal_facts aspect is served by profileLeg on a member and falls back to local on a home refusal', async () => {
    const ADDRESS = '1 Example Street, Springfield';
    brain.getDb().prepare(`INSERT INTO knowledge
        (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, subject_entity_id)
      VALUES ('ac2c-adr','personal','Test User','home address',?,0.9,'2026-10-16','2026-10-16','active','ent-ac2c')`).run(ADDRESS);
    const slotValue = (profile, slot) => (profile?.personal_facts?.slots || []).find(entry => entry.slot === slot)?.value;

    const ctm = createStandInCtm();
    installClient(ctm);
    const served = await readthrough.profileLeg(
      { aspects: ['personal_facts'], limit: 4 },
      (args) => mcpServer.buildUserProfile(args),
    );
    assert.equal(ctm.reads().length, 1, 'EXACTLY one home request for the profile leg');
    assert.equal(ctm.reads()[0].body.operation, 'basic.tool');
    assert.equal(ctm.reads()[0].body.payload.name, 'memda_user_profile');
    assert.deepEqual(ctm.reads()[0].body.payload.args.aspects, ['personal_facts']);
    assert.equal(slotValue(served.profile, 'adr.home'), ADDRESS, 'the member serves the aspect from the home');
    assert.ok(served.readThrough, 'a home-served profile carries read-through provenance');

    const down = createStandInCtm();
    installClient(down);
    down.state.failTransport = true;
    const local = await readthrough.profileLeg(
      { aspects: ['personal_facts'], limit: 4 },
      (args) => mcpServer.buildUserProfile(args),
    );
    assert.equal(slotValue(local.profile, 'adr.home'), ADDRESS,
      'a home refusal is answered by the member\'s own local profile read');
    assert.equal(local.readThrough && local.readThrough.partial, true, 'the local answer is marked partial');
    assert.equal(local.readThrough && local.readThrough.answered_by, 'local-replica');
  });

  it('never lets a wire body set the internal home-read flag', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const outcome = await readthrough.getClient().read('memory.search', { query: 'Orion' });
    assert.equal(outcome.handled, true);
    assert.equal(readthrough.isHomeRead(), false);
    const forged = await homeCall({ v: 1, operation: 'memory.search', payload: { query: 'Orion' }, home: true });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.code, 'population_read_forbidden_field');
    assert.equal(readthrough.isHomeRead(), false);
  });

  // The route must be
  // reachable through PRODUCTION dispatch — api-memda's routeMemdaApi, the wrapper server.js calls —
  // not only through a direct handler call. `/api/memda/mcp/population-read` never matches
  // handleMemdaApi's `/api/memda` prefix guard, so before the fix the route fell through to that
  // function's 404 ("Not found") and http/mcp-api.js's copy of the route
  // was unreachable. Both tests below answer 404 without routeMemdaApi's dispatch line.
  it('dispatches the home route through routeMemdaApi and refuses an unauthenticated loopback POST with a typed 401/503, never 404', async () => {
    installLegacyClient();
    const req = fakeReq({ token: '' });
    const res = fakeRes();
    const handled = routeMemdaApi(req, res, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`));
    // Production composition (server.js:358-363): a `false` from routeMemdaApi IS the terminal
    // `404 {"error":"Not found"}` the hub observed, so the test models that fallback here and fails
    // on the STATUS (404) rather than hanging on a response nobody writes.
    if (handled === false) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not found' })); }
    await res.done;
    assert.notEqual(res.status, 404, `production dispatch must reach the home handler, not the /api/memda fall-through 404 (got ${res.status} ${res.body})`);
    assert.ok(res.status === 401 || res.status === 503, `expected a typed refusal (401/503), got ${res.status} ${res.body}`);
    assert.equal(handled, true, 'routeMemdaApi claims the path it dispatched');
    const body = res.json();
    assert.equal(body.ok, false);
    assert.ok(body.code === 'memda_token_required' || body.code === 'memda_token_unconfigured', `unexpected refusal code ${body.code}`);
  });

  describe('a token-authenticated read through the production dispatcher', () => {
    const PRODUCTION_TOKEN = 'memda-local-token';
    let savedToken;
    before(() => {
      savedToken = process.env.MEMDA_API_TOKEN;
      process.env.MEMDA_API_TOKEN = PRODUCTION_TOKEN;
    });
    after(() => {
      if (savedToken === undefined) delete process.env.MEMDA_API_TOKEN;
      else process.env.MEMDA_API_TOKEN = savedToken;
    });

    it('answers a real memory.search from the home (200, JSON boolean ok, servedBy home), never 404', async () => {
      installLegacyClient();
      const req = fakeReq({ body: { v: 1, operation: 'memory.search', payload: { query: 'x', limit: 1 } } });
      const res = fakeRes();
      const handled = routeMemdaApi(req, res, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`));
      assert.equal(handled, true);
      await res.done;
      assert.notEqual(res.status, 404, 'the production dispatcher must reach the home handler');
      const body = res.json();
      assert.equal(typeof body.ok, 'boolean');
      assert.equal(res.status, 200, `expected the home to serve the read, got ${res.status} ${JSON.stringify(body)}`);
      assert.equal(body.ok, true);
      assert.equal(body.servedBy, 'home');
      assert.equal(body.operation, 'memory.search');
    });
  });

  it('is reachable through the production dispatcher, which carries the home handler its DI deps (no process.env token)', async () => {
    installLegacyClient();
    const req = fakeReq({ body: { v: 1, operation: 'memory.search', payload: { query: 'Orion' } } });
    const res = fakeRes();
    // DI only: an isolated test process has no `process.env.MEMDA_API_TOKEN`, so the dispatcher is
    // given the home handler's own dependency object (its env token + dispatch) instead of mutating
    // global env. The REAL route still enforces its loopback + exact-bearer gate on the raw request.
    const handled = routeMemdaApi(req, res, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), {
      populationRead: { env: { MEMDA_API_TOKEN: 'memda-local-token' } },
    });
    assert.equal(handled, true);
    await res.done;
    assert.equal(res.status, 200);
    assert.equal(res.json().servedBy, 'home');
  });

  it('forwards the local knowledge search its query/limit/embedding budget and the source budget to the deadline', async () => {
    installLegacyClient();
    const searches = [];
    const deadlines = [];
    const facts = [{ id: 'k1', content: 'Orion launch plan' }];
    const result = await readthrough.searchKnowledgeLeg(
      /* fake-clock: these budgets are arguments to the INJECTED deps.withDeadline — observed data, no real timer */
      { query: 'Orion', limit: 7, embeddingTimeoutMs: 1234, sourceTimeoutMs: 4321 },
      {
        searchKnowledge: (args) => { searches.push(args); return Promise.resolve(facts); },
        withDeadline: (factory, timeoutMs, fallbackFactory) => { deadlines.push({ timeoutMs, fallbackFactory }); return factory(); },
      });
    /* fake-clock: records what the injected deps.withDeadline received; the client clock is injected as now: () => clock */
    assert.deepEqual(searches, [{ query: 'Orion', limit: 7, embeddingTimeoutMs: 1234, context_selection: true }],
      'this leg IS the auto-context knowledge read: the current-state selection is fixed, never a caller switch');
    assert.equal(deadlines.length, 1, 'the local search is bounded by exactly one source deadline');
    assert.equal(deadlines[0].timeoutMs, 4321);
    assert.equal(typeof deadlines[0].fallbackFactory, 'function');
    assert.deepEqual(result.facts, facts);
    assert.equal(result.remote, false, 'a local fallback is never dressed up as the home result');
    assert.equal(result.readThrough, null);
  });

  it('keeps the local knowledge timeout payload typed and exact, and defaults the limit to 5', async () => {
    installLegacyClient();
    const searches = [];
    const result = await readthrough.searchKnowledgeLeg(
      /* fake-clock: budgets are forwarded to the injected deps.withDeadline, which this test supplies instead of a timer */
      { query: 'Orion', embeddingTimeoutMs: 25, sourceTimeoutMs: 50 },
      {
        searchKnowledge: (args) => { searches.push(args); return Promise.resolve([]); },
        // Start-then-expire, mirroring the real deadline's observables without a clock: the local
        // search runs first and the typed expiry payload is what the leg then reports.
        withDeadline: async (factory, timeoutMs, fallbackFactory) => {
          await factory();
          return fallbackFactory({ duration_ms: 51, timeout_ms: timeoutMs });
        },
      });
    /* fake-clock: expected record of the injected deps.withDeadline args; the client clock is now: () => clock */
    assert.deepEqual(searches, [{ query: 'Orion', limit: 5, embeddingTimeoutMs: 25, context_selection: true }], 'the default limit is 5 and the current-state selection is fixed');
    assert.deepEqual(result.facts, {
      timed_out: true,
      duration_ms: 51,
      timeout_ms: 50,
      reason: 'knowledge_search_timeout',
      error: 'Knowledge search exceeded 50ms',
    });
    assert.equal(result.remote, false);
  });

  it('runs the local search on a home fault and never on a home success (its own deadline included)', async () => {
    let localCalls = 0;
    const localFacts = [{ id: 'local-k1', content: 'Orion local knowledge' }];
    const deps = {
      searchKnowledge: () => { localCalls += 1; return Promise.resolve(localFacts); },
      // The local path (a home fault) DOES open its source deadline: the stub runs the factory so the
      // local search is observed, instead of throwing on a path that now legitimately runs.
      withDeadline: (factory) => { localCalls += 1; return factory(); },
    };

    const ctm = createStandInCtm({
      readOverride: (body) => jsonTransport(200, { ok: true, operation: body.operation, result: { facts: [{ id: 'home-k1' }] }, assignmentDigest: DIGEST }),
    });
    installClient(ctm);
    /* fake-clock: budgets feed the injected deps.withDeadline below (a stub, not a native timer); client clock is now: () => clock */
    const success = await readthrough.searchKnowledgeLeg({ query: 'Orion', limit: 5, embeddingTimeoutMs: 10, sourceTimeoutMs: 20 }, deps);
    assert.deepEqual(success.facts, [{ id: 'home-k1' }]);
    assert.equal(success.remote, true, 'the caller recall rule reads this flag');
    assert.equal(success.readThrough.ok, true);
    assert.equal(success.readThrough.operation, 'context.knowledge');
    assert.equal(success.readThrough.instanceId, PRIMARY);
    assert.equal(localCalls, 0);
    assert.equal(ctm.reads().length, 1);
    assert.equal(ctm.reads()[0].body.operation, 'context.knowledge');

    const down = createStandInCtm({
      readOverride: () => jsonTransport(500, { ok: false, code: 'population_read_unavailable' }),
    });
    installClient(down);
    const failed = await readthrough.searchKnowledgeLeg({ query: 'Orion' }, deps);
    assert.deepEqual(failed.facts, localFacts, 'a home fault runs the local search and returns its facts');
    assert.equal(failed.remote, false, 'local facts are never reported as the home result');
    assert.equal(failed.readThrough.ok, true);
    assert.equal(failed.readThrough.partial, true);
    assert.equal(failed.readThrough.home_refusal, 'population_read_unavailable');
    assert.equal(failed.coverage.gaps[0].code, 'home_unavailable');
    assert.ok(localCalls > 0, 'the local search (and its source deadline) ran on the home fault');
  });

  it('fixes the current-state knowledge selection at the home and refuses a caller-supplied switch', async () => {
    const calls = [];
    const recalls = [];
    const deps = {
      brain: { searchKnowledge: async (args) => { calls.push(args); return [{ id: 'k-home' }]; } },
      recordKnowledgeRecall: async (ids) => { recalls.push([...ids]); },
    };
    const served = await storageReads.dispatchPopulationRead({ v: 1, operation: 'context.knowledge', payload: { query: 'Orion', limit: 5 } }, deps);
    assert.equal(served.ok, true);
    assert.deepEqual(calls, [{ query: 'Orion', limit: 5, context_selection: true }],
      'the home applies the current-state selection itself; the wire payload stays the closed {query, limit} projection');
    assert.deepEqual(recalls, [['k-home']], 'the home records the knowledge recall itself');

    const widened = await storageReads.dispatchPopulationRead({ v: 1, operation: 'context.knowledge', payload: { query: 'Orion', limit: 5, context_selection: true } }, deps);
    assert.equal(widened.code, 'population_read_forbidden_field');
    assert.equal(calls.length, 1, 'a caller cannot widen the closed wire payload');
  });

  it('fuses a generic provider row at the member but withholds a provider state pair from a current-state lookup', async () => {
    const fanoutPath = require.resolve('../lib/plugin-search-fanout');
    const cached = require.cache[fanoutPath];
    const real = require('../lib/plugin-search-fanout');
    const recalls = [];
    // DI only: the LOCAL provider fanout is the fixture seam (the same one the local-path proof
    // uses), while the current-state predicate itself is the PRODUCTION one mcp-server injects — the
    // test never answers its own question. Restored in `finally`.
    require.cache[fanoutPath] = {
      id: fanoutPath,
      filename: fanoutPath,
      loaded: true,
      exports: {
        ...real,
        searchPluginProviders: async () => ({
          results: [
            { id: 'plugin-generic', source: 'myplugin', memory_type: 'message', content: 'Orion generic provider row', timestamp: '2026-11-08T13:00:00.000Z' },
            { id: 'plugin-journal', source: 'memda-coding', memory_type: 'coding_journal', content: 'Orion stale provider journal row', timestamp: '2026-11-08T13:00:00.000Z' },
          ],
          sources: { myplugin: { ok: true, count: 2 } },
          gaps: [{ provider: 'myplugin', reason: 'fixture-gap' }],
        }),
      },
    };
    brainOwnerClient.setSharedBrainOwnerClient({
      markMemoriesRecalled: async (ids, options) => { recalls.push({ ids: [...ids], options }); return { touched: ids.length }; },
    });
    try {
      const ctm = createStandInCtm();
      installClient(ctm);

      // Ordinary (non-context) read: provider retrieval is completely unchanged.
      const ordinary = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
      const ordinaryContents = ordinary.results.map((row) => String(row.content || ''));
      assert.ok(ordinaryContents.some((text) => /generic provider row/.test(text)), 'an ordinary search keeps the generic provider row');
      assert.ok(ordinaryContents.some((text) => /stale provider journal row/.test(text)), 'an ordinary search keeps every provider row, state pair included');

      // Baseline taken AFTER the ordinary read: the context lookup below must add exactly ONE more.
      const searchesBefore = ctm.reads().filter((call) => call.body.operation === 'memory.search');
      assert.equal(searchesBefore.length, 1, 'the ordinary read is itself exactly one memory.search at the member');
      const recallsBefore = recalls.length;
      const context = await mcpServer.lookupMemdaContext({
        query: 'Orion',
        limit: 5,
        force_memory: true,
        include_sessions: false,
        include_ctm_operational: false,
      });
      const contents = context.memory_results.map((row) => String(row.content || ''));
      assert.ok(contents.some((text) => /generic provider row/.test(text)), 'a generic provider row is still fused at the member');
      assert.equal(contents.some((text) => /stale provider journal row/.test(text)), false,
        'a provider journal/diary row carries no proven lineage head and is withheld before fusion');
      assert.ok(contents.some((text) => text.includes(HOME_MARKER)), 'the home row still reaches the caller');
      assert.equal(context.sources.plugins.myplugin.ok, true, 'provider diagnostics survive the filter');

      const searchesAfter = ctm.reads().filter((call) => call.body.operation === 'memory.search');
      assert.equal(searchesAfter.length - searchesBefore.length, 1, 'EXACTLY one memory.search for the whole context lookup');
      assert.equal(searchesAfter[searchesAfter.length - 1].body.payload.filters.current_state, true, 'the member asks the home for CURRENT state');
      assert.equal(recalls.length - recallsBefore, 1, 'the home recorded the recall; the member recorded nothing');
      assert.ok(recalls[recalls.length - 1].ids.length >= 1);
    } finally {
      if (cached) require.cache[fanoutPath] = cached;
      else delete require.cache[fanoutPath];
      brainOwnerClient.setSharedBrainOwnerClient(null);
    }
  });
});
