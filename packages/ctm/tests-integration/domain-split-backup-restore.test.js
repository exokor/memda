'use strict';
// A BACKUP IS A SET, NOT A FILE. Once a domain flips, its tables live only in a sibling file
// (core.db / telemetry.db) and the base copies are renamed _retired_split__* — then DROPPED by
// phase-5 reclaim. A backup that captures only task-manager.db therefore captures a base with no
// live core tables at all: restoring it silently loses every session, prompt and folder. This
// suite pins the fix — backup/list/delete/restore all operate on the whole set — and pins that
// pre-split installs still behave exactly as before (base-only, no sibling members).
//
// Isolated temp DBs + temp backup dirs; never bare db.initDb(); never the real DB path.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mig = require('../lib/domain-split-migration.js');
const ownerAuthStore = require('../lib/owner-auth-store.js');
const { testFetch } = require('../../../tools/test-http');

// db.js resolves DATA_DIR (and with it DEFAULT_IMAGES_DIR) at module load, so redirecting it
// needs the require-cache bust — the same pattern tests/r4-8-list-backups-async.test.js uses.
// Without it these tests tar the developer's ~/.memda/data/images into a temp backup dir
// on every createBackup.
let db = null;
let dataRoot = '';

before(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-bk-dataroot-'));
  process.env.CTM_DATA_DIR = path.join(dataRoot, 'data');
  fs.mkdirSync(process.env.CTM_DATA_DIR, { recursive: true });
  delete require.cache[require.resolve('../db')];
  db = require('../db');
});

after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch {}
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  if (dataRoot) { try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch {} }
});

function withSavedSplitEnv(fn) {
  const saved = process.env.CTM_DB_DOMAIN_SPLIT;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = saved;
  }
}

function freshInstall(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const base = path.join(dir, 'task-manager.db');
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  return { dir, base, backupDir };
}

// With the split enabled, a FRESH install enrolls at first initDb() and, having zero rows, flips
// both extractable domains immediately — so its core tables live in core.db from the very first
// boot. Seeds must therefore go through the flip-aware handle, never the raw base handle.
function seedFlippedInstall(base) {
  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  db.initDb(base);
  assert.deepEqual(mig.listFlippedDomains(db.getDb()).sort(), ['core', 'telemetry'],
    'precondition: a fresh default-on install is already flipped');
  db.getDomainDb('core').prepare("INSERT INTO ctm_sessions (id, title) VALUES ('bk-s1', 'Backup Session')").run();
  db.getDomainDb('core').prepare(`INSERT INTO ctm_runtime_goals (
    goal_id, ctm_session_id, source_runtime_turn_id, objective_text, objective_hash,
    contract_json, created_at_ms, updated_at_ms
  ) VALUES ('bk-goal-1', 'bk-s1', 'bk-turn-1', 'Durable backup objective',
    'bk-objective-hash', '{}', 1000, 1000)`).run();
  db.getDomainDb('telemetry').prepare("INSERT INTO session_diagnostics (session_id, event, details_json) VALUES ('bk-s1', 'test', '{}')").run();
  db.closeDb({ checkpointMode: 'NONE' });
}

function fakeOwnerConfig(label) {
  return {
    fingerprint: `fake-owner-fingerprint-${label}`,
    issuer: `https://login.fake.test/${label}`,
    tenantId: `fake-owner-tenant-${label}`,
    clientId: `fake-owner-client-${label}`,
    instanceId: `fake-owner-instance-${label}`,
    origin: `https://ctm-${label}.fake.test`,
    sessionAbsoluteMs: 60 * 60 * 1000,
    sessionIdleMs: 30 * 60 * 1000,
  };
}

