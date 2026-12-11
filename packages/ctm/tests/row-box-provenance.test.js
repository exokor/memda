'use strict';

// The provenance resolver's acceptance tests on a fixture copied from TODAY'S SHAPES.
//
// All values are SYNTHETIC (owner privacy ruling): fake uuids `aaaaaaaa-…`, instance ids like
// `ctm-test-workbox-v2`, session ids like `test-session-1`, titles `Test session one`, `example.com`.
// No real session titles, ids, box ids, hostnames, emails or paths appear here.
//
// Fixture: the coordinator's core.db holds session rows whose origin says the COORDINATOR
// (`ctm-test-coord-v2`) but which really ran on a work box; `pool_box_ids` maps two laptop ids and
// two work-box ids to one box each; a FALSE cross-host `instance_lineage` edge (a work box's prior
// id → the coordinator's prior id, cross_host=1) is present; the work box's replica core.db holds
// those session ids as its own LOCAL rows; conversation_item_clock and brain_row_clock carry rows per
// origin.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const resolver = require('../lib/row-box-provenance');

const BOX_WORK = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOX_LAPTOP = 'aaaaaaaa-0000-4000-8000-000000000002';
const BOX_COORD = 'aaaaaaaa-0000-4000-8000-000000000003';

const ID = {
  workV1: 'ctm-test-workbox-v1',
  workV2: 'ctm-test-workbox-v2',
  laptopV1: 'ctm-test-laptop-v1',
  laptopV2: 'ctm-test-laptop-v2',
  coordV2: 'ctm-test-coord-v2',
  coordV1: 'ctm-test-coord-v1',
  unknown: 'ctm-test-unknown-v9',
};

// --- fixture -------------------------------------------------------------------------------------

