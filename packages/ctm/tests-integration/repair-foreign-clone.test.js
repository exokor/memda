'use strict';

// Offline repair CLI for a pre-fix cloned CTM data dir
//
// The fixture is built through the real code (tests/helpers/temp-db.js + db.js identity/lineage),
// never by hand: boot machine A, seed sessions/tasks/leases it owns, re-boot the SAME data dir as
// machine B — the real write path records the edge (cross_host = 1) and parks the foreign tasks — and only then
// simulate the pre-fix damage by SQL (the column that recorded the verdict did not exist yet, and
// the earlier restamp had already rewritten the owners). Everything after that goes through
// bin/repair-foreign-clone.js, exercised both in-process (planRepair count assertions) and as a
// real child process (exit codes, byte-level no-write proofs).
//
// Acceptance criteria exercised here:
//   dry-run prints the exact plan, writes zero bytes, creates no backups dir.
//   --apply takes a quick_check-verified backup, un-commits the edge, restores owners and
//         execution hosts, parks foreign tasks, leaves native rows and every origin untouched,
//         and audits exactly the changed ids in report.json.
//   a second --apply is a no-op: exit 0, nothing changed, no second backup.
//   refusals: live lock pid ⇒ 3; a foreign row created after the clone ⇒ 4 with the DB
//         byte-identical; a pre-clone draft ⇒ 5; unknown edge and cross_host = 0 ⇒ 6.
//   a post-repair boot re-claims nothing, lists no foreign task and reads A ≠ B.
//   (extra) instance_lineage with NO cross_host column refuses (6): the tool never issues DDL.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const Database = require('better-sqlite3');
const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const repair = require('../bin/repair-foreign-clone');

const SCRIPT = path.join(__dirname, '..', 'bin', 'repair-foreign-clone.js');
const CORE = 'core.db';
const HOST_A = 'wpd-mac';
const HOST_B = 'wpd-box-b';
const PORT = 4811;
// The two boots are genuinely two machines because their injected OS machine ids differ.
const MACHINE_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const MACHINE_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
// The two timestamp shapes a pre-clone row can carry: `datetime('now')` (UTC, no zone marker)
// and ISO. Both must land strictly before the clone edge's detected_at.
const PRE_CLONE_SQLITE = '2026-10-01 00:00:00';
const PRE_CLONE_ISO = '2026-10-01T00:00:05.000Z';
const FOREIGN_SESSION_1 = 'wpd-mac-session-1';
const FOREIGN_SESSION_2 = 'wpd-mac-session-2';
const NATIVE_SESSION_1 = 'wpd-box-b-native-1';
const NATIVE_SESSION_2 = 'wpd-box-b-native-2';

function corePath(dir) { return path.join(dir, CORE); }
function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function core() { return dbModule.getDomainDb('core'); }

function withReadonlyCore(dir, fn) {
  const db = new Database(corePath(dir), { readonly: true });
  try { return fn(db); } finally { db.close(); }
}

function readPlan(dir, edgePrior) {
  return withReadonlyCore(dir, (db) => repair.planRepair(db, { edgePrior, dataDir: dir, dbPath: corePath(dir) }));
}

