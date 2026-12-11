'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dbModule = require('../db');
const authStore = require('../lib/mobile-auth-store');
const ownerAuthStore = require('../lib/owner-auth-store');
const { migrateToV39 } = require('../lib/migrations/v39-microsoft-owner-auth');
const { loadSqliteDriver } = require('../lib/sqlite-driver');
const domainDbPaths = require('../lib/domain-db-paths');
const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const {
  initTempDb,
  initOwnerAuthDb,
  ownerConfig,
  ownerIdentity,
  createClaimedOwnerTransaction,
} = require('./helpers/mobile-auth-store-fixtures');
// The real auth wall + rule table, so the accept/reject
// verdicts below are produced by the SAME code the HTTP handler runs (lib/auth-context.js
// resolveAuthContext -> lib/auth-rules.js authorize/getHttpAuthRule), never by a re-implemented one.
const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule, hasScope } = require('../lib/auth-rules');

function closeTempDb(dir) {
  try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('Microsoft owner login cannot bootstrap ownership and enrollment candidate binding is CAS guarded', () => {
  const { db, dir } = initOwnerAuthDb();
  try {
    const initial = ownerAuthStore.reconcileOwnerConfig(db, ownerConfig());
    assert.equal(initial.binding.active, false);
    assert.equal(initial.binding.generation, 0);
    assert.equal(initial.binding.configGeneration, 1);

    const unsolicited = createClaimedOwnerTransaction(db);
    assert.throws(
      () => ownerAuthStore.completeOwnerLogin(db, { transactionId: unsolicited.id, identity: ownerIdentity(), now: 1_000_000 }),
      (error) => error?.code === 'CTM_OWNER_LOGIN_NOT_BOUND',
    );
    assert.equal(db.prepare('SELECT status, nonce, code_verifier FROM ctm_owner_oidc_transactions WHERE id = ?').get(unsolicited.id).status, 'failed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_owner_sessions').get().n, 0);

    const enrollment = ownerAuthStore.openOwnerEnrollment(db, { expectedGeneration: 0, now: 1_000_001 });
    assert.equal(enrollment.origin, 'https://ctm.example.com');
    assert.equal(enrollment.instanceId, 'instance-a');
    const transaction = createClaimedOwnerTransaction(db, { enrollmentId: enrollment.id, now: 1_000_002, suffix: 'candidate' });
    assert.throws(
      () => ownerAuthStore.bindOwnerCandidate(db, { enrollmentId: enrollment.id, candidateId: 'missing', expectedGeneration: 0, now: 1_000_003 }),
      (error) => error?.code === 'CTM_OWNER_CANDIDATE_INVALID',
    );

    const candidate = ownerAuthStore.completeOwnerLogin(db, {
      transactionId: transaction.id,
      identity: ownerIdentity(),
      now: 1_000_004,
    });
    assert.equal(candidate.kind, 'candidate');
    assert.ok(candidate.candidateId);
    assert.deepEqual(ownerAuthStore.listOwnerCandidates(db, { now: 1_000_004 }).map((row) => row.candidateId), [candidate.candidateId]);
    assert.equal(db.prepare('SELECT nonce, code_verifier FROM ctm_owner_oidc_transactions WHERE id = ?').get(transaction.id).code_verifier, null);

    const winner = ownerAuthStore.bindOwnerCandidate(db, {
      enrollmentId: enrollment.id,
      candidateId: candidate.candidateId,
      expectedGeneration: 0,
      now: 1_000_005,
    });
    assert.equal(winner.binding.active, true);
    assert.equal(winner.binding.subject, 'subject-a');
    assert.equal(winner.binding.generation, 1);
    assert.throws(
      () => ownerAuthStore.bindOwnerCandidate(db, {
        enrollmentId: enrollment.id,
        candidateId: candidate.candidateId,
        expectedGeneration: 0,
        now: 1_000_006,
      }),
      (error) => error?.code === 'CTM_OWNER_GENERATION_CONFLICT',
    );
    assert.equal(ownerAuthStore.getOwnerBinding(db).subject, 'subject-a');
  } finally {
    closeTempDb(dir);
  }
});

test('Microsoft owner OIDC state is one-time and browser-bound; successful callback consumes secrets atomically', () => {
  const { db, dir } = initOwnerAuthDb();
  try {
    ownerAuthStore.reconcileOwnerConfig(db, ownerConfig());
    const enrollment = ownerAuthStore.openOwnerEnrollment(db, { expectedGeneration: 0, now: 1_000_001 });
    const candidateTx = createClaimedOwnerTransaction(db, { enrollmentId: enrollment.id, now: 1_000_002, suffix: 'bind' });
    const candidate = ownerAuthStore.completeOwnerLogin(db, {
      transactionId: candidateTx.id,
      identity: ownerIdentity(),
      now: 1_000_003,
    });
    ownerAuthStore.bindOwnerCandidate(db, {
      enrollmentId: enrollment.id,
      candidateId: candidate.candidateId,
      expectedGeneration: 0,
      now: 1_000_004,
    });

    const tx = ownerAuthStore.createOidcTransaction(db, {
      state: 'callback-state', nonce: 'callback-nonce', codeVerifier: 'callback-verifier',
      browserCookie: 'callback-browser-cookie', returnPath: '/setup.html', now: 1_000_005,
    });
    assert.throws(
      () => ownerAuthStore.claimOidcTransaction(db, { state: 'callback-state', browserCookie: 'wrong-cookie', now: 1_000_006 }),
      (error) => error?.code === 'CTM_OWNER_TRANSACTION_INVALID',
    );
    assert.throws(
      () => ownerAuthStore.claimOidcTransaction(db, { state: 'wrong-state', browserCookie: 'callback-browser-cookie', now: 1_000_006 }),
      (error) => error?.code === 'CTM_OWNER_TRANSACTION_INVALID',
    );
    const claimed = ownerAuthStore.claimOidcTransaction(db, {
      state: 'callback-state', browserCookie: 'callback-browser-cookie', now: 1_000_007,
    });
    assert.equal(claimed.codeVerifier, 'callback-verifier');
    assert.equal(claimed.nonce, 'callback-nonce');
    assert.throws(
      () => ownerAuthStore.claimOidcTransaction(db, { state: 'callback-state', browserCookie: 'callback-browser-cookie', now: 1_000_008 }),
      (error) => error?.code === 'CTM_OWNER_TRANSACTION_INVALID',
    );

    assert.throws(
      () => ownerAuthStore.completeOwnerLogin(db, {
        transactionId: tx.id,
        identity: ownerIdentity({ subject: 'different-subject' }),
        now: 1_000_009,
      }),
      (error) => error?.code === 'CTM_OWNER_LOGIN_NOT_BOUND',
    );
    const failedCallbackRow = db.prepare('SELECT nonce, code_verifier, status FROM ctm_owner_oidc_transactions WHERE id = ?').get(tx.id);
    assert.equal(failedCallbackRow.status, 'failed');
    assert.equal(failedCallbackRow.nonce, null);
    assert.equal(failedCallbackRow.code_verifier, null);
    const wrongNamespaceTx = createClaimedOwnerTransaction(db, { now: 1_000_010, suffix: 'wrong-namespace' });
    assert.throws(
      () => ownerAuthStore.completeOwnerLogin(db, {
        transactionId: wrongNamespaceTx.id,
        identity: ownerIdentity({ tenantId: 'tenant-other' }),
        now: 1_000_011,
      }),
      (error) => error?.code === 'CTM_OWNER_IDENTITY_MISMATCH',
    );
    const tx2 = createClaimedOwnerTransaction(db, { now: 1_000_010, suffix: 'success' });
    const issued = ownerAuthStore.completeOwnerLogin(db, {
      transactionId: tx2.id,
      identity: ownerIdentity(),
      now: 1_000_012,
    });
    assert.equal(issued.kind, 'owner');
    assert.equal(typeof issued.token, 'string');
    assert.equal(Buffer.byteLength(issued.token), 43);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_owner_sessions WHERE token_hash = ?').get(issued.token).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_owner_sessions WHERE token_hash = ?').get(
      require('node:crypto').createHash('sha256').update(issued.token).digest('hex'),
    ).n, 1);
    const storedTx = db.prepare('SELECT state_hash, browser_cookie_hash, nonce, code_verifier, status FROM ctm_owner_oidc_transactions WHERE id = ?').get(tx2.id);
    assert.notEqual(storedTx.state_hash, 'state-success');
    assert.notEqual(storedTx.browser_cookie_hash, 'browser-success');
    assert.equal(storedTx.nonce, null);
    assert.equal(storedTx.code_verifier, null);
    assert.equal(storedTx.status, 'consumed');
    assert.equal(ownerAuthStore.resolveOwnerSession(db, {
      token: issued.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_000_012,
    }).ok, true);
  } finally {
    closeTempDb(dir);
  }
});

