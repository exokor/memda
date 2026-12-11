'use strict';

const { createErrorSink } = require('./error-sink');
let errorSink = createErrorSink({ name: 'mobile-auth-store' });
function setErrorSink(sink) {
  if (sink && typeof sink.report === 'function') errorSink = sink;
}

// The pairing-queue change hook.
// After every COMMITTED create / approve / reject / expire of a pairing request the registered listener
// is called with the reason ('create' | 'approve' | 'reject' | 'expire'), so the phone-pairing outbox
// (lib/phone-pairing-push.js) can push a fresh frame without a polling loop. One module-level setter,
// no-op when unset; the boot wiring (lib/api/owner-asks.js) registers it once.
//
// In a running server these store functions are BRIDGED to the db-owner worker
// (server/parts/06-run-ctm.js `_installStoreMutationBridges`, every method in
// S.STORE_OWNER_MUTATION_METHODS), so the notify calls below run in the WORKER, where no listener is
// registered. The bridge therefore announces each settled pairing mutation on the MAIN process through
// `notifyPairingMutation(method, result)` below. The in-function calls stay for the unbridged callers
// (tests, tools, a process without a db-owner), where the write and the listener share one process.
let _pairingQueueListener = null;

/** Register (or clear) the one pairing-queue change listener. */
function setPairingQueueListener(fn) {
  _pairingQueueListener = typeof fn === 'function' ? fn : null;
}

/** Announce one committed pairing-queue change. Never throws into the write path. */
function notifyPairingQueueChanged(reason) {
  const listener = _pairingQueueListener;
  if (!listener) return;
  try {
    listener(String(reason || ''));
  } catch (error) {
    // REPORT: a listener (the push outbox) fault must never fail the pairing write it follows
    try { errorSink.report('pairing_queue_listener', error); }
    catch { /* expected: a reporting fault must never escape into the write path */ }
  }
}

// The bridged store
// method -> change reason. Only these four mutations change the pairing queue.
const PAIRING_MUTATION_REASONS = Object.freeze({
  createPairingRequest: 'create',
  approvePairingRequest: 'approve',
  rejectPairingRequest: 'reject',
  cleanupExpiredPairingRequests: 'expire',
});

/**
 * Announce one SETTLED bridged mutation on the main process (the db-owner bridge calls this after the
 * worker answered). A non-pairing method is ignored; an expiry sweep that deleted nothing is ignored.
 * @returns {boolean} true iff a change was announced
 */
function notifyPairingMutation(method, result) {
  const reason = PAIRING_MUTATION_REASONS[String(method || '')];
  if (!reason) return false;
  if (reason === 'expire' && !(result && Number(result.deleted) > 0)) return false;
  notifyPairingQueueChanged(reason);
  return true;
}

const { createMobileAuthStoreReadApi } = require('./mobile-auth-store-read');
const crypto = require('crypto');
// The device-token layer (the schema ensure, the row shapes with their scope/label/device-profile
// helpers, and the device-token read/update/revoke APIs) lives in lib/mobile-auth-device-tokens.js
// (hand-split out of this file). Every name below was defined here before and is re-exported
// unchanged, so the runner registration and every caller stay exactly as they were.
const {
  _schemaEnsured, ensureMobileAuthSchema, deviceFromRow, claimFromRow, pairingRequestStatus,
  pairingRequestFromRow, credentialFromRow, authorizationStatus, deviceProfileMatches,
  deviceHintFromUserAgent, deviceTokenTtlMs, deviceTokenAbsoluteMaxMs, getDeviceToken, listDeviceTokens,
  listDeviceTokenDetails, updateDeviceToken, revokeDeviceToken, revokeDuplicateDeviceTokens,
  revokeAllDeviceTokens, insertAudit, hashValue, normalizeDeviceLabel, normalizeScopes, parseScopes,
  deviceScopeSet, randomId, nowMs,
} = require('./mobile-auth-device-tokens');
// The DESKTOP-browser store (the `ctm_desktop_pairings` table + the desktop-token
// mint/import/read/renew methods and the request-path reader) was hand-split into its own module for
// size. Every name is re-exported UNCHANGED below, because the db-owner store-mutation bridge replaces
// a method on THIS module object (server/parts/06-run-ctm.js#_installStoreMutationBridges), so callers
// must keep reaching them as `authStore.<name>`.
const desktopStore = require('./mobile-auth-desktop-store');
// The request-path read-pool seam + the shared renewal throttle live in the desktop store module (the
// LOWER layer: it never requires this file back, so there is no cycle). Imported here for the PHONE
// peek (`readPairingRequestsForRequestPath`) and the phone device-token resolver.
const {
  RENEWAL_WRITE_THROTTLE_MS, PAIRING_PEEK_OP, PAIRING_PEEK_TIMEOUT_MS, READ_POOL_INACTIVE_CODE,
  _pairingPeekOffthreadRead, _storeDbPath,
} = desktopStore;

const DEFAULT_CLAIM_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CLAIM_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PAIRING_REQUEST_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PAIRING_REQUEST_RETENTION_MS = 24 * 60 * 60 * 1000;
// Warn the phone this far before the absolute cap so re-pairing is a planned
// one-tap, not a surprise lockout.
const DEVICE_TOKEN_REPAIR_SOON_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_STEP_UP_TTL_MS = 10 * 60 * 1000;
const DEFAULT_WEBAUTHN_CHALLENGE_RETENTION_MS = 24 * 60 * 60 * 1000;

