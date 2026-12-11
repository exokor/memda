'use strict';

// The `population`
// block of `memda_memory_status` — "one status call answers 'what is this box seeing?'".
//
// The block is a PASSIVE read of process state: the cached routing snapshot (mode/home), the last read
// outcome (`last_readthrough_ok_at` / `last_refusal`), this box's own `brain_vv` (`replica_position`)
// and the last home position seen (`home_position_last_seen`). Two properties are the point of this
// file:
//   * a status call NEVER dials CTM — it reports the routing a read already cached, or `unknown`;
//   * the block renders with the FULL shape even when there is no brain and no read history, and never
//     throws.
//
// Everything runs through the REAL surface (`mcp-server`'s `executeTool('memda_memory_status')`) over an
// injected CTM transport and the sanctioned isolated-brain fixture (tests/helpers/temp-brain-db.js
// `cloneDb`) — never the live data dir. No server is listened on, no port is chosen, no sleep
// synchronizes anything.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const brainEvents = require('../lib/brain-events');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const readthrough = require('../memory/population-readthrough');
const storageReads = require('../memory/population-storage-reads');
const mcpServer = require('../mcp-server');

const PRIMARY = 'ctm-hub-fixture-3456-status';
const MEMBER = 'ctm-box-fixture-3456-status';
const DIGEST = 'digest-status-a';
const TOKEN = 'ctm-status-token';
const CTM_READ_PATH = '/api/population/read';
const STATUS_PATH = '/api/population/status';
const HOME_MARKER = 'Exampleton marker';
// The refusal code a primary-missing box returns.
const REFUSAL_CODE = 'population_read_primary_missing';
// The complete key set the block always carries, whatever the box's state (`fanout` is the
// fan-out's own sub-block).
const POPULATION_KEYS = [
  'fanout',
  'home',
  'home_position_last_seen',
  'last_readthrough_ok_at',
  'last_refusal',
  'mode',
  'replica_position',
  'transport',
];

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

/**
 * A stand-in CTM: it answers the LOCAL status read and either FORWARDS every read to the real home
 * dispatcher (as CTM does, optionally carrying the home's own `home_position`) or REFUSES it with the
 * observed typed code. `state.calls` is the dial ledger the "status never dials" assertions use.
 */
function createStandInCtm({ status = statusBody(), refuse = false, forwardHomePosition = false, homeOrigin = PRIMARY, members = null } = {}) {
  const state = { calls: [], status, memberReads: 0 };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === STATUS_PATH) return jsonTransport(200, state.status);
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    // The member fan-out — `members` supplies the legs.
    if (body && body.scope === 'members' && Array.isArray(members)) {
      state.memberReads += 1;
      return jsonTransport(200, { ok: true, operation: body.operation, scope: 'members', members });
    }
    if (refuse) return jsonTransport(503, { ok: false, code: REFUSAL_CODE });
    const outcome = await storageReads.dispatchPopulationRead(body);
    if (!outcome.ok) return jsonTransport(outcome.status || 500, { ok: false, code: outcome.code });
    return jsonTransport(200, {
      ok: true,
      operation: outcome.operation,
      result: outcome.result,
      assignmentDigest: DIGEST,
      ...(forwardHomePosition ? { home_position: { origin: homeOrigin, seq: 4_242 } } : {}),
    });
  }
  return { state, fetch: fetchStub, calls: () => state.calls.length };
}

// The federated read is default-ON in source, so the pre-change tests here pin it OFF
// through the injected env — the path they document, byte for byte. The fan-out's own status test
// below installs a client with an EMPTY injected env (flag ON) instead.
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

/** The `replica_position` the block must report: this box's own `brain_vv`, per origin. */
function expectedReplicaPosition({ scoped = null } = {}) {
  const rows = brain.getDb().prepare('SELECT origin_instance_id, max_seq FROM brain_vv ORDER BY origin_instance_id ASC').all();
  const position = {};
  for (const row of rows) {
    if (scoped && row.origin_instance_id !== scoped) continue;
    position[row.origin_instance_id] = Number(row.max_seq) || 0;
  }
  return position;
}

const statusPopulation = async () => (await mcpServer.executeTool('memda_memory_status', {})).population;

