'use strict';

// Cross-host lineage fence.
// A host whose database is a file-clone of another's must not keep claiming the other's sessions,
// while a genuine same-host re-mint is legitimate and must keep claiming.
//
// The incident this pins: host B's DB is a file-clone of host A's. At re-mint
// (ensureHostIdentity → reason `clone_detected`), restampOwnerLineage rewrote every row owned by
// host A's instance id (lineage-linked as the prior id) to box B-owned — box B then
// boot-materialized 1024 of host A's sessions as its own. Same-host re-mints (host A's own
// re-mint) are LEGITIMATE and must keep claiming.
//
// The fence: a re-mint edge records `cross_host` (1 = the prior instance_identity row's stored
// host_fingerprint was not in this host's live ∪ compatible fingerprint set at detection,
// 0 = same host, NULL = legacy edge). restampOwnerLineage claims only ids reachable from the
// current id WITHOUT crossing a cross_host = 1 edge; rows owned by the rest are parked
// (`status='parked'`, `park_reason='foreign-clone'`) with their owner PRESERVED, in the same
// transaction. NULL keeps today's behavior, so legacy installs are untouched.
//
// Acceptance criteria exercised here:
//   cross-host clone boot: zero claims, rows parked foreign-clone, owner still A,
//         listStartupTasks() excludes them, return shape carries foreignParked counts.
//   same-host (cross_host = 0) and legacy (cross_host NULL) edges claim exactly as today.
//   crossHost is computed from the prior identity row's host_fingerprint vs
//         _hostIdentityFingerprints().live ∪ .compatible; an empty stored fingerprint ⇒ 0.
//   idempotent: a second run parks nothing new; an explicit owner transfer to the local
//         instance restores the row.
//   CTM_OWNER_LINEAGE_RESTAMP=0 disables the whole pass, parking included.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const { computeHostFingerprint } = require('../lib/host-identity');
const tempDb = require('../tests/helpers/temp-db');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// The cross-host verdict is decided by the hashed OS machine id when both the prior identity row
// and the live boot know theirs; the fingerprint verdict is the fallback.
//
// Tests inject the id through getOrCreateInstanceIdentity's `machineId` option — no real OS read,
// and the id is stable across the boots of one test unless the test means "a different machine".
const MACHINE_A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const MACHINE_B = 'bbbbbbbbbbbbbbbbbbbbbbbb';

function identityRowMachineId() {
  return core().prepare('SELECT machine_id FROM instance_identity ORDER BY created_at LIMIT 1').get()?.machine_id;
}
// Host rename ≠ clone: a hostname change on the SAME machine id, same port and same
// data dir now keeps the instance id (packages/shared/host-identity.js `host_renamed`). Tests that need a
// same-machine RE-MINT (to pin the cross_host = 0 edge's write/read behaviour) lose the identity
// file first: with no stored locator the rename cannot be proven, so the fingerprint verdict mints.
function loseIdentityFile(dir) {
  fs.rmSync(path.join(dir, 'instance-id.json'), { force: true });
}
function lineageRowCount() {
  return core().prepare('SELECT COUNT(*) AS n FROM instance_lineage').get().n;
}
function cleanup(dir) {
  try { dbModule.closeDb(); } catch { /* expected: no open handle in this test */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: tmp dir already gone */ }
}

function core() {
  return dbModule.getDomainDb('core');
}

// Seed a ctm_sessions + startup_tasks pair owned by `ownerId` — the shape a DB file-clone carries
// across from the machine that created the sessions, before the new host's boot runs at all.
function seedSessionOwnedBy(ownerId, sessionId, { status = 'running', parkReason = '' } = {}) {
  const d = core();
  d.prepare(`
    INSERT INTO ctm_sessions (id, title, current_owner_instance_id, execution_host_instance_id, origin_instance_id, sync_status)
    VALUES (?, ?, ?, ?, ?, 'local_only')
  `).run(sessionId, sessionId, ownerId, ownerId, ownerId);
  dbModule.addStartupTask(sessionId, sessionId, 'echo', [], '/tmp');
  d.prepare('UPDATE startup_tasks SET current_owner_instance_id = ?, status = ?, park_reason = ? WHERE ctm_session_id = ?')
    .run(ownerId, status, parkReason, sessionId);
}

function sessionRow(sessionId) {
  return core().prepare(
    'SELECT current_owner_instance_id, execution_host_instance_id, origin_instance_id FROM ctm_sessions WHERE id = ?'
  ).get(sessionId);
}

function taskRow(sessionId) {
  return core().prepare(
    'SELECT status, park_reason, parked_at, current_owner_instance_id FROM startup_tasks WHERE ctm_session_id = ?'
  ).get(sessionId);
}

function lineageEdge(priorInstanceId) {
  return core().prepare(
    'SELECT prior_instance_id, new_instance_id, cross_host FROM instance_lineage WHERE prior_instance_id = ?'
  ).get(priorInstanceId);
}

function insertEdge(priorInstanceId, newInstanceId, crossHost, detectedAt) {
  if (crossHost === null) {
    core().prepare(`
      INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host)
      VALUES (?, ?, 'clone_detected', ?, NULL)
    `).run(priorInstanceId, newInstanceId, detectedAt);
    return;
  }
  core().prepare(`
    INSERT INTO instance_lineage (prior_instance_id, new_instance_id, reason, detected_at, cross_host)
    VALUES (?, ?, 'clone_detected', ?, ?)
  `).run(priorInstanceId, newInstanceId, detectedAt, crossHost);
}