// A presented secret is compared against its stored digest in constant time. Both sides are
// lowercase hex SHA-256 digests (fixed 64 chars) in practice, but a caller-controlled length must
// never throw — an unequal length is simply "no match", before timingSafeEqual ever sees it.
function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function createDeviceClaim(db, options = {}) {
  ensureMobileAuthSchema(db);
  cleanupExpiredDeviceClaims(db);
  const origin = new URL(options.origin || 'http://localhost:3456').origin;
  const id = randomId('claim');
  const secret = options.secret ? String(options.secret) : randomId('claim_secret', 24);
  const createdAt = nowMs();
  const expiresAt = createdAt + Math.max(1000, Number(options.ttlMs || DEFAULT_CLAIM_TTL_MS));
  const scopes = normalizeScopes(options.scopes);
  const label = normalizeDeviceLabel(options.label);

  db.prepare(`
    INSERT INTO ctm_device_claims (id, secret_hash, label, scopes, origin, created_at, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, hashValue(secret), label, JSON.stringify(scopes), origin, createdAt, expiresAt, options.createdBy || 'loopback');

  const claimUrl = new URL('/m/claim', origin);
  claimUrl.searchParams.set('claim', id);
  claimUrl.searchParams.set('secret', secret);
  return { id, secret, claimUrl: claimUrl.toString(), label, scopes, origin, expiresAt };
}

function cleanupExpiredPairingRequests(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  const retentionMs = Math.max(0, Number(options.retentionMs ?? DEFAULT_PAIRING_REQUEST_RETENTION_MS));
  const cutoff = atMs - retentionMs;
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 250)));
  const rows = db.prepare(`
    SELECT id FROM ctm_pairing_requests
    WHERE (
      claim_id IS NULL
      OR approved_at IS NOT NULL
      OR rejected_at IS NOT NULL
      OR expires_at <= ?
    )
      AND (
        (expires_at > 0 AND expires_at <= ?)
        OR (approved_at IS NOT NULL AND approved_at > 0 AND approved_at <= ?)
        OR (rejected_at IS NOT NULL AND rejected_at > 0 AND rejected_at <= ?)
      )
    ORDER BY expires_at ASC
    LIMIT ?
  `).all(atMs, cutoff, cutoff, cutoff, limit);
  if (!rows.length) return { deleted: 0 };
  const del = db.prepare('DELETE FROM ctm_pairing_requests WHERE id = ?');
  const txn = db.transaction((items) => {
    for (const row of items) del.run(row.id);
  });
  txn(rows);
  // The expiry sweep committed, so the push snapshot must drop the removed rows.
  if (rows.length) notifyPairingQueueChanged('expire');
  return { deleted: rows.length };
}

function createPairingRequest(db, options = {}) {
  ensureMobileAuthSchema(db);
  cleanupExpiredPairingRequests(db);
  const origin = new URL(options.origin || 'http://localhost:3456').origin;
  const remoteIp = String(options.remoteIp || '');
  const userAgent = String(options.userAgent || '');
  const at = nowMs();
  const activeWindowMs = Math.max(1000, Number(options.activeWindowMs || DEFAULT_PAIRING_REQUEST_TTL_MS));
  const maxActive = Math.max(1, Math.min(25, Number(options.maxActive || 5)));
  const recentCount = db.prepare(`
    SELECT COUNT(*) AS count FROM ctm_pairing_requests
    WHERE created_at >= ?
      AND expires_at > ?
      AND approved_at IS NULL
      AND rejected_at IS NULL
      AND (
        (? <> '' AND remote_ip = ?)
        OR origin = ?
      )
  `).get(at - activeWindowMs, at, remoteIp, remoteIp, origin)?.count || 0;
  if (recentCount >= maxActive) throw new Error('pairing_request_rate_limited');

  const id = randomId('pair');
  const secret = randomId('pair_secret', 24);
  const code = String(crypto.randomInt(100000, 1000000));
  const hint = deviceHintFromUserAgent(userAgent);
  const label = normalizeDeviceLabel(options.label || hint || 'Phone');
  const scopes = normalizeScopes(options.scopes || ['read', 'respond']);
  const expiresAt = at + Math.max(1000, Number(options.ttlMs || DEFAULT_PAIRING_REQUEST_TTL_MS));
  db.prepare(`
    INSERT INTO ctm_pairing_requests
      (id, request_secret_hash, code, label, scopes, origin, remote_ip, user_agent, created_at, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, hashValue(secret), code, label, JSON.stringify(scopes), origin, remoteIp, userAgent, at, expiresAt, options.createdBy || 'phone');
  // The pairing request committed, so the push snapshot must include it.
  notifyPairingQueueChanged('create');
  return { request: pairingRequestFromRow({
    id,
    request_secret_hash: hashValue(secret),
    code,
    label,
    scopes: JSON.stringify(scopes),
    origin,
    remote_ip: remoteIp,
    user_agent: userAgent,
    created_at: at,
    expires_at: expiresAt,
    created_by: options.createdBy || 'phone',
  }, at), secret };
}

function listPairingRequests(db, options = {}) {
  ensureMobileAuthSchema(db);
  if (!options.skipCleanup) cleanupExpiredPairingRequests(db);
  const at = Number(options.nowMs || nowMs());
  const limit = Math.max(1, Math.min(100, Number(options.limit || 20)));
  const includeResolved = !!options.includeResolved;
  const rows = includeResolved
    ? db.prepare('SELECT * FROM ctm_pairing_requests ORDER BY created_at DESC LIMIT ?').all(limit)
    : db.prepare(`
        SELECT * FROM ctm_pairing_requests
        WHERE expires_at > ?
          AND approved_at IS NULL
          AND rejected_at IS NULL
        ORDER BY created_at DESC
        LIMIT ?
      `).all(at, limit);
  return rows.map((row) => pairingRequestFromRow(row, at));
}

// ---------------------------------------------------------------------------------------------
// The pairing peek OFF the request zone
// ---------------------------------------------------------------------------------------------
//
// `phone_access.pending` is answered inside the `POST /api/hub-bridge/peer` REQUEST zone, where a
// main-thread `db.prepare(...).all()` is refused by lib/main-db-census.js `_guardRequestDbOp`
// (`CTM_MAIN_DB_REQUEST_FORBIDDEN`) — the census comment above `runOutsideRequestZone` forbids that
// escape hatch for data the response depends on ("Offload those to the read pool"), and the pairing
// queue IS such data. So the read goes through the declared read-pool op `readMobileAuthStore`
// (lib/read-pool-op-registry.js), the same op the server's `runCtm._readMobileAuthStore` and
// `GET /api/auth/pairing-requests` (lib/mobile-auth-api.js) read their store through. The seam
// (`_storeDbPath` / `_pairingPeekOffthreadRead` / the pool constants) moved to
// lib/mobile-auth-desktop-store.js and is imported at the top of this file (see the desktopStore
// destructuring) — it is shared with `readDesktopForRequestPath`.
/**
 * The "newest rows this machine holds" read, safe on a REQUEST path. Off the request
 * thread through the read pool when one is reachable; the caller's own handle otherwise — which is
 * only sound when there is no request zone to violate (a unit fixture, or a standalone process the
 * pool was never started in), exactly lib/api/session-asks.js#productionOwnerEvidence's split.
 *
 * @param {object} options
 * @param {object} options.db            the caller's main-thread handle (the no-pool fallback)
 * @param {object|Function} [options.dbModule] the CTM db module the pool payload is routed with
 * @param {number} [options.limit]       clamped to the read api's own 1..100
 * @param {boolean} [options.includeResolved] resolved rows included (the by-id peek needs them)
 * @param {number} [options.nowMs]       the clock `pairingRequestFromRow` stamps the rows with
 * @param {Function} [options.offthreadRead] test seam: `({op, payload, timeoutMs, requestClass})`
 * @returns {Promise<object[]>} the pairing rows, newest first
 */
async function readPairingRequestsForRequestPath(options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit || 20)));
  const includeResolved = !!options.includeResolved;
  const dbPath = _storeDbPath(options.dbModule);
  const read = typeof options.offthreadRead === 'function' ? options.offthreadRead : _pairingPeekOffthreadRead;
  if (dbPath) {
    try {
      // The read api forces `skipCleanup: true` for this method (lib/mobile-auth-store-read.js), so a
      // request path never runs the expired-row sweep: the peek is a pure read.
      const result = await read({
        op: PAIRING_PEEK_OP,
        payload: { dbPath, method: 'listPairingRequests', args: [{ limit, includeResolved, skipCleanup: true }] },
        timeoutMs: PAIRING_PEEK_TIMEOUT_MS,
        requestClass: 'interactive',
        strictTimeout: true,
      });
      const value = result && typeof result === 'object' && 'value' in result ? result.value : result;
      return Array.isArray(value) ? value : [];
    } catch (error) {
      // A pool that was never started is not a failure of the READ: this process owns the main handle
      // (lib/api/session-asks.js#productionOwnerEvidence). Every OTHER fault PROPAGATES, so the caller
      // reports the peek instead of silently answering "nothing pending".
      if (!error || error.code !== READ_POOL_INACTIVE_CODE) throw error; // RETHROW: never a silent empty peek
    }
  }
  return listPairingRequests(options.db, { limit, includeResolved, ...(Number(options.nowMs) ? { nowMs: Number(options.nowMs) } : {}) });
}