test('owner session activity throttles renewal; config generations, logout, expiry and cleanup stay bounded', () => {
  const { db, dir } = initOwnerAuthDb();
  try {
    ownerAuthStore.reconcileOwnerConfig(db, ownerConfig({ sessionAbsoluteMs: 300_000, sessionIdleMs: 120_000 }));
    const enrollment = ownerAuthStore.openOwnerEnrollment(db, { expectedGeneration: 0, now: 1_000_001 });
    const candidateTx = createClaimedOwnerTransaction(db, { enrollmentId: enrollment.id, now: 1_000_002, suffix: 'session-bind' });
    const candidate = ownerAuthStore.completeOwnerLogin(db, { transactionId: candidateTx.id, identity: ownerIdentity(), now: 1_000_003 });
    ownerAuthStore.bindOwnerCandidate(db, { enrollmentId: enrollment.id, candidateId: candidate.candidateId, expectedGeneration: 0, now: 1_000_004 });
    const loginTx = createClaimedOwnerTransaction(db, { now: 1_000_005, suffix: 'session-login' });
    const issued = ownerAuthStore.completeOwnerLogin(db, { transactionId: loginTx.id, identity: ownerIdentity(), now: 1_000_006 });

    const initial = ownerAuthStore.resolveOwnerSession(db, { token: issued.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_000_006 });
    assert.equal(initial.ok, true);
    assert.equal(initial.idleExpiresAt, 1_120_006);
    const throttled = ownerAuthStore.recordOwnerActivity(db, { sessionId: initial.sessionId, generation: initial.generation, now: 1_059_999 });
    assert.equal(throttled.idleExpiresAt, 1_120_006);
    const renewed = ownerAuthStore.recordOwnerActivity(db, { sessionId: initial.sessionId, generation: initial.generation, now: 1_060_006 });
    assert.equal(renewed.idleExpiresAt, 1_180_006);
    assert.equal(ownerAuthStore.resolveOwnerSession(db, { token: issued.token, origin: 'https://other.example.com', instanceId: 'instance-a', now: 1_060_007 }).ok, false);

    const secretRotation = ownerAuthStore.reconcileOwnerConfig(db, ownerConfig({
      fingerprint: 'config-two', sessionAbsoluteMs: 300_000, sessionIdleMs: 120_000, now: 1_060_008,
    }));
    assert.equal(secretRotation.binding.configGeneration, 2);
    assert.equal(secretRotation.binding.generation, 1);
    assert.deepEqual(secretRotation.revokedSessionIds, []);
    assert.equal(ownerAuthStore.resolveOwnerSession(db, { token: issued.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_060_009 }).ok, true);

    const policyChange = ownerAuthStore.reconcileOwnerConfig(db, ownerConfig({
      fingerprint: 'config-three', sessionAbsoluteMs: 300_000, sessionIdleMs: 100_000, now: 1_060_010,
    }));
    assert.equal(policyChange.binding.generation, 2);
    assert.equal(policyChange.binding.active, true);
    assert.equal(policyChange.binding.subject, 'subject-a');
    assert.deepEqual(policyChange.revokedSessionIds, [initial.sessionId]);
    assert.equal(ownerAuthStore.resolveOwnerSession(db, { token: issued.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_060_011 }).code, 'revoked');

    const logoutTx = createClaimedOwnerTransaction(db, { now: 1_060_012, suffix: 'logout' });
    const second = ownerAuthStore.completeOwnerLogin(db, { transactionId: logoutTx.id, identity: ownerIdentity(), now: 1_060_013 });
    const resolvedSecond = ownerAuthStore.resolveOwnerSession(db, { token: second.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_060_014 });
    assert.deepEqual(ownerAuthStore.revokeOwnerSessions(db, { sessionId: resolvedSecond.sessionId, now: 1_060_015 }).revokedSessionIds, [resolvedSecond.sessionId]);
    assert.deepEqual(ownerAuthStore.revokeOwnerSessions(db, { sessionId: resolvedSecond.sessionId, now: 1_060_016 }).revokedSessionIds, []);

    const allLogoutTx = createClaimedOwnerTransaction(db, { now: 1_060_017, suffix: 'all-logout' });
    const allLogoutSession = ownerAuthStore.completeOwnerLogin(db, { transactionId: allLogoutTx.id, identity: ownerIdentity(), now: 1_060_018 });
    const allLogoutResolved = ownerAuthStore.resolveOwnerSession(db, {
      token: allLogoutSession.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_060_019,
    });
    assert.deepEqual(ownerAuthStore.revokeOwnerSessions(db, { allSessions: true, now: 1_060_020 }).revokedSessionIds, [allLogoutResolved.sessionId]);

    const idleTx = createClaimedOwnerTransaction(db, { now: 1_060_021, suffix: 'idle-expiry' });
    const idleSession = ownerAuthStore.completeOwnerLogin(db, { transactionId: idleTx.id, identity: ownerIdentity(), now: 1_060_022 });
    const idleResolved = ownerAuthStore.resolveOwnerSession(db, {
      token: idleSession.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_060_022,
    });
    assert.equal(ownerAuthStore.recordOwnerActivity(db, {
      sessionId: idleResolved.sessionId, generation: idleResolved.generation, now: 1_120_022,
    }).idleExpiresAt, 1_220_022);
    assert.equal(ownerAuthStore.resolveOwnerSession(db, {
      token: idleSession.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_220_022,
    }).code, 'expired');
    assert.deepEqual(ownerAuthStore.recordOwnerActivity(db, {
      sessionId: idleResolved.sessionId, generation: idleResolved.generation, now: 1_220_022,
    }), { ok: false, code: 'expired' });

    const absoluteTx = createClaimedOwnerTransaction(db, { now: 1_220_023, suffix: 'absolute-expiry' });
    const absoluteSession = ownerAuthStore.completeOwnerLogin(db, { transactionId: absoluteTx.id, identity: ownerIdentity(), now: 1_220_024 });
    const absoluteResolved = ownerAuthStore.resolveOwnerSession(db, {
      token: absoluteSession.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_220_024,
    });
    ownerAuthStore.recordOwnerActivity(db, {
      sessionId: absoluteResolved.sessionId, generation: absoluteResolved.generation, now: 1_280_024,
    });
    assert.equal(ownerAuthStore.resolveOwnerSession(db, {
      token: absoluteSession.token, origin: 'https://ctm.example.com', instanceId: 'instance-a', now: 1_520_024,
    }).code, 'expired');
    assert.deepEqual(ownerAuthStore.recordOwnerActivity(db, {
      sessionId: absoluteResolved.sessionId, generation: absoluteResolved.generation, now: 1_520_024,
    }), { ok: false, code: 'expired' });

    const stale = ownerAuthStore.createOidcTransaction(db, {
      state: 'stale-state', nonce: 'stale-nonce', codeVerifier: 'stale-verifier', browserCookie: 'stale-cookie', now: 1_520_025,
    });
    ownerAuthStore.reconcileOwnerConfig(db, ownerConfig({
      fingerprint: 'config-four', issuer: 'https://login.microsoftonline.com/tenant-b/v2.0', tenantId: 'tenant-b',
      sessionAbsoluteMs: 300_000, sessionIdleMs: 100_000, now: 1_520_026,
    }));
    assert.throws(
      () => ownerAuthStore.claimOidcTransaction(db, { state: 'stale-state', browserCookie: 'stale-cookie', now: 1_520_027 }),
      (error) => error?.code === 'CTM_OWNER_TRANSACTION_INVALID',
    );
    assert.equal(db.prepare('SELECT status, nonce, code_verifier FROM ctm_owner_oidc_transactions WHERE id = ?').get(stale.id).code_verifier, null);
    assert.equal(ownerAuthStore.getOwnerBinding(db).subject, null);

    const unbound = ownerAuthStore.unbindOwner(db, { expectedGeneration: 3, now: 1_520_028 });
    assert.equal(unbound.binding.active, false);
    assert.equal(unbound.binding.configGeneration, 4);
    assert.equal(unbound.binding.generation, 4);
    assert.throws(
      () => ownerAuthStore.unbindOwner(db, { expectedGeneration: 3, now: 1_520_029 }),
      (error) => error?.code === 'CTM_OWNER_GENERATION_CONFLICT',
    );
    const cleanup = ownerAuthStore.cleanupOwnerArtifacts(db, { now: 4_000_000, limit: 1 });
    assert.ok(cleanup.deleted <= 1);
  } finally {
    closeTempDb(dir);
  }
});

