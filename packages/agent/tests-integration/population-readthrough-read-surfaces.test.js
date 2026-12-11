'use strict';

// The REMAINING memory read surfaces read through — the per-prompt hook recall
// (`memda_memory_recall`, which packages/ctm/lib/agent-memory-broker.js calls every turn), the
// explicit `memda_memory_read`, and `memda_diary_read` / `memda_writing_pack` / `get_brief`.
//
// Two properties are the point of this file:
//   * the scope is RESOLVED ON THE BOX (its own CTM proved the caller) and travels EXPLICITLY on the
//     wire — the home never re-derives an identity, and the payload is the closed projection;
//   * the whole call is BOUNDED (1,500 ms): a home that refuses or does not answer in time yields
//     THIS BOX's replica answer, marked partial with the coverage envelope — never an empty answer and
//     never the local rows dressed up as the home's.
//
// Everything runs through the real surfaces (lib/agent-memory-tools' executors, mcp-server's
// executeTool, the home dispatcher, the real store) over an injected CTM transport and the sanctioned
// isolated-brain fixture (tests/helpers/temp-brain-db.js cloneDb) — never the live data dir. No server
// is listened on, no port is chosen and no sleep synchronizes anything.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const readthrough = require('../memory/population-readthrough');
const storageReads = require('../memory/population-storage-reads');
const agentMemoryTools = require('../lib/agent-memory-tools');
const agentMemoryRecall = require('../brain/agent-memory-recall');
const agentMemoryBriefing = require('../context/agent-memory-briefing');
const { brainWrite } = require('../loops/brain-write');
const { hashSourceContent } = require('../brain/agent-memory-evidence');
const mcpServer = require('../mcp-server');
// The member-outcome ledger these two sites write into.
const usage = require('../lib/mcp-usage');

const PRIMARY = 'ctm-hub-fixture-3456-wp3';
const MEMBER = 'ctm-box-fixture-3456-wp3';
const DIGEST = 'digest-wp3-a';
const TOKEN = 'ctm-wp3-token';
const SESSION_A = 'ctm-session-wp3-a';
const PROVIDER_A = 'provider-wp3-a';
const SESSION_B = 'ctm-session-wp3-b';
const REPO_A = '/repo/wp3/a';
const CTM_READ_PATH = '/api/population/read';
const HOOK_QUERY = 'what is the example widget colour in the example project';
// Notes are EXTRACTIVE (write fidelity): body and summary are the writer's words verbatim. All values are synthetic.
const REPO_NOTE_SUMMARY = 'Example fact: the example widget colour is teal in the example repository.';
const OTHER_NOTE_SUMMARY = 'Example fact: the example widget colour is amber in the example notebook.';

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
 * A stand-in CTM: it answers the LOCAL status read and forwards every read to the REAL home
 * dispatcher (as CTM does) — optionally refusing it with a typed code, or stalling the POST forever so
 * only the whole-call budget can end the read. `homeStore` counts what the HOME was asked to do.
 */
function createStandInCtm({ refuse = null, stallRead = false, homeStore = null } = {}) {
  const state = { calls: [] };
  async function fetchStub(target, init = {}) {
    const parsed = new URL(String(target));
    const signal = init.signal;
    if (signal && signal.aborted) { const err = new Error('aborted'); err.name = 'AbortError'; throw err; }
    const body = init.body ? JSON.parse(init.body) : null;
    state.calls.push({ method: init.method, path: parsed.pathname, body });
    if (parsed.pathname === '/api/population/status') return jsonTransport(200, statusBody());
    if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
    if (stallRead) {
      // Never answers; the abort the whole-call budget fires is the only way out.
      return new Promise((_resolve, reject) => {
        if (signal) signal.addEventListener('abort', () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); }, { once: true });
      });
    }
    if (refuse) return jsonTransport(503, { ok: false, code: refuse });
    const outcome = await storageReads.dispatchPopulationRead(body, homeStore ? { recallAgentMemory: homeStore } : {});
    return outcome.ok
      ? jsonTransport(200, { ok: true, operation: outcome.operation, result: outcome.result, assignmentDigest: DIGEST })
      : jsonTransport(outcome.status || 500, { ok: false, code: outcome.code });
  }
  return { state, fetch: fetchStub, reads: () => state.calls.filter((call) => call.method === 'POST') };
}

