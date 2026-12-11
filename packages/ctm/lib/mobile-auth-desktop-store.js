'use strict';

// The DESKTOP-browser store — the
// `ctm_desktop_pairings` table, the desktop-token mint / import / read / renew methods, and the
// request-path READER the HTTP doors and the box-side primer call.
//
// HAND-SPLIT out of lib/mobile-auth-store.js for size (that file is at its cap). The split is
// BEHAVIOUR-PRESERVING: every name below was defined in lib/mobile-auth-store.js and is re-exported
// from it UNCHANGED. That re-export is load-bearing, not cosmetic: the db-owner store-mutation bridge
// (server/parts/06-run-ctm.js#_installStoreMutationBridges) replaces a method ON the
// `mobile-auth-store` MODULE OBJECT, so lib/desktop-pairing.js and lib/desktop-owner-priming.js must
// keep calling `authStore.<name>(...)` — never `require('./mobile-auth-desktop-store').<name>` — or
// the bridged (off-thread) version would be bypassed on a request path.
//
// This module is the LOWER layer: it never requires lib/mobile-auth-store.js (that would close a
// require cycle — dependency-lint forbids it). The store requires THIS module and imports the
// request-path read seam below back from it, because BOTH request-path readers use the same seam:
// `readDesktopForRequestPath` here, and the phone peek
// (lib/mobile-auth-store.js#readPairingRequestsForRequestPath).

const crypto = require('crypto');
const {
  _schemaEnsured, ensureMobileAuthSchema, deviceFromRow, deviceTokenTtlMs,
  deviceTokenAbsoluteMaxMs, getDeviceToken, insertAudit, hashValue,
  normalizeDeviceLabel, normalizeScopes, parseScopes, randomId, nowMs,
} = require('./mobile-auth-device-tokens');

// Sliding-renewal writes are throttled to at most once per window per token. The TTL is 30 days, so
// losing a minute of sliding precision is irrelevant — but skipping the write on the hot auth path
// keeps token validation a pure read and off the write lock. Shared with the phone resolver
// (lib/mobile-auth-store.js#resolveDeviceToken), which imports it from here.
const RENEWAL_WRITE_THROTTLE_MS = 60 * 1000;

// --- the request-path read-pool seam ---------------------------------------------------------------
// `readMobileAuthStore` is the declared read-pool op (lib/read-pool-op-registry.js); a request path
// runs ONE op off the request thread through lib/read-pool-client. The seam lives here (rather than in
// lib/mobile-auth-store.js) so that this module needs no top-level require of the store; the store
// imports it back for its own phone peek.
const PAIRING_PEEK_OP = 'readMobileAuthStore';
// A hard read deadline, not a pressure-scaled one (lib/api/session-asks.js#productionOwnerEvidence's
// rule): the peek feeds a phone's approval list, so a slow pool must fail promptly, not stretch.
const PAIRING_PEEK_TIMEOUT_MS = 5000;
const READ_POOL_INACTIVE_CODE = 'CTM_READ_POOL_INACTIVE';

/**
 * The production read-pool seam, resolved LAZILY so requiring this module (the read-pool worker does,
 * lib/read-pool-worker/parts/04-run-op.js) never loads the client plumbing.
 */
function _pairingPeekOffthreadRead({ op, payload, timeoutMs, requestClass, strictTimeout }) {
  // eslint-disable-next-line global-require
  return require('./read-pool-client').requestOnActiveReadPool(op, payload, { timeoutMs, requestClass, strictTimeout });
}

/**
 * The CTM database file for the caller's `dbModule` seam (a module object, or the production
 * `() => require('../db')` thunk `lib/phone-access.js` `_opDeps` carries) — the read-pool op's
 * routing key. '' when the module cannot name one: the caller then reads its own handle.
 */
function _storeDbPath(dbModule) {
  try {
    const module = typeof dbModule === 'function' ? dbModule() : dbModule;
    return module && typeof module.getDbPath === 'function' ? String(module.getDbPath() || '') : '';
  } catch {
    return ''; // REPORT: no DB bound yet (or an unusable module) — the in-process read reports it
  }
}

