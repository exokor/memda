'use strict';

// Regression: at CTM boot `loadSnapshots` runs unscoped (`allowFullScan`) and binds
// one `?` per known source, so a data dir with more sources than the build's
// SQLITE_MAX_VARIABLE_NUMBER (999 on old builds, 32766 on modern ones) made every
// `IN (...)` / `... IN (?) OR ... IN (?)` read in the read pool throw SQLITE_ERROR
// "too many SQL variables" -- surfaced as the boot errorSink report
// `cursor:transcript-files-read`. These ids are now bound as one JSON array through
// `json_each`, so the reads bind a single parameter and never hit the cap; the test
// hands `loadSnapshots` well past the limit and asserts no read reports an error,
// which fails against the pre-fix per id `?` reads.
//
// All ids here are synthetic (no real session ids, personal values or real paths).

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const rowCursorRegistry = require('../lib/row-cursor-registry');

// How many synthetic ids the boot regression binds -- past the cap even on a 32766-cap
// build (and past it again for the two-clause OR / UNION reads the old code built).
const BOOT_SOURCE_ID_COUNT = 40000;

let capturedReports = [];
const silentSink = { report() {} };

afterEach(() => {
  capturedReports = [];
  rowCursorRegistry.setErrorSink(silentSink);
  rowCursorRegistry.clear();
});

function captureReports() {
  capturedReports = [];
  rowCursorRegistry.setErrorSink({ report: (key, error) => capturedReports.push({ key, message: error?.message }) });
}

function variableLimit() {
  try {
    const options = new Database(':memory:').pragma('compile_options');
    const row = (options || []).find((entry) => /MAX_VARIABLE_NUMBER=/.test(String(entry?.compile_options || '')));
    const limit = row ? Number(String(row.compile_options).split('=')[1]) : NaN;
    return Number.isFinite(limit) && limit > 0 ? limit : 999;
  } catch {
    return 999;
  }
}

function buildDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      file_size INTEGER DEFAULT 0,
      modified_at TEXT,
      jsonl_path TEXT
    );
    CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY,
      agent_session_id TEXT NOT NULL,
      ctm_session_id TEXT,
      size INTEGER DEFAULT 0,
      mtime_ms REAL DEFAULT 0,
      offset INTEGER DEFAULT 0,
      parser_version INTEGER DEFAULT 0,
      status TEXT DEFAULT 'ok'
    );
  `);
  return db;
}

function insertAgent(db, { agentSessionId, ctmSessionId, fileSize = 0, jsonlPath = '', modifiedAt = '2026-01-01T00:00:00.000Z' }) {
  db.prepare(`
    INSERT INTO agent_sessions(agent_session_id, ctm_session_id, file_size, modified_at, jsonl_path)
    VALUES (?, ?, ?, ?, ?)
  `).run(agentSessionId, ctmSessionId, fileSize, modifiedAt, jsonlPath);
}

function insertFile(db, { path, agentSessionId, ctmSessionId, size, offset, status = 'ok' }) {
  db.prepare(`
    INSERT INTO transcript_files(jsonl_path, agent_session_id, ctm_session_id, size, mtime_ms, offset, status)
    VALUES (?, ?, ?, ?, 0, ?, ?)
  `).run(path, agentSessionId, ctmSessionId, size, offset, status);
}

// The boot path: a scoped-looking call whose id list is far past the variable limit.
test('loadSnapshots binds more ids than the SQL variable limit without reporting an error', () => {
  const limit = variableLimit();
  assert.ok(BOOT_SOURCE_ID_COUNT > limit,
    `fixture must exceed the build's variable limit (${limit})`);

  const db = buildDb();
  captureReports();
  try {
    const path = '/data/boot-seed.jsonl';
    insertFile(db, { path, agentSessionId: 'agent-boot-seed', ctmSessionId: 'ctm-boot-seed', size: 6_000_000, offset: 6_000_000 });
    insertAgent(db, { agentSessionId: 'agent-boot-seed', ctmSessionId: 'ctm-boot-seed', fileSize: 6_000_500, jsonlPath: path });

    const sourceIds = ['ctm-boot-seed', 'agent-boot-seed'];
    for (let i = 0; i < BOOT_SOURCE_ID_COUNT; i += 1) sourceIds.push(`synthetic-boot-${i}`);

    const snapshots = rowCursorRegistry.loadSnapshots(db, { sourceIds });
    assert.deepEqual(capturedReports, [],
      `no read may report an error, got: ${JSON.stringify(capturedReports)}`);
    const seeded = snapshots.get('agent-boot-seed');
    assert.ok(seeded, 'the seeded agent row must still produce a snapshot');
    assert.equal(seeded.jsonlSize, 6_000_500, 'agent_sessions.file_size floor still applies on the counted path');
    assert.equal(seeded.cursorOffset, 6_000_000);
    assert.equal(seeded.publicationKind, 'seed');
  } finally {
    db.close();
  }
});

