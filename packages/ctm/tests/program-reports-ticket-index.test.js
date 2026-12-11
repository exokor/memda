'use strict';

// v96 indexes the `program_reports` lookup the membership map runs ONCE PER MEMBER ROW.
// lib/program/payload-program.js#readMembershipMap reads the whole membership table with one statement
// per 30 s TTL window, but that statement carries a correlated scalar subquery —
//   (SELECT r.state FROM program_reports r WHERE r.ticket_id = m.ticket_id ORDER BY r.id DESC LIMIT 1)
// — and v64's DDL (lib/migrations/v64-program-store.js:68-76) gives `program_reports` no index, so the
// subquery is a bare `SCAN r` per member row. The composite
// `(ticket_id, id)` index turns it into a seek that ALSO serves the `ORDER BY id DESC LIMIT 1`.
//
// Tier: unit. In-memory SQLite only (never a real DB, never the data dir). The local-membership
// statement is read OUT OF payload-program.js's SOURCE (its two constants are not exported), so this
// test proves the SHIPPED statement uses the index, not a paraphrase that happens to match — the same
// reason tests/program-events-index.test.js copies its statements verbatim.
// @test-inputs: ../lib/migrations/v96-program-reports-ticket-index.js ../lib/migrations/v64-program-store.js ../lib/program/payload-program.js ../db/parts/05-migrate-to.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const Database = require('better-sqlite3');

const { ensureProgramReportsTicketIndex, PROGRAM_REPORTS_TICKET_INDEX_DDL } = require('../lib/migrations/v96-program-reports-ticket-index');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');

const INDEX_NAME = 'program_reports_ticket';

// ------------------------------------------------------------------------------------------------
// The REAL local-membership statement, assembled from payload-program.js's own source text.
//
// `LOCAL_MEMBERSHIP_SELECT = `SELECT ${LOCAL_MEMBERSHIP_COLUMNS}${LOCAL_MEMBERSHIP_FROM}`` is not
// exported, so it is re-read here: each constant is a `+`-joined run of single-quoted string literals
// (see payload-program.js:155-165), which this helper concatenates. A single-quoted literal regex is
// enough because neither constant carries an interpolation.
// ------------------------------------------------------------------------------------------------
const PAYLOAD_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib/program/payload-program.js'), 'utf8');

function sourceStringConstant(name) {
  const m = PAYLOAD_SOURCE.match(new RegExp(`const ${name} =([\\s\\S]*?);`));
  assert.ok(m, `payload-program.js still declares ${name}`);
  const parts = [...m[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1]);
  assert.ok(parts.length > 0, `${name} is a non-empty string constant`);
  return parts.join('');
}

const LOCAL_MEMBERSHIP_SELECT = `SELECT ${sourceStringConstant('LOCAL_MEMBERSHIP_COLUMNS')}${sourceStringConstant('LOCAL_MEMBERSHIP_FROM')}`;

// `ctm_sessions` is the one table LOCAL_MEMBERSHIP_FROM joins that v64's PROGRAM_STORE_DDL does not
// create; EXPLAIN QUERY PLAN needs every referenced table to exist. Only the columns the statement
// reads are declared — the plan for the correlated `program_reports` subquery is independent of it.
const SESSIONS_DDL = 'CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT)';

/** A fresh in-memory v64 program-store schema (plus the ctm_sessions join target). */
function freshDb() {
  const db = new Database(':memory:');
  db.exec(PROGRAM_STORE_DDL);
  db.exec(SESSIONS_DDL);
  return db;
}

/** The plan SQLite chooses, one row per line (EXPLAIN QUERY PLAN's `detail` column). */
function plan(db, sql) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail)).join('\n');
}

/** 1 when the v96 index exists, 0 otherwise. */
function indexCount(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX_NAME).n;
}

/** Insert one report row for `ticketId`; id is the rowid, so insertion order is id order. */
function insertReport(db, ticketId, state, at) {
  db.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, at) VALUES (?,?,?,?,?)')
    .run(ticketId, 'tl1', state, `${state} summary`, at);
}

