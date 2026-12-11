'use strict';

/**
 * The DURABLE
 * per-member memory-read ledger `memory_read_member_outcomes` (migration 111) and the ONE place
 * each outcome is observed — lib/population-readthrough.js's `read()` / `readMembers()` wrappers.
 *
 *   A fan-out with peer `peer-a` (ok, 3 rows, 40 ms) and home `home-b` (refused
 *          internal_caller_proof_required) writes exactly TWO rows after flushNow(): (peer-a, peer,
 *          ok, '') and (home-b, home, refused, internal_caller_proof_required), both with the
 *          operation.
 *   An unknown code is stored as `other`; an unknown role as `peer`.
 *   A writer rejection merges the member deltas back, and the next successful flush writes
 *          the summed counts exactly once.
 *
 * Everything runs through the REAL surfaces: the real read-through client (a stand-in CTM
 * answering `/api/population/status` and `/api/population/read`), the real lib/mcp-usage flusher
 * and the real brain store against a `:memory:` handle carrying the three written tables. No
 * server, no port, no sleep, no live data dir.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const readthrough = require('../lib/population-readthrough');
const { FANOUT_OPERATIONS, MEMBER_ROW_EXTRACTORS } = require('../lib/population-fanout');
const usage = require('../lib/mcp-usage');
const createMcpUsageStore = require('../brain/mcp-usage-store');
const { ensureMcpToolOutcomesSchema, ensureMemoryReadMemberOutcomesSchema } = require('../brain/mcp-usage-schema');

const HOME = 'home-b';
const SELF = 'box-x';
const DIGEST = 'digest-fixture-a';
const TOKEN = 'ctm-fixture-token';
const CTM_READ_PATH = '/api/population/read';
const FORBIDDEN_CODE = 'not_a_known_code';

// The legacy `mcp_tool_usage` DDL as migration 89 / brain/schema.js create it (the same fixture
// mcp-usage.test.js uses, so this file boots no brain).
const LEGACY_DDL = `
  CREATE TABLE IF NOT EXISTS mcp_tool_usage (
    day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool, client));
`;

// The closed code vocabulary the ledger promises to store verbatim; everything else
// must arrive as `other`.
const CLOSED_CODES = [
  '', 'internal_caller_proof_required', 'loopback_required', 'memda_token_unconfigured',
  'memda_token_invalid', 'memda_token_required', 'population_read_failed', 'population_read_timeout',
  'population_read_source_unknown', 'population_read_unavailable', 'member_deadline', 'member_unavailable',
  'machine_unreachable', 'machine_unknown', 'hub_unreachable', 'hub_grant_required', 'relay_unsupported', 'op_unknown',
];

function statusBody(runtime = {}) {
  return {
    ok: true,
    runtime: { configured: true, self: SELF, roots: [HOME], assignmentDigest: DIGEST, revision: 3, ...runtime },
  };
}

function jsonTransport(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

/** A stand-in CTM: it answers the local status read, the `scope:'members'` fan-out, and the
 * ordinary home read — each optionally refusing with a named code, exactly as the real CTM does.
 *
 * The route's `roots` is the pool's member list (`roots[0]` is the home), so
 * a fixture that fans out to members must LIST them — exactly as the real assignment does — or the
 * product flags each unlisted leg `member_unlisted`. The status body is therefore derived from the
 * members unless a caller passes one explicitly (which is how a test exercises the unlisted anomaly). */
function createFanoutCtm({ members = [], status = null, refuseFanout = null, homeRefusal = null, homeResult = null } = {}) {
  const memberIds = members.map((member) => member && member.instanceId).filter((id) => typeof id === 'string' && id);
  const routeStatus = status || statusBody({ roots: [HOME, ...memberIds] });
  const state = { calls: [] };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === '/api/population/status') return jsonTransport(200, routeStatus);
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (body && body.scope === 'members') {
      if (refuseFanout) return jsonTransport(503, { ok: false, code: refuseFanout });
      return jsonTransport(200, { ok: true, operation: body.operation, scope: 'members', members });
    }
    if (homeRefusal) return jsonTransport(503, { ok: false, code: homeRefusal });
    // The home read verifies the digest CTM pinned, so a stand-in must stamp it back.
    return jsonTransport(200, {
      ok: true,
      operation: body.operation,
      result: homeResult === null ? { results: [] } : homeResult,
      assignmentDigest: DIGEST,
    });
  }
  return { state, fetch: fetchStub, memberReads: () => state.calls.filter((call) => call.body && call.body.scope === 'members') };
}

function installClient(ctm, extra = {}) {
  return readthrough.configureForTests({
    fetch: ctm.fetch,
    baseUrl: 'http://127.0.0.1:3456',
    token: TOKEN,
    now: () => 1_700_000_000_000,
    ...extra,
  });
}

