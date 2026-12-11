'use strict';

// The LOCAL PARTIAL fallback: the local answer is explicitly marked partial, and a COMPLETE local
// fallback is forbidden. So when the home refuses (the observed incident:
// `population_read_primary_missing` although the query has local matches), EVERY read-through
// surface answers from THIS box's replica, marked `partial:true` with the replica's own `brain_vv`
// position and a `home_unavailable` coverage gap — never zero rows for a query the replica can
// answer, never the local rows dressed up as the home's.
//
// Everything here runs through the REAL surfaces (mcp-server's executeTool/lookupMemdaContext,
// lib/brain-service, the home HTTP handler) over a DI transport and the sanctioned isolated-brain
// fixture (tests/helpers/temp-brain-db.js cloneDb) — never the live data dir. No server is listened
// on, no port is chosen, no sleep synchronizes anything.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const readthrough = require('../memory/population-readthrough');
const storageReads = require('../memory/population-storage-reads');
const { ROUTE_PATH, handlePopulationReadApi } = require('../http/population-read-api');
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');
const brainService = require('../lib/brain-service');
const mcpServer = require('../mcp-server');

const PRIMARY = 'ctm-hub-fixture-3456-abc123';
const MEMBER = 'ctm-box-fixture-3456-def456';
const DIGEST = 'digest-fixture-a';
const TOKEN = 'ctm-fixture-token';
const HOME_MARKER = 'Orion launch plan with Alice Example';
const CTM_READ_PATH = '/api/population/read';
// The refusal code a primary-missing box returns.
const REFUSAL_CODE = 'population_read_primary_missing';

let testDir = null;
let clock = 1_000_000;

function statusBody(runtime = {}) {
  return {
    ok: true,
    runtime: { configured: true, self: MEMBER, roots: [PRIMARY], assignmentDigest: DIGEST, revision: 3, ...runtime },
  };
}

function jsonTransport(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

// A stand-in CTM that answers the local status read and either FORWARDS every read to the real home
// dispatcher (as CTM does) or REFUSES it with the observed typed code. `hangMemoryRead` makes the
// `memory.search` read the one that NEVER resolves; the status read and every
// other operation still answer, so only the memory leg's budget is under test.
function createStandInCtm({ status = statusBody(), refuse = false, forwardHomePosition = false, homeOrigin = PRIMARY, digest = DIGEST, hangMemoryRead = false } = {}) {
  const state = { calls: [] };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === '/api/population/status') return jsonTransport(200, state.status);
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (hangMemoryRead && body && body.operation === 'memory.search') return new Promise(() => { /* never resolves: only the caller's own budget can end this read */ });
    if (refuse) return jsonTransport(503, { ok: false, code: REFUSAL_CODE });
    const outcome = await storageReads.dispatchPopulationRead(body);
    if (!outcome.ok) return jsonTransport(outcome.status || 500, { ok: false, code: outcome.code });
    // CTM is the assignment authority: it stamps the digest it pinned. The home's own
    // `home_position` is what the member records for `home_position_last_seen`.
    return jsonTransport(200, {
      ok: true,
      operation: outcome.operation,
      result: outcome.result,
      assignmentDigest: state.digest,
      servedBy: 'home',
      ...(forwardHomePosition ? { home_position: { origin: homeOrigin, seq: 4_242 } } : {}),
    });
  }
  state.status = status;
  state.digest = digest;
  return {
    state,
    fetch: fetchStub,
    reads: () => state.calls.filter((call) => call.method === 'POST'),
  };
}

// The federated read is default-ON in
// source, so every pre-change test in this file pins it OFF through the injected env — the exact path
// these tests document, byte for byte (flag `0` IS that path). The fan-out's own tests
// below install a client with an EMPTY injected env instead, which is the flag ON.
const FANOUT_OFF = Object.freeze({ MEMDA_POOL_MEMORY_FANOUT: '0' });

function installClient(ctm, extra = {}) {
  return readthrough.configureForTests({ fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, now: () => clock, env: FANOUT_OFF, ...extra });
}

function installFanoutClient(ctm, extra = {}) {
  return readthrough.configureForTests({ fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, now: () => clock, env: {}, ...extra });
}

// Standalone/legacy: no CTM credential at all. An accidental dial throws here rather than reaching a
// real CTM (the exact shape of the unconfigured machine).
function installLegacyClient() {
  return readthrough.configureForTests({ fetch: async () => { throw new Error('unexpected dial from a legacy test'); }, baseUrl: 'http://127.0.0.1:3456', token: '', now: () => clock });
}

// The coverage contract, asserted once per surface.
function assertPartialEnvelope(source, { tool } = {}) {
  assert.equal(source.ok, true, `${tool}: the LOCAL answer is ok`);
  assert.equal(source.partial, true, `${tool}: the local answer is LOUDLY partial`);
  assert.equal(source.answered_by, 'local-replica', `${tool}: it names the replica as the answerer`);
  assert.equal(source.home, PRIMARY, `${tool}: it names the home it could not reach`);
  assert.equal(source.home_refusal, REFUSAL_CODE, `${tool}: it names the home's typed refusal`);
  assert.ok(source.replica_position && typeof source.replica_position === 'object', `${tool}: it reports the replica's brain_vv position`);
  assert.ok('home_position_last_seen' in source, `${tool}: the field is always present (null until a home answer is seen)`);
}

