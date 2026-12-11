'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModule = require('../db');
const { computeHostFingerprint } = require('../lib/host-identity');
const {
  acquireResourceLease,
  ensureResourceLeaseSchema,
  inspectResourceLease,
  renewResourceLease,
  transferResourceLease,
} = require('../lib/resource-lease');
const { listStateClasses } = require('@memda/shared/state-classes');
const tempDb = require('../tests/helpers/temp-db');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Host rename ≠ clone: a hostname change on the same machine, port and data dir is now a
// provable RENAME that keeps the instance id. The fixtures below use a hostname change only to
// force a RE-MINT, so they lose the identity file first: with no stored host locator the rename cannot
// be proven and the fingerprint verdict re-mints exactly as before.
function loseIdentityFile(dir) {
  fs.rmSync(path.join(dir, 'instance-id.json'), { force: true });
}

function cleanup(dir) {
  try { dbModule.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function copyDatabaseSet(sourceDir, targetDir) {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    fs.copyFileSync(path.join(sourceDir, entry.name), path.join(targetDir, entry.name));
  }
}

function topLevelFunctionSource(source, functionName) {
  const signature = new RegExp(`(?:async\\s+)?function\\s+${functionName}\\b`);
  const match = signature.exec(source);
  assert.ok(match, `missing function ${functionName}`);
  const tail = source.slice(match.index + match[0].length);
  const next = /\n(?:async\s+)?function\s+[A-Za-z_$][\w$]*\b/.exec(tail);
  return source.slice(match.index, next ? match.index + match[0].length + next.index : source.length);
}

test('host identity lives outside the copyable CTM database and regenerates on clone', () => {
  const sourceDir = tempDir('ctm-host-source-');
  const cloneDir = tempDir('ctm-host-clone-');
  const previousDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0';
  try {
    const sourceDb = path.join(sourceDir, 'task-manager.db');
    tempDb.cloneDb(sourceDir, { name: 'task-manager.db', dbModule });
    const sourceIdentity = dbModule.getOrCreateInstanceIdentity();
    assert.ok(sourceIdentity.instance_id);
    assert.ok(fs.existsSync(sourceIdentity.identity_file_path));
    dbModule.upsertSession('ctm-clone-proof', {
      provider: 'codex',
      providerResumeId: 'provider-clone-proof',
      title: 'Clone proof',
      projectPath: sourceDir,
    });
    dbModule.getDb().pragma('wal_checkpoint(TRUNCATE)');
    dbModule.closeDb();

    const cloneDb = path.join(cloneDir, 'task-manager.db');
    // ctm_sessions/identity lineage live in core.db after domain flip; cloning
    // only the base file is not a database clone and cannot test clone detection.
    copyDatabaseSet(sourceDir, cloneDir);
    dbModule.initDb(cloneDb);
    const cloneIdentity = dbModule.getOrCreateInstanceIdentity();
    assert.equal(cloneIdentity.clone_detected, true);
    assert.equal(cloneIdentity.prior_instance_id, sourceIdentity.instance_id);
    assert.notEqual(cloneIdentity.instance_id, sourceIdentity.instance_id);
    assert.ok(fs.existsSync(cloneIdentity.identity_file_path));

    const session = dbModule.getSessionIdentity('ctm-clone-proof');
    assert.equal(session.ctm.origin_instance_id, sourceIdentity.instance_id);
    assert.equal(session.ctm.current_owner_instance_id, sourceIdentity.instance_id);
    const lineage = dbModule.getDb().prepare('SELECT * FROM instance_lineage WHERE prior_instance_id = ?').get(sourceIdentity.instance_id);
    assert.ok(lineage);
    dbModule.closeDb();

    dbModule.initDb(cloneDb);
    const stable = dbModule.getOrCreateInstanceIdentity();
    assert.equal(stable.instance_id, cloneIdentity.instance_id);
    assert.equal(stable.clone_detected, false);
  } finally {
    if (previousDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = previousDomainSplit;
    cleanup(sourceDir);
    cleanup(cloneDir);
  }
});

test('host identity bootstraps the external file on same-host upgrade', () => {
  const dir = tempDir('ctm-host-upgrade-');
  try {
    const dbPath = path.join(dir, 'task-manager.db');
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const first = dbModule.getOrCreateInstanceIdentity();
    assert.ok(first.instance_id);
    fs.unlinkSync(first.identity_file_path);
    dbModule.getDb().pragma('wal_checkpoint(TRUNCATE)');
    dbModule.closeDb();

    dbModule.initDb(dbPath);
    const second = dbModule.getOrCreateInstanceIdentity();
    assert.equal(second.instance_id, first.instance_id);
    assert.equal(second.clone_detected, false);
    assert.ok(fs.existsSync(second.identity_file_path));
  } finally {
    cleanup(dir);
  }
});

test('host identity stays stable across sibling domain database files', () => {
  const dir = tempDir('ctm-host-domain-');
  try {
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    const base = dbModule.getOrCreateInstanceIdentity({ hostname: 'domain-host', port: 4103 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(path.join(dir, 'core.db'));
    const core = dbModule.getOrCreateInstanceIdentity({ hostname: 'domain-host', port: 4103 });
    assert.equal(core.instance_id, base.instance_id);
    assert.equal(core.clone_detected, false);
  } finally {
    cleanup(dir);
  }
});

test('legacy database-file fingerprints migrate without changing host identity', () => {
  const dir = tempDir('ctm-host-fingerprint-upgrade-');
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const first = dbModule.getOrCreateInstanceIdentity({ hostname: 'legacy-host', port: 4104 });
    const legacyFingerprint = computeHostFingerprint({
      hostname: 'legacy-host',
      port: 4104,
      dbPath,
    });
    fs.writeFileSync(first.identity_file_path, JSON.stringify({
      instanceId: first.instance_id,
      createdAt: first.created_at,
      hostFingerprint: legacyFingerprint,
      source: 'generated',
    }));
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(dbPath);
    const migrated = dbModule.getOrCreateInstanceIdentity({ hostname: 'legacy-host', port: 4104 });
    const persisted = JSON.parse(fs.readFileSync(migrated.identity_file_path, 'utf8'));
    assert.equal(migrated.instance_id, first.instance_id);
    assert.equal(migrated.clone_detected, false);
    assert.notEqual(persisted.hostFingerprint, legacyFingerprint);
  } finally {
    cleanup(dir);
  }
});

test('hosted identity snapshots are cleared on close and cannot cross database paths', () => {
  const firstDir = tempDir('ctm-host-snapshot-first-');
  const secondDir = tempDir('ctm-host-snapshot-second-');
  try {
    tempDb.cloneDb(firstDir, { name: 'task-manager.db', dbModule });
    const first = dbModule.getOrCreateInstanceIdentity({ hostname: 'first-host', port: 4101 });
    assert.ok(first.instance_id);
    dbModule.closeDb({ checkpointMode: 'NONE' });

    tempDb.cloneDb(secondDir, { name: 'task-manager.db', dbModule });
    const second = dbModule.getOrCreateInstanceIdentity({ hostname: 'second-host', port: 4102 });
    assert.ok(second.instance_id);
    assert.notEqual(second.identity_file_path, first.identity_file_path);
    assert.notEqual(second.instance_id, first.instance_id, 'a new DB path must not reuse the prior in-memory identity snapshot');

    dbModule.closeDb({ checkpointMode: 'NONE' });
    dbModule.initDb(path.join(firstDir, 'task-manager.db'));
    const reopened = dbModule.getOrCreateInstanceIdentity({ hostname: 'first-host', port: 4101 });
    assert.equal(reopened.instance_id, first.instance_id, 'reopening the original database rebuilds its own snapshot');
    assert.notEqual(reopened.instance_id, second.instance_id);
  } finally {
    cleanup(firstDir);
    cleanup(secondDir);
  }
});

// ──────────────────────────────────────────────────────────

test('two getOrCreateInstanceIdentity calls in one process with the same host produce the same id and zero NEW lineage rows', () => {
  const dir = tempDir('ctm-host-two-calls-');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const first = dbModule.getOrCreateInstanceIdentity({ hostname: 'stable-host', port: 4110 });
    // instance_lineage is core-domain — use the domain-routed handle so this test is correct
    // regardless of ambient CTM_DB_DOMAIN_SPLIT (a bare getDb() would hit the wrong file if this
    // process's environment already has the split flag on and core fast-forward-flipped at
    // enroll, as a fresh/empty domain does).
    const lineageCountAfterFirst = dbModule.getDomainDb('core').prepare('SELECT COUNT(*) n FROM instance_lineage').get().n;
    // Second call, same process, same host/port options — the process-cached snapshot means
    // this doesn't even re-derive, but the CONTRACT (same id, no new lineage churn) must hold
    // regardless of the caching mechanism underneath.
    const second = dbModule.getOrCreateInstanceIdentity({ hostname: 'stable-host', port: 4110 });
    const lineageCountAfterSecond = dbModule.getDomainDb('core').prepare('SELECT COUNT(*) n FROM instance_lineage').get().n;
    assert.equal(second.instance_id, first.instance_id, 'same host, same process -> same instance id');
    assert.equal(second.clone_detected, false, 'a same-process, same-host re-derive must never look like a clone');
    assert.equal(lineageCountAfterSecond, lineageCountAfterFirst, 'no new lineage rows from a second in-process call');
  } finally {
    cleanup(dir);
  }
});

test('a session stamped with a lineage-PRIOR owner id is accepted as the current instance (not rejected)', () => {
  const dir = tempDir('ctm-host-lineage-accept-');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'flap-host', port: 4111 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    // Simulate a host-fingerprint flap: reopen the SAME database but request a DIFFERENT
    // hostname — ensureHostIdentity's host_fingerprint_changed mismatchReason path re-mints a
    // new instance id and records the prior -> new lineage row, the identity change this case
    // needs.
    dbModule.initDb(path.join(dir, 'task-manager.db'));
    loseIdentityFile(dir);
    const flapped = dbModule.getOrCreateInstanceIdentity({ hostname: 'flap-host-renamed', port: 4111 });
    assert.equal(flapped.clone_detected, true, 'sanity: the host/port change triggered a re-mint');
    assert.equal(flapped.prior_instance_id, original.instance_id);

    // A session that was stamped with the ORIGINAL (now-prior) instance id must be recognized
    // as owned by the CURRENT (post-flap) instance — the OWNER_MISMATCH false-positive this
    // check closes.
    assert.equal(dbModule.isSameOwnerLineage(original.instance_id, flapped.instance_id), true);
    assert.equal(dbModule.isSameOwnerLineage(flapped.instance_id, original.instance_id), true, 'symmetric: current accepted when checked against itself as candidate too');
  } finally {
    cleanup(dir);
  }
});

test('a session stamped with an UNRELATED instance id still fails ownership (no over-broad acceptance)', () => {
  const dir = tempDir('ctm-host-lineage-reject-');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const identity = dbModule.getOrCreateInstanceIdentity({ hostname: 'solo-host', port: 4112 });
    assert.equal(
      dbModule.isSameOwnerLineage('ctm-completely-unrelated-instance-id', identity.instance_id),
      false,
    );
  } finally {
    cleanup(dir);
  }
});

