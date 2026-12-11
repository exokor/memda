'use strict';

// The row-cursor-registry boot
// seed (`loadSnapshots`) must not claim bytes no importable file holds. Before this
// change, `agent_sessions.file_size` unconditionally floored `jsonlSize` even when
// `agent_sessions.jsonl_path` had been renamed/superseded off every counted
// `transcript_files` row -- producing a phantom lag (the phantom-lag case) that no
// real ingest could ever close because `cursorOffset` (summed from the SAME counted
// rows) could never catch up to a floor no file backs.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const rowCursorRegistry = require('../lib/row-cursor-registry');
const { reconcileSeededCursor } = require('../lib/transcript-store');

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

function insertFile(db, { path, agentSessionId, ctmSessionId, size, offset, status = 'ok' }) {
  db.prepare(`
    INSERT INTO transcript_files(jsonl_path, agent_session_id, ctm_session_id, size, mtime_ms, offset, status)
    VALUES (?, ?, ?, ?, 0, ?, ?)
  `).run(path, agentSessionId, ctmSessionId, size, offset, status);
}

function insertAgent(db, { agentSessionId, ctmSessionId, fileSize, jsonlPath, modifiedAt = '2026-01-01T00:00:00.000Z' }) {
  db.prepare(`
    INSERT INTO agent_sessions(agent_session_id, ctm_session_id, file_size, modified_at, jsonl_path)
    VALUES (?, ?, ?, ?, ?)
  `).run(agentSessionId, ctmSessionId, fileSize, modifiedAt, jsonlPath);
}

test.afterEach(() => {
  rowCursorRegistry.clear();
});

test('boot seed publishes the durable v2 generation as projection epoch', () => {
  const db = buildDb();
  try {
    db.exec(`CREATE TABLE conversation_session_generation_v2 (
      session_id TEXT PRIMARY KEY,generation INTEGER NOT NULL
    )`);
    db.prepare('INSERT INTO conversation_session_generation_v2 VALUES (?,?)')
      .run('ctm-generation', 7);
    insertFile(db, {
      path: '/data/generation.jsonl',
      agentSessionId: 'agent-generation',
      ctmSessionId: 'ctm-generation',
      size: 100,
      offset: 100,
    });
    const snapshot = rowCursorRegistry.loadSnapshots(db, {
      sourceIds: ['ctm-generation'],
    }).get('agent-generation');
    assert.equal(snapshot.projectionEpoch, 7);
    assert.equal(snapshot.projectionState, 'ready');
  } finally {
    db.close();
  }
});

// The worked example -- three transcript files whose offsets
// equal their sizes (fully imported), and an agent_sessions.file_size floor whose
// jsonl_path is NOT among the counted transcript_files rows (renamed/superseded away).
// The floor must not apply -> lag 0. With the SAME fixture but the agent path pointed at
// a counted row, the floor still applies -> the real lag.
test('the boot seed refuses an agent_sessions.file_size floor on a path no transcript_files row holds', () => {
  const db = buildDb();
  try {
    const pathA = '/data/a.jsonl';
    const pathB = '/data/b.jsonl';
    const pathC = '/data/c.jsonl';
    insertFile(db, { path: pathA, agentSessionId: 'agent-1', ctmSessionId: 'ctm-1', size: 1_000_000, offset: 1_000_000 });
    insertFile(db, { path: pathB, agentSessionId: 'agent-1', ctmSessionId: 'ctm-1', size: 2_000_000, offset: 2_000_000 });
    insertFile(db, { path: pathC, agentSessionId: 'agent-1', ctmSessionId: 'ctm-1', size: 3_000_000, offset: 3_000_000 });
    insertAgent(db, {
      agentSessionId: 'agent-1', ctmSessionId: 'ctm-1', fileSize: 6_000_500,
      jsonlPath: '/data/renamed-away.jsonl', // NOT among transcript_files rows
    });

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-1'] }).get('agent-1');
    assert.ok(snapshot, 'seeded snapshot for agent-1 must exist');
    assert.equal(snapshot.jsonlSize - snapshot.cursorOffset, 0,
      'no counted file holds the extra 500 bytes the floor would otherwise claim');
    assert.equal(snapshot.publicationKind, 'seed');
  } finally {
    db.close();
  }
});