// A transcript_files row whose ctm_session_id and agent_session_id both appear in the id
// lists is returned by both the owner query and the source query; UNION still dedupes it
// (and the backfill-lag read still joins on the path), so the byte sums do not double-count.
test('loadSnapshots keeps the transcript_files UNION dedupe and the backfill lag', () => {
  const db = buildDb();
  captureReports();
  try {
    db.exec(`CREATE TABLE transcript_byte_backfill_ranges (
      jsonl_path TEXT PRIMARY KEY, end_offset INTEGER NOT NULL, next_offset INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    )`);
    const path = '/data/chunk-dedupe.jsonl';
    insertFile(db, { path, agentSessionId: 'agent-chunk', ctmSessionId: 'ctm-chunk', size: 3000, offset: 3000 });
    insertAgent(db, { agentSessionId: 'agent-chunk', ctmSessionId: 'ctm-chunk', fileSize: 3000, jsonlPath: path });
    db.prepare('INSERT INTO transcript_byte_backfill_ranges(jsonl_path, end_offset, next_offset) VALUES (?, ?, ?)')
      .run(path, 3000, 2960);

    // 'ctm-chunk' is in the owner list; 'agent-chunk' only in the source list.
    const sourceIds = ['ctm-chunk'];
    for (let i = 0; i < 600; i += 1) sourceIds.push(`synthetic-chunk-${i}`);

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds }).get('agent-chunk');
    assert.deepEqual(capturedReports, []);
    assert.ok(snapshot);
    assert.equal(snapshot.jsonlSize, 3000, 'the file row is counted once, not once per id list');
    assert.equal(snapshot.cursorOffset, 3000);
    assert.equal(snapshot.backfillLagBytes, 40);
  } finally {
    db.close();
  }
});

// _oracleState matches transcript_events by either id column and groups by
// ctm_session_id; the aggregate must stay per-ctm_session_id once (no doubled lag, no
// doubled pending count) however many agent ids share the session.
test('_oracleState does not double-count events matched by both id columns', () => {
  const db = buildDb();
  captureReports();
  try {
    db.exec(`
      CREATE TABLE transcript_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ctm_session_id TEXT,
        agent_session_id TEXT NOT NULL
      );
      CREATE TABLE transcript_row_backfill_cursors (
        ctm_session_id TEXT PRIMARY KEY,
        max_event_id INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT ''
      );
    `);
    const agentCount = 600;
    for (let i = 0; i < agentCount; i += 1) {
      insertAgent(db, { agentSessionId: `agent-oracle-${i}`, ctmSessionId: 'ctm-oracle' });
    }
    db.prepare('INSERT INTO transcript_row_backfill_cursors(ctm_session_id, max_event_id) VALUES (?, ?)')
      .run('ctm-oracle', 5);
    // Every event shares ctm-oracle as its ctm id but carries a distinct agent id, so the
    // ctm/agent OR clause matches each event through both columns.
    const insertEvent = db.prepare('INSERT INTO transcript_events(ctm_session_id, agent_session_id) VALUES (?, ?)');
    for (let i = 0; i < 20; i += 1) insertEvent.run('ctm-oracle', `agent-oracle-${500 + i}`);

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-oracle'] }).get('ctm-oracle');
    assert.deepEqual(capturedReports, []);
    assert.ok(snapshot?.oracleState);
    assert.equal(snapshot.oracleState.maxTranscriptEventId, 20);
    assert.equal(snapshot.oracleState.rowBackfillCursorEventId, 5);
    assert.equal(snapshot.oracleState.cursorLagEvents, 15, 'lag is maxEventId - cursor, counted once per ctm session');
    assert.equal(snapshot.oracleState.pendingEvents, 1, 'one lagging ctm session, not one per matched agent id');
  } finally {
    db.close();
  }
});
