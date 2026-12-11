'use strict';

// The one-off attempt ledger (`lib/oneoff/ledger.js`),
// over an in-memory database it creates with the
// v71 DDL. No file, no temp dir, no real session id — every id here is invented, and the
// ledger's own clock is injected so a test drives time instead of sleeping.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Database = require('better-sqlite3');

const { createOneOffLedger } = require('../lib/oneoff/ledger');
const { ensureOneOffAttempts } = require('../lib/migrations/v71-oneoff-attempts');
const {
  widenOneOffAttemptsChecks,
  widenOneOffAttemptsWithinTransaction,
  objectsReferencingOneOffAttempts,
} = require('../lib/migrations/v84-oneoff-attempts-families');
const { ONEOFF_HARD_CAP_MS } = require('../lib/oneoff/constants');

const T0 = Date.parse('2026-11-15T00:00:00Z');
/** A log that swallows the one rebuild line (the tests that assert it capture their own). */
const SILENT_LOG = Object.freeze({ log: () => {} });

/** A ledger over a bare in-memory handle, with a clock the test moves. */
function ledgerAt(start = T0) {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = start;
  const ledger = createOneOffLedger({ db, now: () => clock });
  return { db, ledger, at: (ms) => { clock = ms; } };
}

function intentOf(ledger, extra = {}) {
  return ledger.intent({
    family: 'red_fixer',
    workKind: 'fix_request',
    workKeys: ['req-aaa', 'req-bbb'],
    landingRoot: '/tmp/git-common/landing',
    repoRoot: '/tmp/repo',
    ...extra,
  });
}

test('intent seeds the rev-2 row: progress_at = created_at, kind spawn, spawner by family, work_label', () => {
  const { db, ledger } = ledgerAt();
  try {
    const { id } = intentOf(ledger, { workLabel: 'Fixing red on main @ 1a2b3c4d5e6f' });
    const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
    assert.match(id, /^oo_[0-9a-f]{16}$/, 'the id is oo_ + 16 lowercase hex');
    assert.equal(row.state, 'spawning', 'the row is written spawning');
    assert.equal(row.family, 'red_fixer');
    assert.equal(row.work_kind, 'fix_request');
    assert.deepStrictEqual(JSON.parse(row.work_keys), ['req-aaa', 'req-bbb']);
    assert.equal(row.landing_root, '/tmp/git-common/landing');
    assert.equal(row.repo_root, '/tmp/repo');
    assert.equal(row.base_ref, 'main');
    assert.equal(row.spawner, 'merge_queue', 'red_fixer hangs under the merge queue');
    assert.equal(row.work_label, 'Fixing red on main @ 1a2b3c4d5e6f');
    assert.equal(row.progress_kind, 'spawn', 'the spawn itself is the first progress evidence');
    assert.equal(row.progress_at, T0);
    assert.equal(row.created_at, T0);
    assert.equal(row.hard_cap_at, T0 + ONEOFF_HARD_CAP_MS, 'the hard cap is the backstop default');
    assert.equal(row.ctm_session_id, null, 'no session while spawning');
    assert.equal(row.terminal_state, '');
    assert.equal(row.reason, '');
  } finally {
    db.close();
  }
});

test('intent honours an explicit hardCapMs and the fleet family spawner', () => {
  const { db, ledger } = ledgerAt();
  try {
    const { id } = intentOf(ledger, { family: 'fleet_resolver', workKind: 'sync_job', workKeys: ['a..b'], hardCapMs: 60_000 });
    const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
    assert.equal(row.spawner, 'fleet_sync');
    assert.equal(row.hard_cap_at, T0 + 60_000);
  } finally {
    db.close();
  }
});