function runRaw(args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    return { status: error.status ?? -1, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

function runTool(dir, extra = []) {
  return runRaw(['--data-dir', dir, ...extra]);
}

function seedSession(ownerId, sessionId, createdAt) {
  const d = core();
  d.prepare(`
    INSERT INTO ctm_sessions (id, title, current_owner_instance_id, execution_host_instance_id, origin_instance_id, sync_status, created_at)
    VALUES (?, ?, ?, ?, ?, 'local_only', ?)
  `).run(sessionId, sessionId, ownerId, ownerId, ownerId, createdAt);
  dbModule.addStartupTask(sessionId, sessionId, 'echo', [], '/tmp');
  d.prepare(`
    UPDATE startup_tasks SET current_owner_instance_id = ?, origin_instance_id = ?, created_at = ? WHERE ctm_session_id = ?
  `).run(ownerId, ownerId, createdAt, sessionId);
}

// Boot A (owns two sessions + tasks + one live lease), then reboot the same data dir as machine B:
// the real write path records the cross-host edge and parks the foreign tasks. Then, with all
// dbModule handles closed, simulate the pre-fix damage by SQL — NULL verdict, owners rewritten to
// the clone, tasks un-parked — and add the rows only the clone ever had.
function buildFixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wpd-repair-'));
  const priorDataDir = process.env.CTM_DATA_DIR;
  let aId;
  let bId;
  let edgeId;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const a = dbModule.getOrCreateInstanceIdentity({ hostname: HOST_A, port: PORT, machineId: MACHINE_A });
    aId = a.instance_id;
    assert.ok(aId, 'sanity: boot A minted an identity');
    seedSession(aId, FOREIGN_SESSION_1, PRE_CLONE_SQLITE);
    seedSession(aId, FOREIGN_SESSION_2, PRE_CLONE_ISO);
    core().prepare(`
      INSERT INTO resource_leases (resource_type, resource_id, holder_instance_id, renewed_at)
      VALUES ('ctm_session', ?, ?, datetime('now'))
    `).run(FOREIGN_SESSION_1, aId);

    tempDb.restartClonedDb(dbModule, path.join(dir, 'task-manager.db'));
    const b = dbModule.getOrCreateInstanceIdentity({ hostname: HOST_B, port: PORT, machineId: MACHINE_B });
    bId = b.instance_id;
    assert.equal(b.clone_detected, true, 'sanity: the copied DB re-minted on another machine');
    assert.equal(b.prior_instance_id, aId, 'sanity: the edge names machine A as the prior');
    const parked = dbModule.restampOwnerLineage({ currentId: bId });
    assert.equal(parked.foreignParked.startup_tasks, 2, 'sanity: both foreign tasks are parked');
    const edge = core().prepare(`
      SELECT id, detected_at FROM instance_lineage WHERE prior_instance_id = ? AND new_instance_id = ?
    `).get(aId, bId);
    assert.ok(edge, 'sanity: the re-mint recorded the lineage edge');
    edgeId = Number(edge.id);
    const afterClone = new Date(Date.parse(edge.detected_at) + 60000).toISOString();
    seedSession(bId, NATIVE_SESSION_1, afterClone);
    seedSession(bId, NATIVE_SESSION_2, afterClone);
    dbModule.closeDb({ checkpointMode: 'TRUNCATE' });
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
  }

  const d = new Database(corePath(dir));
  try {
    d.exec('BEGIN IMMEDIATE');
    if (options.dropCrossHostColumn) d.exec('ALTER TABLE instance_lineage DROP COLUMN cross_host');
    else d.prepare('UPDATE instance_lineage SET cross_host = NULL WHERE id = ?').run(edgeId);
    d.prepare('UPDATE ctm_sessions SET current_owner_instance_id = ?, execution_host_instance_id = ? WHERE current_owner_instance_id = ?')
      .run(bId, bId, aId);
    d.prepare("UPDATE startup_tasks SET current_owner_instance_id = ?, status = 'running', park_reason = '', parked_at = '' WHERE current_owner_instance_id = ?")
      .run(bId, aId);
    d.prepare("UPDATE resource_leases SET holder_instance_id = ? WHERE resource_type = 'ctm_session'").run(bId);
    // Pre-clone bindings owned by the clone (to restore) — one with no prior-id collision, one the
    // live instance already re-registered under the prior id (PRIMARY KEY collision: must be left).
    d.prepare("INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, created_at) VALUES ('wpd-ws-restore', ?, '/tmp/wpd-1', ?)")
      .run(bId, PRE_CLONE_SQLITE);
    d.prepare("INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, created_at) VALUES ('wpd-ws-collide', ?, '/tmp/wpd-2', ?)")
      .run(bId, PRE_CLONE_SQLITE);
    d.prepare("INSERT INTO workspace_bindings (logical_id, host_instance_id, host_path, created_at) VALUES ('wpd-ws-collide', ?, '/tmp/wpd-2', ?)")
      .run(aId, PRE_CLONE_SQLITE);
    if (options.postCloneSession) {
      d.prepare('UPDATE ctm_sessions SET created_at = ? WHERE id = ?').run(options.postCloneSession.createdAt, options.postCloneSession.id);
    }
    if (options.draft) {
      d.prepare(`
        INSERT INTO terminal_draft_images (attachment_id, session_id, owner_host_instance_id, working_path, current_filename, current_hash, created_at)
        VALUES (?, ?, ?, '/tmp', 'draft.png', 'hash', ?)
      `).run(options.draft.id, FOREIGN_SESSION_1, bId, options.draft.createdAt);
    }
    if (options.crossHostZero) d.prepare('UPDATE instance_lineage SET cross_host = 0 WHERE id = ?').run(edgeId);
    d.exec('COMMIT');
  } finally { d.close(); }
  return { dir, aId, bId, edgeId };
}