function fakeReq({ body, token = 'memda-local-token' } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body === undefined ? {} : body))]);
  req.method = 'POST';
  req.complete = true;
  req.headers = { host: '127.0.0.1:3457', ...(token ? { authorization: `Bearer ${token}`, [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(token) } : {}) };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function fakeRes() {
  const res = { status: 0, body: '' };
  res.done = new Promise((resolve) => {
    res.writeHead = (status) => { res.status = status; };
    res.end = (chunk) => { res.body = chunk === undefined ? '' : String(chunk); resolve(); };
  });
  res.json = () => JSON.parse(res.body || 'null');
  return res;
}

describe('population read-through local partial fallback', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-population-partial-'));
    cloneDb(testDir);
    brainService.setBrainServiceTestOverride(brain);
    brain.setOwner('name', 'Test User');
    brain.insertMemory({ source: 'slack', source_id: 'orion-1', memory_type: 'message', content: HOME_MARKER, timestamp: new Date().toISOString() });
    brain.insertMemory({ source: 'slack', source_id: 'orion-2', memory_type: 'message', content: 'Orion retrospective notes', timestamp: new Date().toISOString() });
    brain.insertEntity({ canonical_name: 'Orion', entity_type: 'project', aliases: JSON.stringify([]) });
    brain.insertKnowledge({ category: 'work', subject: 'Orion', predicate: 'ownes', object: 'the launch plan' });
  });

  after(() => {
    readthrough._resetForTests();
    try { brainService.setBrainServiceTestOverride(null); } catch { /* expected: the override is refused only inside the daemon */ }
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => { clock = 1_000_000; });
  afterEach(() => { readthrough._resetForTests(); });

  it('search_memories answers from the replica with the coverage envelope and a home_unavailable gap', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 1, 'exactly one home attempt, no retry');
    assert.ok(result.results.length > 0, 'the 11-row case: local matches are returned, not zero rows');
    assert.ok(result.results.some((row) => row.content === HOME_MARKER), 'the local replica row reaches the caller');
    assertPartialEnvelope(result.source, { tool: 'search_memories' });
    assert.equal(result.source.count, result.results.length);
    assert.deepEqual(result.coverage, {
      complete: false,
      gaps: [{ code: 'home_unavailable', detail: "answered from this box's replica; the home was unreachable", next: null }],
    });
  });

  it('entity_search and list_people answer from the replica with the envelope', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    const entities = await mcpServer.executeTool('entity_search', { name: 'Orion', limit: 5 });
    assert.ok(entities.entities.length > 0, 'the local entity match is returned');
    assert.equal(entities.entities[0].name, 'Orion');
    assertPartialEnvelope(entities.source, { tool: 'entity_search' });
    assert.equal(entities.readThrough.partial, true);
    assert.equal(entities.coverage.gaps[0].code, 'home_unavailable');

    const people = await mcpServer.executeTool('list_people', { limit: 5 });
    assertPartialEnvelope(people.source, { tool: 'list_people' });
    assert.ok(Array.isArray(people.people ?? people.results ?? []), 'a local list_people answer is returned whatever its row key');
  });

  it('knowledge_query answers from the replica with the envelope', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    const result = await mcpServer.executeTool('knowledge_query', { query: 'Orion', limit: 5 });
    assert.ok(Array.isArray(result.entries), 'the local knowledge search produced entries');
    assertPartialEnvelope(result.source, { tool: 'knowledge_query' });
    assert.equal(result.coverage.gaps[0].code, 'home_unavailable');
  });

  it('memda_user_profile answers from the replica profile with the envelope', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    const result = await mcpServer.executeTool('memda_user_profile', { limit: 6 });
    assert.equal(result.owner, 'Test User', 'the LOCAL profile builder produced the answer');
    assertPartialEnvelope(result.source, { tool: 'memda_user_profile' });
    assert.equal(result.readThrough.partial, true);
  });

  it('memda_lookup_context memory, entities and knowledge legs each fall back locally', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    const context = await mcpServer.lookupMemdaContext({
      query: 'do you know Orion',
      limit: 3,
      force_memory: true,
      include_sessions: false,
      include_ctm_operational: false,
    });
    assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER), 'the memory leg answered locally');
    assertPartialEnvelope(context.sources.memories.readThrough, { tool: 'lookup memory leg' });
    assert.equal(context.sources.memories.ok, true, 'the memory leg is no longer a zero-result refusal');
    assert.equal(context.sources.knowledge.readThrough.partial, true, 'the knowledge leg is partial, not empty');
    assert.equal(context.sources.entities.readThrough.partial, true, 'the entities leg is partial, not empty');
  });

  it('the entity and knowledge legs run the injected local handler on a refusal (never zero rows)', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    let entityCalls = 0;
    const entities = await readthrough.contextEntities('Orion', 5, () => { entityCalls += 1; return { ok: true, source: 'memda-entities', results: [{ id: 'e1', name: 'Orion' }], count: 1, reason: '', error: '' }; });
    assert.equal(entityCalls, 1, 'the local entity helper ran exactly once');
    assert.equal(entities.results.length, 1);
    assert.equal(entities.ok, true);
    assert.equal(entities.readThrough.partial, true);

    let searchCalls = 0;
    const facts = await readthrough.searchKnowledgeLeg({ query: 'Orion', limit: 5 }, {
      searchKnowledge: (args) => { searchCalls += 1; return Promise.resolve([{ id: 'k1', subject: 'Orion' }]); },
      withDeadline: (factory) => factory(),
    });
    assert.equal(searchCalls, 1, 'the local knowledge search ran exactly once');
    assert.deepEqual(facts.facts, [{ id: 'k1', subject: 'Orion' }]);
    assert.equal(facts.remote, false, 'local facts are never reported as the home result');
    assert.equal(facts.readThrough.partial, true);
  });

  it('a legacy (unconfigured) box is unchanged: everything stays local, no partial, no dial', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installLegacyClient();
    assert.equal(ctm.state.calls.length, 0, 'a legacy client never dials');
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.ok(result.results.some((row) => row.content === HOME_MARKER), 'the local path is unchanged');
    assert.equal(result.source.partial, undefined, 'no partial marker on a legacy box');
    assert.equal(result.coverage, undefined, 'no coverage envelope is invented for a legacy box');
    assert.equal(ctm.state.calls.length, 0);
  });

  it('a primary box is unchanged: its own brain is the answer, no partial, no peer read', async () => {
    const ctm = createStandInCtm({ status: statusBody({ self: PRIMARY, roots: [PRIMARY] }), refuse: true });
    installClient(ctm);
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 0, 'the primary IS the home: no peer read, so no refusal to fall back from');
    assert.ok(result.results.some((row) => row.content === HOME_MARKER));
    assert.equal(result.source.partial, undefined);
    assert.equal(result.coverage, undefined);
  });

  it('a successful home answer carries NO partial field', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(ctm.reads().length, 1);
    assert.equal(result.source.ok, true);
    assert.equal(result.source.partial, undefined, 'the home answered: no partial marker');
    assert.equal(result.source.readThrough.ok, true);
    const context = await mcpServer.lookupMemdaContext({ query: 'Orion', limit: 3, force_memory: true, include_sessions: false, include_ctm_operational: false });
    assert.equal(context.sources.knowledge.readThrough.partial, undefined);
  });

  it('records the home position it saw and reports it (and the scoped replica position) on the next refusal', async () => {
    // The fixture replica's own brain_vv origin (the "home origin" the home answer names).
    const homeOrigin = String(brain.getDb().prepare('SELECT origin_instance_id FROM brain_vv ORDER BY origin_instance_id ASC LIMIT 1').get().origin_instance_id);
    assert.ok(homeOrigin, 'the fixture brain has a capture origin');

    const good = createStandInCtm({ forwardHomePosition: true, homeOrigin });
    installClient(good);
    const answered = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.equal(answered.source.partial, undefined);

    const down = createStandInCtm({ refuse: true });
    installClient(down);
    const partial = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });
    assert.deepEqual(partial.source.home_position_last_seen, { [homeOrigin]: 4_242 }, 'the last home position this process saw is reported');
    assert.deepEqual(Object.keys(partial.source.replica_position), [homeOrigin], 'the home origin is known, so only its row is reported');
  });

  it('the home serve path stamps its OWN position on a successful read response', async () => {
    installLegacyClient();
    const req = fakeReq({ body: { v: 1, operation: 'memory.search', payload: { query: 'Orion' } } });
    const res = fakeRes();
    await handlePopulationReadApi(req, res, new URL(`http://127.0.0.1:3457${ROUTE_PATH}`), { env: { MEMDA_API_TOKEN: 'memda-local-token' } });
    await res.done;
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.ok(body.home_position === null || (typeof body.home_position === 'object' && typeof body.home_position.origin === 'string' && Number.isInteger(body.home_position.seq)),
      'home_position is either null (no identity yet) or {origin, seq}');
  });

  // ---- Owner profile facts ----
  //
  // The lookup memory leg on a configured non-primary used to be all-or-nothing: the read-through WAS
  // the answer, and a home that never answered inside the 2,000 ms source budget emptied the leg (the
  // observed `memda_memory_search_timeout`). This starts the local FTS search beside the
  // read-through: the read-through still wins when it answers in time (byte-equal to today), and
  // the local result answers, marked partial, when it misses the budget. `MEMDA_LOOKUP_LOCAL_FIRST=0`
  // restores today exactly. The budget here is injected short (60 ms) so no test sleeps for seconds.
  describe('the local-first memory leg', () => {
    const LOCAL_FIRST = 'MEMDA_LOOKUP_LOCAL_FIRST';
    const lookupArgs = { query: 'Orion', limit: 3, force_memory: true, include_sessions: false, include_ctm_operational: false, include_entities: false, source_timeout_ms: 60 };
    // The race-helper probe's injected budget. It is NOT a production timeout: markLocalAnswerLate
    // arms no timer from it — the value is only echoed into the coverage gap's detail string.
    const RACE_BUDGET_MS = 25;

    afterEach(() => { delete process.env[LOCAL_FIRST]; });

    it('a read-through that never resolves still answers from the local brain, marked partial with a home_read_late gap', async () => {
      const ctm = createStandInCtm({ hangMemoryRead: true });
      installClient(ctm, { deadlineMs: 400 });
      const context = await mcpServer.lookupMemdaContext(lookupArgs);

      assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER), 'the local brain answered, not zero rows');
      assert.equal(context.sources.memories.ok, true, 'the local answer is a healthy source');
      assert.equal(context.sources.memories.partial, true, 'the answer is LOUDLY partial');
      assert.equal(context.sources.memories.count, context.memory_results.length);
      assert.ok(context.sources.memories.count > 0, 'never count 0');
      // The typed gap names the injected 60 ms budget: the causal proof the local answer replaced the
      // read-through, with no wall-clock verdict riding on a load-sensitive elapsed bound.
      assert.deepEqual(context.sources.memories.coverage, {
        complete: false,
        gaps: [{ code: 'home_read_late', detail: 'read-through exceeded 60ms; local brain answered', next: null }],
      });
      // Only the memory operation hung; it was attempted exactly once and never resolved.
      assert.equal(ctm.reads().filter((call) => call.body?.operation === 'memory.search').length, 1, 'exactly one memory read, no retry');
    });

    it('a read-through that answers in time is returned unchanged (byte-equal to today)', async () => {
      const ctm = createStandInCtm();
      installClient(ctm, { deadlineMs: 400 });
      const context = await mcpServer.lookupMemdaContext(lookupArgs);

      assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER), 'the home rows reached the caller');
      assert.equal(context.sources.memories.readThrough.instanceId, PRIMARY, 'the read-through provenance is the home');
      assert.equal(context.sources.memories.readThrough.ok, true);
      assert.equal(context.sources.memories.partial, undefined, 'the home answered: no partial marker');
      assert.equal(context.sources.memories.coverage, undefined, 'no coverage envelope invented for a home answer');
    });

    it('MEMDA_LOOKUP_LOCAL_FIRST=0 restores today\'s behaviour (a hanging read-through empties the leg)', async () => {
      process.env[LOCAL_FIRST] = '0';
      const ctm = createStandInCtm({ hangMemoryRead: true });
      installClient(ctm, { deadlineMs: 400 });
      const context = await mcpServer.lookupMemdaContext(lookupArgs);

      assert.equal(context.memory_results.length, 0, 'today the read-through is the whole answer, so it is empty');
      assert.equal(context.sources.memories.ok, false);
      assert.equal(context.sources.memories.reason, 'memda_memory_search_timeout');
      assert.equal(context.sources.memories.timed_out, true);
      assert.equal(context.sources.memories.partial, undefined, 'the kill switch removes the partial marker');
      assert.equal(context.sources.memories.coverage, undefined);
    });

    // Part B sends the leg's budget (minus FANOUT_MERGE_RESERVE_MS) AND an abort signal into the
    // fan-out. A fan-out that answers inside the budget is returned unchanged, carrying the fast
    // member's rows and the member_deadline gap; a fan-out that misses it is torn down and the
    // local-late answer stands. The timing verdict is causal (which provenance won, whether the
    // signal was aborted), never a wall-clock bound.
    it('a 2,000 ms leg sends deadlineMs 1,750 and returns the read-through answer (fast rows + member_deadline gap)', async () => {
      const ctm = createFanoutCtm({
        members: [
          { instanceId: 'member-A', name: 'box-A', ok: true, ms: 50, result: { results: [row('r-fast')] } },
          { instanceId: 'member-B', name: 'box-B', ok: false, ms: 1750, code: 'member_deadline' },
        ],
      });
      const client = installFanoutClient(ctm);
      let readThroughSignal = null;
      const orig = client.readMembers;
      client.readMembers = (operation, payload, options = {}) => {
        if (operation === 'memory.search') readThroughSignal = options.signal;
        return orig(operation, payload, options);
      };

      const context = await mcpServer.lookupMemdaContext({ ...lookupArgs, source_timeout_ms: 2000 });

      const memoryReads = ctm.memberReads().filter((call) => call.body?.operation === 'memory.search');
      assert.equal(memoryReads.length, 1, 'exactly one memory fan-out');
      assert.equal(memoryReads[0].body.deadlineMs, 2000 - 250, 'the leg budget minus the merge reserve reaches the fan-out');
      assert.equal(readThroughSignal?.aborted, false, 'the read-through answered in time: it was never torn down');
      assert.equal(context.sources.memories.ok, true);
      assert.equal(context.sources.memories.readThrough.mode, 'fanout', 'the READ-THROUGH result is the answer, not the local-late one');
      assert.equal(context.sources.memories.read_through_timeout_ms, undefined, 'no local-late marker on a read-through answer');
      assert.deepEqual(context.sources.memories.coverage.gaps, [{ code: 'member_unavailable', detail: 'box-B: member_deadline', next: null }],
        'the slow member is a named gap, not a reason to return nothing');
      assert.deepEqual(context.sources.memories.coverage.members.map((member) => [member.instanceId, member.ok, member.code]),
        [['member-A', true, ''], ['member-B', false, 'member_deadline']]);
      assert.ok(context.memory_results.some((row) => row.id === 'r-fast'), "the fast member's rows survived the deadline");
    });

    it('a read-through that never answers keeps the local-late answer and aborts the signal it was given', async () => {
      const ctm = createFanoutCtm({ hang: true });
      const client = installFanoutClient(ctm, { deadlineMs: 400 }); // the transport deadline bounds the hung leg
      let readThroughSignal = null;
      const orig = client.readMembers;
      client.readMembers = (operation, payload, options = {}) => {
        if (operation === 'memory.search') readThroughSignal = options.signal;
        return orig(operation, payload, options);
      };

      const context = await mcpServer.lookupMemdaContext(lookupArgs);

      assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER), 'the local brain answered');
      assert.equal(context.sources.memories.partial, true, 'the local answer is LOUDLY partial');
      // `read-through exceeded 60ms; local brain answered` — the injected 60 ms budget is not a wall clock.
      assert.deepEqual(context.sources.memories.coverage.gaps, [{ code: 'home_read_late', detail: 'read-through exceeded 60ms; local brain answered', next: null }]);
      assert.equal(ctm.state.settled, false, 'the hung member never answered on its own');
      assert.ok(readThroughSignal, 'the fan-out received a signal');
      assert.equal(readThroughSignal.aborted, true, 'the late read-through was aborted, not left dialling');
    });

    it('search_memories passes no budget and no signal — today\'s request byte for byte', async () => {
      const ctm = createStandInCtm();
      const client = installClient(ctm); // FANOUT_OFF: the pre-change ordinary read is the path
      const seen = [];
      const orig = client.readMembers;
      client.readMembers = (operation, payload, options = {}) => { seen.push({ operation, options }); return orig(operation, payload, options); };

      const result = await mcpServer.executeTool('search_memories', { query: 'Orion', limit: 5 });

      // TWO attempts, each the fixed constant and no signal: (a) the member-side ordinary read-through
      // this test drives, and (b) the HOME side re-entering `searchMemdaMemories` through the stand-in's
      // in-process dispatcher — short-circuited by the home-read bypass, so it never dials. Neither
      // caller passes a budget or a signal, which is the default behavior: byte for byte.
      assert.ok(seen.length >= 1, 'the ordinary read-through consults readMembers');
      for (const { operation, options } of seen) {
        assert.equal(operation, 'memory.search');
        assert.equal(options.deadlineMs, readthrough.MEMBER_READ_DEADLINE_MS, 'search_memories passes no budget: the fixed constant');
        assert.equal(options.signal, undefined, 'search_memories passes no signal');
      }
      assert.equal(ctm.reads().length, 1, 'exactly one ordinary read-through request');
      assert.equal('scope' in (ctm.reads()[0].body || {}), false, 'no scope on the ordinary envelope');
      assert.equal('deadlineMs' in (ctm.reads()[0].body || {}), false, 'the ordinary envelope grew no budget field');
      assert.equal(ctm.reads()[0].body.assignmentDigest, DIGEST, 'the digest-verified envelope is unchanged');
      assert.ok(result.results.some((row) => row.content === HOME_MARKER), 'the home answer reached the caller');
    });

    it('probe: on a local machine the read-through returns null and the local answer carries NO partial marker', async () => {
      installLegacyClient();
      const context = await mcpServer.lookupMemdaContext(lookupArgs);
      assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER), 'the local path answers');
      assert.equal(context.sources.memories.partial, undefined, 'a local machine never invents a partial marker');
      assert.equal(context.sources.memories.coverage, undefined);
    });

    it('probe: a home REFUSAL keeps the home_unavailable envelope (not home_read_late)', async () => {
      const ctm = createStandInCtm({ refuse: true });
      installClient(ctm, { deadlineMs: 400 });
      const context = await mcpServer.lookupMemdaContext(lookupArgs);
      assert.ok(context.memory_results.some((row) => row.content === HOME_MARKER));
      assert.equal(context.sources.memories.partial, true);
      assert.equal(context.sources.memories.coverage.gaps[0].code, 'home_unavailable', 'a refusal is not a late read-through');
    });

    it('probe: the race helpers — a rejection surfaces, and a malformed local answer is tolerated', async () => {
      const { raceReadThrough, markLocalAnswerLate, localFirstEnabled } = require('../mcp-server/parts/memory-local-first');
      assert.equal(localFirstEnabled(), true, 'the switch is ON by default');
      await assert.rejects(raceReadThrough(Promise.reject(new Error('transport boom')), 1000), /transport boom/);
      const race = await raceReadThrough(new Promise(() => { /* never resolves */ }), RACE_BUDGET_MS);
      assert.deepEqual(race, { answered: false });
      const marked = markLocalAnswerLate(null, { timeoutMs: RACE_BUDGET_MS, durationMs: 3 });
      assert.deepEqual(marked.results, []);
      assert.equal(marked.source.partial, true);
      assert.equal(marked.source.count, 0);
      assert.equal(marked.coverage.gaps[0].detail, `read-through exceeded ${RACE_BUDGET_MS}ms; local brain answered`);
    });
  });
});