test('bind moves spawning -> running with the session identity; a second bind is oneoff_not_spawning', () => {
  const { db, ledger } = ledgerAt();
  try {
    const { id } = intentOf(ledger);
    ledger.bind(id, { ctmSessionId: 'sess-oneoff-1', worktreePath: '/tmp/wt/fix-red-aaa-a1', branch: 'fix/red-aaa-a1' });
    const row = ledger.bySession('sess-oneoff-1');
    assert.equal(row.id, id, 'bySession reads the attempt the session belongs to');
    assert.equal(row.state, 'running');
    assert.equal(row.worktree_path, '/tmp/wt/fix-red-aaa-a1');
    assert.equal(row.branch, 'fix/red-aaa-a1');
    assert.deepStrictEqual(row.workKeys, ['req-aaa', 'req-bbb'], 'work_keys is decoded alongside the raw TEXT');
    assert.throws(() => ledger.bind(id, { ctmSessionId: 'sess-oneoff-2' }), (error) => error.code === 'oneoff_not_spawning');
  } finally {
    db.close();
  }
});

test('end() with an empty (or whitespace) reason throws oneoff_reason_required', () => {
  const { db, ledger } = ledgerAt();
  try {
    const { id } = intentOf(ledger);
    for (const reason of ['', '   ', undefined, null]) {
      assert.throws(() => ledger.end(id, { state: 'dropped', reason }), (error) => error.code === 'oneoff_reason_required');
    }
    assert.equal(db.prepare('SELECT state FROM oneoff_attempts WHERE id=?').get(id).state, 'spawning', 'the refused end wrote nothing');
  } finally {
    db.close();
  }
});

test('end() is terminal, requires a terminal state, and a same-state repeat is a no-op', () => {
  const { db, ledger } = ledgerAt();
  try {
    const { id } = intentOf(ledger);
    assert.throws(() => ledger.end(id, { state: 'running', reason: 'nope' }), (error) => error.code === 'oneoff_state_invalid');
    ledger.bind(id, { ctmSessionId: 'sess-oneoff-3' });
    ledger.end(id, { state: 'dropped', reason: 'spawn_failed:workspace_failed' });
    const ended = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
    assert.equal(ended.state, 'dropped');
    assert.equal(ended.terminal_state, 'dropped');
    assert.equal(ended.reason, 'spawn_failed:workspace_failed');
    assert.equal(ended.ended_at, T0);
    ledger.end(id, { state: 'dropped', reason: 'spawn_failed:workspace_failed' }); // idempotent repeat
    assert.throws(() => ledger.end(id, { state: 'landed', reason: 'late' }), (error) => error.code === 'oneoff_transition_invalid');
    const text = 'x'.repeat(900);
    const second = intentOf(ledger).id;
    ledger.end(second, { state: 'escalated', reason: text });
    assert.equal(db.prepare('SELECT reason FROM oneoff_attempts WHERE id=?').get(second).reason.length, 500, 'reasons are bounded');
  } finally {
    db.close();
  }
});

test('a reaped row never goes back — bind and a second end are refused', () => {
  const { db, ledger } = ledgerAt();
  try {
    const { id } = intentOf(ledger);
    ledger.bind(id, { ctmSessionId: 'sess-oneoff-4', worktreePath: '/tmp/wt/x', branch: 'fix/red-x-a1' });
    ledger.beginEnd(id, { why: 'request_closed' });
    assert.equal(ledger.bySession('sess-oneoff-4').state, 'ending');
    ledger.beginEnd(id, { why: 'request_closed' }); // idempotent
    ledger.end(id, { state: 'superseded', reason: 'work item closed', landJobId: '' });
    ledger.markReaped(id, { session: true, worktree: true, branch: true, archiveRef: false });
    const row = db.prepare('SELECT * FROM oneoff_attempts WHERE id=?').get(id);
    assert.equal(row.state, 'reaped');
    assert.equal(row.terminal_state, 'superseded', 'the terminal state survives the reap');
    assert.deepStrictEqual(JSON.parse(row.released_json), { session: true, worktree: true, branch: true, archiveRef: false });
    assert.equal(row.reaped_at, T0);
    assert.throws(() => ledger.bind(id, { ctmSessionId: 'nope' }), (error) => error.code === 'oneoff_not_spawning');
    assert.throws(() => ledger.beginEnd(id, {}), (error) => error.code === 'oneoff_transition_invalid');
    assert.throws(() => ledger.end(id, { state: 'dropped', reason: 'again' }), (error) => error.code === 'oneoff_transition_invalid');
    assert.throws(() => ledger.markReaped(id, {}), (error) => error.code === 'oneoff_transition_invalid', 'only a terminal row is reaped');
  } finally {
    db.close();
  }
});

