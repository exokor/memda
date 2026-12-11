'use strict';

const ownerAuthStore = require('./owner-auth-store');

const OWNER_AUTH_TABLES = Object.freeze([
  'ctm_owner_binding', 'ctm_owner_sessions', 'ctm_owner_oidc_transactions',
  'ctm_owner_candidates', 'ctm_owner_enrollments',
]);
const OWNER_AUTH_ARTIFACT_TABLES = Object.freeze([
  'ctm_owner_sessions', 'ctm_owner_oidc_transactions',
  'ctm_owner_candidates', 'ctm_owner_enrollments',
]);

function authorityError() {
  const error = new Error('Owner authentication restore authority is unavailable');
  error.code = 'CTM_OWNER_AUTHORITY_UNAVAILABLE';
  return error;
}

function schemaState(db) {
  const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name IN (${OWNER_AUTH_TABLES.map(() => '?').join(', ')})`).all(...OWNER_AUTH_TABLES);
  const count = new Set(rows.map((row) => row.name)).size;
  return { count, complete: count === OWNER_AUTH_TABLES.length };
}

function captureCurrentOwnerBinding(authorityDb) {
  return ownerAuthStore.captureOwnerBindingForRestore(authorityDb);
}

function sanitizeRestoreCandidate({
  basePath,
  corePath = null,
  coreFlipped = false,
  previousBinding = null,
  now = Date.now(),
  openDatabase,
} = {}) {
  if (typeof openDatabase !== 'function') throw authorityError();
  const targetPath = coreFlipped ? corePath : basePath;
  if (!targetPath) throw authorityError();
  let candidateDb = null;
  try {
    candidateDb = openDatabase(targetPath);
    const schema = schemaState(candidateDb);
    if (schema.count === 0) {
      // Older backups have no owner records. Prove the trusted counter floor can be advanced
      // before any live file is closed; migrations will seed the inactive row after publication.
      ownerAuthStore.validateRestoredOwnerAuthFloor(previousBinding);
      return { schema: 'absent', binding: null };
    }
    if (!schema.complete) throw authorityError();
    const result = ownerAuthStore.invalidateRestoredOwnerAuth(candidateDb, { previousBinding, now });
    return { schema: 'complete', binding: result.binding };
  } finally {
    if (candidateDb) candidateDb.close();
  }
}

function prepareRestore({
  basePath,
  siblingRestores = [],
  expectedDomains = [],
  authorityDb,
  openDatabase,
  now = Date.now(),
} = {}) {
  const previousBinding = captureCurrentOwnerBinding(authorityDb);
  const corePath = siblingRestores.find((member) => member.domain === 'core')?.tmp || null;
  const candidateState = sanitizeRestoreCandidate({
    basePath,
    corePath,
    coreFlipped: expectedDomains.includes('core'),
    previousBinding,
    now,
    openDatabase,
  });
  return { previousBinding, candidateState, now };
}

function artifactsAreEmpty(db) {
  return OWNER_AUTH_ARTIFACT_TABLES.every((table) => Number(
    db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
  ) === 0);
}

function sameBinding(left, right) {
  if (left == null || right == null) return left == null && right == null;
  return [
    'id', 'active', 'generation', 'configGeneration', 'configFingerprint',
    'issuer', 'tenantId', 'clientId', 'instanceId', 'origin',
    'sessionAbsoluteMs', 'sessionIdleMs', 'subject', 'boundAt',
  ].every((key) => left[key] === right[key]);
}

function finishRestore(authorityDb, { previousBinding = null, candidateState, now = Date.now() } = {}) {
  const schema = schemaState(authorityDb);
  if (!schema.complete) throw authorityError();
  if (candidateState?.schema === 'absent') {
    return ownerAuthStore.invalidateRestoredOwnerAuth(authorityDb, { previousBinding, now });
  }
  if (candidateState?.schema !== 'complete') throw authorityError();
  const binding = ownerAuthStore.getOwnerBinding(authorityDb);
  if (!artifactsAreEmpty(authorityDb) || !sameBinding(binding, candidateState.binding)) throw authorityError();
  // The validated candidate already carries the invalidation transaction. Verify it after
  // migrations without incrementing generations a second time.
  return { binding };
}

module.exports = {
  captureCurrentOwnerBinding,
  sanitizeRestoreCandidate,
  prepareRestore,
  finishRestore,
};
