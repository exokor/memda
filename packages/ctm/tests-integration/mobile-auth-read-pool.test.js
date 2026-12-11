'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const authStore = require('../lib/mobile-auth-store');
const ownerAuthStore = require('../lib/owner-auth-store');
const { migrateToV39 } = require('../lib/migrations/v39-microsoft-owner-auth');
const domainDbPaths = require('../lib/domain-db-paths');
const { createReadPoolClient } = require('../lib/read-pool-client');

const OWNER_CONFIG = {
  issuer: 'https://login.microsoftonline.com/tenant-read/v2.0',
  tenantId: 'tenant-read',
  clientId: 'client-read',
  instanceId: 'instance-read',
  origin: 'https://ctm-read.example.com',
};

function createOwnerAuthDatabase(Database, dbPath, { fingerprint, flipped } = {}) {
  const db = new Database(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  if (flipped !== undefined) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('domain_routing_flip:core', JSON.stringify(flipped));
  }
  migrateToV39({ getDb: () => db, setSchemaVersion() {}, log: { log() {} } });
  ownerAuthStore.reconcileOwnerConfig(db, { ...OWNER_CONFIG, fingerprint, now: 10_000 });
  db.close();
}

function seedOwnerSession(db) {
  const identity = {
    issuer: OWNER_CONFIG.issuer,
    subject: 'owner-subject-read-pool',
    tenantId: OWNER_CONFIG.tenantId,
    clientId: OWNER_CONFIG.clientId,
    displayLabel: 'Owner for read-pool test',
  };
  const enrollment = ownerAuthStore.openOwnerEnrollment(db, { expectedGeneration: 0, now: 10_001 });
  const candidateTx = ownerAuthStore.createOidcTransaction(db, {
    state: 'read-pool-enrollment-state', nonce: 'read-pool-enrollment-nonce',
    codeVerifier: 'read-pool-enrollment-verifier', browserCookie: 'read-pool-enrollment-cookie',
    enrollmentId: enrollment.id, now: 10_002,
  });
  ownerAuthStore.claimOidcTransaction(db, {
    state: 'read-pool-enrollment-state', browserCookie: 'read-pool-enrollment-cookie', now: 10_002,
  });
  const candidate = ownerAuthStore.completeOwnerLogin(db, {
    transactionId: candidateTx.id, identity, now: 10_003,
  });
  ownerAuthStore.bindOwnerCandidate(db, {
    enrollmentId: enrollment.id, candidateId: candidate.candidateId, expectedGeneration: 0, now: 10_004,
  });
  const loginTx = ownerAuthStore.createOidcTransaction(db, {
    state: 'read-pool-login-state', nonce: 'read-pool-login-nonce',
    codeVerifier: 'read-pool-login-verifier', browserCookie: 'read-pool-login-cookie', now: 10_005,
  });
  ownerAuthStore.claimOidcTransaction(db, {
    state: 'read-pool-login-state', browserCookie: 'read-pool-login-cookie', now: 10_006,
  });
  return ownerAuthStore.completeOwnerLogin(db, { transactionId: loginTx.id, identity, now: 10_007 });
}

