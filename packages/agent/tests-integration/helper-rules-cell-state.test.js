'use strict';

// The `explore` rule cell reader that gates
// the exploration hand-off block in the MCP `initialize` instructions.
//
// The cell lives in helper_rule_cells, so this file pins the
// FAIL-OPEN contract: no db, no table, no row, an unknown state or any read error reads 'on'
// (today's guidance keeps being served). The transport plumbing (the stdio proxy's bounded GET,
// via fetchExploreCellState/httpJsonGet) is pinned here too.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Database = require('better-sqlite3');

const {
  DEFAULT_EXPLORE_STATE,
  EXPLORE_STATES,
  GUIDANCE_TIMEOUT_MS,
  fetchExploreCellState,
  guidancePathFor,
  httpJsonGet,
  leadAgentFromClientInfo,
  leadGuidanceForMessage,
  readExploreCellState,
} = require('../lib/helper-rules/cell-state');

const CELL_KEY = (agent) => `explore|default|${agent}`;

function cellDb({ state, agent = 'codex', table = true } = {}) {
  const db = new Database(':memory:');
  if (table) {
    db.exec('CREATE TABLE helper_rule_cells (cell_key TEXT PRIMARY KEY, state TEXT, updated_at TEXT)');
    if (state !== undefined) {
      db.prepare('INSERT INTO helper_rule_cells (cell_key, state, updated_at) VALUES (?, ?, ?)')
        .run(CELL_KEY(agent), state, new Date(0).toISOString());
    }
  }
  return db;
}

function withServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

test('the exported state vocabulary is exactly on/off/probe and the default is on', () => {
  assert.deepEqual([...EXPLORE_STATES], ['on', 'off', 'probe']);
  assert.equal(DEFAULT_EXPLORE_STATE, 'on');
  assert.equal(GUIDANCE_TIMEOUT_MS, 1500);
});

test('readExploreCellState reads the per-agent row: off stays off, probe stays probe, on stays on', () => {
  for (const state of ['on', 'off', 'probe']) {
    for (const agent of ['codex', 'claude']) {
      const db = cellDb({ state, agent });
      try {
        assert.equal(readExploreCellState(db, agent), state, `${agent}: ${state} must round-trip`);
      } finally {
        db.close();
      }
    }
  }
});

test('readExploreCellState is per-agent: the other harness\'s row is not consulted', () => {
  const db = cellDb({ state: 'off', agent: 'codex' });
  try {
    assert.equal(readExploreCellState(db, 'codex'), 'off');
    assert.equal(readExploreCellState(db, 'claude'), 'on', 'a missing row for this agent means on');
  } finally {
    db.close();
  }
});

test('readExploreCellState fails open to on: missing table, missing row, unknown state, no db', () => {
  const noTable = new Database(':memory:');
  const emptyTable = cellDb();
  const unknown = cellDb({ state: 'paused' });
  try {
    assert.equal(readExploreCellState(noTable, 'claude'), 'on', 'the table does not exist yet');
    assert.equal(readExploreCellState(emptyTable, 'claude'), 'on', 'no row for this agent');
    assert.equal(readExploreCellState(unknown, 'claude'), 'on', 'an unrecognized state is not a switch');
    assert.equal(readExploreCellState(null, 'claude'), 'on', 'no db handle at all');
    assert.equal(readExploreCellState(undefined, 'claude'), 'on');
    assert.equal(readExploreCellState({}, 'claude'), 'on', 'a non-db object is not a db');
  } finally {
    noTable.close();
    emptyTable.close();
    unknown.close();
  }
});

test('readExploreCellState fails open to on when the read itself throws', () => {
  const throwing = {
    prepare() {
      throw new Error('database is locked');
    },
  };
  assert.equal(readExploreCellState(throwing, 'codex'), 'on');

  const throwingStatement = { prepare: () => ({ get() { throw new Error('SQLITE_BUSY'); } }) };
  assert.equal(readExploreCellState(throwingStatement, 'claude'), 'on');
});