function verifyPairingRequestSecret(db, requestId, secret, atMs = nowMs()) {
  ensureMobileAuthSchema(db);
  const row = db.prepare('SELECT * FROM ctm_pairing_requests WHERE id = ?').get(String(requestId || ''));
  if (!row || !constantTimeEqual(row.request_secret_hash, hashValue(secret))) throw new Error('pairing_request_not_found');
  return pairingRequestFromRow(row, atMs);
}

function approvePairingRequest(db, requestId, options = {}) {
  ensureMobileAuthSchema(db);
  const id = String(requestId || '');
  const at = nowMs();
  const row = db.prepare('SELECT * FROM ctm_pairing_requests WHERE id = ?').get(id);
  if (!row) throw new Error('pairing_request_not_found');
  const status = pairingRequestStatus(row, at);
  if (status === 'expired') throw new Error('pairing_request_expired');
  if (status === 'rejected') throw new Error('pairing_request_rejected');
  const nextLabel = Object.prototype.hasOwnProperty.call(options, 'label')
    ? normalizeDeviceLabel(options.label)
    : row.label;
  // An approve that names no scopes grants the SAFE default, never the scopes the requester
  // asked for on the row. The phone chooses what it *wants*; the approving Mac decides what it
  // *gets*, so a bare approve (no `scopes`) is the narrowest useful pairing — read + respond.
  const nextScopes = Object.prototype.hasOwnProperty.call(options, 'scopes')
    ? normalizeScopes(options.scopes)
    : normalizeScopes(['read', 'respond']);
  const nextExpiresAt = Math.max(Number(row.expires_at || 0), at + DEFAULT_CLAIM_TTL_MS);
  db.prepare(`
    UPDATE ctm_pairing_requests
    SET approved_at = COALESCE(approved_at, ?),
        rejected_at = NULL,
        expires_at = ?,
        label = ?,
        scopes = ?,
        decision_by = ?
    WHERE id = ?
  `).run(at, nextExpiresAt, nextLabel, JSON.stringify(nextScopes), options.decisionBy || 'loopback', id);
  // The approval committed, so the push snapshot must show the row as decided.
  notifyPairingQueueChanged('approve');
  return pairingRequestFromRow({
    ...row,
    approved_at: row.approved_at || at,
    rejected_at: null,
    expires_at: nextExpiresAt,
    label: nextLabel,
    scopes: JSON.stringify(nextScopes),
    decision_by: options.decisionBy || 'loopback',
  }, at);
}

function rejectPairingRequest(db, requestId, options = {}) {
  ensureMobileAuthSchema(db);
  const id = String(requestId || '');
  const at = nowMs();
  const row = db.prepare('SELECT * FROM ctm_pairing_requests WHERE id = ?').get(id);
  if (!row) throw new Error('pairing_request_not_found');
  db.prepare(`
    UPDATE ctm_pairing_requests
    SET rejected_at = COALESCE(rejected_at, ?),
        decision_by = ?
    WHERE id = ? AND approved_at IS NULL
  `).run(at, options.decisionBy || 'loopback', id);
  // The rejection committed (the UPDATE is a no-op once approved), so push the fresh snapshot.
  notifyPairingQueueChanged('reject');
  return pairingRequestFromRow({ ...row, rejected_at: row.rejected_at || at, decision_by: options.decisionBy || 'loopback' }, at);
}

function pairingClaimSecret(requestSecret, request) {
  return crypto.createHmac('sha256', String(requestSecret || ''))
    .update(`${request.id}:${request.approved_at || 0}:ctm-phone-claim`)
    .digest('base64url')
    .slice(0, 40);
}

function ensurePairingRequestClaim(db, requestId, requestSecret, options = {}) {
  ensureMobileAuthSchema(db);
  const request = verifyPairingRequestSecret(db, requestId, requestSecret);
  if (request.status !== 'approved') return { status: request.status, request };
  const secret = pairingClaimSecret(requestSecret, request);
  let claimId = request.claim_id;
  if (!claimId) {
    const claim = createDeviceClaim(db, {
      label: request.label,
      scopes: request.scopes,
      origin: request.origin,
      secret,
      ttlMs: options.claimTtlMs || DEFAULT_CLAIM_TTL_MS,
      createdBy: `pairing_request:${request.id}`,
    });
    claimId = claim.id;
    db.prepare('UPDATE ctm_pairing_requests SET claim_id = COALESCE(claim_id, ?) WHERE id = ?')
      .run(claimId, request.id);
  }
  const claimUrl = new URL('/m/claim', request.origin);
  claimUrl.searchParams.set('claim', claimId);
  claimUrl.searchParams.set('secret', secret);
  return {
    status: 'approved',
    request: { ...request, claim_id: claimId },
    claim: {
      id: claimId,
      claimUrl: claimUrl.toString(),
      label: request.label,
      scopes: request.scopes,
      origin: request.origin,
    },
  };
}

function verifyDeviceClaimSecret(db, claimId, secret, atMs = nowMs()) {
  ensureMobileAuthSchema(db);
  const row = db.prepare('SELECT * FROM ctm_device_claims WHERE id = ?').get(String(claimId || ''));
  if (!row || !constantTimeEqual(row.secret_hash, hashValue(secret))) throw new Error('claim_not_found');
  if (row.canceled_at) throw new Error('claim_canceled');
  if (row.claimed_at) throw new Error('claim_already_used');
  if (row.expires_at <= atMs) throw new Error('claim_expired');
  return claimFromRow(row);
}

function cancelDeviceClaim(db, claimId) {
  ensureMobileAuthSchema(db);
  return db.prepare(`
    UPDATE ctm_device_claims
    SET canceled_at = COALESCE(canceled_at, ?)
    WHERE id = ? AND claimed_at IS NULL
  `).run(nowMs(), String(claimId || ''));
}