function installClient(ctm, extra = {}) {
  return readthrough.configureForTests({ fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, now: () => clock, env: { MEMDA_POOL_MEMORY_FANOUT: '0' } /* The home path = fan-out off */, ...extra });
}

function scopeRow(over = {}) {
  return { ok: true, session_id: SESSION_A, provider_session_id: PROVIDER_A, repository_id: REPO_A, process_generation: 1, client: 'claude', ...over };
}

/**
 * The dependency bundle lib/agent-memory-tools runs on — the SAME shape mcp-server's AGENT_MEMORY_DEPS
 * hands it, with a counted local store (`local`) and the real read-through client. the `local` counter
 * proves which side answered: a home read never consults the box's replica.
 */
function makeDeps({ scope = scopeRow(), local = null } = {}) {
  const counts = { local: 0, scopes: 0 };
  const deps = {
    ctmContextClient: { agentMemoryScope: async () => { counts.scopes += 1; return scope; } },
    recall: {
      recallAgentMemory: async (args) => { counts.local += 1; return local ? local(args) : agentMemoryRecall.recallAgentMemory(args); },
      readAgentMemory: (args) => { counts.local += 1; return agentMemoryRecall.readAgentMemory(args); },
    },
    brainWrite: (action, options) => brainWrite(action, options),
    briefing: agentMemoryBriefing,
    readthrough,
  };
  return { deps, counts };
}

/** The empty replica: a box whose own store cannot answer this query (nothing local to substitute). */
const emptyLocal = () => ({ status: 'empty', notes: [], diagnostics: [], observation: null });

function note(over = {}) {
  return {
    key: 'example-widget-colour', type: 'preference', summary: REPO_NOTE_SUMMARY,
    body: REPO_NOTE_SUMMARY,
    ...over,
  };
}

/** ONE note through the REAL write path, under an explicit trusted context. */
async function writeNote(identity, noteSpec) {
  const content = noteSpec.body;
  const quote = content;
  // An owner-attributed source type (a legacy coding_session_user_message row is never owner
  // evidence, so the real write path would refuse it as role_mismatch).
  const memory = brain.insertMemory({
    source: 'memda-chat', memory_type: 'user_message',
    content, timestamp: '2026-05-01T10:00:00.000Z',
  });
  const row = brain.getMemory(memory.id);
  return brainWrite('commitAgentMemory', {
    action: 'remember',
    note: noteSpec,
    evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote }],
    context: {
      session_id: identity.session_id,
      repository_id: identity.repository_id || null,
      allow_global: false,
      native_memory: null,
    },
  });
}

const recall = (deps, args = {}) => agentMemoryTools.executeRecall(deps, { parent_agent_session_id: SESSION_A, query: HOOK_QUERY, ...args }, {});