/**
 * The GENERIC request-path store read: run ONE `readMobileAuthStore` op off the request
 * thread, or — ONLY when no pool was ever started (`CTM_READ_POOL_INACTIVE`) — fall through to the
 * caller's own in-process `fallback()`. Every other fault PROPAGATES, exactly as the phone peek
 * (lib/mobile-auth-store.js#readPairingRequestsForRequestPath): a slow/broken pool is reported, never
 * silently emptied.
 *
 * @param {object} options
 * @param {string} options.method  the read-pool method name (routed by `readMobileAuthStore` here)
 * @param {Array}  [options.args]  the method's argument array (serialized to the pool)
 * @param {object|Function} [options.dbModule]  the routing key (`getDbPath()`)
 * @param {Function} [options.offthreadRead]  test seam `({op, payload, timeoutMs, requestClass})`
 * @param {Function} options.fallback  the in-process reader used only on CTM_READ_POOL_INACTIVE
 */
async function readDesktopForRequestPath(options = {}) {
  const dbPath = _storeDbPath(options.dbModule);
  const read = typeof options.offthreadRead === 'function' ? options.offthreadRead : _pairingPeekOffthreadRead;
  if (dbPath) {
    try {
      const result = await read({
        op: PAIRING_PEEK_OP,
        payload: { dbPath, method: String(options.method || ''), args: Array.isArray(options.args) ? options.args : [] },
        timeoutMs: PAIRING_PEEK_TIMEOUT_MS,
        requestClass: 'interactive',
        strictTimeout: true,
      });
      return result && typeof result === 'object' && 'value' in result ? result.value : result;
    } catch (error) {
      if (!error || error.code !== READ_POOL_INACTIVE_CODE) throw error; // RETHROW: a real pool fault is reported
    }
  }
  if (typeof options.fallback !== 'function') return null;
  return options.fallback();
}

// ---------------------------------------------------------------------------------------------
// The desktop-browser credential
// row — its minter and the coordinator-answer importer
// ---------------------------------------------------------------------------------------------

/**
 * Mint a DESKTOP-browser device row on the machine that owns the token
 * (the coordinator at approval, or a page's machine caching an admitted verify answer). Hashed at
 * rest like every device row; scopes default to the narrow read+respond pair. Returns the raw token
 * and the row.
 */
function createDesktopDeviceToken(db, options = {}) {
  ensureMobileAuthSchema(db);
  const id = randomId('device');
  const token = randomId('ctm_owner_device', 32);
  const at = Number(options.nowMs || nowMs());
  const scopes = normalizeScopes(options.scopes || ['read', 'respond']);
  const label = normalizeDeviceLabel(options.label || 'Desktop browser');
  const pairedVia = options.pairedViaInstanceId ? String(options.pairedViaInstanceId) : null;
  db.prepare(`
    INSERT INTO ctm_device_tokens
      (id, label, token_hash, scopes, webauthn_required, created_at, claimed_at, passkey_bound_at,
       last_used_at, last_used_ip, last_used_ua, expires_at, kind, paired_via_instance_id)
    VALUES (?, ?, ?, ?, 0, ?, NULL, NULL, NULL, '', ?, ?, 'desktop-browser', ?)
  `).run(
    id,
    label,
    hashValue(token),
    JSON.stringify(scopes),
    at,
    String(options.userAgent || ''),
    at + deviceTokenTtlMs(),
    pairedVia,
  );
  insertAudit(db, { deviceTokenId: id, action: 'desktop_token_create', decision: 'allow', details: { pairedViaInstanceId: pairedVia } });
  return { token, device: getDeviceToken(db, id) };
}

/**
 * Insert (or refresh) a desktop-browser row from a coordinator ANSWER (never a raw secret
 * the box cannot hash itself — the caller passes the row's token_hash). Idempotent by token_hash: an
 * existing local row with the same hash is left alone. Returns the local row.
 */