test('versioned owner migration preserves mobile auth rows and DB-owner mutations route to core', async () => {
  const fixture = initTempDb();
  let worker = null;
  let coreWorker = null;
  let baseDb = null;
  let coreDb = null;
  try {
    const basePath = dbModule.getBaseDbPath();
    const relativeBase = path.relative(fixture.dir, basePath);
    assert.ok(relativeBase && !relativeBase.startsWith('..') && !path.isAbsolute(relativeBase), 'isolated base path must stay inside the cloned fixture');
    dbModule.closeDb({ checkpointMode: 'NONE' });

    const Database = loadSqliteDriver({ source: 'owner-auth-owner-worker-test' });
    const corePath = domainDbPaths.resolveDomainDbPath('core', basePath, { splitEnabled: true, flipped: true });
    fs.rmSync(corePath, { force: true });
    baseDb = new Database(basePath);
    authStore.ensureMobileAuthSchema(baseDb);
    const mobileClaim = authStore.createDeviceClaim(baseDb, {
      label: 'Existing mobile device', origin: 'https://ctm.example.com', scopes: ['read'],
    });
    baseDb.prepare('DELETE FROM settings WHERE key = ?').run('domain_routing_flip:core');
    assert.equal(baseDb.prepare('SELECT 1 FROM settings WHERE key = ?').get('domain_routing_flip:core'), undefined);
    migrateToV39({
      getDb: () => baseDb,
      setSchemaVersion: (version) => baseDb.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).run(String(version)),
      log: { log() {} },
    });
    assert.equal(authStore.verifyDeviceClaimSecret(baseDb, mobileClaim.id, mobileClaim.secret).label, 'Existing mobile device');
    baseDb.close();
    baseDb = null;

    const aliasDirectory = path.join(fixture.dir, 'base-directory-alias');
    fs.symlinkSync(fixture.dir, aliasDirectory, 'dir');
    const aliasedBasePath = path.join(aliasDirectory, path.basename(basePath));
    assert.notEqual(aliasedBasePath, basePath);
    assert.equal(fs.realpathSync(aliasedBasePath), fs.realpathSync(basePath));
    worker = createDbOwnerWorkerClient({ dbPath: aliasedBasePath });
    const preFlip = await worker.request('runOwnerAuthMutation', {
      action: 'reconcileOwnerConfig', args: [ownerConfig({ fingerprint: 'preflip-worker' })],
    });
    assert.equal(preFlip.binding.configFingerprint, 'preflip-worker');
    baseDb = new Database(basePath, { readonly: true, fileMustExist: true });
    assert.equal(ownerAuthStore.getOwnerBinding(baseDb).configFingerprint, 'preflip-worker');
    assert.equal(authStore.verifyDeviceClaimSecret(baseDb, mobileClaim.id, mobileClaim.secret).label, 'Existing mobile device');
    baseDb.close();
    baseDb = null;

    coreDb = new Database(corePath);
    migrateToV39({ getDb: () => coreDb, setSchemaVersion() {}, log: { log() {} } });
    ownerAuthStore.reconcileOwnerConfig(coreDb, ownerConfig({ fingerprint: 'core-seed' }));
    coreDb.close();
    coreDb = null;
    baseDb = new Database(basePath);
    baseDb.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    baseDb.close();
    baseDb = null;

    await assert.rejects(
      worker.request('runOwnerAuthMutation', {
        action: 'reconcileOwnerConfig', args: [ownerConfig({ fingerprint: 'base-writer-postflip' })],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE'
        && error?.message?.includes('[path-mismatch]'),
    );
    coreDb = new Database(corePath, { readonly: true, fileMustExist: true });
    assert.equal(ownerAuthStore.getOwnerBinding(coreDb).configFingerprint, 'core-seed');
    coreDb.close();
    coreDb = null;

    coreWorker = createDbOwnerWorkerClient({
      dbPath: corePath, baseDbPath: basePath,
    });
    const postFlip = await coreWorker.request('runOwnerAuthMutation', {
      action: 'reconcileOwnerConfig', args: [ownerConfig({ fingerprint: 'postflip-worker' })],
    });
    assert.equal(postFlip.binding.configFingerprint, 'postflip-worker');
    baseDb = new Database(basePath, { readonly: true, fileMustExist: true });
    assert.equal(ownerAuthStore.getOwnerBinding(baseDb).configFingerprint, 'preflip-worker');
    assert.equal(authStore.verifyDeviceClaimSecret(baseDb, mobileClaim.id, mobileClaim.secret).label, 'Existing mobile device');
    baseDb.close();
    baseDb = null;

    coreDb = new Database(corePath, { readonly: true, fileMustExist: true });
    assert.equal(ownerAuthStore.getOwnerBinding(coreDb).configFingerprint, 'postflip-worker');
    coreDb.close();
    coreDb = null;
    await coreWorker.close();
    coreWorker = null;

    baseDb = new Database(basePath);
    baseDb.prepare('DELETE FROM settings WHERE key = ?').run('domain_routing_flip:core');
    baseDb.close();
    baseDb = null;
    await assert.rejects(
      worker.request('runOwnerAuthMutation', {
        action: 'reconcileOwnerConfig', args: [ownerConfig({ fingerprint: 'must-not-write-base' })],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE'
        && error?.message?.includes('[path-mismatch]'),
    );
    await worker.close();
    worker = null;

    fs.rmSync(corePath, { force: true });
    fs.symlinkSync(basePath, corePath, 'file');
    baseDb = new Database(basePath);
    baseDb.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    baseDb.close();
    baseDb = null;
    worker = createDbOwnerWorkerClient({ dbPath: aliasedBasePath });
    await assert.rejects(
      worker.request('runOwnerAuthMutation', {
        action: 'reconcileOwnerConfig', args: [ownerConfig({ fingerprint: 'must-reject-core-alias' })],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE'
        && error?.message?.includes('[path-mismatch]'),
    );
    baseDb = new Database(basePath, { readonly: true, fileMustExist: true });
    assert.equal(ownerAuthStore.getOwnerBinding(baseDb).configFingerprint, 'preflip-worker');
    baseDb.close();
    baseDb = null;
  } finally {
    if (baseDb) baseDb.close();
    if (coreDb) coreDb.close();
    if (coreWorker) {
      try { await coreWorker.close(); } catch { /* expected: best-effort close before removing the isolated fixture */ }
    }
    if (worker) {
      try { await worker.close(); } catch { /* expected: best-effort close before removing the isolated fixture */ }
    }
    closeTempDb(fixture.dir);
  }
});

test('owner auth persistence enforces enrollment and transaction bounds plus method allowlists', () => {
  const { db, dir } = initOwnerAuthDb();
  try {
    ownerAuthStore.reconcileOwnerConfig(db, ownerConfig());
    for (let index = 0; index < 4; index += 1) {
      ownerAuthStore.openOwnerEnrollment(db, { expectedGeneration: 0, now: 1_000_000 });
    }
    assert.throws(
      () => ownerAuthStore.openOwnerEnrollment(db, { expectedGeneration: 0, now: 1_000_000 }),
      (error) => error?.code === 'CTM_OWNER_ENROLLMENT_LIMIT',
    );
    assert.throws(
      () => ownerAuthStore.createOidcTransaction(db, {
        state: 'too-long', nonce: 'nonce', codeVerifier: 'v'.repeat(1025), browserCookie: 'cookie', now: 1_000_000,
      }),
      (error) => error?.code === 'CTM_OWNER_INVALID_TRANSACTION',
    );
    for (const field of ['state', 'nonce', 'codeVerifier', 'browserCookie']) {
      assert.throws(
        () => ownerAuthStore.createOidcTransaction(db, {
          state: 'space-state', nonce: 'space-nonce', codeVerifier: 'space-verifier', browserCookie: 'space-cookie',
          [field]: ` ${field} `, now: 1_000_000,
        }),
        (error) => error?.code === 'CTM_OWNER_INVALID_TRANSACTION',
      );
    }
    for (const field of ['issuer', 'subject', 'tenantId', 'clientId']) {
      const transaction = createClaimedOwnerTransaction(db, { now: 1_000_000, suffix: `padded-${field}` });
      assert.throws(
        () => ownerAuthStore.completeOwnerLogin(db, {
          transactionId: transaction.id,
          identity: ownerIdentity({ [field]: ` ${ownerIdentity()[field]} ` }),
          now: 1_000_000,
        }),
        (error) => error?.code === 'CTM_OWNER_INVALID_IDENTITY',
      );
      ownerAuthStore.finishOidcTransaction(db, { id: transaction.id, now: 1_000_000 });
    }
    assert.throws(
      () => ownerAuthStore.createOidcTransaction(db, {
        state: 'bad-path-state', nonce: 'nonce', codeVerifier: 'verifier', browserCookie: 'cookie', returnPath: '//evil.example', now: 1_000_000,
      }),
      (error) => error?.code === 'CTM_OWNER_INVALID_RETURN_PATH',
    );
    for (let index = 0; index < 256; index += 1) {
      ownerAuthStore.createOidcTransaction(db, {
        state: `capacity-state-${index}`, nonce: 'nonce', codeVerifier: 'verifier',
        browserCookie: `capacity-cookie-${index}`, now: 1_000_000,
      });
    }
    assert.throws(
      () => ownerAuthStore.createOidcTransaction(db, {
        state: 'capacity-overflow', nonce: 'nonce', codeVerifier: 'verifier', browserCookie: 'capacity-cookie-overflow', now: 1_000_000,
      }),
      (error) => error?.code === 'CTM_OWNER_TRANSACTION_LIMIT',
    );
    assert.throws(
      () => ownerAuthStore.readOwnerAuthStore(db, 'reconcileOwnerConfig', [ownerConfig()]),
      (error) => error?.code === 'CTM_OWNER_READ_METHOD_FORBIDDEN',
    );
    assert.throws(
      () => ownerAuthStore.runOwnerAuthMutation(db, 'arbitrarySql', ['DROP TABLE settings']),
      (error) => error?.code === 'CTM_OWNER_MUTATION_FORBIDDEN',
    );
  } finally {
    closeTempDb(dir);
  }
});

test('owner binding generations persist across a database reopen and identical reconciliation', () => {
  const { db, dir } = initOwnerAuthDb();
  let reopened = null;
  try {
    const first = ownerAuthStore.reconcileOwnerConfig(db, ownerConfig());
    const dbPath = dbModule.getDbPath();
    dbModule.closeDb({ checkpointMode: 'NONE' });
    const Database = loadSqliteDriver({ source: 'owner-auth-reconcile-restart-test' });
    reopened = new Database(dbPath);
    const again = ownerAuthStore.reconcileOwnerConfig(reopened, ownerConfig({ now: 2_000_000 }));
    assert.equal(again.binding.generation, first.binding.generation);
    assert.equal(again.binding.configGeneration, first.binding.configGeneration);
    assert.equal(ownerAuthStore.getOwnerBinding(reopened).configFingerprint, 'config-one');
  } finally {
    if (reopened) reopened.close();
    closeTempDb(dir);
  }
});

test('v39 owner schema migration rolls its DDL back as one transaction on invalid prior schema', () => {
  const fixture = initTempDb();
  let schemaVersionWrites = 0;
  try {
    fixture.db.exec('CREATE TABLE ctm_owner_candidates (id TEXT PRIMARY KEY)');
    assert.throws(
      () => migrateToV39({
        getDb: () => fixture.db,
        setSchemaVersion: () => { schemaVersionWrites += 1; },
        log: { log() {} },
      }),
    );
    assert.equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ctm_owner_binding'").get().n, 0);
    assert.equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ctm_owner_sessions'").get().n, 0);
    assert.equal(schemaVersionWrites, 0);
  } finally {
    closeTempDb(fixture.dir);
  }
});

test('v39 owner migration rolls back all DDL when schema-version stamping fails', () => {
  const Database = loadSqliteDriver({ source: 'owner-auth-version-stamp-rollback-test' });
  const db = new Database(':memory:');
  let stampCalled = false;
  try {
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    assert.throws(() => migrateToV39({
      getDb: () => db,
      setSchemaVersion(version) {
        stampCalled = true;
        assert.equal(version, 39);
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('schema_version', String(version));
        throw new Error('schema stamp failed');
      },
      log: { log() {} },
    }), /schema stamp failed/);
    assert.equal(stampCalled, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'ctm_owner_%'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_ctm_owner_%'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'schema_version'").get().n, 0);
  } finally {
    db.close();
  }
});

test('device claim creates short-lived QR URL without raw device token', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
      ttlMs: 10 * 60 * 1000,
    });

    assert.match(claim.claimUrl, /^https:\/\/example-host\.tail0000\.ts\.net:3456\/m\/claim\?/);
    assert.match(claim.claimUrl, /claim=/);
    assert.match(claim.claimUrl, /secret=/);
    assert.equal(claim.claimUrl.includes('ctm_token'), false);
    assert.equal(claim.rawDeviceToken, undefined);

    const loaded = authStore.verifyDeviceClaimSecret(db, claim.id, claim.secret);
    assert.equal(loaded.label, 'Owner iPhone');
    assert.deepEqual(loaded.scopes, ['read', 'respond']);
    assert.equal(loaded.origin, 'https://example-host.tail0000.ts.net:3456');
  } finally {
    closeTempDb(dir);
  }
});

test('device token resolution survives best-effort last-used write failures', () => {
  let lastUsedWrites = 0;
  let stepUpLookups = 0;
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_best_effort', publicKey: Buffer.from('public-key'), counter: 0 },
    });
    // Age the token so a sliding-renewal write is genuinely due — a just-minted token is used
    // recently with expiry already at the slide target, so the renewal write is throttled away.
    db.prepare('UPDATE ctm_device_tokens SET last_used_at = ? WHERE id = ?')
      .run(Date.now() - 10 * 60 * 1000, issued.device.id);
    const originalPrepare = db.prepare.bind(db);
    const wrappedDb = Object.create(db);
    wrappedDb.prepare = (sql) => {
      if (/UPDATE ctm_device_tokens\s+SET last_used_at/.test(sql)) {
        return {
          run: () => {
            lastUsedWrites += 1;
            throw new Error('SQLITE_BUSY: database is locked');
          },
        };
      }
      if (/SELECT \* FROM ctm_step_up_sessions/.test(sql)) {
        return {
          get: () => {
            stepUpLookups += 1;
            throw new Error('SQLITE_BUSY: database is locked');
          },
        };
      }
      return originalPrepare(sql);
    };

    const resolved = authStore.resolveDeviceToken(wrappedDb, issued.token, {
      remoteIp: '198.51.100.24',
      userAgent: 'Mobile Safari',
    });
    assert.equal(resolved.authenticated, true);
    assert.equal(resolved.deviceId, issued.device.id);
    assert.equal(resolved.scopes.has('respond'), true);
    assert.equal(resolved.stepUpFresh, false);
    assert.equal(lastUsedWrites, 1);
    assert.equal(stepUpLookups, 0);

    const withStepUp = authStore.resolveDeviceToken(wrappedDb, issued.token, {
      remoteIp: '198.51.100.24',
      userAgent: 'Mobile Safari',
      stepUpToken: 'step-up-token',
    });
    assert.equal(withStepUp.authenticated, true);
    assert.equal(withStepUp.stepUpFresh, false);
    assert.equal(stepUpLookups, 1);
  } finally {
    closeTempDb(dir);
  }
});

