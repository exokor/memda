'use strict';

// The device-token layer of the mobile auth store, hand-split out of lib/mobile-auth-store.js: the
// schema ensure, the device / claim / credential row shapes with their pure scope, label and
// device-profile helpers, and the device-token read / update / revoke APIs with their TTL and
// sliding-renewal policy. lib/mobile-auth-store.js requires it back and re-exports every moved name,
// so no caller and no runner registration changed.

const crypto = require('crypto');
const { ALL_SCOPES } = require('./auth-rules');

// Machine-to-machine capabilities are never carried by a device token. `sync` reaches
// /api/sync/* and `peer-control` reaches the peer-control rows; both are minted only on the pool
// bearer, so a device/browser token must never acquire them — not even through the `admin`
// expansion. Excluded at write (normalizeScopes) and dropped again at resolve (deviceScopeSet),
// so a stored row that already holds one (admin rows written before this fix) loses it too; no
// DB migration is needed.
const MACHINE_ONLY_SCOPES = Object.freeze(['sync', 'peer-control']);

// Device tokens expire after this much INACTIVITY (a sliding window refreshed on
// each use) and are hard-capped at DEVICE_TOKEN_ABSOLUTE_MAX_MS from issuance.
// A copied-but-unused token dies within the idle window; an actively used token
// is still bounded by the absolute cap, after which the device must re-pair.
// (Previously a flat 365 days from issuance with no renewal, so a leaked
// read-scope cookie was good for a year.)
const DEFAULT_DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEVICE_TOKEN_ABSOLUTE_MAX_MS = 90 * 24 * 60 * 60 * 1000;
const RECENT_DEVICE_USE_MS = 2 * 60 * 1000;
function nowMs() {
  return Date.now();
}

function _envDaysMs(name, fallbackMs) {
  const days = Number(process.env[name]);
  return Number.isFinite(days) && days > 0 ? days * 24 * 60 * 60 * 1000 : fallbackMs;
}

// Both token windows are env-configurable (in DAYS). The absolute cap can never
// be shorter than the idle window.
function deviceTokenTtlMs() {
  return _envDaysMs('CTM_DEVICE_TOKEN_TTL_DAYS', DEFAULT_DEVICE_TOKEN_TTL_MS);
}

function deviceTokenAbsoluteMaxMs() {
  return Math.max(deviceTokenTtlMs(), _envDaysMs('CTM_DEVICE_TOKEN_MAX_DAYS', DEVICE_TOKEN_ABSOLUTE_MAX_MS));
}

function randomId(prefix, bytes = 16) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

