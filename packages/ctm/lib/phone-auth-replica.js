'use strict';

//
// PHONE SIGN-IN BELONGS TO THE POOL. Every row a paired phone carries — its device-token row, its
// passkey public key and its push subscriptions — is LOCAL-ONLY today (lib/db-domains.js
// BASE_RESIDENT_TABLES: ctm_device_tokens / ctm_webauthn_credentials / ctm_push_subs /
// ctm_push_settings are never PG-shadowed). When the phone URL moves to the coordinator, the
// coordinator must accept the SAME phone, so the rows travel over the owner channel: the coordinator
// PULLS this bundle from every pool member (lib/phone-auth-follow.js) and a switch copies it as a
// gating domain before the pivot (lib/coordinator-switch.js GATING_DOMAINS).
//
// WHAT MOVES, AND WHAT CANNOT. The bundle carries SHA-256 token HASHES (`token_hash`) and passkey
// PUBLIC keys — never a raw token, never a private key (there is none server side: WebAuthn private
// keys never leave the authenticator) and never a step-up session (`ctm_step_up_sessions` is a
// 10-minute TTL scoped to the machine that minted it; it is NOT copied). `assertBundle` is
// the schema ratchet for that: an unknown key, a step-up/session field or a raw-token field
// is REFUSED rather than ignored.
//
// UNION RULES. Union by unique key — devices by `token_hash`, credentials by `credential_id`,
// push subscriptions by `endpoint`. Nothing is ever DELETED by an import; a revocation wins:
// `revoked_at` is the max of the non-null readings (so a device revoked on EITHER machine stays
// revoked on both), a push subscription's `disabled_at` likewise, and a passkey `counter` is the
// max (a replayed/lower assertion can never rewind one). A device row that is absent locally is
// inserted with the SOURCE's `id`, because the credential and push rows reference it — and the
// import rewrites those references to the LOCAL id when the device already existed under a different
// one.

const authStore = require('./mobile-auth-store');
const pushStore = require('./mobile-push-store');
// The parity reading's normalizer, re-exported below (see the note above `--- import ---`).
const { phoneAuthFacts, unreadablePhoneAuth } = require('./coordinator-switch');

const BUNDLE_VERSION = 1;

// The EXACT device columns a bundle carries. Anything else — `last_used_ip`, `last_used_ua`, a raw
// `token` — is deliberately absent: it is either an unneeded PII reading or a secret, and the schema
// assertion below refuses it.
const DEVICE_FIELDS = Object.freeze([
  'id', 'token_hash', 'scopes', 'label', 'webauthn_required',
  'created_at', 'claimed_at', 'passkey_bound_at', 'revoked_at', 'expires_at',
  // The desktop-browser credential the
  // coordinator issues travels to the box over this same carrier. `kind` is 'phone' for every existing
  // row (the column default) and 'desktop-browser' for a paired browser; `paired_via_instance_id` names
  // the hub the browser paired through. A bundle written before this change carries neither, and imports
  // as a phone row (kind default).
  'kind', 'paired_via_instance_id',
]);
// The EXACT credential columns a bundle carries. `public_key` is the base64 of the stored BLOB and is
// the only key material that exists: there is no private-key field, and the assertion refuses one.
const CREDENTIAL_FIELDS = Object.freeze([
  'id', 'device_token_id', 'rp_id', 'origin', 'credential_id', 'public_key', 'counter',
  'transports', 'created_at',
]);
// The EXACT push-subscription columns a bundle carries.
const PUSH_SUB_FIELDS = Object.freeze([
  'id', 'device_token_id', 'endpoint', 'p256dh', 'auth', 'created_at', 'last_seen_at',
  'last_delivery', 'disabled_at', 'failure_count',
]);
// The EXACT push-settings columns a bundle carries.
const PUSH_SETTINGS_FIELDS = Object.freeze([
  'device_token_id', 'enabled', 'include_preview', 'quiet_start', 'quiet_end',
  'quiet_suppresses_high', 'finished_min_runtime_ms', 'updated_at',
]);