test('the floor still applies when the agent path IS a counted row (companion of the previous test)', () => {
  const db = buildDb();
  try {
    const pathA = '/data/a.jsonl';
    const pathB = '/data/b.jsonl';
    const pathC = '/data/c.jsonl';
    insertFile(db, { path: pathA, agentSessionId: 'agent-2', ctmSessionId: 'ctm-2', size: 1_000_000, offset: 1_000_000 });
    insertFile(db, { path: pathB, agentSessionId: 'agent-2', ctmSessionId: 'ctm-2', size: 2_000_000, offset: 2_000_000 });
    insertFile(db, { path: pathC, agentSessionId: 'agent-2', ctmSessionId: 'ctm-2', size: 3_000_000, offset: 3_000_000 });
    insertAgent(db, {
      agentSessionId: 'agent-2', ctmSessionId: 'ctm-2', fileSize: 6_000_500,
      jsonlPath: pathC, // counted row
    });

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-2'] }).get('agent-2');
    assert.ok(snapshot);
    assert.equal(snapshot.jsonlSize, 6_000_500);
    assert.equal(snapshot.cursorOffset, 6_000_000);
    assert.equal(snapshot.jsonlSize - snapshot.cursorOffset, 500);
    assert.equal(snapshot.publicationKind, 'seed');
  } finally {
    db.close();
  }
});

// Absent explicit authority, every enrolled row remains part of source truth.
// A row with status 'error' is still counted.
test("a generic ('error' status) row remains counted without explicit authority", () => {
  const db = buildDb();
  try {
    const agentPath = '/data/x.jsonl';
    const erroredPath = '/data/y.jsonl';
    insertFile(db, { path: agentPath, agentSessionId: 'agent-3', ctmSessionId: 'ctm-3', size: 1000, offset: 1000, status: 'ok' });
    insertFile(db, { path: erroredPath, agentSessionId: 'agent-3', ctmSessionId: 'ctm-3', size: 500, offset: 0, status: 'error' });
    insertAgent(db, { agentSessionId: 'agent-3', ctmSessionId: 'ctm-3', fileSize: 1000, jsonlPath: agentPath });

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-3'] }).get('agent-3');
    assert.ok(snapshot);
    assert.equal(snapshot.jsonlSize, 1500, 'generic error status does not establish supersession');
    assert.equal(snapshot.cursorOffset, 1000);
    assert.equal(snapshot.jsonlSize - snapshot.cursorOffset, 500);
  } finally {
    db.close();
  }
});

test('a fully-consumed differing path remains counted without explicit cutover authority', () => {
  const db = buildDb();
  try {
    const agentPath = '/data/current.jsonl';
    const legacyPath = '/data/legacy.jsonl.bak';
    insertFile(db, { path: agentPath, agentSessionId: 'agent-4', ctmSessionId: 'ctm-4', size: 2000, offset: 2000, status: 'ok' });
    insertFile(db, { path: legacyPath, agentSessionId: 'agent-4', ctmSessionId: 'ctm-4', size: 800, offset: 800, status: 'ok' });
    insertAgent(db, { agentSessionId: 'agent-4', ctmSessionId: 'ctm-4', fileSize: 2000, jsonlPath: agentPath });

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-4'] }).get('agent-4');
    assert.ok(snapshot);
    assert.equal(snapshot.jsonlSize, 2800, 'row count and offset do not establish supersession');
    assert.equal(snapshot.cursorOffset, 2800);
  } finally {
    db.close();
  }
});

test('a single-row source with status \'error\' is never filtered', () => {
  const db = buildDb();
  try {
    insertFile(db, { path: '/data/solo.jsonl', agentSessionId: 'agent-5', ctmSessionId: 'ctm-5', size: 200, offset: 100, status: 'error' });

    const snapshot = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-5'] }).get('agent-5');
    assert.ok(snapshot);
    assert.equal(snapshot.jsonlSize, 200);
    assert.equal(snapshot.cursorOffset, 100);
  } finally {
    db.close();
  }
});