function seedFakeOwnerAuth(handle, label, { generation, configGeneration } = {}) {
  const now = Date.now();
  const config = fakeOwnerConfig(label);
  const token = `fake-owner-token-${label}`;
  const enrollmentId = `fake-owner-enrollment-${label}`;
  const tokenHash = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
  handle.prepare(`INSERT OR REPLACE INTO ctm_owner_binding (
    id, active, generation, config_generation, config_fingerprint,
    issuer, tenant_id, client_id, instance_id, origin,
    session_absolute_ms, session_idle_ms, subject, bound_at, updated_at
  ) VALUES (1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(generation, configGeneration, config.fingerprint, config.issuer, config.tenantId,
      config.clientId, config.instanceId, config.origin, config.sessionAbsoluteMs,
      config.sessionIdleMs, `fake-owner-subject-${label}`, now, now);
  handle.prepare(`INSERT INTO ctm_owner_sessions (
    id, token_hash, owner_generation, instance_id, origin, client_id,
    created_at, last_activity_at, idle_expires_at, absolute_expires_at,
    revoked_at, csrf_token, display_label
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
    .run(`fake-owner-session-${label}`, tokenHash, generation, config.instanceId,
      config.origin, config.clientId, now, now, now + 30 * 60 * 1000,
      now + 60 * 60 * 1000, `fake-owner-csrf-${label}`, `Fake Owner ${label}`);
  handle.prepare(`INSERT INTO ctm_owner_enrollments (
    id, issuer, tenant_id, client_id, instance_id, origin, config_generation,
    created_at, expires_at, consumed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
    .run(enrollmentId, config.issuer, config.tenantId, config.clientId,
      config.instanceId, config.origin, configGeneration, now, now + 5 * 60 * 1000);
  handle.prepare(`INSERT INTO ctm_owner_oidc_transactions (
    id, state_hash, browser_cookie_hash, nonce, code_verifier, status,
    issuer, tenant_id, client_id, instance_id, origin, config_generation,
    return_path, surface, enrollment_id, created_at, expires_at
  ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, '/', 'desktop', ?, ?, ?)`)
    .run(`fake-owner-oidc-${label}`,
      crypto.createHash('sha256').update(`fake-owner-state-${label}`).digest('hex'),
      crypto.createHash('sha256').update(`fake-owner-cookie-${label}`).digest('hex'),
      `fake-owner-nonce-${label}`, `fake-owner-verifier-${label}`,
      config.issuer, config.tenantId, config.clientId, config.instanceId,
      config.origin, configGeneration, enrollmentId, now, now + 5 * 60 * 1000);
  handle.prepare(`INSERT INTO ctm_owner_candidates (
    id, enrollment_id, issuer, subject, tenant_id, client_id, display_label,
    verified_at, expires_at, consumed_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
    .run(`fake-owner-candidate-${label}`, enrollmentId, config.issuer,
      `fake-owner-candidate-subject-${label}`, config.tenantId, config.clientId,
      `Fake Owner Candidate ${label}`, now, now + 2 * 60 * 1000);
  return { token, tokenHash, binding: ownerAuthStore.getOwnerBinding(handle) };
}

function advanceFakeOwnerBinding(handle, label, { generation, configGeneration } = {}) {
  const now = Date.now();
  const config = fakeOwnerConfig(label);
  const result = handle.prepare(`UPDATE ctm_owner_binding SET active = 0, generation = ?,
    config_generation = ?, config_fingerprint = ?, issuer = ?, tenant_id = ?,
    client_id = ?, instance_id = ?, origin = ?, session_absolute_ms = ?,
    session_idle_ms = ?, subject = NULL, bound_at = NULL, updated_at = ? WHERE id = 1`)
    .run(generation, configGeneration, config.fingerprint, config.issuer,
      config.tenantId, config.clientId, config.instanceId, config.origin,
      config.sessionAbsoluteMs, config.sessionIdleMs, now);
  assert.equal(result.changes, 1, 'precondition: trusted owner binding exists before restore');
  handle.prepare('UPDATE ctm_owner_sessions SET revoked_at = COALESCE(revoked_at, ?)').run(now);
  handle.prepare('DELETE FROM ctm_owner_oidc_transactions').run();
  handle.prepare('DELETE FROM ctm_owner_candidates').run();
  handle.prepare('DELETE FROM ctm_owner_enrollments').run();
  return ownerAuthStore.getOwnerBinding(handle);
}

test('the CTM_DB_DOMAIN_SPLIT=0 kill switch still yields an unsplit install with a base-only backup', () => {
  withSavedSplitEnv(() => {
    const { dir, base, backupDir } = freshInstall('ctm-bk-killswitch-');
    try {
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });
      assert.ok(!fs.existsSync(path.join(dir, 'core.db')), 'kill switch means no sibling files at all');
      const res = db.createBackupSync('unit');
      assert.deepEqual(res.domainFiles, [], 'nothing to capture beyond the base');
      const listed = db.listBackups().find(b => b.name === res.backupName);
      assert.ok(listed, 'base backup is listed');
      assert.deepEqual(listed.domainFiles, []);
      assert.equal(
        db.getDb().prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='ctm_sessions'").get().n, 1,
        'unsplit install keeps its core tables in the base file',
      );
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('an EXISTING install with data migrates on its own: enroll -> bounded copy -> flip, with rows intact and captured by the next backup', () => {
  withSavedSplitEnv(() => {
    const { dir, base, backupDir } = freshInstall('ctm-bk-upgrade-');
    try {
      // An install created before the split existed (the `npx create-memda` upgrade case).
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      db.initDb(base);
      const ins = db.getDb().prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)');
      for (let i = 0; i < 40; i++) ins.run(`up-s${i}`, `Session ${i}`);
      db.closeDb({ checkpointMode: 'NONE' });

      // Upgrade: same DB, split now enabled, no other operator action. Boot enrolls; the coop
      // driver's bounded steps do the rest — this is the path every existing install takes.
      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });
      let guard = 0;
      while (db.advanceDomainSplitMigration({ batchSize: 7 }).done !== true) {
        if (++guard > 500) throw new Error('auto-driver failed to converge');
      }
      assert.deepEqual(mig.listFlippedDomains(db.getDb()).sort(), ['core', 'telemetry'],
        'the driver carried an existing install all the way to flipped without help');
      assert.equal(
        db.getDomainDb('core').prepare('SELECT COUNT(*) n FROM ctm_sessions').get().n, 40,
        'every pre-existing row survived the copy',
      );

      const res = db.createBackupSync('unit');
      assert.deepEqual(res.domainFiles.map(n => n.replace(/-.*$/, '')).sort(), ['core', 'telemetry'],
        'and the post-migration backup captures the files the data moved into');
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('a post-flip backup captures core.db + telemetry.db as members of the same set, and delete retires the whole set', () => {
  withSavedSplitEnv(() => {
    const { dir, base, backupDir } = freshInstall('ctm-bk-set-');
    try {
      seedFlippedInstall(base);
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });

      const res = db.createBackupSync('unit');
      assert.deepEqual(
        res.domainFiles.map(n => n.replace(/-.*$/, '')).sort(), ['core', 'telemetry'],
        'both live sibling files are captured alongside the base',
      );
      for (const name of res.domainFiles) {
        assert.ok(fs.existsSync(path.join(backupDir, name)), `${name} written to the backup dir`);
      }

      const listed = db.listBackups().find(b => b.name === res.backupName);
      assert.deepEqual(listed.domainFiles.map(m => m.domain).sort(), ['core', 'telemetry'],
        'listBackups reports the set members so an operator can see the backup is complete');

      // Pruning must take the members with it — otherwise multi-GB telemetry snapshots leak
      // into the backup dir forever (cleanOldBackups only ever sees base names again).
      db.deleteBackup(res.backupName);
      assert.ok(!fs.existsSync(path.join(backupDir, res.backupName)), 'base removed');
      for (const name of res.domainFiles) {
        assert.ok(!fs.existsSync(path.join(backupDir, name)), `${name} removed with the set`);
      }
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('restoring a post-flip set restores the sibling data, not just the base file', async () => {
  await withSavedSplitEnv(async () => {
    const { dir, base, backupDir } = freshInstall('ctm-bk-restore-');
    try {
      seedFlippedInstall(base);
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });
      const backupOwner = seedFakeOwnerAuth(db.dbFor('ctm_owner_binding'), 'postflip-backup', {
        generation: 5, configGeneration: 4,
      });
      const res = db.createBackupSync('unit');

      // Mutate AFTER the backup: delete the session that lives in core.db and make the
      // current owner authority newer than the backup's configuration and generations.
      db.getDomainDb('core').prepare("DELETE FROM ctm_sessions WHERE id = 'bk-s1'").run();
      db.getDomainDb('core').prepare("DELETE FROM ctm_runtime_goals WHERE goal_id = 'bk-goal-1'").run();
      const previousOwner = advanceFakeOwnerBinding(db.dbFor('ctm_owner_binding'), 'postflip-current', {
        generation: 9, configGeneration: 8,
      });
      const liveOwnerDb = db.dbFor('ctm_owner_binding');
      const liveCoreDb = db.dbFor('ctm_sessions');
      liveCoreDb.prepare("INSERT INTO ctm_sessions (id, title) VALUES ('bk-live-sentinel', 'Live sentinel')").run();
      liveOwnerDb.prepare('UPDATE ctm_owner_binding SET generation = ? WHERE id = 1')
        .run(Number.MAX_SAFE_INTEGER);
      await assert.rejects(
        () => db.restoreBackup(res.backupName),
        { code: 'CTM_OWNER_AUTHORITY_UNAVAILABLE' },
        'an exhausted live generation aborts restore before the replacement is published',
      );
      assert.equal(liveOwnerDb.prepare('SELECT generation FROM ctm_owner_binding WHERE id = 1').get().generation,
        Number.MAX_SAFE_INTEGER, 'the failed restore leaves the newer live owner row intact');
      assert.equal(liveCoreDb.prepare("SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = 'bk-live-sentinel'").get().n, 1,
        'the failed restore leaves live CTM sessions intact');
      liveOwnerDb.prepare('UPDATE ctm_owner_binding SET generation = ? WHERE id = 1')
        .run(previousOwner.generation);
      assert.equal(
        db.getDomainDb('core').prepare("SELECT COUNT(*) n FROM ctm_sessions WHERE id = 'bk-s1'").get().n, 0,
        'precondition: the row is gone from the live sibling',
      );

      const out = await db.restoreBackup(res.backupName);
      assert.deepEqual(out.restoredDomains.sort(), ['core', 'telemetry']);
      assert.equal(
        db.getDomainDb('core').prepare("SELECT COUNT(*) n FROM ctm_sessions WHERE id = 'bk-s1'").get().n, 1,
        'the row is back — restore covered the file the data actually lives in',
      );
      assert.equal(
        db.getDomainDb('core').prepare("SELECT COUNT(*) n FROM ctm_runtime_goals WHERE goal_id = 'bk-goal-1'").get().n, 1,
        'the durable goal ledger is restored with its core-domain backup member',
      );
      assert.equal(
        db.getDomainDb('telemetry').prepare("SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = 'bk-s1'").get().n, 1,
        'telemetry member restored too',
      );
      const restoredOwnerDb = db.dbFor('ctm_owner_binding');
      const restoredOwner = ownerAuthStore.getOwnerBinding(restoredOwnerDb);
      assert.equal(ownerAuthStore.resolveOwnerSession(restoredOwnerDb, {
        token: backupOwner.token,
        origin: backupOwner.binding.origin,
        instanceId: backupOwner.binding.instanceId,
        now: Date.now(),
      }).ok, false, 'a token present in the restored backup cannot authenticate');
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_sessions').get().n, 0,
        'restored owner sessions are deleted');
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_oidc_transactions').get().n, 0,
        'restored OIDC transactions and cookies are deleted');
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_candidates').get().n, 0,
        'restored enrollment candidates are deleted');
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_enrollments').get().n, 0,
        'restored enrollments are deleted');
      assert.equal(restoredOwner.active, false, 'restored owner binding is inactive');
      assert.equal(restoredOwner.subject, null);
      assert.equal(restoredOwner.boundAt, null);
      assert.ok(restoredOwner.generation > Math.max(previousOwner.generation, backupOwner.binding.generation));
      assert.ok(restoredOwner.configGeneration > Math.max(previousOwner.configGeneration, backupOwner.binding.configGeneration));
      assert.deepEqual(
        [restoredOwner.configFingerprint, restoredOwner.issuer, restoredOwner.tenantId,
          restoredOwner.clientId, restoredOwner.instanceId, restoredOwner.origin,
          restoredOwner.sessionAbsoluteMs, restoredOwner.sessionIdleMs],
        [previousOwner.configFingerprint, previousOwner.issuer, previousOwner.tenantId,
          previousOwner.clientId, previousOwner.instanceId, previousOwner.origin,
          previousOwner.sessionAbsoluteMs, previousOwner.sessionIdleMs],
        'trusted post-backup owner configuration is retained inactive',
      );
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('restore ABORTS, without touching the live install, when a flipped backup is missing a member', async () => {
  await withSavedSplitEnv(async () => {
    const { dir, base, backupDir } = freshInstall('ctm-bk-incomplete-');
    try {
      seedFlippedInstall(base);
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });
      const res = db.createBackupSync('unit');

      // Simulate a truncated/partially-copied backup set.
      const coreMember = res.domainFiles.find(n => n.startsWith('core-'));
      fs.rmSync(path.join(backupDir, coreMember), { force: true });

      await assert.rejects(
        () => db.restoreBackup(res.backupName),
        /records core as flipped but its core-\*\.db\.gz member\(s\) are missing/,
        'restoring the base alone would lose every core table — it must refuse',
      );
      // The live install is untouched and still serving.
      assert.equal(
        db.getDomainDb('core').prepare("SELECT COUNT(*) n FROM ctm_sessions WHERE id = 'bk-s1'").get().n, 1,
        'aborted restore left the live data intact',
      );
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('restoring a PRE-split backup over a flipped install moves the now-stale sibling files aside', async () => {
  await withSavedSplitEnv(async () => {
    const { dir, base, backupDir } = freshInstall('ctm-bk-legacy-');
    try {
      // A backup taken BEFORE this install ever split: the base holds the live core tables and
      // no sibling file exists. (Reproduced with the kill switch, which is exactly the state
      // every install was in before the split shipped.)
      process.env.CTM_DB_DOMAIN_SPLIT = '0';
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });
      db.getDb().prepare("INSERT INTO ctm_sessions (id, title) VALUES ('legacy-s1', 'Legacy')").run();
      const legacy = db.createBackupSync('legacy');
      assert.deepEqual(legacy.domainFiles, [], 'precondition: a pre-split backup has no members');
      db.closeDb({ checkpointMode: 'NONE' });

      // ...then the install enrolls the split. The base remains authoritative for core until
      // the bounded copy/flip below, so v39 owner state can be captured in a genuine pre-flip set.
      process.env.CTM_DB_DOMAIN_SPLIT = '1';
      db.initDb(base);
      db.setBackupDir(backupDir, { persist: false });
      assert.ok(fs.existsSync(path.join(dir, 'core.db')), 'precondition: the upgrade created sibling files');
      const backupOwner = seedFakeOwnerAuth(db.dbFor('ctm_owner_binding'), 'preflip-backup', {
        generation: 2, configGeneration: 2,
      });
      db.dbFor('ctm_runtime_goals').prepare(`INSERT INTO ctm_runtime_goals (
        goal_id, ctm_session_id, source_runtime_turn_id, objective_text, objective_hash,
        contract_json, created_at_ms, updated_at_ms
      ) VALUES ('fake-preflip-goal', 'legacy-s1', 'fake-preflip-turn', 'Fake restored goal',
        'fake-preflip-goal-hash', '{}', 1000, 1000)`).run();
      const preFlipOwnerBackup = db.createBackupSync('preflip-owner');
      assert.ok(preFlipOwnerBackup.domainFiles.length > 0,
        'the v39 pre-flip backup includes its materialized domain members');

      const copyStep = db.advanceDomainSplitMigration({ batchSize: 1000 });
      assert.equal(copyStep.domain, 'core');
      assert.equal(copyStep.phase, 'copied', 'owner tables and core rows are copied before flip');
      const flipStep = db.advanceDomainSplitMigration({ batchSize: 1000 });
      assert.equal(flipStep.domain, 'core');
      assert.equal(flipStep.step, 'flip', 'core becomes authoritative in the sibling before old-base restore');
      assert.ok(mig.listFlippedDomains(db.getDb()).includes('core'), 'precondition: core is post-flip before restore');

      seedFakeOwnerAuth(db.dbFor('ctm_owner_binding'), 'postflip-before-owner-restore', {
        generation: 7, configGeneration: 6,
      });
      const previousOwner = advanceFakeOwnerBinding(db.dbFor('ctm_owner_binding'), 'postflip-current-after-backup', {
        generation: 9, configGeneration: 8,
      });

      const ownerOut = await db.restoreBackup(preFlipOwnerBackup.backupName);
      assert.deepEqual(ownerOut.restoredDomains.sort(), preFlipOwnerBackup.domainFiles
        .map((name) => name.replace(/-.*$/, '')).sort());

      const restoredOwnerDb = db.dbFor('ctm_owner_binding');
      const restoredOwner = ownerAuthStore.getOwnerBinding(restoredOwnerDb);
      assert.equal(ownerAuthStore.resolveOwnerSession(restoredOwnerDb, {
        token: backupOwner.token,
        origin: backupOwner.binding.origin,
        instanceId: backupOwner.binding.instanceId,
        now: Date.now(),
      }).ok, false, 'the pre-flip backup token is denied by the newly authoritative base');
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_sessions').get().n, 0,
        'pre-flip owner sessions are deleted from the restored base');
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_oidc_transactions').get().n, 0);
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_candidates').get().n, 0);
      assert.equal(restoredOwnerDb.prepare('SELECT COUNT(*) AS n FROM ctm_owner_enrollments').get().n, 0);
      assert.equal(restoredOwner.active, false);
      assert.equal(restoredOwner.subject, null);
      assert.equal(restoredOwner.boundAt, null);
      assert.ok(restoredOwner.generation > Math.max(previousOwner.generation, backupOwner.binding.generation));
      assert.ok(restoredOwner.configGeneration > Math.max(previousOwner.configGeneration, backupOwner.binding.configGeneration));
      assert.deepEqual(
        [restoredOwner.configFingerprint, restoredOwner.issuer, restoredOwner.tenantId,
          restoredOwner.clientId, restoredOwner.instanceId, restoredOwner.origin,
          restoredOwner.sessionAbsoluteMs, restoredOwner.sessionIdleMs],
        [previousOwner.configFingerprint, previousOwner.issuer, previousOwner.tenantId,
          previousOwner.clientId, previousOwner.instanceId, previousOwner.origin,
          previousOwner.sessionAbsoluteMs, previousOwner.sessionIdleMs],
        'post-flip owner configuration remains authoritative on the restored base',
      );
      assert.equal(restoredOwnerDb.prepare("SELECT COUNT(*) AS n FROM ctm_sessions WHERE id = 'legacy-s1'").get().n, 1,
        'the old pre-flip owner backup still restores its CTM session');
      assert.equal(restoredOwnerDb.prepare("SELECT COUNT(*) AS n FROM ctm_runtime_goals WHERE goal_id = 'fake-preflip-goal'").get().n, 1,
        'the old pre-flip owner backup still restores its goal');

      const legacyOut = await db.restoreBackup(legacy.backupName);
      assert.deepEqual(legacyOut.restoredDomains, [], 'the original base-only backup has no sibling members');
      assert.ok(
        fs.readdirSync(dir).some(f => f.startsWith('core.db.superseded-')),
        'the pre-restore sibling is renamed aside, never deleted — a wrong restore must stay recoverable',
      );
      assert.equal(
        db.getDomainDb('core').prepare("SELECT COUNT(*) n FROM ctm_sessions WHERE id = 'legacy-s1'").get().n, 1,
        'the restored pre-split data is what the install serves after the restore',
      );
    } finally {
      try { db.closeDb({ checkpointMode: 'NONE' }); } catch {}
    }
  });
});

test('a named split backup restores persisted history identity and content without read-time mutation', async (t) => {
  const { cloneDb } = require('../tests/helpers/temp-db');
  const Database = require('better-sqlite3');
  const { readHistoryViewProof } = require('../lib/history-view-proof-reader');
  const { commitConversationBatchV2, readConversationItemsV2 } = require('../lib/conversation-store-v2');
  const { sameHistoryViewProof } = require('../public/js/history-view-proof');
  const savedDataDir = process.env.CTM_DATA_DIR;
  const savedDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const originalDb = db;
  const readers = new Set();
  let root = '';
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const errors = [];
    for (const reader of readers) {
      try { if (reader.inTransaction) reader.exec('ROLLBACK'); } catch (error) { errors.push(error); }
      try {
        reader.close();
        readers.delete(reader);
      } catch (error) { errors.push(error); }
    }
    let writerClosed = true;
    try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch (error) { writerClosed = false; errors.push(error); }
    try {
      delete require.cache[require.resolve('../db')];
      if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
      else process.env.CTM_DATA_DIR = savedDataDir;
      if (savedDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
      else process.env.CTM_DB_DOMAIN_SPLIT = savedDomainSplit;
      db = require('../db');
    } catch (error) { errors.push(error); }
    try {
      const resolvedRoot = path.resolve(root);
      const resolvedBase = path.resolve(root, 'task-manager.db');
      if (root && readers.size === 0 && writerClosed && resolvedRoot.startsWith(path.resolve(os.tmpdir()) + path.sep)
        && path.dirname(resolvedBase) === resolvedRoot && path.basename(resolvedBase) === 'task-manager.db') {
        fs.rmSync(resolvedRoot, { recursive: true, force: true });
      } else if (root && (readers.size > 0 || !writerClosed)) {
        errors.push(new Error('preserving history restore identity root because an owned database handle did not close'));
      }
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'history restore identity cleanup failed');
  };

  // Register before acquiring the root, clone, module, or any readonly handle.
  t.after(cleanup);

  try {
    originalDb.closeDb({ checkpointMode: 'NONE' });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-restore-identity-'));
    process.env.CTM_DATA_DIR = root;
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    const writer = cloneDb(root, { dbModule: db });
    const base = path.join(root, 'task-manager.db');
    const backupDir = path.join(root, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    assert.equal(db.getDbPath(), base, 'the singleton is opened on the owned clone');
    assert.equal(writer, db.getDb(), 'the clone returned the native base/firehose writer');
    db.setBackupDir(backupDir, { persist: false });

    const sessionId = 'history-restore-identity-session';
    const context = {
      serverBootId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      canonicalSessionId: sessionId,
      view: 'conversation-v4',
    };
    const item = (text) => ({
      stableKey: 'history-restore-identity-stable-key', sessionId, turnId: 'history-restore-identity-turn',
      kind: 'user_prompt', text, provider: 'claude', model: null, createdAtMs: 1_700_000_000_000,
      positionKey: '000001', provenance: 'human',
    });
    const commit = (text, offset, nowMs) => commitConversationBatchV2(writer, {
      items: [item(text)],
      cursor: {
        sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: 'history-restore-identity-source',
        byteOffset: offset, sourceSize: offset, parserVersion: 1,
      },
      nowMs,
    });
    const snapshot = () => {
      const reader = new Database(base, { readonly: true, fileMustExist: true });
      readers.add(reader);
      try {
        reader.exec('BEGIN DEFERRED');
        const changesBefore = Number(reader.prepare('SELECT total_changes() AS n').get().n);
        const inventoryBefore = reader.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
        const result = readHistoryViewProof(reader, context);
        const items = readConversationItemsV2(reader, { sessionId });
        const changesAfter = Number(reader.prepare('SELECT total_changes() AS n').get().n);
        const inventoryAfter = reader.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all();
        assert.equal(reader.inTransaction, true, 'the proof and content getters leave the caller snapshot open');
        assert.equal(changesAfter, changesBefore, 'proof and content reads do not change total_changes()');
        assert.deepEqual(inventoryAfter, inventoryBefore, 'proof and content reads add no schema objects');
        return { proof: result, items };
      } finally {
        try { if (reader.inTransaction) reader.exec('ROLLBACK'); } finally {
          reader.close();
          readers.delete(reader);
        }
      }
    };

    commit('Original durable prompt.', 100, 1_700_000_000_100);
    const beforeBackup = snapshot();
    assert.equal(beforeBackup.proof.status, 'qualified');
    assert.equal(beforeBackup.proof.proof.population, 'materialized');
    assert.equal(beforeBackup.proof.proof.orderingRevision, '2');
    assert.equal(beforeBackup.items[0]?.text, 'Original durable prompt.');
    const originalProof = beforeBackup.proof.proof;
    assert.equal(Object.isFrozen(originalProof), true, 'the qualified proof is a frozen DTO');
    const originalEpoch = originalProof.storeEpoch;
    const originalLifetime = originalProof.historyLifetimeId;

    const backup = db.createBackupSync('history-identity');
    assert.ok(backup.backupName, 'the native backup returns its actual name');
    assert.ok(fs.existsSync(path.join(backupDir, backup.backupName)), 'the named base member exists');
    assert.deepEqual(backup.domainFiles.map(name => name.replace(/-.*$/, '')).sort(), ['core', 'telemetry'],
      'the named backup includes both split-domain members');
    for (const member of backup.domainFiles) assert.ok(fs.existsSync(path.join(backupDir, member)), `the ${member} member exists`);

    commit('Corrected durable prompt.', 200, 1_700_000_000_200);
    const advanced = snapshot();
    assert.equal(advanced.proof.status, 'qualified');
    assert.equal(advanced.proof.proof.population, 'materialized');
    assert.equal(advanced.proof.proof.orderingRevision, '3');
    assert.equal(advanced.proof.proof.storeEpoch, originalEpoch);
    assert.equal(advanced.proof.proof.historyLifetimeId, originalLifetime);
    assert.equal(advanced.items[0]?.text, 'Corrected durable prompt.');

    assert.equal(readers.size, 0, 'no test-owned readonly handle survives file replacement');
    await db.restoreBackup(backup.backupName);
    assert.equal(db.getDbPath(), base, 'restore reopens the same owned clone path');

    const restored = snapshot();
    assert.equal(restored.proof.status, 'qualified');
    assert.equal(restored.proof.proof.population, 'materialized');
    assert.equal(restored.proof.proof.orderingRevision, '2');
    assert.equal(restored.proof.proof.storeEpoch, originalEpoch);
    assert.equal(restored.proof.proof.historyLifetimeId, originalLifetime);
    assert.equal(restored.items[0]?.text, 'Original durable prompt.');
    assert.equal(sameHistoryViewProof(restored.proof.proof, originalProof), true,
      'the frozen proof matches the backup under the unchanged controlled reader context');
  } finally {
    await cleanup();
  }
});

test('real server boot context distinguishes a stopped-owner named history restore', async (t) => {
  const { cloneDb, restartClonedDb } = require('../tests/helpers/temp-db');
  const { startServer } = require('../tests/helpers/server-fixture');
  const { waitFor } = require('../../../tools/wait-for');
  const Database = require('better-sqlite3');
  const { readHistoryViewProof } = require('../lib/history-view-proof-reader');
  const { commitConversationBatchV2, readConversationItemsV2 } = require('../lib/conversation-store-v2');
  const { sameHistoryViewProof } = require('../public/js/history-view-proof');
  const savedDataDir = process.env.CTM_DATA_DIR;
  const savedDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const originalDb = db;
  const readers = new Set();
  const servers = new Set();
  let root = '';
  let cleaned = false;
  let cleanupPromise = null;
  let ownedDb = null;
  let writerClosed = false;
  let globalsRestored = false;
  const ownedWriterHandles = new Set();
  let writerHandleCaptureComplete = false;
  let serverAcquisitionUncertain = false;

  // The wait ends when the group is gone (ESRCH); the hang guard bounds a group that never dies.
  const waitForServerGroupAbsent = async (server) => waitFor(() => {
    try {
      process.kill(-server.pid, 0);
      return false;
    } catch (error) {
      if (error?.code === 'ESRCH') return true;
      throw error;
    }
  }, { intervalMs: 25, label: `server group ${server.pid} absence` });

  const stopAndObserve = async (server) => {
    await server.stop();
    await waitForServerGroupAbsent(server);
    servers.delete(server);
  };

  const startOwnedServer = async (options) => {
    serverAcquisitionUncertain = true;
    const server = await startServer(options);
    servers.add(server);
    serverAcquisitionUncertain = false;
    return server;
  };

  const captureOwnedWriterHandles = () => {
    writerHandleCaptureComplete = false;
    ownedWriterHandles.add(ownedDb.getDb());
    ownedWriterHandles.add(ownedDb.getDomainDb('core'));
    ownedWriterHandles.add(ownedDb.getDomainDb('telemetry'));
    writerHandleCaptureComplete = true;
  };

  const closeOwnedWriter = () => {
    if (writerClosed) return;
    ownedDb.closeDb({ checkpointMode: 'NONE' });
    assert.equal(writerHandleCaptureComplete, true, 'every owned native writer handle was captured before close');
    for (const handle of ownedWriterHandles) {
      assert.equal(handle.open, false, 'the known owned native writer handle is actually closed');
    }
    ownedWriterHandles.clear();
    writerClosed = true;
  };

  const cleanup = async () => {
    if (cleaned) return;
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const errors = [];
      for (const reader of [...readers]) {
        try { if (reader.inTransaction) reader.exec('ROLLBACK'); } catch (error) { errors.push(error); }
        try {
          reader.close();
          readers.delete(reader);
        } catch (error) { errors.push(error); }
      }
      for (const server of [...servers]) {
        try { await stopAndObserve(server); } catch (error) { errors.push(error); }
      }
      if (serverAcquisitionUncertain) {
        errors.push(new Error('preserving real boot history root because server acquisition did not transfer ownership'));
      }
      if (!writerClosed && ownedDb) {
        try { closeOwnedWriter(); } catch (error) { errors.push(error); }
      }
      if (!globalsRestored) {
        try {
          delete require.cache[require.resolve('../db')];
          if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
          else process.env.CTM_DATA_DIR = savedDataDir;
          if (savedDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
          else process.env.CTM_DB_DOMAIN_SPLIT = savedDomainSplit;
          db = require('../db');
          globalsRestored = true;
        } catch (error) { errors.push(error); }
      }
      try {
        const resolvedRoot = path.resolve(root);
        if (root && readers.size === 0 && servers.size === 0 && !serverAcquisitionUncertain && writerClosed && writerHandleCaptureComplete
          && ownedWriterHandles.size === 0 && globalsRestored
          && resolvedRoot.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
          fs.rmSync(resolvedRoot, { recursive: true, force: true });
        } else if (root && (readers.size > 0 || servers.size > 0 || serverAcquisitionUncertain || !writerClosed || !writerHandleCaptureComplete
          || ownedWriterHandles.size > 0 || !globalsRestored)) {
          errors.push(new Error('preserving real boot history root because an owned reader, server group, or writer did not close'));
        }
      } catch (error) { errors.push(error); }
      // Name every member of the aggregate in the MESSAGE, not only in `errors`. Teardown runs
      // inside `t.after()`, so the runner records the AggregateError's message as the test's
      // refusal text and drops the member list, leaving no way to tell which
      // invariant broke (reader close, server-group absence, writer close, or a preserve report).
      if (errors.length) {
        const detail = errors.map((error) => String((error && error.message) || error)).join(' | ');
        throw new AggregateError(errors, `real boot history cleanup failed: ${detail}`);
      }
      cleaned = true;
    })();
    try { await cleanupPromise; } finally { cleanupPromise = null; }
  };

  // Register before acquiring the root, clone, module, reader, or server.
  t.after(cleanup);

  try {
    originalDb.closeDb({ checkpointMode: 'NONE' });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-real-boot-'));
    process.env.CTM_DATA_DIR = root;
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    ownedDb = db;
    writerHandleCaptureComplete = false;
    const writer = cloneDb(root, { dbModule: ownedDb });
    captureOwnedWriterHandles();
    const base = path.join(root, 'task-manager.db');
    const backupDir = path.join(root, 'backups');
    const sessionId = 'history-real-boot-session';
    const item = (text) => ({
        stableKey: 'history-real-boot-stable-key', sessionId, turnId: 'history-real-boot-turn',
        kind: 'user_prompt', text, provider: 'claude', model: null,
        createdAtMs: 1_700_000_001_000, positionKey: '000001', provenance: 'human',
      });
    const commit = (target, text, offset, nowMs) => commitConversationBatchV2(target, {
      items: [item(text)],
      cursor: {
        sourceId: `claude:${sessionId}`, provider: 'claude', sourceFingerprint: 'history-real-boot-source',
        byteOffset: offset, sourceSize: offset, parserVersion: 1,
      },
      nowMs,
    });
    commit(writer, 'Real boot durable prompt.', 100, 1_700_000_001_100);
    fs.mkdirSync(backupDir, { recursive: true });
    ownedDb.setBackupDir(backupDir, { persist: false });
    const backup = ownedDb.createBackupSync('history-real-boot');
    assert.ok(backup.backupName, 'the native named backup returns its actual name');
    assert.ok(fs.existsSync(path.join(backupDir, backup.backupName)), 'the named base member exists');
    assert.deepEqual(backup.domainFiles.map(name => name.replace(/-.*$/, '')).sort(), ['core', 'telemetry'],
      'the named backup includes both split-domain members');
    for (const member of backup.domainFiles) assert.ok(fs.existsSync(path.join(backupDir, member)), `the ${member} member exists`);
    closeOwnedWriter();

    const ping = async (server) => {
      const response = await testFetch(`${server.url}/api/diagnostics/client-health/ping`, {
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(response.status, 200, 'the real diagnostic endpoint responds successfully');
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.schemaVersion, 1);
      assert.match(body.serverBootId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      return body.serverBootId;
    };
    const snapshot = (serverBootId, { expectedRevision = '2', expectedText = 'Real boot durable prompt.' } = {}) => {
      const reader = new Database(base, { readonly: true, fileMustExist: true });
      readers.add(reader);
      try {
        reader.exec('BEGIN DEFERRED');
        const result = readHistoryViewProof(reader, {
          serverBootId, canonicalSessionId: sessionId, view: 'conversation-v4',
        });
        const items = readConversationItemsV2(reader, { sessionId });
        assert.equal(reader.inTransaction, true, 'the native proof reader leaves the caller snapshot open');
        assert.equal(result.status, 'qualified');
        assert.equal(result.proof.population, 'materialized');
        assert.equal(result.proof.orderingRevision, expectedRevision);
        assert.equal(Object.isFrozen(result.proof), true, 'the qualified proof is frozen');
        assert.equal(items[0]?.text, expectedText);
        return { proof: result.proof, items };
      } finally {
        try { if (reader.inTransaction) reader.exec('ROLLBACK'); } finally {
          reader.close();
          readers.delete(reader);
        }
      }
    };

    const bootA = await startOwnedServer({ dataDir: root, env: { CTM_DB_DOMAIN_SPLIT: '1' } });
    const bootAId = await ping(bootA);
    assert.equal(await ping(bootA), bootAId, 'two real reads identify the same boot');
    const observedA = snapshot(bootAId);
    await stopAndObserve(bootA);
    assert.equal(readers.size, 0, 'all caller-owned readers close before the stopped-owner restore');
    assert.equal(servers.size, 0, 'the owned server group is absent before the stopped-owner restore');

    writerClosed = false;
    writerHandleCaptureComplete = false;
    const correctedWriter = restartClonedDb(ownedDb, base);
    captureOwnedWriterHandles();
    commit(correctedWriter, 'Corrected real boot durable prompt.', 200, 1_700_000_001_200);
    // Retained A context is a controlled library-reader context while stopped, not live service authority.
    const corrected = snapshot(bootAId, { expectedRevision: '3', expectedText: 'Corrected real boot durable prompt.' });
    assert.equal(corrected.proof.storeEpoch, observedA.proof.storeEpoch, 'correction retains the durable store epoch');
    assert.equal(corrected.proof.historyLifetimeId, observedA.proof.historyLifetimeId, 'correction retains the durable history lifetime');
    assert.equal(readers.size, 0, 'all caller-owned readers close before backup replacement');
    assert.equal(servers.size, 0, 'no server group exists while the library restores the stopped clone');
    writerHandleCaptureComplete = false;
    await ownedDb.restoreBackup(backup.backupName);
    captureOwnedWriterHandles();
    const restored = snapshot(bootAId);
    assert.deepEqual(restored.proof, observedA.proof, 'the named library restore returns the original proof under the retained A context');
    assert.deepEqual(restored.items, observedA.items, 'the named library restore returns the original materialized items');
    assert.equal(ownedDb.getDbPath(), base, 'restore reopens the exact owned clone path');
    closeOwnedWriter();

    const bootB = await startOwnedServer({ dataDir: root, port: bootA.port, env: { CTM_DB_DOMAIN_SPLIT: '1' } });
    const bootBId = await ping(bootB);
    assert.equal(await ping(bootB), bootBId, 'two real reads identify the same replacement boot');
    assert.notEqual(bootBId, bootAId, 'two real server boots have different diagnostic identities');
    const observedB = snapshot(bootBId);
    const { serverBootId: ignoredA, ...persistedA } = observedA.proof;
    const { serverBootId: ignoredB, ...persistedB } = observedB.proof;
    assert.deepEqual(persistedB, persistedA, 'all persisted proof scalars survive the stopped-owner named restore');
    assert.deepEqual(observedB.items, observedA.items, 'the real replacement boot reads the restored materialized items');
    assert.equal(sameHistoryViewProof(observedA.proof, observedB.proof), false);
    assert.equal(sameHistoryViewProof(observedA.proof, observedA.proof), true);
    await stopAndObserve(bootB);
  } finally {
    await cleanup();
  }
});

test('domain close failures retain failed native ownership until a verified retry', async (t) => {
  const { cloneDb } = require('../tests/helpers/temp-db');
  const savedDataDir = process.env.CTM_DATA_DIR;
  const savedDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const originalDb = db;
  let root = '';
  let ownedDb = null;
  let exactOwnedDb = null;
  let base = null;
  let core = null;
  let telemetry = null;
  let captureComplete = false;
  let cleaned = false;
  let globalsRestored = false;

  const cleanup = () => {
    if (cleaned) return;
    const errors = [];
    const isExactlyClosed = (name, handle) => {
      if (!handle) {
        errors.push(new Error(`owned ${name} handle was never captured`));
        return false;
      }
      try {
        if (handle.open === false) return true;
        errors.push(new Error(`owned ${name} handle close state is unknown or still open`));
      } catch (error) { errors.push(error); }
      return false;
    };
    const closeIfKnownOpen = (name, handle) => {
      if (!handle) return;
      try {
        if (handle.open === true) handle.close();
      } catch (error) { errors.push(error); }
      isExactlyClosed(name, handle);
    };

    try { t.mock.restoreAll(); } catch (error) { errors.push(error); }
    try {
      if (!exactOwnedDb) errors.push(new Error('exact owned db module was never captured'));
      else exactOwnedDb.closeDb({ checkpointMode: 'NONE' });
    } catch (error) { errors.push(error); }
    for (const [name, handle] of [['base', base], ['core', core], ['telemetry', telemetry]]) {
      closeIfKnownOpen(name, handle);
    }
    const handlesClosed = captureComplete
      && isExactlyClosed('base', base) && isExactlyClosed('core', core) && isExactlyClosed('telemetry', telemetry);
    if (!globalsRestored) {
      try {
        delete require.cache[require.resolve('../db')];
        if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
        else process.env.CTM_DATA_DIR = savedDataDir;
        if (savedDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
        else process.env.CTM_DB_DOMAIN_SPLIT = savedDomainSplit;
        db = require('../db');
        globalsRestored = true;
      } catch (error) { errors.push(error); }
    }
    let rootRemoved = !root;
    if (root && captureComplete && handlesClosed && globalsRestored) {
      try {
        const resolvedRoot = path.resolve(root);
        if (!resolvedRoot.startsWith(path.resolve(os.tmpdir()) + path.sep)) {
          errors.push(new Error('owned domain close fault root escaped the temporary directory'));
        } else {
          fs.rmSync(resolvedRoot, { recursive: true, force: true });
          rootRemoved = true;
        }
      } catch (error) { errors.push(error); }
    } else if (root) {
      errors.push(new Error('preserving domain close fault root because owned cleanup was incomplete'));
    }
    if (!rootRemoved) errors.push(new Error('owned domain close fault root was not removed'));
    if (errors.length) throw new AggregateError(errors, 'domain close fault cleanup failed');
    cleaned = true;
  };

  // Register before acquiring the root, clone, replacement module, or native handles.
  t.after(cleanup);

  try {
    originalDb.closeDb({ checkpointMode: 'NONE' });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-domain-close-fault-'));
    process.env.CTM_DATA_DIR = root;
    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    delete require.cache[require.resolve('../db')];
    db = require('../db');
    ownedDb = db;
    exactOwnedDb = ownedDb;
    const basePath = path.join(root, 'task-manager.db');
    base = cloneDb(root, { dbModule: ownedDb });
    core = ownedDb.getDomainDb('core');
    telemetry = ownedDb.getDomainDb('telemetry');
    captureComplete = true;
    assert.equal(base, ownedDb.getDb(), 'the clone returned the actual selected base handle');
    assert.ok(base.open && core.open && telemetry.open, 'all selected native handles start open');
    assert.notEqual(base, core, 'the core sibling is a distinct native connection');
    assert.notEqual(base, telemetry, 'the telemetry sibling is a distinct native connection');
    assert.notEqual(core, telemetry, 'the two domain siblings are distinct native connections');

    const coreFault = new Error('injected core close fault');
    const telemetryFault = new Error('injected telemetry close fault');
    const realCoreClose = core.close.bind(core);
    let coreFaultCalls = 0;
    let telemetryFaultCalls = 0;
    const coreFaultSpy = t.mock.method(core, 'close', () => {
      coreFaultCalls += 1;
      throw coreFault;
    });
    const telemetryFaultSpy = t.mock.method(telemetry, 'close', () => {
      telemetryFaultCalls += 1;
      throw telemetryFault;
    });

    assert.throws(() => ownedDb.closeDb({ checkpointMode: 'NONE' }), error => {
      assert.ok(error instanceof AggregateError, 'attempt one reports both native sibling close faults');
      assert.equal(error.errors.length, 2, 'attempt one retains exactly two close faults');
      assert.ok(error.errors.includes(coreFault), 'attempt one retains the exact core fault');
      assert.ok(error.errors.includes(telemetryFault), 'attempt one retains the exact telemetry fault');
      return true;
    });
    assert.equal(coreFaultCalls, 1, 'attempt one tries core despite its synthetic native close fault');
    assert.equal(telemetryFaultCalls, 1, 'attempt one tries telemetry despite its synthetic native close fault');
    assert.ok(base.open && core.open && telemetry.open, 'attempt one leaves every native handle open');
    assert.equal(ownedDb.getDb(), base, 'attempt one leaves getDb bound to the original clone');
    assert.equal(ownedDb.getDbPath(), basePath, 'attempt one leaves getDbPath bound to the original clone');
    assert.equal(ownedDb.getDomainDb('core'), core, 'attempt one retains the failed core native owner');
    assert.equal(ownedDb.getDomainDb('telemetry'), telemetry, 'attempt one retains the failed telemetry native owner');

    coreFaultSpy.mock.restore();
    let coreRetryCalls = 0;
    const coreRetrySpy = t.mock.method(core, 'close', (...args) => {
      coreRetryCalls += 1;
      return realCoreClose(...args);
    });
    assert.throws(() => ownedDb.closeDb({ checkpointMode: 'NONE' }), error => {
      assert.ok(error instanceof AggregateError, 'attempt two reports the remaining telemetry close fault');
      assert.deepEqual(error.errors, [telemetryFault], 'attempt two retains only the telemetry fault');
      return true;
    });
    assert.equal(coreRetryCalls, 1, 'attempt two retries the previously failed core owner once');
    assert.equal(core.open, false, 'attempt two closes the recovered core owner');
    assert.ok(base.open && telemetry.open, 'attempt two preserves the still-failed telemetry and base owners');
    assert.equal(ownedDb.getDb(), base, 'attempt two preserves the original base binding');
    assert.equal(ownedDb.getDomainDb('telemetry'), telemetry, 'attempt two retains the failed telemetry owner');

    telemetryFaultSpy.mock.restore();
    assert.doesNotThrow(() => ownedDb.closeDb({ checkpointMode: 'NONE' }));
    assert.equal(coreRetryCalls, 1, 'attempt three does not retry the already-closed core owner');
    assert.equal(base.open, false, 'attempt three closes the base native owner');
    assert.equal(core.open, false, 'attempt three leaves the recovered core owner closed');
    assert.equal(telemetry.open, false, 'attempt three closes the recovered telemetry owner');
    assert.throws(() => ownedDb.getDb(), /not initialized/i, 'the fully closed module has no current base handle');
    coreRetrySpy.mock.restore();
  } finally {
    cleanup();
  }
});
