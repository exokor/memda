'use strict';

// The one
// server-boot-gap row lib/ctm-boot-lifecycle.js writes per boot.
//
// This quantity was once measured by hand:
// boot times from the ctm-lifecycle JSONL, the silence before each boot from
// session_diagnostics. These cases pin the same number, taken by the boot itself.
//
// The cut is the PROCESS START, not `now`. appendCtmBootLine() runs from
// _runBootSequence, long after initDb() — by then this boot has written session_diagnostics rows of
// its own, so a `now` cut finds one of them and reports gapMs ~0 (the time this boot has been up),
// not the silence the hand measurement found. The tests below therefore always place this boot's own rows between
// the process start and the boot instant and require them to be ignored.
//
// Every fixture table here is a SYNTHETIC in-memory better-sqlite3 database carrying the REAL
// session_diagnostics DDL + index (copied verbatim from db/parts/07-apply-sync.js's
// ensureTableSchema call) — never the project's own db file and never a bare initDb() (a repo
// test-hygiene rule). The module under test takes its database module INJECTED, exactly as the
// server hands its own over, so nothing here touches a real database.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const Database = require('better-sqlite3');

const {
  HOST_SCOPE_ID,
  SERVER_BOOT_GAP_EVENT,
  PREVIOUS_LAST_ROW_SQL,
  buildServerBootGapRow,
  writeServerBootGapRow,
} = require('../lib/ctm-boot-lifecycle');
const { stallInstance } = require('../lib/mainloop-stall-row');

const SESSION_DIAGNOSTICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_session_diagnostics_session_created
    ON session_diagnostics(session_id, created_at DESC, id DESC);