// Seed (loadSnapshots) and the exported single-source reconcile truth function
// (computeSourceCursorTruth, consumed by transcript-store.js's reconcileSeededCursor)
// must agree exactly for the same fixture -- they share one underlying computation.
test('loadSnapshots and computeSourceCursorTruth agree on the same fixture', () => {
  const db = buildDb();
  try {
    const pathA = '/data/a.jsonl';
    const pathB = '/data/b.jsonl';
    const pathC = '/data/c.jsonl';
    insertFile(db, { path: pathA, agentSessionId: 'agent-6', ctmSessionId: 'ctm-6', size: 1_000_000, offset: 1_000_000 });
    insertFile(db, { path: pathB, agentSessionId: 'agent-6', ctmSessionId: 'ctm-6', size: 2_000_000, offset: 2_000_000 });
    insertFile(db, { path: pathC, agentSessionId: 'agent-6', ctmSessionId: 'ctm-6', size: 3_000_000, offset: 3_000_000 });
    insertAgent(db, { agentSessionId: 'agent-6', ctmSessionId: 'ctm-6', fileSize: 6_000_500, jsonlPath: pathC });

    const seeded = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-6'] }).get('agent-6');
    const reconciled = rowCursorRegistry.computeSourceCursorTruth(db, 'agent-6');
    assert.equal(reconciled.jsonlSize, seeded.jsonlSize);
    assert.equal(reconciled.cursorOffset, seeded.cursorOffset);
  } finally {
    db.close();
  }
});
test('cursor truth honors explicit cutover source_path and preserves its backfill lag', () => {
  const db = buildDb();
  try {
    db.exec(`CREATE TABLE conversation_session_cutover_v2 (
      session_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_path TEXT NOT NULL DEFAULT ''
    ); CREATE TABLE transcript_byte_backfill_ranges (
      jsonl_path TEXT NOT NULL, end_offset INTEGER NOT NULL, next_offset INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );`);
    const authoritative = '/data/authoritative.jsonl';
    insertFile(db, { path: authoritative, agentSessionId: 'agent-authority', ctmSessionId: 'ctm-authority', size: 100, offset: 80 });
    insertFile(db, { path: '/data/other.jsonl', agentSessionId: 'agent-authority', ctmSessionId: 'ctm-authority', size: 500, offset: 500, status: 'error' });
    insertAgent(db, { agentSessionId: 'agent-authority', ctmSessionId: 'ctm-authority', fileSize: 100, jsonlPath: authoritative });
    db.prepare('INSERT INTO conversation_session_cutover_v2(session_id, source_id, source_path) VALUES (?, ?, ?)')
      .run('ctm-authority', 'memda:ctm-authority', authoritative);
    db.prepare('INSERT INTO transcript_byte_backfill_ranges(jsonl_path, end_offset, next_offset, status) VALUES (?, ?, ?, ?)')
      .run(authoritative, 100, 60, 'pending');
    const truth = rowCursorRegistry.computeSourceCursorTruth(db, 'agent-authority');
    assert.equal(truth.jsonlSize, 100);
    assert.equal(truth.cursorOffset, 80);
    assert.equal(truth.backfillLagBytes, 40);
    // Flipping the very same gap to the terminal `missing` status (source gone, so
    // it can never drain) must drop its lag to 0 -- a missing range is not "catching up".
    db.prepare("UPDATE transcript_byte_backfill_ranges SET status='missing' WHERE jsonl_path=?")
      .run(authoritative);
    assert.equal(rowCursorRegistry.computeSourceCursorTruth(db, 'agent-authority').backfillLagBytes, 0,
      'a missing range contributes no backfill lag');
    // A non-drainable status must also be dropped from the boot-seed snapshot lag.
    const seededMissing = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-authority'] }).get('agent-authority');
    assert.ok(seededMissing);
    assert.equal(seededMissing.backfillLagBytes, 0);
    // Back to drainable, and the snapshot lag is preserved again.
    db.prepare("UPDATE transcript_byte_backfill_ranges SET status='pending' WHERE jsonl_path=?")
      .run(authoritative);
    const seeded = rowCursorRegistry.loadSnapshots(db, { sourceIds: ['ctm-authority'] }).get('agent-authority');
    assert.ok(seeded);
    assert.equal(seeded.jsonlSize, truth.jsonlSize);
    assert.equal(seeded.cursorOffset, truth.cursorOffset);
    assert.equal(seeded.backfillLagBytes, truth.backfillLagBytes);
  } finally { db.close(); }
});