function cleanup(dir) {
  try { dbModule.closeDb({ checkpointMode: 'TRUNCATE' }); } catch { /* expected: no open handle */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: tmp dir already gone */ }
}

function sessionRow(dir, id) {
  return withReadonlyCore(dir, (db) => db.prepare(`
    SELECT current_owner_instance_id, execution_host_instance_id, origin_instance_id FROM ctm_sessions WHERE id = ?
  `).get(id));
}

function taskRow(dir, id) {
  return withReadonlyCore(dir, (db) => db.prepare(`
    SELECT current_owner_instance_id, status, park_reason, parked_at, origin_instance_id, ctm_instance_id
      FROM startup_tasks WHERE ctm_session_id = ?
  `).get(id));
}

// Full dumps of every column the repair must never rewrite: provenance is write-once.
function originDump(dir) {
  return withReadonlyCore(dir, (db) => ({
    sessions: db.prepare('SELECT id, origin_instance_id FROM ctm_sessions ORDER BY id').all(),
    tasks: db.prepare('SELECT ctm_session_id, origin_instance_id, ctm_instance_id FROM startup_tasks ORDER BY ctm_session_id').all(),
    identity: db.prepare('SELECT instance_id, machine_id FROM instance_identity ORDER BY instance_id').all(),
  }));
}

function backupRoots(dir) {
  const root = path.join(dir, 'backups');
  return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

test('dry-run prints the exact plan, writes zero bytes and creates no backup', () => {
  const fx = buildFixture();
  try {
    const before = sha256(corePath(fx.dir));
    const plan = readPlan(fx.dir, fx.aId);
    assert.equal(plan.currentId, fx.bId);
    assert.equal(plan.edge.id, fx.edgeId);
    assert.equal(plan.edge.prior, fx.aId);
    assert.equal(plan.edge.crossHost, null, 'the poisoned legacy edge carries no verdict');
    assert.deepEqual(plan.foreignComponent, [fx.aId], 'the foreign component is exactly machine A');
    assert.deepEqual(plan.rows.ctm_sessions, { foreign: [FOREIGN_SESSION_1, FOREIGN_SESSION_2], native: 2 });
    assert.deepEqual(plan.rows.startup_tasks, {
      foreign: [FOREIGN_SESSION_1, FOREIGN_SESSION_2], park: [FOREIGN_SESSION_1, FOREIGN_SESSION_2], native: 2,
    });
    // Both foreign sessions hold a live `ctm_session` lease: `addStartupTask` acquires one per
    // session, and the poisoned owner wrote them all back to the clone.
    assert.deepEqual(plan.rows.resource_leases, { ids: [FOREIGN_SESSION_1, FOREIGN_SESSION_2] });
    assert.deepEqual(plan.rows.workspace_bindings, { logicalIds: ['wpd-ws-restore'] },
      'a binding whose prior-id row already exists is never moved (PRIMARY KEY collision)');
    assert.deepEqual(plan.disagreements, []);

    const human = runTool(fx.dir, ['--edge-prior', fx.aId]);
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /dry run — nothing written/);
    assert.match(human.stdout, /ctm_sessions: {3}foreign=2 native=2/);
    assert.match(human.stdout, /startup_tasks: {2}foreign=2 \(to park 2\) native=2/);
    assert.match(human.stdout, /resource_leases to restore: {4}2/);
    assert.match(human.stdout, /workspace_bindings to restore: 1/);

    const json = runTool(fx.dir, ['--edge-prior', fx.aId, '--json']);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).rows.ctm_sessions.foreign, [FOREIGN_SESSION_1, FOREIGN_SESSION_2]);

    assert.equal(sha256(corePath(fx.dir)), before, 'dry-run is byte-for-byte a read');
    assert.deepEqual(backupRoots(fx.dir), [], 'dry-run takes no backup');
  } finally { cleanup(fx.dir); }
});