describe('population read-through (recall/read + diary/voice pack/get_brief)', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-population-wp3-'));
    cloneDb(testDir);
    brain.setOwner('name', 'Test User');
    // A diary row for the `memda_diary_read` surface (mcp-server's own reader keys on source +
    // memory_type), so the home-served answer has real content to return.
    brain.insertMemory({
      source: 'memda-diary', source_id: 'diary-wp3-1', memory_type: 'agent_diary',
      content: 'Diary: finished the read-through wiring.', timestamp: '2026-05-01T09:00:00.000Z',
    });
  });

  after(() => {
    readthrough._resetForTests();
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  });

  beforeEach(() => { clock = 1_000_000; });
  afterEach(() => { readthrough._resetForTests(); });

  it('a repository-scoped note the box does not hold is returned by the box recall when the home answers', async () => {
    const written = await writeNote(
      { session_id: SESSION_A, repository_id: REPO_A },
      note({ scope: { kind: 'repository', id: REPO_A } }),
    );
    assert.equal(written.ok, true, JSON.stringify(written));

    const seen = [];
    const ctm = createStandInCtm({ homeStore: (args) => { seen.push(args); return agentMemoryRecall.recallAgentMemory(args); } });
    installClient(ctm);
    const { deps, counts } = makeDeps({ local: emptyLocal });
    const result = await recall(deps);

    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.deepEqual(result.included_ids, [written.id], 'the HOME\'s repository-scoped note is the answer');
    assert.match(result.prompt_context, /example widget colour is teal in the example repository/);
    assert.equal(counts.local, 0, 'a home answer never consults the box replica');
    assert.equal(seen.length, 1, 'the home ran its own recall exactly once');

    assert.equal(ctm.reads().length, 1, 'exactly one read-through request, no retry');
    const body = ctm.reads()[0].body;
    assert.equal(body.operation, 'agent_memory.recall');
    assert.deepEqual(Object.keys(body.payload).sort(), ['allow_global', 'limit', 'memory_repository_id', 'query', 'repository_id', 'session_id'],
      'the closed scope projection: nothing but the box-resolved values rides the wire');
    assert.equal(body.payload.session_id, SESSION_A);
    assert.equal(body.payload.repository_id, REPO_A);
    assert.equal(body.payload.allow_global, true);
    // The portable axis is part of the closed projection and is explicit even when
    // this box has no portable registration — the key rides as `null`, never omitted and never derived.
    assert.equal(body.payload.memory_repository_id, null);
    assert.equal(result.partial, undefined, 'the home answered: no partial marker');
    assert.equal(result.readThrough.ok, true);
    assert.equal(result.readThrough.operation, 'agent_memory.recall');
  });

  it('another session\'s session-scoped note is never returned (the home scope filter is unchanged)', async () => {
    const other = await writeNote(
      { session_id: SESSION_B, repository_id: null },
      note({ key: 'private-notebook', summary: OTHER_NOTE_SUMMARY, body: OTHER_NOTE_SUMMARY, scope: { kind: 'session', id: SESSION_B } }),
    );
    assert.equal(other.ok, true, JSON.stringify(other));

    const ctm = createStandInCtm();
    installClient(ctm);
    const { deps } = makeDeps();
    const result = await recall(deps);

    assert.equal(ctm.reads().length, 1);
    assert.ok(!result.included_ids.includes(other.id), `${other.id} belongs to ${SESSION_B} and is never returned to ${SESSION_A}`);
    assert.doesNotMatch(result.prompt_context, /example widget colour is amber in the example notebook/);
    // …and the box's own replica does not leak it either: the local fallback applies the same scope.
    const local = await recall(makeDeps({ local: emptyLocal }).deps);
    assert.ok(!local.included_ids.includes(other.id));
  });

  it('a home refusal answers from the box replica, marked partial with a home_unavailable gap', async () => {
    const ctm = createStandInCtm({ refuse: 'population_read_primary_missing' });
    installClient(ctm);
    const { deps, counts } = makeDeps();
    const result = await recall(deps);

    assert.equal(ctm.reads().length, 1, 'one home attempt, no retry');
    assert.equal(counts.local, 1, 'the box\'s own recall produced the answer');
    assert.equal(result.status, 'ok');
    assert.ok(result.included_ids.length > 0, 'never zero rows for a query the replica can answer');
    assert.equal(result.partial, true, 'the answer is LOUDLY this box\'s');
    assert.equal(result.readThrough.partial, true);
    assert.equal(result.readThrough.home_refusal, 'population_read_primary_missing');
    assert.equal(result.readThrough.answered_by, 'local-replica');
    assert.equal(result.readThrough.home, PRIMARY);
    assert.deepEqual(result.coverage.gaps.map((gap) => gap.code), ['home_unavailable']);
  });

  it('a home that never answers past the whole-call budget yields the local partial', async () => {
    const ctm = createStandInCtm({ stallRead: true });
    installClient(ctm, { recallBudgetMs: 40 });
    const { deps, counts } = makeDeps();
    // Causal, not wall-clock: the stalled home is cut off by the budget, so the refusal names the
    // exhausted budget and the local recall answers (no elapsed-time assertion; test-timing-lint TM-2).
    const result = await recall(deps);

    assert.equal(counts.local, 1, 'the local recall answered once the budget was spent');
    assert.equal(result.partial, true);
    assert.match(result.readThrough.home_refusal, /^population_read_(timeout|aborted)$/, 'the refusal names the exhausted budget');
    assert.deepEqual(result.coverage.gaps.map((gap) => gap.code), ['home_unavailable']);
  });

  it('(read path): memda_memory_read reads through with the same explicit scope and falls back partial', async () => {
    const written = await writeNote(
      { session_id: SESSION_A, repository_id: REPO_A },
      note({ key: 'explicit-read', summary: 'Example fact: keep the example widget colour teal in the example repository.', body: 'Example fact: keep the example widget colour teal in the example repository.', scope: { kind: 'repository', id: REPO_A } }),
    );
    assert.equal(written.ok, true, JSON.stringify(written));

    const ctm = createStandInCtm();
    installClient(ctm);
    const { deps, counts } = makeDeps({ local: () => ({ ok: false, reason: 'not_found' }) });
    const read = await agentMemoryTools.executeRead(deps, { parent_agent_session_id: SESSION_A, id: written.id }, {});
    assert.equal(read.status, 'ok', JSON.stringify(read));
    assert.equal(read.found, true);
    assert.equal(read.id, written.id);
    assert.equal(counts.local, 0, 'the home answered the explicit read');

    const body = ctm.reads()[0].body;
    assert.equal(body.operation, 'agent_memory.read');
    assert.deepEqual(Object.keys(body.payload).sort(), ['allow_global', 'id', 'repository_id', 'session_id']);
    assert.equal(body.payload.id, written.id);

    // Home down: the box's own store answers, marked partial.
    const down = createStandInCtm({ refuse: 'population_read_unavailable' });
    installClient(down);
    const fallback = await agentMemoryTools.executeRead(deps, { parent_agent_session_id: SESSION_A, id: written.id }, {});
    assert.equal(fallback.partial, true);
    assert.equal(fallback.readThrough.home_refusal, 'population_read_unavailable');
    assert.equal(fallback.coverage.gaps[0].code, 'home_unavailable');
  });

  it('memda_diary_read, memda_writing_pack and get_brief route to the home and fall back partial', async () => {
    const cases = [['memda_diary_read', { limit: 5 }], ['memda_writing_pack', {}], ['get_brief', {}]];

    const ctm = createStandInCtm();
    installClient(ctm);
    for (const [name, args] of cases) {
      const result = await mcpServer.executeTool(name, args);
      assert.ok(result && typeof result === 'object', `${name} answered`);
      assert.equal(result.readThrough && result.readThrough.ok, true, `${name}: the home produced the answer`);
      assert.equal(result.partial, undefined, `${name}: a home answer is never marked partial`);
    }
    assert.deepEqual(ctm.reads().map((call) => call.body.payload.name), cases.map(([name]) => name),
      'each surface left the box as the same closed basic.tool projection');
    // The CTM envelope is the fixed five keys; the inner `{v, operation, payload}` is what the home
    // receives (proved by the sibling suite). Here: no third field ever rides beside the tool name.
    for (const call of ctm.reads()) assert.deepEqual(Object.keys(call.body.payload).sort(), ['args', 'name']);

    const down = createStandInCtm({ refuse: 'population_read_primary_missing' });
    installClient(down);
    for (const [name, args] of cases) {
      const result = await mcpServer.executeTool(name, args);
      // The coverage envelope for a `basic.tool` read rides both the result's own `source` block and its
      // top-level `readThrough` — exactly as every other basic tool's partial does.
      assert.equal(result.source.partial, true, `${name}: the answer is this box's replica`);
      assert.equal(result.source.answered_by, 'local-replica');
      assert.equal(result.readThrough.partial, true);
      assert.equal(result.source.home_refusal, 'population_read_primary_missing');
      assert.equal(result.coverage.gaps[0].code, 'home_unavailable');
      assert.equal(result.readThrough.tool, name);
    }
  });

  it('a legacy (unconfigured) box is unchanged: no read-through, no partial marker on any of the five', async () => {
    readthrough.configureForTests({ fetch: async () => { throw new Error('unexpected dial from a legacy test'); }, baseUrl: 'http://127.0.0.1:3456', token: '', now: () => clock });
    const { deps } = makeDeps();
    const result = await recall(deps);
    assert.equal(result.readThrough, undefined, 'no read-through provenance is invented for a local box');
    assert.equal(result.partial, undefined);
    for (const name of ['memda_diary_read', 'memda_writing_pack', 'get_brief']) {
      const local = await mcpServer.executeTool(name, {});
      assert.ok(local && typeof local === 'object', `${name} still answered locally`);
      assert.equal(local.partial, undefined, `${name}: a legacy box never marks its own answer partial`);
    }
  });
});

