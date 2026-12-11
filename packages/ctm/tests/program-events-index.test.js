'use strict';

// v94 indexes the two `program_events` lookups the 60 s
// program watchdog runs PER LANE PER TICK — lib/program/watchdog-wiring.js#lastLaneSilenceAtMs (the
// newest lane-silence nudge / lane_silent escalation, keyed by ticket) and
// lib/program/lane-message-kind.js#unackedCorrections (the per-lane delivered `lane.message` rows).
//
// Tier: unit. A real temp-dir sqlite file (never the data dir); every handle is closed and the temp
// root removed in `after`. The two `lastLaneSilenceAtMs` statements and the `unackedCorrections`
// statement below are copied VERBATIM from their modules — the expression text of an expression index
// must match the query's own text for SQLite to use it (https://sqlite.org/expridx.html), so this test
// proves the shipped text matches, not a paraphrase of it.
// @test-inputs: ../lib/migrations/v94-program-events-lookup-indexes.js ../lib/migrations/v64-program-store.js ../lib/program/watchdog-wiring.js ../lib/program/lane-message-kind.js ../db/parts/05-migrate-to.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const Database = require('better-sqlite3');

const { ensureProgramEventsLookupIndexes } = require('../lib/migrations/v94-program-events-lookup-indexes');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');
const { lastLaneSilenceAtMs } = require('../lib/program/watchdog-wiring');
const { unackedCorrections } = require('../lib/program/lane-message-kind');

// VERBATIM from lib/program/watchdog-wiring.js#lastLaneSilenceAtMs (`which === 'escalate'` branch first).
const ESCALATE_SQL = `SELECT max(created_at_ms) AS at FROM program_events
        WHERE kind = 'watchdog.alert'
          AND json_extract(payload_json, '$.type') = 'lane_silent'
          AND json_extract(payload_json, '$.ticket_id') = ?`;
// VERBATIM from lib/program/watchdog-wiring.js#lastLaneSilenceAtMs (the nudge branch).
const NUDGE_SQL = `SELECT max(created_at_ms) AS at FROM program_events
        WHERE kind = 'lane.message'
          AND json_extract(payload_json, '$.source') = 'lane_silence'
          AND json_extract(payload_json, '$.ticket_id') = ?`;
// VERBATIM from lib/program/lane-message-kind.js#unackedCorrections.
const UNACKED_SQL = `SELECT * FROM program_events
        WHERE program_id = ? AND target_ctm_session_id = ? AND kind = 'lane.message'
          AND state = 'delivered' AND delivered_at_ms IS NOT NULL
          AND delivered_at_ms > ? AND delivered_at_ms <= ?
        ORDER BY delivered_at_ms ASC, id ASC`;

const INDEX_NAMES = ['program_events_ticket', 'program_events_target'];

let tempRoot;
let db;

/** The plan SQLite chooses, one row per line (EXPLAIN QUERY PLAN's `detail` column). */
function planOf(sql, args) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => String(row.detail)).join('\n');
}

function indexNames() {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?) ORDER BY name")
    .all(...INDEX_NAMES).map((row) => row.name);
}