test('cursor truth counts two enrolled files without explicit authority', () => {
  const db = buildDb();
  try {
    db.exec('CREATE TABLE transcript_byte_backfill_ranges (jsonl_path TEXT NOT NULL, end_offset INTEGER NOT NULL, next_offset INTEGER NOT NULL, status TEXT NOT NULL DEFAULT \'pending\')');
    insertFile(db, { path: '/data/part-a.jsonl', agentSessionId: 'agent-two', ctmSessionId: 'ctm-two', size: 100, offset: 90 });
    insertFile(db, { path: '/data/part-b.jsonl', agentSessionId: 'agent-two', ctmSessionId: 'ctm-two', size: 200, offset: 150, status: 'error' });
    insertAgent(db, { agentSessionId: 'agent-two', ctmSessionId: 'ctm-two', fileSize: 100, jsonlPath: '/data/part-a.jsonl' });
    db.prepare('INSERT INTO transcript_byte_backfill_ranges(jsonl_path, end_offset, next_offset) VALUES (?, ?, ?)')
      .run('/data/part-b.jsonl', 200, 125);
    const truth = rowCursorRegistry.computeSourceCursorTruth(db, 'agent-two');
    assert.equal(truth.jsonlSize, 300);
    assert.equal(truth.cursorOffset, 240);
    assert.equal(truth.backfillLagBytes, 75);
  } finally { db.close(); }
});

test('cursor truth reads agent ownership from coreDb and firehose state from db', () => {
  const coreDb = new Database(':memory:');
  const firehoseDb = new Database(':memory:');
  try {
    coreDb.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, file_size INTEGER, modified_at TEXT, jsonl_path TEXT)');
    firehoseDb.exec(`CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT, size INTEGER, mtime_ms REAL, offset INTEGER, parser_version INTEGER, status TEXT
    ); CREATE TABLE session_message_rows (id INTEGER PRIMARY KEY, ctm_session_id TEXT, source_id TEXT, byte_end INTEGER);
      CREATE TABLE conversation_session_cutover_v2 (session_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_path TEXT NOT NULL DEFAULT '');`);
    const sourcePath = '/split/authoritative.jsonl';
    coreDb.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?, ?, ?)').run('agent-split', 'ctm-split', 120, '', sourcePath);
    firehoseDb.prepare('INSERT INTO transcript_files VALUES (?, ?, ?, ?, 0, ?, 0, ?)').run(sourcePath, 'agent-split', 'ctm-split', 100, 90, 'ok');
    firehoseDb.prepare('INSERT INTO conversation_session_cutover_v2 VALUES (?, ?, ?)').run('ctm-split', 'memda:ctm-split', sourcePath);
    firehoseDb.prepare('INSERT INTO session_message_rows VALUES (?, ?, ?, ?)').run(1, 'ctm-split', 'agent-split', 90);
    const truth = rowCursorRegistry.computeSourceCursorTruth(firehoseDb, 'agent-split', { coreDb, ownerId: 'ctm-split' });
    assert.equal(truth.ownerId, 'ctm-split');
    assert.equal(truth.jsonlSize, 120);
    assert.equal(truth.cursorOffset, 90);
    assert.equal(truth.maxByteEnd, 90);
  } finally { coreDb.close(); firehoseDb.close(); }
});

test('reconcileSeededCursor does not overwrite a seed when truth query fails', () => {
  const coreDb = new Database(':memory:');
  const firehoseDb = new Database(':memory:');
  try {
    firehoseDb.exec(`CREATE TABLE session_message_rows (id INTEGER PRIMARY KEY, ctm_session_id TEXT, source_id TEXT, byte_end INTEGER);
      CREATE TABLE transcript_files (jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT, size INTEGER, mtime_ms REAL, offset INTEGER, parser_version INTEGER, status TEXT);`);
    const original = rowCursorRegistry.publish('agent-failure', { ctmSessionId: 'ctm-failure', rowCount: 1, jsonlSize: 321, cursorOffset: 300, backfillLagBytes: 21, publicationKind: 'seed', publishedAt: 1 });
    const failingDb = { prepare(sql) {
      if (String(sql).includes('SELECT jsonl_path, agent_session_id')) throw new Error('injected transcript_files read failure');
      return firehoseDb.prepare(sql);
    } };
    reconcileSeededCursor(failingDb, { ctmSessionId: 'ctm-failure', agentSessionId: 'agent-failure', coreDb });
    assert.deepEqual(rowCursorRegistry.get('agent-failure'), original);
  } finally { coreDb.close(); firehoseDb.close(); }
});