test('noteProgress is monotonic and setLadder stores the episode record', () => {
  const { db, ledger, at } = ledgerAt();
  try {
    const { id } = intentOf(ledger);
    ledger.bind(id, { ctmSessionId: 'sess-oneoff-5' });
    at(T0 + 5_000);
    ledger.noteProgress(id, { at: T0 + 5_000, kind: 'commit', branchTip: 'b'.repeat(40) });
    let row = ledger.bySession('sess-oneoff-5');
    assert.equal(row.progress_at, T0 + 5_000);
    assert.equal(row.progress_kind, 'commit');
    // An OLDER stamp (evidence the reaper read late) never moves the clock back and never relabels the
    // newest evidence — but the tip it saw is still recorded, because that is what the next tick diffs.
    ledger.noteProgress(id, { at: T0 + 3_000, kind: 'tool', branchTip: 'a'.repeat(40) });
    row = ledger.bySession('sess-oneoff-5');
    assert.equal(row.progress_at, T0 + 5_000, 'progress_at never moves backwards');
    assert.equal(row.progress_kind, 'commit', 'an older stamp does not relabel the newest evidence');
    assert.equal(row.branch_tip, 'a'.repeat(40), 'branch_tip is recorded even from an older call');
    at(T0 + 9_000);
    ledger.noteProgress(id, { at: T0 + 9_000, kind: 'edit' });
    row = ledger.bySession('sess-oneoff-5');
    assert.equal(row.progress_at, T0 + 9_000);
    assert.equal(row.progress_kind, 'edit');
    assert.equal(row.branch_tip, 'a'.repeat(40), 'a call with no tip leaves the last one in place');
    ledger.setLadder(id, { episodeStartedAt: T0 + 9_000, rungs: [{ rung: 'idle_nudge', at: T0 + 9_000, result: 'sent' }] });
    assert.equal(JSON.parse(db.prepare('SELECT ladder_json FROM oneoff_attempts WHERE id=?').get(id).ladder_json).rungs.length, 1);
  } finally {
    db.close();
  }
});

test('open() lists the live rows; terminalUnreaped() honours the grace window', () => {
  const db = new Database(':memory:');
  ensureOneOffAttempts(db);
  let clock = T0;
  const ledger = createOneOffLedger({ db, now: () => clock });
  try {
    const live = intentOf(ledger).id;
    const ending = intentOf(ledger).id;
    ledger.bind(ending, { ctmSessionId: 'sess-oneoff-6' });
    ledger.beginEnd(ending, { why: 'closed' });
    const done = intentOf(ledger).id;
    ledger.bind(done, { ctmSessionId: 'sess-oneoff-7' });
    clock = T0 + 1_000;
    ledger.end(done, { state: 'landed', reason: 'landed by job' });

    assert.deepStrictEqual(ledger.open().map((row) => row.id).sort(), [live, ending].sort(), 'the default open set is the live states');
    assert.deepStrictEqual(ledger.open({ states: ['spawning'] }).map((row) => row.id), [live]);
    assert.deepStrictEqual(ledger.terminalUnreaped({ olderThanMs: 0 }).map((row) => row.id), [done]);
    assert.deepStrictEqual(ledger.terminalUnreaped({ olderThanMs: 60_000 }), [], 'inside the grace window nothing is due yet');
    clock = T0 + 120_000;
    assert.deepStrictEqual(ledger.terminalUnreaped({ olderThanMs: 60_000 }).map((row) => row.id), [done]);
    assert.equal(ledger.bySession('sess-never-existed'), null);
  } finally {
    db.close();
  }
});