test('claim secret is one-time, cancelable, and never stored raw', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Phone',
      scopes: ['read'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });

    const row = db.prepare('SELECT secret_hash FROM ctm_device_claims WHERE id = ?').get(claim.id);
    assert.ok(row.secret_hash);
    assert.notEqual(row.secret_hash, claim.secret);

    authStore.cancelDeviceClaim(db, claim.id);
    assert.throws(
      () => authStore.verifyDeviceClaimSecret(db, claim.id, claim.secret),
      /claim_canceled/,
    );
  } finally {
    closeTempDb(dir);
  }
});

test('unclaimed device claim scopes can be updated in place', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });

    const updated = authStore.updateDeviceClaimScopes(db, claim.id, ['read', 'respond', 'create']);
    assert.deepEqual(updated.scopes, ['read', 'respond', 'create']);

    const loaded = authStore.verifyDeviceClaimSecret(db, claim.id, claim.secret);
    assert.deepEqual(loaded.scopes, ['read', 'respond', 'create']);

    authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_scope_update', publicKey: Buffer.from('public-key'), counter: 0 },
    });
    assert.throws(
      () => authStore.updateDeviceClaimScopes(db, claim.id, ['read']),
      /claim_already_used/,
    );
  } finally {
    closeTempDb(dir);
  }
});