describe('population read-through status block', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-population-status-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
    brain.insertMemory({ source: 'slack', source_id: 'exampleton-status-1', memory_type: 'message', content: HOME_MARKER, timestamp: new Date().toISOString() });
  });

  after(() => {
    readthrough._resetForTests();
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => { clock = 1_000_000; });
  afterEach(() => { readthrough._resetForTests(); });

  it('a legacy box reports mode legacy, no refusal, and the complete shape', async () => {
    installLegacyClient();
    // One ordinary local read caches the routing snapshot (legacy: no credential, no dial at all).
    const searched = await mcpServer.executeTool('search_memories', { query: 'Exampleton', limit: 3 });
    assert.ok(searched.results.some((row) => row.content === HOME_MARKER), 'the legacy box stayed local');

    const population = await statusPopulation();
    assert.equal(population.mode, 'legacy');
    assert.equal(population.home, null);
    assert.equal(population.transport, 'none', 'a legacy box has no read-through transport to name');
    assert.equal(population.last_refusal, null);
    assert.equal(population.last_readthrough_ok_at, null);
    assert.equal(population.home_position_last_seen, null);
    assert.deepEqual(population.replica_position, expectedReplicaPosition(), 'the local brain_vv is reported as-is');
    assert.deepEqual(Object.keys(population).sort(), POPULATION_KEYS, 'the block is always fully shaped');
  });

  it('a readthrough box whose home refuses reports the mode, the refusal and the replica position', async () => {
    const ctm = createStandInCtm({ refuse: true });
    installClient(ctm);
    const refused = await mcpServer.executeTool('search_memories', { query: 'Exampleton', limit: 3 });
    assert.equal(refused.source.home_refusal, REFUSAL_CODE, 'the box really did see a typed refusal');
    assert.equal(ctm.calls(), 2, 'one status read and one refused home read');

    const population = await statusPopulation();
    assert.equal(population.mode, 'readthrough');
    assert.equal(population.home, PRIMARY);
    assert.equal(population.last_refusal, REFUSAL_CODE);
    assert.equal(population.last_readthrough_ok_at, null, 'nothing has answered successfully yet');
    assert.equal(population.transport, 'unknown', 'the CTM answer names no transport, so Memda does not invent one');
    assert.deepEqual(population.replica_position, expectedReplicaPosition(), 'replica_position comes from this box\'s brain_vv');

    // A status call is PASSIVE — it reuses the cached routing snapshot and never dials CTM.
    await statusPopulation();
    assert.equal(ctm.calls(), 2, 'no population status request is triggered by reading the status block');
  });

  it('after a successful home answer the ok time and the home position are recorded', async () => {
    const homeOrigin = String(brain.getDb().prepare('SELECT origin_instance_id FROM brain_vv ORDER BY origin_instance_id ASC LIMIT 1').get().origin_instance_id);
    assert.ok(homeOrigin, 'the fixture brain has a capture origin');

    const ctm = createStandInCtm({ forwardHomePosition: true, homeOrigin });
    installClient(ctm);
    const answered = await mcpServer.executeTool('search_memories', { query: 'Exampleton', limit: 3 });
    assert.equal(answered.source.partial, undefined, 'the home produced the answer');

    const population = await statusPopulation();
    assert.equal(population.mode, 'readthrough');
    assert.equal(population.home, PRIMARY);
    assert.equal(population.last_refusal, null);
    assert.equal(population.last_readthrough_ok_at, new Date(clock).toISOString(), 'the success is stamped on the box\'s own clock');
    assert.deepEqual(population.home_position_last_seen, { [homeOrigin]: 4_242 }, 'the home position the answer carried');
    assert.deepEqual(population.replica_position, expectedReplicaPosition({ scoped: homeOrigin }), 'the home origin is known, so only its row is reported');
  });

  it('the block renders with no brain and no cached routing snapshot, and never throws', async () => {
    const ctm = createStandInCtm();
    installClient(ctm);
    await mcpServer.executeTool('search_memories', { query: 'Exampleton', limit: 3 });
    assert.equal((await statusPopulation()).mode, 'readthrough');

    // No brain handle at all: the positions degrade to empty, the rest of the block still renders.
    brainEvents.setDbAccessor(null);
    try {
      const population = await statusPopulation();
      assert.deepEqual(Object.keys(population).sort(), POPULATION_KEYS);
      assert.equal(population.mode, 'readthrough', 'the cached routing survives a missing brain');
      assert.deepEqual(population.replica_position, {});
      assert.ok(population.last_readthrough_ok_at);
    } finally {
      brainEvents.setDbAccessor(() => brain.getDb());
    }

    // No cached routing snapshot either: `unknown` is the honest answer, never a fresh dial.
    readthrough._resetForTests();
    const cold = readthrough.populationStatus();
    assert.equal(cold.mode, 'unknown');
    assert.equal(cold.home, null);
    assert.equal(cold.transport, 'unknown');
    assert.equal(cold.last_refusal, null);
    assert.equal(cold.last_readthrough_ok_at, null);
    assert.deepEqual(cold.replica_position, expectedReplicaPosition(), 'a fresh snapshot still reads the local brain_vv');
    assert.equal(ctm.calls(), 2, 'not even an unconfigured status read dialled CTM');
  });

  // The fan-out's own block — the
  // last outcome PER MEMBER, as this box saw it. Reading it is passive: it dials nothing.
  it('the block reports the fan-out flag and the last outcome for every member', async () => {
    const ctm = createStandInCtm({
      members: [
        { instanceId: 'member-A', name: 'box-A', ok: true, ms: 5, result: { results: [{ id: 'r2', content: 'from A' }] } },
        { instanceId: 'member-B', name: 'box-B', ok: false, ms: 11, code: 'target_unavailable' },
      ],
    });
    installFanoutClient(ctm);

    const merged = await mcpServer.executeTool('search_memories', { query: 'Exampleton', limit: 5 });
    assert.equal(ctm.state.memberReads, 1, 'the read really did fan out');
    assert.equal(merged.coverage.complete, false, 'B did not answer');

    const population = await statusPopulation();
    assert.equal(typeof population.fanout.enabled, 'boolean', 'the flag is reported');
    assert.equal(population.fanout.last_at, new Date(clock).toISOString(), 'the last fan-out is stamped on this box\'s clock');
    assert.deepEqual(population.fanout.members, [
      { instanceId: 'member-A', last_ok_at: new Date(clock).toISOString(), last_code: '' },
      { instanceId: 'member-B', last_ok_at: null, last_code: 'target_unavailable' },
    ]);

    // A status call is PASSIVE: reading the block never fans out again.
    const callsAfter = ctm.calls();
    await statusPopulation();
    assert.equal(ctm.calls(), callsAfter, 'no request is triggered by reading the fanout block');
  });
});