function importDesktopDeviceRow(db, row = {}) {
  ensureMobileAuthSchema(db);
  const tokenHash = String(row.token_hash || '');
  if (!tokenHash) throw new Error('token_hash_required');
  const existing = db.prepare('SELECT * FROM ctm_device_tokens WHERE token_hash = ?').get(tokenHash);
  if (existing) return deviceFromRow(existing);
  const id = String(row.id || randomId('device'));
  const at = Number(row.nowMs || nowMs());
  db.prepare(`
    INSERT INTO ctm_device_tokens
      (id, label, token_hash, scopes, webauthn_required, created_at, claimed_at, passkey_bound_at,
       last_used_at, last_used_ip, last_used_ua, revoked_at, expires_at, kind, paired_via_instance_id)
    VALUES (?, ?, ?, ?, 0, ?, NULL, NULL, NULL, '', '', ?, ?, 'desktop-browser', ?)
  `).run(
    id,
    normalizeDeviceLabel(row.label || 'Desktop browser'),
    tokenHash,
    JSON.stringify(normalizeScopes(row.scopes || ['read', 'respond'])),
    Number(row.created_at || at),
    row.revoked_at || null,
    Number(row.expires_at || (at + deviceTokenTtlMs())),
    row.paired_via_instance_id ? String(row.paired_via_instance_id) : null,
  );
  insertAudit(db, { deviceTokenId: id, action: 'desktop_token_import', decision: 'allow' });
  return getDeviceToken(db, id);
}

// ---------------------------------------------------------------------------------------------
// The DESKTOP-browser PAIRING store
// ---------------------------------------------------------------------------------------------
//
// The `ctm_desktop_pairings` SQL and the desktop-token MUTATIONS live HERE, not in
// lib/desktop-pairing.js, for one structural reason: a REQUEST-path write must ride the db-owner
// store-mutation bridge (server/init/05.js#STORE_OWNER_MUTATION_METHODS -> lib/db-owner-store-
// mutations.js#runStoreMutation), and the bridge can only replace a method on the `mobile-auth-store`
// module object (server/init/03.js assigns S.mobileAuthStore = require('../../../tools/lib/mobile-auth-store'),
// which re-exports these). A raw db.prepare(...) inside lib/desktop-pairing.js is not reachable by it.
// lib/desktop-pairing.js keeps its own thin synchronous wrappers (the surface
// tests/desktop-pairing.test.js drives) and adds the async `*ForRequestPath` entry points the HTTP
// doors use.
const DEFAULT_DESKTOP_PAIRING_TTL_MS = 10 * 60 * 1000;

/** RFC 8628 section 6.1 shape: a 6-digit code shown as `123-456` for the owner to compare on the page. */
function desktopFormatCode() {
  const n = crypto.randomInt(0, 10 ** 6); // the 6-digit code space, not a model context window
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

function _desktopNormalizeLabel(label, fallback = 'Desktop browser') {
  const clean = String(label || '').trim().replace(/\s+/g, ' ');
  return clean ? clean.slice(0, 120) : fallback;
}

function _desktopConstantTimeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** The ONE pairing-row -> display shape (display fields only; never the poll secret). */
function desktopPairingFromRow(row, atMs = nowMs()) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    machine_label: row.machine_label,
    user_agent: row.user_agent || '',
    paired_via_instance_id: row.paired_via_instance_id || null,
    scopes: parseScopes(row.scopes),
    created_at: row.created_at,
    expires_at: row.expires_at,
    approved_at: row.approved_at || null,
    denied_at: row.denied_at || null,
    // The public half offered at create (never the private key),
    // and which proof settled the row.
    presence_public_key: row.presence_public_key || null,
    approved_via: row.approved_via || null,
    status: row.denied_at ? 'denied'
      : (row.expires_at <= atMs ? 'expired' : (row.approved_at ? 'approved' : 'pending')),
  };
}

/** The owner's pending list — display fields only, never the poll secret and never the raw token. */
function listPendingDesktopPairings(db, options = {}) {
  ensureMobileAuthSchema(db);
  const at = Number(options.nowMs || nowMs());
  const limit = Math.max(1, Math.min(100, Number(options.limit || 20)));
  const rows = db.prepare(`
    SELECT * FROM ctm_desktop_pairings
    WHERE expires_at > ? AND approved_at IS NULL AND denied_at IS NULL
    ORDER BY created_at DESC
    LIMIT ?
  `).all(at, limit);
  return rows.map((row) => desktopPairingFromRow(row, at));
}