function hashValue(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function normalizeScopes(scopes) {
  const out = [];
  const seen = new Set();
  const raw = Array.isArray(scopes) ? scopes : String(scopes || '').split(',');
  for (const item of raw) {
    const scope = String(item || '').trim();
    if (!ALL_SCOPES.includes(scope) || seen.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  if (seen.has('admin')) {
    for (const scope of ALL_SCOPES) {
      if (seen.has(scope) || MACHINE_ONLY_SCOPES.includes(scope)) continue;
      out.push(scope);
    }
  }
  return out.length ? out : ['read', 'respond'];
}

// The scope set a stored device row RESOLVES to. Unlike normalizeScopes this drops the
// machine-only scopes even when the stored row names them explicitly, so a pre-fix admin row
// (which already holds `sync`) can never reach /api/sync/* through a device token.
function deviceScopeSet(raw) {
  const out = new Set();
  for (const scope of parseScopes(raw)) {
    if (MACHINE_ONLY_SCOPES.includes(scope)) continue;
    out.add(scope);
  }
  return out;
}

function parseScopes(raw) {
  try {
    const parsed = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
    return normalizeScopes(parsed);
  } catch {
    return normalizeScopes(raw);
  }
}

function scopeSet(raw) {
  return new Set(parseScopes(raw));
}

function normalizeDeviceLabel(label) {
  const clean = String(label || '').trim().replace(/\s+/g, ' ');
  return clean ? clean.slice(0, 120) : 'Phone';
}

function deviceHintFromUserAgent(userAgent) {
  const ua = String(userAgent || '');
  let platform = '';
  if (/iPhone/i.test(ua)) platform = 'iPhone';
  else if (/iPad/i.test(ua)) platform = 'iPad';
  else if (/Android/i.test(ua)) platform = 'Android';
  else if (/Macintosh|Mac OS X/i.test(ua)) platform = 'Mac';
  else if (/Windows/i.test(ua)) platform = 'Windows';
  else if (/Linux/i.test(ua)) platform = 'Linux';
  let browser = '';
  if (/CriOS|Chrome/i.test(ua) && !/Edg/i.test(ua)) browser = 'Chrome';
  else if (/FxiOS|Firefox/i.test(ua)) browser = 'Firefox';
  else if (/EdgiOS|Edg\//i.test(ua)) browser = 'Edge';
  else if (/Safari/i.test(ua)) browser = 'Safari';
  return [platform, browser].filter(Boolean).join(' ');
}

function deviceProfileKey(device) {
  const label = normalizeDeviceLabel(device?.label || '').toLowerCase();
  const hint = deviceHintFromUserAgent(device?.last_used_ua || '').toLowerCase() || 'unknown';
  return `${label}|${hint}`;
}

function deviceProfileMatches(device, label, userAgent) {
  const deviceLabel = normalizeDeviceLabel(device?.label || '').toLowerCase();
  const targetLabel = normalizeDeviceLabel(label || '').toLowerCase();
  if (!deviceLabel || deviceLabel !== targetLabel) return false;
  const deviceHint = deviceHintFromUserAgent(device?.last_used_ua || '').toLowerCase();
  const targetHint = deviceHintFromUserAgent(userAgent || '').toLowerCase();
  if (!deviceHint || !targetHint) return true;
  return deviceHint === targetHint;
}

function authorizationStatus(device, atMs = nowMs()) {
  if (device.revoked_at) return 'revoked';
  if (device.expires_at && device.expires_at <= atMs) return 'expired';
  return 'authorized';
}

function connectionStatus(device, connectedSet, atMs = nowMs()) {
  const auth = authorizationStatus(device, atMs);
  if (auth !== 'authorized') return auth;
  if (connectedSet.has(String(device.id || ''))) return 'connected';
  if (device.last_used_at && atMs - Number(device.last_used_at) <= RECENT_DEVICE_USE_MS) return 'recent';
  return 'offline';
}

// Per-db-handle guard: the schema DDL (all CREATE … IF NOT EXISTS, idempotent) only needs
// to run once per process per connection. Re-running it on every call is what put every
// device-token validation through `db.exec` → the write lock, so a busy lock fail-fast threw
// out of the read path as `device_token_lookup_failed`. Keyed on the handle so a reinit
// (fresh db object) re-ensures automatically.
const _schemaEnsured = new WeakSet();

function ensureMobileAuthSchema(db) {
  if (_schemaEnsured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ctm_device_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL,
      webauthn_required INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      passkey_bound_at INTEGER,
      last_used_at INTEGER,
      last_used_ip TEXT,
      last_used_ua TEXT,
      revoked_at INTEGER,
      expires_at INTEGER,
      -- 'phone' for a paired phone's
      -- token (the default, so every existing row reads as a phone), 'desktop-browser' for the
      -- HttpOnly-cookie owner credential a desktop browser is issued through the pairing flow. A
      -- desktop row may never pass as a phone: resolveDeviceToken refuses it.
      kind TEXT NOT NULL DEFAULT 'phone',
      -- Set for a desktop-browser row: the instance id of the machine the browser is paired through
      -- (the hub that relayed the pairing). The box admits the token only inside that hub's signed
      -- forward; it is '' for phones.
      paired_via_instance_id TEXT
    );

    CREATE TABLE IF NOT EXISTS ctm_device_claims (
      id TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      claimed_at INTEGER,
      canceled_at INTEGER,
      device_token_id TEXT REFERENCES ctm_device_tokens(id),
      created_by TEXT NOT NULL DEFAULT 'loopback'
    );

    CREATE TABLE IF NOT EXISTS ctm_pairing_requests (
      id TEXT PRIMARY KEY,
      request_secret_hash TEXT NOT NULL UNIQUE,
      code TEXT NOT NULL,
      label TEXT NOT NULL,
      scopes TEXT NOT NULL,
      origin TEXT NOT NULL,
      remote_ip TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      approved_at INTEGER,
      rejected_at INTEGER,
      claim_id TEXT REFERENCES ctm_device_claims(id),
      created_by TEXT NOT NULL DEFAULT 'phone',
      decision_by TEXT
    );

    -- A desktop-browser
    -- pairing request. It is a SEPARATE table from ctm_pairing_requests on purpose — the phone
    -- pairing queue's existing readers (GET /api/auth/pairing-requests, the push outbox, phone-access)
    -- must never list a desktop request, so nothing about their snapshots changes. The row lives on the
    -- COORDINATOR; a page's machine relays create/poll over the signed peer link.
    CREATE TABLE IF NOT EXISTS ctm_desktop_pairings (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      poll_secret_hash TEXT NOT NULL UNIQUE,
      machine_label TEXT NOT NULL,
      user_agent TEXT,
      paired_via_instance_id TEXT,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      approved_at INTEGER,
      denied_at INTEGER,
      -- The minted device row's id (kind 'desktop-browser'), set at approval.
      token_id TEXT,
      -- The raw token, held ONLY until the first successful poll returns it, then cleared. It is never
      -- exported (DEVICE_FIELDS has no such column) and never re-answered.
      token_secret TEXT,
      first_polled_at INTEGER,
      -- The base64 SPKI P-256 key the page machine offered at
      -- create, set only when it parsed (may be NULL). When the owner approves this row on the phone,
      -- the same store write enrols it in ctm_presence_keys for paired_via_instance_id.
      presence_public_key TEXT,
      -- 'phone' | 'owner-session' | 'presence' — which proof settled the row.
      approved_via TEXT
    );

    -- The Secure Enclave presence keys enrolled for a
    -- machine. A key approves for exactly one instance_id; at most one key is active per instance (a
    -- new enrolment revokes the old). Enrolment happens ONLY through an isOwnerProvenCaller approval;
    -- there is no trust on first use and no loopback enrolment.
    CREATE TABLE IF NOT EXISTS ctm_presence_keys (
      key_id TEXT PRIMARY KEY,                 -- hex sha256(spki)[0..32]
      instance_id TEXT NOT NULL,               -- the paired_via instance this key approves for
      public_key TEXT NOT NULL,                -- base64 SPKI P-256
      enrolled_at INTEGER NOT NULL,
      enrolled_via_pairing_id TEXT NOT NULL,
      enrolled_by TEXT NOT NULL,               -- 'phone:<device id>' | 'owner-session'
      revoked_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS ctm_webauthn_credentials (
      id TEXT PRIMARY KEY,
      device_token_id TEXT NOT NULL REFERENCES ctm_device_tokens(id) ON DELETE CASCADE,
      rp_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      credential_id TEXT NOT NULL UNIQUE,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS ctm_webauthn_challenges (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      device_token_id TEXT,
      claim_id TEXT,
      challenge TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS ctm_step_up_sessions (
      id_hash TEXT PRIMARY KEY,
      device_token_id TEXT NOT NULL REFERENCES ctm_device_tokens(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_for_audit_id TEXT
    );

    CREATE TABLE IF NOT EXISTS ctm_auth_audit (
      id TEXT PRIMARY KEY,
      device_token_id TEXT,
      action TEXT NOT NULL,
      route TEXT,
      ws_type TEXT,
      scope TEXT,
      decision TEXT NOT NULL,
      code TEXT,
      remote_ip TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL,
      details TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ctm_device_tokens_hash ON ctm_device_tokens(token_hash);
    CREATE INDEX IF NOT EXISTS idx_ctm_device_claims_secret ON ctm_device_claims(secret_hash);
    CREATE INDEX IF NOT EXISTS idx_ctm_pairing_requests_created ON ctm_pairing_requests(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ctm_pairing_requests_pending ON ctm_pairing_requests(expires_at, approved_at, rejected_at);
    CREATE INDEX IF NOT EXISTS idx_ctm_desktop_pairings_pending ON ctm_desktop_pairings(expires_at, approved_at, denied_at);
    CREATE INDEX IF NOT EXISTS idx_ctm_presence_keys_instance ON ctm_presence_keys(instance_id, revoked_at);
    CREATE INDEX IF NOT EXISTS idx_ctm_webauthn_device ON ctm_webauthn_credentials(device_token_id);
    CREATE INDEX IF NOT EXISTS idx_ctm_webauthn_challenge_lookup ON ctm_webauthn_challenges(kind, device_token_id, claim_id);
    CREATE INDEX IF NOT EXISTS idx_ctm_step_up_device ON ctm_step_up_sessions(device_token_id);
    CREATE INDEX IF NOT EXISTS idx_ctm_auth_audit_created ON ctm_auth_audit(created_at DESC);
  `);

  const claimColumns = new Set(db.prepare('PRAGMA table_info(ctm_device_claims)').all().map((row) => row.name));
  if (!claimColumns.has('origin')) {
    db.prepare("ALTER TABLE ctm_device_claims ADD COLUMN origin TEXT NOT NULL DEFAULT ''").run();
  }
  // A database written before the desktop-browser credential gains the two columns by
  // the same ensure-only ALTER pattern as ctm_device_claims.origin above (the CREATE TABLE above is
  // already the right shape for a fresh database). `kind` defaults to 'phone', so every existing row
  // imports/read as a phone and no phone path changes.
  const deviceColumns = new Set(db.prepare('PRAGMA table_info(ctm_device_tokens)').all().map((row) => row.name));
  if (!deviceColumns.has('kind')) {
    db.prepare("ALTER TABLE ctm_device_tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'phone'").run();
  }
  if (!deviceColumns.has('paired_via_instance_id')) {
    db.prepare('ALTER TABLE ctm_device_tokens ADD COLUMN paired_via_instance_id TEXT').run();
  }
  // The desktop PAIRING table gains the presence key offered
  // at create and the proof that settled it — the same ensure-only ALTER pattern as the columns above
  // (the CREATE TABLE above already carries them for a fresh database; a database written before this
  // change gets them here). Only reached after the table exists (it is created above).
  const desktopPairingColumns = new Set(db.prepare('PRAGMA table_info(ctm_desktop_pairings)').all().map((row) => row.name));
  if (!desktopPairingColumns.has('presence_public_key')) {
    db.prepare('ALTER TABLE ctm_desktop_pairings ADD COLUMN presence_public_key TEXT').run();
  }
  if (!desktopPairingColumns.has('approved_via')) {
    db.prepare('ALTER TABLE ctm_desktop_pairings ADD COLUMN approved_via TEXT').run();
  }
  // Mark ensured only after the DDL + migration succeed — if a busy write lock throws above,
  // we leave the handle unmarked so the next call retries instead of skipping a real migration.
  _schemaEnsured.add(db);
}

function deviceFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    scopes: parseScopes(row.scopes),
    webauthn_required: !!row.webauthn_required,
    created_at: row.created_at,
    claimed_at: row.claimed_at || null,
    passkey_bound_at: row.passkey_bound_at || null,
    last_used_at: row.last_used_at || null,
    last_used_ip: row.last_used_ip || '',
    last_used_ua: row.last_used_ua || '',
    revoked_at: row.revoked_at || null,
    expires_at: row.expires_at || null,
    // A row read before the ALTER (or a row supplied by a caller/test) that names no
    // `kind` reads as a phone, never as a desktop credential.
    kind: row.kind === 'desktop-browser' ? 'desktop-browser' : 'phone',
    paired_via_instance_id: row.paired_via_instance_id || null,
  };
}

function claimFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    scopes: parseScopes(row.scopes),
    origin: row.origin || '',
    created_at: row.created_at,
    expires_at: row.expires_at,
    claimed_at: row.claimed_at || null,
    canceled_at: row.canceled_at || null,
    device_token_id: row.device_token_id || null,
  };
}

function pairingRequestStatus(row, atMs = nowMs()) {
  if (!row) return 'not_found';
  if (row.rejected_at) return 'rejected';
  if (row.expires_at <= atMs) return 'expired';
  if (row.approved_at) return 'approved';
  return 'pending';
}

function pairingRequestFromRow(row, atMs = nowMs()) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    scopes: parseScopes(row.scopes),
    origin: row.origin,
    remote_ip: row.remote_ip || '',
    user_agent: row.user_agent || '',
    device_hint: deviceHintFromUserAgent(row.user_agent || ''),
    created_at: row.created_at,
    expires_at: row.expires_at,
    approved_at: row.approved_at || null,
    rejected_at: row.rejected_at || null,
    claim_id: row.claim_id || null,
    created_by: row.created_by || 'phone',
    decision_by: row.decision_by || '',
    status: pairingRequestStatus(row, atMs),
  };
}

function credentialFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    device_token_id: row.device_token_id,
    rp_id: row.rp_id,
    origin: row.origin,
    credential_id: row.credential_id,
    public_key: row.public_key,
    counter: Number(row.counter || 0),
    transports: parseTransports(row.transports),
    created_at: row.created_at,
    last_used_at: row.last_used_at || null,
  };
}

function getDeviceToken(db, deviceId) {
  ensureMobileAuthSchema(db);
  return deviceFromRow(db.prepare('SELECT * FROM ctm_device_tokens WHERE id = ?').get(String(deviceId || '')));
}

function listDeviceTokens(db) {
  ensureMobileAuthSchema(db);
  return db.prepare('SELECT * FROM ctm_device_tokens ORDER BY created_at DESC').all().map(deviceFromRow);
}

function listDeviceTokenDetails(db, options = {}) {
  ensureMobileAuthSchema(db);
  const atMs = Number(options.nowMs || nowMs());
  const connectedSet = new Set((options.connectedDeviceIds || []).map(String).filter(Boolean));
  const devices = listDeviceTokens(db);
  const credentials = db.prepare('SELECT * FROM ctm_webauthn_credentials ORDER BY created_at DESC').all();
  const credentialsByDevice = new Map();
  for (const credentialRow of credentials) {
    const deviceId = String(credentialRow.device_token_id || '');
    if (!credentialsByDevice.has(deviceId)) credentialsByDevice.set(deviceId, []);
    credentialsByDevice.get(deviceId).push(credentialFromRow(credentialRow));
  }

  const decorated = devices.map((device) => {
    const credentialsForDevice = credentialsByDevice.get(device.id) || [];
    const auth = authorizationStatus(device, atMs);
    const conn = connectionStatus(device, connectedSet, atMs);
    const groupKey = deviceProfileKey(device);
    return {
      ...device,
      authorization_status: auth,
      connection_status: conn,
      connected_now: conn === 'connected',
      recently_used: conn === 'recent',
      device_hint: deviceHintFromUserAgent(device.last_used_ua),
      credential_count: credentialsForDevice.length,
      credential_origins: Array.from(new Set(credentialsForDevice.map((credential) => credential.origin).filter(Boolean))),
      duplicate_group_id: `grp_${hashValue(groupKey).slice(0, 12)}`,
      duplicate_count: 1,
      duplicate_of: null,
      superseded_by: null,
    };
  });

  const byGroup = new Map();
  for (const device of decorated) {
    if (!byGroup.has(device.duplicate_group_id)) byGroup.set(device.duplicate_group_id, []);
    byGroup.get(device.duplicate_group_id).push(device);
  }
  const score = (device) => [
    device.authorization_status === 'authorized' ? 1 : 0,
    device.connected_now ? 1 : 0,
    Number(device.last_used_at || 0),
    Number(device.created_at || 0),
  ];
  for (const group of byGroup.values()) {
    if (group.length <= 1) continue;
    const primary = group.slice().sort((a, b) => {
      const as = score(a);
      const bs = score(b);
      for (let i = 0; i < as.length; i++) {
        if (bs[i] !== as[i]) return bs[i] - as[i];
      }
      return String(b.id).localeCompare(String(a.id));
    })[0];
    for (const device of group) {
      device.duplicate_count = group.length;
      if (device.id !== primary.id) {
        device.duplicate_of = primary.id;
        device.superseded_by = primary.id;
      }
    }
  }
  return decorated;
}

function updateDeviceToken(db, deviceId, patch = {}) {
  ensureMobileAuthSchema(db);
  const id = String(deviceId || '');
  const row = db.prepare('SELECT * FROM ctm_device_tokens WHERE id = ?').get(id);
  if (!row) throw new Error('device_not_found');
  if (row.revoked_at) throw new Error('device_revoked');
  const nextLabel = Object.prototype.hasOwnProperty.call(patch, 'label')
    ? normalizeDeviceLabel(patch.label)
    : row.label;
  const nextScopes = Object.prototype.hasOwnProperty.call(patch, 'scopes')
    ? normalizeScopes(patch.scopes)
    : parseScopes(row.scopes);
  db.prepare('UPDATE ctm_device_tokens SET label = ?, scopes = ? WHERE id = ?')
    .run(nextLabel, JSON.stringify(nextScopes), id);
  insertAudit(db, {
    deviceTokenId: id,
    action: 'device_update',
    decision: 'allow',
    details: { labelChanged: nextLabel !== row.label, scopesChanged: JSON.stringify(nextScopes) !== row.scopes },
  });
  return getDeviceToken(db, id);
}

function revokeDeviceToken(db, deviceId) {
  ensureMobileAuthSchema(db);
  const at = nowMs();
  const id = String(deviceId || '');
  const result = db.prepare(`
    UPDATE ctm_device_tokens
    SET revoked_at = COALESCE(revoked_at, ?)
    WHERE id = ?
  `).run(at, id);
  db.prepare('DELETE FROM ctm_step_up_sessions WHERE device_token_id = ?').run(id);
  insertAudit(db, { deviceTokenId: id, action: 'device_revoke', decision: 'allow' });
  return result;
}

function revokeDuplicateDeviceTokens(db, keepDeviceId, options = {}) {
  ensureMobileAuthSchema(db);
  const keepId = String(keepDeviceId || '');
  const devices = listDeviceTokenDetails(db, { nowMs: options.nowMs });
  const keep = devices.find((device) => device.id === keepId);
  if (!keep) throw new Error('device_not_found');
  const candidates = devices.filter((device) =>
    device.id !== keepId &&
    device.duplicate_group_id &&
    device.duplicate_group_id === keep.duplicate_group_id &&
    authorizationStatus(device, Number(options.nowMs || nowMs())) === 'authorized'
  );
  if (!candidates.length) return { count: 0, deviceIds: [] };
  const at = nowMs();
  const action = options.action || 'device_revoke_duplicate';
  const reason = options.reason || 'manual_keep_newest';
  const tx = db.transaction(() => {
    for (const device of candidates) {
      db.prepare(`
        UPDATE ctm_device_tokens
        SET revoked_at = COALESCE(revoked_at, ?)
        WHERE id = ?
      `).run(at, device.id);
      db.prepare('DELETE FROM ctm_step_up_sessions WHERE device_token_id = ?').run(device.id);
      insertAudit(db, {
        deviceTokenId: device.id,
        action,
        decision: 'allow',
        details: { keepDeviceId: keepId, reason },
      });
    }
  });
  tx();
  return { count: candidates.length, deviceIds: candidates.map((device) => device.id) };
}

function revokeAllDeviceTokens(db) {
  ensureMobileAuthSchema(db);
  const at = nowMs();
  const rows = db.prepare('SELECT id FROM ctm_device_tokens WHERE revoked_at IS NULL').all();
  const tx = db.transaction(() => {
    for (const row of rows) {
      db.prepare(`
        UPDATE ctm_device_tokens
        SET revoked_at = COALESCE(revoked_at, ?)
        WHERE id = ?
      `).run(at, row.id);
      db.prepare('DELETE FROM ctm_step_up_sessions WHERE device_token_id = ?').run(row.id);
      insertAudit(db, { deviceTokenId: row.id, action: 'device_revoke_all', decision: 'allow' });
    }
  });
  tx();
  return { count: rows.length, deviceIds: rows.map((row) => row.id) };
}

function parseTransports(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function insertAudit(db, entry = {}) {
  ensureMobileAuthSchema(db);
  const id = entry.id || randomId('audit');
  db.prepare(`
    INSERT INTO ctm_auth_audit
      (id, device_token_id, action, route, ws_type, scope, decision, code, remote_ip, user_agent, created_at, details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    entry.deviceTokenId || null,
    String(entry.action || 'auth'),
    entry.route || '',
    entry.wsType || '',
    entry.scope || '',
    String(entry.decision || 'deny'),
    entry.code || '',
    entry.remoteIp || '',
    entry.userAgent || '',
    entry.createdAt || nowMs(),
    entry.details ? JSON.stringify(entry.details) : '',
  );
  return id;
}


module.exports = {
  DEFAULT_DEVICE_TOKEN_TTL_MS,
  DEVICE_TOKEN_ABSOLUTE_MAX_MS,
  RECENT_DEVICE_USE_MS,
  nowMs,
  _envDaysMs,
  deviceTokenTtlMs,
  deviceTokenAbsoluteMaxMs,
  randomId,
  hashValue,
  MACHINE_ONLY_SCOPES,
  normalizeScopes,
  parseScopes,
  scopeSet,
  deviceScopeSet,
  normalizeDeviceLabel,
  deviceHintFromUserAgent,
  deviceProfileKey,
  deviceProfileMatches,
  authorizationStatus,
  connectionStatus,
  _schemaEnsured,
  ensureMobileAuthSchema,
  deviceFromRow,
  claimFromRow,
  pairingRequestStatus,
  pairingRequestFromRow,
  credentialFromRow,
  getDeviceToken,
  listDeviceTokens,
  listDeviceTokenDetails,
  updateDeviceToken,
  revokeDeviceToken,
  revokeDuplicateDeviceTokens,
  revokeAllDeviceTokens,
  parseTransports,
  insertAudit,
};