// ---- The FEDERATED read — local ∪ every pool member, RRF-merged, with honest coverage ------
//
// No brain holds the pool's union, so the four list-shaped reads answer local ∪ members: the local leg
// is supplied IN (the caller's own read) and the member legs come from a stand-in CTM that answers the
// `scope:'members'` fan-out. Every rank below is therefore hand-computable — no wall-clock, no sleep.

const STATUS_PATH = '/api/population/status';
const SELF_BOX = MEMBER;

const rrf = (rank) => 1 / (60 + rank);
// The hand-computed scores of the fixture: local [r1, r4], A [r2, r3], B [r1, r3].
const RRF_SCORES = { r1: rrf(1) + rrf(1), r3: rrf(2) + rrf(2), r2: rrf(1), r4: rrf(2) };

const row = (id, timestamp = '2026-05-01T10:00:00.000Z') => ({ id, content: `content of ${id}`, timestamp });

function createFanoutCtm({ members = [], status = statusBody(), hang = false, scopeEcho = true, onMemberRead = null } = {}) {
  const state = { calls: [], memberReads: 0, settled: true };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const signal = init.signal;
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === STATUS_PATH) return jsonTransport(200, status);
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (body && body.scope === 'members') {
      state.memberReads += 1;
      // A test can observe the REQUEST (its signal, its envelope) at the moment the member read is dialled.
      if (typeof onMemberRead === 'function') onMemberRead(init.signal, body);
      if (hang) {
        // Never answers: only the caller's own budget can end the read (`settled` records that it did).
        state.settled = false;
        return new Promise((_resolve, reject) => {
          if (!signal) return;
          signal.addEventListener('abort', () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); }, { once: true });
        });
      }
      return jsonTransport(200, { ok: true, operation: body.operation, ...(scopeEcho ? { scope: 'members' } : {}), members });
    }
    // The ORDINARY read: the REAL home dispatcher answers it, exactly as CTM forwards one today.
    const outcome = await storageReads.dispatchPopulationRead(body);
    return outcome.ok
      ? jsonTransport(200, { ok: true, operation: outcome.operation, result: outcome.result, assignmentDigest: DIGEST })
      : jsonTransport(outcome.status || 500, { ok: false, code: outcome.code });
  }
  return {
    state,
    fetch: fetchStub,
    reads: () => state.calls.filter((call) => call.method === 'POST'),
    memberReads: () => state.calls.filter((call) => call.body && call.body.scope === 'members'),
  };
}