function freshDb() {
  const db = new Database(':memory:');
  db.exec(LEGACY_DDL);
  ensureMcpToolOutcomesSchema(db);
  ensureMemoryReadMemberOutcomesSchema(db);
  return db;
}

function rows(db) {
  return db.prepare(`
    SELECT day, operation, member, role, outcome, code, calls, total_ms
      FROM memory_read_member_outcomes
     ORDER BY member, role, outcome, code
  `).all();
}

/** Point the flusher at the REAL store, so a flush is a real transaction over the three tables. */
function writeThroughStore(db) {
  const store = createMcpUsageStore({ getDb: () => db });
  usage.setUsageWriter((legacy, outcomes, members) => store.upsertMcpToolUsage(legacy, outcomes, members));
}

async function drain() {
  // Clear whatever a previous test left behind without touching the writer.
  usage.setUsageWriter(() => 0);
  await usage.flushNow();
}

describe('member-outcome ledger: the recording points and the writer', () => {
  beforeEach(async () => { await drain(); });
  afterEach(() => { readthrough._resetForTests(); });

  it('one fan-out writes exactly two rows — the peer and the home — with the operation', async () => {
    const ctm = createFanoutCtm({
      members: [
        { instanceId: 'peer-a', name: 'box-a', ok: true, ms: 40, count: 3, result: { results: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] } },
        { instanceId: HOME, name: 'hub', ok: false, ms: 12, code: 'internal_caller_proof_required' },
      ],
    });
    installClient(ctm);
    const db = freshDb();
    writeThroughStore(db);
    try {
      const outcome = await readthrough.getClient().readMembers('memory.search', { query: 'orion', limit: 10 }, { deadlineMs: 8000 });
      // The public return is unchanged by the recording (the caller still gets the CTM's own answer).
      assert.equal(outcome.handled, true);
      assert.equal(outcome.ok, true);
      assert.equal(outcome.members.length, 2);
      assert.equal(ctm.memberReads().length, 1, 'exactly one fan-out request');

      await usage.flushNow();
      assert.deepEqual(rows(db).map((row) => ({ ...row, day: '<day>' })), [
        { day: '<day>', operation: 'memory.search', member: HOME, role: 'home', outcome: 'refused', code: 'internal_caller_proof_required', calls: 1, total_ms: 12 },
        { day: '<day>', operation: 'memory.search', member: 'peer-a', role: 'peer', outcome: 'ok', code: '', calls: 1, total_ms: 40 },
      ], 'exactly the two member legs, the home labelled home and the peer peer');
      assert.equal(rows(db)[0].day, usage.utcDay(), 'the row is bucketed on today (UTC)');
    } finally {
      db.close();
    }
  });

  it('an unknown code is stored as `other`, an unknown role as `peer`', async () => {
    const ctm = createFanoutCtm({
      members: [{ instanceId: 'peer-a', name: 'box-a', ok: false, ms: 3, code: FORBIDDEN_CODE }],
    });
    installClient(ctm);
    const db = freshDb();
    writeThroughStore(db);
    try {
      await readthrough.getClient().readMembers('memory.search', { query: 'orion' }, { deadlineMs: 8000 });
      // A caller that hands recordMemberOutcome a role outside the closed set is never trusted with
      // it: the ledger's keys stay bounded.
      usage.recordMemberOutcome({ operation: 'memory.search', member: 'peer-z', role: 'oracle', outcome: 'ok', code: '', ms: 1 });
      await usage.flushNow();
      const written = rows(db);
      assert.deepEqual(written.map((row) => [row.member, row.role, row.outcome, row.code]), [
        ['peer-a', 'peer', 'refused', 'other'],
        ['peer-z', 'peer', 'ok', ''],
      ], 'unmapped code -> other; unmapped role -> peer');
      assert.ok(!CLOSED_CODES.includes(FORBIDDEN_CODE), 'the fixture code really is outside the closed set');
    } finally {
      db.close();
    }
  });

  it('`machine_unknown` is recorded as itself, never collapsed to `other`', async () => {
    const ctm = createFanoutCtm({
      members: [{ instanceId: 'peer-g', name: 'box-g', ok: false, ms: 3, code: 'machine_unknown' }],
    });
    installClient(ctm);
    const db = freshDb();
    writeThroughStore(db);
    try {
      await readthrough.getClient().readMembers('memory.search', { query: 'orion' }, { deadlineMs: 8000 });
      await usage.flushNow();
      assert.deepEqual(rows(db).map((row) => [row.member, row.role, row.outcome, row.code]), [
        ['peer-g', 'peer', 'refused', 'machine_unknown'],
      ]);
    } finally {
      db.close();
    }
  });

  it('a leg the route does not list carries `member_unlisted`, and is still written', async () => {
    const ctm = createFanoutCtm({
      // The route lists the home and `peer-a`; `peer-x` is NOT a member of the pool this box was told
      // about — a stale or foreign id the fan-out still returned.
      status: statusBody({ roots: [HOME, 'peer-a'] }),
      members: [
        { instanceId: 'peer-a', name: 'box-a', ok: false, ms: 3, code: 'machine_unknown' },
        { instanceId: 'peer-x', name: 'box-x', ok: false, ms: 4, code: 'machine_unknown' },
      ],
    });
    installClient(ctm);
    const db = freshDb();
    writeThroughStore(db);
    try {
      await readthrough.getClient().readMembers('memory.search', { query: 'orion' }, { deadlineMs: 8000 });
      await usage.flushNow();
      // A LISTED peer keeps its own real code; an UNLISTED leg is flagged `member_unlisted` — its own
      // code is not trusted — but the row is still written, because the read really happened.
      assert.deepEqual(rows(db).map((row) => [row.member, row.role, row.outcome, row.code]), [
        ['peer-a', 'peer', 'refused', 'machine_unknown'],
        ['peer-x', 'peer', 'refused', 'member_unlisted'],
      ], 'a listed peer keeps its code; an unlisted leg is flagged — never silently blended into the pool');
    } finally {
      db.close();
    }
  });

  it('a rejected write merges the member deltas back and the next flush writes them exactly once', async () => {
    const written = [];
    let attempt = 0;
    usage.setUsageWriter(async (legacy, outcomes, members) => {
      attempt += 1;
      if (attempt === 1) throw new Error('writer rejected');
      written.push(...members);
      return legacy.length + outcomes.length + members.length;
    });

    usage.recordMemberOutcome({ operation: 'memory.search', member: 'peer-a', role: 'peer', outcome: 'ok', code: '', ms: 10 });
    usage.recordMemberOutcome({ operation: 'memory.search', member: 'peer-a', role: 'peer', outcome: 'ok', code: '', ms: 10 });
    await assert.rejects(() => usage.flushNow(), /writer rejected/);

    assert.deepEqual(usage.peekMemberOutcomeDeltas().map((row) => [row.calls, row.total_ms]), [[2, 20]],
      'the exact deltas came back — one entry, both calls, both latencies');

    assert.equal(await usage.flushNow(), 1, 'the retry writes the one merged row');
    assert.deepEqual(written.map((row) => [row.member, row.outcome, row.calls, row.total_ms]), [['peer-a', 'ok', 2, 20]]);
    assert.deepEqual(usage.peekMemberOutcomeDeltas(), [], 'a successful flush clears the map');

    // Exactly once: a third flush has nothing left to write. A duplicate would show up as calls 4.
    assert.equal(await usage.flushNow(), 0);
    assert.equal(written.length, 1);
  });

  it('(mid-flight arrivals): deltas recorded during a rejected write are added, never overwritten', async () => {
    const written = [];
    let release = null;
    const gate = new Promise((resolve) => { release = resolve; });
    let attempt = 0;
    usage.setUsageWriter(async (legacy, outcomes, members) => {
      attempt += 1;
      await gate;
      if (attempt === 1) throw new Error('writer rejected');
      written.push(...members);
      return members.length;
    });

    usage.recordMemberOutcome({ operation: 'context.knowledge', member: 'peer-a', role: 'peer', outcome: 'ok', code: '', ms: 4 });
    const flight = usage.flushNow();
    // Arrives while the write is in flight — it is not in the flush's snapshot.
    usage.recordMemberOutcome({ operation: 'context.knowledge', member: 'peer-a', role: 'peer', outcome: 'ok', code: '', ms: 6 });
    release();
    await assert.rejects(() => flight, /writer rejected/);

    assert.deepEqual(usage.peekMemberOutcomeDeltas().map((row) => [row.calls, row.total_ms]), [[2, 10]],
      'the rejected write\'s own row merges back ADDITIVELY with the arrival: 1+1 calls, 4+6 ms');
    assert.equal(await usage.flushNow(), 1);
    assert.deepEqual(written.map((row) => [row.calls, row.total_ms]), [[2, 10]], 'written once, summed');
  });

  it('records the operation, the home role, timeout codes and the CTM-wide refusal', async () => {
    // A whole-call CTM refusal names no member at all; the ledger still gets ONE row, under THIS
    // instance's own id (`_selfInstanceId()`), never the literal `ctm`.
    const refused = createFanoutCtm({ refuseFanout: 'internal_caller_proof_required' });
    installClient(refused);
    const db = freshDb();
    writeThroughStore(db);
    try {
      const outcome = await readthrough.getClient().readMembers('agent_memory.recall', { query: 'tabs' }, { deadlineMs: 8000 });
      assert.equal(outcome.handled, true);
      assert.equal(outcome.ok, false, 'the caller still sees the refusal unchanged');
      assert.equal(outcome.code, 'internal_caller_proof_required');
      await usage.flushNow();
      assert.deepEqual(rows(db).map((row) => [row.operation, row.member, row.role, row.outcome, row.code]),
        [['agent_memory.recall', SELF, 'home', 'refused', 'internal_caller_proof_required']]);
    } finally {
      db.close();
    }

    await drain();
    // A per-member deadline is a TIMEOUT, and a member that answered with no rows is EMPTY.
    const ctm = createFanoutCtm({
      members: [
        { instanceId: 'peer-a', name: 'box-a', ok: false, ms: 8000, code: 'member_deadline' },
        { instanceId: 'peer-b', name: 'box-b', ok: true, ms: 2, result: { results: [] } },
      ],
    });
    installClient(ctm);
    const db2 = freshDb();
    writeThroughStore(db2);
    try {
      await readthrough.getClient().readMembers('context.entities', { name: 'orion', limit: 5 }, { deadlineMs: 8000 });
      await usage.flushNow();
      assert.deepEqual(rows(db2).map((row) => [row.operation, row.member, row.role, row.outcome, row.code]), [
        ['context.entities', 'peer-a', 'peer', 'timeout', 'member_deadline'],
        ['context.entities', 'peer-b', 'peer', 'empty', ''],
      ]);
    } finally {
      db2.close();
    }
  });

  it('records the HOME read-through under role home — refused and answered — with the operation', async () => {
    const refused = createFanoutCtm({ homeRefusal: 'internal_caller_proof_required' });
    installClient(refused, { env: { MEMDA_POOL_MEMORY_FANOUT: '0' } });
    const db = freshDb();
    writeThroughStore(db);
    try {
      const outcome = await readthrough.getClient().read('agent_memory.read', { id: 'note-1', session_id: 's-1' });
      assert.equal(outcome.handled, true);
      assert.equal(outcome.code, 'internal_caller_proof_required', 'the caller still sees the home refusal unchanged');
      await usage.flushNow();
      assert.deepEqual(rows(db).map((row) => [row.operation, row.member, row.role, row.outcome, row.code, row.calls]),
        [['agent_memory.read', HOME, 'home', 'refused', 'internal_caller_proof_required', 1]],
        'the routing home is the member, and the read-through role is home');
    } finally {
      db.close();
    }

    await drain();
    // The same op, answered: `ok` with the empty code, under the same member/role.
    const answered = createFanoutCtm({ homeResult: { id: 'note-1', summary: 'the note' } });
    installClient(answered, { env: { MEMDA_POOL_MEMORY_FANOUT: '0' } });
    const db2 = freshDb();
    writeThroughStore(db2);
    try {
      const outcome = await readthrough.getClient().read('agent_memory.read', { id: 'note-1', session_id: 's-1' });
      assert.equal(outcome.ok, true);
      await usage.flushNow();
      assert.deepEqual(rows(db2).map((row) => [row.operation, row.member, row.role, row.outcome, row.code]),
        [['agent_memory.read', HOME, 'home', 'ok', '']]);
    } finally {
      db2.close();
    }
  });

  it('counts the member map in the flusher result, and leaves pending_calls to the legacy map', async () => {
    usage.setUsageWriter(async () => { throw new Error('writer rejected'); });
    usage.recordMemberOutcome({ operation: 'memory.search', member: 'peer-a', role: 'peer', outcome: 'ok', code: '', ms: 2 });
    const stop = usage.startMcpUsageFlusher({ intervalMs: 60_000 });
    const result = await stop();
    assert.equal(result.state, 'pending');
    assert.equal(result.pending_rows, 1, 'the member ledger counts as a pending row');
    assert.equal(result.pending_calls, 0, 'pending_calls stays the legacy call counter (a member outcome is not a tool call)');
    assert.equal(result.lost_tail_unknown, true);
    await drain();
  });

  it('the recorded operation vocabulary is the fan-out set plus the agent-memory reads', () => {
    // Not a behaviour test: pins that the fixture operations this file uses are the REAL ones.
    for (const operation of FANOUT_OPERATIONS) {
      assert.ok(typeof MEMBER_ROW_EXTRACTORS[operation] === 'function', `${operation} has a row extractor`);
    }
    assert.deepEqual(FANOUT_OPERATIONS, ['memory.search', 'agent_memory.recall', 'context.knowledge', 'context.entities']);
  });
});