function updateDeviceClaimScopes(db, claimId, scopes, atMs = nowMs()) {
  return updateDeviceClaim(db, claimId, { scopes }, atMs);
}

function updateDeviceClaim(db, claimId, patch = {}, atMs = nowMs()) {
  ensureMobileAuthSchema(db);
  const id = String(claimId || '');
  const row = db.prepare('SELECT * FROM ctm_device_claims WHERE id = ?').get(id);
  if (!row) throw new Error('claim_not_found');
  if (row.canceled_at) throw new Error('claim_canceled');
  if (row.claimed_at) throw new Error('claim_already_used');
  if (row.expires_at <= atMs) throw new Error('claim_expired');
  const nextScopes = Object.prototype.hasOwnProperty.call(patch, 'scopes')
    ? normalizeScopes(patch.scopes)
    : parseScopes(row.scopes);
  const nextLabel = Object.prototype.hasOwnProperty.call(patch, 'label')
    ? normalizeDeviceLabel(patch.label)
    : row.label;
  db.prepare('UPDATE ctm_device_claims SET label = ?, scopes = ? WHERE id = ?')
    .run(nextLabel, JSON.stringify(nextScopes), id);
  return claimFromRow({ ...row, label: nextLabel, scopes: JSON.stringify(nextScopes) });
}