test('a mutator on an unknown id is oneoff_not_found, never a silent write', () => {
  const { db, ledger } = ledgerAt();
  try {
    for (const call of [
      () => ledger.bind('oo_0000000000000000', { ctmSessionId: 'x' }),
      () => ledger.beginEnd('oo_0000000000000000', {}),
      () => ledger.end('oo_0000000000000000', { state: 'dropped', reason: 'x' }),
      () => ledger.markReaped('oo_0000000000000000', {}),
      () => ledger.noteProgress('oo_0000000000000000', {}),
      () => ledger.setLadder('oo_0000000000000000', {}),
    ]) {
      assert.throws(call, (error) => error.code === 'oneoff_not_found', String(call));
    }
  } finally {
    db.close();
  }
});

// ==================================================================================================
// v84: widening the `oneoff_attempts`
// family/work_kind CHECKs IN PLACE for the self_restart_debugger family, keeping every existing row.
// ==================================================================================================

// The EXACT pre-change v71 DDL (git HEAD's lib/migrations/v71-oneoff-attempts.js), pasted here as the
// fixture: a database that already spawned a one-off holds this narrow table.
const NARROW_TABLE_DDL = `CREATE TABLE IF NOT EXISTS oneoff_attempts (
    id                TEXT PRIMARY KEY,
    family            TEXT NOT NULL CHECK (family IN ('red_fixer','fleet_resolver','adopted')),
    work_kind         TEXT NOT NULL CHECK (work_kind IN ('fix_request','sync_job','unknown')),
    work_keys         TEXT NOT NULL DEFAULT '[]',
    landing_root      TEXT NOT NULL DEFAULT '',
    repo_root         TEXT NOT NULL,
    owner_instance_id TEXT NOT NULL DEFAULT '',
    ctm_session_id    TEXT UNIQUE,
    worktree_path     TEXT NOT NULL DEFAULT '',
    branch            TEXT NOT NULL DEFAULT '',
    base_ref          TEXT NOT NULL DEFAULT 'main',
    state             TEXT NOT NULL CHECK (state IN ('spawning','running','ending','landed','superseded','dropped','escalated','reaped')),
    terminal_state    TEXT NOT NULL DEFAULT '',
    reason            TEXT NOT NULL DEFAULT '',
    land_job_id       TEXT NOT NULL DEFAULT '',
    archive_ref       TEXT NOT NULL DEFAULT '',
    created_at        INTEGER NOT NULL,
    hard_cap_at       INTEGER NOT NULL,
    progress_at       INTEGER NOT NULL,
    progress_kind     TEXT NOT NULL DEFAULT '',
    branch_tip        TEXT NOT NULL DEFAULT '',
    ladder_json       TEXT NOT NULL DEFAULT '{}',
    spawner           TEXT NOT NULL DEFAULT '' CHECK (spawner IN ('','merge_queue','fleet_sync')),
    work_label        TEXT NOT NULL DEFAULT '',
    ended_at          INTEGER,
    reaped_at         INTEGER,
    released_json     TEXT NOT NULL DEFAULT '{}'
  )`;

const NARROW_INDEX_DDL = 'CREATE INDEX IF NOT EXISTS oneoff_attempts_state ON oneoff_attempts(state)';