`;

// created_at as datetime('now') writes it: 'YYYY-MM-DD HH:MM:SS', UTC.
function sqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

// Made-up instants. No wall-clock assertion anywhere in this
// file — every instant is passed in.
//
//   T             the previous process's last diagnostic row
//   PROCESS_START this process's start, deliberately NOT on a second boundary
//   CUT           PROCESS_START floored to the second — the actual SQL cut
//   OWN_ROW       a row THIS boot already wrote, 2 s after it started (the fix's whole point)
//   BOOT          appendCtmBootLine() runs (2.6 s after the process start, 12 s after T)
const T = Date.UTC(2026, 10, 18, 6, 33, 0);
const PROCESS_START = T + 9_400;
const CUT = T + 9_000;
const OWN_ROW = PROCESS_START + 2_000;
const BOOT = T + 12_000;

// The database module as lib/ctm-boot-lifecycle.js consumes it — the two members the real module
// exports for this path (db/init/02.js: getDomainDb, addSessionDiagnostic). One fixture module per
// test keeps the module-scoped once-per-boot guard from leaking between cases.
function fixtureDbModule() {
  const db = new Database(':memory:');
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  const insert = db.prepare(
    'INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)'
  );
  return {
    db,
    // A pre-existing diagnostic row, written at `atMs` (any session, any event).
    addRow(atMs, event = 'typing-interaction-slow') {
      insert.run('s-madeup-1', event, JSON.stringify({ maxMs: 40 }), sqliteUtc(atMs));
    },
    rowsFor(event) {
      return db.prepare(
        'SELECT session_id, event, details_json FROM session_diagnostics WHERE event = ? ORDER BY id'
      ).all(event);
    },
    getDomainDb(domain) {
      assert.equal(domain, 'telemetry', 'session_diagnostics is telemetry-domain');
      return db;
    },
    // The real writer stamps created_at itself (datetime('now')). Through the server's handle
    // (db-owner-client) this call is DISPATCHED and returns a pending promise — see the two
    // dispatch-contract cases at the bottom of this file.
    addSessionDiagnostic(sessionId, event, details) {
      insert.run(sessionId, event, JSON.stringify(details), sqliteUtc(Date.now()));
      return undefined;
    },
  };
}

test('the newest row older than THIS PROCESS START is the previous row — this boot\'s own rows are ignored', () => {
  const mod = fixtureDbModule();
  mod.addRow(T);        // the previous process's last row
  mod.addRow(OWN_ROW);  // a row this boot already wrote (startup repairs, owner diagnostics, …)

  const row = writeServerBootGapRow({
    dbModule: mod,
    env: { HOME: '/fake/home' },
    pid: 4242,
    processStartedAt: PROCESS_START,
    bootAt: BOOT,
  });

  assert.deepEqual(row, {
    schema: 1,
    instance: 'primary',
    pid: 4242,
    processStartedAt: PROCESS_START,
    bootAt: BOOT,
    previousLastRowAt: T,
    gapMs: 12_000,
  });
  const rows = mod.rowsFor(SERVER_BOOT_GAP_EVENT);
  assert.equal(rows.length, 1, 'exactly one boot-gap row');
  assert.equal(rows[0].session_id, HOST_SCOPE_ID);
  assert.equal(rows[0].event, 'server-boot-gap');
  assert.deepEqual(JSON.parse(rows[0].details_json), row, 'the stored payload is the boot-gap shape + processStartedAt');
});

test('with several older rows, the NEWEST of them is the one measured', () => {
  const mod = fixtureDbModule();
  mod.addRow(T);
  mod.addRow(T + 5_000);
  mod.addRow(OWN_ROW);

  const row = writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT });

  assert.equal(row.previousLastRowAt, T + 5_000);
  assert.equal(row.gapMs, 7_000);
});

test('an empty table writes no boot-gap row at all (a first-ever boot)', () => {
  const mod = fixtureDbModule();

  assert.equal(writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT }), null);
  assert.equal(mod.rowsFor(SERVER_BOOT_GAP_EVENT).length, 0);
});

test('rows this boot wrote itself are never the "previous" row (the ~0-gap bug)', () => {
  const mod = fixtureDbModule();
  mod.addRow(OWN_ROW);              // 2 s after the process started
  mod.addRow(PROCESS_START);        // in the very second the process started

  assert.equal(writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT }), null);
  assert.equal(mod.rowsFor(SERVER_BOOT_GAP_EVENT).length, 0, 'no row at all beats a row claiming gapMs ~0');
});

test('the cut is floored to the second — the same second as the process start is not "older"', () => {
  const sameSecond = fixtureDbModule();
  sameSecond.addRow(T + 9_200); // floors to CUT: this process may have written it
  assert.equal(writeServerBootGapRow({ dbModule: sameSecond, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT }), null);

  const previousSecond = fixtureDbModule();
  previousSecond.addRow(T + 8_900); // floors to T + 8_000, one second before the cut
  const row = writeServerBootGapRow({ dbModule: previousSecond, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT });
  assert.equal(row.previousLastRowAt, T + 8_000);
  assert.equal(row.gapMs, 4_000);
  assert.equal(row.processStartedAt, PROCESS_START, 'the row carries the true process start, not the floored cut');
});

test('the DEFAULT cut comes from process.uptime(), so a row written "now" is this boot\'s own', () => {
  const mod = fixtureDbModule();
  mod.addRow(Date.now()); // a row written by the running process (this test process, standing in for the boot)

  assert.equal(writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, bootAt: Date.now() }), null);
  assert.equal(mod.rowsFor(SERVER_BOOT_GAP_EVENT).length, 0);
});

test('a second call in the same process writes nothing more', () => {
  const mod = fixtureDbModule();
  mod.addRow(T);

  const first = writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT });
  const second = writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT + 60_000 });

  assert.ok(first, 'the first call writes the row');
  assert.equal(second, null, 'the second call is a no-op');
  assert.equal(mod.rowsFor(SERVER_BOOT_GAP_EVENT).length, 1);
});

test('the read is an indexed ORDER BY ... LIMIT 1 — no table scan, no temp b-tree', () => {
  const mod = fixtureDbModule();
  const plan = mod.db.prepare(`EXPLAIN QUERY PLAN ${PREVIOUS_LAST_ROW_SQL}`).all(sqliteUtc(BOOT)).map((r) => r.detail);
  console.log(`[boot-gap read] EXPLAIN QUERY PLAN ${PREVIOUS_LAST_ROW_SQL.trim().replace(/\s+/g, ' ')}`);
  console.log(`[boot-gap read] => ${plan.join(' | ')}`);

  assert.ok(
    plan.some((detail) => detail.includes('USING INTEGER PRIMARY KEY')),
    `expected a rowid seek in the plan, got: ${plan.join(' | ')}`
  );
  for (const detail of plan) {
    assert.ok(
      !/SCAN session_diagnostics|TEMP B-TREE/.test(detail),
      `the boot path must not scan or sort: ${plan.join(' | ')}`
    );
  }
});

test('the instance is stallInstance(env) — the same name the stall rows carry (defaults to process.env)', () => {
  const mod = fixtureDbModule();
  mod.addRow(T);

  const row = writeServerBootGapRow({ dbModule: mod, env: process.env, processStartedAt: PROCESS_START, bootAt: BOOT });

  assert.equal(row.instance, stallInstance(process.env));
  assert.ok(['primary', 'dev', 'test'].includes(row.instance));
});

// NOTE (deliberate gap): the production half of the write — require('../db-owner-client')'s Proxy
// dispatching addSessionDiagnostic to the db-owner worker (it IS a DB_OWNER_MUTATION_ACTIONS key,
// db/init/02.js:330) — is NOT asserted here. Reaching that constant means `require('../db')`, which
// the sibling unit tier is not allowed to load: tools/tier-placement-lint.js classifies a test that
// requires db/db.js/brain/chat/server as integration ("requires-heavy-module") and fails the file for
// living in tests/. The dispatch *contract* the caller depends on is covered below with a
// dispatch-shaped fixture; the routing fact itself is pinned by reading, and belongs in
// tests-integration/ if it should be a test.

test('dispatch contract: the returned promise is never awaited — the row is returned at once', async () => {
  const mod = fixtureDbModule();
  mod.addRow(T);
  const dispatched = [];
  let resolveDispatch;
  mod.addSessionDiagnostic = (sessionId, event, details) => {
    dispatched.push([sessionId, event, details]);
    return new Promise((resolve) => { resolveDispatch = resolve; });
  };

  const row = writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT });

  assert.deepEqual(row, {
    schema: 1,
    instance: 'primary',
    pid: 7,
    processStartedAt: PROCESS_START,
    bootAt: BOOT,
    previousLastRowAt: T,
    gapMs: 12_000,
  });
  assert.equal(dispatched.length, 1, 'the write was dispatched exactly once');
  assert.equal(dispatched[0][0], HOST_SCOPE_ID);
  assert.equal(dispatched[0][1], SERVER_BOOT_GAP_EVENT);
  assert.deepEqual(dispatched[0][2], row, 'the dispatched payload is the row');
  resolveDispatch('committed'); // the owner worker answers later; nothing here waits for it
  await Promise.resolve();
});

test('dispatch contract: a detached failure is reported, never thrown and never re-waited (db-owner-client\'s shape)', () => {
  const mod = fixtureDbModule();
  mod.addRow(T);
  const reported = [];
  mod.addSessionDiagnostic = () => {
    // Exactly db-owner-client.invokeOwnerMutation's promise handling: the client owns the rejection.
    const pending = Promise.reject(new Error('owner wedged'));
    pending.catch((error) => reported.push(error.message));
    return pending;
  };

  const row = writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT });

  assert.equal(row.gapMs, 12_000, 'the caller still gets the row it built');
  return Promise.resolve().then(() => {
    assert.deepEqual(reported, ['owner wedged'], 'the client-reported failure is the client\'s, not ours');
  });
});

test('buildServerBootGapRow: the boot-gap shape + processStartedAt, instance normalisation, and a gapMs that cannot go negative', () => {
  assert.deepEqual(
    buildServerBootGapRow({ instance: 'dev', pid: 7, processStartedAt: 100, bootAt: 1_000, previousLastRowAt: 400 }),
    { schema: 1, instance: 'dev', pid: 7, processStartedAt: 100, bootAt: 1_000, previousLastRowAt: 400, gapMs: 600 }
  );
  assert.equal(buildServerBootGapRow({ instance: 'nonsense', bootAt: 10, previousLastRowAt: 10 }).instance, 'primary');
  assert.equal(buildServerBootGapRow({ instance: 'test', bootAt: 10, previousLastRowAt: 10 }).instance, 'test');
  assert.equal(buildServerBootGapRow({ instance: 'primary', bootAt: 5, previousLastRowAt: 9 }).gapMs, 0);
  assert.equal(buildServerBootGapRow({ instance: 'primary', bootAt: 5, previousLastRowAt: 9 }).processStartedAt, 0);
});

test('a write that fails never propagates — a boot diagnostic must never fail a boot', () => {
  const mod = fixtureDbModule();
  mod.addRow(T);
  mod.addSessionDiagnostic = () => { throw new Error('writer refused'); };

  assert.equal(writeServerBootGapRow({ dbModule: mod, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT }), null);
});

test('an uninitialised database module writes no row and does not throw', () => {
  assert.equal(writeServerBootGapRow({ dbModule: {}, env: {}, pid: 7, processStartedAt: PROCESS_START, bootAt: BOOT }), null);
});
