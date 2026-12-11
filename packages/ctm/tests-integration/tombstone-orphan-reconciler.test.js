'use strict';

// The CTM main-loop / DB-lock "once-for-all"
// fix — dedicated tests for lib/tombstone-orphan-reconciler.js's GRACE-GUARD
// addition: a structurally-orphaned row is only swept once it is BOTH (a)
// covered by a durable core.db tombstone AND (b) that tombstone is older
// than the grace window.
//
// tests/delete-ctm-session-saga.test.js's Groups B-D already cover the
// saga+reconciler happy/crash/no-over-deletion paths end to end (with
// graceMs:0, since those tests are about the structural sweep itself, not
// the grace window). This file isolates the grace-window mechanics: an
// in-flight-import row (never tombstoned) is never swept regardless of how
// long it sits there; a tombstoned row is swept once — and only once — the
// grace window has elapsed; idempotency holds throughout.
//
// Pure synthetic 2-file fixture (core + firehose) — never a bare
// db.initDb(), never the real DB path (project CLAUDE.md hard rule).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  DEFAULT_GRACE_MS,
  readTombstones,
  sweepTombstoneOrphans,
} = require('../lib/tombstone-orphan-reconciler');
const { CTM_SESSION_TOMBSTONES_TABLE } = require('../lib/delete-ctm-session-saga');

const tmpDirs = [];
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

function openHandle(dbPath) {
  const d = new Database(dbPath);
  d.pragma('journal_mode = WAL');
  return d;
}

function buildCoreSchema(d) {
  d.exec(`
    CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '');
    CREATE TABLE agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      FOREIGN KEY (ctm_session_id) REFERENCES ctm_sessions(id) ON DELETE CASCADE
    );
    CREATE TABLE ${CTM_SESSION_TOMBSTONES_TABLE} (
      ctm_session_id TEXT PRIMARY KEY,
      source_ids TEXT NOT NULL DEFAULT '[]',
      deleted_at INTEGER NOT NULL
    );
  `);
}