test('leadAgentFromClientInfo: codex by name (case-insensitive), claude otherwise', () => {
  assert.equal(leadAgentFromClientInfo({ name: 'codex-cli' }), 'codex');
  assert.equal(leadAgentFromClientInfo({ name: 'codex-mcp-client' }), 'codex');
  assert.equal(leadAgentFromClientInfo({ name: 'Codex' }), 'codex');
  assert.equal(leadAgentFromClientInfo({ name: 'claude-code' }), 'claude');
  assert.equal(leadAgentFromClientInfo({ name: 'claude-ai' }), 'claude');
  assert.equal(leadAgentFromClientInfo({}), 'claude');
  assert.equal(leadAgentFromClientInfo(undefined), 'claude');
  assert.equal(leadAgentFromClientInfo(null), 'claude');
});

test('leadGuidanceForMessage resolves the agent from clientInfo and survives an uninitialized brain', () => {
  const db = cellDb({ state: 'probe', agent: 'codex' });
  try {
    const codex = leadGuidanceForMessage({ method: 'initialize', params: { clientInfo: { name: 'codex-mcp-client' } } }, { getDb: () => db });
    assert.deepEqual(codex, { explore: 'probe' });

    const claude = leadGuidanceForMessage({ method: 'initialize', params: { clientInfo: { name: 'claude-code' } } }, { getDb: () => db });
    assert.deepEqual(claude, { explore: 'on' }, 'the codex row does not gate a claude lead');

    // brain.getDb() throws before initDb() -- the initialize reply must still be served.
    const uninitialized = { getDb() { throw new Error('Database not initialized. Call initDb() first.'); } };
    assert.deepEqual(leadGuidanceForMessage({ method: 'initialize', params: {} }, uninitialized), { explore: 'on' });
    assert.deepEqual(leadGuidanceForMessage({ method: 'initialize' }, undefined), { explore: 'on' });
    // Only initialize carries instructions: every other message (or none) skips the read.
    assert.equal(leadGuidanceForMessage({ method: 'tools/call', params: {} }, { getDb: () => db }), undefined);
    assert.equal(leadGuidanceForMessage({}, undefined), undefined);
  } finally {
    db.close();
  }
});

test('guidancePathFor names the read-only endpoint with the agent', () => {
  assert.equal(guidancePathFor('codex'), '/api/memda/helper-rules/guidance?agent=codex');
  assert.equal(guidancePathFor('claude'), '/api/memda/helper-rules/guidance?agent=claude');
});

test('httpJsonGet reads the daemon payload and rejects a non-200 answer', async () => {
  const ok = await withServer((req, res) => {
    assert.equal(req.url, guidancePathFor('codex'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, explore: 'probe' }));
  });
  try {
    assert.deepEqual(await httpJsonGet({ port: ok.port, path: guidancePathFor('codex') }), { ok: true, explore: 'probe' });
  } finally {
    await ok.close();
  }

  const failing = await withServer((req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unavailable' }));
  });
  try {
    await assert.rejects(() => httpJsonGet({ port: failing.port, path: guidancePathFor('claude') }), /HTTP 503/);
  } finally {
    await failing.close();
  }
});

test('fetchExploreCellState returns the served state for a working requestFn', async () => {
  const served = await withServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, explore: 'off' }));
  });
  try {
    const state = await fetchExploreCellState({
      agent: 'claude',
      requestFn: (path) => httpJsonGet({ port: served.port, path }),
    });
    assert.equal(state, 'off');
  } finally {
    await served.close();
  }
});

test('fetchExploreCellState fails open to on: requestFn rejects, throws, is missing, or answers garbage', async () => {
  assert.equal(await fetchExploreCellState({}), 'on', 'no requestFn at all');
  assert.equal(await fetchExploreCellState({ agent: 'codex' }), 'on');
  assert.equal(await fetchExploreCellState({ requestFn: null, agent: 'codex' }), 'on');
  assert.equal(await fetchExploreCellState({ requestFn: () => Promise.reject(new Error('ECONNREFUSED')) }), 'on');
  assert.equal(await fetchExploreCellState({ requestFn: () => { throw new Error('ECONNREFUSED'); } }), 'on');
  assert.equal(await fetchExploreCellState({ requestFn: async () => ({ ok: true }) }), 'on', 'no explore field');
  assert.equal(await fetchExploreCellState({ requestFn: async () => ({ ok: true, explore: 'paused' }) }), 'on', 'unknown state');
  assert.equal(await fetchExploreCellState({ requestFn: async () => null }), 'on');
  assert.equal(await fetchExploreCellState({ requestFn: async () => ({ ok: true, explore: 'probe' }) }), 'probe');
});