test('finishing a claim mints a revocable device token and stores passkey metadata', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });

    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: {
        id: 'cred_123',
        publicKey: Buffer.from('public-key'),
        counter: 7,
        transports: ['internal'],
      },
      remoteIp: '100.64.0.1',
      userAgent: 'Mobile Safari',
    });

    assert.ok(issued.token);
    assert.equal(issued.token.includes(claim.secret), false);
    assert.equal(issued.device.label, 'Owner iPhone');
    assert.deepEqual(issued.device.scopes, ['read', 'respond']);
    assert.equal(issued.device.last_used_ip, '100.64.0.1');
    assert.equal(issued.device.last_used_ua, 'Mobile Safari');

    const resolved = authStore.resolveDeviceToken(db, issued.token, {
      remoteIp: '100.64.0.1',
      userAgent: 'Mobile Safari',
    });
    assert.equal(resolved.authenticated, true);
    assert.equal(resolved.deviceId, issued.device.id);
    assert.equal(resolved.tokenLabel, 'Owner iPhone');
    assert.equal(resolved.scopes.has('respond'), true);

    assert.throws(
      () => authStore.finishDeviceClaim(db, {
        claimId: claim.id,
        secret: claim.secret,
        rpId: 'example-host.tail0000.ts.net',
        origin: 'https://example-host.tail0000.ts.net:3456',
        credential: { id: 'cred_replay', publicKey: Buffer.from('x'), counter: 0 },
      }),
      /claim_already_used/,
    );

    authStore.revokeDeviceToken(db, issued.device.id);
    const revoked = authStore.resolveDeviceToken(db, issued.token);
    assert.equal(revoked.authenticated, false);
    assert.equal(revoked.code, 'token_revoked');
  } finally {
    closeTempDb(dir);
  }
});

test('device token uses a sliding idle window with an absolute lifetime cap', (t) => {
  const { db, dir } = initTempDb();
  const DAY = 24 * 60 * 60 * 1000;
  // Fake Date (lib/mobile-auth-store.js nowMs() reads Date.now): every window is asserted exactly.
  const NOW = 1_790_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_slide', publicKey: Buffer.from('public-key'), counter: 1 },
    });
    const deviceId = issued.device.id;
    const readExpiry = () => Number(db.prepare('SELECT expires_at FROM ctm_device_tokens WHERE id = ?').get(deviceId).expires_at);

    // Fresh token: idle window is 30 days, well short of the old 365-day flat TTL.
    const initialExpiry = readExpiry();
    assert.equal(initialExpiry, NOW + 30 * DAY, 'idle window is exactly 30 days from issuance');

    // A day later, simulate the token being near the end of its idle window, then use it:
    // sliding renewal must push expires_at back out to 30 days from the use.
    t.mock.timers.tick(DAY);
    db.prepare('UPDATE ctm_device_tokens SET expires_at = ? WHERE id = ?').run(Date.now() + DAY, deviceId);
    const renewed = authStore.resolveDeviceToken(db, issued.token, { remoteIp: '100.64.0.1' });
    assert.equal(renewed.authenticated, true);
    assert.equal(readExpiry(), NOW + DAY + 30 * DAY, 'use slid the idle window forward to 30 days from the use');

    // Idle expiry: a token past its idle window is rejected.
    db.prepare('UPDATE ctm_device_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - DAY, deviceId);
    const idleExpired = authStore.resolveDeviceToken(db, issued.token);
    assert.equal(idleExpired.authenticated, false);
    assert.equal(idleExpired.code, 'token_expired');

    // Absolute cap: a token issued beyond the absolute max is rejected even if
    // the idle window were somehow still open (use must re-pair).
    db.prepare('UPDATE ctm_device_tokens SET created_at = ?, expires_at = ? WHERE id = ?')
      .run(Date.now() - 200 * DAY, Date.now() + 30 * DAY, deviceId);
    const capExpired = authStore.resolveDeviceToken(db, issued.token);
    assert.equal(capExpired.authenticated, false);
    assert.equal(capExpired.code, 'token_expired');
  } finally {
    closeTempDb(dir);
  }
});

test('device details expose live status, safe device hints, and duplicate groups', () => {
  const { db, dir } = initTempDb();
  try {
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.3 Mobile/15E148 Safari/604.1';
    const oldClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://old.example.com',
    });
    const oldIssued = authStore.finishDeviceClaim(db, {
      claimId: oldClaim.id,
      secret: oldClaim.secret,
      rpId: 'old.example.com',
      origin: 'https://old.example.com',
      credential: { id: 'cred-old-phone', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: ua,
    });
    const newClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://new.example.com',
    });
    const newIssued = authStore.finishDeviceClaim(db, {
      claimId: newClaim.id,
      secret: newClaim.secret,
      rpId: 'new.example.com',
      origin: 'https://new.example.com',
      credential: { id: 'cred-new-phone', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: ua,
    });
    const now = Date.now();
    db.prepare('UPDATE ctm_device_tokens SET created_at = ?, last_used_at = ? WHERE id = ?')
      .run(now - 10 * 60 * 1000, now - 5 * 60 * 1000, oldIssued.device.id);
    db.prepare('UPDATE ctm_device_tokens SET created_at = ?, last_used_at = ? WHERE id = ?')
      .run(now - 1_000, now - 500, newIssued.device.id);

    const devices = authStore.listDeviceTokenDetails(db, {
      connectedDeviceIds: [newIssued.device.id],
      nowMs: now,
    });
    const newest = devices.find((device) => device.id === newIssued.device.id);
    const older = devices.find((device) => device.id === oldIssued.device.id);

    assert.equal(newest.connection_status, 'connected');
    assert.equal(newest.connected_now, true);
    assert.equal(newest.device_hint, 'iPhone Safari');
    assert.equal(newest.duplicate_count, 2);
    assert.equal(newest.duplicate_of, null);
    assert.deepEqual(newest.credential_origins, ['https://new.example.com']);
    // Grouping is informational: the older row is still an authorized device.
    assert.equal(older.authorization_status, 'authorized');
    assert.equal(older.connection_status, 'offline');
    assert.equal(older.duplicate_count, 2);
    assert.equal(older.duplicate_of, newest.id);
    assert.equal(older.superseded_by, newest.id);
  } finally {
    closeTempDb(dir);
  }
});

