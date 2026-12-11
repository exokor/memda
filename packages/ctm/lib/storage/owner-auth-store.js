'use strict';

const crypto = require('node:crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SESSION_ABSOLUTE_MS = 7 * DAY_MS;
const DEFAULT_SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
const DEFAULT_ENROLLMENT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TRANSACTION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSION_ABSOLUTE_MS = 365 * DAY_MS;
const MAX_TEMP_TTL_MS = 60 * 60 * 1000;
const MAX_ACTIVE_ENROLLMENTS = 4;
const MAX_ACTIVE_TRANSACTIONS = 256;
const MAX_CANDIDATES_PER_ENROLLMENT = 20;
const ACTIVITY_WRITE_INTERVAL_MS = 60 * 1000;
const OWNER_AUTH_TABLES = Object.freeze([
  'ctm_owner_binding', 'ctm_owner_sessions', 'ctm_owner_oidc_transactions',
  'ctm_owner_candidates', 'ctm_owner_enrollments',
]);
const READ_METHODS = new Set(['getOwnerBinding', 'listOwnerCandidates', 'resolveOwnerSession']);
const MUTATION_METHODS = new Set([
  'reconcileOwnerConfig',
  'openOwnerEnrollment',
  'createOidcTransaction',
  'claimOidcTransaction',
  'finishOidcTransaction',
  'completeOwnerLogin',
  'bindOwnerCandidate',
  'recordOwnerActivity',
  'revokeOwnerSessions',
  'unbindOwner',
  'cleanupOwnerArtifacts',
]);

class OwnerAuthError extends Error {
  constructor(code, message = 'Owner authentication storage request failed') {
    super(message);
    this.name = 'OwnerAuthError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new OwnerAuthError(code, message);
}

function isOwnerError(error) {
  return typeof error?.code === 'string' && error.code.startsWith('CTM_OWNER_');
}

function sqlGuard(fn) {
  try {
    return fn();
  } catch (error) {
    if (isOwnerError(error)) throw error;
    throw new OwnerAuthError('CTM_OWNER_SQL_FAILED');
  }
}

function assertDb(db) {
  if (!db || typeof db.prepare !== 'function') fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  return db;
}

function nowMs(options = {}) {
  const value = options.now === undefined ? Date.now() : options.now;
  if (!Number.isSafeInteger(value) || value < 0) fail('CTM_OWNER_INVALID_TIME');
  return value;
}

function runImmediate(db, fn) {
  assertDb(db);
  return sqlGuard(() => {
    if (typeof db.transaction !== 'function') fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
    const transaction = db.transaction(fn);
    return typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
  });
}

function safeString(value, maxBytes, code = 'CTM_OWNER_INVALID_INPUT') {
  if (typeof value !== 'string') fail(code);
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || Buffer.byteLength(value, 'utf8') > maxBytes) fail(code);
  return value;
}

function safeDisplayLabel(value) {
  if (typeof value !== 'string') fail('CTM_OWNER_INVALID_IDENTITY');
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(value, 'utf8') > 512 || Buffer.byteLength(trimmed, 'utf8') > 256) {
    fail('CTM_OWNER_INVALID_IDENTITY');
  }
  return trimmed;
}

function optionalId(value, code = 'CTM_OWNER_INVALID_INPUT') {
  if (value == null) return null;
  return safeString(value, 128, code);
}

function positiveInteger(value, max, code = 'CTM_OWNER_INVALID_INPUT') {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) fail(code);
  return value;
}

function boundedLimit(value, fallback, max) {
  const limit = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) fail('CTM_OWNER_INVALID_LIMIT');
  return limit;
}

function operationOptions(args) {
  if (!Array.isArray(args) || args.length > 1) fail('CTM_OWNER_INVALID_INPUT');
  if (args.length === 0) return {};
  const value = args[0];
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('CTM_OWNER_INVALID_INPUT');
  return value;
}