// A raw token / session / private key is never part of this domain. The names are refused by SHAPE as
// well as by whitelist, so a future field cannot smuggle one past the whitelist by being renamed.
const FORBIDDEN_KEY_RE = /(^|_)(token|secret|password|passwd|private|privkey|step_?up)(_|$)|privateKey|private_key|stepUp|rawToken/i;

class PhoneAuthBundleError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PhoneAuthBundleError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The bundle's device rows, or a coded refusal — never a partial read. */
function _rows(value, code) {
  if (!Array.isArray(value)) throw new PhoneAuthBundleError(code);
  return value;
}

/**
 * The bundle is TYPED and CLOSED. Every row is checked against its field whitelist and every
 * key is checked against the secret/step-up shape regex, so an import can never write a column this
 * domain does not own — and a bundle that carries one is refused instead of partially applied.
 */
function assertBundle(bundle) {
  if (!isPlainObject(bundle)) throw new PhoneAuthBundleError('bundle_invalid');
  if (bundle.v !== BUNDLE_VERSION) throw new PhoneAuthBundleError('bundle_version_unsupported');
  const devices = _rows(bundle.devices, 'bundle_devices_invalid');
  const credentials = _rows(bundle.credentials, 'bundle_credentials_invalid');
  if (!isPlainObject(bundle.push)) throw new PhoneAuthBundleError('bundle_push_invalid');
  const subs = _rows(bundle.push.subs, 'bundle_push_subs_invalid');
  const settings = _rows(bundle.push.settings, 'bundle_push_settings_invalid');
  for (const row of devices) _assertRow(row, DEVICE_FIELDS, 'device');
  for (const row of credentials) _assertRow(row, CREDENTIAL_FIELDS, 'credential');
  for (const row of subs) _assertRow(row, PUSH_SUB_FIELDS, 'push_sub');
  for (const row of settings) _assertRow(row, PUSH_SETTINGS_FIELDS, 'push_settings');
  return bundle;
}

function _assertRow(row, fields, kind) {
  if (!isPlainObject(row)) throw new PhoneAuthBundleError('bundle_row_invalid', kind);
  for (const key of Object.keys(row)) {
    // The WHITELIST is the gate; the shape regex only names the reason, so a legitimately whitelisted
    // name (`token_hash`, `device_token_id`) is never mistaken for a secret.
    if (fields.includes(key)) continue;
    if (FORBIDDEN_KEY_RE.test(key)) throw new PhoneAuthBundleError('bundle_secret_field_refused', `${kind}.${key}`);
    throw new PhoneAuthBundleError('bundle_unknown_field', `${kind}.${key}`);
  }
}

function _pick(row, fields) {
  const out = {};
  for (const field of fields) {
    if (row[field] !== undefined) out[field] = row[field];
  }
  return out;
}

function _base64(buffer) {
  if (buffer === null || buffer === undefined) return '';
  if (Buffer.isBuffer(buffer)) return buffer.toString('base64');
  if (buffer instanceof Uint8Array) return Buffer.from(buffer).toString('base64');
  return Buffer.from(String(buffer), 'base64').toString('base64');
}

function _bytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(String(value || ''), 'base64');
}