test('claim recovery reuses an existing same-phone passkey and rotates one device token', () => {
  const { db, dir } = initTempDb();
  try {
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1';
    const firstClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const firstIssued = authStore.finishDeviceClaim(db, {
      claimId: firstClaim.id,
      secret: firstClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-same-phone', publicKey: Buffer.from('public-key'), counter: 0, transports: ['internal'] },
      userAgent: ua,
    });

    const secondClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond', 'create'],
      origin: 'https://ctm.example.com',
    });
    const recoverable = authStore.listClaimRecoveryCredentials(db, {
      label: 'Owner iPhone',
      userAgent: ua,
      rpId: 'ctm.example.com',
    });
    assert.equal(recoverable.length, 1);
    assert.equal(recoverable[0].device.id, firstIssued.device.id);
    assert.equal(recoverable[0].credential.credential_id, 'cred-same-phone');

    const recovered = authStore.recoverDeviceClaim(db, {
      claimId: secondClaim.id,
      secret: secondClaim.secret,
      deviceId: firstIssued.device.id,
      credentialId: 'cred-same-phone',
      remoteIp: '198.51.100.40',
      userAgent: ua,
    });
    assert.equal(recovered.device.id, firstIssued.device.id);
    assert.deepEqual(recovered.device.scopes, ['read', 'respond', 'create']);
    assert.notEqual(recovered.token, firstIssued.token);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_credentials').get().n, 1);
    assert.equal(authStore.resolveDeviceToken(db, firstIssued.token).code, 'invalid_token');
    assert.equal(authStore.resolveDeviceToken(db, recovered.token).authenticated, true);
  } finally {
    closeTempDb(dir);
  }
});

test('independently issued same-phone claims keep working tokens until an explicit revoke', () => {
  const { db, dir } = initTempDb();
  try {
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1';
    const firstClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const firstIssued = authStore.finishDeviceClaim(db, {
      claimId: firstClaim.id,
      secret: firstClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-independent-first', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: ua,
    });
    const secondClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const secondIssued = authStore.finishDeviceClaim(db, {
      claimId: secondClaim.id,
      secret: secondClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-independent-second', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: ua,
    });
    const otherClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPad',
      scopes: ['read'],
      origin: 'https://ctm.example.com',
    });
    const otherIssued = authStore.finishDeviceClaim(db, {
      claimId: otherClaim.id,
      secret: otherClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-independent-other', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1',
    });

    // Issuance keeps the compatibility shape and revokes nothing.
    assert.deepEqual(firstIssued.revokedDuplicates, { count: 0, deviceIds: [] });
    assert.deepEqual(secondIssued.revokedDuplicates, { count: 0, deviceIds: [] });
    assert.equal(authStore.resolveDeviceToken(db, firstIssued.token).authenticated, true);
    assert.equal(authStore.resolveDeviceToken(db, secondIssued.token).authenticated, true);
    assert.equal(authStore.getDeviceToken(db, firstIssued.device.id).revoked_at, null);

    // The two iPhones share the coarse label+browser group; the unrelated iPad row keeps its own.
    const devices = authStore.listDeviceTokenDetails(db, {});
    const byId = new Map(devices.map((device) => [device.id, device]));
    assert.equal(byId.get(firstIssued.device.id).duplicate_group_id, byId.get(secondIssued.device.id).duplicate_group_id);
    assert.equal(byId.get(firstIssued.device.id).duplicate_count, 2);
    assert.equal(byId.get(firstIssued.device.id).authorization_status, 'authorized');
    assert.equal(byId.get(secondIssued.device.id).authorization_status, 'authorized');
    assert.notEqual(byId.get(otherIssued.device.id).duplicate_group_id, byId.get(firstIssued.device.id).duplicate_group_id);
    assert.equal(byId.get(otherIssued.device.id).duplicate_count, 1);
    assert.equal(byId.get(otherIssued.device.id).duplicate_of, null);

    // Explicit revocation is the only path, and it leaves the unrelated row alone.
    const manual = authStore.revokeDuplicateDeviceTokens(db, secondIssued.device.id, { reason: 'manual_keep_newest' });
    assert.equal(manual.count, 1);
    assert.deepEqual(manual.deviceIds, [firstIssued.device.id]);
    assert.equal(authStore.resolveDeviceToken(db, firstIssued.token).code, 'token_revoked');
    assert.equal(authStore.resolveDeviceToken(db, secondIssued.token).authenticated, true);
    assert.equal(authStore.resolveDeviceToken(db, otherIssued.token).authenticated, true);
    assert.deepEqual(authStore.revokeDuplicateDeviceTokens(db, secondIssued.device.id), { count: 0, deviceIds: [] });
  } finally {
    closeTempDb(dir);
  }
});

test('same-phone claim recovery rotates only the recovered device token and clears its step-up sessions', () => {
  const { db, dir } = initTempDb();
  try {
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1';
    const firstClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const firstIssued = authStore.finishDeviceClaim(db, {
      claimId: firstClaim.id,
      secret: firstClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-recover-keep-first', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: ua,
    });
    authStore.createStepUpSession(db, firstIssued.device.id);
    const duplicateClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://ctm.example.com',
    });
    const duplicateIssued = authStore.finishDeviceClaim(db, {
      claimId: duplicateClaim.id,
      secret: duplicateClaim.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-recover-keep-duplicate', publicKey: Buffer.from('public-key'), counter: 0 },
      userAgent: ua,
    });
    const recoveryClaim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond', 'admin'],
      origin: 'https://ctm.example.com',
    });

    const recovered = authStore.recoverDeviceClaim(db, {
      claimId: recoveryClaim.id,
      secret: recoveryClaim.secret,
      deviceId: firstIssued.device.id,
      credentialId: 'cred-recover-keep-first',
      userAgent: ua,
    });

    assert.equal(recovered.device.id, firstIssued.device.id);
    assert.deepEqual(recovered.revokedDuplicates, { count: 0, deviceIds: [] });
    assert.notEqual(recovered.token, firstIssued.token);
    assert.equal(authStore.resolveDeviceToken(db, recovered.token).authenticated, true);
    assert.equal(authStore.resolveDeviceToken(db, firstIssued.token).code, 'invalid_token');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_step_up_sessions WHERE device_token_id = ?').get(firstIssued.device.id).n, 0);
    // An independently issued credential with the same label+browser hint is untouched.
    assert.equal(authStore.resolveDeviceToken(db, duplicateIssued.token).authenticated, true);
    assert.equal(authStore.getDeviceToken(db, duplicateIssued.device.id).revoked_at, null);
    // The one-time recovery secret is still single-use.
    assert.throws(
      () => authStore.recoverDeviceClaim(db, {
        claimId: recoveryClaim.id,
        secret: recoveryClaim.secret,
        deviceId: firstIssued.device.id,
        credentialId: 'cred-recover-keep-first',
        userAgent: ua,
      }),
      /claim_already_used/,
    );
  } finally {
    closeTempDb(dir);
  }
});

