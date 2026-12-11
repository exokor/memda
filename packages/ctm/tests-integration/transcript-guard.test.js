'use strict';

// The archive worker's operations and the manifest schema.
// There is no pin or loss-scan operation any more: a Claude transcript is discovered from disk when it is
// archived, and nothing is copied or recorded before. Integration tier: real SQLite (a :memory: manifest and
// one migrated clone).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const manifest = require('../lib/transcript-manifest-store');
const archiver = require('../lib/transcript-archiver');
const { runTranscriptGuard } = require('../lib/transcript-archive-client');
const { withClonedDb } = require('../tests/helpers/temp-db');

const Database = loadSqliteDriver({ source: 'transcript-guard-test' });
const opened = [];

test.after(() => {
  for (const db of opened) db.close();
});

function makeStore() {
  const db = new Database(':memory:');
  opened.push(db);
  ensureSessionDurabilitySchema(db);
  db.exec('CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT)');
  return {
    db,
    store: {
      readRows: async (paths) => manifest.readRows(db, paths),
      ctmSessionIds: async (ids) => manifest.ctmSessionIds(db, ids),
      listByState: async (query) => manifest.listByState(db, query),
      rowsForUnit: async (unitId) => manifest.rowsForUnit(db, unitId),
      applyArchive: async (change) => manifest.applyArchiveRows(db, change),
    },
  };
}

test('the archive worker knows archive, digest and restore only: pin, scan and cycle are gone', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-guard-'));
  try {
    const { db, store } = makeStore();
    const projectsRoot = path.join(scratch, 'projects');
    fs.mkdirSync(path.join(projectsRoot, '-p'), { recursive: true });
    fs.writeFileSync(path.join(projectsRoot, '-p', '00000000-0000-4000-8000-000000000001.jsonl'), '{"n":1}\n');
    for (const op of ['pin', 'scan', 'cycle', 'bogus']) {
      await assert.rejects(runTranscriptGuard(op, { projectsRoot, dataDir: scratch, isPrimary: true }, { store }), { code: 'transcript_guard_op_invalid' }, op);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_archive_manifest').get().n, 0, 'nothing was recorded');
    assert.equal(fs.existsSync(path.join(scratch, 'transcript-pins')), false, 'nothing was linked');
    for (const name of ['pinUnit', 'scanForLoss', 'runGuardCycle', 'PIN_SUBDIR']) assert.equal(archiver[name], undefined, name);
    assert.equal(typeof require('../lib/transcript-guard-job').registerJob, 'undefined', 'the cycle job is gone');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('restoreUnit is real: a non-primary call restores nothing, an unknown unit is reported', async () => {
  const { db, store } = makeStore();
  store.rowsForUnit = async (unitId) => manifest.rowsForUnit(db, unitId);
  const skipped = await archiver.restoreUnit('u', { store, isPrimary: false });
  assert.equal(skipped.skipped, 'not_primary');
  store.restampIdentity = async () => ({});
  const unknown = await archiver.restoreUnit('u', { store, isPrimary: true });
  assert.deepEqual(unknown.failed, [{ path: 'u', code: 'no_manifest_rows' }]);
});

test('a trash manifest above the cap is refused before readFile/JSON.parse', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-guard-cap-'));
  try {
    const trashRoot = path.join(scratch, 'trash');
    const dir = path.join(trashRoot, '2026-01-01T00-00-00-000Z-deadbeef');
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, 'manifest.json');
    // A valid-JSON manifest padded past the cap: stat must refuse it before the whole read.
    fs.writeFileSync(manifestPath, Buffer.concat([
      Buffer.from('{"entries":[]}'),
      Buffer.alloc(archiver.TRASH_MANIFEST_MAX_BYTES),
    ]));
    const sizeBefore = fs.statSync(manifestPath).size;
    const stats = { errors: [] };
    await archiver._pruneTrash({ trashRoot, fsp: fs.promises, now: () => 0, stats }, dir);
    assert.deepEqual(stats.errors, [{ path: manifestPath, code: 'trash_manifest_too_large' }]);
    assert.equal(fs.statSync(manifestPath).size, sizeBefore, 'the oversized manifest is left untouched');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('a manifest under the cap is still read and pruned (the cap path does not shadow it)', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-guard-cap-ok-'));
  try {
    const trashRoot = path.join(scratch, 'trash');
    const dir = path.join(trashRoot, '2026-01-01T00-00-00-000Z-cafe');
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = path.join(dir, 'manifest.json');
    // One entry whose trashPath no longer holds a file: it is pruned and the manifest rewritten.
    fs.writeFileSync(manifestPath, JSON.stringify({ trashedAt: 'x', reason: 'r', entries: [{ trashPath: path.join(dir, 'gone') }] }));
    const stats = { errors: [] };
    await archiver._pruneTrash({ trashRoot, fsp: fs.promises, now: () => 0, stats }, dir);
    assert.deepEqual(stats.errors, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entries, []);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('migration v33: a ladder-migrated database has the three tables with the exact columns', async () => {
  await withClonedDb(async () => {
    const dbm = require('../db');
    const handle = dbm.dbFor('source_archive_manifest');
    const cols = (table) => handle.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    assert.deepEqual(cols('source_archive_manifest'), [
      'source_path', 'provider', 'member_kind', 'unit_id', 'ctm_session_id', 'state', 'size_bytes', 'sha256',
      'source_mtime_ms', 'source_dev', 'source_ino', 'pin_path', 'archive_path', 'archive_bytes', 'archive_sha256',
      'frames_json', 'trash_path', 'last_verified_at_ms', 'state_changed_at_ms', 'last_error']);
    assert.deepEqual(cols('session_resume_lineage'), [
      'agent_session_id', 'provider', 'source_ctm_session_id', 'source_agent_session_id', 'seed_path',
      'seed_bytes', 'seed_sha256', 'coverage_json', 'created_at_ms']);
    assert.deepEqual(cols('session_action_digest'), [
      'session_id', 'turn_id', 'source_path', 'source_size', 'started_at_ms', 'ended_at_ms', 'calls_total',
      'errors_total', 'output_bytes', 'digest_json', 'updated_at_ms']);
    // v36 conversation projection deletes follow the v35 worker metadata migration.
    assert.equal(Number(dbm.getDb().prepare("SELECT value FROM settings WHERE key = 'schema_version'").get().value), dbm._getMigrationLadderInfo().targetVersion);
  });
});
