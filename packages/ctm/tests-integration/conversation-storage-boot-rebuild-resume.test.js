'use strict';

// The boot migration's `rebuild_memda` branch is RESUMABLE (a journaled slice cursor) and VERIFIES
// ONCE (the rebuild's own verify phase is the run's verdict; the boot-side :shadow no longer
// repeats the comparison).
//
//   A fault injected after N slices, then a re-run resumes from the persisted cursor
//          (projecting fewer rows than a fresh run) and ends byte-equal.
//   A re-run that rebuilds performs exactly one CTM<->Memda comparison.
//   One `rebuild_memda_slice` line per slice.
//
// The legacy CTM/Memda fixture is the same shape tests-integration/conversation-storage-auto-migration.test.js
// builds. It is rebuilt here rather than shared because that file is FROZEN at its line ceiling
// (lint/file-size-freeze.json), so these new cases cannot live in it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  runAutomaticConversationMigration,
  readAutomaticConversationMigrationStatus,
  CONVERSATION_PROVENANCE_LADDER_VERSION,
} = require('../bin/conversation-storage-auto-migration-lib');
const migration = require('../../../tools/conversation-storage-v2-migration');

const SLICE_LINE = /^\[conversation-migration\] rebuild_memda_slice phase=(?:project|digest|prune|verify) batches=\d+ ms=\d+$/;
// 5 projectable rows + 1 non-projectable, so `batchLimit: 2` needs several project pages -- and
// therefore several slices -- without any real sleep.
const PROJECTABLE_ROWS = 5;