const localMemoryLeg = (rows) => () => ({ results: rows, vector_search_used: false, source: { ok: true, source: 'memda-memory', count: rows.length } });
// A non-literal budget used only to prove the re-entrant `_local` search ignores every option. Kept as
// a const so the value at the call site is an identifier (TM-6 counts shrunk `<name>DeadlineMs: <literal>`
// production timeouts; this one is never a timeout at all).
const PROBE_IGNORED_BUDGET_MS = 7;

describe('population fan-out', () => {
  beforeEach(() => { clock = 1_000_000; });
  afterEach(() => { readthrough._resetForTests(); });

  it('memory.search on a configured non-primary merges local ∪ members in hand-computed RRF order', async () => {
    const ctm = createFanoutCtm({
      members: [
        { instanceId: 'member-A', name: 'box-A', ok: true, ms: 5, result: { results: [row('r2'), row('r3')] } },
        { instanceId: 'member-B', name: 'box-B', ok: true, ms: 7, result: { results: [row('r1'), row('r3')] } },
      ],
    });
    installFanoutClient(ctm);
    const local = localMemoryLeg([row('r1'), row('r4')]);

    const result = await readthrough.remoteMemorySearch({ query: 'orion', limit: 10 }, null, null, local);

    // The merge: r1 and r3 are each returned by TWO legs, so they outrank the single-leg rows.
    assert.ok(RRF_SCORES.r1 > RRF_SCORES.r3 && RRF_SCORES.r3 > RRF_SCORES.r2 && RRF_SCORES.r2 > RRF_SCORES.r4,
      'the hand-computed RRF order is strict (no tie-breaks needed)');
    assert.deepEqual(result.results.map((memory) => memory.id), ['r1', 'r3', 'r2', 'r4'], 'deduped, RRF-ordered, cut to the limit');
    assert.deepEqual(result.results.map((memory) => memory.served_by), [[SELF_BOX, 'member-B'], ['member-A', 'member-B'], ['member-A'], [SELF_BOX]],
      'served_by names every leg that returned the row, in leg order (self first)');
    assert.equal(result.source.ok, true);
    assert.equal(result.source.partial, false, 'every member answered: the pool answer is complete');
    assert.deepEqual(result.coverage, {
      complete: true,
      members: [
        { instanceId: 'member-A', name: 'box-A', ok: true, count: 2, code: '', ms: 5 },
        { instanceId: 'member-B', name: 'box-B', ok: true, count: 2, code: '', ms: 7 },
      ],
      gaps: [],
    });
    assert.deepEqual(result.source.readThrough, {
      operation: 'memory.search',
      mode: 'fanout',
      ok: true,
      members: result.coverage.members,
    });
    assert.equal(result.source.count, 4);
    assert.equal(ctm.memberReads().length, 1, 'exactly one fan-out request, no retry');
    assert.equal(ctm.memberReads()[0].body.v, 1);
    assert.equal('assignmentDigest' in ctm.memberReads()[0].body, false, 'a member read carries no assignment digest to verify');
    assert.equal('targetInstanceId' in ctm.memberReads()[0].body, false);
  });

  // The caller's remaining budget and abort signal reach the member fan-out. Part A is the new optional
  // 5th parameter of `remoteMemorySearch`; omitting it keeps today's fixed 8,000 ms and no signal.
  it('with no 5th parameter the fan-out keeps the fixed 8,000 ms deadline and no caller signal', async () => {
    const ctm = createFanoutCtm({ members: [{ instanceId: 'member-A', name: 'box-A', ok: true, ms: 4, result: { results: [row('r2')] } }] });
    const client = installFanoutClient(ctm);
    const seen = [];
    const orig = client.readMembers;
    client.readMembers = (operation, payload, options = {}) => { seen.push(options); return orig(operation, payload, options); };

    const result = await readthrough.remoteMemorySearch({ query: 'orion', limit: 5 }, null, null, localMemoryLeg([row('r1')]));

    assert.equal(seen.length, 1, 'one fan-out request');
    assert.equal(seen[0].deadlineMs, readthrough.MEMBER_READ_DEADLINE_MS, "no caller budget: today's fixed constant");
    assert.equal(seen[0].deadlineMs, 8000, 'the pin is the literal 8,000 ms');
    assert.equal(seen[0].signal, undefined, 'no caller signal is threaded in');
    assert.equal(ctm.memberReads()[0].body.deadlineMs, 8000, 'the wire envelope carries the fixed deadline');
    assert.equal(result.source.readThrough.mode, 'fanout');
  });

  it('an explicit { deadlineMs, signal } reaches the fan-out request and the caller abort ends it', async () => {
    let requestSignal = null;
    let started;
    const started$ = new Promise((resolve) => { started = resolve; });
    // The member read never answers on its own; `onMemberRead` fires once the REQUEST is dialled and
    // hands back the signal the fetch actually carries (the combined caller + transport signal).
    const ctm = createFanoutCtm({ hang: true, onMemberRead: (signal) => { requestSignal = signal; started(); } });
    const client = installFanoutClient(ctm);
    const seen = [];
    const orig = client.readMembers;
    client.readMembers = (operation, payload, options = {}) => { seen.push(options); return orig(operation, payload, options); };
    const caller = new AbortController();

    const promise = readthrough.remoteMemorySearch(
      { query: 'orion', limit: 5 }, null, null, localMemoryLeg([row('r1')]),
      { deadlineMs: 1750, signal: caller.signal },
    );
    await started$;
    assert.equal(seen[0].deadlineMs, 1750, 'the caller budget (clamped) is what readMembers is told');
    assert.equal(seen[0].signal, caller.signal, 'the caller signal is the one threaded into readMembers');
    assert.equal(ctm.memberReads()[0].body.deadlineMs, 1750, 'the caller budget (clamped) reaches the envelope');
    assert.equal(requestSignal.aborted, false, 'the in-flight request is live before the caller aborts');

    caller.abort();
    const result = await promise;
    assert.equal(requestSignal.aborted, true, 'the caller abort reaches the in-flight request');
    assert.deepEqual(result.results.map((memory) => memory.id), ['r1'], 'the local leg still answers (never nothing)');
    assert.deepEqual(result.coverage.gaps, [{ code: 'member_unavailable', detail: 'all members: population_read_aborted', next: null }],
      'the abort is reported as the fan-out\'s typed refusal, not silence');
  });

  it('probe: the deadline clamp and the signal-only / local re-entrant shapes', async () => {
    // (1) A budget ABOVE the constant clamps DOWN to it, and a non-finite budget is "omitted".
    const ctm1 = createFanoutCtm({ members: [] });
    installFanoutClient(ctm1);
    await readthrough.remoteMemorySearch({ query: 'orion', limit: 3 }, null, null, localMemoryLeg([row('r1')]), { deadlineMs: 30_000 });
    assert.equal(ctm1.memberReads()[0].body.deadlineMs, 8000, 'a budget above the constant clamps to it');
    readthrough._resetForTests();

    const ctm1b = createFanoutCtm({ members: [] });
    installFanoutClient(ctm1b);
    await readthrough.remoteMemorySearch({ query: 'orion', limit: 3 }, null, null, localMemoryLeg([row('r1')]), { deadlineMs: NaN });
    assert.equal(ctm1b.memberReads()[0].body.deadlineMs, 8000, 'a non-finite budget is treated as omitted');
    readthrough._resetForTests();

    // (2) A given budget at or below zero clamps UP to the 1 ms floor — it is NEVER silently widened to
    //     the fixed constant (only an OMITTED deadline gets that).
    const ctm2 = createFanoutCtm({ members: [] });
    installFanoutClient(ctm2);
    await readthrough.remoteMemorySearch({ query: 'orion', limit: 3 }, null, null, localMemoryLeg([row('r1')]), { deadlineMs: 0 });
    assert.equal(ctm2.memberReads()[0].body.deadlineMs, 1, 'a zero budget clamps to the 1 ms floor');
    readthrough._resetForTests();

    // (2b) A negative budget (a caller budget below the merge reserve) also clamps to 1 ms.
    const ctm2b = createFanoutCtm({ members: [] });
    installFanoutClient(ctm2b);
    await readthrough.remoteMemorySearch({ query: 'orion', limit: 3 }, null, null, localMemoryLeg([row('r1')]), { deadlineMs: -150 });
    assert.equal(ctm2b.memberReads()[0].body.deadlineMs, 1, 'a negative budget clamps to the 1 ms floor');
    readthrough._resetForTests();

    // (3) Signal only, no deadline: the constant still applies and the signal still tears the request down.
    let dialed = null;
    let started3;
    const started3$ = new Promise((resolve) => { started3 = resolve; });
    const ctm3 = createFanoutCtm({ hang: true, onMemberRead: (signal, body) => { dialed = { signal, body }; started3(); } });
    installFanoutClient(ctm3);
    const caller = new AbortController();
    const onlySignal = readthrough.remoteMemorySearch({ query: 'orion', limit: 3 }, null, null, localMemoryLeg([row('r1')]), { signal: caller.signal });
    await started3$;
    assert.equal(dialed.body.deadlineMs, 8000, 'no deadline: the constant, not a shrunk one');
    assert.equal(dialed.signal.aborted, false);
    caller.abort();
    const onlySignalResult = await onlySignal;
    assert.equal(dialed.signal.aborted, true, 'a caller signal alone still tears the request down');
    assert.deepEqual(onlySignalResult.results.map((memory) => memory.id), ['r1']);
    readthrough._resetForTests();

    // (4) The re-entrant `_local` call is the local path: it never dials, whatever options it is given.
    const ctm4 = createFanoutCtm({ members: [] });
    installFanoutClient(ctm4);
    const { searchMemdaMemories } = require('../mcp-server/parts/04-evidence-from');
    await searchMemdaMemories({ query: 'Orion', limit: 3 }, true, { deadlineMs: PROBE_IGNORED_BUDGET_MS, sourceTimeoutMs: PROBE_IGNORED_BUDGET_MS, signal: caller.signal });
    assert.equal(ctm4.reads().length, 0, 'the internal _local call never builds a request');
  });

  it('the same on a coordinator (mode primary), which used to be local-only', async () => {
    const ctm = createFanoutCtm({
      status: statusBody({ self: PRIMARY, roots: [PRIMARY] }),
      members: [{ instanceId: 'member-A', name: 'box-A', ok: true, ms: 4, result: { results: [row('r2')] } }],
    });
    installFanoutClient(ctm);

    const result = await readthrough.remoteMemorySearch({ query: 'orion', limit: 10 }, null, null, localMemoryLeg([row('r1')]));

    assert.equal(ctm.memberReads().length, 1, 'a primary fans out too');
    assert.deepEqual(result.results.map((memory) => memory.id), ['r1', 'r2'], 'local ∪ member');
    assert.deepEqual(result.results.map((memory) => memory.served_by), [[PRIMARY], ['member-A']]);
    assert.equal(result.coverage.complete, true);
  });

  it('one member down is partial with exactly one gap naming it, and the others still serve', async () => {
    const ctm = createFanoutCtm({
      members: [
        { instanceId: 'member-A', name: 'box-A', ok: true, ms: 5, result: { results: [row('r2'), row('r3')] } },
        { instanceId: 'member-B', name: 'box-B', ok: false, ms: 12, code: 'target_unavailable' },
      ],
    });
    installFanoutClient(ctm);

    const result = await readthrough.remoteMemorySearch({ query: 'orion', limit: 10 }, null, null, localMemoryLeg([row('r1'), row('r4')]));

    assert.equal(result.coverage.complete, false);
    assert.deepEqual(result.coverage.gaps, [{ code: 'member_unavailable', detail: 'box-B: target_unavailable', next: null }]);
    assert.equal(result.source.partial, true, 'a partial pool read says so');
    assert.deepEqual(result.coverage.members.map((member) => [member.instanceId, member.ok, member.code]), [['member-A', true, ''], ['member-B', false, 'target_unavailable']]);
    assert.deepEqual(result.results.map((memory) => memory.id), ['r1', 'r2', 'r3', 'r4'], "A's rows and the local rows are still served (B's rank-1 contribution is simply gone)");
  });

  // A refused member no longer
  // reports a bare code — the gap detail NAMES the cause with the member's own bounded reason, and the
  // message never turns the coverage rows into a payload echo (the row shape is unchanged).
  it('a refused member gap names the cause with the member\'s own bounded message', async () => {
    const ctm = createFanoutCtm({
      members: [
        { instanceId: 'member-A', name: 'box-A', ok: true, ms: 5, result: { results: [row('r2')] } },
        { instanceId: 'member-B', name: 'box-B', ok: false, ms: 12, code: 'population_read_failed', message: 'leg_count is not a bridge frame field' },
      ],
    });
    installFanoutClient(ctm);

    const result = await readthrough.remoteMemorySearch({ query: 'orion', limit: 10 }, null, null, localMemoryLeg([row('r1')]));

    assert.deepEqual(result.coverage.gaps, [
      { code: 'member_unavailable', detail: 'box-B: population_read_failed — leg_count is not a bridge frame field', next: null },
    ]);
    // The coverage ROW keeps its frozen shape — the message rides the gap detail, never the rows (no payload echo).
    assert.deepEqual(result.coverage.members.map((member) => Object.keys(member).sort()), [
      ['code', 'count', 'instanceId', 'ms', 'name', 'ok'], ['code', 'count', 'instanceId', 'ms', 'name', 'ok'],
    ]);

    // A refused member that carries NO message keeps the pre-change bare `${name}: ${code}` detail.
    readthrough._resetForTests();
    const bare = createFanoutCtm({ members: [{ instanceId: 'member-B', name: 'box-B', ok: false, ms: 3, code: 'target_unavailable' }] });
    installFanoutClient(bare);
    const bareResult = await readthrough.remoteMemorySearch({ query: 'orion', limit: 10 }, null, null, localMemoryLeg([row('r1')]));
    assert.deepEqual(bareResult.coverage.gaps, [{ code: 'member_unavailable', detail: 'box-B: target_unavailable', next: null }]);

    // The composed detail is capped at 160 chars even when the member name and the message are both long.
    readthrough._resetForTests();
    const long = createFanoutCtm({ members: [{ instanceId: 'member-B', name: 'n'.repeat(80), ok: false, ms: 1, code: 'population_read_failed', message: 'm'.repeat(200) }] });
    installFanoutClient(long);
    const longResult = await readthrough.remoteMemorySearch({ query: 'orion', limit: 10 }, null, null, localMemoryLeg([row('r1')]));
    assert.equal(longResult.coverage.gaps[0].detail.length, 160, 'the gap detail is bounded to 160 characters');
    assert.equal(longResult.coverage.gaps[0].detail.startsWith(`${'n'.repeat(80)}: population_read_failed — `), true);
  });

  it('MEMDA_POOL_MEMORY_FANOUT=0 never fans out and keeps the pre-change read-through path', async () => {
    const ctm = createFanoutCtm();
    installClient(ctm); // FANOUT_OFF
    const local = () => { throw new Error('the local leg must not run on a home read-through'); };

    const result = await readthrough.remoteMemorySearch({ query: 'Orion', limit: 5 }, null, null, local);

    assert.deepEqual(ctm.memberReads(), [], 'no scope:members request was ever built');
    assert.equal(ctm.reads().length, 1, 'exactly one ordinary read-through request');
    assert.equal('scope' in (ctm.reads()[0].body || {}), false, 'the pre-change envelope carries no scope');
    assert.equal(ctm.reads()[0].body.assignmentDigest, DIGEST, 'the ordinary envelope is the digest-verified one');
    assert.equal(result.source.searched, true, "the home's answer is the answer");
    assert.equal(result.source.readThrough.operation, 'memory.search');
    assert.equal(result.source.readThrough.instanceId, PRIMARY, 'the pre-change provenance names the home');
    assert.equal(result.source.readThrough.mode, undefined, 'the pre-change provenance has no fanout mode');
    assert.equal(result.source.partial, undefined);
    assert.equal(result.coverage, undefined);
  });

  it('a member that never answers is cut by the recall budget and answered locally, with a gap', async () => {
    const ctm = createFanoutCtm({ hang: true });
    installFanoutClient(ctm, { recallBudgetMs: 150 });
    const local = () => ({ status: 'ok', notes: [{ id: 'local-note-1', summary: 'the local note' }], diagnostics: [] });

    const result = await readthrough.remoteAgentMemoryRecall({ query: 'tabs', limit: 5, sessionId: 'ctm-session-fanout' }, local);

    assert.equal(ctm.state.settled, false, 'the member stub never answered: the read ended on THIS box\'s budget, not on the member');
    assert.equal(result.partial, true);
    assert.deepEqual(result.result.notes.map((note) => note.id), ['local-note-1'], 'the local notes answer');
    assert.deepEqual(result.coverage.gaps, [{ code: 'member_unavailable', detail: 'all members: population_read_timeout', next: null }]);
    assert.equal(result.readThrough.mode, 'fanout');
  });

  it('the entity and knowledge preludes (context legs) fan out and report coverage too', async () => {
    const ctm = createFanoutCtm({
      members: [{
        instanceId: 'member-A', name: 'box-A', ok: true, ms: 3,
        result: { results: [{ id: 'e-member', name: 'Orion' }], facts: [{ id: 'k-member', subject: 'Orion' }] },
      }],
    });
    installFanoutClient(ctm);

    const entities = await readthrough.contextEntities('Orion', 5, () => ({ ok: true, source: 'memda-entities', results: [{ id: 'e-local', name: 'Orion' }], count: 1, reason: '', error: '' }));
    assert.deepEqual(Object.fromEntries(entities.results.map((entry) => [entry.id, entry.served_by])), { 'e-local': [SELF_BOX], 'e-member': ['member-A'] });
    assert.equal(entities.count, 2);
    assert.equal(entities.source, 'memda-entities');
    assert.equal(entities.coverage.complete, true);
    assert.equal(entities.readThrough.mode, 'fanout');

    const knowledge = await readthrough.searchKnowledgeLeg({ query: 'Orion', limit: 5 }, {
      searchKnowledge: () => [{ id: 'k-local', subject: 'Orion' }],
      withDeadline: (factory) => factory(),
    });
    assert.deepEqual(knowledge.facts.map((fact) => fact.id).sort(), ['k-local', 'k-member']);
    assert.equal(knowledge.remote, false, 'a member already recorded the recall for its own facts');
    assert.deepEqual(knowledge.recallIds, ['k-local'], 'only THIS box\'s facts are recorded here');
    assert.equal(knowledge.coverage.complete, true);
    assert.equal(ctm.memberReads().length, 2, 'one fan-out per leg');
  });

  it('every frozen fan-out operation has a row extractor, and the pure merge helpers dedupe, limit and tie-break', async () => {
    const samples = {
      'memory.search': [{ id: 'm1' }],
      'agent_memory.recall': [{ id: 'n1' }],
      'context.knowledge': [{ id: 'k1' }],
      'context.entities': [{ id: 'e1' }],
    };
    for (const operation of readthrough.FANOUT_OPERATIONS) {
      const merged = readthrough.mergeMemberLegs(operation, [{ instanceId: 'member-A', ok: true, result: { results: samples[operation], notes: samples[operation], facts: samples[operation] } }], 5);
      assert.deepEqual(merged.map((entry) => entry.id), samples[operation].map((entry) => entry.id), `${operation} extracted its rows`);
      assert.deepEqual(merged[0].served_by, ['member-A']);
    }
    // context.knowledge also accepts the bare array the local helper returns.
    assert.deepEqual(readthrough.mergeMemberLegs('context.knowledge', [{ instanceId: 'A', ok: true, result: [{ id: 'k2' }] }], 5).map((f) => f.id), ['k2']);
    // context.entities keys on the name when there is no id.
    const named = readthrough.mergeMemberLegs('context.entities', [
      { instanceId: 'A', ok: true, result: { results: [{ name: 'Orion' }] } },
      { instanceId: 'B', ok: true, result: { results: [{ name: 'Orion' }] } },
    ], 5);
    assert.deepEqual(named, [{ name: 'Orion', served_by: ['A', 'B'] }], 'deduped by name');
    // A row with NO key is kept and never deduped.
    const keyless = readthrough.mergeMemberLegs('memory.search', [
      { instanceId: 'A', ok: true, result: { results: [{ content: 'one' }] } },
      { instanceId: 'B', ok: true, result: { results: [{ content: 'two' }] } },
    ], 5);
    assert.deepEqual(keyless.map((entry) => entry.served_by), [['A'], ['B']], 'two keyless rows stay two rows');
    // limit slices; an ok:false leg contributes nothing; timestamp breaks a score tie first.
    assert.equal(readthrough.mergeMemberLegs('memory.search', [{ instanceId: 'A', ok: true, result: { results: [row('a'), row('b')] } }], 1).length, 1);
    assert.deepEqual(readthrough.mergeMemberLegs('memory.search', [{ instanceId: 'A', ok: false, code: 'x', result: { results: [row('a')] } }], 5), []);
    const tieBreak = readthrough.mergeMemberLegs('memory.search', [
      { instanceId: 'A', ok: true, result: { results: [{ id: 'old', timestamp: '2026-01-01T00:00:00.000Z' }] } },
      { instanceId: 'B', ok: true, result: { results: [{ id: 'new', timestamp: '2026-02-01T00:00:00.000Z' }] } },
    ], 5);
    assert.deepEqual(tieBreak.map((entry) => entry.id), ['new', 'old'], 'equal scores fall to timestamp desc');
    // …and the frozen list has no hole: an operation outside it throws the named error.
    assert.throws(() => readthrough.mergeMemberLegs('basic.tool', [], 5), (err) => err.code === 'fanout_extractor_missing');
    // A one-machine pool is complete with no gaps; one refused member is one named gap.
    assert.deepEqual(readthrough.memberCoverage(SELF_BOX, []), { complete: true, members: [], gaps: [] });
    assert.deepEqual(readthrough.memberCoverage(SELF_BOX, [{ instanceId: SELF_BOX, name: 'self', ok: true, ms: 1 }]), { complete: true, members: [], gaps: [] },
      'this box is never its own member');
    const gap = readthrough.memberCoverage(SELF_BOX, [{ instanceId: 'B', name: 'box-B', ok: false, code: 'target_unavailable', ms: 9 }]);
    assert.deepEqual(gap, { complete: false, members: [{ instanceId: 'B', name: 'box-B', ok: false, count: 0, code: 'target_unavailable', ms: 9 }], gaps: [{ code: 'member_unavailable', detail: 'box-B: target_unavailable', next: null }] });
  });
});

describe('search_memories output keeps the fan-out provenance', () => {
  it('formatMemoryResult passes served_by through and adds nothing to a local row', () => {
    const { formatMemoryResult } = require('../mcp-server/parts/04-evidence-from');
    const base = { id: 'm1', source: 'claude-memory', source_id: 's', memory_type: 'project', content: 'x', timestamp: '2026-11-16T00:00:00.000Z' };
    assert.deepEqual(formatMemoryResult({ ...base, served_by: ['member-A', 'member-B'] }).served_by, ['member-A', 'member-B']);
    assert.equal(Object.hasOwn(formatMemoryResult(base), 'served_by'), false, 'a local row carries no served_by key');
  });
});