/** One program_events row; payload is JSON-encoded, the rest is passed through. */
function insertEvent({ programId = 'p1', sessionId = 's1', kind, payload, state = 'pending', createdAtMs = 0, deliveredAtMs = null }) {
  db.prepare(`INSERT INTO program_events
      (program_id, target_ctm_session_id, kind, payload_json, state, next_retry_at_ms, created_at_ms, delivered_at_ms)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
    .run(programId, sessionId, kind, JSON.stringify(payload), state, createdAtMs, deliveredAtMs);
}

// A fixture across 3 tickets: a nudge and an escalation per ticket where relevant, plus rows that must
// NOT match (a different `kind`, a lane.message with a non-silence `source`, a payload with no
// ticket_id), so a wrong-but-cheap plan would return the wrong answer.
function seedFixture() {
  // t1: two lane_silence nudges (newest wins) + an unrelated lane.message + a watchdog.alert of another type.
  insertEvent({ kind: 'lane.message', payload: { source: 'lane_silence', ticket_id: 't1' }, createdAtMs: 1000 });
  insertEvent({ kind: 'lane.message', payload: { source: 'lane_silence', ticket_id: 't1' }, createdAtMs: 3000 });
  insertEvent({ kind: 'lane.message', payload: { source: 'lane_report', ticket_id: 't1' }, createdAtMs: 9000 });
  insertEvent({ kind: 'watchdog.alert', payload: { type: 'lane_stalled', ticket_id: 't1' }, createdAtMs: 5000 });
  // t2: one lane_silent escalation.
  insertEvent({ kind: 'watchdog.alert', payload: { type: 'lane_silent', ticket_id: 't2' }, createdAtMs: 2000 });
  // t3: a nudge and an escalation, both older.
  insertEvent({ kind: 'lane.message', payload: { source: 'lane_silence', ticket_id: 't3' }, createdAtMs: 1500 });
  insertEvent({ kind: 'watchdog.alert', payload: { type: 'lane_silent', ticket_id: 't3' }, createdAtMs: 1500 });
  // A row with no ticket_id at all (must match no ticket).
  insertEvent({ kind: 'lane.message', payload: { source: 'lane_silence' }, createdAtMs: 7000 });
  // unackedCorrections' window: delivered lane.message rows for the lane ('p1','s1').
  insertEvent({ programId: 'p1', sessionId: 's1', kind: 'lane.message', payload: { kind: 'correction' }, state: 'delivered', createdAtMs: 0, deliveredAtMs: 100_000 });
  insertEvent({ programId: 'p1', sessionId: 's1', kind: 'lane.message', payload: { kind: 'correction' }, state: 'delivered', createdAtMs: 0, deliveredAtMs: 200_000 });
  // Another lane's delivered correction (must not leak into s1's window).
  insertEvent({ programId: 'p1', sessionId: 's2', kind: 'lane.message', payload: { kind: 'correction' }, state: 'delivered', createdAtMs: 0, deliveredAtMs: 150_000 });
  // UNLISTED SHAPE 1: an empty JSON object — `json_extract` yields NULL for every path, so it matches
  // no ticket and no lane-message kind. (A non-empty valid object missing the keys behaves the same.)
  insertRaw({ payloadJson: '{}', kind: 'lane.message', createdAtMs: 1100 });
  // UNLISTED SHAPE 2: `ticket_id` as a NUMBER — json_extract yields 42, which is not the string 't1'.
  insertRaw({ payloadJson: '{"source":"lane_silence","ticket_id":42}', kind: 'lane.message', createdAtMs: 1200 });
  // UNLISTED SHAPE 3: payload_json is the JSON literal `null` (valid JSON) — every path yields NULL.
  insertRaw({ payloadJson: 'null', kind: 'lane.message', createdAtMs: 1250 });
  // UNLISTED SHAPE 4: a JSON array where the query expects an object — `$` paths yield NULL on it.
  insertRaw({ payloadJson: '["lane_silence","t1"]', kind: 'lane.message', createdAtMs: 8000 });
}

/** A raw program_events insert, so a test can control payload_json exactly (the valid-JSON odd shapes). */
function insertRaw({ programId = 'p1', sessionId = 's1', kind, payloadJson, state = 'pending', createdAtMs = 0, deliveredAtMs = null }) {
  db.prepare(`INSERT INTO program_events
      (program_id, target_ctm_session_id, kind, payload_json, state, next_retry_at_ms, created_at_ms, delivered_at_ms)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
    .run(programId, sessionId, kind, payloadJson, state, createdAtMs, deliveredAtMs);
}

/** The unackedCorrections snapshot for lane (p1,s1): same call the watchdog makes, before then after. */
function unackedSnapshot() {
  return unackedCorrections({
    db,
    lane: { programId: 'p1', ctmSessionId: 's1', ticketId: 't1' },
    reports: [],
    nowMs: 300_000,
    windowMs: 50_000,
    maxAgeMs: 1_000_000,
  });
}

/** The three lookups' answers, read through the production reader, as a comparable snapshot. */
function answers() {
  return {
    t1Nudge: lastLaneSilenceAtMs(db, 't1', 'nudge'),
    t1Escalate: lastLaneSilenceAtMs(db, 't1', 'escalate'),
    t2Nudge: lastLaneSilenceAtMs(db, 't2', 'nudge'),
    t2Escalate: lastLaneSilenceAtMs(db, 't2', 'escalate'),
    t3Nudge: lastLaneSilenceAtMs(db, 't3', 'nudge'),
    t3Escalate: lastLaneSilenceAtMs(db, 't3', 'escalate'),
    missingT9: lastLaneSilenceAtMs(db, 't9', 'nudge'),
  };
}

let beforeAnswers;
let beforePlans;
let beforeUnacked;

describe('v94 program_events lookup indexes', () => {
  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'program-events-index-'));
    db = new Database(path.join(tempRoot, 'ctm-test.db'));
    db.exec(PROGRAM_STORE_DDL); // the real v64 DDL — program_events + its program_events_due index
    seedFixture();
    // Capture the pre-migration plans and answers: the only index present is v64's program_events_due.
    beforePlans = {
      nudge: planOf(NUDGE_SQL, ['t1']),
      escalate: planOf(ESCALATE_SQL, ['t1']),
      unacked: planOf(UNACKED_SQL, ['p1', 's1', 0, 1_000_000]),
    };
    beforeAnswers = answers();
    beforeUnacked = unackedSnapshot();
  });

  after(() => {
    try { if (db) db.close(); } finally { if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true }); }
  });

  it('neither lookup uses its v94 index before the migration (the pre-state the change fixes)', () => {
    // The two lastLaneSilenceAtMs lookups have no usable index at all — a bare SEARCH (a scan).
    assert.match(beforePlans.nudge, /SEARCH program_events(?! USING INDEX)/, 'the nudge lookup starts unindexed');
    assert.match(beforePlans.escalate, /SEARCH program_events(?! USING INDEX)/, 'the escalation lookup starts unindexed');
    // The unacked lookup falls back to v64's program_events_due, whose only usable column is `state`
    // (~1/3 of the table) plus a TEMP B-TREE sort — never the v94 index.
    assert.doesNotMatch(beforePlans.unacked, /USING INDEX program_events_target/, 'the unacked lookup does not use v94 yet');
    assert.match(beforePlans.unacked, /SEARCH program_events USING INDEX program_events_due/, 'before: the only usable index is v64\'s program_events_due');
    assert.deepEqual(indexNames(), [], 'no v94 index exists yet');
  });

  it('the migration runs on a populated DB, is idempotent, and preserves every row', () => {
    const rowsBefore = db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n;
    ensureProgramEventsLookupIndexes({ getDb: () => db });
    assert.deepEqual(indexNames(), ['program_events_target', 'program_events_ticket'], 'both indexes are created');
    // Second run is a no-op (IF NOT EXISTS), on a DB that already has rows.
    ensureProgramEventsLookupIndexes({ getDb: () => db });
    assert.deepEqual(indexNames(), ['program_events_target', 'program_events_ticket'], 'a second run changes nothing');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM program_events').get().n, rowsBefore, 'no row is added or removed');
  });

  it('both lastLaneSilenceAtMs statements use program_events_ticket after the migration', () => {
    const nudgePlan = planOf(NUDGE_SQL, ['t1']);
    const escalatePlan = planOf(ESCALATE_SQL, ['t1']);
    assert.match(nudgePlan, /USING INDEX program_events_ticket/, `nudge plan was:\n${nudgePlan}`);
    assert.match(escalatePlan, /USING INDEX program_events_ticket/, `escalate plan was:\n${escalatePlan}`);
    assert.doesNotMatch(nudgePlan, /(^|\n)SCAN program_events/, 'the nudge lookup no longer scans the table');
    assert.doesNotMatch(escalatePlan, /(^|\n)SCAN program_events/, 'the escalation lookup no longer scans the table');
  });

  it('the unackedCorrections statement uses program_events_target after the migration', () => {
    const unackedPlan = planOf(UNACKED_SQL, ['p1', 's1', 0, 1_000_000]);
    assert.match(unackedPlan, /USING INDEX program_events_target/, `unacked plan was:\n${unackedPlan}`);
    assert.doesNotMatch(unackedPlan, /(^|\n)SCAN program_events/, 'the unacked lookup no longer scans the table');
  });

  it('lastLaneSilenceAtMs returns identical answers before and after the migration', () => {
    assert.deepEqual(answers(), beforeAnswers, 'indexing must not change a single answer');
    // Pin the actual values, so "identical" cannot be "identically wrong": t1 has two nudges (newest wins)
    // and a non-silence lane.message that must be ignored; t2/t3 each have their own rows; t9 has none.
    assert.deepEqual(beforeAnswers, {
      t1Nudge: 3000, t1Escalate: null,
      t2Nudge: null, t2Escalate: 2000,
      t3Nudge: 1500, t3Escalate: 1500,
      missingT9: null,
    });
  });

  it('no-ops (no throw, no stray index) on a handle with no program_events table', () => {
    const bare = new Database(':memory:');
    try {
      ensureProgramEventsLookupIndexes({ getDb: () => bare });
      const indexes = bare.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all();
      assert.deepEqual(indexes, [], 'nothing is created when the table is absent');
    } finally {
      bare.close();
    }
  });

  it('requires getDb (a typed TypeError, never a silent no-op)', () => {
    assert.throws(() => ensureProgramEventsLookupIndexes(), TypeError);
    assert.throws(() => ensureProgramEventsLookupIndexes({}), TypeError);
    assert.throws(() => ensureProgramEventsLookupIndexes({ getDb: 'not-a-function' }), TypeError);
  });

  it('the boot ensures catalog registers the labels at the tail (a fresh boot runs it)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'db/parts/05-migrate-to.js'), 'utf8');
    assert.match(source, /label: 'program-events-lookup-indexes'/, 'the boot catalog entry exists');
    assert.match(source, /v94-program-events-lookup-indexes'\)\.ensureProgramEventsLookupIndexes\(\{ getDb: \(\) => writeLock\.dbFor\('program_events'\) \}\)/,
      'the entry targets the core handle program_events lives on');
  });

  // ---- unlisted shapes (beyond the required cases) ------------------------------------------------

  it('unlisted shape: odd-but-valid payload_json (empty object, array, null, numeric id) matches no ticket', () => {
    // The odd valid-JSON rows must not shift any ticket's newest stamp and must not throw the reader.
    assert.deepEqual(answers(), beforeAnswers);
    assert.equal(lastLaneSilenceAtMs(db, 't1', 'nudge'), 3000, 'an odd payload must not become t1\'s newest nudge');
  });

  it('unlisted shape: unackedCorrections returns identical rows before and after the migration', () => {
    const after = unackedSnapshot();
    assert.deepEqual(after, beforeUnacked, 'the reader returns the same rows once the plan changes');
    // The s1 window (now-window=250000, now-maxAge=-700000) holds the two s1 corrections, oldest first;
    // s2's row and the non-JSON row never appear.
    assert.deepEqual(after.map((r) => r.delivered_at_ms), [100_000, 200_000]);
    // A report at/after the first delivery acks it, leaving only the newer one — still identical
    // before and after indexing.
    const acked = unackedCorrections({
      db,
      lane: { programId: 'p1', ctmSessionId: 's1', ticketId: 't1' },
      reports: [{ at: new Date(150_000).toISOString() }],
      nowMs: 300_000,
      windowMs: 50_000,
      maxAgeMs: 1_000_000,
    });
    assert.deepEqual(acked.map((r) => r.delivered_at_ms), [200_000]);
  });

  it('unlisted shape: under realistic statistics (ANALYZE on ~5k rows / 20 lanes) the planner keeps the v94 indexes', () => {
    // The shared fixture is tiny (a dozen rows), and SQLite's cost model is meaningless at that size — on
    // a near-empty table it can fall back to v64's program_events_due(state=?) for the unacked lookup. The
    // real box is ~21k rows across 20 lanes, where the per-lane seek is far more selective. Build that
    // shape, run ANALYZE to give the planner real sqlite_stat1 numbers, and confirm the v94 indexes win.
    const rdb = new Database(':memory:');
    try {
      rdb.exec(PROGRAM_STORE_DDL);
      const ins = rdb.prepare(`INSERT INTO program_events
          (program_id, target_ctm_session_id, kind, payload_json, state, next_retry_at_ms, created_at_ms, delivered_at_ms)
          VALUES ('P', ?, ?, ?, ?, 0, ?, ?)`);
      for (let i = 0; i < 5000; i += 1) {
        const lane = `lane${String(i % 20).padStart(2, '0')}`;
        const alert = i % 3 === 0;
        const payload = alert
          ? { type: i % 6 === 0 ? 'lane_silent' : 'lane_stalled', ticket_id: `tk${i}` }
          : { source: i % 4 === 0 ? 'lane_silence' : 'lane_report', kind: 'correction', ticket_id: `tk${i}` };
        ins.run(lane, alert ? 'watchdog.alert' : 'lane.message', JSON.stringify(payload),
          i % 2 ? 'delivered' : 'pending', 1000 + i, i % 2 ? 1000 + i : null);
      }
      rdb.exec("CREATE INDEX IF NOT EXISTS program_events_ticket ON program_events(kind, json_extract(payload_json, '$.ticket_id'))");
      rdb.exec("CREATE INDEX IF NOT EXISTS program_events_target ON program_events(target_ctm_session_id, kind, program_id)");
      rdb.exec('ANALYZE');
      const rplan = (sql, args) => rdb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => String(r.detail)).join('\n');
      assert.match(rplan(NUDGE_SQL, ['tk1']), /USING INDEX program_events_ticket/, 'nudge plan under real stats');
      assert.match(rplan(ESCALATE_SQL, ['tk1']), /USING INDEX program_events_ticket/, 'escalate plan under real stats');
      assert.match(rplan(UNACKED_SQL, ['P', 'lane01', 0, 1e18]), /USING INDEX program_events_target/, 'unacked plan under real stats');
    } finally {
      rdb.close();
    }
  });

  it('unlisted shape: DROP then re-ensure recreates both indexes (idempotence in a dropped state)', () => {
    db.exec('DROP INDEX program_events_ticket');
    db.exec('DROP INDEX program_events_target');
    assert.deepEqual(indexNames(), []);
    ensureProgramEventsLookupIndexes({ getDb: () => db });
    assert.deepEqual(indexNames(), ['program_events_target', 'program_events_ticket']);
    assert.deepEqual(answers(), beforeAnswers, 'recreating the indexes still changes no answer');
  });

  it('failure path: a non-JSON payload_json cannot halt the boot — the ensure REPORTS and continues', () => {
    // An expression index over json_extract(payload_json, …) cannot be built at all if one row's
    // payload_json is malformed (`SQLITE_ERROR: malformed JSON`). The boot ensures catalog re-throws, so
    // an unguarded exec would abort initDb over one bad row; the ensure must swallow-and-report instead.
    const poisoned = new Database(':memory:');
    const errors = [];
    const realError = console.error;
    console.error = (...args) => { errors.push(args.join(' ')); };
    try {
      poisoned.exec(PROGRAM_STORE_DDL);
      poisoned.prepare(`INSERT INTO program_events
          (program_id, target_ctm_session_id, kind, payload_json, state, next_retry_at_ms, created_at_ms, delivered_at_ms)
          VALUES ('p1','s1','lane.message','not-json{','pending',0,1,NULL)`).run();
      // Prove the raw DDL really is un-buildable here, so the assertion below is meaningful.
      assert.throws(() => poisoned.exec(
        "CREATE INDEX program_events_ticket ON program_events(kind, json_extract(payload_json, '$.ticket_id'))"),
      /malformed JSON/);
      assert.doesNotThrow(() => ensureProgramEventsLookupIndexes({ getDb: () => poisoned }),
        'the ensure never throws out of the boot catalog');
      const made = poisoned.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name IN (?, ?)").all(...INDEX_NAMES);
      assert.deepEqual(made, [], 'no v94 index can exist while a malformed row is present');
      assert.equal(errors.length, 1, 'the cost is reported exactly once');
      assert.match(errors[0], /program_events lookup indexes not created: malformed JSON/);
    } finally {
      console.error = realError;
      poisoned.close();
    }
  });
});