test('restampOwnerLineage rewrites lineage-linked owner ids to the current instance and is idempotent', () => {
  const dir = tempDir('ctm-host-restamp-');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'restamp-host', port: 4113 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(path.join(dir, 'task-manager.db'));
    loseIdentityFile(dir);
    const flapped = dbModule.getOrCreateInstanceIdentity({ hostname: 'restamp-host-renamed', port: 4113 });
    assert.equal(flapped.clone_detected, true, 'sanity: re-mint happened');
    // Cross-host lineage fence: this fixture's hostname rename is only a convenient way to
    // force a re-mint, but a renamed fingerprint is indistinguishable from a cross-machine DB copy,
    // so the minted edge records cross_host=1 and restamp would (correctly) refuse to claim. This
    // test is about SAME-HOST restamp coverage, so stamp the same-host verdict explicitly — the
    // shape a genuine same-host re-mint (e.g. identity_file_db_mismatch) produces.
    dbModule.getDomainDb('core').prepare('UPDATE instance_lineage SET cross_host = 0').run();

    // Seed a session stamped with the now-prior (stale) owner id, as if it had been created
    // by the previous identity before the flap. ctm_sessions/startup_tasks are core-domain —
    // getDomainDb('core') (not a bare getDb()) so this seeding is correct regardless of ambient
    // CTM_DB_DOMAIN_SPLIT.
    dbModule.getDomainDb('core').prepare(
      "INSERT INTO ctm_sessions (id, title, current_owner_instance_id, execution_host_instance_id, origin_instance_id) VALUES (?, ?, ?, ?, ?)"
    ).run('restamp-session-1', 'Restamp Me', original.instance_id, original.instance_id, original.instance_id);
    dbModule.addStartupTask('restamp-session-1', 'Restamp Me', 'echo', [], '/tmp');
    dbModule.getDomainDb('core').prepare(
      'UPDATE startup_tasks SET current_owner_instance_id = ? WHERE ctm_session_id = ?'
    ).run(original.instance_id, 'restamp-session-1');

    const result = dbModule.restampOwnerLineage({ currentId: flapped.instance_id });
    assert.equal(result.ok, true);
    assert.equal(result.restamped.ctm_sessions, 1);
    assert.equal(result.restamped.startup_tasks, 1);
    assert.equal(result.restamped.ctm_sessions_execution_host, 1);

    const session = dbModule.getDomainDb('core').prepare(
      'SELECT current_owner_instance_id, execution_host_instance_id, origin_instance_id FROM ctm_sessions WHERE id = ?'
    ).get('restamp-session-1');
    assert.equal(session.current_owner_instance_id, flapped.instance_id);
    assert.equal(session.execution_host_instance_id, flapped.instance_id,
      'the stale execution_host_instance_id (the live owner_mismatch bug) is re-stamped too');
    assert.equal(session.origin_instance_id, original.instance_id,
      'origin_instance_id is historical provenance and must never be rewritten by the restamp');
    const task = dbModule.getDomainDb('core').prepare('SELECT current_owner_instance_id FROM startup_tasks WHERE ctm_session_id = ?').get('restamp-session-1');
    assert.equal(task.current_owner_instance_id, flapped.instance_id);

    // Idempotent: running it again finds nothing left to restamp.
    const second = dbModule.restampOwnerLineage({ currentId: flapped.instance_id });
    assert.equal(second.restamped.ctm_sessions, 0);
    assert.equal(second.restamped.startup_tasks, 0);
    assert.equal(second.restamped.ctm_sessions_execution_host, 0);
  } finally {
    cleanup(dir);
  }
});

