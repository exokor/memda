'use strict';

// @test-inputs: ../lib/usage-ledger/read/parts/02-read-ledger.js ../lib/usage-ledger/read/parts/01-table-columns.js

// The LEAD-ONLY reading of the usage ledger.
//
// `readUsageLedgerCalls` gains two OPTIONAL payload fields:
//   * `scopeRoles` (string[]): which provider-session ROLES the page reads — `'self'` is the CTM
//     session's OWN provider sessions, `'delegated'` is a worker's;
//   * `leadOnly` (boolean): drop calls with a non-empty `agent_id` (an in-process subagent).
// Absent, the op is exactly today's: every role, every agent id.
//
// Why it matters: without the role filter a mixed scope reports whichever call is newest, so a
// longer delegated call can mask the session's own most recent call.
//
// Tier: unit. Two in-memory sqlite handles (a core db with the agent/worker mappings, a ledger db with
// the raw calls) and the transport-free op body `runLedgerReadOperation` — no port, no read pool, no
// PTY, no process.env write.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { runLedgerReadOperation } = require('../lib/usage-ledger/read');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const LEAD = 'ctm-lead';
const WORKER = 'ctm-worker';
const LEAD_SESSION = 'sess-lead';
const WORKER_SESSION = 'sess-worker';

// The core db: one provider session for the lead (role 'self') and one for the worker it launched
// (role 'delegated' — the scope walk reaches it through worker_sessions).
function coreDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY, provider TEXT, ctm_session_id TEXT
    );
    CREATE TABLE worker_sessions (
      ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT
    );
  `);
  db.prepare('INSERT INTO agent_sessions VALUES (?,?,?)').run(LEAD_SESSION, 'claude', LEAD);
  db.prepare('INSERT INTO agent_sessions VALUES (?,?,?)').run(WORKER_SESSION, 'claude', WORKER);
  db.prepare('INSERT INTO worker_sessions VALUES (?,?)').run(WORKER, LEAD);
  return db;
}

// The ledger db: the session's own newest call is small while a DELEGATED worker call one second
// later is much larger -- the exact shape a shared scope mis-reads as the session's own size.
function ledgerDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  db.exec(`
    CREATE TABLE usage_calls (
      call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL DEFAULT '', prompt_id TEXT, ts INTEGER NOT NULL, model TEXT,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
      cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL, reasoning INTEGER NOT NULL,
      output_final INTEGER NOT NULL, basis TEXT NOT NULL, cost_micros INTEGER, price_version TEXT
    );
  `);
  const insert = db.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, prompt_id, ts, model, input, output, cache_read,
     cache_write_5m, cache_write_1h, reasoning, output_final, basis, cost_micros, price_version)
    VALUES (@call_key, 'claude', @session_id, @agent_id, NULL, @ts, 'opus', 1, 1, @cache_read, 0, 0, 0, 1, 'record', 5, 'v1')`);
  insert.run({ call_key: 'lead-1', session_id: LEAD_SESSION, agent_id: '', ts: 1000, cache_read: 87622 });
  insert.run({ call_key: 'worker-1', session_id: WORKER_SESSION, agent_id: '', ts: 2000, cache_read: 207872 });
  // The lead's own session, but a SUBAGENT (non-empty agent_id): not the lead's context.
  insert.run({ call_key: 'lead-sub-1', session_id: LEAD_SESSION, agent_id: 'sub-1', ts: 3000, cache_read: 500000 });
  return db;
}

function read(payload) {
  return runLedgerReadOperation('readUsageLedgerCalls', { ctmSessionId: LEAD, limit: 10, ...payload }, {
    coreDb: coreDb(), ledgerDb: ledgerDb(),
  });
}

test('scopeRoles:["self"] + leadOnly:true returns the LEAD\'s own call, not the newer worker call', () => {
  const page = read({ scopeRoles: ['self'], leadOnly: true });
  assert.equal(page.available, true);
  assert.equal(page.calls.length, 1, 'the lead has exactly one non-subagent call');
  assert.equal(page.calls[0].call_key, 'lead-1');
  assert.equal(page.calls[0].cache_read, 87622);
  assert.equal(page.calls[0].ts, 1000);
});

test('a subagent call on the lead\'s OWN session is excluded by leadOnly', () => {
  const leadRoleOnly = read({ scopeRoles: ['self'] });
  assert.deepEqual(leadRoleOnly.calls.map((call) => call.call_key), ['lead-sub-1', 'lead-1'],
    'role alone still carries the in-process subagent call');
  const leadOnly = read({ leadOnly: true });
  assert.equal(leadOnly.calls.some((call) => call.agent_id !== ''), false, 'no subagent call survives leadOnly');
  assert.equal(leadOnly.calls.length, 2, 'the worker call is a role question, not an agent-id one');
});

test('with neither field the op is exactly today\'s page — every role, every agent id, newest first', () => {
  const page = read({});
  assert.deepEqual(page.calls.map((call) => [call.call_key, call.cache_read, call.ts]), [
    ['lead-sub-1', 500000, 3000],
    ['worker-1', 207872, 2000],
    ['lead-1', 87622, 1000],
  ]);
  // The whole result is stable across calls: an absent field can never change a byte of the page.
  assert.equal(JSON.stringify(read({})), JSON.stringify(page));
  // `scopeRoles: ['delegated']` is the complementary reading (the worker's calls only).
  assert.deepEqual(read({ scopeRoles: ['delegated'] }).calls.map((call) => call.call_key), ['worker-1']);
  // An empty role list is a present filter that matches nothing — never a silent "all roles".
  assert.deepEqual(read({ scopeRoles: [] }).calls, []);
});