function finishDeviceClaim(db, options = {}) {
  ensureMobileAuthSchema(db);
  const claimId = String(options.claimId || '');
  const secret = String(options.secret || '');
  const credential = options.credential || {};
  const issuedAt = nowMs();
  const claim = verifyDeviceClaimSecret(db, claimId, secret, issuedAt);
  const deviceId = randomId('device');
  const token = randomId('ctm_device_token', 32);
  const credentialId = String(credential.id || '');
  if (!credentialId) throw new Error('credential_id_required');
  const publicKey = Buffer.isBuffer(credential.publicKey)
    ? credential.publicKey
    : Buffer.from(credential.publicKey || '');
  if (!publicKey.length) throw new Error('credential_public_key_required');
  const rpId = String(options.rpId || '').trim();
  const origin = String(options.origin || '').trim();
  if (!rpId || !origin) throw new Error('credential_origin_required');
  const remoteIp = options.remoteIp || '';
  const userAgent = options.userAgent || '';

  const tx = db.transaction(() => {
    const fresh = db.prepare('SELECT claimed_at FROM ctm_device_claims WHERE id = ?').get(claimId);
    if (!fresh || fresh.claimed_at) throw new Error('claim_already_used');
    db.prepare(`
      INSERT INTO ctm_device_tokens
        (id, label, token_hash, scopes, webauthn_required, created_at, claimed_at, passkey_bound_at, last_used_at, last_used_ip, last_used_ua, expires_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      deviceId,
      claim.label,
      hashValue(token),
      JSON.stringify(claim.scopes),
      issuedAt,
      issuedAt,
      issuedAt,
      issuedAt,
      remoteIp,
      userAgent,
      issuedAt + deviceTokenTtlMs(),
    );
    db.prepare(`
      INSERT INTO ctm_webauthn_credentials
        (id, device_token_id, rp_id, origin, credential_id, public_key, counter, transports, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomId('webauthn'),
      deviceId,
      rpId,
      origin,
      credentialId,
      publicKey,
      Number(credential.counter || 0),
      JSON.stringify(Array.isArray(credential.transports) ? credential.transports : []),
      issuedAt,
    );
    db.prepare(`
      UPDATE ctm_device_claims SET claimed_at = ?, device_token_id = ? WHERE id = ?
    `).run(issuedAt, deviceId, claimId);
    insertAudit(db, {
      deviceTokenId: deviceId,
      action: 'claim_finish',
      decision: 'allow',
      remoteIp,
      userAgent,
    });
  });
  tx();
  // Issuance never revokes a peer: label+browser grouping is a hint, so revocation stays explicit.
  return {
    token,
    device: getDeviceToken(db, deviceId),
    revokedDuplicates: { count: 0, deviceIds: [] },
  };
}

function listClaimRecoveryCredentials(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  const label = normalizeDeviceLabel(options.label || '');
  const userAgent = String(options.userAgent || '');
  const rpId = String(options.rpId || '').trim();
  if (!label || !rpId) return [];
  const rows = db.prepare(`
    SELECT
      d.id AS device_id,
      d.label,
      d.scopes,
      d.webauthn_required,
      d.created_at AS device_created_at,
      d.claimed_at,
      d.passkey_bound_at,
      d.last_used_at AS device_last_used_at,
      d.last_used_ip,
      d.last_used_ua,
      d.revoked_at,
      d.expires_at,
      c.id AS credential_row_id,
      c.rp_id,
      c.origin,
      c.credential_id,
      c.public_key,
      c.counter,
      c.transports,
      c.created_at AS credential_created_at,
      c.last_used_at AS credential_last_used_at
    FROM ctm_device_tokens d
    JOIN ctm_webauthn_credentials c ON c.device_token_id = d.id
    WHERE c.rp_id = ?
      AND d.revoked_at IS NULL
      AND (d.expires_at IS NULL OR d.expires_at > ?)
    ORDER BY COALESCE(d.last_used_at, d.created_at) DESC, c.created_at DESC
  `).all(rpId, atMs);
  const out = [];
  for (const row of rows) {
    const device = deviceFromRow({
      id: row.device_id,
      label: row.label,
      scopes: row.scopes,
      webauthn_required: row.webauthn_required,
      created_at: row.device_created_at,
      claimed_at: row.claimed_at,
      passkey_bound_at: row.passkey_bound_at,
      last_used_at: row.device_last_used_at,
      last_used_ip: row.last_used_ip,
      last_used_ua: row.last_used_ua,
      revoked_at: row.revoked_at,
      expires_at: row.expires_at,
    });
    if (!deviceProfileMatches(device, label, userAgent)) continue;
    out.push({
      device,
      credential: credentialFromRow({
        id: row.credential_row_id,
        device_token_id: row.device_id,
        rp_id: row.rp_id,
        origin: row.origin,
        credential_id: row.credential_id,
        public_key: row.public_key,
        counter: row.counter,
        transports: row.transports,
        created_at: row.credential_created_at,
        last_used_at: row.credential_last_used_at,
      }),
    });
  }
  return out;
}

function listActiveDeviceProfiles(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  const label = normalizeDeviceLabel(options.label || '');
  const userAgent = String(options.userAgent || '');
  const rows = db.prepare(`
    SELECT * FROM ctm_device_tokens
    WHERE revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY COALESCE(last_used_at, created_at) DESC
  `).all(atMs).map(deviceFromRow);
  return rows.filter((device) => deviceProfileMatches(device, label, userAgent));
}

function getClaimRecoveryCredential(db, options = {}) {
  const credentialId = String(options.credentialId || '');
  if (!credentialId) return null;
  return listClaimRecoveryCredentials(db, options)
    .find((entry) => entry.credential.credential_id === credentialId) || null;
}

function recoverDeviceClaim(db, options = {}) {
  ensureMobileAuthSchema(db);
  const claimId = String(options.claimId || '');
  const secret = String(options.secret || '');
  const deviceId = String(options.deviceId || '');
  const credentialId = String(options.credentialId || '');
  const recoveredAt = nowMs();
  const claim = verifyDeviceClaimSecret(db, claimId, secret, recoveredAt);
  const device = getDeviceToken(db, deviceId);
  if (!device) throw new Error('device_not_found');
  if (device.revoked_at) throw new Error('token_revoked');
  if (device.expires_at && device.expires_at <= recoveredAt) throw new Error('token_expired');
  if (!deviceProfileMatches(device, claim.label, options.userAgent || device.last_used_ua || '')) {
    throw new Error('device_profile_mismatch');
  }
  const credential = getCredentialForDevice(db, deviceId, credentialId);
  if (!credential) throw new Error('credential_not_found');
  const token = randomId('ctm_device_token', 32);
  const remoteIp = options.remoteIp || '';
  const userAgent = options.userAgent || device.last_used_ua || '';
  const tx = db.transaction(() => {
    const fresh = db.prepare('SELECT claimed_at FROM ctm_device_claims WHERE id = ?').get(claimId);
    if (!fresh || fresh.claimed_at) throw new Error('claim_already_used');
    db.prepare(`
      UPDATE ctm_device_tokens
      SET label = ?,
          scopes = ?,
          token_hash = ?,
          claimed_at = COALESCE(claimed_at, ?),
          passkey_bound_at = COALESCE(passkey_bound_at, ?),
          last_used_at = ?,
          last_used_ip = ?,
          last_used_ua = ?,
          expires_at = ?
      WHERE id = ?
    `).run(
      claim.label,
      JSON.stringify(claim.scopes),
      hashValue(token),
      recoveredAt,
      recoveredAt,
      recoveredAt,
      remoteIp,
      userAgent,
      recoveredAt + deviceTokenTtlMs(),
      deviceId,
    );
    db.prepare('DELETE FROM ctm_step_up_sessions WHERE device_token_id = ?').run(deviceId);
    db.prepare(`
      UPDATE ctm_device_claims SET claimed_at = ?, device_token_id = ? WHERE id = ?
    `).run(recoveredAt, deviceId, claimId);
    insertAudit(db, {
      deviceTokenId: deviceId,
      action: 'claim_recover',
      decision: 'allow',
      remoteIp,
      userAgent,
      details: { credentialId: credential.id, rpId: credential.rp_id },
    });
  });
  tx();
  // Recovery rotates this device's token only; peer devices are never revoked implicitly.
  return { token, device: getDeviceToken(db, deviceId), credential, revokedDuplicates: { count: 0, deviceIds: [] } };
}

// Device-token validation is a
// pure READ off the writer queue. The fused resolveDeviceToken that once did the SELECT *and* the
// sliding-renewal UPDATE on the request path is split here into:
//   * lookupDeviceToken(db, token, context)  — pure SELECTs; returns the same result shape plus a
//     `renewal` descriptor (non-null only when the 60 s throttle says a write is due);
//   * applyDeviceTokenRenewal(db, renewal)   — the one UPDATE.
// resolveDeviceToken stays lookup + apply byte-for-byte in behaviour for every non-request caller
// (tests, tools, a process without a db-owner), so nothing that read the old fused function changes.
function lookupDeviceToken(db, token, context = {}) {
  ensureMobileAuthSchema(db);
  const tokenHash = hashValue(token);
  const row = db.prepare('SELECT * FROM ctm_device_tokens WHERE token_hash = ?').get(tokenHash);
  // The phone device-token resolver has no injected clock (only the desktop-pairing surface does).
  const at = nowMs();
  if (!row) return { authenticated: false, code: token ? 'invalid_token' : 'missing_token' };
  // A DESKTOP-browser credential
  // is never a device token. Presenting one as `ctm_token` / Bearer resolves to nothing — it has its
  // own resolver (resolveDesktopToken) and its own owner-proof path, and must never ride the
  // phone device-token branch. Refused BEFORE any renewal write, so a desktop token cannot slide.
  if (String(row.kind || 'phone') === 'desktop-browser') {
    return { authenticated: false, code: 'invalid_token' };
  }
  if (row.revoked_at) return { authenticated: false, code: 'token_revoked', deviceId: row.id };
  // Hard cap: a device token cannot outlive the absolute window from issuance,
  // regardless of activity. After this the device must re-pair (fresh passkey).
  const absoluteDeadline = Number(row.created_at || 0) + deviceTokenAbsoluteMaxMs();
  if (row.created_at && at >= absoluteDeadline) {
    return { authenticated: false, code: 'token_expired', deviceId: row.id };
  }
  if (row.expires_at && row.expires_at <= at) return { authenticated: false, code: 'token_expired', deviceId: row.id };
  // Sliding renewal: extend the idle window on each use, bounded by the absolute
  // cap, so an active device stays paired while an abandoned (or quietly copied
  // and unused) token expires within the idle window.
  const slidExpiresAt = row.created_at
    ? Math.min(at + deviceTokenTtlMs(), absoluteDeadline)
    : at + deviceTokenTtlMs();
  // Throttle the renewal write: skip it only when it would be a no-op — the token was used
  // within the throttle window AND its expiry is already at the slide target. A burst of
  // requests (e.g. a phone loading a timeline full of image thumbnails) would otherwise fire
  // one write-lock acquisition per request; one per minute is plenty to keep the 30-day
  // sliding window alive. The expiry guard means a near-expiry token is still renewed even if
  // used recently. The CALLER decides how (and whether) to apply this — this function never writes.
  const lastUsed = Number(row.last_used_at || 0);
  const currentExpiry = Number(row.expires_at || 0);
  const renewalRedundant = lastUsed
    && (at - lastUsed) <= RENEWAL_WRITE_THROTTLE_MS
    && currentExpiry >= (slidExpiresAt - RENEWAL_WRITE_THROTTLE_MS);
  const renewal = renewalRedundant ? null : {
    id: row.id,
    at,
    remoteIp: context.remoteIp || '',
    userAgent: context.userAgent || '',
    slidExpiresAt,
  };
  let stepUp = null;
  if (context.stepUpToken) {
    try { stepUp = validateStepUpSession(db, row.id, context.stepUpToken, at); } catch {}
  }
  return {
    authenticated: true,
    isLoopback: false,
    deviceId: row.id,
    scopes: deviceScopeSet(row.scopes),
    stepUpFresh: !!stepUp,
    stepUpSessionHashPrefix: stepUp ? stepUp.id_hash.slice(0, 12) : '',
    tokenLabel: row.label,
    transport: context.transport || 'remote',
    source: 'device-token',
    tokenHashPrefix: tokenHash.slice(0, 12),
    device: deviceFromRow(row),
    // Absolute-cap visibility: lets the phone show "re-pair soon" while the
    // token still works instead of a surprise lockout at the hard deadline.
    hardExpiresAt: row.created_at ? absoluteDeadline : null,
    repairSoon: !!row.created_at && (absoluteDeadline - at) <= DEVICE_TOKEN_REPAIR_SOON_MS,
    // null unless the throttle says a renewal write is due; the request path dispatches this
    // fire-and-forget, and resolveDeviceToken below applies it inline.
    renewal,
  };
}

/**
 * The DESKTOP-browser credential
 * resolver. It NEVER rides the phone device-token branch — symmetric to resolveDeviceToken refusing a
 * desktop row, this refuses a phone row. `input` is the raw token or `{ hash }` (a caller that already
 * hashed it). Returns the row (id, kind, paired_via_instance_id, scopes, revoked/expired checks) or
 * null; the SAME idle 30 d / cap 90 d sliding renewal as a phone token, and a revoked or expired row
 * is refused (null).
 */
function resolveDesktopToken(db, input) {
  ensureMobileAuthSchema(db);
  const tokenHash = input && typeof input === 'object'
    ? String(input.hash || '')
    : hashValue(input);
  if (!tokenHash) return null;
  const row = db.prepare('SELECT * FROM ctm_device_tokens WHERE token_hash = ?').get(tokenHash);
  // `input.nowMs` is the desktop-pairing module's injected clock (lib/desktop-pairing.js#_storeClock);
  // a raw-token caller keeps the store's own clock.
  const at = Number((input && typeof input === 'object' && input.nowMs) || nowMs());
  if (!row) return null;
  if (String(row.kind || 'phone') !== 'desktop-browser') return null;
  if (row.revoked_at) return null;
  const absoluteDeadline = Number(row.created_at || 0) + deviceTokenAbsoluteMaxMs();
  if (row.created_at && at >= absoluteDeadline) return null;
  if (row.expires_at && row.expires_at <= at) return null;
  const slidExpiresAt = row.created_at
    ? Math.min(at + deviceTokenTtlMs(), absoluteDeadline)
    : at + deviceTokenTtlMs();
  const lastUsed = Number(row.last_used_at || 0);
  const currentExpiry = Number(row.expires_at || 0);
  const renewalRedundant = lastUsed
    && (at - lastUsed) <= RENEWAL_WRITE_THROTTLE_MS
    && currentExpiry >= (slidExpiresAt - RENEWAL_WRITE_THROTTLE_MS);
  if (!renewalRedundant) {
    try {
      db.prepare(`
        UPDATE ctm_device_tokens
        SET last_used_at = ?, last_used_ip = ?, last_used_ua = ?, expires_at = ?
        WHERE id = ?
      `).run(at, '', '', slidExpiresAt, row.id);
    } catch (error) {
      errorSink.report('desktop-token:sliding-renewal', error);
    }
  }
  return {
    ...deviceFromRow(row),
    source: 'desktop-browser',
    tokenHashPrefix: tokenHash.slice(0, 12),
    hardExpiresAt: row.created_at ? absoluteDeadline : null,
  };
}

/**
 * Apply one sliding renewal produced by lookupDeviceToken. The ONLY write in the
 * device-token auth pair; a no-op for a null/absent renewal. Never wrapped in try/catch here —
 * resolveDeviceToken wraps its own call so a busy lock never fails a resolution, and the request
 * path dispatches it to the db-owner worker where a failure is reported by the dispatcher.
 */
function applyDeviceTokenRenewal(db, renewal) {
  if (!renewal) return;
  ensureMobileAuthSchema(db);
  db.prepare(`
    UPDATE ctm_device_tokens
    SET last_used_at = ?, last_used_ip = ?, last_used_ua = ?, expires_at = ?
    WHERE id = ?
  `).run(
    Number(renewal.at) || nowMs(),
    renewal.remoteIp || '',
    renewal.userAgent || '',
    Number(renewal.slidExpiresAt) || 0,
    renewal.id,
  );
}

function resolveDeviceToken(db, token, context = {}) {
  const resolved = lookupDeviceToken(db, token, context);
  if (resolved.renewal) {
    try {
      applyDeviceTokenRenewal(db, resolved.renewal);
    } catch (error) {
      errorSink.report('device-token:sliding-renewal', error);
    }
  }
  return resolved;
}

function cleanupExpiredDeviceClaims(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  const retentionMs = Math.max(0, Number(options.retentionMs ?? DEFAULT_CLAIM_RETENTION_MS));
  const cutoff = atMs - retentionMs;
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 250)));
  const rows = db.prepare(`
    SELECT id FROM ctm_device_claims
    WHERE device_token_id IS NULL
      AND claimed_at IS NULL
      AND (
        (expires_at > 0 AND expires_at <= ?)
        OR (canceled_at IS NOT NULL AND canceled_at > 0 AND canceled_at <= ?)
      )
    ORDER BY expires_at ASC
    LIMIT ?
  `).all(cutoff, cutoff, limit);
  if (!rows.length) return { deleted: 0 };
  const del = db.prepare('DELETE FROM ctm_device_claims WHERE id = ?');
  const txn = db.transaction((items) => {
    for (const row of items) del.run(row.id);
  });
  txn(rows);
  return { deleted: rows.length };
}