test('restampOwnerLineage kill switch CTM_OWNER_LINEAGE_RESTAMP=0 skips the migration entirely', () => {
  const dir = tempDir('ctm-host-restamp-killswitch-');
  const previous = process.env.CTM_OWNER_LINEAGE_RESTAMP;
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const original = dbModule.getOrCreateInstanceIdentity({ hostname: 'killswitch-host', port: 4114 });
    dbModule.closeDb({ checkpointMode: 'NONE' });

    dbModule.initDb(path.join(dir, 'task-manager.db'));
    loseIdentityFile(dir);
    const flapped = dbModule.getOrCreateInstanceIdentity({ hostname: 'killswitch-host-renamed', port: 4114 });
    assert.equal(flapped.clone_detected, true, 'sanity: re-mint happened');

    dbModule.getDomainDb('core').prepare(
      "INSERT INTO ctm_sessions (id, title, current_owner_instance_id) VALUES (?, ?, ?)"
    ).run('killswitch-session-1', 'Should Not Restamp', original.instance_id);

    process.env.CTM_OWNER_LINEAGE_RESTAMP = '0';
    const result = dbModule.restampOwnerLineage({ currentId: flapped.instance_id });
    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    const session = dbModule.getDomainDb('core').prepare('SELECT current_owner_instance_id FROM ctm_sessions WHERE id = ?').get('killswitch-session-1');
    assert.equal(session.current_owner_instance_id, original.instance_id, 'kill switch left the stale owner id untouched');
  } finally {
    if (previous === undefined) delete process.env.CTM_OWNER_LINEAGE_RESTAMP;
    else process.env.CTM_OWNER_LINEAGE_RESTAMP = previous;
    cleanup(dir);
  }
});