// A fixture across three members: tl1's lane has reports (newest must win), tl2's lane has none, and
// em1 is an EM membership whose ticket_id is NULL. `program_reports` rows are inserted oldest-first so
// "latest by id" is also "latest by insertion".
function seed(db) {
  db.exec(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
    VALUES ('p1','p-1','Program One','em1','{}','active','2026-01-01','2026-01-01')`);
  const lane = db.prepare(`INSERT INTO program_lanes
      (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, model_choice_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  lane.run('t1', 'p1', 'l1', 'Lane One', 'implementation', 'repo_home', 's', 's', '/r', '{}', '2026-01-01', '2026-01-01');
  lane.run('t2', 'p1', 'l2', 'Lane Two', 'implementation', 'repo_home', 's', 's', '/r', '{}', '2026-01-01', '2026-01-01');
  const member = db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)');
  member.run('tl1', 'p1', 'tl', 't1', '2026-01-01'); // lane WITH reports
  member.run('tl2', 'p1', 'tl', 't2', '2026-01-01'); // lane with NO reports
  member.run('em1', 'p1', 'em', null, '2026-01-01'); // EM membership: ticket_id NULL
  insertReport(db, 't1', 'progress', '2026-01-01');
  insertReport(db, 't1', 'waiting', '2026-01-01');
  insertReport(db, 't1', 'ready', '2026-01-02'); // newest by id -> 'ready'
}

/** session_id -> lane_report_state for every member, read through the REAL statement. */
function reportStates(db) {
  const out = {};
  for (const row of db.prepare(LOCAL_MEMBERSHIP_SELECT).all()) out[row.session_id] = row.lane_report_state;
  return out;
}

describe('v96 program_reports ticket index', () => {
  it('the local-membership statement SCANs program_reports before the migration (the pre-state it fixes)', () => {
    const db = freshDb();
    try {
      seed(db);
      const before = plan(db, LOCAL_MEMBERSHIP_SELECT);
      assert.match(before, /CORRELATED SCALAR SUBQUERY 1/, 'the latest-report subquery is correlated');
      assert.match(before, /(^|\n)SCAN r(\n|$)/, `the subquery scans program_reports:\n${before}`);
      assert.doesNotMatch(before, /USING INDEX program_reports_ticket/, 'no v96 index exists yet');
      assert.equal(indexCount(db), 0, 'nothing created before the ensure');
    } finally {
      db.close();
    }
  });

  it('after the ensure the correlated subquery seeks program_reports_ticket', () => {
    const db = freshDb();
    try {
      seed(db);
      ensureProgramReportsTicketIndex({ getDb: () => db });
      assert.equal(indexCount(db), 1, 'the index is created');
      const after = plan(db, LOCAL_MEMBERSHIP_SELECT);
      assert.match(after, /SEARCH r USING INDEX program_reports_ticket \(ticket_id=\?\)/, `plan was:\n${after}`);
      assert.doesNotMatch(after, /(^|\n)SCAN r(\n|$)/, 'the subquery no longer scans the table');
    } finally {
      db.close();
    }
  });

  it('a second ensure is a no-op (idempotent on a populated DB, no row touched)', () => {
    const db = freshDb();
    try {
      seed(db);
      const rowsBefore = db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n;
      ensureProgramReportsTicketIndex({ getDb: () => db });
      assert.equal(indexCount(db), 1);
      ensureProgramReportsTicketIndex({ getDb: () => db });
      assert.equal(indexCount(db), 1, 'a second run leaves exactly one index');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, rowsBefore, 'no row is added or removed');
    } finally {
      db.close();
    }
  });

  it('a handle with no program_reports table returns without throwing and creates no index', () => {
    const bare = new Database(':memory:');
    try {
      assert.doesNotThrow(() => ensureProgramReportsTicketIndex({ getDb: () => bare }));
      const indexes = bare.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all();
      assert.deepEqual(indexes, [], 'nothing is created when the table is absent');
    } finally {
      bare.close();
    }
  });

  it('failure path: requires getDb (a typed TypeError, never a silent no-op)', () => {
    assert.throws(() => ensureProgramReportsTicketIndex(), TypeError);
    assert.throws(() => ensureProgramReportsTicketIndex({}), TypeError);
    assert.throws(() => ensureProgramReportsTicketIndex({ getDb: 'not-a-function' }), TypeError);
  });

  it('failure path: a throwing getDb seam propagates (the boot catalog must see it)', () => {
    const boom = new Error('handle unavailable');
    assert.throws(() => ensureProgramReportsTicketIndex({ getDb: () => { throw boom; } }), boom);
  });

  it('failure path: a store error on exec propagates — v96 deliberately does NOT swallow (no expression index to guard)', () => {
    // v94 swallows-and-reports because its EXPRESSION index can fail on a malformed row. v96 indexes
    // plain columns, so a failing exec is a genuine store error and must surface, not be hidden.
    const boom = new Error('database is locked');
    const fake = {
      prepare: () => ({ get: () => ({ 1: 1 }) }), // "program_reports is present"
      exec: () => { throw boom; },
    };
    assert.throws(() => ensureProgramReportsTicketIndex({ getDb: () => fake }), boom);
  });

  it('the boot ensures catalog registers the label on the core handle program_reports lives on', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'db/parts/05-migrate-to.js'), 'utf8');
    assert.match(source, /label: 'program-reports-ticket-index'/, 'the boot catalog entry exists');
    assert.match(source, /v96-program-reports-ticket-index'\)\.ensureProgramReportsTicketIndex\(\{ getDb: \(\) => writeLock\.dbFor\('program_reports'\) \}\)/,
      'the entry targets the core handle program_reports is classified on');
  });

  // ---- unlisted shapes (beyond the ACs) ----------------------------------------------------------

  it('unlisted shape: the DDL is exactly the one CREATE INDEX IF NOT EXISTS statement the contract names', () => {
    // One literal, one statement: the migrate-column-classes guards and the boot catalog treat this text
    // as the whole contract, so a second statement or a concatenation would be a silent contract change.
    const trimmed = PROGRAM_REPORTS_TICKET_INDEX_DDL.trim();
    assert.match(trimmed, /^CREATE INDEX IF NOT EXISTS program_reports_ticket\s+ON program_reports\(ticket_id, id\);$/,
      `DDL was:\n${PROGRAM_REPORTS_TICKET_INDEX_DDL}`);
    assert.equal((trimmed.match(/;/g) || []).length, 1, 'exactly one statement');
  });

  it('unlisted shape: under realistic statistics (ANALYZE on ~5k reports / 200 tickets) the planner keeps the index', () => {
    // The shared fixture is tiny; SQLite's cost model is meaningless there and can fall back to a scan.
    // The real box is thousands of reports across many tickets, so build that shape, run ANALYZE for
    // real sqlite_stat1 numbers, and confirm the v96 index still wins.
    const db = freshDb();
    try {
      db.exec(`INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
        VALUES ('p1','p-1','P','em1','{}','active','2026','2026')`);
      const lane = db.prepare(`INSERT INTO program_lanes
          (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root, model_choice_json, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      const member = db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, joined_at) VALUES (?,?,?,?,?)');
      const report = db.prepare('INSERT INTO program_reports (ticket_id, ctm_session_id, state, summary, at) VALUES (?,?,?,?,?)');
      for (let i = 0; i < 200; i += 1) {
        lane.run(`t${i}`, 'p1', `l${i}`, `T${i}`, 'implementation', 'repo_home', 's', 's', '/r', '{}', '2026', '2026');
        member.run(`sess${i}`, 'p1', 'tl', `t${i}`, '2026');
      }
      for (let i = 0; i < 5000; i += 1) report.run(`t${i % 200}`, 'sess0', 'ready', 'sum', '2026');
      db.exec('ANALYZE');
      assert.doesNotMatch(plan(db, LOCAL_MEMBERSHIP_SELECT), /USING INDEX program_reports_ticket/,
        'before: the subquery has no v96 index to use');
      ensureProgramReportsTicketIndex({ getDb: () => db });
      const after = plan(db, LOCAL_MEMBERSHIP_SELECT);
      assert.match(after, /SEARCH r USING INDEX program_reports_ticket/, `plan under real stats was:\n${after}`);
    } finally {
      db.close();
    }
  });

  it('unlisted shape: DROP then re-ensure recreates the index and every answer is byte-identical', () => {
    const db = freshDb();
    try {
      seed(db);
      ensureProgramReportsTicketIndex({ getDb: () => db });
      const indexed = reportStates(db);
      db.exec(`DROP INDEX ${INDEX_NAME}`);
      assert.equal(indexCount(db), 0);
      ensureProgramReportsTicketIndex({ getDb: () => db });
      assert.equal(indexCount(db), 1, 're-ensure recreates it');
      assert.deepEqual(reportStates(db), indexed, 'indexing never changes an answer');
      // Pin the values, so "identical" cannot be "identically wrong": tl1's NEWEST report wins, tl2 has
      // no reports (NULL), and the EM row's NULL ticket_id stays NULL.
      assert.deepEqual(indexed, { tl1: 'ready', tl2: null, em1: null });
    } finally {
      db.close();
    }
  });

  it('unlisted shape: an EMPTY program_reports table still gets the index (no rows is not "no table")', () => {
    const db = freshDb();
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 0, 'the table exists and is empty');
      ensureProgramReportsTicketIndex({ getDb: () => db });
      assert.equal(indexCount(db), 1, 'an empty table is still indexed');
    } finally {
      db.close();
    }
  });

  it('unlisted shape: a NULL-ticket member and a report-less lane never throw or drop/fan a member row', () => {
    // A naive JOIN to program_reports would multiply tl1 (3 reports) and drop em1 (no ticket); the
    // subquery must answer one row per member, exactly, with NULL where there is nothing to report.
    const db = freshDb();
    try {
      seed(db);
      ensureProgramReportsTicketIndex({ getDb: () => db });
      const rows = db.prepare(LOCAL_MEMBERSHIP_SELECT).all();
      assert.equal(rows.length, 3, 'exactly one row per member');
      assert.equal(rows.filter((r) => r.session_id === 'tl1').length, 1, 'tl1 is not multiplied by its 3 reports');
      assert.deepEqual(reportStates(db), { tl1: 'ready', tl2: null, em1: null });
    } finally {
      db.close();
    }
  });

  it('unlisted shape: the statement reads the SAME statement text payload-program.js ships (drift guard)', () => {
    // If payload-program.js renames or rewrites the constants, the extraction here would silently fall
    // back to an empty statement; pin the shape so a drift fails loudly instead of vacuously passing.
    assert.match(PAYLOAD_SOURCE, /LOCAL_MEMBERSHIP_SELECT = `SELECT \$\{LOCAL_MEMBERSHIP_COLUMNS\}\$\{LOCAL_MEMBERSHIP_FROM\}`/);
    assert.match(LOCAL_MEMBERSHIP_SELECT, /\(SELECT r\.state FROM program_reports r WHERE r\.ticket_id = m\.ticket_id ORDER BY r\.id DESC LIMIT 1\)/);
    assert.match(LOCAL_MEMBERSHIP_SELECT, /FROM program_members m JOIN programs p ON p\.id = m\.program_id/);
  });
});