function buildLegacyDatabases(root) {
  const ctmDir = path.join(root, 'ctm');
  const memdaDir = path.join(root, 'memda');
  const ctmPath = path.join(ctmDir, 'task-manager.db');
  const memdaPath = path.join(memdaDir, 'memda-brain.db');
  fs.mkdirSync(ctmDir, { recursive: true });
  fs.mkdirSync(memdaDir, { recursive: true });

  const ctm = new Database(ctmPath);
  ctm.pragma('journal_mode = WAL');
  // A real legacy CTM database has been through db.js's ladder; the service defers without this
  // (the boot-order gate in the migration lib).
  ctm.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);');
  ctm.prepare('INSERT INTO settings (key,value) VALUES (?,?)')
    .run('schema_version', String(CONVERSATION_PROVENANCE_LADDER_VERSION));
  ctm.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  );`);
  const insert = ctm.prepare('INSERT INTO session_message_rows VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (let index = 0; index < PROJECTABLE_ROWS; index += 1) {
    // Even rows are the human's prompts, odd rows assistant finals: both projectable kinds.
    const isPrompt = index % 2 === 0;
    insert.run(
      index + 1, 'rebuild-session', isPrompt ? 'user' : 'assistant', `projectable ${index}`,
      `2026-11-16T00:00:0${index}Z`,
      isPrompt ? '{}' : '{"kind":"assistant_final"}',
      '/tmp/.claude/session.jsonl', index, `rebuild-${index}`,
      String(index + 1).padStart(4, '0'),
    );
  }
  insert.run(
    PROJECTABLE_ROWS + 1, 'rebuild-session', 'assistant', 'REBUILD_TOOL_CANARY', '2026-11-16T00:00:09Z',
    '{"kind":"tool_result"}', '/tmp/.claude/session.jsonl', PROJECTABLE_ROWS, 'rebuild-tool', '0009',
  );
  ctm.pragma('wal_checkpoint(TRUNCATE)');
  ctm.close();

  const memda = new Database(memdaPath);
  memda.pragma('journal_mode = WAL');
  memda.exec(`
    CREATE TABLE chat_messages (id TEXT PRIMARY KEY,role TEXT,content TEXT,session_id TEXT,model_id TEXT,created_at TEXT,attachments TEXT);
    CREATE TABLE chat_message_parts (id TEXT PRIMARY KEY,part_type TEXT,tool_name TEXT,status TEXT,title TEXT,summary TEXT,content TEXT,data_json TEXT,model_projection TEXT);
  `);
  memda.prepare('INSERT INTO chat_messages VALUES (?,?,?,?,?,?,?)')
    .run('rebuild-w1', 'user', 'Memda legacy prompt', 'rebuild-ws', null, '2026-11-16T00:00:00Z', null);
  memda.prepare('INSERT INTO chat_message_parts VALUES (?,?,?,?,?,?,?,?,?)')
    .run('rebuild-p1', 'tool_result', 'REBUILD_LEGACY_TOOL', 'done', 'tool', 'summary', null, '{}', null);
  memda.pragma('wal_checkpoint(TRUNCATE)');
  memda.close();

  return { ctmPath, memdaPath };
}

function migrationOptions(root, extras = {}) {
  return {
    ctmDbPath: path.join(root, 'ctm', 'task-manager.db'),
    memdaDbPath: path.join(root, 'memda', 'memda-brain.db'),
    controlDir: path.join(root, 'control'),
    backupDir: path.join(root, 'backups'),
    ...extras,
  };
}

// Everything the fixture writes to stderr during `body`, in order.
function collectStderr(body) {
  const lines = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { lines.push(...String(chunk).split('\n')); return true; };
  try { body(); } finally { process.stderr.write = original; }
  return lines.filter((line) => line.includes('rebuild_memda_slice'));
}

// Every `rebuildMemdaFromCtm` call the boot path makes, with the cursor it was handed and the slice
// result it returned -- the resume evidence, without reading the journal's internals.
function recordRebuildSlices(body) {
  const calls = [];
  const original = migration.rebuildMemdaFromCtm;
  migration.rebuildMemdaFromCtm = (ctmDb, memdaDb, options = {}) => {
    const result = original(ctmDb, memdaDb, options);
    calls.push({ cursor: options.cursor || null, result });
    return result;
  };
  try { body(); } finally { migration.rebuildMemdaFromCtm = original; }
  return calls;
}

const projectRows = (calls) => calls
  .filter((call) => (call.cursor?.phase || 'project') === 'project')
  .reduce((total, call) => total + Number(call.result.sourceCount || 0), 0);

// `SELECT *` would carry projection_id (an insert-order artifact); these are the row's logical
// columns, sorted by key, so the comparison is about content and placement, not rowids.
function dumpMemdaProjection(memdaPath) {
  const db = new Database(memdaPath, { readonly: true, fileMustExist: true });
  try {
    return {
      projection: db.prepare(`SELECT stable_key,session_id,turn_id,kind,text,content_hash,provider,
          model,created_at_ms,position_key,visible,content_version,updated_at_ms
        FROM conversation_projection_v2 ORDER BY stable_key`).all(),
      origins: db.prepare('SELECT stable_key,origin FROM conversation_projection_origins_v2 ORDER BY stable_key').all(),
    };
  } finally { db.close(); }
}

test('a death mid-rebuild resumes from the journaled cursor and ends equal to a fresh run', (t) => {
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-rebuild-fresh-'));
  const resumeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-rebuild-resume-'));
  t.after(() => fs.rmSync(freshRoot, { recursive: true, force: true }));
  t.after(() => fs.rmSync(resumeRoot, { recursive: true, force: true }));
  const fresh = buildLegacyDatabases(freshRoot);
  const resumed = buildLegacyDatabases(resumeRoot);
  // `rebuildSliceMs: 0` is one page per call: the only deterministic way to reach a mid-rebuild
  // death without a real sleep. `batchLimit: 2` keeps the project phase multi-page.
  const base = { batchLimit: 2, rebuildSliceMs: 0 };

  // --- the uninterrupted reference run ---------------------------------------
  let freshLines = [];
  const freshCalls = recordRebuildSlices(() => {
    freshLines = collectStderr(() => {
      const result = runAutomaticConversationMigration(migrationOptions(freshRoot, base));
      assert.equal(result.state, 'complete');
      assert.equal(result.skipped, undefined);
      assert.equal(result.databases.memda.rebuild.sourceCount, PROJECTABLE_ROWS);
    });
  });
  assert.ok(freshCalls.length > 1, 'the fixture must need more than one slice');
  assert.ok(projectRows(freshCalls) === PROJECTABLE_ROWS,
    `every projectable row is projected exactly once, got ${projectRows(freshCalls)}`);
  // Exactly one line per slice, in the documented format; the last slice is the verify.
  assert.equal(freshLines.length, freshCalls.length);
  for (const line of freshLines) assert.match(line, SLICE_LINE);
  assert.match(freshLines.at(-1), /phase=verify batches=\d+ ms=\d+$/);
  const freshDump = dumpMemdaProjection(fresh.memdaPath);

  // --- run 2: die after two slices -------------------------------------------
  const faulted = migrationOptions(resumeRoot, { ...base, faultAfterRebuildSlices: 2 });
  let faultLines = [];
  const faultCalls = recordRebuildSlices(() => {
    faultLines = collectStderr(() => {
      assert.throws(() => runAutomaticConversationMigration(faulted), /injected migration fault after rebuild slice/);
    });
  });
  assert.equal(faultCalls.length, 2);
  assert.equal(faultCalls.at(-1).result.done, false);
  assert.equal(faultLines.length, 2);
  for (const line of faultLines) assert.match(line, SLICE_LINE);
  const journal = readAutomaticConversationMigrationStatus(faulted);
  assert.equal(journal.state, 'failed');
  const persisted = journal.databases.memda.rebuildCursor;
  assert.deepEqual(persisted, { phase: 'project', afterKey: faultCalls.at(-1).result.cursor.afterKey },
    'the slice cursor is journaled next to the per-database cursors');
  const alreadyProjected = projectRows(faultCalls);
  assert.ok(alreadyProjected > 0);
  assert.ok(alreadyProjected < PROJECTABLE_ROWS, 'the fault must land mid-rebuild, not after it');

  // --- run 3: the resume -----------------------------------------------------
  let resumeLines = [];
  const resumeCalls = recordRebuildSlices(() => {
    resumeLines = collectStderr(() => {
      const result = runAutomaticConversationMigration(migrationOptions(resumeRoot, base));
      assert.equal(result.state, 'complete');
    });
  });
  assert.deepEqual(resumeCalls[0].cursor, persisted, 'the resumed run starts from the persisted cursor');
  assert.equal(projectRows(resumeCalls), PROJECTABLE_ROWS - alreadyProjected,
    'a resumed run projects only the rows the dead run had not reached');
  assert.ok(projectRows(resumeCalls) < projectRows(freshCalls), 'fewer projected rows than a fresh run');
  assert.equal(resumeLines.length, resumeCalls.length);
  for (const line of resumeLines) assert.match(line, SLICE_LINE);
  t.diagnostic(`slices fresh=${freshCalls.length} faulted=${faultCalls.length} resumed=${resumeCalls.length}`
    + ` | project rows fresh=${projectRows(freshCalls)} faulted=${alreadyProjected} resumed=${projectRows(resumeCalls)}`
    + ` | cursor=${JSON.stringify(persisted)}`);

  // ...and the two runs end on the same bytes.
  assert.deepEqual(dumpMemdaProjection(resumed.memdaPath), freshDump);
});

test('a re-run that rebuilds performs exactly one CTM<->Memda comparison', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-rebuild-one-compare-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctmPath, memdaPath } = buildLegacyDatabases(root);
  const options = migrationOptions(root, { batchLimit: 2 });

  assert.equal(runAutomaticConversationMigration(options).state, 'complete');

  // A RERUN_CLASS regression on BOTH stores, so the re-run plans ctm + memda and therefore runs the
  // rebuild branch (a memda-only pass would take the expand/compare path instead).
  const ctm = new Database(ctmPath);
  ctm.exec(`CREATE TABLE session_message_rows (
    id INTEGER PRIMARY KEY,ctm_session_id TEXT,role TEXT,text TEXT,timestamp TEXT,meta TEXT,
    source_path TEXT,message_index INTEGER,message_uuid TEXT,order_key TEXT
  );`);
  ctm.prepare(`INSERT INTO session_message_rows
    (ctm_session_id,message_index,role,text,meta) VALUES ('rebuild-rerun',0,'tool','unsafe tool payload','{"kind":"tool_result"}')`).run();
  ctm.close();
  const memda = new Database(memdaPath);
  memda.prepare('INSERT INTO chat_message_parts (id,part_type,content) VALUES (?,?,?)')
    .run('rebuild-rerun-tool', 'tool_result', 'REBUILD_RERUN_CANARY');
  memda.close();

  let comparisons = 0;
  const original = migration.shadowCtmToMemda;
  migration.shadowCtmToMemda = (...args) => { comparisons += 1; return original(...args); };
  t.after(() => { migration.shadowCtmToMemda = original; });
  let rebuiltCalls = 0;
  const originalRebuild = migration.rebuildMemdaFromCtm;
  migration.rebuildMemdaFromCtm = (...args) => { rebuiltCalls += 1; return originalRebuild(...args); };
  t.after(() => { migration.rebuildMemdaFromCtm = originalRebuild; });

  const result = runAutomaticConversationMigration(options);

  assert.equal(result.state, 'complete');
  assert.deepEqual(result.restartPreflight.plannedDatabaseIds, ['ctm', 'memda']);
  assert.ok(rebuiltCalls > 0, 'the re-run took the rebuild branch');
  assert.equal(comparisons, 1,
    'the rebuild\'s own verify phase is the CTM<->Memda verdict; the boot-side :shadow no longer repeats it');
});