test('expired unclaimed pairing claims are pruned without deleting claimed audit links', () => {
  const { db, dir } = initTempDb();
  try {
    const oldUnclaimed = authStore.createDeviceClaim(db, {
      label: 'Old QR',
      scopes: ['read'],
      origin: 'https://ctm.example.com',
    });
    const oldClaimed = authStore.createDeviceClaim(db, {
      label: 'Claimed QR',
      scopes: ['read'],
      origin: 'https://ctm.example.com',
    });
    authStore.finishDeviceClaim(db, {
      claimId: oldClaimed.id,
      secret: oldClaimed.secret,
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred-claimed-retention', publicKey: Buffer.from('public-key'), counter: 0 },
    });
    const now = Date.now();
    db.prepare('UPDATE ctm_device_claims SET expires_at = ? WHERE id IN (?, ?)')
      .run(now - 48 * 60 * 60 * 1000, oldUnclaimed.id, oldClaimed.id);

    const result = authStore.cleanupExpiredDeviceClaims(db, { nowMs: now, retentionMs: 24 * 60 * 60 * 1000 });
    assert.equal(result.deleted, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ctm_device_claims WHERE id = ?').get(oldUnclaimed.id).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM ctm_device_claims WHERE id = ?').get(oldClaimed.id).c, 1);
  } finally {
    closeTempDb(dir);
  }
});

test('webauthn challenges are single-use and scoped to claim or device', () => {
  const { db, dir } = initTempDb();
  try {
    authStore.saveWebAuthnChallenge(db, {
      kind: 'registration',
      claimId: 'claim-1',
      challenge: 'challenge-1',
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
    });

    const consumed = authStore.consumeWebAuthnChallenge(db, {
      kind: 'registration',
      claimId: 'claim-1',
      challenge: 'challenge-1',
    });
    assert.equal(consumed.rp_id, 'example-host.tail0000.ts.net');
    assert.throws(
      () => authStore.consumeWebAuthnChallenge(db, {
        kind: 'registration',
        claimId: 'claim-1',
        challenge: 'challenge-1',
      }),
      /challenge_not_found/,
    );
  } finally {
    closeTempDb(dir);
  }
});

test('expired webauthn challenges are pruned after retention', () => {
  const { db, dir } = initTempDb();
  try {
    authStore.saveWebAuthnChallenge(db, {
      id: 'challenge-old',
      kind: 'registration',
      claimId: 'claim-old',
      challenge: 'challenge-old',
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
    });
    authStore.saveWebAuthnChallenge(db, {
      id: 'challenge-new',
      kind: 'registration',
      claimId: 'claim-new',
      challenge: 'challenge-new',
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
    });
    const now = Date.now();
    db.prepare('UPDATE ctm_webauthn_challenges SET expires_at = ?, consumed_at = ? WHERE id = ?')
      .run(now - 48 * 60 * 60 * 1000, now - 48 * 60 * 60 * 1000, 'challenge-old');
    const result = authStore.cleanupExpiredWebAuthnChallenges(db, { nowMs: now, retentionMs: 24 * 60 * 60 * 1000 });
    assert.equal(result.deleted, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_challenges WHERE id = ?').get('challenge-old').n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_challenges WHERE id = ?').get('challenge-new').n, 1);
  } finally {
    closeTempDb(dir);
  }
});

test('step-up sessions are short-lived, hashed, and bound to a device token', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_step', publicKey: Buffer.from('public-key'), counter: 0 },
    });

    const stepUp = authStore.createStepUpSession(db, issued.device.id, { ttlMs: 10 * 60 * 1000 });
    assert.ok(stepUp.token);
    assert.equal(stepUp.deviceId, issued.device.id);
    assert.equal(stepUp.token.includes(issued.token), false);

    const row = db.prepare('SELECT id_hash FROM ctm_step_up_sessions WHERE device_token_id = ?').get(issued.device.id);
    assert.ok(row.id_hash);
    assert.notEqual(row.id_hash, stepUp.token);

    const stale = authStore.resolveDeviceToken(db, issued.token);
    assert.equal(stale.authenticated, true);
    assert.equal(stale.stepUpFresh, false);

    const fresh = authStore.resolveDeviceToken(db, issued.token, { stepUpToken: stepUp.token });
    assert.equal(fresh.authenticated, true);
    assert.equal(fresh.stepUpFresh, true);
    assert.equal(fresh.stepUpSessionHashPrefix, row.id_hash.slice(0, 12));

    const wrong = authStore.resolveDeviceToken(db, issued.token, { stepUpToken: 'wrong' });
    assert.equal(wrong.authenticated, true);
    assert.equal(wrong.stepUpFresh, false);
  } finally {
    closeTempDb(dir);
  }
});

test('revocation deletes step-up sessions and supports device audit listing', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_revoke', publicKey: Buffer.from('public-key'), counter: 0 },
    });
    authStore.createStepUpSession(db, issued.device.id);
    authStore.insertAudit(db, {
      deviceTokenId: issued.device.id,
      action: 'http',
      route: 'POST /api/session/input',
      scope: 'respond',
      decision: 'allow',
      code: '',
    });

    authStore.revokeDeviceToken(db, issued.device.id);

    const sessions = db.prepare('SELECT COUNT(*) AS n FROM ctm_step_up_sessions WHERE device_token_id = ?').get(issued.device.id);
    assert.equal(sessions.n, 0);
    assert.equal(authStore.resolveDeviceToken(db, issued.token).code, 'token_revoked');
    const audit = authStore.listAuthAudit(db, { limit: 10 });
    assert.equal(audit.some((row) => row.action === 'device_revoke' && row.device_token_id === issued.device.id), true);
    assert.equal(audit.some((row) => row.route === 'POST /api/session/input'), true);
  } finally {
    closeTempDb(dir);
  }
});

test('webauthn credentials can be registered after initial claim', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_initial', publicKey: Buffer.from('public-key'), counter: 0 },
    });

    const added = authStore.registerWebAuthnCredential(db, issued.device.id, {
      rpId: 'ctm.example.com',
      origin: 'https://ctm.example.com',
      credential: { id: 'cred_cf', publicKey: Buffer.from('public-key-2'), counter: 4, transports: ['usb'] },
    });

    assert.equal(added.device_token_id, issued.device.id);
    assert.equal(added.rp_id, 'ctm.example.com');
    const credentials = authStore.listCredentialsForDevice(db, issued.device.id);
    assert.equal(credentials.length, 2);
    assert.equal(credentials.some((cred) => cred.credential_id === 'cred_cf'), true);
  } finally {
    closeTempDb(dir);
  }
});

test('repeated device-token validation does not re-run schema DDL or write on a burst', () => {
  const { db, dir } = initTempDb();
  try {
    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_burst', publicKey: Buffer.from('public-key'), counter: 0 },
    });

    // Spy on the hot path: schema DDL goes through db.exec, the sliding-renewal write through
    // a prepared UPDATE. Before the fix, both fired on EVERY validation — each taking the
    // cross-process write lock, which fail-fast-throws when busy (device_token_lookup_failed).
    let execCount = 0;
    let renewalWrites = 0;
    const originalExec = db.exec.bind(db);
    const originalPrepare = db.prepare.bind(db);
    db.exec = (...args) => { execCount += 1; return originalExec(...args); };
    db.prepare = (sql, ...args) => {
      const stmt = originalPrepare(sql, ...args);
      if (/UPDATE ctm_device_tokens\s+SET last_used_at/.test(sql)) {
        const originalRun = stmt.run.bind(stmt);
        stmt.run = (...runArgs) => { renewalWrites += 1; return originalRun(...runArgs); };
      }
      return stmt;
    };
    try {
      for (let i = 0; i < 5; i += 1) {
        const resolved = authStore.resolveDeviceToken(db, issued.token, { remoteIp: '198.51.100.7' });
        assert.equal(resolved.authenticated, true);
      }
    } finally {
      db.exec = originalExec;
      db.prepare = originalPrepare;
    }

    // Schema already ensured for this handle → no DDL on the validation path.
    assert.equal(execCount, 0, 'schema DDL must not re-run on token validation');
    // Just-minted token used in a tight burst → renewal write is throttled away entirely.
    assert.equal(renewalWrites, 0, 'sliding-renewal write must be throttled on a burst');
  } finally {
    closeTempDb(dir);
  }
});

