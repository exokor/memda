'use strict';

// @test-inputs: ../lib/migrations/v65-shell-provider-backfill.js

// THE ONE-SHOT `provider='unknown'` BACKFILL.
//
// Previously, a create whose command was not an agent CLI was persisted as
// `ctm_sessions.provider = 'unknown'`. A census found 6 such rows across two boxes and
// ALL of them are non-agent terminals with 0 `agent_sessions` rows, so the repair is deliberately
// narrow: relabel a row only when it has NO agent session at all. A row that does have one keeps its
// value (0 today; the guard is what makes a future mis-write recoverable instead of a silent lie).
//
// Tier: UNIT. An in-memory SQLite file and the REAL migration module — no port, no server boot and no
// `require('../db')`, so this file stays in the unit tier (the same shape tests/machine-self-outbound-
// only.test.js and tests/migration-v60-delegate-pref-mirror-dsh.test.js use). The two tables are built
// here with the exact columns the migration's SQL touches, because this migration adds no schema: it
// is one UPDATE against an existing shape.
//
// (unknown, no agent) -> shell; (unknown, WITH agent) -> untouched; (claude) -> untouched; and a
// second run changes 0 rows.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { ensureShellProviderBackfill, BACKFILL_SQL } = require('../lib/migrations/v65-shell-provider-backfill');

const OPEN_DBS = [];
test.after(() => { for (const db of OPEN_DBS) db.close(); });

function openDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/** The minimum an existing install has: ctm_sessions rows and their agent_sessions children. */
function fixture(rows, agentRows = []) {
  const db = openDb();
  db.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT '');
    CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL);
  `);
  const insertSession = db.prepare('INSERT INTO ctm_sessions (id, provider) VALUES (?, ?)');
  for (const [id, provider] of rows) insertSession.run(id, provider);
  const insertAgent = db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?, ?)');
  for (const [agentId, ctmId] of agentRows) insertAgent.run(agentId, ctmId);
  return db;
}

const providerOf = (db, id) => db.prepare('SELECT provider FROM ctm_sessions WHERE id = ?').get(id)?.provider;
const allProviders = (db) => Object.fromEntries(
  db.prepare('SELECT id, provider FROM ctm_sessions ORDER BY id').all().map((r) => [r.id, r.provider]),
);

// The three measured shapes, in one table: the shell (relabelled), the 'unknown' row that HAS an
// agent session (kept — it is an agent), and an ordinary agent row (kept).
const ROWS = [
  ['shell-candidate', 'unknown'],
  ['unknown-with-agent', 'unknown'],
  ['agent-row', 'claude'],
];

test('only the agent-less "unknown" row becomes "shell"', () => {
  const db = fixture(ROWS, [['agent-1', 'unknown-with-agent']]);
  const changed = ensureShellProviderBackfill(db, { log: { log() {} } });
  assert.equal(changed, 1, 'exactly one row is relabelled');
  assert.deepEqual(allProviders(db), {
    'agent-row': 'claude',
    'shell-candidate': 'shell',
    'unknown-with-agent': 'unknown',
  }, 'a row WITH an agent session keeps its value; every other provider is untouched');
  // The agent_sessions child is never touched (this migration writes exactly one column of one table).
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_sessions').get().n, 1);
});

test('a second run is a no-op (idempotent), and a third changes nothing either', () => {
  const db = fixture(ROWS, [['agent-1', 'unknown-with-agent']]);
  assert.equal(ensureShellProviderBackfill(db, { log: { log() {} } }), 1);
  const after = allProviders(db);
  assert.equal(ensureShellProviderBackfill(db, { log: { log() {} } }), 0, 'the second run changes 0 rows');
  assert.equal(ensureShellProviderBackfill(db, { log: { log() {} } }), 0);
  assert.deepEqual(allProviders(db), after, 'the table is byte-identical after a re-run');
});

test('only `provider = \'unknown\'` is a candidate — a sign-in terminal or any other value is left alone', () => {
  const db = fixture([
    ['unknown-row', 'unknown'],
    ['already-shell', 'shell'],
    ['codex-row', 'codex'],
    ['memda-row', 'memda'],
    ['blank-row', ''],
    ['claude-desktop-row', 'claude-desktop'],
  ]);
  assert.equal(ensureShellProviderBackfill(db, { log: { log() {} } }), 1);
  assert.deepEqual(allProviders(db), {
    'already-shell': 'shell',
    'blank-row': '',
    'claude-desktop-row': 'claude-desktop',
    'codex-row': 'codex',
    'unknown-row': 'shell',
    'memda-row': 'memda',
  });
});

test('the log line appears only when rows changed, and the SQL is the reviewed one', () => {
  const lines = [];
  const db = fixture([['a', 'unknown']]);
  assert.equal(ensureShellProviderBackfill(db, { log: { log: (line) => lines.push(line) } }), 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /shell-provider backfill: 1 ctm_sessions row/);
  assert.equal(ensureShellProviderBackfill(db, { log: { log: (line) => lines.push(line) } }), 0);
  assert.equal(lines.length, 1, 'a no-op run logs nothing');
  // The WHERE clause IS the safety argument: unknown-only, and never a row that has an agent session.
  assert.match(BACKFILL_SQL, /SET provider = 'shell'/);
  assert.match(BACKFILL_SQL, /WHERE provider = 'unknown'/);
  assert.match(BACKFILL_SQL, /NOT EXISTS \(SELECT 1 FROM agent_sessions a WHERE a\.ctm_session_id = ctm_sessions\.id\)/);
});

test('a partial/old database without the tables is a silent 0, never a throw', () => {
  const empty = openDb();
  assert.equal(ensureShellProviderBackfill(empty, { log: { log() {} } }), 0);
  const sessionsOnly = openDb();
  sessionsOnly.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT \'\')');
  assert.equal(ensureShellProviderBackfill(sessionsOnly, { log: { log() {} } }), 0,
    'no agent_sessions table means the NOT EXISTS guard cannot be evaluated — change nothing');
  assert.equal(ensureShellProviderBackfill(null, { log: { log() {} } }), 0);
});