function cleanupExpiredWebAuthnChallenges(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  const retentionMs = Math.max(0, Number(options.retentionMs ?? DEFAULT_WEBAUTHN_CHALLENGE_RETENTION_MS));
  const cutoff = atMs - retentionMs;
  const limit = Math.max(1, Math.min(1000, Number(options.limit || 250)));
  const rows = db.prepare(`
    SELECT id FROM ctm_webauthn_challenges
    WHERE expires_at <= ?
      AND (
        consumed_at IS NOT NULL
        OR expires_at <= ?
      )
    ORDER BY expires_at ASC
    LIMIT ?
  `).all(cutoff, cutoff, limit);
  if (!rows.length) return { deleted: 0 };
  const del = db.prepare('DELETE FROM ctm_webauthn_challenges WHERE id = ?');
  const txn = db.transaction((items) => {
    for (const row of items) del.run(row.id);
  });
  txn(rows);
  return { deleted: rows.length };
}

function cleanupMobileAuthArtifacts(db, options = {}) {
  ensureMobileAuthSchema(db);
  return {
    claims: cleanupExpiredDeviceClaims(db, options),
    pairing_requests: cleanupExpiredPairingRequests(db, options),
    webauthn_challenges: cleanupExpiredWebAuthnChallenges(db, options),
  };
}