test('mobile-auth read-pool op uses a read-only connection and an allowlisted method', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-auth-read-pool-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'mobile-auth-read-pool-test' });
  const db = new Database(dbPath);
  authStore.ensureMobileAuthSchema(db);
  const claim = authStore.createDeviceClaim(db, {
    label: 'Test Phone',
    origin: 'https://ctm.example.com',
    scopes: ['read'],
  });
  db.close();

  const pool = createReadPoolClient({ size: 1 });
  try {
    const result = await pool.request('readMobileAuthStore', {
      dbPath,
      method: 'verifyDeviceClaimSecret',
      args: [claim.id, claim.secret],
    });
    assert.equal(result.value.id, claim.id);
    assert.equal(result.value.label, 'Test Phone');

    await assert.rejects(
      pool.request('readMobileAuthStore', { dbPath, method: 'revokeAllDeviceTokens', args: [] }),
      (error) => error?.code === 'CTM_MOBILE_AUTH_READ_METHOD_FORBIDDEN',
    );
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mobile-auth proof snapshots and step-up hash lookups stay readonly and device-bound', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-auth-proof-read-pool-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'mobile-auth-proof-read-pool-test' });
  const db = new Database(dbPath);
  authStore.ensureMobileAuthSchema(db);
  const claim = authStore.createDeviceClaim(db, {
    label: 'Proof Test Device',
    origin: 'https://ctm-proof.example.com',
    scopes: ['respond'],
    secret: 'proof-test-claim-secret',
  });
  const issued = authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    origin: 'https://ctm-proof.example.com',
    rpId: 'ctm-proof.example.com',
    credential: { id: 'proof-test-credential', publicKey: Buffer.from('test-public-key') },
  });
  const deviceId = issued.device.id;
  const deviceTokenHash = crypto.createHash('sha256').update(issued.token, 'utf8').digest('hex');
  const stepUp = authStore.createStepUpSession(db, deviceId, { ttlMs: 60_000 });
  const stepUpHash = crypto.createHash('sha256').update(stepUp.token, 'utf8').digest('hex');
  const deletedStepUp = authStore.createStepUpSession(db, deviceId, { ttlMs: 60_000 });
  const deletedStepUpHash = crypto.createHash('sha256').update(deletedStepUp.token, 'utf8').digest('hex');
  db.prepare('DELETE FROM ctm_step_up_sessions WHERE id_hash = ?').run(deletedStepUpHash);
  const stepUpBefore = db.prepare('SELECT * FROM ctm_step_up_sessions WHERE id_hash = ? AND device_token_id = ?')
    .get(stepUpHash, deviceId);
  const deviceBefore = db.prepare('SELECT id, token_hash, scopes, created_at, expires_at, revoked_at FROM ctm_device_tokens WHERE id = ?')
    .get(deviceId);
  const publicDeviceBefore = authStore.getDeviceToken(db, deviceId);
  assert.equal(Object.hasOwn(publicDeviceBefore, 'token_hash'), false,
    'the existing public-shaped device projection must not expose its credential hash');

  const pool = createReadPoolClient({ size: 1 });
  try {
    const snapshot = await pool.request('readMobileAuthStore', {
      dbPath,
      method: 'getDeviceCredentialSnapshot',
      args: [deviceId],
    });
    assert.deepEqual(Object.keys(snapshot.value).sort(), [
      'created_at', 'expires_at', 'id', 'revoked_at', 'scopes', 'token_hash',
    ]);
    assert.equal(snapshot.value.id, deviceId);
    assert.equal(snapshot.value.token_hash, deviceTokenHash);
    assert.equal(snapshot.value.scopes, deviceBefore.scopes);
    assert.equal(JSON.stringify(snapshot.value).includes(issued.token), false);

    const currentStepUp = await pool.request('readMobileAuthStore', {
      dbPath,
      method: 'getStepUpSessionByHash',
      args: [deviceId, stepUpHash, stepUp.expiresAt - 1],
    });
    assert.equal(currentStepUp.value.id_hash, stepUpHash);
    assert.equal(currentStepUp.value.device_token_id, deviceId);
    assert.equal(currentStepUp.value.expires_at, stepUp.expiresAt);
    assert.equal(JSON.stringify(currentStepUp.value).includes(stepUp.token), false);
    assert.equal((await pool.request('readMobileAuthStore', {
      dbPath, method: 'getStepUpSessionByHash', args: [deviceId, 'malformed', stepUp.expiresAt - 1],
    })).value, null);
    assert.equal((await pool.request('readMobileAuthStore', {
      dbPath, method: 'getStepUpSessionByHash', args: [deviceId, '0'.repeat(64), stepUp.expiresAt - 1],
    })).value, null);
    assert.equal((await pool.request('readMobileAuthStore', {
      dbPath, method: 'getStepUpSessionByHash', args: ['different-device-id', stepUpHash, stepUp.expiresAt - 1],
    })).value, null);
    assert.equal((await pool.request('readMobileAuthStore', {
      dbPath, method: 'getStepUpSessionByHash', args: [deviceId, stepUpHash, stepUp.expiresAt],
    })).value, null);
    assert.equal((await pool.request('readMobileAuthStore', {
      dbPath, method: 'getStepUpSessionByHash', args: [deviceId, deletedStepUpHash, stepUp.expiresAt - 1],
    })).value, null);
    await assert.rejects(
      pool.request('readMobileAuthStore', { dbPath, method: 'revokeDeviceToken', args: [deviceId] }),
      (error) => error?.code === 'CTM_MOBILE_AUTH_READ_METHOD_FORBIDDEN',
    );

    assert.deepEqual(db.prepare('SELECT * FROM ctm_step_up_sessions WHERE id_hash = ? AND device_token_id = ?')
      .get(stepUpHash, deviceId), stepUpBefore, 'step-up reads do not renew or mutate the row');
    assert.deepEqual(db.prepare('SELECT id, token_hash, scopes, created_at, expires_at, revoked_at FROM ctm_device_tokens WHERE id = ?')
      .get(deviceId), deviceBefore, 'credential snapshots do not renew or mutate the token row');
    assert.equal(Object.hasOwn(authStore.getDeviceToken(db, deviceId), 'token_hash'), false);
  } finally {
    await pool.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('owner-auth read operation follows base authority before flip and core authority after flip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-auth-read-pool-'));
  const basePath = path.join(tmpDir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'owner-auth-read-pool-test' });
  let pool;
  try {
    createOwnerAuthDatabase(Database, basePath, { fingerprint: 'base-authority' });
    pool = createReadPoolClient({ size: 1 });
    const preFlip = await pool.request('readOwnerAuthStore', { dbPath: basePath, method: 'getOwnerBinding', args: [] });
    assert.equal(preFlip.value.configFingerprint, 'base-authority');

    const corePath = domainDbPaths.resolveDomainDbPath('core', basePath, { splitEnabled: true, flipped: true });
    createOwnerAuthDatabase(Database, corePath, { fingerprint: 'core-authority' });
    const seededCore = new Database(corePath);
    const oldSession = seedOwnerSession(seededCore);
    seededCore.close();
    const base = new Database(basePath);
    base.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    base.close();

    const postFlip = await pool.request('readOwnerAuthStore', {
      dbPath: corePath, baseDbPath: basePath, method: 'getOwnerBinding', args: [],
    });
    assert.equal(postFlip.value.configFingerprint, 'core-authority');
    await assert.rejects(
      pool.request('readOwnerAuthStore', {
        dbPath: corePath, baseDbPath: '', method: 'getOwnerBinding', args: [],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE',
    );
    const sessionBeforeReplace = await pool.request('readOwnerAuthStore', {
      dbPath: corePath,
      baseDbPath: basePath,
      method: 'resolveOwnerSession',
      args: [{ token: oldSession.token, origin: OWNER_CONFIG.origin, instanceId: OWNER_CONFIG.instanceId, now: 10_008 }],
    });
    assert.equal(sessionBeforeReplace.value.ok, true);

    const replacementPath = path.join(tmpDir, 'core-replacement.db');
    const oldCoreSnapshotPath = path.join(tmpDir, 'core-old-snapshot.db');
    createOwnerAuthDatabase(Database, replacementPath, { fingerprint: 'core-replacement' });
    fs.renameSync(corePath, oldCoreSnapshotPath);
    fs.renameSync(replacementPath, corePath);
    const replacementBinding = await pool.request('readOwnerAuthStore', {
      dbPath: corePath, baseDbPath: basePath, method: 'getOwnerBinding', args: [],
    });
    assert.equal(replacementBinding.value.configFingerprint, 'core-replacement');
    const sessionAfterReplace = await pool.request('readOwnerAuthStore', {
      dbPath: corePath,
      baseDbPath: basePath,
      method: 'resolveOwnerSession',
      args: [{ token: oldSession.token, origin: OWNER_CONFIG.origin, instanceId: OWNER_CONFIG.instanceId, now: 10_009 }],
    });
    assert.deepEqual(sessionAfterReplace.value, { ok: false, code: 'missing' });
    await assert.rejects(
      pool.request('readOwnerAuthStore', { dbPath: basePath, method: 'reconcileOwnerConfig', args: [] }),
      (error) => error?.code === 'CTM_OWNER_READ_METHOD_FORBIDDEN',
    );

    const afterMarkerRemoval = new Database(basePath);
    afterMarkerRemoval.prepare('DELETE FROM settings WHERE key = ?').run('domain_routing_flip:core');
    afterMarkerRemoval.close();
    await assert.rejects(
      pool.request('readOwnerAuthStore', {
        dbPath: corePath, baseDbPath: basePath, method: 'getOwnerBinding', args: [],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE',
    );

    const malformedMarker = new Database(basePath);
    malformedMarker.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('domain_routing_flip:core', 'malformed-routing-value');
    malformedMarker.close();
    await assert.rejects(
      pool.request('readOwnerAuthStore', {
        dbPath: corePath, baseDbPath: basePath, method: 'getOwnerBinding', args: [],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE',
    );

    const restoreMarker = new Database(basePath);
    restoreMarker.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('domain_routing_flip:core', JSON.stringify('flipped'));
    restoreMarker.close();

    const otherBasePath = path.join(tmpDir, 'other-task-manager.db');
    createOwnerAuthDatabase(Database, otherBasePath, { fingerprint: 'other-base' });
    const otherBase = await pool.request('readOwnerAuthStore', { dbPath: otherBasePath, method: 'getOwnerBinding', args: [] });
    assert.equal(otherBase.value.configFingerprint, 'other-base');
    fs.rmSync(corePath, { force: true });
    await assert.rejects(
      pool.request('readOwnerAuthStore', {
        dbPath: corePath, baseDbPath: basePath, method: 'getOwnerBinding', args: [],
      }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE',
    );
  } finally {
    if (pool) await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('owner-auth read denies post-flip missing core and unreadable routing authority', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-auth-read-denial-'));
  const Database = loadSqliteDriver({ source: 'owner-auth-read-denial-test' });
  let pool;
  try {
    const flippedPath = path.join(tmpDir, 'flipped.db');
    createOwnerAuthDatabase(Database, flippedPath, { fingerprint: 'stale-base', flipped: 'flipped' });
    pool = createReadPoolClient({ size: 1 });
    await assert.rejects(
      pool.request('readOwnerAuthStore', { dbPath: flippedPath, method: 'getOwnerBinding', args: [] }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE',
    );
    await pool.close();
    pool = null;

    const unreadablePath = path.join(tmpDir, 'unreadable.db');
    const unreadable = new Database(unreadablePath);
    migrateToV39({ getDb: () => unreadable, setSchemaVersion() {}, log: { log() {} } });
    ownerAuthStore.reconcileOwnerConfig(unreadable, { ...OWNER_CONFIG, fingerprint: 'no-settings', now: 10_000 });
    unreadable.close();
    pool = createReadPoolClient({ size: 1 });
    await assert.rejects(
      pool.request('readOwnerAuthStore', { dbPath: unreadablePath, method: 'getOwnerBinding', args: [] }),
      (error) => error?.code === 'CTM_OWNER_AUTHORITY_UNAVAILABLE',
    );
  } finally {
    if (pool) await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mobile-auth root authorization snapshot is one readonly device-bound joined read', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-auth-root-snapshot-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const Database = loadSqliteDriver({ source: 'mobile-auth-root-snapshot-read-pool-test' });
  const db = new Database(dbPath);
  authStore.ensureMobileAuthSchema(db);
  const issue = (label) => {
    const claim = authStore.createDeviceClaim(db, {
      label,
      origin: 'https://ctm-root-snapshot.example.com',
      scopes: ['respond'],
      secret: `${label}-claim-secret`,
    });
    return authStore.finishDeviceClaim(db, {
      claimId: claim.id,
      secret: claim.secret,
      origin: 'https://ctm-root-snapshot.example.com',
      rpId: 'ctm-root-snapshot.example.com',
      credential: { id: `${label}-credential`, publicKey: Buffer.from('test-public-key') },
    });
  };
  const first = issue('root-snapshot-first');
  const second = issue('root-snapshot-second');
  const stepUp = authStore.createStepUpSession(db, first.device.id, { ttlMs: 60_000 });
  const stepUpHash = crypto.createHash('sha256').update(stepUp.token, 'utf8').digest('hex');
  const firstBefore = db.prepare('SELECT id, token_hash, scopes, created_at, expires_at, revoked_at FROM ctm_device_tokens WHERE id = ?')
    .get(first.device.id);
  const stepUpBefore = db.prepare('SELECT id_hash, device_token_id, created_at, expires_at FROM ctm_step_up_sessions WHERE id_hash = ?')
    .get(stepUpHash);
  db.close();

  const pool = createReadPoolClient({ size: 1 });
  try {
    const readSnapshot = (deviceId, hash = stepUpHash) => pool.request('readMobileAuthStore', {
      dbPath,
      method: 'getDeviceRootPromptAuthSnapshot',
      args: [deviceId, hash],
    });
    const joined = await readSnapshot(first.device.id);
    assert.deepEqual(Object.keys(joined.value).sort(), [
      'created_at', 'expires_at', 'id', 'revoked_at', 'scopes', 'step_up_device_token_id',
      'step_up_expires_at', 'step_up_id_hash', 'token_hash',
    ]);
    assert.equal(joined.value.id, first.device.id);
    assert.equal(joined.value.token_hash, crypto.createHash('sha256').update(first.token, 'utf8').digest('hex'));
    assert.equal(joined.value.step_up_id_hash, stepUpHash);
    assert.equal(joined.value.step_up_device_token_id, first.device.id);
    assert.equal(joined.value.step_up_expires_at, stepUp.expiresAt);
    assert.equal(JSON.stringify(joined.value).includes(first.token), false);
    assert.equal(JSON.stringify(joined.value).includes(stepUp.token), false);
    const withoutStepUp = await readSnapshot(first.device.id, '');
    assert.equal(withoutStepUp.value.id, first.device.id);
    assert.equal(withoutStepUp.value.step_up_id_hash, null,
      'an empty step-up digest yields the device row without any step-up authority');
    assert.equal((await readSnapshot(second.device.id)).value.step_up_id_hash, null,
      'a step-up hash for another device cannot join onto this device row');

    const checkDevice = async () => (await readSnapshot(first.device.id)).value;
    const dbForChecks = new Database(dbPath);
    try {
      assert.deepEqual(dbForChecks.prepare('SELECT id, token_hash, scopes, created_at, expires_at, revoked_at FROM ctm_device_tokens WHERE id = ?')
        .get(first.device.id), firstBefore);
      assert.deepEqual(dbForChecks.prepare('SELECT id_hash, device_token_id, created_at, expires_at FROM ctm_step_up_sessions WHERE id_hash = ?')
        .get(stepUpHash), stepUpBefore);
      assert.equal((await readSnapshot(null)).value, null);
      assert.equal((await readSnapshot('')).value, null);
      assert.equal((await readSnapshot(first.device.id, 'A'.repeat(64))).value, null,
        'uppercase noncanonical step-up digests are malformed arguments');
      assert.equal((await readSnapshot(first.device.id, 'malformed')).value, null,
        'non-digest step-up arguments are rejected');
      assert.deepEqual(dbForChecks.prepare('SELECT id, token_hash, scopes, created_at, expires_at, revoked_at FROM ctm_device_tokens WHERE id = ?')
        .get(first.device.id), firstBefore, 'joined reads leave device credentials unchanged');
      assert.deepEqual(dbForChecks.prepare('SELECT id_hash, device_token_id, created_at, expires_at FROM ctm_step_up_sessions WHERE id_hash = ?')
        .get(stepUpHash), stepUpBefore, 'joined reads leave step-up rows unchanged');

      dbForChecks.prepare('UPDATE ctm_device_tokens SET token_hash = ?, scopes = ? WHERE id = ?')
        .run('a'.repeat(64), JSON.stringify(['read']), first.device.id);
      const rotatedAndNarrowed = await checkDevice();
      assert.equal(rotatedAndNarrowed.token_hash, 'a'.repeat(64));
      assert.equal(rotatedAndNarrowed.scopes, JSON.stringify(['read']));
      assert.equal(rotatedAndNarrowed.step_up_id_hash, stepUpHash);

      dbForChecks.prepare('UPDATE ctm_device_tokens SET revoked_at = ? WHERE id = ?')
        .run(firstBefore.created_at + 1, first.device.id);
      assert.notEqual((await checkDevice()).revoked_at, null, 'revocation is reflected in the next read');
      dbForChecks.prepare('DELETE FROM ctm_step_up_sessions WHERE id_hash = ?').run(stepUpHash);
      const deletedStepUp = await checkDevice();
      assert.equal(deletedStepUp.step_up_id_hash, null);
      assert.equal(deletedStepUp.step_up_device_token_id, null);
      assert.equal(deletedStepUp.step_up_expires_at, null);
      assert.equal((await readSnapshot('deleted-device-id')).value, null,
        'a deleted or absent device credential cannot produce an authorization snapshot');
    } finally {
      dbForChecks.close();
    }
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The claim-secret digest is compared in CONSTANT TIME — a
// length mismatch short-circuits to a clean refusal instead of throwing. Moved here from
// tests-integration/mobile-auth-store.test.js, which sits at its 1500-line cap; this is the sibling
// mobile-auth integration file and already mints device rows against a real sqlite database.
// ---------------------------------------------------------------------------------------------
test('the claim-secret digest is compared with crypto.timingSafeEqual; a bad length is a clean claim_not_found', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mobile-auth-claim-digest-'));
  const Database = loadSqliteDriver({ source: 'mobile-auth-claim-digest-test' });
  const db = new Database(path.join(tmpDir, 'task-manager.db'));
  const real = crypto.timingSafeEqual;
  const seen = [];
  try {
    authStore.ensureMobileAuthSchema(db);
    const claim = authStore.createDeviceClaim(db, { label: 'Phone', scopes: ['read'], origin: 'https://ctm.example.com' });
    crypto.timingSafeEqual = (a, b) => { seen.push([a.length, b.length]); return real(a, b); };
    try {
      // A correct secret resolves, and its digest comparison went through timingSafeEqual (64-char hex digests).
      assert.equal(authStore.verifyDeviceClaimSecret(db, claim.id, claim.secret).id, claim.id);
      assert.deepEqual(seen, [[64, 64]], 'sha256 hex is 64 chars -> 64 utf8 bytes on both sides');
      // A wrong secret of the same length is still a clean refusal, still constant-time.
      assert.throws(() => authStore.verifyDeviceClaimSecret(db, claim.id, 'x'.repeat(claim.secret.length)), /claim_not_found/);
      assert.equal(seen.length, 2);
    } finally {
      crypto.timingSafeEqual = real;
    }
    // A stored digest of a DIFFERENT length is refused BEFORE timingSafeEqual is reached — no throw.
    db.prepare('UPDATE ctm_device_claims SET secret_hash = ? WHERE id = ?').run('abc', claim.id);
    assert.throws(() => authStore.verifyDeviceClaimSecret(db, claim.id, claim.secret), /claim_not_found/);
    assert.equal(seen.length, 2, 'the unequal-length compare short-circuits without calling timingSafeEqual');
  } finally {
    crypto.timingSafeEqual = real;
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