/** Insert one row exercising EVERY column (distinct values), returning the exact row as stored. */
function insertNarrowRow(db, overrides = {}) {
  const row = {
    id: `oo_${'0'.repeat(16)}`,
    family: 'red_fixer',
    work_kind: 'fix_request',
    work_keys: '["req-one"]',
    landing_root: '/tmp/landing-one',
    repo_root: '/tmp/repo-one',
    owner_instance_id: 'instance-one',
    ctm_session_id: 'sess-one',
    worktree_path: '/tmp/wt-one',
    branch: 'fix/red-one-a1',
    base_ref: 'main',
    state: 'spawning',
    terminal_state: '',
    reason: '',
    land_job_id: '',
    archive_ref: '',
    created_at: T0,
    hard_cap_at: T0 + ONEOFF_HARD_CAP_MS,
    progress_at: T0,
    progress_kind: 'spawn',
    branch_tip: '',
    ladder_json: '{}',
    spawner: 'merge_queue',
    work_label: 'one',
    ended_at: null,
    reaped_at: null,
    released_json: '{}',
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO oneoff_attempts (${columns.join(', ')}) VALUES (${columns.map((c) => `@${c}`).join(', ')})`).run(row);
  return row;
}

/** Three rows — red_fixer, fleet_resolver, adopted — every column distinct. */
function insertThreeNarrowRows(db) {
  return [
    insertNarrowRow(db, {}),
    insertNarrowRow(db, {
      id: `oo_${'1'.repeat(16)}`, family: 'fleet_resolver', work_kind: 'sync_job', work_keys: '["a..b"]',
      landing_root: '/tmp/landing-two', repo_root: '/tmp/repo-two', owner_instance_id: 'instance-two',
      ctm_session_id: 'sess-two', worktree_path: '/tmp/wt-two', branch: 'sync/origin-abc123',
      state: 'running', progress_at: T0 + 2, progress_kind: 'commit', branch_tip: 'b'.repeat(40),
      spawner: 'fleet_sync', work_label: 'two', created_at: T0 + 2, hard_cap_at: T0 + 2 + ONEOFF_HARD_CAP_MS,
      ended_at: null,
    }),
    insertNarrowRow(db, {
      id: `oo_${'2'.repeat(16)}`, family: 'adopted', work_kind: 'unknown', work_keys: '[]',
      landing_root: '/tmp/landing-three', repo_root: '/tmp/repo-three', owner_instance_id: 'instance-three',
      ctm_session_id: 'sess-three', worktree_path: '/tmp/wt-three', branch: 'fix/aaa111',
      state: 'ending', terminal_state: '', reason: 'request_closed', progress_at: T0 + 4,
      spawner: '', work_label: 'three', created_at: T0 + 4, hard_cap_at: T0 + 4 + ONEOFF_HARD_CAP_MS,
      ended_at: T0 + 5, reaped_at: T0 + 6, released_json: '{"session":true}',
    }),
  ];
}

/** A scratch file db path (a real file, so two handles can share it), removed by the caller. */
function withTempDbPath(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oneoff-widen-'));
  try {
    return fn(path.join(dir, 'core.db'), dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('ensureOneOffAttempts widens a v71-NARROW table in place, keeping every row', () => {
  const db = new Database(':memory:');
  try {
    db.exec(NARROW_TABLE_DDL);
    db.exec(NARROW_INDEX_DDL);
    insertThreeNarrowRows(db);
    const before = db.prepare('SELECT * FROM oneoff_attempts ORDER BY id').all();

    ensureOneOffAttempts(db, SILENT_LOG);

    const after = db.prepare('SELECT * FROM oneoff_attempts ORDER BY id').all();
    assert.deepStrictEqual(after, before, 'every existing row is byte-for-byte intact');
    assert.ok(
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql.includes("'self_restart_debugger'"),
      'the family CHECK now admits self_restart_debugger',
    );
    assert.ok(
      db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='oneoff_attempts_state'").get(),
      'the v71 state index exists after the rebuild',
    );
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE name='oneoff_attempts__widen'").get(), undefined,
      'the scratch table is gone',
    );
    assert.doesNotThrow(() => {
      db.prepare(`INSERT INTO oneoff_attempts
        (id, family, work_kind, repo_root, state, created_at, hard_cap_at, progress_at)
        VALUES (?, 'self_restart_debugger', 'self_restart_incident', '/tmp/repo-four', 'spawning', ?, ?, ?)`)
        .run(`oo_${'3'.repeat(16)}`, T0, T0, T0);
    }, 'an insert with the debugger family/work_kind now succeeds');
  } finally {
    db.close();
  }
});

test('the row COUNT and the set of ids are preserved exactly across the rebuild', () => {
  const db = new Database(':memory:');
  try {
    db.exec(NARROW_TABLE_DDL);
    db.exec(NARROW_INDEX_DDL);
    const inserted = insertThreeNarrowRows(db);
    const beforeIds = db.prepare('SELECT id FROM oneoff_attempts ORDER BY id').all().map((r) => r.id);
    assert.equal(beforeIds.length, 3);

    ensureOneOffAttempts(db, SILENT_LOG);

    const afterIds = db.prepare('SELECT id FROM oneoff_attempts ORDER BY id').all().map((r) => r.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n, 3, 'the count is preserved');
    assert.deepStrictEqual(afterIds, beforeIds, 'the set of ids is preserved');
    assert.deepStrictEqual(afterIds, inserted.map((row) => row.id).sort(), 'ids match what was inserted');
  } finally {
    db.close();
  }
});

test('a second ensure on a FRESH handle is a no-op — sql unchanged, no scratch table, no log', () => {
  withTempDbPath((dbPath) => {
    const first = new Database(dbPath);
    let firstLogs = [];
    try {
      first.exec(NARROW_TABLE_DDL);
      first.exec(NARROW_INDEX_DDL);
      insertThreeNarrowRows(first);
      ensureOneOffAttempts(first, { log: { log: (line) => firstLogs.push(line) } });
      const widenedSql = first.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;
      assert.equal(firstLogs.length, 1, 'the first ensure logs the one rebuild line');

      const second = new Database(dbPath);
      let secondLogs = [];
      try {
        ensureOneOffAttempts(second, { log: { log: (line) => secondLogs.push(line) } });
        const sqlAfter = second.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;
        assert.equal(sqlAfter, widenedSql, 'sqlite_master.sql is unchanged by the second ensure');
        assert.equal(
          second.prepare("SELECT name FROM sqlite_master WHERE name='oneoff_attempts__widen'").get(), undefined,
          'no scratch table exists',
        );
        assert.equal(secondLogs.length, 0, 'the second ensure writes nothing and logs nothing');
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });
});

test('a fresh database gets the widened CHECKs directly from v71', () => {
  const db = new Database(':memory:');
  try {
    ensureOneOffAttempts(db, SILENT_LOG);
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;
    assert.ok(sql.includes("'self_restart_debugger'"), 'the family CHECK is widened on a fresh db');
    assert.ok(sql.includes("'self_restart_incident'"), 'the work_kind CHECK is widened on a fresh db');
    assert.doesNotThrow(() => {
      db.prepare(`INSERT INTO oneoff_attempts
        (id, family, work_kind, repo_root, state, created_at, hard_cap_at, progress_at)
        VALUES (?, 'self_restart_debugger', 'self_restart_incident', '/tmp/repo', 'spawning', ?, ?, ?)`)
        .run(`oo_${'3'.repeat(16)}`, T0, T0, T0);
    });
  } finally {
    db.close();
  }
});

test('an unknown family is still refused by the (widened) CHECK', () => {
  const db = new Database(':memory:');
  try {
    ensureOneOffAttempts(db, SILENT_LOG);
    assert.throws(
      () => db.prepare(`INSERT INTO oneoff_attempts
        (id, family, work_kind, repo_root, state, created_at, hard_cap_at, progress_at)
        VALUES (?, 'nope', 'unknown', '/tmp/repo', 'spawning', ?, ?, ?)`)
        .run(`oo_${'9'.repeat(16)}`, T0, T0, T0),
      (error) => /CHECK constraint failed/.test(error.message),
      'an unknown family is still refused (the CHECK was widened, not removed)',
    );
  } finally {
    db.close();
  }
});

test('two handles on one narrow file — the widening happens once, exactly one log line', () => {
  withTempDbPath((dbPath) => {
    const a = new Database(dbPath);
    const b = new Database(dbPath);
    try {
      a.exec(NARROW_TABLE_DDL);
      a.exec(NARROW_INDEX_DDL);
      insertThreeNarrowRows(a);
      const narrowSql = a.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;

      const logs = [];
      const log = { log: { log: (line) => logs.push(line) } };

      // A wins the race: it rebuilds and commits.
      ensureOneOffAttempts(a, log);
      // B opened while the table was narrow; its ensure runs right after A committed.
      ensureOneOffAttempts(b, log);
      // Even reaching the in-transaction branch with a stale fast path is a no-op —
      // the re-read inside BEGIN IMMEDIATE sees the widened table and COMMITs.
      const direct = widenOneOffAttemptsWithinTransaction(b, log);

      assert.equal(direct.changed, false, 'the in-transaction re-read is a no-op for the loser');
      assert.equal(logs.length, 1, 'exactly one oneoff-attempts.widened line');
      assert.match(logs[0], /^oneoff-attempts\.widened \{before:3, after:3\}$/);
      const finalSql = b.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;
      assert.notEqual(finalSql, narrowSql, 'the schema is widened exactly once');
      assert.equal(b.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n, 3);
    } finally {
      b.close();
      a.close();
    }
  });
});

test('a rebuild that fails midway leaves the original table and its rows intact', () => {
  const db = new Database(':memory:');
  try {
    db.exec(NARROW_TABLE_DDL);
    db.exec(NARROW_INDEX_DDL);
    insertThreeNarrowRows(db);
    const beforeSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;
    const beforeRows = db.prepare('SELECT * FROM oneoff_attempts ORDER BY id').all();
    // Inject the failure: pre-create the scratch table so the rebuild's CREATE TABLE fails.
    db.exec('CREATE TABLE oneoff_attempts__widen (id TEXT)');

    assert.throws(
      () => ensureOneOffAttempts(db, SILENT_LOG),
      (error) => /oneoff_attempts__widen/.test(error.message),
      'the mid-rebuild failure surfaces',
    );

    assert.equal(
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql, beforeSql,
      'the original table DDL is untouched',
    );
    assert.deepStrictEqual(
      db.prepare('SELECT * FROM oneoff_attempts ORDER BY id').all(), beforeRows,
      'the original rows are intact',
    );
    assert.equal(db.inTransaction, false, 'no transaction is left open on failure');
  } finally {
    db.close();
  }
});

test('(schema shape): the real schema has no object referencing oneoff_attempts — the simple path', () => {
  const db = new Database(':memory:');
  try {
    ensureOneOffAttempts(db, SILENT_LOG);
    assert.deepStrictEqual(
      objectsReferencingOneOffAttempts(db), [],
      'the real schema has no table/trigger/view over oneoff_attempts, so the simple rebuild is the path taken',
    );
  } finally {
    db.close();
  }
});

test('a table referencing oneoff_attempts takes the foreign-key rebuild path', () => {
  const db = new Database(':memory:');
  try {
    db.exec(NARROW_TABLE_DDL);
    db.exec(NARROW_INDEX_DDL);
    insertNarrowRow(db);
    db.exec('CREATE TABLE child_refs (id INTEGER PRIMARY KEY, attempt_id TEXT REFERENCES oneoff_attempts(id))');
    db.prepare('INSERT INTO child_refs (id, attempt_id) VALUES (1, ?)').run(`oo_${'0'.repeat(16)}`);
    const response = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql;
    const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n;

    const references = objectsReferencingOneOffAttempts(db);
    assert.deepStrictEqual(references, [{ type: 'table', name: 'child_refs' }]);
    const logs = [];
    const result = widenOneOffAttemptsChecks(db, { log: { log: (line) => logs.push(line) } });

    assert.deepStrictEqual(result.referencedBy, ['table:child_refs']);
    assert.equal(result.changed, true);
    assert.equal(logs.length, 1);
    assert.notEqual(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='oneoff_attempts'").get().sql, response);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM oneoff_attempts').get().n, beforeCount, 'rows kept');
    assert.deepStrictEqual(db.prepare('SELECT * FROM child_refs').all(), [{ id: 1, attempt_id: `oo_${'0'.repeat(16)}` }]);
    assert.equal(Number(db.pragma('foreign_keys', { simple: true })), 1, 'foreign_keys is restored');
    assert.deepStrictEqual(db.pragma('foreign_key_check'), [], 'no FK violations remain');
  } finally {
    db.close();
  }
});