test('resource lease transfer uses a fencing generation and stopped-resource gate', () => {
  const d = new Database(':memory:');
  try {
    ensureResourceLeaseSchema(d);
    assert.deepEqual(
      acquireResourceLease(d, {
        resourceType: 'ctm_session',
        resourceId: 'session-1',
        holderInstanceId: 'mac',
      }),
      { ok: true, acquired: true, generation: 1 }
    );
    const live = transferResourceLease(d, {
      resourceType: 'ctm_session',
      resourceId: 'session-1',
      newHolderInstanceId: 'box-a',
      expectedGeneration: 1,
      requireStopped: true,
    });
    assert.equal(live.ok, false);
    assert.equal(live.code, 'LIVE_RESOURCE_NOT_STOPPED');

    const transferred = transferResourceLease(d, {
      resourceType: 'ctm_session',
      resourceId: 'session-1',
      newHolderInstanceId: 'box-a',
      expectedGeneration: 1,
      requireStopped: true,
      stoppedConfirmed: true,
    });
    assert.equal(transferred.ok, true);
    assert.equal(transferred.generation, 2);

    const stale = transferResourceLease(d, {
      resourceType: 'ctm_session',
      resourceId: 'session-1',
      newHolderInstanceId: 'mac',
      expectedGeneration: 1,
      stoppedConfirmed: true,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'LEASE_GENERATION_STALE');
    assert.equal(renewResourceLease(d, {
      resourceType: 'ctm_session',
      resourceId: 'session-1',
      holderInstanceId: 'mac',
      generation: 2,
    }).ok, false);
    assert.equal(renewResourceLease(d, {
      resourceType: 'ctm_session',
      resourceId: 'session-1',
      holderInstanceId: 'box-a',
      generation: 2,
    }).ok, true);

    const lease = inspectResourceLease(d, { resourceType: 'ctm_session', resourceId: 'session-1' });
    assert.equal(lease.holderInstanceId, 'box-a');
    assert.equal(lease.generation, 2);
  } finally {
    d.close();
  }
});

test('state class registry exposes convergent, divergent, and host-local ownership rules', () => {
  const classes = listStateClasses();
  const byId = new Map(classes.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('external_source_record').syncPlane, 'convergent');
  assert.equal(byId.get('live_execution').syncPlane, 'divergent');
  assert.equal(byId.get('side_effect_action').ownership, 'single_responder');
  assert.equal(byId.get('host_identity').storage, 'outside_replicable_store');
  assert.equal(byId.get('ingestion_cursor').storage, 'host_local');
});

test('server and client source contain live identity proof and owner-mismatch diagnostics (non-blocking)', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const clientSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  // OWNER_MISMATCH and readOnlyMirror survive as REPORTING literals (structured result from
  // _sessionOwnerDecision, and the always-false payload field for older clients) — the
  // identity-proof machinery below this test's original scope is untouched.
  assert.match(serverSource, /OWNER_MISMATCH/);
  assert.match(serverSource, /serverHelloPayload[\s\S]*instance:/);
  assert.match(serverSource, /\/api\/instance\/source-ledger/);
  assert.match(clientSource, /identity-mismatch-banner/);
  assert.match(clientSource, /Why am I seeing this\?/);
  assert.match(clientSource, /readOnlyMirror/);
});