const CORE_DDL = `
  CREATE TABLE machine_self (id INTEGER PRIMARY KEY, box_uuid TEXT NOT NULL DEFAULT '');
  CREATE TABLE pool_box_ids (
    instance_id TEXT PRIMARY KEY, box_uuid TEXT NOT NULL,
    source TEXT NOT NULL, proven_at_ms INTEGER NOT NULL);
  CREATE TABLE instance_lineage (
    prior_instance_id TEXT, successor_instance_id TEXT, cross_host INTEGER);
  CREATE TABLE ctm_sessions (
    id TEXT PRIMARY KEY,
    origin_instance_id TEXT DEFAULT '',
    execution_host_instance_id TEXT DEFAULT '',
    sync_status TEXT DEFAULT 'local_only');
`;
const TASK_DDL = `
  CREATE TABLE conversation_item_clock (
    stable_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, origin_instance_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
`;
const BRAIN_DDL = `
  CREATE TABLE brain_row_clock (
    table_name TEXT NOT NULL, row_id TEXT NOT NULL, updated_at TEXT NOT NULL,
    origin_instance_id TEXT NOT NULL DEFAULT '', PRIMARY KEY (table_name, row_id));
`;
const REPLICA_DDL = `
  CREATE TABLE ctm_sessions (
    id TEXT PRIMARY KEY, origin_instance_id TEXT DEFAULT '',
    execution_host_instance_id TEXT DEFAULT '', sync_status TEXT DEFAULT 'local_only');
`;

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-prov-'));
  const corePath = path.join(root, 'core.db');
  const taskPath = path.join(root, 'task-manager.db');
  const brainPath = path.join(root, 'memda-brain.db');

  const core = new Database(corePath);
  core.exec(CORE_DDL);
  const pool = core.prepare('INSERT INTO pool_box_ids (instance_id, box_uuid, source, proven_at_ms) VALUES (?, ?, ?, ?)');
  pool.run(ID.workV1, BOX_WORK, 'declared', 1);
  pool.run(ID.workV2, BOX_WORK, 'declared', 1);
  pool.run(ID.laptopV1, BOX_LAPTOP, 'declared', 1);
  pool.run(ID.laptopV2, BOX_LAPTOP, 'alias_proof', 1);
  pool.run(ID.coordV2, BOX_COORD, 'declared', 1);
  // The false cross-host edge: walking it would map a work box id to the coordinator's box.
  // resolveBoxUuid never consults instance_lineage, so this row must change nothing.
  core.prepare('INSERT INTO instance_lineage (prior_instance_id, successor_instance_id, cross_host) VALUES (?, ?, 1)')
    .run(ID.workV1, ID.coordV1);

  const sess = core.prepare('INSERT INTO ctm_sessions (id, origin_instance_id, execution_host_instance_id, sync_status) VALUES (?, ?, ?, ?)');
  // Really the work box, mislabelled as the coordinator.
  sess.run('test-session-1', ID.coordV2, ID.coordV2, 'synced');
  sess.run('test-session-2', ID.coordV2, ID.coordV2, 'synced');
  // The laptop's two ids.
  sess.run('test-session-3', ID.laptopV1, ID.laptopV1, 'synced');
  sess.run('test-session-4', ID.laptopV2, ID.laptopV2, 'synced');
  // Rule 2 → the work box (a plain work-box row; lineage would send it to the coordinator).
  sess.run('test-session-work-old', ID.workV1, ID.workV1, 'synced');
  // Rule 3 → unknown id.
  sess.run('test-session-unknown', ID.unknown, ID.unknown, 'synced');
  core.close();

  const task = new Database(taskPath);
  task.exec(TASK_DDL);
  const clock = task.prepare('INSERT INTO conversation_item_clock (stable_key, session_id, origin_instance_id, origin_seq, updated_at_ms, deleted) VALUES (?, ?, ?, ?, ?, 0)');
  clock.run('k1', 'test-session-1', ID.coordV2, 1, 1000);
  clock.run('k2', 'test-session-2', ID.coordV2, 1, 1000);
  clock.run('k3', 'test-session-3', ID.laptopV1, 1, 1000);
  clock.run('k4', 'test-session-4', ID.laptopV2, 1, 1000);
  task.close();

  const brain = new Database(brainPath);
  brain.exec(BRAIN_DDL);
  const rowClock = brain.prepare('INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id) VALUES (?, ?, ?, ?)');
  rowClock.run('memories', 'r1', '2026-01-01T00:00:00.000Z', ID.laptopV1);
  rowClock.run('memories', 'r2', '2026-01-01T00:00:00.000Z', ID.laptopV2);
  rowClock.run('memories', 'r3', '2026-01-01T00:00:00.000Z', ID.workV2);
  rowClock.run('memories', 'r4', '2026-01-01T00:00:00.000Z', ID.unknown);
  brain.close();

  // The work box's replica: session 1/2 are its OWN local rows; the peer row is not (it names the
  // coordinator).
  const replicaDir = path.join(root, resolver.REPLICA_DIR, BOX_WORK);
  fs.mkdirSync(replicaDir, { recursive: true });
  const replica = new Database(path.join(replicaDir, 'core.db'));
  replica.exec(REPLICA_DDL);
  const rSess = replica.prepare('INSERT INTO ctm_sessions (id, origin_instance_id, execution_host_instance_id, sync_status) VALUES (?, ?, ?, ?)');
  rSess.run('test-session-1', ID.workV2, ID.workV2, 'local_only');
  rSess.run('test-session-2', ID.workV2, ID.workV2, 'local_only');
  // A peer row synced into the work box — its origin belongs to the coordinator, so it is NOT a local
  // claim.
  rSess.run('test-session-peer', ID.coordV2, ID.coordV2, 'synced');
  replica.close();

  return { root, corePath, taskPath, brainPath };
}

function openAll(fx, { coreReadonly = false } = {}) {
  return {
    coreDb: new Database(fx.corePath, coreReadonly ? { readonly: true, fileMustExist: true } : {}),
    taskDb: new Database(fx.taskPath, { readonly: true, fileMustExist: true }),
    brainDb: new Database(fx.brainPath, { readonly: true, fileMustExist: true }),
  };
}

function closeAll(h) {
  for (const db of [h.coreDb, h.taskDb, h.brainDb]) { try { db.close(); } catch { /* already closed */ } }
}

function provenanceRow(coreDb, table, key) {
  // A dry run never creates the table — a missing `row_box_provenance` reads as "no such row".
  const present = coreDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'row_box_provenance'").get();
  if (!present) return null;
  return coreDb.prepare('SELECT * FROM row_box_provenance WHERE table_name = ? AND row_key = ?').get(table, key) || null;
}

// A whole-DB dump of every table EXCEPT row_box_provenance, for the comparison.
function dumpExceptProvenance(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'row_box_provenance' ORDER BY name").all().map((r) => r.name);
    const dump = {};
    for (const table of tables) dump[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    return dump;
  } finally { db.close(); }
}