test('--apply backs up (verified), un-commits the edge, restores owners and audits ids', () => {
  const fx = buildFixture();
  try {
    const before = originDump(fx.dir);
    const result = runTool(fx.dir, ['--edge-prior', fx.aId, '--apply']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /repaired 2 session\(s\), 2 task\(s\) \(2 parked\)/);

    // Exactly one backup, and it is a quick_check-clean copy of the pre-repair state.
    const roots = backupRoots(fx.dir);
    assert.equal(roots.length, 1, 'exactly one backup directory');
    assert.match(roots[0], /^foreign-clone-repair-\d{8}T\d{6}Z$/);
    const backupDir = path.join(fx.dir, 'backups', roots[0]);
    const backupPath = path.join(backupDir, CORE);
    assert.ok(fs.existsSync(backupPath), 'the backup holds the database file');
    const check = withReadonlyCore(path.join(backupDir), (db) => db.pragma('quick_check'));
    assert.deepEqual(check, [{ quick_check: 'ok' }], 'PRAGMA quick_check on the copy is ok');
    const backupEdge = withReadonlyCore(path.join(backupDir), (db) => db.prepare('SELECT cross_host FROM instance_lineage WHERE id = ?').get(fx.edgeId));
    assert.equal(backupEdge.cross_host, null, 'the backup predates the repair');

    // The edge is un-committed; owners/execution hosts are back on the prior id.
    assert.equal(withReadonlyCore(fx.dir, (db) => db.prepare('SELECT cross_host FROM instance_lineage WHERE id = ?').get(fx.edgeId)).cross_host, 1);
    for (const id of [FOREIGN_SESSION_1, FOREIGN_SESSION_2]) {
      assert.deepEqual(sessionRow(fx.dir, id), {
        current_owner_instance_id: fx.aId, execution_host_instance_id: fx.aId, origin_instance_id: fx.aId,
      }, `${id}: owner and execution host restored to the prior id`);
      const task = taskRow(fx.dir, id);
      assert.equal(task.current_owner_instance_id, fx.aId, `${id}: task owner restored`);
      assert.equal(task.status, 'parked');
      assert.equal(task.park_reason, 'foreign-clone');
      assert.ok(task.parked_at, `${id}: parked_at is stamped`);
    }
    // …and the clone's own rows are untouched.
    for (const id of [NATIVE_SESSION_1, NATIVE_SESSION_2]) {
      assert.deepEqual(sessionRow(fx.dir, id), {
        current_owner_instance_id: fx.bId, execution_host_instance_id: fx.bId, origin_instance_id: fx.bId,
      }, `${id}: native row untouched`);
      assert.equal(taskRow(fx.dir, id).status, 'running', `${id}: native task stays restorable`);
    }
    // resource_leases/workspace_bindings restored, the colliding binding left alone.
    assert.deepEqual(
      withReadonlyCore(fx.dir, (db) => db.prepare("SELECT resource_id, holder_instance_id FROM resource_leases WHERE resource_type = 'ctm_session' ORDER BY resource_id").all()),
      [
        { resource_id: FOREIGN_SESSION_1, holder_instance_id: fx.aId },
        { resource_id: FOREIGN_SESSION_2, holder_instance_id: fx.aId },
      ],
    );
    assert.deepEqual(
      withReadonlyCore(fx.dir, (db) => db.prepare("SELECT logical_id, host_instance_id FROM workspace_bindings WHERE logical_id = 'wpd-ws-restore'").all()),
      [{ logical_id: 'wpd-ws-restore', host_instance_id: fx.aId }],
    );
    // The colliding binding is left exactly as it was: the prior-id row is not clobbered and no
    // PRIMARY KEY / UNIQUE error is thrown (the live instance's own row stays authoritative).
    assert.deepEqual(
      withReadonlyCore(fx.dir, (db) => db.prepare("SELECT host_instance_id FROM workspace_bindings WHERE logical_id = 'wpd-ws-collide' ORDER BY host_instance_id").all())
        .map((row) => row.host_instance_id),
      [fx.aId, fx.bId],
      'the colliding binding is not moved onto an occupied PRIMARY KEY',
    );
    // Provenance: not one origin column (or the identity row) moved.
    assert.deepEqual(originDump(fx.dir), before, 'origin_instance_id / ctm_instance_id / identity are write-once');

    const report = JSON.parse(fs.readFileSync(path.join(backupDir, 'report.json'), 'utf8'));
    assert.equal(report.dbPath, corePath(fx.dir));
    assert.equal(report.backupPath, backupPath);
    assert.equal(report.currentId, fx.bId);
    assert.deepEqual(report.edge.prior, fx.aId);
    assert.deepEqual(report.foreignComponent, [fx.aId]);
    assert.deepEqual(report.changed, {
      ctm_sessions: [FOREIGN_SESSION_1, FOREIGN_SESSION_2],
      startup_tasks: [FOREIGN_SESSION_1, FOREIGN_SESSION_2],
      parked: [FOREIGN_SESSION_1, FOREIGN_SESSION_2],
      resource_leases: 2,
      workspace_bindings: 1,
    });

    // a second --apply finds nothing to repair, takes no second backup and writes nothing.
    const afterFirst = sha256(corePath(fx.dir));
    const second = runTool(fx.dir, ['--edge-prior', fx.aId, '--apply']);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /nothing to repair/);
    assert.deepEqual(backupRoots(fx.dir), roots, 'no second backup directory');
    assert.equal(sha256(corePath(fx.dir)), afterFirst, 'the idempotent re-run does not touch the file');
  } finally { cleanup(fx.dir); }
});