/** A non-negative safe integer, or null — never NaN, never a string. */
function _int(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** The union of two nullable instants — the LATER non-null reading wins (`null` = not revoked). */
function maxInstant(a, b) {
  const left = _int(a);
  const right = _int(b);
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

/** The union of two nullable counts — the HIGHER non-null reading wins (a counter never rewinds). */
function maxCount(a, b) {
  return maxInstant(a, b) === null ? 0 : maxInstant(a, b);
}

// --- export ---------------------------------------------------------------------------------------

/**
 * `exportPhoneAuth(db)` — the whole phone-auth domain of ONE machine, in the wire shape: hashes and
 * public keys only. The schema assertion runs on the way OUT as well as on the way in, so the wire
 * format cannot drift from what `importPhoneAuth` accepts (and cannot start carrying a secret).
 */
function exportPhoneAuth(db) {
  authStore.ensureMobileAuthSchema(db);
  pushStore.ensureMobilePushSchema(db);
  const devices = db.prepare('SELECT * FROM ctm_device_tokens ORDER BY created_at ASC, id ASC').all()
    .map((row) => _pick(row, DEVICE_FIELDS));
  const credentials = db.prepare('SELECT * FROM ctm_webauthn_credentials ORDER BY created_at ASC, id ASC').all()
    .map((row) => ({ ..._pick(row, CREDENTIAL_FIELDS), public_key: _base64(row.public_key) }));
  const subs = db.prepare('SELECT * FROM ctm_push_subs ORDER BY created_at ASC, id ASC').all()
    .map((row) => _pick(row, PUSH_SUB_FIELDS));
  const settings = db.prepare('SELECT * FROM ctm_push_settings ORDER BY device_token_id ASC').all()
    .map((row) => _pick(row, PUSH_SETTINGS_FIELDS));
  return assertBundle({ v: BUNDLE_VERSION, devices, credentials, push: { subs, settings } });
}

// --- parity ---------------------------------------------------------------------------------------

/**
 * The gating FACT: how many phone-auth rows this machine holds — non-revoked device rows plus every
 * passkey credential row. The switch compares the old primary's reading with the target's
 * (lib/coordinator-switch-reconciler.js `phoneAuthProgressFor`) so it never fences while the target
 * still owes the old primary's phone sign-in. A count, never a secret.
 */
function phoneAuthParityCount(db) {
  authStore.ensureMobileAuthSchema(db);
  const devices = db.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens WHERE revoked_at IS NULL').get();
  const credentials = db.prepare('SELECT COUNT(*) AS n FROM ctm_webauthn_credentials').get();
  return Number((devices && devices.n) || 0) + Number((credentials && credentials.n) || 0);
}

// `unreadablePhoneAuth` / `phoneAuthFacts` are NOT defined here any more: they wrap a
// count this module computes, but they are pure shape normalizers with no store of their own, and
// requiring THIS module from the coordinator facts route pulled the whole replica — plus the two
// mobile stores it requires — into packages/ctm/db.js's forward closure (tools/test-reach-lint.js
// `dbForwardClosure`). They live in lib/coordinator-switch.js beside `phoneAuthBehind` (the
// gate that reads their answer) and are re-exported below, so every existing caller is unchanged.

// --- import ---------------------------------------------------------------------------------------

function _findDeviceByTokenHash(db, tokenHash) {
  return db.prepare('SELECT * FROM ctm_device_tokens WHERE token_hash = ?').get(String(tokenHash || '')) || null;
}

/**
 * `importPhoneAuth(db, bundle)` — the union, applied in ONE transaction. Returns
 * `{inserted, updated, revoked}` where `revoked` is the number of EXISTING device rows whose
 * revocation this import is what set (a revocation that arrived from the other machine), so the
 * caller can report "a revocation won" without re-reading.
 *
 * A device absent locally is inserted with the SOURCE's id and every field it carries. A device
 * already present (same `token_hash`) keeps its local id and label/scopes — the import only ever
 * RAISES: `revoked_at` to the later non-null instant, `expires_at` to the later non-null instant
 * (an unused copy on the other machine must never kill a live token; the absolute cap is still
 * applied locally by `resolveDeviceToken`).
 */
function importPhoneAuth(db, bundle) {
  assertBundle(bundle);
  authStore.ensureMobileAuthSchema(db);
  pushStore.ensureMobilePushSchema(db);
  const result = { inserted: 0, updated: 0, revoked: 0 };
  // source device id -> LOCAL device id, so a credential/push row always references the row this
  // machine actually holds (they are equal on the insert path, different when the device pre-existed).
  const deviceIdMap = new Map();

  const tx = db.transaction(() => {
    for (const incoming of bundle.devices) {
      const tokenHash = String(incoming.token_hash || '');
      if (!tokenHash || !incoming.id) continue;
      const existing = _findDeviceByTokenHash(db, tokenHash);
      if (!existing) {
        // The credential/push rows reference this id, so the SOURCE's id is kept verbatim on insert.
        db.prepare(`
          INSERT INTO ctm_device_tokens
            (id, label, token_hash, scopes, webauthn_required, created_at, claimed_at, passkey_bound_at, revoked_at, expires_at, kind, paired_via_instance_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          String(incoming.id),
          String(incoming.label || 'Phone'),
          tokenHash,
          String(incoming.scopes || '[]'),
          incoming.webauthn_required ? 1 : 0,
          _int(incoming.created_at) || 0,
          _int(incoming.claimed_at),
          _int(incoming.passkey_bound_at),
          _int(incoming.revoked_at),
          _int(incoming.expires_at),
          // An OLD bundle (no `kind`) imports as a phone row; a desktop row keeps its kind and
          // the hub it paired through.
          incoming.kind === 'desktop-browser' ? 'desktop-browser' : 'phone',
          incoming.paired_via_instance_id === undefined || incoming.paired_via_instance_id === null
            ? null
            : String(incoming.paired_via_instance_id),
        );
        deviceIdMap.set(String(incoming.id), String(incoming.id));
        result.inserted += 1;
        continue;
      }
      deviceIdMap.set(String(incoming.id), String(existing.id));
      const revokedAt = maxInstant(existing.revoked_at, incoming.revoked_at);
      const expiresAt = maxInstant(existing.expires_at, incoming.expires_at);
      const changed = String(revokedAt) !== String(existing.revoked_at) || String(expiresAt) !== String(existing.expires_at);
      if (!changed) continue;
      db.prepare('UPDATE ctm_device_tokens SET revoked_at = ?, expires_at = ? WHERE id = ?')
        .run(revokedAt, expiresAt, String(existing.id));
      result.updated += 1;
      if (!existing.revoked_at && revokedAt) result.revoked += 1;
    }

    for (const incoming of bundle.credentials) {
      const credentialId = String(incoming.credential_id || '');
      if (!credentialId) continue;
      const localDeviceId = deviceIdMap.get(String(incoming.device_token_id || ''));
      const existing = db.prepare('SELECT * FROM ctm_webauthn_credentials WHERE credential_id = ?').get(credentialId) || null;
      if (!existing) {
        // The device row must exist locally for the FK; a credential whose device was not in the
        // bundle (should not happen — the export always carries both) is skipped, never guessed.
        const ownerId = localDeviceId || String(incoming.device_token_id || '');
        if (!ownerId || !db.prepare('SELECT id FROM ctm_device_tokens WHERE id = ?').get(ownerId)) continue;
        db.prepare(`
          INSERT INTO ctm_webauthn_credentials
            (id, device_token_id, rp_id, origin, credential_id, public_key, counter, transports, created_at, last_used_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `).run(
          String(incoming.id || `cred_${credentialId}`),
          ownerId,
          String(incoming.rp_id || ''),
          String(incoming.origin || ''),
          credentialId,
          _bytes(incoming.public_key),
          maxCount(0, incoming.counter),
          JSON.stringify(Array.isArray(incoming.transports) ? incoming.transports.map(String) : []),
          _int(incoming.created_at) || 0,
        );
        result.inserted += 1;
        continue;
      }
      // A known credential keeps its local key material; only the signature COUNTER is unioned (a
      // replayed or lower assertion from the other machine must never rewind it).
      const counter = Math.max(maxCount(0, existing.counter), maxCount(0, incoming.counter));
      if (counter === maxCount(0, existing.counter)) continue;
      db.prepare('UPDATE ctm_webauthn_credentials SET counter = ? WHERE id = ?').run(counter, String(existing.id));
      result.updated += 1;
    }

    for (const incoming of bundle.push.subs) {
      const endpoint = String(incoming.endpoint || '');
      if (!endpoint) continue;
      const localDeviceId = deviceIdMap.get(String(incoming.device_token_id || ''));
      const existing = db.prepare('SELECT * FROM ctm_push_subs WHERE endpoint = ?').get(endpoint) || null;
      if (!existing) {
        const ownerId = localDeviceId || String(incoming.device_token_id || '');
        if (!ownerId || !db.prepare('SELECT id FROM ctm_device_tokens WHERE id = ?').get(ownerId)) continue;
        db.prepare(`
          INSERT INTO ctm_push_subs
            (id, device_token_id, endpoint, p256dh, auth, user_agent, created_at, last_seen_at, last_delivery,
             failure_count, last_failure, last_failure_reason, disabled_at)
          VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, NULL, '', ?)
        `).run(
          String(incoming.id || `push_${endpoint.slice(0, 24)}`),
          ownerId,
          endpoint,
          String(incoming.p256dh || ''),
          String(incoming.auth || ''),
          _int(incoming.created_at) || 0,
          _int(incoming.last_seen_at) || _int(incoming.created_at) || 0,
          _int(incoming.last_delivery),
          maxCount(0, incoming.failure_count),
          _int(incoming.disabled_at),
        );
        result.inserted += 1;
        continue;
      }
      // Union by endpoint: the LATER instant wins for both `last_seen_at` and the subscription's own
      // revocation (`disabled_at`), and the failure count rises — never falls.
      const lastSeenAt = Math.max(_int(existing.last_seen_at) || 0, _int(incoming.last_seen_at) || 0);
      const lastDelivery = maxInstant(existing.last_delivery, incoming.last_delivery);
      const disabledAt = maxInstant(existing.disabled_at, incoming.disabled_at);
      const failureCount = Math.max(maxCount(0, existing.failure_count), maxCount(0, incoming.failure_count));
      if (lastSeenAt === (_int(existing.last_seen_at) || 0)
        && String(lastDelivery) === String(existing.last_delivery)
        && String(disabledAt) === String(existing.disabled_at)
        && failureCount === maxCount(0, existing.failure_count)) {
        continue;
      }
      db.prepare(`
        UPDATE ctm_push_subs
        SET last_seen_at = ?, last_delivery = ?, disabled_at = ?, failure_count = ?
        WHERE id = ?
      `).run(lastSeenAt, lastDelivery, disabledAt, failureCount, String(existing.id));
      result.updated += 1;
    }

    for (const incoming of bundle.push.settings) {
      const localDeviceId = deviceIdMap.get(String(incoming.device_token_id || ''));
      const ownerId = localDeviceId || String(incoming.device_token_id || '');
      if (!ownerId || !db.prepare('SELECT id FROM ctm_device_tokens WHERE id = ?').get(ownerId)) continue;
      const existing = db.prepare('SELECT * FROM ctm_push_settings WHERE device_token_id = ?').get(ownerId) || null;
      // A notification preference is per-machine UI state with no other unique key: it is INSERTED
      // when the device is new here and otherwise left alone, so one machine's quiet hours never
      // silently rewrite the other's.
      if (existing) continue;
      db.prepare(`
        INSERT INTO ctm_push_settings
          (device_token_id, enabled, include_preview, quiet_start, quiet_end, quiet_suppresses_high,
           finished_min_runtime_ms, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        ownerId,
        incoming.enabled === false ? 0 : 1,
        incoming.include_preview ? 1 : 0,
        String(incoming.quiet_start || ''),
        String(incoming.quiet_end || ''),
        incoming.quiet_suppresses_high ? 1 : 0,
        _int(incoming.finished_min_runtime_ms) || Number(pushStore.DEFAULT_FINISHED_MIN_RUNTIME_MS),
        _int(incoming.updated_at) || 0,
      );
      result.inserted += 1;
    }
  });
  tx();
  return result;
}

module.exports = {
  BUNDLE_VERSION,
  DEVICE_FIELDS,
  CREDENTIAL_FIELDS,
  PUSH_SUB_FIELDS,
  PUSH_SETTINGS_FIELDS,
  PhoneAuthBundleError,
  assertBundle,
  exportPhoneAuth,
  importPhoneAuth,
  phoneAuthParityCount,
  phoneAuthFacts,
  unreadablePhoneAuth,
  maxInstant,
  maxCount,
};