test('device token windows are env-configurable and expose a repair-soon hint near the cap', (t) => {
  const prevTtl = process.env.CTM_DEVICE_TOKEN_TTL_DAYS;
  const prevMax = process.env.CTM_DEVICE_TOKEN_MAX_DAYS;
  const { db, dir } = initTempDb();
  const DAY = 24 * 60 * 60 * 1000;
  // Fake Date (lib/mobile-auth-store.js nowMs() reads Date.now): every window is asserted exactly.
  const NOW = 1_790_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  try {
    process.env.CTM_DEVICE_TOKEN_TTL_DAYS = '10';
    process.env.CTM_DEVICE_TOKEN_MAX_DAYS = '40';
    assert.equal(authStore.deviceTokenTtlMs(), 10 * DAY);
    assert.equal(authStore.deviceTokenAbsoluteMaxMs(), 40 * DAY);
    // The cap can never undercut the idle window.
    process.env.CTM_DEVICE_TOKEN_MAX_DAYS = '5';
    assert.equal(authStore.deviceTokenAbsoluteMaxMs(), 10 * DAY);
    process.env.CTM_DEVICE_TOKEN_MAX_DAYS = '40';

    const claim = authStore.createDeviceClaim(db, {
      label: 'Owner iPhone',
      scopes: ['read'],
      origin: 'https://example-host.tail0000.ts.net:3456',
    });
    const issued = authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      rpId: 'example-host.tail0000.ts.net',
      origin: 'https://example-host.tail0000.ts.net:3456',
      credential: { id: 'cred_env', publicKey: Buffer.from('public-key'), counter: 1 },
    });
    const deviceId = issued.device.id;
    const expiry = Number(db.prepare('SELECT expires_at FROM ctm_device_tokens WHERE id = ?').get(deviceId).expires_at);
    assert.equal(expiry, NOW + 10 * DAY, 'configured 10-day idle window applies at issuance');

    // Fresh token: nowhere near the 40-day cap → no repair-soon hint.
    const fresh = authStore.resolveDeviceToken(db, issued.token);
    assert.equal(fresh.authenticated, true);
    assert.equal(fresh.repairSoon, false);
    assert.equal(fresh.hardExpiresAt, NOW + 40 * DAY);

    // Within 7 days of the absolute cap: still authenticated, but repairSoon
    // tells the phone to nudge for a planned re-pair.
    db.prepare('UPDATE ctm_device_tokens SET created_at = ? WHERE id = ?').run(Date.now() - 37 * DAY, deviceId);
    const nearCap = authStore.resolveDeviceToken(db, issued.token);
    assert.equal(nearCap.authenticated, true);
    assert.equal(nearCap.repairSoon, true);
    assert.equal(nearCap.hardExpiresAt, NOW + 3 * DAY);
  } finally {
    if (prevTtl === undefined) delete process.env.CTM_DEVICE_TOKEN_TTL_DAYS; else process.env.CTM_DEVICE_TOKEN_TTL_DAYS = prevTtl;
    if (prevMax === undefined) delete process.env.CTM_DEVICE_TOKEN_MAX_DAYS; else process.env.CTM_DEVICE_TOKEN_MAX_DAYS = prevMax;
    closeTempDb(dir);
  }
});

// =============================================================================================
// =============================================================================================

/** A request whose only credential is the Authorization: Bearer header (the shape the wall reads). */
function bearerRequest(token, remoteAddress = '198.51.100.9') {
  return { method: 'GET', headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress } };
}

function bearerToken(req) {
  const match = /^bearer\s+(\S+)/i.exec(String(req?.headers?.authorization || ''));
  return match ? match[1] : null;
}

/** A device row written DIRECTLY, as a pre-fix admin row was — its stored scopes may name sync. */
function seedStoredDeviceRow(db, scopes, token = `seed_${scopes.join('_')}`) {
  const at = Date.now();
  db.prepare(`
    INSERT INTO ctm_device_tokens
      (id, label, token_hash, scopes, webauthn_required, created_at, claimed_at, passkey_bound_at, last_used_at, last_used_ip, last_used_ua, expires_at)
    VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, '', '', ?)
  `).run(`device_${token}`, 'Phone', authStore.hashValue(token), JSON.stringify(scopes), at, at, at, at, at + 30 * 24 * 60 * 60 * 1000);
  return token;
}

/** The REAL wall: resolve the bearer through lib/auth-context.js, then decide via lib/auth-rules.js. */
async function wallDecision(db, token, method, pathname) {
  const url = new URL(`http://box.example:3456${pathname}`);
  const auth = await resolveAuthContext(bearerRequest(token), url, {
    config: {},
    env: {},
    getAuthToken: bearerToken,
    isLocalhost: () => false,
    resolveDeviceToken: (t, req) => authStore.resolveDeviceToken(db, t, { remoteIp: req?.socket?.remoteAddress || '' }),
  });
  return { auth, decision: authorize(auth, getHttpAuthRule(method, pathname), { enforceStepUp: true }) };
}

test('hasScope(resolveDeviceToken(row), "sync") is false for EVERY stored-scope shape', () => {
  const { db, dir } = initTempDb();
  try {
    const shapes = [
      ['admin'], ['admin', 'read', 'respond', 'create', 'sync'], ['sync'], ['read', 'sync'],
      ['admin', 'sync', 'peer-control'], ['peer-control'], ['read', 'respond'],
    ];
    for (const scopes of shapes) {
      const label = JSON.stringify(scopes);
      const resolved = authStore.resolveDeviceToken(db, seedStoredDeviceRow(db, scopes));
      assert.equal(resolved.authenticated, true, label);
      assert.equal(hasScope(resolved, 'sync'), false, `sync must not resolve from ${label}`);
      assert.equal(hasScope(resolved, 'peer-control'), false, `peer-control must not resolve from ${label}`);
      assert.equal(resolved.scopes.has('sync'), false, label);
      assert.equal(resolved.scopes.has('peer-control'), false, label);
    }
    // The admin expansion still grants the ORDINARY admin scopes — the fix narrows machine scopes only.
    const admin = authStore.resolveDeviceToken(db, seedStoredDeviceRow(db, ['admin'], 'admin_shape'));
    for (const scope of ['admin', 'read', 'respond', 'create']) assert.equal(admin.scopes.has(scope), true, scope);
  } finally {
    closeTempDb(dir);
  }
});

test('a stored admin+sync device row is 403 insufficient_scope on GET /api/sync/manifest, but still passes an admin row', async () => {
  const { db, dir } = initTempDb();
  try {
    const token = seedStoredDeviceRow(db, ['admin', 'read', 'respond', 'create', 'sync']);
    const sync = await wallDecision(db, token, 'GET', '/api/sync/manifest');
    assert.equal(sync.auth.authenticated, true, 'the token is a valid device credential');
    assert.equal(sync.auth.source, 'device-token');
    assert.equal(sync.decision.ok, false);
    assert.equal(sync.decision.status, 403);
    assert.equal(sync.decision.code, 'insufficient_scope');
    // The SAME token still passes an admin row — the refusal is sync-only, not a lockout.
    assert.equal(getHttpAuthRule('GET', '/api/setup/network').scope, 'admin', 'the row really is admin-scoped');
    assert.equal((await wallDecision(db, token, 'GET', '/api/setup/network')).decision.ok, true);
  } finally {
    closeTempDb(dir);
  }
});

test('a pool peer bearer still passes /api/sync/* through the real wall', async () => {
  const PEER_ID = 'hub-laptop';
  const PEER_TOKEN = 'peer-bearer-test';
  const peer = await resolveAuthContext(
    { method: 'GET', headers: { authorization: `Bearer ${PEER_TOKEN}`, 'x-ctm-sync-peer': PEER_ID }, socket: { remoteAddress: '203.0.113.9' } },
    new URL('http://box.example:3456/api/sync/manifest'),
    { config: {}, env: { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: PEER_TOKEN }) }, getAuthToken: bearerToken, isLocalhost: () => false },
  );
  assert.equal(peer.authenticated, true);
  assert.equal(peer.scopes.has('sync'), true, 'the pool peer keeps its sync scope');
  for (const pathname of ['/api/sync/manifest', '/api/sync/outbox']) {
    assert.equal(authorize(peer, getHttpAuthRule('GET', pathname), { enforceStepUp: true }).ok, true, pathname);
  }
});