test('a cross-host clone boot claims nothing and parks the foreign rows as mirrors', () => {
  const dir = tempDir('ctm-wp2-cross-host-');
  const dbPath = path.join(dir, 'task-manager.db');
  // restartClonedDb (the H-4-sanctioned reboot path) verifies CTM_DATA_DIR names the clone parent.
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    // Boot 1 — the ORIGINATING host (host A). Two sessions are created and owned here.
    // Machine ids are injected so the two boots are genuinely TWO machines (the injected
    // `machineId` is what tells them apart — a real file-clone to another box differs here).
    const hostA = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-hosta-host', port: 4711, machineId: MACHINE_A });
    assert.ok(hostA.instance_id);
    seedSessionOwnedBy(hostA.instance_id, 'wp2-hosta-session-1');
    seedSessionOwnedBy(hostA.instance_id, 'wp2-hosta-session-2');
    assert.deepEqual(
      dbModule.listStartupTasks().map(row => row.ctm_session_id).sort(),
      ['wp2-hosta-session-1', 'wp2-hosta-session-2'],
      'sanity: both sessions are restorable on the host that owns them',
    );
    // Boot 2 — the same data dir booted on ANOTHER machine (box B) after a filesystem copy of the
    // DB: the identity re-mints, and the prior identity row's fingerprint is not this host's.
    tempDb.restartClonedDb(dbModule, dbPath);
    const boxB = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-box-b-host', port: 4711, machineId: MACHINE_B });
    assert.equal(boxB.clone_detected, true, 'sanity: the copied DB re-minted');
    assert.equal(boxB.prior_instance_id, hostA.instance_id);
    assert.notEqual(boxB.instance_id, hostA.instance_id);

    // The mint site recorded the cross-host verdict on the edge.
    const edge = lineageEdge(hostA.instance_id);
    assert.ok(edge, 'the re-mint recorded a lineage edge');
    assert.equal(edge.new_instance_id, boxB.instance_id);
    assert.equal(Number(edge.cross_host), 1, 'foreign prior fingerprint ⇒ cross_host = 1');
    assert.equal(boxB.lineage.crossHost, 1, 'the boot snapshot surfaces the stored verdict');

    // Zero claims, rows mirrored instead.
    const result = dbModule.restampOwnerLineage({ currentId: boxB.instance_id });
    assert.equal(result.ok, true);
    assert.equal(result.restamped.ctm_sessions, 0, 'no ctm_sessions row is claimed across a cross-host edge');
    assert.equal(result.restamped.startup_tasks, 0, 'no startup_tasks row is claimed across a cross-host edge');
    assert.equal(result.restamped.ctm_sessions_execution_host, 0);
    assert.deepEqual(result.foreignParked, { startup_tasks: 2, ctm_sessions: 0 });

    for (const sessionId of ['wp2-hosta-session-1', 'wp2-hosta-session-2']) {
      const session = sessionRow(sessionId);
      assert.equal(session.current_owner_instance_id, hostA.instance_id, `${sessionId}: owner preserved`);
      assert.equal(session.execution_host_instance_id, hostA.instance_id, `${sessionId}: execution host preserved`);
      assert.equal(session.origin_instance_id, hostA.instance_id, `${sessionId}: origin untouched (provenance)`);
      const task = taskRow(sessionId);
      assert.equal(task.status, 'parked');
      assert.equal(task.park_reason, 'foreign-clone');
      assert.ok(task.parked_at, 'parked_at is stamped');
      assert.equal(task.current_owner_instance_id, hostA.instance_id, `${sessionId}: task owner preserved`);
    }
    assert.equal(core().prepare('SELECT COUNT(*) AS n FROM startup_tasks').get().n, 2,
      'mirrored, never deleted');
    assert.deepEqual(dbModule.listStartupTasks(), [], 'foreign rows are not restorable');

    // Idempotent — the second pass over the same cloned DB parks nothing new and claims
    // nothing (the COALESCE(park_reason,'') != 'foreign-clone' predicate).
    const second = dbModule.restampOwnerLineage({ currentId: boxB.instance_id });
    assert.equal(second.restamped.ctm_sessions, 0);
    assert.equal(second.restamped.startup_tasks, 0);
    assert.deepEqual(second.foreignParked, { startup_tasks: 0, ctm_sessions: 0 });

    // The explicit ownership transfer (the only path by which ownership
    // leaves a host) restores the row.
    core().prepare(`
      UPDATE startup_tasks SET current_owner_instance_id = ?, status = 'running', park_reason = '', parked_at = ''
      WHERE ctm_session_id = ?
    `).run(boxB.instance_id, 'wp2-hosta-session-1');
    const third = dbModule.restampOwnerLineage({ currentId: boxB.instance_id });
    assert.deepEqual(third.foreignParked, { startup_tasks: 0, ctm_sessions: 0 },
      'a locally-owned row is never re-parked as foreign');
    assert.deepEqual(dbModule.listStartupTasks().map(row => row.ctm_session_id), ['wp2-hosta-session-1'],
      'after the transfer the row restores');
    assert.equal(taskRow('wp2-hosta-session-2').park_reason, 'foreign-clone',
      'the untransferred mirror stays parked');
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test('same-host (cross_host = 0) and legacy (NULL) edges claim exactly as today', () => {
  const dir = tempDir('ctm-wp2-same-host-');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const local = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-same-host', port: 4712 });
    const localId = local.instance_id;
    assert.ok(localId);

    // Three independent re-mint histories converging on the current id
    //  * same-host  — host A's own re-mint shape (fingerprint matched this host);
    //  * legacy     — an edge minted before cross_host existed (NULL);
    //  * cross-host — the Box B shape, for contrast.
    insertEdge('wp2-samehost-prior', localId, 0, '2026-09-30T10:00:00.000Z');
    insertEdge('wp2-legacy-prior', localId, null, '2026-08-01T10:00:00.000Z');
    insertEdge('wp2-foreign-prior', localId, 1, '2026-10-14T20:01:54.034Z');
    seedSessionOwnedBy('wp2-samehost-prior', 'wp2-same-host-session');
    seedSessionOwnedBy('wp2-legacy-prior', 'wp2-legacy-session');
    seedSessionOwnedBy('wp2-foreign-prior', 'wp2-foreign-session');

    const before = {
      sameHost: sessionRow('wp2-same-host-session'),
      legacy: sessionRow('wp2-legacy-session'),
      foreign: sessionRow('wp2-foreign-session'),
    };

    const result = dbModule.restampOwnerLineage({ currentId: localId });

    // Before/after pins: the two same-host shapes are byte-identical to pre-change behavior...
    assert.deepEqual(before.sameHost.current_owner_instance_id, 'wp2-samehost-prior');
    assert.deepEqual(sessionRow('wp2-same-host-session'), {
      current_owner_instance_id: localId,
      execution_host_instance_id: localId,
      origin_instance_id: 'wp2-samehost-prior',
    }, 'cross_host = 0 edge claims exactly as today');
    assert.deepEqual(sessionRow('wp2-legacy-session'), {
      current_owner_instance_id: localId,
      execution_host_instance_id: localId,
      origin_instance_id: 'wp2-legacy-prior',
    }, 'NULL (legacy) edge claims exactly as today');
    assert.equal(taskRow('wp2-same-host-session').current_owner_instance_id, localId);
    assert.equal(taskRow('wp2-legacy-session').current_owner_instance_id, localId);

    // ...and only the cross-host id is fenced off.
    assert.deepEqual(sessionRow('wp2-foreign-session'), before.foreign, 'cross_host = 1 edge claims nothing');
    assert.equal(taskRow('wp2-foreign-session').park_reason, 'foreign-clone');

    assert.equal(result.restamped.ctm_sessions, 2);
    assert.equal(result.restamped.startup_tasks, 2);
    assert.equal(result.restamped.ctm_sessions_execution_host, 2);
    assert.deepEqual(result.foreignParked, { startup_tasks: 1, ctm_sessions: 0 });

    // Same-host re-mints stay restored; the mirror does not.
    assert.deepEqual(
      dbModule.listStartupTasks().map(row => row.ctm_session_id).sort(),
      ['wp2-legacy-session', 'wp2-same-host-session'],
    );
  } finally {
    cleanup(dir);
  }
});

test('crossHost is derived from the prior identity row fingerprint, empty ⇒ 0', () => {
  const dir = tempDir('ctm-wp2-fingerprint-');
  const dbPath = path.join(dir, 'task-manager.db');
  // restartClonedDb (the H-4-sanctioned reboot path) verifies CTM_DATA_DIR names the clone parent.
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-fp-bootstrap', port: 4713 });

    // (a) A prior identity row whose fingerprint IS this host's (computed with the same inputs
    //     _hostIdentityFingerprints uses: hostname, port, data dir) but whose instance id differs
    //     from the identity file's — the classic same-host id flap. The stored fingerprint
    //     matches ⇒ cross_host = 0.
    tempDb.restartClonedDb(dbModule, dbPath);
    const liveFingerprint = computeHostFingerprint({ hostname: 'wp2-fp-host', port: 4714, dbPath: dir });
    core().prepare('DELETE FROM instance_identity').run();
    core().prepare(
      'INSERT INTO instance_identity (instance_id, created_at, host_fingerprint, source) VALUES (?, ?, ?, ?)'
    ).run('wp2-fp-prior', '2026-09-30T00:00:00.000Z', liveFingerprint, 'generated');
    fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({
      instanceId: 'wp2-fp-file-id',
      createdAt: '2026-09-30T00:00:00.000Z',
      hostFingerprint: liveFingerprint,
      source: 'file',
    }));

    const sameHost = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-fp-host', port: 4714 });
    assert.equal(sameHost.clone_detected, true, 'sanity: id mismatch re-mints');
    assert.equal(sameHost.prior_instance_id, 'wp2-fp-prior');
    assert.equal(Number(lineageEdge('wp2-fp-prior').cross_host), 0,
      'a stored fingerprint that matches this host ⇒ cross_host = 0 (claims, unchanged)');

    // (b) A prior identity row with NO stored fingerprint (legacy rows, or a boot whose first
    //     identity write never landed) while the identity file carries a FOREIGN fingerprint:
    //     nothing to compare ⇒ cross_host = 0 — fail toward today's behavior.
    tempDb.restartClonedDb(dbModule, dbPath);
    core().prepare('DELETE FROM instance_identity').run();
    core().prepare(
      'INSERT INTO instance_identity (instance_id, created_at, host_fingerprint, source) VALUES (?, ?, ?, ?)'
    ).run('wp2-empty-fp-prior', '2026-07-01T00:00:00.000Z', '', 'generated');
    fs.writeFileSync(path.join(dir, 'instance-id.json'), JSON.stringify({
      instanceId: 'wp2-empty-fp-prior',
      createdAt: '2026-07-01T00:00:00.000Z',
      hostFingerprint: 'fingerprint-of-some-other-machine',
      source: 'file',
    }));

    const emptyFingerprint = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-empty-fp-host', port: 4715 });
    assert.equal(emptyFingerprint.clone_detected, true, 'sanity: the foreign identity file still re-mints');
    assert.equal(emptyFingerprint.prior_instance_id, 'wp2-empty-fp-prior');
    const edge = lineageEdge('wp2-empty-fp-prior');
    assert.ok(edge, 'the re-mint recorded an edge');
    assert.equal(Number(edge.cross_host), 0,
      'an empty stored fingerprint can never prove a foreign host ⇒ cross_host = 0');
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test('port move: a same-host re-mint on a NEW port is NOT cross-host — its rows are claimed', () => {
  // Regression: the stored fingerprint hashes
  // hostname:port:dbPath, so a plain same-dir restart on a fresh port (restart-ctm onto another
  // port, the render harness's restartServer portPolicy 'fresh') compared the prior boot's
  // fingerprint against candidates hashed with the NEW port, misread the edge as cross_host = 1,
  // and restampOwnerLineage parked every live session as 'foreign-clone'. The verdict must re-ask
  // the question at the prior port (parsed from the prior id, ctm-<host>-<port>[-suffix]).
  const dir = tempDir('ctm-wp2-port-move-');
  const dbPath = path.join(dir, 'task-manager.db');
  // restartClonedDb (the H-4-sanctioned reboot path) verifies CTM_DATA_DIR names the clone parent.
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    // Boot 1 — this host at port 4718. Two live sessions are created and owned here.
    const before = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-port-host', port: 4718 });
    assert.ok(before.instance_id.endsWith('-4718'), 'sanity: the id embeds the boot port');
    seedSessionOwnedBy(before.instance_id, 'wp2-port-session-1');
    seedSessionOwnedBy(before.instance_id, 'wp2-port-session-2');

    // Boot 2 — the SAME host, the SAME data dir, a NEW port. The id changes, so this re-mints.
    tempDb.restartClonedDb(dbModule, dbPath);
    const after = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-port-host', port: 4719 });
    assert.equal(after.clone_detected, true, 'sanity: the port move re-mints');
    assert.equal(after.prior_instance_id, before.instance_id);

    const edge = lineageEdge(before.instance_id);
    assert.ok(edge, 'the re-mint recorded a lineage edge');
    assert.equal(Number(edge.cross_host), 0,
      'a same-host port move is proven same-host at the PRIOR port ⇒ cross_host = 0');

    // The restamp therefore claims the rows (today's behavior), parking nothing.
    const result = dbModule.restampOwnerLineage({ currentId: after.instance_id });
    assert.equal(result.ok, true);
    assert.equal(result.restamped.ctm_sessions, 2, 'both sessions are claimed across the port move');
    assert.deepEqual(result.foreignParked, { ctm_sessions: 0, startup_tasks: 0 },
      'nothing is parked on a same-host port move');
    for (const sessionId of ['wp2-port-session-1', 'wp2-port-session-2']) {
      assert.equal(taskRow(sessionId).status, 'running', `${sessionId} stays restorable`);
      assert.equal(sessionRow(sessionId).current_owner_instance_id, after.instance_id,
        `${sessionId} is owned by the new id`);
    }
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test('CTM_OWNER_LINEAGE_RESTAMP=0 disables the claims AND the parking', () => {
  const dir = tempDir('ctm-wp2-killswitch-');
  const previous = process.env.CTM_OWNER_LINEAGE_RESTAMP;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const local = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2-killswitch-host', port: 4716 });
    const localId = local.instance_id;
    insertEdge('wp2-ks-samehost-prior', localId, 0, '2026-09-30T10:00:00.000Z');
    insertEdge('wp2-ks-foreign-prior', localId, 1, '2026-10-14T20:01:54.034Z');
    seedSessionOwnedBy('wp2-ks-samehost-prior', 'wp2-ks-same-host-session');
    seedSessionOwnedBy('wp2-ks-foreign-prior', 'wp2-ks-foreign-session');
    const before = {
      sameHost: sessionRow('wp2-ks-same-host-session'),
      foreign: sessionRow('wp2-ks-foreign-session'),
    };

    process.env.CTM_OWNER_LINEAGE_RESTAMP = '0';
    const result = dbModule.restampOwnerLineage({ currentId: localId });

    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    assert.deepEqual(sessionRow('wp2-ks-same-host-session'), before.sameHost, 'no claim with the flag off');
    assert.deepEqual(sessionRow('wp2-ks-foreign-session'), before.foreign, 'no claim with the flag off');
    assert.deepEqual(taskRow('wp2-ks-foreign-session'), {
      status: 'running', park_reason: '', parked_at: '', current_owner_instance_id: 'wp2-ks-foreign-prior',
    }, 'no parking with the flag off');
  } finally {
    if (previous === undefined) delete process.env.CTM_OWNER_LINEAGE_RESTAMP;
    else process.env.CTM_OWNER_LINEAGE_RESTAMP = previous;
    cleanup(dir);
  }
});

// ── The cross-host real-DB coverage ─────────────────────────────────────────────────────────────

test('a hostname rename on the SAME machine keeps the id (no clone, no edge); another machine still clones', () => {
  const dir = tempDir('ctm-wpb-rename-');
  const dbPath = path.join(dir, 'task-manager.db');
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    // Boot 1 — this machine under its old hostname.
    const before = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-rename-host', port: 4721, machineId: MACHINE_A });
    assert.ok(before.instance_id);
    seedSessionOwnedBy(before.instance_id, 'wpb-rename-session-1');
    seedSessionOwnedBy(before.instance_id, 'wpb-rename-session-2');
    const edgesBefore = lineageRowCount();

    // Boot 2 — the SAME machine, the SAME data dir and port, a RENAMED hostname (the
    // `<name>.local` → `host.lan` shape). computeHostFingerprint hashes hostname:port:dbPath, so the
    // fingerprint alone differs; the unchanged machine id + locator make it a rename, not a clone.
    tempDb.restartClonedDb(dbModule, dbPath);
    const after = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-renamed-host', port: 4721, machineId: MACHINE_A });
    const liveFingerprint = computeHostFingerprint({ hostname: 'wpb-renamed-host', port: 4721, dbPath: dir });
    assert.notEqual(liveFingerprint, before.host_fingerprint, 'sanity: the fingerprint verdict by itself would mint');
    assert.equal(after.clone_detected, false, 'a rename is not a clone');
    assert.equal(after.clone_reason, 'host_renamed');
    assert.equal(after.instance_id, before.instance_id, 'the instance id survives the rename');
    assert.equal(after.host_fingerprint, liveFingerprint, 'the row carries the live fingerprint');
    assert.equal(dbModule.getHostedIdentityState().cloneDetected, false);
    assert.equal(lineageRowCount(), edgesBefore, 'no lineage edge is recorded for a rename');
    assert.equal(identityRowMachineId(), MACHINE_A, 'the identity row carries the live machine id');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'instance-id.json'), 'utf8')).hostFingerprint, liveFingerprint);
    // The sessions are still this instance's own — nothing to claim, nothing parked.
    for (const sessionId of ['wpb-rename-session-1', 'wpb-rename-session-2']) {
      assert.equal(sessionRow(sessionId).current_owner_instance_id, before.instance_id, `${sessionId}: still owned`);
      assert.equal(taskRow(sessionId).status, 'running', `${sessionId}: still restorable`);
    }
    assert.deepEqual(dbModule.listStartupTasks().map(row => row.ctm_session_id).sort(),
      ['wpb-rename-session-1', 'wpb-rename-session-2']);

    // Boot 3 — the same data dir on ANOTHER machine: a different machine id is still a clone.
    tempDb.restartClonedDb(dbModule, dbPath);
    const moved = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-other-machine', port: 4721, machineId: MACHINE_B });
    assert.equal(moved.clone_detected, true, 'a fingerprint change on a different machine id still mints');
    assert.notEqual(moved.instance_id, before.instance_id);
    assert.equal(Number(lineageEdge(before.instance_id).cross_host), 1, 'and the edge is cross-host');
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test('a same-host reboot backfills machine_id on a row written before the column existed', () => {
  const dir = tempDir('ctm-wpb-backfill-');
  const dbPath = path.join(dir, 'task-manager.db');
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const first = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-backfill-host', port: 4723, machineId: MACHINE_A });
    assert.equal(identityRowMachineId(), MACHINE_A, 'the minting boot wrote the id');

    // Simulate the row an older build left behind: the column exists (hosted ALTER) but is empty.
    core().prepare("UPDATE instance_identity SET machine_id = ''").run();
    tempDb.restartClonedDb(dbModule, dbPath);
    const second = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-backfill-host', port: 4723, machineId: MACHINE_A });

    assert.equal(second.clone_detected, false, 'a same-host reboot never mints');
    assert.equal(second.instance_id, first.instance_id);
    assert.equal(identityRowMachineId(), MACHINE_A, 'the same-host boot backfilled the live machine id');

    // The id lives in its column only — it is not exported on the boot snapshot or on
    // getHostedIdentityState() (both feed the instance manifest / sync payloads).
    for (const [label, state] of [['getOrCreateInstanceIdentity()', second], ['getHostedIdentityState()', dbModule.getHostedIdentityState()]]) {
      assert.equal(Object.prototype.hasOwnProperty.call(state, 'machine_id'), false, `${label} must not expose machine_id`);
      assert.equal(JSON.stringify(state).includes(MACHINE_A), false, `${label} must not carry the hash at all`);
    }
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test("an UNKNOWN prior machine id falls back to today's fingerprint verdict (both ways)", () => {
  const dir = tempDir('ctm-wpb-unknown-');
  const dbPath = path.join(dir, 'task-manager.db');
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-unknown-host', port: 4724, machineId: MACHINE_A });

    // (a) A prior row with NO machine id (legacy) and a FOREIGN fingerprint: the fingerprint
    //     verdict runs verbatim ⇒ 1. The identity file is removed so the boot re-mints.
    tempDb.restartClonedDb(dbModule, dbPath);
    core().prepare('DELETE FROM instance_identity').run();
    core().prepare(
      "INSERT INTO instance_identity (instance_id, created_at, host_fingerprint, source, machine_id) VALUES (?, ?, ?, 'generated', '')"
    ).run('wpb-unknown-prior', '2026-10-01T00:00:00.000Z', 'fingerprint-of-another-machine');
    fs.rmSync(path.join(dir, 'instance-id.json'), { force: true });

    const foreign = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-unknown-host', port: 4724, machineId: MACHINE_A });
    assert.equal(foreign.clone_detected, true, 'sanity: the missing identity file re-mints');
    assert.equal(foreign.prior_instance_id, 'wpb-unknown-prior');
    assert.equal(Number(lineageEdge('wpb-unknown-prior').cross_host), 1,
      "no machine id on either prior row ⇒ the stored fingerprint still decides (1)");

    // (b) The same shape with a fingerprint that IS this host's ⇒ 0, exactly as for a same-host re-mint.
    tempDb.restartClonedDb(dbModule, dbPath);
    const liveFingerprint = computeHostFingerprint({ hostname: 'wpb-unknown-host', port: 4724, dbPath: dir });
    core().prepare('DELETE FROM instance_identity').run();
    core().prepare(
      "INSERT INTO instance_identity (instance_id, created_at, host_fingerprint, source, machine_id) VALUES (?, ?, ?, 'generated', '')"
    ).run('wpb-unknown-same-host-prior', '2026-10-01T00:00:00.000Z', liveFingerprint);

    const sameHost = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpb-unknown-host', port: 4724, machineId: MACHINE_A });
    assert.equal(sameHost.clone_detected, true, 'sanity: the identity-file/db id mismatch re-mints');
    assert.equal(sameHost.prior_instance_id, 'wpb-unknown-same-host-prior');
    assert.equal(Number(lineageEdge('wpb-unknown-same-host-prior').cross_host), 0,
      "no machine id on either prior row ⇒ the stored fingerprint still decides (0)");
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

// ── The READ side ───────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The WRITE side (restampOwnerLineage) has honoured cross_host from the start; until now the READ side
// did not: db.isSameOwnerLineage / db.getOwnerLineageComponent selected only the two id columns and
// traversed every edge, so on a cloned DB the SOURCE machine's ids still read as this host's own for
// all nine consumers — image-draft gates, media-store boot normalization
// workspace-binding expansion, _sessionOwnerDecision, resume-origin labels and
// sameHostInstanceIds. These two tests pin the verdicts the shared closure now returns through
// the DB wrappers: the clone case (different machine id ⇒ the source id is foreign) and the
// same-machine rename (equal machine id ⇒ still this host's own history).

test('a cross-host clone boot reads the source machine\'s id as foreign, not this host\'s lineage', () => {
  const dir = tempDir('ctm-wpc-cross-host-read-');
  const dbPath = path.join(dir, 'task-manager.db');
  // restartClonedDb (the H-4-sanctioned reboot path) verifies CTM_DATA_DIR names the clone parent.
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    // Boot 1 — the machine this data dir was created on.
    const source = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpc-source-host', port: 4731, machineId: MACHINE_A });
    assert.ok(source.instance_id);

    // Boot 2 — the SAME data dir booted on ANOTHER machine (box B): the identity re-mints and
    // records the edge as cross-host, because both sides know their machine id and they differ.
    tempDb.restartClonedDb(dbModule, dbPath);
    const clone = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpc-clone-host', port: 4731, machineId: MACHINE_B });
    assert.equal(clone.clone_detected, true, 'sanity: the copied DB re-minted');
    assert.notEqual(clone.instance_id, source.instance_id);
    assert.equal(Number(lineageEdge(source.instance_id).cross_host), 1, 'sanity: the edge is cross-host');

    assert.equal(dbModule.isSameOwnerLineage(source.instance_id, clone.instance_id), false,
      "the source machine's id is not this clone's owner lineage");
    assert.equal(dbModule.isSameOwnerLineage(clone.instance_id, clone.instance_id), true,
      'the clone still reads its own id as its own');
    const component = dbModule.getOwnerLineageComponent(clone.instance_id);
    assert.ok(component.includes(clone.instance_id), 'the closure contains the clone itself');
    assert.equal(component.includes(source.instance_id), false,
      '…and nothing from the machine this DB was copied from');
    const identity = require('../lib/instance-identity-access').getInstanceIdentity({ required: false });
    assert.ok(identity, 'the identity accessor is ready after a boot mint');
    assert.equal(identity.lineage.has(source.instance_id), false,
      'the memoized identity surface (getInstanceIdentity().lineage) excludes the source machine too');
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test('a hostname rename on the SAME machine id reads as this host\'s own lineage', () => {
  const dir = tempDir('ctm-wpc-rename-read-');
  const dbPath = path.join(dir, 'task-manager.db');
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    const before = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpc-rename-host', port: 4732, machineId: MACHINE_A });
    assert.ok(before.instance_id);

    // The same machine, the same data dir, a RENAMED hostname: the fingerprint verdict alone would
    // call this cross-host, but the unchanged machine id decides ⇒ cross_host = 0.
    // The identity file is lost first so this is a same-machine RE-MINT (a provable rename keeps
    // the id and records no edge at all — see the hostname-rename case above).
    tempDb.restartClonedDb(dbModule, dbPath);
    loseIdentityFile(dir);
    const after = dbModule.getOrCreateInstanceIdentity({ hostname: 'wpc-renamed-host', port: 4732, machineId: MACHINE_A });
    assert.equal(after.clone_detected, true, 'sanity: the rename re-minted the id');
    assert.equal(after.prior_instance_id, before.instance_id);
    assert.equal(Number(lineageEdge(before.instance_id).cross_host), 0, 'a rename on one machine is same-host');

    assert.equal(dbModule.isSameOwnerLineage(before.instance_id, after.instance_id), true,
      'a same-machine re-mint stays this host\'s own lineage — reads must not fence it off');
    const component = dbModule.getOwnerLineageComponent(after.instance_id);
    assert.ok(component.includes(after.instance_id), 'the closure contains the current id');
    assert.ok(component.includes(before.instance_id),
      '…and the pre-rename id of THIS machine (the flap class keeps claiming)');
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

// ── The startup-task READ predicate ──────────────────
// Motivating observation: a broad host-recovery run after the broker repair ended with
// listStartupTasks reporting 0 startup rows — every tab silently un-restored — while rows for that
// host existed. Its hosted instance ids, owner fields and precise prime branch were not captured,
// so this test pins the known deterministic read gap without attributing every recovery failure. A
// same-host (cross_host = 0) re-mint edge is already read as this host's own history by
// isSameOwnerLineage (the read side above) and restampOwnerLineage's comment (:1465) promises
// read-time acceptance for "a NEW row written by a peer/worker that still has the old id cached at
// the moment it runs" — yet _startupTaskRestorable compared the owner id by RAW EQUALITY. Other
// host-recovery flakes may have other causes (e.g. write-lock / FS-SQL atomicity branches) and are
// deliberately not asserted here. This test runs WITHOUT ever calling restampOwnerLineage — the DB
// exactly as an interrupted boot would leave it — and pins that the cross-host fence is
// untouched: a foreign-machine id, and a truly unrelated id, must still be refused.
test('the startup-task read accepts same-host lineage owners with no restamp, and still fences foreign/unrelated/parked/exited rows', () => {
  const dir = tempDir('ctm-d1-read-lineage-');
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    // The live identity of "this host" — the later boot of the motivating observation. No restamp
    // is ever run below.
    const local = dbModule.getOrCreateInstanceIdentity({ hostname: 'rdl-read-host', port: 4741 });
    const localId = local.instance_id;
    assert.ok(localId, 'sanity: the boot minted an instance id');

    // The lineage this host's rows may legitimately carry (three shapes):
    //  * same-host predecessor — an earlier boot's id on this host, cross_host = 0;
    //  * legacy predecessor — cross_host NULL (an edge minted before the column existed), reached
    //    TRANSITIVELY through a second NULL edge, so the closure itself must walk the chain;
    //  * foreign predecessor — cross_host = 1 (the Box B clone shape), which must stay fenced.
    insertEdge('rdl-samehost-prior', localId, 0, '2026-11-06T10:00:00.000Z');
    insertEdge('rdl-legacy-mid', localId, null, '2026-10-01T10:00:00.000Z');
    insertEdge('rdl-legacy-prior', 'rdl-legacy-mid', null, '2026-09-01T10:00:00.000Z');
    insertEdge('rdl-foreign-prior', localId, 1, '2026-10-14T20:01:54.034Z');
    // Sanity on the predicate the read must use: same-host/legacy ids are this host's own history,
    // the foreign id is another machine's, and an id no edge mentions is neither.
    assert.equal(dbModule.isSameOwnerLineage('rdl-samehost-prior', localId), true, 'sanity: cross_host = 0 is this host');
    assert.equal(dbModule.isSameOwnerLineage('rdl-legacy-prior', localId), true, 'sanity: the legacy chain is this host');
    assert.equal(dbModule.isSameOwnerLineage('rdl-foreign-prior', localId), false, 'sanity: cross_host = 1 is another machine');
    assert.equal(dbModule.isSameOwnerLineage('rdl-unrelated-owner', localId), false, 'sanity: no edge ⇒ unrelated');

    seedSessionOwnedBy('rdl-samehost-prior', 'rdl-samehost-running');
    seedSessionOwnedBy('rdl-legacy-mid', 'rdl-legacy-running');
    seedSessionOwnedBy('rdl-legacy-prior', 'rdl-legacy-transitive-running');
    seedSessionOwnedBy('', 'rdl-null-owner-running');
    seedSessionOwnedBy('rdl-foreign-prior', 'rdl-foreign-running');
    seedSessionOwnedBy('rdl-unrelated-owner', 'rdl-unrelated-running');
    seedSessionOwnedBy('rdl-samehost-prior', 'rdl-samehost-parked', { status: 'parked', parkReason: 'foreign-clone' });
    seedSessionOwnedBy('rdl-samehost-prior', 'rdl-samehost-exited', { status: 'exited' });

    const ownershipBefore = new Map(
      ['rdl-samehost-running', 'rdl-legacy-running', 'rdl-legacy-transitive-running', 'rdl-null-owner-running',
        'rdl-foreign-running', 'rdl-unrelated-running', 'rdl-samehost-parked', 'rdl-samehost-exited']
        .map((id) => [id, { session: sessionRow(id), task: taskRow(id) }]),
    );
    const listedIds = (opts) => dbModule.listStartupTasks(opts).map(row => row.ctm_session_id).sort();

    // (1) Default read: same-host + legacy running rows come back WITHOUT a restamp; the foreign
    //     machine's row, the unrelated owner's row, the parked row and the exited row do not.
    assert.deepEqual(listedIds(), [
      'rdl-legacy-running', 'rdl-legacy-transitive-running', 'rdl-null-owner-running', 'rdl-samehost-running',
    ], 'same-host/legacy/empty-owner running rows are restorable with no restamp');
    assert.equal(dbModule.getStartupTask('rdl-samehost-running')?.ctm_session_id, 'rdl-samehost-running',
      'getStartupTask accepts a same-host predecessor owner');
    assert.equal(dbModule.getStartupTask('rdl-legacy-transitive-running')?.ctm_session_id, 'rdl-legacy-transitive-running',
      '…including a legacy (NULL-edge) predecessor reachable transitively');
    assert.equal(dbModule.getStartupTask('rdl-foreign-running'), null,
      'a cross_host = 1 predecessor owner is still fenced');
    assert.equal(dbModule.getStartupTask('rdl-unrelated-running'), null,
      'an unrelated owner is still fenced');
    assert.equal(dbModule.getStartupTask('rdl-samehost-parked'), null,
      'the parked status branch still excludes by default');
    assert.equal(dbModule.getStartupTask('rdl-samehost-exited'), null,
      'the exited status branch still excludes by default');

    // (2) includeParked keeps its meaning: it reveals parked rows — a same-host lineage owner no
    //     longer hides them — and never exits the ownership fence.
    assert.deepEqual(listedIds({ includeParked: true }), [
      'rdl-legacy-running', 'rdl-legacy-transitive-running', 'rdl-null-owner-running',
      'rdl-samehost-parked', 'rdl-samehost-running',
    ], 'includeParked still reveals parked rows');
    assert.equal(dbModule.getStartupTask('rdl-samehost-parked', { includeParked: true })?.ctm_session_id,
      'rdl-samehost-parked', 'includeParked reveals a same-host lineage parked row');

    // (3) includeRemoteOwned keeps its meaning: foreign/unrelated owners are returned only when the
    //     caller asks for them.
    assert.deepEqual(listedIds({ includeRemoteOwned: true }), [
      'rdl-foreign-running', 'rdl-legacy-running', 'rdl-legacy-transitive-running',
      'rdl-null-owner-running', 'rdl-samehost-running', 'rdl-unrelated-running',
    ], 'includeRemoteOwned still returns foreign-owned rows');
    assert.equal(dbModule.getStartupTask('rdl-foreign-running', { includeRemoteOwned: true })?.ctm_session_id,
      'rdl-foreign-running', 'includeRemoteOwned still returns a cross-host-owned row');
    assert.equal(dbModule.getStartupTask('rdl-samehost-exited', { includeExited: true })?.ctm_session_id,
      'rdl-samehost-exited', 'includeExited still returns an exited same-host lineage row');

    // (4) The read is read-only: every owner pointer is byte-identical after all of the above.
    for (const [id, before] of ownershipBefore) {
      assert.deepEqual({ session: sessionRow(id), task: taskRow(id) }, before,
        `${id}: the read never rewrites ownership (no restamp in the reader)`);
    }
  } finally {
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

// ── The identity prime under a FOREIGN write-lock hold (a case in the quarantined
//    tests-integration/host-death-drain.test.js) ─────────────────────────────────────────────────
// The root cause the two quarantined entries kept reporting as an anonymous timeout: the boot that
// ADOPTS sessions shares its core.db with the predecessor it adopts FROM, and that predecessor is
// still ALIVE and writing the same file (its own boot writes, WAL checkpoints, db-owner repairs), so
// the cooperative write lock can genuinely be held by another PROCESS for an instant — exactly when
// the identity prime writes the new owner id and its lineage edge. Every main-thread write is
// fail-fast (db.js installs the lock with timeoutMs 0: db/parts/03-write-lock.js _openDomainHandle),
// and a busy failure at the prime is NOT a small loss: _currentHostedInstanceId() swallows it
// (db/parts/06-current-hosted.js) and answers with a port-derived id that no instance_lineage row
// connects to the predecessor's, while the identity FILE — written before the DB rows — already
// carries the minted id. Every session the predecessor owns is then unrestorable, silently, for good.
// These two cases pin both halves of the fix: the prime WAITS the hold out (bounded), and when it
// cannot, the loss is REPORTED instead of silent.
const { spawn } = require('node:child_process');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const WAIT_TIMEOUT_MS = hangGuardMsFor(__filename);
const WRITE_LOCK_MODULE_PATH = require.resolve('@memda/shared/sqlite-write-lock');
const DATABASE_MODULE_PATH = require.resolve('better-sqlite3');
// The prime's own bound is db/parts/06-current-hosted.js IDENTITY_PRIME_LOCK_WAIT_MS (2000 ms,
// ~3x the longest legitimate boot-migration hold measured). The momentary hold below must fit
// INSIDE it (this case must pass), the wedged one below must outlast it (that case must fail), and
// the lower bound is how much of the budget the prime is proven to have spent rather than failing
// fast at 0 — a ratchet on the constant in both directions.
const PRIME_BOUND_MS = 2000;
const MOMENTARY_HOLD_MS = 1200;
const PRIME_WAIT_LOWER_BOUND_MS = 1000;
const WEDGED_HOLD_MS = 30000;

// A holder in ANOTHER process, on the SAME lock path the wrapped core handle advertises — the
// foreign-holder pattern from sqlite-write-lock-churn.test.js (v2HolderSource), with the hold
// pinned to a real Atomics.wait so the process really stays parked inside the hold.
function primeLockHolderSource(lockPath, holdMs) {
  return `'use strict';
    const { createSqliteWriteLock } = require(${JSON.stringify(WRITE_LOCK_MODULE_PATH)});
    const Database = require(${JSON.stringify(DATABASE_MODULE_PATH)});
    const lock = createSqliteWriteLock(${JSON.stringify(lockPath)}, { Database, label: 'wp2b-foreign-holder', timeoutMs: 0 });
    lock(() => {
      process.stdout.write('HELD\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${JSON.stringify(holdMs)});
      process.stdout.write('RELEASED\\n');
    }, 'wp2b-foreign-holder');`;
}

function waitForHolderLine(child, marker, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`holder never printed ${marker}: ${buffer}${stderr}`)), timeoutMs);
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.includes(marker)) {
        clearTimeout(timer);
        resolve(buffer);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (!buffer.includes(marker)) reject(new Error(`holder exited (code ${code}) before ${marker}: ${buffer}${stderr}`));
    });
  });
}

function killHolder(child) {
  try { child?.kill('SIGKILL'); } catch { /* expected: the holder may already be gone */ }
}

function waitForHolderExit(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

// The id the identity FILE carries — written by ensureHostIdentity BEFORE the mint's DB rows, so a
// prime that failed at its first DB write has still left a minted id behind (that asymmetry is the
// permanent half of the loss this file pins).
function identityFileInstanceId(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'instance-id.json'), 'utf8')).instanceId;
}

test('a momentary foreign write-lock hold at the prime still records the lineage edge and keeps the predecessor rows restorable', async () => {
  const dir = tempDir('ctm-wp2b-prime-lock-');
  const dbPath = path.join(dir, 'task-manager.db');
  // restartClonedDb (the H-4-sanctioned reboot path) verifies CTM_DATA_DIR names the clone parent.
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  let holder = null;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });

    // Boot A — the predecessor that OWNS the two sessions and is still alive on this dataDir.
    const a = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2b-lock-a', port: 4821, machineId: MACHINE_A });
    seedSessionOwnedBy(a.instance_id, 'wp2b-lock-session-1');
    seedSessionOwnedBy(a.instance_id, 'wp2b-lock-session-2');
    assert.equal(dbModule.listStartupTasks().length, 2, 'sanity: the predecessor sees its own two rows');
    const lockPath = dbModule.getDomainDb('core').__sqliteWriteLockPath;
    assert.ok(lockPath, 'the core handle advertises the lock path the prime contends for');

    // Boot B of the SAME dataDir — a different host fingerprint, so a real re-mint — with the lock
    // held by another process for ~1.2 s at the exact moment its prime writes the new owner id.
    tempDb.restartClonedDb(dbModule, dbPath);
    holder = spawn(process.execPath, ['-e', primeLockHolderSource(lockPath, MOMENTARY_HOLD_MS)], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForHolderLine(holder, 'HELD', WAIT_TIMEOUT_MS);

    const b = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2b-lock-b', port: 4822, machineId: MACHINE_A });
    assert.equal(b.clone_detected, true, 'sanity: the second boot on the same dataDir re-minted');
    assert.equal(b.prior_instance_id, a.instance_id);
    assert.notEqual(b.instance_id, a.instance_id);

    const edge = lineageEdge(a.instance_id);
    assert.ok(edge, 'the re-mint recorded its lineage edge despite the foreign hold');
    assert.equal(edge.new_instance_id, b.instance_id);
    assert.equal(Number(edge.cross_host), 0, 'one machine id on both boots ⇒ a claimable (same-host) edge');

    dbModule.restampOwnerLineage({ currentId: b.instance_id });
    assert.deepEqual(
      dbModule.listStartupTasks().map((row) => row.ctm_session_id).sort(),
      ['wp2b-lock-session-1', 'wp2b-lock-session-2'],
      'the predecessor-owned rows stay restorable',
    );
  } finally {
    killHolder(holder);
    await waitForHolderExit(holder);
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});

test('a foreign write-lock hold past the prime\'s bound fails the prime and REPORTS the loss (never silent)', async () => {
  const dir = tempDir('ctm-wp2b-prime-bound-');
  const dbPath = path.join(dir, 'task-manager.db');
  const priorDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  const S = require('../db/state');
  const originalSink = S.dbErrorSink;
  let holder = null;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const a = dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2b-bound-a', port: 4831, machineId: MACHINE_A });
    seedSessionOwnedBy(a.instance_id, 'wp2b-bound-session');
    const lockPath = dbModule.getDomainDb('core').__sqliteWriteLockPath;
    tempDb.restartClonedDb(dbModule, dbPath);

    // The hold never ends inside this test (30 s ≫ the bound), so the prime MUST give up — bounded.
    holder = spawn(process.execPath, ['-e', primeLockHolderSource(lockPath, WEDGED_HOLD_MS)], { stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForHolderLine(holder, 'HELD', WAIT_TIMEOUT_MS);

    // (1) The prime spends its budget and then fails. It neither hangs on a wedged holder nor
    //     reports a wrong identity as if the mint had succeeded.
    const started = Date.now();
    assert.throws(
      () => dbModule.getOrCreateInstanceIdentity({ hostname: 'wp2b-bound-b', port: 4832, machineId: MACHINE_A }),
      { code: 'SQLITE_WRITE_LOCK_BUSY' },
      'a hold past the bound must fail the prime, not be waited out forever',
    );
    const waited = Date.now() - started;
    assert.ok(
      waited >= PRIME_WAIT_LOWER_BOUND_MS,
      `the prime must spend its bounded wait before failing (waited ${waited}ms of a ${PRIME_BOUND_MS}ms budget)`,
    );

    // (2) The lenient read every ownership check funnels through swallows that failure — and the
    //     swallow is now REPORTED, with the consequence named: the id it answers with is not the
    //     minted id the identity file carries, and no lineage edge connects the two.
    const reports = [];
    S.dbErrorSink = {
      report: (scope, error, details) => { reports.push({ scope, error, details }); },
      expected: (scope) => originalSink.expected(scope),
    };
    const fallbackId = dbModule.getCurrentHostedInstanceId();
    assert.ok(
      reports.some((entry) => entry.scope === 'db:hosted-identity:current-instance-id'),
      `the swallowed prime failure must be reported; saw ${JSON.stringify(reports.map((entry) => entry.scope))}`,
    );
    assert.ok(fallbackId, 'the lenient read still answers (compatibility) — it just is not the minted id');
    assert.notEqual(
      fallbackId, identityFileInstanceId(dir),
      'the answered id is the port-derived fallback while the identity file carries a DIFFERENT minted id',
    );
    assert.equal(
      dbModule.isSameOwnerLineage(a.instance_id, fallbackId), false,
      'so the predecessor-owned rows are unrestorable — the exact silent loss this case names',
    );
  } finally {
    S.dbErrorSink = originalSink;
    killHolder(holder);
    await waitForHolderExit(holder);
    if (priorDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = priorDataDir;
    cleanup(dir);
  }
});