describe('home dispatcher vocabulary (moved from the CTM mirror test)', () => {
  const recallPayload = Object.freeze({ query: 'what is the example widget colour', limit: 5, session_id: 'ctm-session-wp3-a', repository_id: '/repo/wp3/a', allow_global: true });
  const readPayload = Object.freeze({ id: 'note-wp3-1', session_id: 'ctm-session-wp3-a', repository_id: null, allow_global: true });

  it('the home validator accepts both operations and refuses a forbidden payload key', () => {
    for (const [operation, payload] of [['agent_memory.recall', recallPayload], ['agent_memory.read', readPayload]]) {
      assert.equal(storageReads.validateRequest({ v: 1, operation, payload }).ok, true, `${operation} is served by the home dispatcher`);
    }
    const unknown = storageReads.validateRequest({ v: 1, operation: 'agent_memory.recall', payload: { ...recallPayload, native_memory: {} } });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, 'population_read_forbidden_field');
    const missingSession = storageReads.validateRequest({ v: 1, operation: 'agent_memory.read', payload: { id: 'note-1' } });
    assert.equal(missingSession.ok, true, 'the envelope check is the CTM validator\'s job; the home refuses the missing session id in the handler');
    assert.equal(missingSession.payload.session_id, undefined);
  });
});

// What the two
// read-through wrappers write into the DURABLE member-outcome ledger
// (`memory_read_member_outcomes`, lib/mcp-usage.js#recordMemberOutcome). Two properties of the
// ledger reads are pinned here:
//   * a refusal decided BEFORE any dial still names its CAUSE (the route snapshot's own reason) and
//     its real elapsed time — it is not filed as a nameless `population_read_unavailable`, 0 ms row;
//   * a row never files a member under the literal `ctm` (which is not a machine): the CTM-wide
//     refusal names THIS instance, and a leg naming a machine the route does not list is flagged
//     `member_unlisted` instead of blending into the pool.
describe('read-through member-outcome ledger', () => {
  const UNLISTED = 'ctm-ghost-fixture-3456-wp8'; // invented: never a real pool member

  function ledgerKey(row) {
    return `${row.day}|${row.operation}|${row.member}|${row.role}|${row.outcome}|${row.code}`;
  }

  // The ledger AGGREGATES by (day, operation, member, role, outcome, code), and the rows above in this
  // file already wrote into it — so the assertion is on the DELTA one read contributed, never on the
  // absolute map.
  function ledgerSnapshot() {
    return new Map(usage.peekMemberOutcomeDeltas().map((row) => [ledgerKey(row), { calls: row.calls, total_ms: row.total_ms }]));
  }

  function ledgerDelta(before) {
    const added = [];
    for (const row of usage.peekMemberOutcomeDeltas()) {
      const prev = before.get(ledgerKey(row)) || { calls: 0, total_ms: 0 };
      if (row.calls > prev.calls) added.push({ ...row, calls: row.calls - prev.calls, total_ms: row.total_ms - prev.total_ms });
    }
    return added;
  }

  afterEach(() => { readthrough._resetForTests(); });

  it('a read refused before any dial records the route snapshot\'s own reason and a measured duration', async () => {
    // A status that PARSES but names no assignment: `interpretStatus` -> mode `unknown`, reason
    // `population_assignment_incomplete`. The read must stop there — one status dial, then nothing.
    let tick = 0;
    const dials = [];
    const fetchStub = async (target) => {
      const parsed = new URL(String(target));
      dials.push(parsed.pathname);
      if (parsed.pathname !== '/api/population/status') throw new Error(`the read dialled ${parsed.pathname} after the snapshot was unusable`);
      return jsonTransport(200, { ok: true, runtime: { configured: true, self: MEMBER, roots: [], assignmentDigest: DIGEST, revision: 3 } });
    };
    readthrough.configureForTests({
      fetch: fetchStub, baseUrl: 'http://127.0.0.1:3456', token: TOKEN,
      // A clock that MOVES, so "measured duration" is a real elapsed time and not a fixed 0.
      now: () => { tick += 1; return 1_000_000 + tick; },
      env: { MEMDA_POOL_MEMORY_FANOUT: '0' },
    });

    const before = ledgerSnapshot();
    const outcome = await readthrough.getClient().read('basic.tool', { name: 'memda_user_profile', args: {} });
    const rows = ledgerDelta(before);

    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'population_assignment_incomplete', 'the refusal names the route snapshot\'s own reason');
    assert.deepEqual(dials, ['/api/population/status'], 'exactly one dial — the status read; the refused read never left the box');

    assert.equal(rows.length, 1, JSON.stringify(rows));
    const row = rows[0];
    assert.equal(row.operation, 'basic.tool', 'the no-dial refusal class is its OWN operation, never `other`');
    assert.equal(row.code, 'population_assignment_incomplete', 'the cause survives as the code — not a nameless `population_read_unavailable`, not `other`');
    assert.notEqual(row.code, 'other');
    assert.equal(row.outcome, 'refused');
    assert.equal(row.role, 'home');
    assert.equal(row.member, 'unknown', 'no snapshot named a home: the row says unknown rather than substituting a local id');
    assert.ok(row.total_ms > 0, `the refusal cost real elapsed time (got ${row.total_ms} ms)`);
  });

  it('a CTM-wide fan-out refusal names THIS instance, never the literal `ctm`', async () => {
    const ctm = createStandInCtm({ refuse: 'population_read_unavailable' });
    // Fan-out ON (the `memory.search` fleet read), so `readMembers` is the recording point.
    readthrough.configureForTests({ fetch: ctm.fetch, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, now: () => clock, env: {} });

    const before = ledgerSnapshot();
    const outcome = await readthrough.getClient().readMembers('memory.search', { query: HOOK_QUERY, limit: 5 });
    const rows = ledgerDelta(before);

    assert.equal(outcome.handled, true);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, 'population_read_unavailable');
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0].member, MEMBER, 'the row names this instance id from the routing snapshot');
    assert.notEqual(rows[0].member, 'ctm', '`ctm` is not a machine and no longer a member key');
    assert.equal(rows[0].role, 'home');
    assert.equal(rows[0].operation, 'memory.search');
    assert.equal(rows[0].outcome, 'refused');
    assert.equal(rows[0].code, 'population_read_unavailable');
  });

  it('a leg naming a machine the route does not list carries `member_unlisted`', async () => {
    const members = [
      { instanceId: PRIMARY, ok: true, count: 2, ms: 5, result: { results: [{ id: 'row-a' }, { id: 'row-b' }] } },
      { instanceId: UNLISTED, ok: false, code: 'machine_unreachable', ms: 3 },
    ];
    const fetchStub = async (target, init = {}) => {
      const parsed = new URL(String(target));
      if (parsed.pathname === '/api/population/status') return jsonTransport(200, statusBody());
      if (parsed.pathname !== CTM_READ_PATH) throw new Error(`unexpected path ${parsed.pathname}`);
      assert.equal(JSON.parse(init.body).scope, 'members', 'the fan-out rides the `members` scope');
      return jsonTransport(200, { ok: true, members });
    };
    readthrough.configureForTests({ fetch: fetchStub, baseUrl: 'http://127.0.0.1:3456', token: TOKEN, now: () => clock, env: {} });

    const before = ledgerSnapshot();
    const outcome = await readthrough.getClient().readMembers('memory.search', { query: HOOK_QUERY, limit: 5 });
    const rows = ledgerDelta(before);

    assert.equal(outcome.ok, true);
    assert.equal(rows.length, 2, JSON.stringify(rows));
    const byMember = new Map(rows.map((row) => [row.member, row]));
    // PRIMARY is the route's own home: a real, listed member keeps its own (empty) code.
    assert.equal(byMember.get(PRIMARY).code, '', 'a listed member keeps its own outcome code');
    assert.equal(byMember.get(PRIMARY).role, 'home');
    assert.equal(byMember.get(PRIMARY).outcome, 'ok');
    assert.equal(byMember.get(PRIMARY).total_ms, 5);
    // UNLISTED is named by a leg but is in NO assignment: flagged, and still recorded.
    const ghost = byMember.get(UNLISTED);
    assert.ok(ghost, `${UNLISTED} still gets a row — the read really happened`);
    assert.equal(ghost.code, 'member_unlisted');
    assert.equal(ghost.role, 'peer');
    assert.equal(ghost.outcome, 'refused');
    assert.equal(ghost.total_ms, 3);
    assert.ok(!rows.some((row) => row.member === 'ctm'), 'no row is filed under the literal `ctm`');
  });
});