function randomId(prefix, bytes = 18) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashValue(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sameHash(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== 64 || right.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function configuredBinding(db) {
  const row = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
  if (!row) fail('CTM_OWNER_NOT_CONFIGURED');
  return row;
}

function readBinding(db) {
  const row = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
  return row ? bindingFromRow(row) : null;
}

function bindingFromRow(row) {
  if (!row) return null;
  return {
    id: 1,
    active: row.active === 1,
    generation: Number(row.generation),
    configGeneration: Number(row.config_generation),
    configFingerprint: row.config_fingerprint,
    issuer: row.issuer,
    tenantId: row.tenant_id,
    clientId: row.client_id,
    instanceId: row.instance_id,
    origin: row.origin,
    subject: row.subject,
    sessionAbsoluteMs: Number(row.session_absolute_ms),
    sessionIdleMs: Number(row.session_idle_ms),
    boundAt: row.bound_at == null ? null : Number(row.bound_at),
    updatedAt: Number(row.updated_at),
  };
}

function enrollmentFromRow(row) {
  return {
    id: row.id,
    issuer: row.issuer,
    tenantId: row.tenant_id,
    clientId: row.client_id,
    instanceId: row.instance_id,
    origin: row.origin,
    configGeneration: Number(row.config_generation),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
  };
}

function sessionFromRow(row) {
  return {
    id: row.id,
    sessionId: row.id,
    generation: Number(row.owner_generation),
    instanceId: row.instance_id,
    origin: row.origin,
    clientId: row.client_id,
    createdAt: Number(row.created_at),
    lastActivityAt: Number(row.last_activity_at),
    idleExpiresAt: Number(row.idle_expires_at),
    expiresAt: Number(row.absolute_expires_at),
    csrfToken: row.csrf_token,
    displayLabel: row.display_label,
    revoked: row.revoked_at != null,
  };
}

function invalidateArtifacts(db, now) {
  db.prepare(`UPDATE ctm_owner_oidc_transactions
      SET status = 'failed', nonce = NULL, code_verifier = NULL
      WHERE status IN ('pending', 'processing')`).run();
  db.prepare(`UPDATE ctm_owner_enrollments SET consumed_at = COALESCE(consumed_at, ?)
      WHERE consumed_at IS NULL`).run(now);
  db.prepare(`UPDATE ctm_owner_candidates SET consumed_at = COALESCE(consumed_at, ?)
      WHERE consumed_at IS NULL`).run(now);
}

function revokeAllRows(db, now, generation = null) {
  const rows = generation == null
    ? db.prepare('SELECT id FROM ctm_owner_sessions WHERE revoked_at IS NULL ORDER BY id').all()
    : db.prepare('SELECT id FROM ctm_owner_sessions WHERE revoked_at IS NULL AND owner_generation = ? ORDER BY id').all(generation);
  if (rows.length) {
    const ids = rows.map((row) => row.id);
    if (generation == null) {
      db.prepare('UPDATE ctm_owner_sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(now);
    } else {
      db.prepare('UPDATE ctm_owner_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND owner_generation = ?')
        .run(now, generation);
    }
    return ids;
  }
  return [];
}

function configFromOptions(options = {}) {
  const fingerprint = safeString(options.fingerprint, 512, 'CTM_OWNER_INVALID_CONFIG');
  const issuer = safeString(options.issuer, 2048, 'CTM_OWNER_INVALID_CONFIG');
  const tenantId = safeString(options.tenantId, 512, 'CTM_OWNER_INVALID_CONFIG');
  const clientId = safeString(options.clientId, 512, 'CTM_OWNER_INVALID_CONFIG');
  const instanceId = safeString(options.instanceId, 512, 'CTM_OWNER_INVALID_CONFIG');
  const origin = safeString(options.origin, 2048, 'CTM_OWNER_INVALID_CONFIG');
  const sessionAbsoluteMs = positiveInteger(
    options.sessionAbsoluteMs === undefined ? DEFAULT_SESSION_ABSOLUTE_MS : options.sessionAbsoluteMs,
    MAX_SESSION_ABSOLUTE_MS,
    'CTM_OWNER_INVALID_CONFIG',
  );
  const sessionIdleMs = positiveInteger(
    options.sessionIdleMs === undefined ? DEFAULT_SESSION_IDLE_MS : options.sessionIdleMs,
    MAX_SESSION_ABSOLUTE_MS,
    'CTM_OWNER_INVALID_CONFIG',
  );
  if (sessionIdleMs > sessionAbsoluteMs) fail('CTM_OWNER_INVALID_CONFIG');
  return { fingerprint, issuer, tenantId, clientId, instanceId, origin, sessionAbsoluteMs, sessionIdleMs };
}

function identityFromOptions(identity = {}) {
  return {
    issuer: safeString(identity.issuer, 2048, 'CTM_OWNER_INVALID_IDENTITY'),
    subject: safeString(identity.subject, 1024, 'CTM_OWNER_INVALID_IDENTITY'),
    tenantId: safeString(identity.tenantId, 512, 'CTM_OWNER_INVALID_IDENTITY'),
    clientId: safeString(identity.clientId, 512, 'CTM_OWNER_INVALID_IDENTITY'),
    displayLabel: safeDisplayLabel(identity.displayLabel),
  };
}

function matchesConfig(row, config) {
  return row.issuer === config.issuer
    && row.tenant_id === config.tenantId
    && row.client_id === config.clientId
    && row.instance_id === config.instanceId
    && row.origin === config.origin
    && Number(row.session_absolute_ms) === config.sessionAbsoluteMs
    && Number(row.session_idle_ms) === config.sessionIdleMs
    && row.config_fingerprint === config.fingerprint;
}

function transactionMatchesBinding(transaction, binding) {
  return Number(transaction.config_generation) === Number(binding.config_generation)
    && transaction.issuer === binding.issuer
    && transaction.tenant_id === binding.tenant_id
    && transaction.client_id === binding.client_id
    && transaction.instance_id === binding.instance_id
    && transaction.origin === binding.origin;
}

function liveEnrollment(db, enrollmentId, binding, now) {
  if (!enrollmentId) return null;
  const enrollment = db.prepare('SELECT * FROM ctm_owner_enrollments WHERE id = ?').get(enrollmentId);
  if (!enrollment
    || enrollment.consumed_at != null
    || Number(enrollment.expires_at) <= now
    || Number(enrollment.config_generation) !== Number(binding.config_generation)
    || enrollment.issuer !== binding.issuer
    || enrollment.tenant_id !== binding.tenant_id
    || enrollment.client_id !== binding.client_id
    || enrollment.instance_id !== binding.instance_id
    || enrollment.origin !== binding.origin) return null;
  return enrollment;
}

function getOwnerBinding(db) {
  return sqlGuard(() => {
    assertDb(db);
    return readBinding(db);
  });
}

function reconcileOwnerConfig(db, options = {}) {
  const config = configFromOptions(options);
  const now = nowMs(options);
  return runImmediate(db, () => {
    const old = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
    if (!old) {
      db.prepare(`INSERT INTO ctm_owner_binding (
        id, active, generation, config_generation, config_fingerprint,
        issuer, tenant_id, client_id, instance_id, origin,
        session_absolute_ms, session_idle_ms, subject, bound_at, updated_at
      ) VALUES (1, 0, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`)
        .run(config.fingerprint, config.issuer, config.tenantId, config.clientId, config.instanceId,
          config.origin, config.sessionAbsoluteMs, config.sessionIdleMs, now);
      return { binding: readBinding(db), revokedSessionIds: [] };
    }

    if (matchesConfig(old, config)) return { binding: bindingFromRow(old), revokedSessionIds: [] };

    const namespaceChanged = old.issuer !== config.issuer
      || old.tenant_id !== config.tenantId
      || old.client_id !== config.clientId
      || old.instance_id !== config.instanceId;
    const ownerConfigChanged = namespaceChanged
      || old.origin !== config.origin
      || Number(old.session_absolute_ms) !== config.sessionAbsoluteMs
      || Number(old.session_idle_ms) !== config.sessionIdleMs;
    const fingerprintChanged = old.config_fingerprint !== config.fingerprint;
    const nextConfigGeneration = Number(old.config_generation) + (fingerprintChanged ? 1 : 0);
    const nextGeneration = Number(old.generation) + (ownerConfigChanged ? 1 : 0);
    const revokedSessionIds = ownerConfigChanged ? revokeAllRows(db, now) : [];

    db.prepare(`UPDATE ctm_owner_binding SET
      active = CASE WHEN ? = 1 THEN 0 ELSE active END,
      generation = ?, config_generation = ?, config_fingerprint = ?,
      issuer = ?, tenant_id = ?, client_id = ?, instance_id = ?, origin = ?,
      session_absolute_ms = ?, session_idle_ms = ?,
      subject = CASE WHEN ? = 1 THEN NULL ELSE subject END,
      bound_at = CASE WHEN ? = 1 THEN NULL ELSE bound_at END,
      updated_at = ? WHERE id = 1`)
      .run(namespaceChanged ? 1 : 0, nextGeneration, nextConfigGeneration, config.fingerprint,
        config.issuer, config.tenantId, config.clientId, config.instanceId, config.origin,
        config.sessionAbsoluteMs, config.sessionIdleMs, namespaceChanged ? 1 : 0,
        namespaceChanged ? 1 : 0, now);
    invalidateArtifacts(db, now);
    return { binding: readBinding(db), revokedSessionIds };
  });
}

function pruneExpiredTemporaryRows(db, now, limit) {
  let left = limit;
  const counts = { transactions: 0, candidates: 0, enrollments: 0 };
  const tables = [
    ['transactions', 'ctm_owner_oidc_transactions', 'expires_at <= ?'],
    ['candidates', 'ctm_owner_candidates', 'expires_at <= ? OR consumed_at IS NOT NULL'],
    ['enrollments', 'ctm_owner_enrollments', 'expires_at <= ? OR consumed_at IS NOT NULL'],
  ];
  for (const [name, table, predicate] of tables) {
    if (left <= 0) break;
    const result = db.prepare(`DELETE FROM ${table} WHERE id IN (
      SELECT id FROM ${table} WHERE ${predicate} ORDER BY expires_at ASC LIMIT ?
    )`).run(now, left);
    counts[name] = Number(result.changes || 0);
    left -= counts[name];
  }
  return counts;
}

function openOwnerEnrollment(db, options = {}) {
  const now = nowMs(options);
  const expectedGeneration = options.expectedGeneration;
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) fail('CTM_OWNER_INVALID_INPUT');
  const ttlMs = positiveInteger(options.ttlMs === undefined ? DEFAULT_ENROLLMENT_TTL_MS : options.ttlMs,
    MAX_TEMP_TTL_MS, 'CTM_OWNER_INVALID_TTL');
  return runImmediate(db, () => {
    pruneExpiredTemporaryRows(db, now, 8);
    const binding = configuredBinding(db);
    if (Number(binding.generation) !== expectedGeneration) fail('CTM_OWNER_GENERATION_CONFLICT');
    const active = db.prepare(`SELECT COUNT(*) AS n FROM ctm_owner_enrollments
      WHERE consumed_at IS NULL AND expires_at > ? AND config_generation = ?`).get(now, binding.config_generation);
    if (Number(active.n) >= MAX_ACTIVE_ENROLLMENTS) fail('CTM_OWNER_ENROLLMENT_LIMIT');
    const id = randomId('enroll');
    const expiresAt = now + ttlMs;
    db.prepare(`INSERT INTO ctm_owner_enrollments (
      id, issuer, tenant_id, client_id, instance_id, origin, config_generation,
      created_at, expires_at, consumed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(id, binding.issuer, binding.tenant_id, binding.client_id, binding.instance_id,
        binding.origin, binding.config_generation, now, expiresAt);
    return enrollmentFromRow(db.prepare('SELECT * FROM ctm_owner_enrollments WHERE id = ?').get(id));
  });
}

function createOidcTransaction(db, options = {}) {
  const now = nowMs(options);
  const state = safeString(options.state, 512, 'CTM_OWNER_INVALID_TRANSACTION');
  const nonce = safeString(options.nonce, 2048, 'CTM_OWNER_INVALID_TRANSACTION');
  const codeVerifier = safeString(options.codeVerifier, 1024, 'CTM_OWNER_INVALID_TRANSACTION');
  const browserCookie = safeString(options.browserCookie, 512, 'CTM_OWNER_INVALID_TRANSACTION');
  const returnPath = options.returnPath === undefined ? '/' : options.returnPath;
  if (returnPath !== '/' && returnPath !== '/setup.html') fail('CTM_OWNER_INVALID_RETURN_PATH');
  const surface = options.surface === undefined ? 'desktop' : safeString(options.surface, 32, 'CTM_OWNER_INVALID_TRANSACTION');
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(surface)) fail('CTM_OWNER_INVALID_TRANSACTION');
  const enrollmentId = optionalId(options.enrollmentId, 'CTM_OWNER_INVALID_TRANSACTION');
  const ttlMs = positiveInteger(options.ttlMs === undefined ? DEFAULT_TRANSACTION_TTL_MS : options.ttlMs,
    MAX_TEMP_TTL_MS, 'CTM_OWNER_INVALID_TTL');
  const stateHash = hashValue(state);
  const cookieHash = hashValue(browserCookie);

  return runImmediate(db, () => {
    const binding = configuredBinding(db);
    if (enrollmentId && !liveEnrollment(db, enrollmentId, binding, now)) fail('CTM_OWNER_ENROLLMENT_INVALID');
    const active = db.prepare(`SELECT COUNT(*) AS n FROM ctm_owner_oidc_transactions
      WHERE status IN ('pending', 'processing') AND expires_at > ?`).get(now);
    if (Number(active.n) >= MAX_ACTIVE_TRANSACTIONS) fail('CTM_OWNER_TRANSACTION_LIMIT');
    const id = randomId('oidc');
    const expiresAt = now + ttlMs;
    db.prepare(`INSERT INTO ctm_owner_oidc_transactions (
      id, state_hash, browser_cookie_hash, nonce, code_verifier, status,
      issuer, tenant_id, client_id, instance_id, origin, config_generation,
      return_path, surface, enrollment_id, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, stateHash, cookieHash, nonce, codeVerifier, binding.issuer, binding.tenant_id,
        binding.client_id, binding.instance_id, binding.origin, binding.config_generation,
        returnPath, surface, enrollmentId, now, expiresAt);
    return { id, expiresAt };
  });
}

function clearTransaction(db, id, status) {
  return db.prepare(`UPDATE ctm_owner_oidc_transactions SET status = ?, nonce = NULL, code_verifier = NULL
    WHERE id = ? AND status IN ('pending', 'processing')`).run(status, id);
}

function claimOidcTransaction(db, options = {}) {
  const now = nowMs(options);
  const state = safeString(options.state, 512, 'CTM_OWNER_INVALID_TRANSACTION');
  const browserCookie = safeString(options.browserCookie, 512, 'CTM_OWNER_INVALID_TRANSACTION');
  const stateHash = hashValue(state);
  const cookieHash = hashValue(browserCookie);
  const result = runImmediate(db, () => {
    const transaction = db.prepare('SELECT * FROM ctm_owner_oidc_transactions WHERE state_hash = ?').get(stateHash);
    if (!transaction || !sameHash(transaction.browser_cookie_hash, cookieHash)) return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    if (transaction.status !== 'pending') return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
    if (Number(transaction.expires_at) <= now || !binding || !transactionMatchesBinding(transaction, binding)) {
      clearTransaction(db, transaction.id, 'failed');
      return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    }
    if (transaction.enrollment_id && !liveEnrollment(db, transaction.enrollment_id, binding, now)) {
      clearTransaction(db, transaction.id, 'failed');
      return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    }
    const updated = db.prepare(`UPDATE ctm_owner_oidc_transactions SET status = 'processing'
      WHERE id = ? AND status = 'pending' AND expires_at > ?`).run(transaction.id, now);
    if (Number(updated.changes) !== 1) return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    return { transaction: db.prepare('SELECT * FROM ctm_owner_oidc_transactions WHERE id = ?').get(transaction.id) };
  });
  if (result.error) fail(result.error);
  const row = result.transaction;
  return {
    id: row.id,
    nonce: row.nonce,
    codeVerifier: row.code_verifier,
    issuer: row.issuer,
    tenantId: row.tenant_id,
    clientId: row.client_id,
    instanceId: row.instance_id,
    origin: row.origin,
    configGeneration: Number(row.config_generation),
    returnPath: row.return_path,
    surface: row.surface,
    enrollmentId: row.enrollment_id,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

function finishOidcTransaction(db, options = {}) {
  const id = safeString(options.id, 128, 'CTM_OWNER_INVALID_TRANSACTION');
  const status = options.status === undefined ? 'failed' : options.status;
  if (status !== 'failed' && status !== 'consumed') fail('CTM_OWNER_INVALID_TRANSACTION');
  return runImmediate(db, () => {
    const result = db.prepare(`UPDATE ctm_owner_oidc_transactions SET status = ?, nonce = NULL, code_verifier = NULL
      WHERE id = ? AND status = 'processing'`).run(status, id);
    if (Number(result.changes) !== 1) fail('CTM_OWNER_TRANSACTION_INVALID');
    return { id, status };
  });
}

function identityMatchesBinding(identity, binding) {
  return identity.issuer === binding.issuer
    && identity.tenantId === binding.tenant_id
    && identity.clientId === binding.client_id;
}

function completeOwnerLogin(db, options = {}) {
  const now = nowMs(options);
  const transactionId = safeString(options.transactionId, 128, 'CTM_OWNER_INVALID_TRANSACTION');
  const identity = identityFromOptions(options.identity);
  const result = runImmediate(db, () => {
    const transaction = db.prepare('SELECT * FROM ctm_owner_oidc_transactions WHERE id = ?').get(transactionId);
    if (!transaction || transaction.status !== 'processing') return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    if (Number(transaction.expires_at) <= now) {
      clearTransaction(db, transaction.id, 'failed');
      return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    }
    const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
    if (!binding || !transactionMatchesBinding(transaction, binding)) {
      clearTransaction(db, transaction.id, 'failed');
      return { error: 'CTM_OWNER_TRANSACTION_INVALID' };
    }
    if (!identityMatchesBinding(identity, binding)) {
      clearTransaction(db, transaction.id, 'failed');
      return { error: 'CTM_OWNER_IDENTITY_MISMATCH' };
    }

    if (transaction.enrollment_id) {
      const enrollment = liveEnrollment(db, transaction.enrollment_id, binding, now);
      if (!enrollment) {
        clearTransaction(db, transaction.id, 'failed');
        return { error: 'CTM_OWNER_ENROLLMENT_INVALID' };
      }
      const activeCandidates = db.prepare(`SELECT COUNT(*) AS n FROM ctm_owner_candidates
        WHERE enrollment_id = ? AND consumed_at IS NULL AND expires_at > ?`).get(enrollment.id, now);
      if (Number(activeCandidates.n) >= MAX_CANDIDATES_PER_ENROLLMENT) {
        clearTransaction(db, transaction.id, 'failed');
        return { error: 'CTM_OWNER_CANDIDATE_LIMIT' };
      }
      const candidateId = randomId('candidate');
      const expiresAt = Math.min(Number(enrollment.expires_at), now + DEFAULT_ENROLLMENT_TTL_MS);
      db.prepare(`INSERT INTO ctm_owner_candidates (
        id, enrollment_id, issuer, subject, tenant_id, client_id, display_label,
        verified_at, expires_at, consumed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
        .run(candidateId, enrollment.id, identity.issuer, identity.subject, identity.tenantId,
          identity.clientId, identity.displayLabel, now, expiresAt);
      clearTransaction(db, transaction.id, 'consumed');
      return { kind: 'candidate', candidateId };
    }

    if (binding.active !== 1 || !binding.subject || identity.subject !== binding.subject) {
      clearTransaction(db, transaction.id, 'failed');
      return { error: 'CTM_OWNER_LOGIN_NOT_BOUND' };
    }

    const sessionId = randomId('owner_session');
    const token = randomToken();
    const csrfToken = randomToken();
    const absoluteExpiresAt = now + Number(binding.session_absolute_ms);
    const idleExpiresAt = Math.min(absoluteExpiresAt, now + Number(binding.session_idle_ms));
    db.prepare(`INSERT INTO ctm_owner_sessions (
      id, token_hash, owner_generation, instance_id, origin, client_id,
      created_at, last_activity_at, idle_expires_at, absolute_expires_at,
      revoked_at, csrf_token, display_label
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
      .run(sessionId, hashValue(token), binding.generation, binding.instance_id, binding.origin,
        binding.client_id, now, now, idleExpiresAt, absoluteExpiresAt, csrfToken, identity.displayLabel);
    clearTransaction(db, transaction.id, 'consumed');
    const sessionRow = db.prepare('SELECT * FROM ctm_owner_sessions WHERE id = ?').get(sessionId);
    return { kind: 'owner', session: sessionFromRow(sessionRow), token };
  });
  if (result.error) fail(result.error);
  return result;
}

function listOwnerCandidates(db, options = {}) {
  const now = nowMs(options);
  const limit = boundedLimit(options.limit, 20, 20);
  return sqlGuard(() => {
    assertDb(db);
    const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
    if (!binding) return [];
    const rows = db.prepare(`SELECT c.* FROM ctm_owner_candidates c
      JOIN ctm_owner_enrollments e ON e.id = c.enrollment_id
      WHERE c.consumed_at IS NULL AND c.expires_at > ?
        AND e.consumed_at IS NULL AND e.expires_at > ?
        AND c.issuer = ? AND c.tenant_id = ? AND c.client_id = ?
        AND e.issuer = ? AND e.tenant_id = ? AND e.client_id = ?
        AND e.instance_id = ? AND e.origin = ?
        AND c.verified_at <= e.expires_at
        AND e.config_generation = ?
      ORDER BY c.verified_at DESC, c.id ASC LIMIT ?`)
      .all(now, now, binding.issuer, binding.tenant_id, binding.client_id,
        binding.issuer, binding.tenant_id, binding.client_id, binding.instance_id,
        binding.origin, binding.config_generation, limit);
    return rows.map((row) => ({
      candidateId: row.id,
      enrollmentId: row.enrollment_id,
      subject: row.subject,
      displayLabel: row.display_label,
      verifiedAt: Number(row.verified_at),
      expiresAt: Number(row.expires_at),
    }));
  });
}

function bindOwnerCandidate(db, options = {}) {
  const now = nowMs(options);
  const enrollmentId = safeString(options.enrollmentId, 128, 'CTM_OWNER_INVALID_INPUT');
  const candidateId = safeString(options.candidateId, 128, 'CTM_OWNER_INVALID_INPUT');
  const expectedGeneration = options.expectedGeneration;
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) fail('CTM_OWNER_INVALID_INPUT');
  return runImmediate(db, () => {
    const binding = configuredBinding(db);
    if (Number(binding.generation) !== expectedGeneration) fail('CTM_OWNER_GENERATION_CONFLICT');
    const enrollment = liveEnrollment(db, enrollmentId, binding, now);
    const candidate = db.prepare('SELECT * FROM ctm_owner_candidates WHERE id = ?').get(candidateId);
    if (!enrollment || !candidate
      || candidate.enrollment_id !== enrollmentId
      || candidate.consumed_at != null
      || Number(candidate.expires_at) <= now
      || Number(candidate.expires_at) > Number(enrollment.expires_at)
      || Number(candidate.verified_at) > Number(enrollment.expires_at)
      || candidate.issuer !== binding.issuer
      || candidate.tenant_id !== binding.tenant_id
      || candidate.client_id !== binding.client_id) fail('CTM_OWNER_CANDIDATE_INVALID');

    const nextGeneration = Number(binding.generation) + 1;
    const bindingUpdate = db.prepare(`UPDATE ctm_owner_binding SET active = 1, subject = ?, generation = ?,
      bound_at = ?, updated_at = ? WHERE id = 1 AND generation = ?`)
      .run(candidate.subject, nextGeneration, now, now, expectedGeneration);
    if (Number(bindingUpdate.changes) !== 1) fail('CTM_OWNER_GENERATION_CONFLICT');
    const selected = db.prepare(`UPDATE ctm_owner_candidates SET consumed_at = ?
      WHERE id = ? AND enrollment_id = ? AND consumed_at IS NULL AND expires_at > ?`)
      .run(now, candidateId, enrollmentId, now);
    const enrolled = db.prepare(`UPDATE ctm_owner_enrollments SET consumed_at = ?
      WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`)
      .run(now, enrollmentId, now);
    if (Number(selected.changes) !== 1 || Number(enrolled.changes) !== 1) fail('CTM_OWNER_CANDIDATE_INVALID');
    db.prepare(`UPDATE ctm_owner_candidates SET consumed_at = COALESCE(consumed_at, ?)
      WHERE consumed_at IS NULL`).run(now);
    db.prepare(`UPDATE ctm_owner_enrollments SET consumed_at = COALESCE(consumed_at, ?)
      WHERE consumed_at IS NULL`).run(now);
    db.prepare(`UPDATE ctm_owner_oidc_transactions
      SET status = 'failed', nonce = NULL, code_verifier = NULL
      WHERE status IN ('pending', 'processing')`).run();
    const revokedSessionIds = revokeAllRows(db, now);
    return { binding: readBinding(db), revokedSessionIds };
  });
}

function resolveOwnerSession(db, options = {}) {
  const token = options.token == null ? '' : options.token;
  if (typeof token !== 'string' || !token || Buffer.byteLength(token, 'utf8') > 1024) return { ok: false, code: 'missing' };
  const origin = options.origin == null ? '' : options.origin;
  const instanceId = options.instanceId == null ? '' : options.instanceId;
  if (typeof origin !== 'string' || typeof instanceId !== 'string' || !origin || !instanceId) return { ok: false, code: 'missing' };
  const now = nowMs(options);
  const tokenHash = hashValue(token);
  return sqlGuard(() => {
    assertDb(db);
    const session = db.prepare('SELECT * FROM ctm_owner_sessions WHERE token_hash = ?').get(tokenHash);
    if (!session) return { ok: false, code: 'missing' };
    const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
    if (session.revoked_at != null) return { ok: false, code: 'revoked' };
    if (!binding || binding.active !== 1 || !binding.subject
      || Number(session.owner_generation) !== Number(binding.generation)) return { ok: false, code: 'revoked' };
    if (session.client_id !== binding.client_id || session.instance_id !== binding.instance_id
      || session.origin !== binding.origin || origin !== binding.origin || instanceId !== binding.instance_id) {
      return { ok: false, code: 'mismatch' };
    }
    const idleExpiresAt = Number(session.idle_expires_at);
    const absoluteExpiresAt = Number(session.absolute_expires_at);
    if (idleExpiresAt <= now || absoluteExpiresAt <= now) return { ok: false, code: 'expired' };
    return {
      ok: true,
      sessionId: session.id,
      generation: Number(session.owner_generation),
      csrfToken: session.csrf_token,
      displayLabel: session.display_label,
      expiresAt: absoluteExpiresAt,
      idleExpiresAt,
      instanceId: session.instance_id,
      origin: session.origin,
    };
  });
}

function recordOwnerActivity(db, options = {}) {
  const now = nowMs(options);
  const sessionId = safeString(options.sessionId, 128, 'CTM_OWNER_INVALID_INPUT');
  const generation = options.generation;
  if (!Number.isSafeInteger(generation) || generation < 0) fail('CTM_OWNER_INVALID_INPUT');
  return runImmediate(db, () => {
    const session = db.prepare('SELECT * FROM ctm_owner_sessions WHERE id = ?').get(sessionId);
    const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
    if (!session) return { ok: false, code: 'missing' };
    if (session.revoked_at != null || !binding || binding.active !== 1
      || Number(session.owner_generation) !== generation || Number(binding.generation) !== generation
      || session.client_id !== binding.client_id || session.instance_id !== binding.instance_id
      || session.origin !== binding.origin) return { ok: false, code: 'revoked' };
    const absoluteExpiresAt = Number(session.absolute_expires_at);
    let idleExpiresAt = Number(session.idle_expires_at);
    if (idleExpiresAt <= now || absoluteExpiresAt <= now) return { ok: false, code: 'expired' };
    if (now - Number(session.last_activity_at) >= ACTIVITY_WRITE_INTERVAL_MS) {
      idleExpiresAt = Math.min(absoluteExpiresAt, Math.max(idleExpiresAt, now + Number(binding.session_idle_ms)));
      db.prepare(`UPDATE ctm_owner_sessions SET last_activity_at = ?, idle_expires_at = ?
        WHERE id = ? AND owner_generation = ? AND revoked_at IS NULL
          AND idle_expires_at > ? AND absolute_expires_at > ?`)
        .run(now, idleExpiresAt, sessionId, generation, now, now);
    }
    return { ok: true, sessionId, generation, expiresAt: absoluteExpiresAt, idleExpiresAt };
  });
}

function revokeOwnerSessions(db, options = {}) {
  const now = nowMs(options);
  const allSessions = options.allSessions === true;
  const sessionId = optionalId(options.sessionId, 'CTM_OWNER_INVALID_INPUT');
  if (!allSessions && !sessionId) fail('CTM_OWNER_INVALID_INPUT');
  return runImmediate(db, () => {
    let rows;
    if (allSessions) {
      const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
      if (!binding) return { revokedSessionIds: [] };
      rows = db.prepare(`SELECT id FROM ctm_owner_sessions WHERE revoked_at IS NULL
        AND owner_generation = ? AND client_id = ? AND instance_id = ? AND origin = ? ORDER BY id`)
        .all(binding.generation, binding.client_id, binding.instance_id, binding.origin);
    } else {
      rows = db.prepare('SELECT id FROM ctm_owner_sessions WHERE id = ? AND revoked_at IS NULL').all(sessionId);
    }
    const ids = rows.map((row) => row.id);
    if (ids.length) {
      if (allSessions) {
        const binding = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get();
        db.prepare(`UPDATE ctm_owner_sessions SET revoked_at = ? WHERE revoked_at IS NULL
          AND owner_generation = ? AND client_id = ? AND instance_id = ? AND origin = ?`)
          .run(now, binding.generation, binding.client_id, binding.instance_id, binding.origin);
      } else {
        db.prepare('UPDATE ctm_owner_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
          .run(now, sessionId);
      }
    }
    return { revokedSessionIds: ids };
  });
}

function unbindOwner(db, options = {}) {
  const now = nowMs(options);
  const expectedGeneration = options.expectedGeneration;
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) fail('CTM_OWNER_INVALID_INPUT');
  return runImmediate(db, () => {
    const binding = configuredBinding(db);
    if (Number(binding.generation) !== expectedGeneration) fail('CTM_OWNER_GENERATION_CONFLICT');
    invalidateArtifacts(db, now);
    const revokedSessionIds = revokeAllRows(db, now);
    db.prepare(`UPDATE ctm_owner_binding SET active = 0, subject = NULL, bound_at = NULL,
      generation = ?, updated_at = ? WHERE id = 1 AND generation = ?`)
      .run(expectedGeneration + 1, now, expectedGeneration);
    return { binding: readBinding(db), revokedSessionIds };
  });
}

function restoreBindingState(binding, { storedRow = false } = {}) {
  if (!binding || typeof binding !== 'object') fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  const state = storedRow ? {
    id: binding.id,
    active: binding.active,
    generation: binding.generation,
    configGeneration: binding.config_generation,
    configFingerprint: binding.config_fingerprint,
    issuer: binding.issuer,
    tenantId: binding.tenant_id,
    clientId: binding.client_id,
    instanceId: binding.instance_id,
    origin: binding.origin,
    sessionAbsoluteMs: binding.session_absolute_ms,
    sessionIdleMs: binding.session_idle_ms,
    subject: binding.subject,
    boundAt: binding.bound_at,
  } : binding;
  if (state.id !== 1
    || (state.active !== true && state.active !== false && state.active !== 0 && state.active !== 1)
    || !Number.isSafeInteger(state.generation) || state.generation < 0
    || !Number.isSafeInteger(state.configGeneration) || state.configGeneration < 0) {
    fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  }
  for (const key of ['configFingerprint', 'issuer', 'tenantId', 'clientId', 'instanceId', 'origin']) {
    if (typeof state[key] !== 'string' || !state[key].trim()) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  }
  if (!Number.isSafeInteger(state.sessionAbsoluteMs) || state.sessionAbsoluteMs <= 0
    || !Number.isSafeInteger(state.sessionIdleMs) || state.sessionIdleMs <= 0
    || state.sessionIdleMs > state.sessionAbsoluteMs) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  const active = state.active === true || state.active === 1;
  if (active) {
    if (typeof state.subject !== 'string' || !state.subject.trim()
      || !Number.isSafeInteger(state.boundAt) || state.boundAt < 0) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  } else if (state.subject != null || state.boundAt != null) {
    fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  }
  return { ...state, active };
}

function restoreSchemaState(db) {
  assertDb(db);
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name IN (${OWNER_AUTH_TABLES.map(() => '?').join(', ')})`).all(...OWNER_AUTH_TABLES);
  const found = new Set(rows.map((row) => row.name));
  return { count: found.size, complete: found.size === OWNER_AUTH_TABLES.length };
}

function captureOwnerBindingForRestore(db) {
  const schema = restoreSchemaState(db);
  if (schema.count === 0) return null;
  if (!schema.complete) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  const binding = getOwnerBinding(db);
  return binding == null ? null : restoreBindingState(binding);
}

function validateRestoredOwnerAuthFloor(previousBinding) {
  const previous = previousBinding == null ? null : restoreBindingState(previousBinding);
  if (previous && (!Number.isSafeInteger(previous.generation + 1)
    || !Number.isSafeInteger(previous.configGeneration + 1))) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
  return previous;
}

// Offline restore fence. Kept out of READ_METHODS/MUTATION_METHODS so request-time owner
// storage callers cannot clear sessions or advance authority as a runtime operation.
function invalidateRestoredOwnerAuth(db, { previousBinding = null, now = Date.now() } = {}) {
  const restoredAt = nowMs({ now });
  const previous = previousBinding == null ? null : restoreBindingState(previousBinding);
  return runImmediate(db, () => {
    const schema = restoreSchemaState(db);
    if (!schema.complete) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
    const restoredRow = db.prepare('SELECT * FROM ctm_owner_binding WHERE id = 1').get() || null;
    const restored = restoredRow ? restoreBindingState(restoredRow, { storedRow: true }) : null;
    const source = previous || restored;

    db.prepare('DELETE FROM ctm_owner_sessions').run();
    db.prepare('DELETE FROM ctm_owner_oidc_transactions').run();
    db.prepare('DELETE FROM ctm_owner_candidates').run();
    db.prepare('DELETE FROM ctm_owner_enrollments').run();
    if (!source) return { binding: null };

    const generationBase = Math.max(previous?.generation ?? 0, restored?.generation ?? 0);
    const configGenerationBase = Math.max(previous?.configGeneration ?? 0, restored?.configGeneration ?? 0);
    const generation = generationBase + 1;
    const configGeneration = configGenerationBase + 1;
    if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(configGeneration)) {
      fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
    }
    const values = [generation, configGeneration, source.configFingerprint, source.issuer,
      source.tenantId, source.clientId, source.instanceId, source.origin,
      source.sessionAbsoluteMs, source.sessionIdleMs, restoredAt];
    if (restoredRow) {
      const result = db.prepare(`UPDATE ctm_owner_binding SET active = 0, generation = ?,
        config_generation = ?, config_fingerprint = ?, issuer = ?, tenant_id = ?,
        client_id = ?, instance_id = ?, origin = ?, session_absolute_ms = ?,
        session_idle_ms = ?, subject = NULL, bound_at = NULL, updated_at = ? WHERE id = 1`)
        .run(...values);
      if (Number(result.changes) !== 1) fail('CTM_OWNER_AUTHORITY_UNAVAILABLE');
    } else {
      db.prepare(`INSERT INTO ctm_owner_binding (
        id, active, generation, config_generation, config_fingerprint,
        issuer, tenant_id, client_id, instance_id, origin,
        session_absolute_ms, session_idle_ms, subject, bound_at, updated_at
      ) VALUES (1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`)
        .run(...values);
    }
    return { binding: readBinding(db) };
  });
}

function cleanupOwnerArtifacts(db, options = {}) {
  const now = nowMs(options);
  const limit = boundedLimit(options.limit, 256, 256);
  return runImmediate(db, () => {
    let left = limit;
    const deletedByType = { transactions: 0, candidates: 0, enrollments: 0, sessions: 0 };
    const tables = [
      ['transactions', 'ctm_owner_oidc_transactions', 'expires_at <= ?'],
      ['candidates', 'ctm_owner_candidates', 'expires_at <= ? OR consumed_at IS NOT NULL'],
      ['enrollments', 'ctm_owner_enrollments', 'expires_at <= ? OR consumed_at IS NOT NULL'],
    ];
    for (const [name, table, predicate] of tables) {
      if (left <= 0) break;
      const result = db.prepare(`DELETE FROM ${table} WHERE id IN (
        SELECT id FROM ${table} WHERE ${predicate} ORDER BY expires_at ASC LIMIT ?
      )`).run(now, left);
      deletedByType[name] = Number(result.changes || 0);
      left -= deletedByType[name];
    }
    if (left > 0) {
      const cutoff = now - DAY_MS;
      const result = db.prepare(`DELETE FROM ctm_owner_sessions WHERE id IN (
        SELECT id FROM ctm_owner_sessions WHERE
          (revoked_at IS NOT NULL AND revoked_at <= ?)
          OR (idle_expires_at <= ? OR absolute_expires_at <= ?)
        ORDER BY COALESCE(revoked_at, MIN(idle_expires_at, absolute_expires_at)) ASC LIMIT ?
      )`).run(cutoff, cutoff, cutoff, left);
      deletedByType.sessions = Number(result.changes || 0);
      left -= deletedByType.sessions;
    }
    const deleted = limit - left;
    return { deleted, ...deletedByType };
  });
}

function readOwnerAuthStore(db, method, args = []) {
  const name = String(method || '');
  if (!READ_METHODS.has(name)) fail('CTM_OWNER_READ_METHOD_FORBIDDEN');
  if (name === 'getOwnerBinding' && (!Array.isArray(args) || args.length !== 0)) fail('CTM_OWNER_INVALID_INPUT');
  const options = name === 'getOwnerBinding' ? {} : operationOptions(args);
  const value = name === 'getOwnerBinding' ? getOwnerBinding(db)
    : name === 'listOwnerCandidates' ? listOwnerCandidates(db, options)
      : resolveOwnerSession(db, options);
  return { value };
}

function runOwnerAuthMutation(db, action, args = []) {
  const name = String(action || '');
  if (!MUTATION_METHODS.has(name)) fail('CTM_OWNER_MUTATION_FORBIDDEN');
  const options = operationOptions(args);
  switch (name) {
    case 'reconcileOwnerConfig': return reconcileOwnerConfig(db, options);
    case 'openOwnerEnrollment': return openOwnerEnrollment(db, options);
    case 'createOidcTransaction': return createOidcTransaction(db, options);
    case 'claimOidcTransaction': return claimOidcTransaction(db, options);
    case 'finishOidcTransaction': return finishOidcTransaction(db, options);
    case 'completeOwnerLogin': return completeOwnerLogin(db, options);
    case 'bindOwnerCandidate': return bindOwnerCandidate(db, options);
    case 'recordOwnerActivity': return recordOwnerActivity(db, options);
    case 'revokeOwnerSessions': return revokeOwnerSessions(db, options);
    case 'unbindOwner': return unbindOwner(db, options);
    case 'cleanupOwnerArtifacts': return cleanupOwnerArtifacts(db, options);
    default: fail('CTM_OWNER_MUTATION_FORBIDDEN');
  }
}

module.exports = {
  getOwnerBinding,
  reconcileOwnerConfig,
  openOwnerEnrollment,
  createOidcTransaction,
  claimOidcTransaction,
  finishOidcTransaction,
  completeOwnerLogin,
  listOwnerCandidates,
  bindOwnerCandidate,
  resolveOwnerSession,
  recordOwnerActivity,
  revokeOwnerSessions,
  unbindOwner,
  captureOwnerBindingForRestore,
  validateRestoredOwnerAuthFloor,
  invalidateRestoredOwnerAuth,
  cleanupOwnerArtifacts,
  readOwnerAuthStore,
  runOwnerAuthMutation,
};