function buildFirehoseSchema(d) {
  d.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE session_message_rows_fts USING fts5(text, content='session_message_rows', content_rowid='id');
    CREATE TRIGGER session_message_rows_ai AFTER INSERT ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER session_message_rows_ad AFTER DELETE ON session_message_rows BEGIN
      INSERT INTO session_message_rows_fts(session_message_rows_fts, rowid, text) VALUES('delete', old.id, old.text);
    END;
    CREATE TABLE session_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE session_messages_fts USING fts5(content, content='', contentless_delete=1);
    CREATE TABLE session_message_rows_generations (ctm_session_id TEXT PRIMARY KEY, generation INTEGER DEFAULT 0);
    CREATE TABLE memda_history_projection_manifests (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT);
    CREATE TABLE transcript_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL, seq INTEGER DEFAULT 0);
    CREATE TABLE transcript_row_backfill_cursors (ctm_session_id TEXT PRIMARY KEY, max_event_id INTEGER DEFAULT 0);
    CREATE TABLE transcript_files (id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT NOT NULL, path TEXT DEFAULT '');
  `);
}

function makeFixture() {
  const dir = mkTmpDir('ctm-tombstone-grace-');
  const core = openHandle(path.join(dir, 'core.db'));
  const firehose = openHandle(path.join(dir, 'firehose.db'));
  buildCoreSchema(core);
  buildFirehoseSchema(firehose);
  return { core, firehose, close() { core.close(); firehose.close(); } };
}

function insertOrphanRow(firehose, ctmSessionId) {
  firehose.prepare('INSERT INTO session_message_rows (ctm_session_id, text) VALUES (?, ?)').run(ctmSessionId, `row ${ctmSessionId}`);
}

function insertTombstone(core, ctmSessionId, deletedAt, sourceIds = [ctmSessionId]) {
  core.prepare(`INSERT INTO ${CTM_SESSION_TOMBSTONES_TABLE} (ctm_session_id, source_ids, deleted_at) VALUES (?, ?, ?)`)
    .run(ctmSessionId, JSON.stringify(sourceIds), deletedAt);
}

// --- 1. structurally orphaned, never tombstoned -> never swept (in-flight import) ---

test('grace-guard: a structurally-orphaned row with NO tombstone at all is never swept, however long it sits', () => {
  const fx = makeFixture();
  try {
    // No ctm_sessions row for X1 at all — simulating a firehose row written
    // an instant before its owning session commits (in-flight import), never
    // deleted, never tombstoned.
    insertOrphanRow(fx.firehose, 'X1');

    const now = Date.now();
    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now, graceMs: 0 });
    assert.equal(result.deleted, 0, 'no tombstone at all -> never swept, even with graceMs:0');
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X1'").get().c, 1);

    // Still not swept an hour "later" — absence of a tombstone is permanent,
    // not just a timing thing.
    const later = now + 60 * 60 * 1000;
    const result2 = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, cursors: result.cursors, now: later, graceMs: 0 });
    assert.equal(result2.deleted, 0);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X1'").get().c, 1);
  } finally {
    fx.close();
  }
});

// --- 2. tombstoned but within the grace window -> not yet swept ------------

test('grace-guard: a tombstoned row within the grace window is NOT yet swept', () => {
  const fx = makeFixture();
  try {
    insertOrphanRow(fx.firehose, 'X2');
    const now = Date.now();
    insertTombstone(fx.core, 'X2', now - 1000); // tombstoned 1s ago

    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now, graceMs: DEFAULT_GRACE_MS });
    assert.equal(result.deleted, 0, 'tombstoned only 1s ago, default 5min grace window not elapsed');
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X2'").get().c, 1);
  } finally {
    fx.close();
  }
});

// --- 3. tombstoned past the grace window -> swept ---------------------------

test('grace-guard: a tombstoned row past the grace window IS swept', () => {
  const fx = makeFixture();
  try {
    insertOrphanRow(fx.firehose, 'X3');
    const now = Date.now();
    insertTombstone(fx.core, 'X3', now - (DEFAULT_GRACE_MS + 1000)); // tombstoned just over 5 min ago

    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now, graceMs: DEFAULT_GRACE_MS });
    assert.equal(result.deleted, 1);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X3'").get().c, 0);
  } finally {
    fx.close();
  }
});

// --- 4. exact boundary: `now - deletedAt === graceMs` counts as elapsed ----

test('grace-guard: the boundary (now - deletedAt === graceMs) is treated as elapsed (>=, not >)', () => {
  const fx = makeFixture();
  try {
    insertOrphanRow(fx.firehose, 'X4');
    const now = 1_000_000_000_000;
    insertTombstone(fx.core, 'X4', now - 5000);

    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now, graceMs: 5000 });
    assert.equal(result.deleted, 1, 'exactly graceMs old should already be eligible');
  } finally {
    fx.close();
  }
});

// --- 5. custom graceMs override, and CTM_TOMBSTONE_GRACE_MS env override ---

test('grace-guard: explicit graceMs option overrides the default', () => {
  const fx = makeFixture();
  try {
    insertOrphanRow(fx.firehose, 'X5');
    const now = Date.now();
    insertTombstone(fx.core, 'X5', now - 100); // only 100ms old

    // A short explicit grace window (50ms) has already elapsed.
    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now, graceMs: 50 });
    assert.equal(result.deleted, 1);
  } finally {
    fx.close();
  }
});

test('grace-guard: CTM_TOMBSTONE_GRACE_MS env var is read dynamically when graceMs is omitted', () => {
  const fx = makeFixture();
  const previous = process.env.CTM_TOMBSTONE_GRACE_MS;
  try {
    insertOrphanRow(fx.firehose, 'X6');
    const now = Date.now();
    insertTombstone(fx.core, 'X6', now - 200);

    process.env.CTM_TOMBSTONE_GRACE_MS = '100'; // shorter than the 200ms elapsed -> eligible
    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now });
    assert.equal(result.deleted, 1);
  } finally {
    if (previous === undefined) delete process.env.CTM_TOMBSTONE_GRACE_MS;
    else process.env.CTM_TOMBSTONE_GRACE_MS = previous;
    fx.close();
  }
});

// --- 6. multi-alias tombstone: an agent-id-keyed orphan resolves via source_ids ---

test('grace-guard: an orphan row keyed by an agent-session alias resolves to the SAME tombstone as its ctm_session_id', () => {
  const fx = makeFixture();
  try {
    insertOrphanRow(fx.firehose, 'X7-agent'); // row keyed by the agent alias, not the ctm id
    const now = Date.now();
    insertTombstone(fx.core, 'X7', now - (DEFAULT_GRACE_MS + 1000), ['X7', 'X7-agent']);

    const tombstones = readTombstones(fx.core);
    assert.equal(tombstones.get('X7'), now - (DEFAULT_GRACE_MS + 1000));
    assert.equal(tombstones.get('X7-agent'), now - (DEFAULT_GRACE_MS + 1000));

    const result = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, now, graceMs: DEFAULT_GRACE_MS });
    assert.equal(result.deleted, 1);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X7-agent'").get().c, 0);
  } finally {
    fx.close();
  }
});

// --- 7. idempotency across grace-window ticks -------------------------------

test('grace-guard: sweeping repeatedly before AND after the grace window elapses is idempotent and eventually converges', () => {
  const fx = makeFixture();
  try {
    insertOrphanRow(fx.firehose, 'X8');
    const t0 = Date.now();
    insertTombstone(fx.core, 'X8', t0);

    // Tick 1: right at tombstone time, well within grace.
    let cursors = new Map();
    let r = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, cursors, now: t0, graceMs: DEFAULT_GRACE_MS });
    cursors = r.cursors;
    assert.equal(r.deleted, 0);

    // Tick 2: still within grace (1 minute later).
    r = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, cursors, now: t0 + 60_000, graceMs: DEFAULT_GRACE_MS });
    cursors = r.cursors;
    assert.equal(r.deleted, 0);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X8'").get().c, 1);

    // Tick 3: past grace -> swept exactly once.
    r = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, cursors, now: t0 + DEFAULT_GRACE_MS + 1000, graceMs: DEFAULT_GRACE_MS });
    cursors = r.cursors;
    assert.equal(r.deleted, 1);
    assert.equal(fx.firehose.prepare("SELECT COUNT(*) c FROM session_message_rows WHERE ctm_session_id='X8'").get().c, 0);

    // Tick 4: nothing left -> no-op, forever idempotent.
    r = sweepTombstoneOrphans({ core: fx.core, firehose: fx.firehose, cursors, now: t0 + DEFAULT_GRACE_MS + 100_000, graceMs: DEFAULT_GRACE_MS });
    assert.equal(r.deleted, 0);
  } finally {
    fx.close();
  }
});

// --- budgetMs bounds the outer per-table loop ---------------------------
// The op=delete-session-tombstone-reconcile sweep blocked the main thread for
// seconds at a time because the old outer loop ran
// every table in the plan as one synchronous call per coop-scheduler step. budgetMs
// (default 40) now stops that loop BETWEEN tables once the budget is spent and reports
// hasMore:true so the scheduler's next tick resumes from the following table.

test('Budget: a slow-paging db is not swept past 2 tables within a 40ms outer budget, and hasMore signals a resume', () => {
  const fx = makeFixture();
  try {
    let queryCount = 0;
    // Virtual clock: the sweep reads time through nowFn, so a page fetch costs 30ms of budget
    // without the test burning 30ms of wall time (no busy-wait, no elapsed-time verdict).
    let virtualNowMs = 1_700_000_000_000;
    const nowFn = () => virtualNowMs;
    const slowFirehose = {
      prepare(sql) {
        if (/sqlite_master/.test(sql)) return { get: () => ({ 1: 1 }) }; // every table "exists"
        if (/PRAGMA table_info/.test(sql)) return { all: () => [{ name: 'ctm_session_id' }, { name: 'id' }] };
        if (/SELECT DISTINCT/.test(sql)) {
          return {
            all: () => {
              queryCount += 1;
              virtualNowMs += 30; // 30ms/page (fake db)
              return [];
            },
          };
        }
        return { get: () => null, all: () => [], run: () => ({ changes: 0 }) };
      },
      transaction(fn) { return (...args) => fn(...args); },
    };

    const result = sweepTombstoneOrphans({ core: fx.core, firehose: slowFirehose, now: nowFn(), budgetMs: 40, nowFn });
    assert.ok(queryCount <= 2, `expected <=2 page fetches within the 40ms budget, got ${queryCount}`);
    assert.equal(result.hasMore, true, 'budget spent before the whole plan finished -> hasMore for the next scheduler tick');
  } finally {
    fx.close();
  }
});

// --- readTombstones ----------------------------------------------------------

test('readTombstones: {} when the tombstone table does not exist yet', () => {
  const dir = mkTmpDir('ctm-tombstone-grace-notable-');
  const core = openHandle(path.join(dir, 'core.db'));
  try {
    core.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY)');
    assert.deepEqual(readTombstones(core), new Map());
  } finally {
    core.close();
  }
});

test('readTombstones: malformed source_ids JSON falls back to just the primary ctm_session_id', () => {
  const dir = mkTmpDir('ctm-tombstone-grace-malformed-');
  const core = openHandle(path.join(dir, 'core.db'));
  try {
    buildCoreSchema(core);
    core.prepare(`INSERT INTO ${CTM_SESSION_TOMBSTONES_TABLE} (ctm_session_id, source_ids, deleted_at) VALUES (?, ?, ?)`)
      .run('X9', 'not-json{{{', 12345);
    const tombstones = readTombstones(core);
    assert.equal(tombstones.get('X9'), 12345);
    assert.equal(tombstones.size, 1);
  } finally {
    core.close();
  }
});