// Both deadline tests run on mock timers: the deadline is proven by ticking the fake clock to it,
// never by measuring wall time.
test('fetchExploreCellState gives up on its own deadline and the timer does not outlive the call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clearSpy = t.mock.method(globalThis, 'clearTimeout');
  let settled = false;
  const pending = fetchExploreCellState({ requestFn: () => new Promise(() => {}), timeoutMs: 50 })
    .then((state) => { settled = true; return state; });
  t.mock.timers.tick(49);
  await Promise.resolve();
  assert.equal(settled, false, 'nothing settles before the deadline');
  t.mock.timers.tick(1);
  assert.equal(await pending, 'on');
  assert.equal(clearSpy.mock.callCount(), 1, 'the deadline timer is cleared in finally');
});

test('fetchExploreCellState gives up on a hung daemon at the 1500 ms default', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const pending = fetchExploreCellState({ agent: 'codex', requestFn: () => new Promise(() => {}) })
    .then((state) => { settled = true; return state; });
  t.mock.timers.tick(GUIDANCE_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(settled, false, 'nothing settles before the default deadline');
  t.mock.timers.tick(1);
  assert.equal(await pending, 'on');
});

// The read-only endpoint the stdio proxy calls (mounted from api-memda.js's routeMemdaApi).
test('helper-rules-api: GET /api/memda/helper-rules/guidance answers { ok, explore } for the named agent', () => {
  const { handleHelperRulesApi } = require('../http/helper-rules-api');
  const call = (pathname, method = 'GET', deps = {}) => {
    const captured = {};
    const res = {
      writeHead(status, headers) { captured.status = status; captured.headers = headers; },
      end(body) { captured.body = JSON.parse(body); },
    };
    return { handled: handleHelperRulesApi({ method }, res, new URL(`http://127.0.0.1${pathname}`), deps), captured };
  };

  const db = cellDb({ state: 'probe', agent: 'codex' });
  try {
    const deps = { brain: { getDb: () => db }, ensureBrainInit: () => true };

    const codex = call('/api/memda/helper-rules/guidance?agent=codex', 'GET', deps);
    assert.equal(codex.handled, true);
    assert.equal(codex.captured.status, 200);
    assert.deepEqual(codex.captured.body, { ok: true, explore: 'probe' });

    // An unknown/missing agent reads the claude cell (which has no row here -> 'on').
    assert.deepEqual(call('/api/memda/helper-rules/guidance', 'GET', deps).captured.body, { ok: true, explore: 'on' });
    assert.deepEqual(call('/api/memda/helper-rules/guidance?agent=emacs', 'GET', deps).captured.body, { ok: true, explore: 'on' });

    // A brain that is not initialized (or refuses) still answers, fail-open.
    assert.deepEqual(call('/api/memda/helper-rules/guidance?agent=codex', 'GET', { brain: null }).captured.body, { ok: true, explore: 'on' });
    const uninitialized = { brain: { getDb() { throw new Error('Database not initialized. Call initDb() first.'); } }, ensureBrainInit: () => false };
    assert.deepEqual(call('/api/memda/helper-rules/guidance?agent=codex', 'GET', uninitialized).captured.body, { ok: true, explore: 'on' });

    // Read-only: a write verb is refused, and any other path is not this handler's business.
    const post = call('/api/memda/helper-rules/guidance?agent=codex', 'POST', deps);
    assert.equal(post.handled, true);
    assert.equal(post.captured.status, 405);
    assert.equal(call('/api/memda/helper-rules', 'GET', deps).handled, false);
    assert.equal(call('/api/memda/helper-rules/guidance/extra', 'GET', deps).handled, false);
  } finally {
    db.close();
  }
});