test('a live lock pid refuses with exit 3 and writes nothing', () => {
  const fx = buildFixture();
  try {
    const lockPath = path.join(fx.dir, 'task-manager.db.memda-history-v2.lock');
    fs.writeFileSync(lockPath, `${JSON.stringify({ version: 1, pid: process.pid, owner: 'test' })}\n`);
    const before = sha256(corePath(fx.dir));
    for (const args of [['--edge-prior', fx.aId], ['--edge-prior', fx.aId, '--apply']]) {
      const result = runTool(fx.dir, args);
      assert.equal(result.status, 3, `expected exit 3, got ${result.status}: ${result.stderr}`);
      assert.match(result.stderr, /task-manager\.db\.memda-history-v2\.lock names live pid/);
    }
    fs.unlinkSync(lockPath);
    fs.writeFileSync(path.join(fx.dir, 'memda.pid'), String(process.pid));
    const viaPidFile = runTool(fx.dir, ['--edge-prior', fx.aId, '--apply']);
    assert.equal(viaPidFile.status, 3, viaPidFile.stderr);
    assert.match(viaPidFile.stderr, /memda\.pid names live pid/);
    // A garbage artifact proves nothing is running: the tool proceeds (and the edge is intact).
    fs.writeFileSync(path.join(fx.dir, 'memda.pid'), 'not-a-pid\n');
    fs.writeFileSync(lockPath, '{ this is not json');
    assert.equal(runTool(fx.dir, ['--edge-prior', fx.aId]).status, 0);
    assert.equal(sha256(corePath(fx.dir)), before, 'no refusal path wrote to the database');
    assert.deepEqual(backupRoots(fx.dir), [], 'no backup was taken');
  } finally { cleanup(fx.dir); }
});