function getDesktopPairing(db, id, atMs = nowMs()) {
  ensureMobileAuthSchema(db);
  return desktopPairingFromRow(db.prepare('SELECT * FROM ctm_desktop_pairings WHERE id = ?').get(String(id || '')), atMs);
}

function createDesktopPairing(db, options = {}) {
  ensureMobileAuthSchema(db);
  // `options.nowMs` is the desktop-pairing module's injected clock (lib/desktop-pairing.js#_storeClock);
  // absent it (every production caller) the store's own clock applies.
  const at = Number(options.nowMs || nowMs());
  const id = randomId('dpair');
  const pollSecret = randomId('dpair_secret', 24);
  const code = desktopFormatCode();
  const ttlMs = Math.max(1000, Number(options.ttlMs || DEFAULT_DESKTOP_PAIRING_TTL_MS));
  const expiresAt = at + ttlMs;
  const scopes = normalizeScopes(options.scopes || ['read', 'respond']);
  const machineLabel = _desktopNormalizeLabel(options.machineLabel, 'Desktop browser');
  const userAgent = String(options.userAgent || '').slice(0, 200);
  const pairedVia = options.pairedViaInstanceId ? String(options.pairedViaInstanceId) : null;
  // The base64 SPKI P-256 key the page machine offered. The API validates it before it
  // reaches here; an absent key stores NULL (a phone-only pairing row).
  const presencePublicKey = options.presencePublicKey ? String(options.presencePublicKey) : null;
  db.prepare(`
    INSERT INTO ctm_desktop_pairings
      (id, code, poll_secret_hash, machine_label, user_agent, paired_via_instance_id, scopes, created_at, expires_at, presence_public_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, code, hashValue(pollSecret), machineLabel, userAgent, pairedVia, JSON.stringify(scopes), at, expiresAt, presencePublicKey);
  return { request: { id, code, created_at: at, expires_at: expiresAt, paired_via_instance_id: pairedVia, presence_public_key: presencePublicKey }, pollSecret };
}

/**
 * Settle a pending request. Approving mints the device row (kind 'desktop-browser', scopes read+respond,
 * paired_via from the request row) and holds the RAW token only until the first poll returns it. Denying
 * closes it. Idempotent-safe: a second decide on a settled row is refused by status.
 */
function decideDesktopPairing(db, id, options = {}) {
  ensureMobileAuthSchema(db);
  const at = Number(options.nowMs || nowMs());
  const row = db.prepare('SELECT * FROM ctm_desktop_pairings WHERE id = ?').get(String(id || ''));
  if (!row) throw new Error('desktop_pairing_not_found');
  if (row.expires_at <= at) throw new Error('desktop_pairing_expired');
  if (row.approved_at || row.denied_at) throw new Error('desktop_pairing_settled');
  const decisionBy = String(options.decisionBy || 'owner');
  if (options.approve === false) {
    db.prepare('UPDATE ctm_desktop_pairings SET denied_at = ? WHERE id = ?').run(at, row.id);
    return getDesktopPairing(db, row.id, at);
  }
  // The desktop credential is ALWAYS the narrow read+respond pair, whatever the
  // request row carried — a page asked for a pairing, not for scopes.
  const issued = createDesktopDeviceToken(db, {
    label: row.machine_label,
    scopes: ['read', 'respond'],
    pairedViaInstanceId: row.paired_via_instance_id,
    userAgent: row.user_agent,
    nowMs: at,
  });
  const approvedVia = String(options.approvedVia || 'phone');
  db.prepare(`
    UPDATE ctm_desktop_pairings
    SET approved_at = ?, token_id = ?, token_secret = ?, approved_via = ?
    WHERE id = ?
  `).run(at, issued.device.id, issued.token, approvedVia, row.id);
  db.prepare('UPDATE ctm_device_tokens SET last_used_ua = ? WHERE id = ?').run(String(row.user_agent || ''), issued.device.id);
  // Enrolment rides THIS owner-proven approval, in the same write. Only a phone / owner
  // session approval enrols (`enrolKey`), never the presence door's own approval; and only when the row
  // actually carried a key. The new key revokes every other active key for the same instance.
  if (options.enrolKey === true && row.presence_public_key && row.paired_via_instance_id) {
    const keyId = String(options.enrolKeyId || _presenceKeyId(row.presence_public_key) || '');
    if (keyId) {
      enrolPresenceKey(db, {
        keyId,
        instanceId: String(row.paired_via_instance_id),
        publicKey: String(row.presence_public_key),
        pairingId: row.id,
        enrolledBy: String(options.enrolledBy || (String(decisionBy).startsWith('phone') ? decisionBy : 'owner-session')),
        nowMs: at,
      });
    }
  }
  insertAudit(db, {
    deviceTokenId: issued.device.id,
    action: 'desktop_pairing_approve',
    decision: 'allow',
    details: { pairingId: row.id, decisionBy, pairedViaInstanceId: row.paired_via_instance_id || null, approvedVia },
  });
  return getDesktopPairing(db, row.id, at);
}

// --- The presence-key store (table ctm_presence_keys) ---------------------------------------

/** `key_id` = first 32 hex chars of sha256(SPKI DER bytes) — mirrors lib/presence-helper.js, inline so
 *  the store needs no require on that module (dependency direction stays downward). */
function _presenceKeyId(spkiB64) {
  try {
    const der = Buffer.from(String(spkiB64 || ''), 'base64');
    if (!der.length) return '';
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  } catch {
    return '';
  }
}

/** The display shape of an enrolled presence key. Never carries anything but the public half. */
function presenceKeyFromRow(row) {
  if (!row) return null;
  return {
    key_id: row.key_id,
    instance_id: row.instance_id,
    public_key: row.public_key,
    enrolled_at: row.enrolled_at,
    enrolled_via_pairing_id: row.enrolled_via_pairing_id,
    enrolled_by: row.enrolled_by,
    revoked_at: row.revoked_at || null,
  };
}

/** The ACTIVE key for an instance, or null. At most one exists. */
function activePresenceKey(db, instanceId) {
  ensureMobileAuthSchema(db);
  const row = db.prepare(
    'SELECT * FROM ctm_presence_keys WHERE instance_id = ? AND revoked_at IS NULL ORDER BY enrolled_at DESC LIMIT 1',
  ).get(String(instanceId || ''));
  return presenceKeyFromRow(row);
}

function getPresenceKey(db, keyId) {
  ensureMobileAuthSchema(db);
  return presenceKeyFromRow(db.prepare('SELECT * FROM ctm_presence_keys WHERE key_id = ?').get(String(keyId || '')));
}

/**
 * Enrol (or refresh) a presence key for an instance and revoke every OTHER active key for it, in one
 * transaction-shaped write. Idempotent by key_id.
 */
function enrolPresenceKey(db, options = {}) {
  ensureMobileAuthSchema(db);
  const at = Number(options.nowMs || nowMs());
  const keyId = String(options.keyId || '');
  const instanceId = String(options.instanceId || '');
  if (!keyId || !instanceId || !options.publicKey) throw new Error('presence_key_fields_required');
  db.prepare('UPDATE ctm_presence_keys SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL AND key_id != ?')
    .run(at, instanceId, keyId);
  db.prepare(`
    INSERT INTO ctm_presence_keys
      (key_id, instance_id, public_key, enrolled_at, enrolled_via_pairing_id, enrolled_by, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(key_id) DO UPDATE SET
      instance_id = excluded.instance_id,
      public_key = excluded.public_key,
      enrolled_at = excluded.enrolled_at,
      enrolled_via_pairing_id = excluded.enrolled_via_pairing_id,
      enrolled_by = excluded.enrolled_by,
      revoked_at = NULL
  `).run(keyId, instanceId, String(options.publicKey), at, String(options.pairingId || ''), String(options.enrolledBy || 'owner-session'));
  return getPresenceKey(db, keyId);
}

/** Revoke every active key for an instance. Returns the number revoked. Cookies are untouched. */
function revokePresenceKeys(db, instanceId, atMs) {
  ensureMobileAuthSchema(db);
  const at = Number(atMs || nowMs());
  const info = db.prepare('UPDATE ctm_presence_keys SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL')
    .run(at, String(instanceId || ''));
  return Number(info && info.changes) || 0;
}

/**
 * Poll one request. Returns `{state}`; on the FIRST poll after approval it also carries `token` (raw,
 * once) and clears it. A wrong poll secret is `{state:'not_found'}` — a bad secret never discloses
 * whether the id exists.
 */
function pollDesktopPairing(db, id, pollSecret, options = {}) {
  ensureMobileAuthSchema(db);
  const at = Number(options.nowMs || nowMs());
  const row = db.prepare('SELECT * FROM ctm_desktop_pairings WHERE id = ?').get(String(id || ''));
  if (!row) return { state: 'not_found' };
  if (!_desktopConstantTimeEqual(row.poll_secret_hash, hashValue(pollSecret))) return { state: 'not_found' };
  const status = row.denied_at ? 'denied' : (row.expires_at <= at ? 'expired' : (row.approved_at ? 'approved' : 'pending'));
  if (status !== 'approved') return { state: status };
  let token = null;
  if (!row.first_polled_at && row.token_secret) {
    token = String(row.token_secret);
    db.prepare('UPDATE ctm_desktop_pairings SET token_secret = NULL, first_polled_at = ? WHERE id = ?').run(at, row.id);
  }
  return token ? { state: 'approved', token } : { state: 'approved' };
}

/**
 * The READ-ONLY desktop-token lookup: identical admission checks to `resolveDesktopToken`, but NO
 * sliding renewal (a request path must not write). The renewal rides the bridged `renewDesktopToken`
 * below, fired from `lib/desktop-pairing.js#resolveDesktopTokenForRequestPath`.
 */
function resolveDesktopTokenReadonly(db, input) {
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
  return {
    ...deviceFromRow(row),
    source: 'desktop-browser',
    tokenHashPrefix: tokenHash.slice(0, 12),
    hardExpiresAt: row.created_at ? absoluteDeadline : null,
  };
}

/**
 * The sliding-renewal DECISION for a desktop row — the exact rule `resolveDesktopToken` folds
 * inline, extracted so a REQUEST path (which reads read-only off-thread) can renew through the bridged
 * `renewDesktopToken` only when the store itself would have, never on every click. Pure: no db.
 */
function desktopRenewalDue(row, atMs = nowMs()) {
  if (!row) return false;
  const throttleMs = RENEWAL_WRITE_THROTTLE_MS;
  const at = Number(atMs);
  const absoluteDeadline = Number(row.created_at || 0) + deviceTokenAbsoluteMaxMs();
  const slidExpiresAt = row.created_at
    ? Math.min(at + deviceTokenTtlMs(), absoluteDeadline)
    : at + deviceTokenTtlMs();
  const lastUsed = Number(row.last_used_at || 0);
  const currentExpiry = Number(row.expires_at || 0);
  const renewalRedundant = lastUsed
    && (at - lastUsed) <= throttleMs
    && currentExpiry >= (slidExpiresAt - throttleMs);
  return !renewalRedundant;
}

/** The sliding-renewal write for a desktop row, as its own bridged store method (`resolveDesktopToken`
 *  folds it inline for the non-request callers; a request path reads read-only and renews here). */
function renewDesktopToken(db, input = {}) {
  ensureMobileAuthSchema(db);
  const id = String(input.id || '');
  if (!id) return 0;
  const at = Number(input.at || nowMs());
  const absoluteDeadline = Number(input.createdAt || 0) + deviceTokenAbsoluteMaxMs();
  const slidExpiresAt = input.createdAt
    ? Math.min(at + deviceTokenTtlMs(), absoluteDeadline)
    : at + deviceTokenTtlMs();
  const info = db.prepare(`
    UPDATE ctm_device_tokens
    SET last_used_at = ?, last_used_ip = ?, last_used_ua = ?, expires_at = ?
    WHERE id = ?
  `).run(at, '', String(input.userAgent || ''), slidExpiresAt, id);
  return Number(info && info.changes) || 0;
}

/**
 * Live phone approvers on the machine
 * that owns `db` — non-revoked, non-expired `kind='phone'` device rows. Returns an integer count, or
 * null when the auth schema is not present (unknown, distinct from a fabricated zero). Reached on a
 * REQUEST path ONLY through the declared read-pool op `readMobileAuthStore` (registered below), so the
 * count never runs on the main thread inside a request zone; it never runs DDL itself.
 */
function countLivePhoneApprovers(db, atMs = nowMs()) {
  try {
    const row = db.prepare(
      "SELECT COUNT(*) AS n FROM ctm_device_tokens "
      + "WHERE (kind IS NULL OR kind = 'phone') "
      + 'AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
    ).get(Number(atMs) || nowMs());
    return Math.max(0, Math.floor(Number(row && row.n) || 0));
  } catch {
    // expected: a machine whose mobile-auth schema has not applied yet has no phone table — report
    // "unknown" (null), never a fabricated zero that would hide a real approver.
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The DESKTOP read methods the request path needs, routed through the SAME declared read-pool
// op (`readMobileAuthStore`) the worker already dispatches into `mobile-auth-store`
// (workers/read-pool-worker/parts/04-run-op.js calls `authStore.readMobileAuthStore(...)`, which
// delegates the desktop names here). `_schemaEnsured.add(db)` mirrors the read api: the pool's
// read-only handle must never run the idempotent DDL.
// ---------------------------------------------------------------------------------------------
const DESKTOP_READ_METHODS = Object.freeze({
  listPendingDesktopPairings: (db, args) => listPendingDesktopPairings(db, Array.isArray(args) ? args[0] : undefined),
  getDesktopPairing: (db, args) => getDesktopPairing(db, Array.isArray(args) ? args[0] : undefined),
  resolveDesktopTokenReadonly: (db, args) => resolveDesktopTokenReadonly(db, Array.isArray(args) ? args[0] : undefined),
  // The coordinator's presence door reads the ACTIVE enrolled key for a machine off the request
  // thread (the page's box relays the signature; the coordinator verifies against this key).
  activePresenceKey: (db, args) => activePresenceKey(db, Array.isArray(args) ? args[0] : undefined),
  // The approver count the pair page reads off the start response. A phone-table count, but
  // reached through the desktop read-routing seam so no new op (and no phone allowlist edit) is needed.
  countLivePhoneApprovers: (db, args) => countLivePhoneApprovers(db, Array.isArray(args) ? args[0] : undefined),
});

/**
 * Route ONE read-pool method name to its desktop reader. Returns `{handled:false}` when `method` is not
 * a desktop read (the caller then falls through to the phone/`mobile-auth-store-read` allowlist).
 */
function readDesktopMethod(db, method, args = []) {
  const desktopRead = DESKTOP_READ_METHODS[String(method || '')];
  if (!desktopRead) return { handled: false };
  _schemaEnsured.add(db);
  return { handled: true, value: desktopRead(db, args) };
}

module.exports = {
  // The request-path read seam — imported by lib/mobile-auth-store.js for its phone peek (the only
  // acyclic direction). `_pairingPeekOffthreadRead` / `_storeDbPath` are internal helpers, not API.
  RENEWAL_WRITE_THROTTLE_MS,
  PAIRING_PEEK_OP,
  PAIRING_PEEK_TIMEOUT_MS,
  READ_POOL_INACTIVE_CODE,
  _pairingPeekOffthreadRead,
  _storeDbPath,
  readDesktopForRequestPath,
  createDesktopDeviceToken,
  importDesktopDeviceRow,
  DEFAULT_DESKTOP_PAIRING_TTL_MS,
  desktopFormatCode,
  desktopPairingFromRow,
  listPendingDesktopPairings,
  getDesktopPairing,
  createDesktopPairing,
  decideDesktopPairing,
  pollDesktopPairing,
  resolveDesktopTokenReadonly,
  desktopRenewalDue,
  renewDesktopToken,
  // The presence-key store.
  presenceKeyFromRow,
  activePresenceKey,
  getPresenceKey,
  enrolPresenceKey,
  revokePresenceKeys,
  countLivePhoneApprovers,
  DESKTOP_READ_METHODS,
  readDesktopMethod,
};