// The module no longer discovers boxes (moved that to the CLI so `lib/` carries no sync-fs site)
// the test discovers them the same way the CLI does.
function discoverBoxes(root) {
  const dir = path.join(root, resolver.REPLICA_DIR);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; } // expected: no box-replicas tree in this fixture
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function runOnce(fx, { write = true } = {}) {
  const h = openAll(fx, { coreReadonly: !write });
  try {
    return resolver.resolveRowProvenance({ coreDb: h.coreDb, taskDb: h.taskDb, brainDb: h.brainDb, dataDir: fx.root, replicaBoxes: discoverBoxes(fx.root), write, nowMs: write ? 1000 : 999 });
  } finally { closeAll(h); }
}

// --- rule 1: replica_local --------------------------------------------------------------------

test('a work box session mislabelled as the coordinator resolves to the work box by rule 1', () => {
  const fx = makeFixture();
  try {
    runOnce(fx);
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try {
      const one = provenanceRow(db, 'ctm_sessions', 'test-session-1');
      const two = provenanceRow(db, 'ctm_sessions', 'test-session-2');
      assert.equal(one.rule, 'replica_local');
      assert.equal(one.box_uuid, BOX_WORK);
      assert.equal(one.origin_instance_id, ID.coordV2, 'the origin column value is preserved as-is');
      assert.equal(two.rule, 'replica_local');
      assert.equal(two.box_uuid, BOX_WORK);
      assert.notEqual(one.box_uuid, BOX_COORD, 'never the false lineage edge / the coordinator box');
    } finally { db.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- laptop ids resolve to one box -------------------------------------------------------------

test('every laptop-v1 and laptop-v2 row resolves to the one laptop box', () => {
  const fx = makeFixture();
  try {
    runOnce(fx);
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try {
      for (const key of ['test-session-3', 'test-session-4']) {
        assert.equal(provenanceRow(db, 'ctm_sessions', key).box_uuid, BOX_LAPTOP);
      }
      assert.equal(provenanceRow(db, 'conversation_item_clock', ID.laptopV1).box_uuid, BOX_LAPTOP);
      assert.equal(provenanceRow(db, 'conversation_item_clock', ID.laptopV2).box_uuid, BOX_LAPTOP);
      assert.equal(provenanceRow(db, 'brain_row_clock', ID.laptopV1).box_uuid, BOX_LAPTOP);
      assert.equal(provenanceRow(db, 'brain_row_clock', ID.laptopV2).box_uuid, BOX_LAPTOP);
    } finally { db.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- Negative paths ----------------------------------------------------------------------

test('the per-origin clock resolves a mislabelled origin by rule 1 (replica), and rule 2/3 otherwise', () => {
  const fx = makeFixture();
  try {
    runOnce(fx);
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try {
      const clockCoord = provenanceRow(db, 'conversation_item_clock', ID.coordV2);
      assert.equal(clockCoord.rule, 'replica_local');
      assert.equal(clockCoord.box_uuid, BOX_WORK);
      const brainWork = provenanceRow(db, 'brain_row_clock', ID.workV2);
      assert.equal(brainWork.rule, 'pool_box_ids');
      assert.equal(brainWork.box_uuid, BOX_WORK);
      const unknown = provenanceRow(db, 'ctm_sessions', 'test-session-unknown');
      assert.equal(unknown.rule, 'unknown');
      assert.equal(unknown.box_uuid, '');
      assert.equal(provenanceRow(db, 'brain_row_clock', ID.unknown).rule, 'unknown');
    } finally { db.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

test('the false cross-host lineage edge is never consulted: a work-box session is not routed to the coordinator', () => {
  const fx = makeFixture();
  try {
    runOnce(fx);
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try {
      const row = provenanceRow(db, 'ctm_sessions', 'test-session-work-old');
      assert.equal(row.box_uuid, BOX_WORK);
      assert.notEqual(row.box_uuid, BOX_COORD);
    } finally { db.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- the report --------------------------------------------------------------------------------

test('the report counts per rule and per table, before and after; a second run reports the same after', () => {
  const fx = makeFixture();
  try {
    const first = runOnce(fx);
    assert.equal(first.before.total, 0, 'nothing in row_box_provenance before the first run');
    assert.equal(first.after.byRule.replica_local, 3, 'ctm_sessions 1/2 + the coordinator clock origin');
    assert.equal(first.after.byRule.pool_box_ids, 8);
    assert.equal(first.after.byRule.unknown, 2);
    assert.deepEqual(first.after.byTable.ctm_sessions, { replica_local: 2, pool_box_ids: 3, unknown: 1 });
    assert.deepEqual(first.after.byTable.conversation_item_clock, { replica_local: 1, pool_box_ids: 2, unknown: 0 });
    assert.deepEqual(first.after.byTable.brain_row_clock, { replica_local: 0, pool_box_ids: 3, unknown: 1 });

    const second = runOnce(fx);
    assert.deepEqual(second.before, first.after, "the second run's before is the first run's after");
    assert.deepEqual(second.after, first.after, 'a re-run with nothing changed reports the same after');
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

test('a newer replica flips an unknown row to replica_local on the next run', () => {
  const fx = makeFixture();
  try {
    runOnce(fx);
    const db0 = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try { assert.equal(provenanceRow(db0, 'ctm_sessions', 'test-session-unknown').rule, 'unknown'); }
    finally { db0.close(); }

    // A replica for the previously-unknown id appears (the row is now local on a new box).
    const newBox = 'aaaaaaaa-0000-4000-8000-000000000009';
    const core = new Database(fx.corePath);
    core.prepare('INSERT INTO pool_box_ids (instance_id, box_uuid, source, proven_at_ms) VALUES (?, ?, ?, ?)')
      .run(ID.unknown, newBox, 'declared', 1);
    core.close();
    const dir = path.join(fx.root, resolver.REPLICA_DIR, newBox);
    fs.mkdirSync(dir, { recursive: true });
    const replica = new Database(path.join(dir, 'core.db'));
    replica.exec(REPLICA_DDL);
    replica.prepare('INSERT INTO ctm_sessions (id, origin_instance_id, execution_host_instance_id, sync_status) VALUES (?, ?, ?, ?)')
      .run('test-session-unknown', ID.unknown, ID.unknown, 'local_only');
    replica.close();

    runOnce(fx);
    const db1 = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try {
      const row = provenanceRow(db1, 'ctm_sessions', 'test-session-unknown');
      assert.equal(row.rule, 'replica_local');
      assert.equal(row.box_uuid, newBox);
    } finally { db1.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- origin columns are never rewritten ---------------------------------------------------------

test('every origin column is byte-identical before/after, and no other table changes', () => {
  const fx = makeFixture();
  try {
    const before = {
      core: dumpExceptProvenance(fx.corePath),
      task: dumpExceptProvenance(fx.taskPath),
      brain: dumpExceptProvenance(fx.brainPath),
    };
    runOnce(fx);
    const after = {
      core: dumpExceptProvenance(fx.corePath),
      task: dumpExceptProvenance(fx.taskPath),
      brain: dumpExceptProvenance(fx.brainPath),
    };
    assert.deepEqual(after, before, 'every table except row_box_provenance is unchanged');

    // And the origin columns specifically still name what was written (never rewritten).
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(db.prepare("SELECT origin_instance_id FROM ctm_sessions WHERE id = 'test-session-1'").get().origin_instance_id, ID.coordV2);
    } finally { db.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- --dry-run -----------------------------------------------------------------------------------

test('--dry-run leaves every file byte-for-byte unchanged', () => {
  const fx = makeFixture();
  try {
    const before = {
      core: fs.readFileSync(fx.corePath),
      task: fs.readFileSync(fx.taskPath),
      brain: fs.readFileSync(fx.brainPath),
    };
    const report = runOnce(fx, { write: false });
    assert.equal(report.dryRun, true);
    assert.equal(report.rowsWritten, 0);
    assert.equal(report.before.total, 0);
    assert.deepEqual(fs.readFileSync(fx.corePath), before.core);
    assert.deepEqual(fs.readFileSync(fx.taskPath), before.task);
    assert.deepEqual(fs.readFileSync(fx.brainPath), before.brain);
    // The table was not even created.
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try { assert.equal(provenanceRow(db, 'ctm_sessions', 'test-session-1'), null); }
    finally { db.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- injected opener / box list ------------------------------------------------------------------

test('an injected openReplica + replicaBoxes drives rule 1, with no default discovery', () => {
  const fx = makeFixture();
  try {
    // Move the replica OUT of the discovery tree and hand it in explicitly.
    const movedDir = path.join(fx.root, 'injected-replica');
    fs.renameSync(path.join(fx.root, resolver.REPLICA_DIR), movedDir);
    const open = (boxUuid, dbName) => {
      if (boxUuid !== BOX_WORK || dbName !== 'core.db') return null;
      return new Database(path.join(movedDir, BOX_WORK, dbName), { readonly: true, fileMustExist: true });
    };
    const h = openAll(fx);
    try {
      const report = resolver.resolveRowProvenance({
        coreDb: h.coreDb, taskDb: h.taskDb, brainDb: h.brainDb,
        replicaBoxes: [BOX_WORK], openReplica: open, write: true, nowMs: 1000,
      });
      assert.equal(report.after.byRule.replica_local, 3);
      assert.equal(provenanceRow(h.coreDb, 'ctm_sessions', 'test-session-1').box_uuid, BOX_WORK);
    } finally { closeAll(h); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- origin columns are real ---------------------------------------------------------------------

test('TABLE_SPECS names each table\'s real origin column', () => {
  const byTable = Object.fromEntries(resolver.TABLE_SPECS.map((s) => [s.table, s]));
  assert.equal(byTable.ctm_sessions.originColumn, 'origin_instance_id');
  assert.equal(byTable.conversation_item_clock.originColumn, 'origin_instance_id');
  assert.equal(byTable.brain_row_clock.originColumn, 'origin_instance_id');
  assert.equal(byTable.ctm_sessions.perRow, true);
  assert.equal(byTable.conversation_item_clock.perRow, false);
});

// --- isLocalRow: the "own local row" test (unlisted shapes) --------------------------------------

test('isLocalRow: a peer row (foreign origin, synced) is NOT local; empty/own origin is', () => {
  const ids = new Set([ID.workV2]);
  // A peer row synced INTO box B: its origin belongs to another box → not B's own row.
  assert.equal(resolver.isLocalRow({ origin_instance_id: ID.coordV2, execution_host_instance_id: ID.coordV2, sync_status: 'synced' }, ids), false);
  // An empty/local origin is B's (design: "or is empty/local").
  assert.equal(resolver.isLocalRow({ origin_instance_id: '', execution_host_instance_id: '', sync_status: 'synced' }, ids), true);
  // B's own origin (even with an empty exec host) is local.
  assert.equal(resolver.isLocalRow({ origin_instance_id: ID.workV2, execution_host_instance_id: '', sync_status: 'synced' }, ids), true);
  // The explicit local marker wins.
  assert.equal(resolver.isLocalRow({ origin_instance_id: ID.coordV2, execution_host_instance_id: ID.coordV2, sync_status: 'local_only' }, ids), true);
});

// --- per-origin rule 1 requires unanimity (unlisted shape) ---------------------------------------

test('a per-origin table whose sessions are split across two boxes falls through rule 1', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-prov-split-'));
  try {
    const core = new Database(path.join(root, 'core.db'));
    core.exec(CORE_DDL);
    core.prepare('INSERT INTO pool_box_ids (instance_id, box_uuid, source, proven_at_ms) VALUES (?, ?, ?, 1)').run(ID.laptopV1, BOX_LAPTOP, 'declared');
    // Two replicas each claim one of the origin's two sessions.
    for (const [box, sid] of [[BOX_WORK, 'split-1'], [BOX_LAPTOP, 'split-2']]) {
      const dir = path.join(root, resolver.REPLICA_DIR, box);
      fs.mkdirSync(dir, { recursive: true });
      const r = new Database(path.join(dir, 'core.db'));
      r.exec(REPLICA_DDL);
      r.prepare('INSERT INTO ctm_sessions (id, origin_instance_id, execution_host_instance_id, sync_status) VALUES (?, ?, ?, ?)').run(sid, ID.workV2, ID.workV2, 'local_only');
      r.close();
    }
    const task = new Database(path.join(root, 'task-manager.db'));
    task.exec(TASK_DDL);
    const clock = task.prepare('INSERT INTO conversation_item_clock (stable_key, session_id, origin_instance_id, origin_seq, updated_at_ms, deleted) VALUES (?, ?, ?, 1, 1, 0)');
    clock.run('k1', 'split-1', ID.laptopV1);
    clock.run('k2', 'split-2', ID.laptopV1);
    task.close();
    core.close();

    const h = { coreDb: new Database(path.join(root, 'core.db')), taskDb: new Database(path.join(root, 'task-manager.db'), { readonly: true, fileMustExist: true }), brainDb: null };
    try {
      resolver.resolveRowProvenance({ ...h, dataDir: root, replicaBoxes: discoverBoxes(root), write: true, nowMs: 1 });
      const row = h.coreDb.prepare("SELECT * FROM row_box_provenance WHERE table_name = 'conversation_item_clock'").get();
      assert.equal(row.rule, 'pool_box_ids', 'a split origin is not "every session resolves to one box"');
      assert.equal(row.box_uuid, BOX_LAPTOP);
    } finally { closeAll(h); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- the v104 ensure is idempotent ----------------------------------------------------------------

test('the v104 ensure creates row_box_provenance once and is a no-op after', () => {
  const v104 = require('../lib/migrations/v104-row-box-provenance');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-row-prov-mig-'));
  try {
    const db = new Database(path.join(root, 'core.db'));
    try {
      assert.equal(v104.ensureRowBoxProvenanceTable(db), 1);
      assert.equal(v104.ensureRowBoxProvenanceTable(db), 0);
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'row_box_provenance'").get());
    } finally { db.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// --- the CLI (bin/row-box-provenance.js), driven in-process (no child spawn) ----------------------

const cli = require('../bin/row-box-provenance');

function captureStdout(fn) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try { return { code: fn(), out: chunks.join('') }; }
  finally { process.stdout.write = original; }
}

test('CLI: parseArgs reads --data-dir/--dry-run/--json/--help', () => {
  assert.deepEqual(cli.parseArgs(['--data-dir', '/x', '--dry-run', '--json']), { dataDir: '/x', dryRun: true, json: true, help: false });
  assert.equal(cli.parseArgs(['--help']).help, true);
  assert.deepEqual(cli.parseArgs([]), { dataDir: '', dryRun: false, json: false, help: false });
});

test('CLI --dry-run writes nothing and prints the report; a later write run records rows', () => {
  const fx = makeFixture();
  try {
    const dry = captureStdout(() => cli.main(['--data-dir', fx.root, '--dry-run', '--json']));
    assert.equal(dry.code, 0);
    const report = JSON.parse(dry.out);
    assert.equal(report.dryRun, true);
    assert.equal(report.rowsWritten, 0);
    // The dry run left the core.db untouched: no table, no rows.
    const db = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try { assert.equal(provenanceRow(db, 'ctm_sessions', 'test-session-1'), null); }
    finally { db.close(); }

    const wrote = captureStdout(() => cli.main(['--data-dir', fx.root]));
    assert.equal(wrote.code, 0);
    const after = new Database(fx.corePath, { readonly: true, fileMustExist: true });
    try { assert.equal(provenanceRow(after, 'ctm_sessions', 'test-session-1').rule, 'replica_local'); }
    finally { after.close(); }
  } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
});

// --- privacy guard: no real machine label may appear anywhere in sources
//
// The tokens below are assembled from string pieces so this guard's own source never contains the
// literal it forbids (a self-check would otherwise match itself).
const SRC_FILES = [
  path.join(__dirname, '..', 'lib', 'row-box-provenance.js'),
  path.join(__dirname, '..', 'bin', 'row-box-provenance.js'),
  path.join(__dirname, '..', 'lib', 'migrations', 'v104-row-box-provenance.js'),
  __filename,
];

test('privacy: the placeholder machine labels and counts ship in no source file', () => {
  const boxes = [['EXAMPLE', 'BOX'].join(''), ['EXAMPLE', 'HOST'].join('')];
  const patterns = [
    new RegExp('\\b(' + boxes.join('|') + '|DESK' + 'TOP)(-v\\d+)?\\b'),
    new RegExp(['example', ' ?', 'box'].join(''), 'i'),
    new RegExp('\\b' + ['example', 'host'].join('') + '\\b', 'i'),
    new RegExp('Desk' + 'top 2'),
    new RegExp('\\b(' + ['1', '11'].join('') + '|' + ['2', '22'].join('') + '|' + ['3', '33'].join('') + ')\\b'),
  ];
  for (const file of SRC_FILES) {
    const src = fs.readFileSync(file, 'utf8');
    for (const re of patterns) {
      const hit = re.exec(src);
      assert.equal(hit, null, `${path.basename(file)} must not match ${re}: ${hit && hit[0]}`);
    }
  }
});