test('meta-test: one row the two discriminators disagree on refuses (4) and writes zero bytes', () => {
  const fx = buildFixture({ postCloneSession: { id: FOREIGN_SESSION_2, createdAt: '2030-01-01T00:00:00.000Z' } });
  try {
    const before = sha256(corePath(fx.dir));
    assert.throws(
      () => readPlan(fx.dir, fx.aId),
      (error) => error?.exitCode === 4
        && /disagree on 1 row/.test(error.message)
        && error.message.includes(`ctm_sessions:${FOREIGN_SESSION_2}`)
        && error.message.includes('foreign origin but created after the clone'),
    );
    for (const args of [['--edge-prior', fx.aId], ['--edge-prior', fx.aId, '--apply']]) {
      const result = runTool(fx.dir, args);
      assert.equal(result.status, 4, result.stderr);
      assert.match(result.stderr, new RegExp(`ctm_sessions:${FOREIGN_SESSION_2}`));
    }
    assert.equal(sha256(corePath(fx.dir)), before, 'the refusal is byte-for-byte a read');
    assert.deepEqual(backupRoots(fx.dir), []);
    assert.equal(sessionRow(fx.dir, FOREIGN_SESSION_2).current_owner_instance_id, fx.bId, 'nothing was written');
  } finally { cleanup(fx.dir); }
});

test('a pre-clone draft refuses (5); a bad edge refuses (6)', () => {
  const withDraft = buildFixture({ draft: { id: 'wpd-draft-1', createdAt: PRE_CLONE_ISO } });
  try {
    assert.throws(() => readPlan(withDraft.dir, withDraft.aId), (error) => error?.exitCode === 5);
    const result = runTool(withDraft.dir, ['--edge-prior', withDraft.aId, '--apply']);
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /terminal_draft_images row\(s\) owned by .* predate the clone/);
    assert.deepEqual(backupRoots(withDraft.dir), []);
    assert.equal(
      withReadonlyCore(withDraft.dir, (db) => db.prepare('SELECT COUNT(*) AS n FROM terminal_draft_images').get()).n,
      1,
      'the draft row is never touched',
    );
  } finally { cleanup(withDraft.dir); }

  const unknownEdge = buildFixture();
  try {
    assert.throws(() => readPlan(unknownEdge.dir, 'wpd-not-this-host'), (error) => error?.exitCode === 6);
    assert.equal(runTool(unknownEdge.dir, ['--edge-prior', 'wpd-not-this-host']).status, 6);
    assert.equal(runTool(unknownEdge.dir, ['--edge-prior', unknownEdge.bId]).status, 6,
      'the edge must name the PRIOR id, not this host');
  } finally { cleanup(unknownEdge.dir); }

  const sameHost = buildFixture({ crossHostZero: true });
  try {
    assert.throws(
      () => readPlan(sameHost.dir, sameHost.aId),
      (error) => error?.exitCode === 6 && /cross_host = 0/.test(error.message),
    );
    assert.equal(runTool(sameHost.dir, ['--edge-prior', sameHost.aId, '--apply']).status, 6);
    assert.deepEqual(backupRoots(sameHost.dir), []);
  } finally { cleanup(sameHost.dir); }
});

test('no --edge-prior (or an unknown flag) is a usage error (2)', () => {
  const fx = buildFixture();
  try {
    assert.equal(runTool(fx.dir, []).status, 2);
    assert.equal(runTool(fx.dir, ['--edge-prior', fx.aId, '--nope']).status, 2);
    assert.equal(runTool(fx.dir, ['--edge-prior']).status, 2);
    // An explicit empty --data-dir must never fall back to the operator's real data dir.
    assert.equal(runRaw(['--data-dir', '', '--edge-prior', 'wpd-any']).status, 2);
    assert.deepEqual(backupRoots(fx.dir), []);
  } finally { cleanup(fx.dir); }
});