// Instance identity boot order: remove the "Viewing read-only"
// mirror gate entirely rather than repair the boot-order bug that made it misfire on every
// session. These tests pin the NEW contract — no code path may refuse input on ownership
// grounds — while the diagnostic (addSessionDiagnostic) path stays alive.
test('the read-only mirror UI, toast, and CSS are fully removed', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const clientSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const sessionSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'memda-session.js'), 'utf8');
  assert.doesNotMatch(clientSource, /Viewing read-only/);
  assert.doesNotMatch(serverSource, /Viewing read-only/);
  assert.doesNotMatch(clientSource, /_sessionReadOnlyMirror/);
  assert.doesNotMatch(clientSource, /_handleReadOnlyMirrorBlocked/);
  assert.doesNotMatch(clientSource, /_ownerLabelForSession/);
  assert.doesNotMatch(clientSource, /session-owner-chip readonly/);
  assert.doesNotMatch(clientSource, /\.session-owner-chip\.readonly/);
  assert.doesNotMatch(sessionSource, /_sessionReadOnlyMirror/);
  assert.doesNotMatch(sessionSource, /_handleReadOnlyMirrorBlocked/);
  assert.doesNotMatch(sessionSource, /read_only_mirror/);
});

test('no server code path refuses input/kill/memda-message/memda-cancel/memda-permission-response on ownership grounds', () => {
  // The split moved _handleInputPrepared VERBATIM out of server.js into lib/terminal-input-prepared.js,
  // so its body reads server.js bindings as `_deps.<name>`; append the module with that seam prefix
  // stripped so the ownership-diagnostic pins below still read the real handler body.
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js')
    + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
      .replace(/\b_deps\./g, '')
      .replace(/\nmodule\.exports = [\s\S]*$/, '');
  // Every one of these handlers must call _sessionOwnerDecision only to feed the
  // non-blocking _emitOwnerMismatchDiagnostic helper — never to gate/return early on
  // OWNER_MISMATCH. (_emitOwnerMismatchDiagnostic no longer takes a `ws`
  // argument and never pings the client — public/ is a boot snapshot, so an already-open
  // tab may still run the OLD client whose onOwnerMismatch latches readonly state.)
  const inputWindow = topLevelFunctionSource(serverSource, '_handleInputPrepared');
  assert.match(inputWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision\)/);
  assert.doesNotMatch(inputWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision, ws\)/);
  assert.doesNotMatch(inputWindow, /if \(!ownerDecision\.ok\)\s*\{\s*\n\s*_sendOwnerMismatchWs/);

  // The kill body this window
  // pins is the exported `closeSessionByOwner` (`handleKillAsync` is now lookup + delegation).
  const killWindow = topLevelFunctionSource(serverSource, 'closeSessionByOwner');
  assert.match(killWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision\)/);
  assert.doesNotMatch(killWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision, ws\)/);
  assert.doesNotMatch(killWindow, /if \(!ownerDecision\.ok\)\s*\{\s*\n\s*_sendOwnerMismatchWs/);

  const cancelWindow = topLevelFunctionSource(serverSource, 'handleMemdaCancel');
  assert.match(cancelWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision\)/);
  assert.doesNotMatch(cancelWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision, ws\)/);
  assert.doesNotMatch(cancelWindow, /if \(!ownerDecision\.ok\)\s*\{\s*\n\s*_sendOwnerMismatchWs/);

  const permissionWindow = topLevelFunctionSource(serverSource, 'handleMemdaPermissionResponse');
  assert.match(permissionWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision\)/);
  assert.doesNotMatch(permissionWindow, /_emitOwnerMismatchDiagnostic\(ownerDecision, ws\)/);
  assert.doesNotMatch(permissionWindow, /if \(!ownerDecision\.ok\)\s*\{\s*\n\s*_sendOwnerMismatchWs/);

  // No caller anywhere in the file still short-circuits on OWNER_MISMATCH, and the WS
  // owner-mismatch ping is gone entirely (it re-broke pre-restart browser tabs).
  assert.doesNotMatch(serverSource, /if \(!ownerDecision\.ok\) return _sendOwnerMismatchWs/);
  assert.doesNotMatch(serverSource, /if \(!ownerDecision\.ok\) return _sendOwnerMismatchJson/);
  assert.doesNotMatch(serverSource, /throw new Error\('OWNER_MISMATCH'\)/);
  assert.doesNotMatch(serverSource, /_sendOwnerMismatchWs/);
  assert.doesNotMatch(serverSource, /_ownerMismatchPayload/);
  assert.doesNotMatch(serverSource, /_sendOwnerMismatchJson/);
  assert.doesNotMatch(serverSource, /function _emitOwnerMismatchDiagnostic\(decision, ws\)/);
});

