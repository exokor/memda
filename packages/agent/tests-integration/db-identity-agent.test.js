'use strict';

// The AGENT half
// of the per-DB identity acceptance — `memda-brain.db` and `telemetry.db` each carry exactly one
// `memda_db_identity` row, a second boot is byte-identical, and a file that is lost and re-created
// keeps its `db_uuid` while its generation advances (the box-local ledger rule).
//
// The fixture brain is tests/helpers/temp-brain-db.js (`cloneDb`) — a byte copy of the migrated
// template, never the live data dir, no port, no sleep. telemetry.db is opened through the real
// production seam (`lib/telemetry-db.js`'s exported `_openTelemetryDb`) against a private temp path.
// Everything is asserted on the row the REAL boot wrote; nothing here re-implements the module.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const { _openTelemetryDb } = require('../lib/telemetry-db');
const { readDbIdentity, ensureDbIdentity, bumpDbGeneration, LEDGER_DIR } = require('@memda/shared/db-identity');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COLUMNS = 'db_uuid, box_uuid, db_name, generation, created_at_ms';

function rowsFor(db) {
  return db.prepare(`SELECT ${COLUMNS} FROM memda_db_identity ORDER BY created_at_ms ASC, rowid ASC`).all();
}

/**
 * The ONLY initDb() call in this file — every boot below goes through it. The
 * fixture's first boot is the shared temp-brain-db clone lifecycle (cloneDb); the second-boot
 * and recreate cases close the module and re-open the SAME path through here.
 * (tests-integration/brain-identity-fingerprint.test.js uses the same one-call-site shape.)
 */
function bootBrain(dbPath) {
  return brain.initDb(dbPath);
}

// The write-audit JSONL stream opens lazily on the first write and is torn down by brain.closeDb();
// an inline rmSync can unlink it before that stream drains, so dir removal waits for process exit
// (the sanctioned pattern of tests/agent-memory-claims.test.js).
const fixtureDirs = new Set();
process.once('exit', () => {
  for (const dir of fixtureDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a temp fixture dir */ }
  }
});

describe('agent per-DB identity', () => {
  let tmpDir = null;
  let brainPath = null;
  let db = null;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-identity-agent-'));
    fixtureDirs.add(tmpDir);
    brainPath = path.join(tmpDir, 'memda-brain.db');
    db = cloneDb(tmpDir, { name: 'memda-brain.db' });
  });

  after(() => {
    // closeDb() (not the raw handle .close()) so brain.js's own module state is reset — initDb()
    // short-circuits on `db && currentDbPath === dbPath`, so a raw close would hand a later test a
    // dead handle.
    try { brain.closeDb(true); } catch { /* expected: the fixture handle may already be closed */ }
  });

  it('a real brain init leaves exactly one identity row naming memda-brain.db', () => {
    const rows = rowsFor(db);
    assert.equal(rows.length, 1, 'memda-brain.db must carry exactly one identity row');
    const row = rows[0];
    assert.equal(row.db_name, 'memda-brain.db');
    assert.match(row.db_uuid, UUID_RE, 'db_uuid must be a crypto.randomUUID()');
    assert.equal(row.generation, 1);
    assert.ok(Number.isInteger(row.created_at_ms) && row.created_at_ms > 0, 'created_at_ms must be a real clock');
    // The box-local ledger remembers this db_name (one file per db_name) so a later recreate keeps
    // the uuid.
    const ledgerFile = path.join(tmpDir, LEDGER_DIR, 'memda-brain.db.json');
    assert.ok(fs.existsSync(ledgerFile), 'the box-local identity ledger entry must exist beside the brain DB');
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    assert.equal(ledger.db_uuid, row.db_uuid);
    assert.equal(ledger.generation, 1);
  });

  it('an opened telemetry.db leaves exactly one identity row naming telemetry.db', () => {
    const telemetryPath = path.join(tmpDir, 'telemetry.db');
    const tdb = _openTelemetryDb(telemetryPath, null);
    try {
      const rows = rowsFor(tdb);
      assert.equal(rows.length, 1, 'telemetry.db must carry exactly one identity row');
      assert.equal(rows[0].db_name, 'telemetry.db');
      assert.match(rows[0].db_uuid, UUID_RE);
      assert.equal(rows[0].generation, 1);
    } finally {
      try { tdb.close(); } catch { /* expected: fixture teardown */ }
    }
  });

  it('a second brain init over the same file leaves the row byte-identical', () => {
    const before = rowsFor(db)[0];
    brain.closeDb(true);
    db = bootBrain(brainPath);
    const after = rowsFor(db);
    assert.equal(after.length, 1);
    assert.deepEqual(after[0], before, 'every identity column must be unchanged on a second boot');
  });

  it("the '' box_uuid is filled ONCE and a non-empty value is never changed", () => {
    const row = readDbIdentity(db);
    // The agent writes '' (CTM owns machine_self.box_uuid); fill it through the module seam.
    if (row.box_uuid !== '') {
      // Already filled by an earlier call: normalise to '' so the one-time rule is what is proved.
      db.prepare('UPDATE memda_db_identity SET box_uuid = ? WHERE db_uuid = ?').run('', row.db_uuid);
    }
    const filled = ensureDbIdentity(db, { dbName: 'memda-brain.db', boxUuid: 'box-agent-fixture', dataDir: tmpDir });
    assert.equal(filled.boxUuid, 'box-agent-fixture');
    assert.equal(readDbIdentity(db).box_uuid, 'box-agent-fixture');
    // A later boot carrying a DIFFERENT box uuid must not rewrite the row.
    ensureDbIdentity(db, { dbName: 'memda-brain.db', boxUuid: 'box-agent-other', dataDir: tmpDir });
    assert.equal(readDbIdentity(db).box_uuid, 'box-agent-fixture', 'a non-empty box_uuid is never changed');
  });

  it('a re-created brain file keeps SAME db_uuid and advances the generation', () => {
    const original = readDbIdentity(db);
    brain.closeDb(true);
    fs.rmSync(brainPath, { force: true });
    // Removing the file but keeping the ledger is exactly the "recreate" case.
    db = bootBrain(brainPath);
    const recreated = readDbIdentity(db);
    assert.equal(recreated.db_uuid, original.db_uuid, 'a re-create is the same DB — the ledger keeps the uuid');
    assert.equal(recreated.generation, original.generation + 1, 'a re-create is a new generation');
  });

  it('bumpDbGeneration on a restored telemetry.db keeps db_uuid and increments once', () => {
    const telemetryPath = path.join(tmpDir, 'telemetry-bump.db');
    let tdb = _openTelemetryDb(telemetryPath, null);
    const before = rowsFor(tdb)[0];
    try { tdb.close(); } catch { /* expected: reopening the same file */ }
    tdb = _openTelemetryDb(telemetryPath, null);
    try {
      const next = bumpDbGeneration(tdb, { dbName: 'telemetry.db', dataDir: tmpDir });
      const after = rowsFor(tdb)[0];
      assert.equal(after.db_uuid, before.db_uuid);
      assert.equal(next, before.generation + 1);
      assert.equal(after.generation, before.generation + 1);
    } finally {
      try { tdb.close(); } catch { /* expected: fixture teardown */ }
    }
  });
});