test('step 1: zero or two candidate files is a precondition failure (6) that names them', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wpd-empty-'));
  try {
    assert.equal(repair.resolveDatabasePath.length, 1, 'resolveDatabasePath(dataDir)');
    const result = runTool(empty, ['--edge-prior', 'wpd-any']);
    assert.equal(result.status, 6, result.stderr);
    assert.match(result.stderr, /core\.db \(missing\)/);
    assert.match(result.stderr, /task-manager\.db \(missing\)/);
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }

  const fx = buildFixture();
  try {
    // Make the pre-split base file carry the same core tables: two candidates ⇒ refuse rather
    // than guess which database the operator meant.
    fs.copyFileSync(corePath(fx.dir), path.join(fx.dir, 'task-manager.db'));
    const result = runTool(fx.dir, ['--edge-prior', fx.aId]);
    assert.equal(result.status, 6, result.stderr);
    assert.match(result.stderr, /found 2/);
  } finally { cleanup(fx.dir); }
});

test('after the repair a boot of the clone re-claims nothing and reads A ≠ B', () => {
  const fx = buildFixture();
  try {
    const applied = runTool(fx.dir, ['--edge-prior', fx.aId, '--apply']);
    assert.equal(applied.status, 0, applied.stderr);

    const priorDataDir = process.env.CTM_DATA_DIR;
    process.env.CTM_DATA_DIR = fx.dir;
    try {
      tempDb.restartClonedDb(dbModule, path.join(fx.dir, 'task-manager.db'));
      const boot = dbModule.getOrCreateInstanceIdentity({ hostname: HOST_B, port: PORT, machineId: MACHINE_B });
      assert.equal(boot.instance_id, fx.bId, 'the clone keeps its own identity');
      const restamp = dbModule.restampOwnerLineage({ currentId: boot.instance_id });
      assert.deepEqual(restamp.foreignParked, { startup_tasks: 0, ctm_sessions: 0 }, 'nothing is re-parked');
      assert.equal(restamp.restamped.ctm_sessions, 0, 'no foreign session is re-claimed');
      assert.equal(restamp.restamped.startup_tasks, 0, 'no foreign task is re-claimed');
      assert.deepEqual(
        dbModule.listStartupTasks().map((row) => row.ctm_session_id).sort(),
        [NATIVE_SESSION_1, NATIVE_SESSION_2],
        'only the clone’s own sessions are restorable',
      );
      // The read side: A is no longer part of this host's owner
      // lineage — `ownerLineageComponent`'s DEFAULT closure stops at a `cross_host = 1`
      // edge (`{ traverseCrossHost: true }` opts back in). This assertion is exactly the
      // pinned text and stays red until the fix lands in packages/shared/host-identity.js.
      const lineageRows = core().prepare('SELECT prior_instance_id, new_instance_id, cross_host FROM instance_lineage').all();
      const hostIdentity = require('../lib/host-identity');
      assert.equal(hostIdentity.isSameOwnerLineage(fx.aId, fx.bId, lineageRows), false,
        'a foreign id must not read as this host’s own lineage');
    } finally {
      if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = priorDataDir;
    }
  } finally { cleanup(fx.dir); }
});

test('a lineage table with NO cross_host column refuses (6): the tool issues no DDL', () => {
  const fx = buildFixture({ dropCrossHostColumn: true });
  try {
    const columns = withReadonlyCore(fx.dir, (db) => db.pragma('table_info(instance_lineage)').map((row) => row.name));
    assert.equal(columns.includes('cross_host'), false, 'sanity: the fixture really has no verdict column');
    const before = sha256(corePath(fx.dir));
    for (const extra of [[], ['--apply']]) {
      const run = runTool(fx.dir, ['--edge-prior', fx.aId, ...extra]);
      assert.equal(run.status, 6, run.stderr);
      assert.match(run.stderr, /boot this data dir once on \+ code/);
    }
    assert.equal(sha256(corePath(fx.dir)), before, 'nothing written');
    assert.equal(fs.existsSync(path.join(fx.dir, 'backups')), false, 'no backup taken');
  } finally { cleanup(fx.dir); }
});