test('SESSION_ID_REQUIRED still short-circuits the request; OWNER_MISMATCH never does', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // The helper distinguishing the two failure kinds must exist and be used at every
  // rewritten call site alongside _emitOwnerMismatchDiagnostic.
  assert.match(serverSource, /function _ownerDecisionInvalidRequest\(decision\)/);
  const emitCount = (serverSource.match(/_emitOwnerMismatchDiagnostic\(ownerDecision\)/g) || []).length;
  const guardCount = (serverSource.match(/_ownerDecisionInvalidRequest\(ownerDecision\)/g) || []).length;
  assert.ok(emitCount > 0, 'expected at least one _emitOwnerMismatchDiagnostic(ownerDecision) call site');
  // Every call site that emits the diagnostic must also be guarded by the invalid-request
  // check (each `if (!ownerDecision.ok) { ... }` block contains both).
  assert.ok(guardCount >= emitCount, `expected _ownerDecisionInvalidRequest guard at every _emitOwnerMismatchDiagnostic site (guards=${guardCount}, emits=${emitCount})`);

  // apiResumeSession (an HTTP JSON site) must respond 400 for SESSION_ID_REQUIRED.
  const resumeWindow = serverSource.slice(
    serverSource.indexOf('function apiResumeSession'),
    serverSource.indexOf('function apiResumeSession') + 1400,
  );
  assert.match(resumeWindow, /_ownerDecisionInvalidRequest\(ownerDecision\)\) return sendJsonResponse\(res, 400, \{ ok: false, error: 'SESSION_ID_REQUIRED' \}\)/);
});

test('an ownership mismatch still emits exactly one diagnostic record via the existing sinks', () => {
  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const helper = serverSource.slice(
    serverSource.indexOf('function _emitOwnerMismatchDiagnostic'),
    serverSource.indexOf('function _emitOwnerMismatchDiagnostic') + 1200,
  );
  assert.match(helper, /dbModule\.addSessionDiagnostic\?\.\(/);
  assert.match(helper, /sessionId,/);
  assert.match(helper, /ownerInstanceId: decision\.owner\?\.instanceId \|\| ''/);
  assert.match(helper, /currentInstanceId: decision\.currentInstanceId \|\| ''/);
  // No new table/endpoint — reuses addSessionDiagnostic (session_diagnostics/ctm_runtime_events).
  assert.doesNotMatch(helper, /CREATE TABLE/);
});
