'use strict';

function createMobileAuthStoreReadApi({ schemaEnsured, getExports, ensureMobileAuthSchema }) {
  const MOBILE_AUTH_READ_METHODS = new Set([
    'countAuthorizedDeviceTokens',
    'countWebAuthnCredentials',
    'getClaimRecoveryCredential',
    'getCredentialForDevice',
    'getDeviceCredentialSnapshot',
    'getDeviceRootPromptAuthSnapshot',
    'getDeviceToken',
    'getStepUpSessionByHash',
    'getWebAuthnChallenge',
    'listActiveDeviceProfiles',
    'listAuthAudit',
    'listClaimRecoveryCredentials',
    'listCredentialsForDevice',
    'listDeviceTokenDetails',
    'listPairingRequests',
    // The request-path device-token
    // validation is a PURE read, so it may be served by the read pool instead of queueing on the
    // db-owner writer (server/parts/06-run-ctm.js#_lookupDeviceTokenOffWriter). It has no writer
    // the one UPDATE a lookup can produce is dispatched separately (mobileAuth.resolveDeviceToken).
    'lookupDeviceToken',
    'verifyDeviceClaimSecret',
  ]);

  // The read-pool connection opens the already-migrated CTM database read-only.
  // Mark that handle as schema-ready so read helpers do not execute idempotent DDL.
  // Only this explicit allowlist is callable; mutation methods fail closed.
  function readMobileAuthStore(db, method, args = []) {
    const name = String(method || '');
    if (!MOBILE_AUTH_READ_METHODS.has(name)) {
      const error = new Error(`Mobile-auth read method is not allowed: ${name}`);
      error.code = 'CTM_MOBILE_AUTH_READ_METHOD_FORBIDDEN';
      throw error;
    }
    schemaEnsured.add(db);
    const callArgs = Array.isArray(args) ? args.slice(0, 8) : [];
    if (name === 'listPairingRequests') {
      callArgs[0] = { ...(callArgs[0] || {}), skipCleanup: true };
    }
    return getExports()[name](db, ...callArgs);
  }

  function validDeviceId(deviceId) {
    return typeof deviceId === 'string' && !!deviceId && deviceId.length <= 160
      && deviceId === deviceId.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(deviceId);
  }

  function getDeviceCredentialSnapshot(db, deviceId) {
    if (!validDeviceId(deviceId)) return null;
    ensureMobileAuthSchema(db);
    return db.prepare(`
      SELECT id, token_hash, scopes, created_at, expires_at, revoked_at
      FROM ctm_device_tokens WHERE id = ? LIMIT 1
    `).get(deviceId) || null;
  }

  function getStepUpSessionByHash(db, deviceId, idHash, atMs = Date.now()) {
    if (!validDeviceId(deviceId) || typeof idHash !== 'string' || !/^[a-f0-9]{64}$/u.test(idHash)
        || !Number.isFinite(atMs)) return null;
    ensureMobileAuthSchema(db);
    const row = db.prepare(`
      SELECT id_hash, device_token_id, created_at, expires_at
      FROM ctm_step_up_sessions
      WHERE id_hash = ? AND device_token_id = ?
      LIMIT 1
    `).get(idHash, deviceId);
    return row && Number(row.expires_at) > atMs ? row : null;
  }

  function getDeviceRootPromptAuthSnapshot(db, deviceId, stepUpHash) {
    if (!validDeviceId(deviceId)
        || typeof stepUpHash !== 'string'
        || (stepUpHash !== '' && !/^[a-f0-9]{64}$/u.test(stepUpHash))) return null;
    ensureMobileAuthSchema(db);
    return db.prepare(`
      SELECT d.id AS id, d.token_hash AS token_hash, d.scopes AS scopes,
        d.created_at AS created_at, d.expires_at AS expires_at, d.revoked_at AS revoked_at,
        s.id_hash AS step_up_id_hash, s.device_token_id AS step_up_device_token_id,
        s.expires_at AS step_up_expires_at
      FROM ctm_device_tokens d
      LEFT JOIN ctm_step_up_sessions s
        ON s.device_token_id = d.id AND s.id_hash = ?
      WHERE d.id = ?
      LIMIT 1
    `).get(stepUpHash, deviceId) || null;
  }

  return {
    getDeviceCredentialSnapshot,
    getDeviceRootPromptAuthSnapshot,
    getStepUpSessionByHash,
    readMobileAuthStore,
  };
}

module.exports = { createMobileAuthStoreReadApi };