function createStepUpSession(db, deviceId, options = {}) {
  ensureMobileAuthSchema(db);
  const id = String(deviceId || '');
  const device = getDeviceToken(db, id);
  if (!device) throw new Error('device_not_found');
  if (device.revoked_at) throw new Error('token_revoked');
  if (device.expires_at && device.expires_at <= nowMs()) throw new Error('token_expired');
  const token = randomId('ctm_step_up', 32);
  const idHash = hashValue(token);
  const createdAt = nowMs();
  const expiresAt = createdAt + Math.max(1000, Number(options.ttlMs || DEFAULT_STEP_UP_TTL_MS));
  db.prepare(`
    INSERT INTO ctm_step_up_sessions (id_hash, device_token_id, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(idHash, id, createdAt, expiresAt);
  return {
    token,
    deviceId: id,
    idHashPrefix: idHash.slice(0, 12),
    createdAt,
    expiresAt,
  };
}

function validateStepUpSession(db, deviceId, token, atMs = nowMs()) {
  if (!deviceId || !token) return null;
  ensureMobileAuthSchema(db);
  const row = db.prepare(`
    SELECT * FROM ctm_step_up_sessions
    WHERE id_hash = ? AND device_token_id = ?
    LIMIT 1
  `).get(hashValue(token), String(deviceId || ''));
  if (!row || row.expires_at <= atMs) return null;
  return row;
}

function saveWebAuthnChallenge(db, options = {}) {
  ensureMobileAuthSchema(db);
  cleanupExpiredWebAuthnChallenges(db);
  const id = options.id || randomId('challenge');
  const createdAt = nowMs();
  db.prepare(`
    INSERT INTO ctm_webauthn_challenges
      (id, kind, device_token_id, claim_id, challenge, rp_id, origin, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(options.kind || ''),
    options.deviceTokenId || null,
    options.claimId || null,
    String(options.challenge || ''),
    String(options.rpId || ''),
    String(options.origin || ''),
    createdAt,
    createdAt + Math.max(1000, Number(options.ttlMs || 5 * 60 * 1000)),
  );
  return { id, challenge: String(options.challenge || ''), createdAt };
}

function getWebAuthnChallenge(db, options = {}) {
  ensureMobileAuthSchema(db);
  const row = db.prepare(`
    SELECT * FROM ctm_webauthn_challenges
    WHERE kind = ?
      AND challenge = ?
      AND COALESCE(device_token_id, '') = COALESCE(?, '')
      AND COALESCE(claim_id, '') = COALESCE(?, '')
      AND consumed_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
  `).get(
    String(options.kind || ''),
    String(options.challenge || ''),
    options.deviceTokenId || null,
    options.claimId || null,
  );
  if (!row || row.expires_at <= nowMs()) return null;
  return row;
}

function consumeWebAuthnChallenge(db, options = {}) {
  ensureMobileAuthSchema(db);
  const kind = String(options.kind || '');
  const challenge = String(options.challenge || '');
  const at = nowMs();
  const row = db.prepare(`
    SELECT * FROM ctm_webauthn_challenges
    WHERE kind = ?
      AND challenge = ?
      AND COALESCE(device_token_id, '') = COALESCE(?, '')
      AND COALESCE(claim_id, '') = COALESCE(?, '')
      AND consumed_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
  `).get(kind, challenge, options.deviceTokenId || null, options.claimId || null);
  if (!row) throw new Error('challenge_not_found');
  if (row.expires_at <= at) throw new Error('challenge_expired');
  db.prepare('UPDATE ctm_webauthn_challenges SET consumed_at = ? WHERE id = ?').run(at, row.id);
  return row;
}

// Go-Live wizard bootstrap gate (auth-rules.js `bootstrapLocal`) and the wizard's
// pair_passkey step both need a cheap store-wide count rather than the full
// per-device join listDeviceTokenDetails() does.
function countWebAuthnCredentials(db) {
  ensureMobileAuthSchema(db);
  const row = db.prepare('SELECT COUNT(*) AS c FROM ctm_webauthn_credentials').get();
  return Number(row?.c || 0);
}

function countAuthorizedDeviceTokens(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  return listDeviceTokens(db).filter((device) => authorizationStatus(device, atMs) === 'authorized').length;
}

function listCredentialsForDevice(db, deviceId) {
  ensureMobileAuthSchema(db);
  return db.prepare('SELECT * FROM ctm_webauthn_credentials WHERE device_token_id = ? ORDER BY created_at DESC')
    .all(String(deviceId || ''))
    .map(credentialFromRow);
}

function getCredentialForDevice(db, deviceId, credentialId) {
  ensureMobileAuthSchema(db);
  return credentialFromRow(db.prepare(`
    SELECT * FROM ctm_webauthn_credentials
    WHERE device_token_id = ? AND credential_id = ?
    LIMIT 1
  `).get(String(deviceId || ''), String(credentialId || '')));
}

function registerWebAuthnCredential(db, deviceId, options = {}) {
  ensureMobileAuthSchema(db);
  const id = String(deviceId || '');
  const device = getDeviceToken(db, id);
  if (!device) throw new Error('device_not_found');
  if (device.revoked_at) throw new Error('token_revoked');
  const credential = options.credential || {};
  const credentialId = String(credential.id || '');
  if (!credentialId) throw new Error('credential_id_required');
  const publicKey = Buffer.isBuffer(credential.publicKey)
    ? credential.publicKey
    : Buffer.from(credential.publicKey || '');
  if (!publicKey.length) throw new Error('credential_public_key_required');
  const rpId = String(options.rpId || '').trim();
  const origin = String(options.origin || '').trim();
  if (!rpId || !origin) throw new Error('credential_origin_required');
  const rowId = options.id || randomId('webauthn');
  const at = nowMs();
  db.prepare(`
    INSERT INTO ctm_webauthn_credentials
      (id, device_token_id, rp_id, origin, credential_id, public_key, counter, transports, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    rowId,
    id,
    rpId,
    origin,
    credentialId,
    publicKey,
    Number(credential.counter || 0),
    JSON.stringify(Array.isArray(credential.transports) ? credential.transports : []),
    at,
  );
  db.prepare('UPDATE ctm_device_tokens SET passkey_bound_at = COALESCE(passkey_bound_at, ?) WHERE id = ?').run(at, id);
  insertAudit(db, { deviceTokenId: id, action: 'passkey_register', decision: 'allow', details: { rpId, origin } });
  return credentialFromRow(db.prepare('SELECT * FROM ctm_webauthn_credentials WHERE id = ?').get(rowId));
}

function updateCredentialCounter(db, credentialRowId, counter) {
  ensureMobileAuthSchema(db);
  const at = nowMs();
  return db.prepare(`
    UPDATE ctm_webauthn_credentials
    SET counter = ?, last_used_at = ?
    WHERE id = ?
  `).run(Number(counter || 0), at, String(credentialRowId || ''));
}

function listAuthAudit(db, options = {}) {
  ensureMobileAuthSchema(db);
  const limit = Math.max(1, Math.min(500, Number(options.limit || 100)));
  const sinceMs = Number(options.sinceMs || 0);
  const rows = sinceMs > 0
    ? db.prepare('SELECT * FROM ctm_auth_audit WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?').all(sinceMs, limit)
    : db.prepare('SELECT * FROM ctm_auth_audit ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map((row) => {
    let details = null;
    try { details = row.details ? JSON.parse(row.details) : null; } catch { details = null; }
    return { ...row, details };
  });
}

function getDeviceCredentialSnapshot(db, deviceId) {
  return mobileAuthStoreReadApi.getDeviceCredentialSnapshot(db, deviceId);
}

function getStepUpSessionByHash(db, deviceId, idHash, atMs = nowMs()) {
  return mobileAuthStoreReadApi.getStepUpSessionByHash(db, deviceId, idHash, atMs);
}

function getDeviceRootPromptAuthSnapshot(db, deviceId, stepUpHash) {
  return mobileAuthStoreReadApi.getDeviceRootPromptAuthSnapshot(db, deviceId, stepUpHash);
}

const mobileAuthStoreReadApi = createMobileAuthStoreReadApi({
  schemaEnsured: _schemaEnsured,
  getExports: () => module.exports,
  ensureMobileAuthSchema,
});
const _readMobileAuthStoreCore = mobileAuthStoreReadApi.readMobileAuthStore;

// The DESKTOP read methods the request path needs, routed through the SAME declared
// read-pool op (`readMobileAuthStore`) the worker already dispatches into this module
// (workers/read-pool-worker/parts/04-run-op.js calls `authStore.readMobileAuthStore(...)`). The
// desktop router lives in lib/mobile-auth-desktop-store.js (`readDesktopMethod`); this wrapper keeps
// the op entry point here and falls through to the phone/`mobile-auth-store-read` allowlist.
function readMobileAuthStore(db, method, args = []) {
  const desktop = desktopStore.readDesktopMethod(db, method, args);
  if (desktop.handled) return desktop.value;
  return _readMobileAuthStoreCore(db, method, args);
}

module.exports = {
  setErrorSink,
  // The pairing-queue change hook (set once at boot)
  // and its reporter (also callable from a main-thread call site — see lib/mobile-auth-api.js).
  setPairingQueueListener,
  notifyPairingQueueChanged,
  notifyPairingMutation,
  cancelDeviceClaim,
  countAuthorizedDeviceTokens,
  countWebAuthnCredentials,
  deviceTokenAbsoluteMaxMs,
  deviceTokenTtlMs,
  cleanupExpiredDeviceClaims,
  cleanupExpiredPairingRequests,
  cleanupExpiredWebAuthnChallenges,
  cleanupMobileAuthArtifacts,
  approvePairingRequest,
  createPairingRequest,
  createStepUpSession,
  createDeviceClaim,
  ensureMobileAuthSchema,
  ensurePairingRequestClaim,
  finishDeviceClaim,
  getCredentialForDevice,
  getClaimRecoveryCredential,
  getDeviceToken,
  getDeviceCredentialSnapshot,
  getDeviceRootPromptAuthSnapshot,
  getWebAuthnChallenge,
  hashValue,
  insertAudit,
  listAuthAudit,
  listDeviceTokens,
  listDeviceTokenDetails,
  listActiveDeviceProfiles,
  listClaimRecoveryCredentials,
  listPairingRequests,
  readPairingRequestsForRequestPath,
  readMobileAuthStore,
  // The read-pool seam lib/mobile-auth-desktop-store.js borrows LAZILY (its `_store()`), so
  // that module can reach it without a load-time require cycle. Not part of the public surface.
  _storeDbPath,
  _pairingPeekOffthreadRead,
  PAIRING_PEEK_OP,
  PAIRING_PEEK_TIMEOUT_MS,
  READ_POOL_INACTIVE_CODE,
  RENEWAL_WRITE_THROTTLE_MS,
  // The desktop PAIRING store + the read-only desktop-token lookup + the request-path reader,
  // re-exported UNCHANGED from lib/mobile-auth-desktop-store.js. Callers (lib/desktop-pairing.js,
  // lib/desktop-owner-priming.js, lib/db-owner-store-mutations.js) MUST reach them via THIS object, or
  // the db-owner bridge — which replaces a method HERE — would be bypassed on a request path.
  readDesktopForRequestPath: desktopStore.readDesktopForRequestPath,
  desktopPairingFromRow: desktopStore.desktopPairingFromRow,
  desktopFormatCode: desktopStore.desktopFormatCode,
  listPendingDesktopPairings: desktopStore.listPendingDesktopPairings,
  getDesktopPairing: desktopStore.getDesktopPairing,
  createDesktopPairing: desktopStore.createDesktopPairing,
  decideDesktopPairing: desktopStore.decideDesktopPairing,
  pollDesktopPairing: desktopStore.pollDesktopPairing,
  resolveDesktopTokenReadonly: desktopStore.resolveDesktopTokenReadonly,
  renewDesktopToken: desktopStore.renewDesktopToken,
  desktopRenewalDue: desktopStore.desktopRenewalDue,
  // The presence-key store re-exported UNCHANGED so callers reach
  // it as `authStore.<name>` and the db-owner bridge can replace the mutation methods.
  activePresenceKey: desktopStore.activePresenceKey,
  getPresenceKey: desktopStore.getPresenceKey,
  enrolPresenceKey: desktopStore.enrolPresenceKey,
  revokePresenceKeys: desktopStore.revokePresenceKeys,
  // The live-phone-approver count the pair page reads off the start response. A store READ
  // (the desktop read-routing seam), reached on a request path through the read-pool op
  // `readMobileAuthStore` — never a main-thread `db.prepare` inside a request zone.
  countLivePhoneApprovers: desktopStore.countLivePhoneApprovers,
  getStepUpSessionByHash,
  listCredentialsForDevice,
  normalizeScopes,
  parseScopes,
  registerWebAuthnCredential,
  resolveDeviceToken,
  // The desktop-browser credential
  // resolver, its minter, and the coordinator-answer importer.
  resolveDesktopToken,
  createDesktopDeviceToken: desktopStore.createDesktopDeviceToken,
  importDesktopDeviceRow: desktopStore.importDesktopDeviceRow,
  // The split pair — the pure read the request
  // path runs off the writer queue, and the one UPDATE it dispatches fire-and-forget.
  lookupDeviceToken,
  applyDeviceTokenRenewal,
  rejectPairingRequest,
  recoverDeviceClaim,
  revokeAllDeviceTokens,
  revokeDuplicateDeviceTokens,
  revokeDeviceToken,
  saveWebAuthnChallenge,
  consumeWebAuthnChallenge,
  updateCredentialCounter,
  updateDeviceClaim,
  updateDeviceClaimScopes,
  updateDeviceToken,
  validateStepUpSession,
  verifyDeviceClaimSecret,
  verifyPairingRequestSecret,
};
