'use strict';

const crypto = require('crypto');
const os = require('os');
const { classifySqliteError } = require('./sqlite-driver'), remoteCommandStore = require('./remote-command-store');
const { listUndeliveredRetryableSubmissions: readUndeliveredRetryableSubmissions } = require('./remote-submission-retry-query');
const { listRemoteSubmissionsReadonly: readRemoteSubmissionsReadonly } = require('./remote-submission-read-query');
const supersede = require('./remote-submission-supersede');

// The ONE relay base — the self-hosted tenant origin. The rev-1
// hosted defaults (`https://relay.memda.sh` + the separate mobile host `https://m.memda.sh`)
// are dead: the mobile surface is `/m/` on THIS tenant origin, so `DEFAULT_MOBILE_URL` is
// gone and every mobile_url default is the relay URL.
//
// The default origin is PLUGIN CONFIG now, not a core constant — the open-source
// core ships no relay at all, so a build with no relay plugin reports "not configured".
// defaultRelayOrigin() reads the host at CALL time (never cached at module load), so the
// plugin that supplies the default is the one in this process.
function defaultRelayOrigin() {
  return require('@memda/shared/plugin-host').defaultManagedTunnelOrigin();
}

function nowMs() {
  return Date.now();
}

function randomId(prefix, bytes = 16) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

function safeJsonParse(raw, fallback = null) {
  try {
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function normalizeUrl(value, fallback) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fallback;
    return u.toString().replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function hostedPairingEnabled(options = {}) {
  if (options.hostedPairing != null) return !!options.hostedPairing;
  if (options.hosted_pairing != null) return !!options.hosted_pairing;
  return truthy(process.env.MEMDA_RELAY_HOSTED_PAIRING || process.env.CTM_REMOTE_HOSTED_PAIRING);
}

// Memoize the schema-ensure per db handle. `db.exec(CREATE TABLE IF NOT EXISTS…)`
// acquires the SQLite write lock, and status endpoints (e.g. /api/phone/health)
// call this on every poll. Under heavy write-lock contention (giant-session
// conversation-import holding the lock on the DB-owner thread) the fail-fast
// acquire throws SQLITE_WRITE_LOCK_BUSY — which, on an unguarded read path,
// escaped to process.on('uncaughtException') and crash-looped the server.
// Ensuring once (at low-contention startup) makes later polls pure SELECTs,
// which are not write-lock-wrapped. A reconnected handle is a distinct WeakSet
// key, so it is re-ensured automatically.
const _schemaEnsured = new WeakSet();

function ensureRemoteRelaySchema(db, options = {}) {
  if (!db) return;
  if (db.readonly) return; // A read-only handle refuses this DDL (CTM_READONLY_HANDLE); the writable owner made the schema, so a reader skips the ensure (as session-group-store does).
  if (!options.force && _schemaEnsured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ctm_remote_instances (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      relay_account_id TEXT,
      relay_url TEXT NOT NULL,
      mobile_url TEXT NOT NULL,
      public_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_connected_at INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS ctm_remote_message_idempotency (
      message_id TEXT PRIMARY KEY,
      device_id TEXT,
      message_type TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ctm_remote_audit_log (
      id TEXT PRIMARY KEY,
      account_id TEXT,
      instance_id TEXT,
      device_id TEXT,
      session_id TEXT,
      action TEXT NOT NULL,
      risk TEXT NOT NULL,
      result TEXT NOT NULL,
      metadata_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ctm_remote_submissions (
      message_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      device_id TEXT,
      message_type TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      text_preview TEXT,
      status TEXT NOT NULL,
      result_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      accepted_at INTEGER,
      expires_at INTEGER,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS ctm_remote_submission_text (
      message_id TEXT PRIMARY KEY REFERENCES ctm_remote_submissions(message_id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ctm_remote_audit_created ON ctm_remote_audit_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ctm_remote_audit_device ON ctm_remote_audit_log(device_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ctm_remote_submissions_session ON ctm_remote_submissions(session_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ctm_remote_submissions_status ON ctm_remote_submissions(status, updated_at DESC);
  `);
  _schemaEnsured.add(db);
}

function instanceFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    display_name: row.display_name,
    relay_account_id: row.relay_account_id || '',
    relay_url: row.relay_url,
    mobile_url: row.mobile_url,
    public_key: row.public_key,
    created_at: row.created_at,
    last_connected_at: row.last_connected_at || null,
    enabled: !!row.enabled,
  };
}

function defaultDisplayName() {
  const host = os.hostname();
  return host ? `${host} CTM` : 'CTM on this computer';
}

// A row whose relay/mobile URL is empty — the migrator rewrites a migrated row's
// LEGACY default origin to '', and a row created before the relay plugin was installed has
// none either — is re-seeded from the plugin's default and PERSISTED, so the next read (any
// process, plugin loaded or not) sees the same origin. Only an EMPTY column is filled; a
// custom URL is never touched, and with no default origin the row keeps its ''.
function seedEmptyRelayColumns(db, row) {
  const fallback = defaultRelayOrigin();
  if (!fallback) return row;
  const relayUrl = row.relay_url || fallback;
  const mobileUrl = row.mobile_url || fallback;
  if (relayUrl === row.relay_url && mobileUrl === row.mobile_url) return row;
  db.prepare('UPDATE ctm_remote_instances SET relay_url = ?, mobile_url = ? WHERE id = ?').run(relayUrl, mobileUrl, row.id);
  return { ...row, relay_url: relayUrl, mobile_url: mobileUrl };
}

function getOrCreateInstance(db, options = {}) {
  ensureRemoteRelaySchema(db);
  const existing = db.prepare('SELECT * FROM ctm_remote_instances ORDER BY created_at ASC LIMIT 1').get();
  if (existing) return instanceFromRow(seedEmptyRelayColumns(db, existing));

  const createdAt = nowMs();
  const publicKey = crypto.createHash('sha256')
    .update(`${createdAt}:${crypto.randomBytes(32).toString('base64url')}`)
    .digest('base64url');
  const row = {
    id: options.id || randomId('ctm'),
    display_name: String(options.displayName || options.display_name || defaultDisplayName()).trim() || defaultDisplayName(),
    relay_account_id: String(options.relayAccountId || options.relay_account_id || process.env.MEMDA_RELAY_ACCOUNT_ID || ''),
    relay_url: normalizeUrl(options.relayUrl || options.relay_url || process.env.MEMDA_RELAY_URL, defaultRelayOrigin()),
    mobile_url: normalizeUrl(options.mobileUrl || options.mobile_url || process.env.MEMDA_MOBILE_URL, defaultRelayOrigin()),
    public_key: publicKey,
    created_at: createdAt,
    last_connected_at: null,
    enabled: options.enabled === false ? 0 : 1,
  };
  db.prepare(`
    INSERT INTO ctm_remote_instances
      (id, display_name, relay_account_id, relay_url, mobile_url, public_key, created_at, last_connected_at, enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.display_name,
    row.relay_account_id,
    row.relay_url,
    row.mobile_url,
    row.public_key,
    row.created_at,
    row.last_connected_at,
    row.enabled,
  );
  return instanceFromRow(row);
}

function updateInstance(db, patch = {}) {
  ensureRemoteRelaySchema(db);
  const current = getOrCreateInstance(db);
  const next = {
    ...current,
    display_name: String(patch.displayName || patch.display_name || current.display_name).trim() || current.display_name,
    relay_account_id: String(patch.relayAccountId || patch.relay_account_id || current.relay_account_id || ''),
    relay_url: normalizeUrl(patch.relayUrl || patch.relay_url || current.relay_url, defaultRelayOrigin()),
    mobile_url: normalizeUrl(patch.mobileUrl || patch.mobile_url || current.mobile_url, defaultRelayOrigin()),
    enabled: patch.enabled == null ? current.enabled : !!patch.enabled,
  };
  db.prepare(`
    UPDATE ctm_remote_instances
    SET display_name = ?, relay_account_id = ?, relay_url = ?, mobile_url = ?, enabled = ?
    WHERE id = ?
  `).run(next.display_name, next.relay_account_id, next.relay_url, next.mobile_url, next.enabled ? 1 : 0, current.id);
  return getOrCreateInstance(db);
}

function markConnected(db, instanceId, atMs = nowMs()) {
  ensureRemoteRelaySchema(db);
  db.prepare('UPDATE ctm_remote_instances SET last_connected_at = ? WHERE id = ?').run(atMs, String(instanceId || ''));
  return db.prepare('SELECT * FROM ctm_remote_instances WHERE id = ?').get(String(instanceId || ''));
}

// No schema ensure: runs on the read-pool's read-only handle (schema is ensured at boot).
function getIdempotentResult(db, messageId) {
  const row = db.prepare('SELECT * FROM ctm_remote_message_idempotency WHERE message_id = ?').get(String(messageId || ''));
  if (!row) return null;
  return {
    message_id: row.message_id,
    device_id: row.device_id || '',
    message_type: row.message_type,
    result: safeJsonParse(row.result_json, null),
    created_at: row.created_at,
  };
}

function storeIdempotentResult(db, message, result, atMs = nowMs()) {
  ensureRemoteRelaySchema(db);
  db.prepare(`
    INSERT OR REPLACE INTO ctm_remote_message_idempotency
      (message_id, device_id, message_type, result_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    String(message.id || ''),
    String(message.device_id || message.deviceId || ''),
    String(message.type || ''),
    JSON.stringify(result || {}),
    atMs,
  );
  return result;
}

function insertAudit(db, entry = {}) {
  ensureRemoteRelaySchema(db);
  const id = entry.id || randomId('remote_audit');
  db.prepare(`
    INSERT INTO ctm_remote_audit_log
      (id, account_id, instance_id, device_id, session_id, action, risk, result, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    entry.accountId || entry.account_id || '',
    entry.instanceId || entry.instance_id || '',
    entry.deviceId || entry.device_id || '',
    entry.sessionId || entry.session_id || '',
    String(entry.action || ''),
    String(entry.risk || 'low'),
    String(entry.result || 'unknown'),
    entry.metadata ? JSON.stringify(entry.metadata) : '',
    entry.createdAt || entry.created_at || nowMs(),
  );
  return id;
}

function listAudit(db, options = {}) {
  ensureRemoteRelaySchema(db);
  const limit = Math.max(1, Math.min(500, Number(options.limit || 100)));
  const rows = db.prepare('SELECT * FROM ctm_remote_audit_log ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map((row) => ({
    ...row,
    metadata: safeJsonParse(row.metadata_json, null),
  }));
}

function submissionTextHash(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 32);
}

function remoteSubmissionConflict(existing, entry = {}) {
  if (!existing) return '';
  const sessionId = String(entry.sessionId || entry.session_id || '').trim();
  const messageType = String(entry.messageType || entry.message_type || '').trim();
  const textHash = submissionTextHash(entry.text);
  if (String(existing.session_id || '') !== sessionId) return 'session_mismatch';
  if (String(existing.message_type || '') !== messageType) return 'message_type_mismatch';
  if (String(existing.text_hash || '') !== textHash) return 'payload_mismatch';
  return '';
}

function submissionTextPreview(text, limit = 240) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, Math.max(16, Number(limit) || 240));
}

function submissionFromRow(row) {
  if (!row) return null;
  const out = {
    message_id: row.message_id,
    session_id: row.session_id,
    device_id: row.device_id || '',
    message_type: row.message_type,
    text_hash: row.text_hash,
    text_preview: row.text_preview || '',
    status: row.status,
    result: safeJsonParse(row.result_json, null),
    attempts: Number(row.attempts || 0) || 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
    accepted_at: row.accepted_at || null,
    expires_at: row.expires_at || null,
    last_error: row.last_error || '',
  };
  // text_full is only present on rows selected via a query that LEFT JOINs
  // ctm_remote_submission_text (listUndeliveredRetryableSubmissions) — every
  // other reader of this row shape simply omits the key.
  if (Object.prototype.hasOwnProperty.call(row, 'text_full')) out.text_full = row.text_full;
  return out;
}

const _upsertSubmissionTxn = new WeakMap();

function _upsertSubmissionTransaction(db) {
  let txn = _upsertSubmissionTxn.get(db);
  if (!txn) {
    const upsertSubmission = db.prepare(`
      INSERT INTO ctm_remote_submissions
        (message_id, session_id, device_id, message_type, text_hash, text_preview, status, result_json, attempts, created_at, updated_at, accepted_at, expires_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        session_id = excluded.session_id,
        device_id = excluded.device_id,
        message_type = excluded.message_type,
        text_hash = excluded.text_hash,
        text_preview = excluded.text_preview,
        status = excluded.status,
        result_json = excluded.result_json,
        attempts = excluded.attempts,
        updated_at = excluded.updated_at,
        accepted_at = COALESCE(excluded.accepted_at, ctm_remote_submissions.accepted_at),
        expires_at = excluded.expires_at,
        last_error = excluded.last_error
    `);
    const upsertText = db.prepare(`
      INSERT INTO ctm_remote_submission_text (message_id, text, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(message_id) DO NOTHING
    `);
    // The supersede rides the SAME transaction as the insert, so two copies can never both be live.
    // The responsibility (statement + reason list + the `json_valid` gate) lives in
    // lib/remote-submission-supersede.js; its reasoning is documented there.
    const supersedeOlderCopies = db.prepare(supersede.SUPERSEDE_OLDER_COPIES_SQL);
    txn = db.transaction((submissionArgs, textArgs, key) => {
      upsertSubmission.run(...submissionArgs);
      supersede.runSupersedeOlderCopies(supersedeOlderCopies, key);
      // Never rewrite text on a later status update — a re-upsert (retry,
      // attempts bump-and-resubmit) with the same messageId keeps the
      // original stored text; ON CONFLICT DO NOTHING makes that a no-op.
      if (textArgs) upsertText.run(...textArgs);
    });
    _upsertSubmissionTxn.set(db, txn);
  }
  return txn;
}

function upsertRemoteSubmission(db, entry = {}, atMs = nowMs()) {
  ensureRemoteRelaySchema(db);
  const messageId = String(entry.messageId || entry.message_id || '').trim();
  const sessionId = String(entry.sessionId || entry.session_id || '').trim();
  const messageType = String(entry.messageType || entry.message_type || '').trim();
  if (!messageId || !sessionId || !messageType) return null;
  const hasFullText = typeof entry.text === 'string';
  const text = String(entry.text || '');
  const textHash = String(entry.textHash || entry.text_hash || submissionTextHash(text));
  const textPreview = String(entry.textPreview || entry.text_preview || submissionTextPreview(text));
  const status = String(entry.status || 'received');
  const resultJson = JSON.stringify(entry.result || {});
  const attempts = Math.max(0, Number(entry.attempts || 0) || 0);
  const expiresAt = entry.expiresAt || entry.expires_at || null;
  const submissionArgs = [
    messageId,
    sessionId,
    String(entry.deviceId || entry.device_id || ''),
    messageType,
    textHash,
    textPreview,
    status,
    resultJson,
    attempts,
    entry.createdAt || entry.created_at || atMs,
    atMs,
    entry.acceptedAt || entry.accepted_at || null,
    expiresAt,
    String(entry.lastError || entry.last_error || ''),
  ];
  const textArgs = hasFullText ? [messageId, text, atMs] : null;
  _upsertSubmissionTransaction(db)(submissionArgs, textArgs, { messageId, sessionId, deviceId: submissionArgs[2], textHash, atMs });
  return getRemoteSubmission(db, messageId);
}

// The READ-ONLY half of
// getSubmissionText — NO schema ensure, safe on the read-pool's readonly handle (DDL there throws
// CTM_READONLY_HANDLE); a missing table reads as null, any other fault rethrows (fails closed).
function getSubmissionTextReadonly(db, messageId) {
  const id = String(messageId || '').trim(); if (!id) return null;
  try { return db.prepare('SELECT text FROM ctm_remote_submission_text WHERE message_id = ?').get(id)?.text ?? null; }
  catch (error) { if (/no such table/i.test(String(error && error.message))) return null; throw error; }
}
function getSubmissionText(db, messageId) { ensureRemoteRelaySchema(db); return getSubmissionTextReadonly(db, messageId); }

// Sent-class statuses: once a submission reaches one of these, the terminal
// has already received the bytes — the full text is no longer needed to
// re-drive delivery, so its text row is eligible for pruning after the
// retention window.
const SUBMISSION_SENT_STATUSES = Object.freeze([
  'accepted_by_terminal',
  'durable_user_message_seen',
  'response_started',
  'queued_by_agent',
]);

function pruneSubmissionText(db, options = {}) {
  ensureRemoteRelaySchema(db);
  const atMs = Math.max(0, Number(options.nowMs || nowMs()) || nowMs());
  const olderThanMs = Math.max(1, Number(options.olderThanMs || 7 * 24 * 3600 * 1000) || 7 * 24 * 3600 * 1000);
  const cutoff = atMs - olderThanMs;
  const placeholders = SUBMISSION_SENT_STATUSES.map(() => '?').join(',');
  const result = db.prepare(`
    DELETE FROM ctm_remote_submission_text
    WHERE message_id IN (
      SELECT message_id FROM ctm_remote_submissions
      WHERE status IN (${placeholders}) AND updated_at < ?
    )
  `).run(...SUBMISSION_SENT_STATUSES, cutoff);
  return Number(result.changes || 0) || 0;
}

function updateRemoteSubmission(db, messageId, patch = {}, atMs = nowMs()) {
  ensureRemoteRelaySchema(db);
  const id = String(messageId || '').trim();
  if (!id) return null;
  const existing = getRemoteSubmission(db, id);
  if (!existing) return null;
  // `superseded` is ABSORBING, and its rule (plus the reasoning) is the
  // `nextSubmissionWrite` responsibility in lib/remote-submission-supersede.js — split out with the
  // same behaviour.
  const next = supersede.nextSubmissionWrite(existing, patch);
  db.prepare(`
    UPDATE ctm_remote_submissions
    SET status = ?, result_json = ?, attempts = ?, updated_at = ?, accepted_at = ?, expires_at = ?, last_error = ?
    WHERE message_id = ?
  `).run(
    next.status,
    JSON.stringify(next.result || {}),
    next.attempts,
    atMs,
    next.accepted_at,
    next.expires_at,
    next.last_error,
    id,
  );
  return getRemoteSubmission(db, id);
}

function getRemoteSubmission(db, messageId) {
  ensureRemoteRelaySchema(db);
  return submissionFromRow(db.prepare('SELECT * FROM ctm_remote_submissions WHERE message_id = ?').get(String(messageId || '')));
}

// Columns named explicitly (never SELECT *) so the read stays bounded and a
// future wide/blob column can't quietly turn this into an unbounded scan.
const SUBMISSION_COLUMNS = `message_id, session_id, device_id, message_type, text_hash,
        text_preview, status, result_json, attempts, created_at, updated_at,
        accepted_at, expires_at, last_error`;

// Read-only listing: NO schema ensure, so it is safe on a readonly handle (the
// read-pool worker opens one). A caller that owns the writable handle should use
// listRemoteSubmissions, which ensures the schema first.
function listRemoteSubmissionsReadonly(db, options = {}) {
  return readRemoteSubmissionsReadonly(db, options, {
    submissionColumns: SUBMISSION_COLUMNS,
    submissionFromRow,
  });
}

function listRemoteSubmissions(db, options = {}) {
  ensureRemoteRelaySchema(db);
  return listRemoteSubmissionsReadonly(db, options);
}

// Blocked-but-retryable rows for one session, oldest first — the feed the
// queue-autosend drain walks on a ready transition. Scoped to a caller-supplied
// reason allowlist (busy-class verdicts no longer exist; the allowlist is
// ownership/deferral reasons only — session_input_in_flight, resume-blocked,
// slash_command_mid_turn — never choice/approval/session_not_live) so a
// query-level filter backs the same contract the caller enforces in code. This
// is autosend's own status='blocked' feed; the broader user-initiated re-drive
// over blocked/failed/needs_attention is a
// separate path that does not go through this query.
function listUndeliveredRetryableSubmissions(db, sessionId, options = {}) {
  return readUndeliveredRetryableSubmissions(db, sessionId, options, {
    ensureRemoteRelaySchema,
    submissionFromRow,
  });
}

// Every 'blocked' row (any reason — including choice/approval, which
// queue-autosend never auto-drives) that is still sitting there past
// `olderThanMs` at boot. No client is polling a specific messageId across a
// restart and the drain only starts once a live session's trigger fires, so
// without this a stuck row is invisible until someone happens to look.
// Boot-only helper: no sessionId scope, matches expireOrphanedSubmissions'
// shape above.
function listStaleBlockedSubmissions(db, options = {}) {
  ensureRemoteRelaySchema(db);
  const atMs = Math.max(0, Number(options.nowMs || nowMs()) || nowMs());
  const olderThanMs = Math.max(1, Number(options.olderThanMs || 30 * 60 * 1000) || 30 * 60 * 1000);
  const cutoff = atMs - olderThanMs;
  const rows = db.prepare(`
    SELECT ${SUBMISSION_COLUMNS} FROM ctm_remote_submissions
    WHERE status = 'blocked' AND created_at <= ?
    ORDER BY created_at ASC
  `).all(cutoff);
  return rows.map(submissionFromRow).filter(Boolean);
}

// Attempt-counter bump for an auto-driven blocked submission. Separate from
// updateRemoteSubmission because the drain must not touch status/result here —
// it decides the transition (deliver vs needs_attention) from the CURRENT row,
// then either the delivery path or the drain's own needs_attention branch calls
// the status-store helper; this call only records that an attempt was made.
function bumpSubmissionAttempt(db, messageId, options = {}) {
  ensureRemoteRelaySchema(db);
  const id = String(messageId || '').trim();
  if (!id) return null;
  const atMs = Math.max(0, Number(options.nowMs || nowMs()) || nowMs());
  const lastError = options.lastError != null ? String(options.lastError) : null;
  db.prepare(`
    UPDATE ctm_remote_submissions
    SET attempts = attempts + 1,
        updated_at = ?,
        last_error = COALESCE(?, last_error)
    WHERE message_id = ?
  `).run(atMs, lastError, id);
  return getRemoteSubmission(db, id);
}

function expireOrphanedSubmissions(db, options = {}) {
  ensureRemoteRelaySchema(db);
  const atMs = Math.max(0, Number(options.nowMs || nowMs()) || nowMs());
  const olderThanMs = Math.max(1, Number(options.olderThanMs || 45_000) || 45_000);
  const cutoff = atMs - olderThanMs;
  const expire = db.transaction(() => {
    const candidates = db.prepare(`
      SELECT message_id FROM ctm_remote_submissions
      WHERE status IN ('received', 'typed_to_pty', 'enter_sent', 'observing')
        AND updated_at <= ?
      ORDER BY updated_at ASC, message_id ASC
    `).all(cutoff);
    if (!candidates.length) return [];
    // MERGE the reason into the
    // existing result_json — never replace it. A status transition must not drop
    // `source` (the relay's own automated-source stamp), which the boot sweep in
    // server/init/07.js re-reads as `row.result?.source`. json_set on the raw object
    // keeps every other key; a NULL or non-JSON payload starts from '{}'.
    const update = db.prepare(`
      UPDATE ctm_remote_submissions
      SET status = 'needs_attention',
          result_json = json_set(CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END, '$.reason', 'orphaned_restart'),
          updated_at = ?,
          last_error = 'orphaned_restart'
      WHERE message_id = ?
        AND status IN ('received', 'typed_to_pty', 'enter_sent', 'observing')
        AND updated_at <= ?
    `);
    const expired = [];
    for (const candidate of candidates) {
      const result = update.run(
        atMs,
        candidate.message_id,
        cutoff,
      );
      if (Number(result.changes || 0) > 0) {
        expired.push(getRemoteSubmission(db, candidate.message_id));
      }
    }
    return expired.filter(Boolean);
  });
  return expire();
}

// Fail-open snapshot returned when the DB write lock is briefly contended during
// the one-time schema-ensure / instance-create. Shape matches buildRemoteStatus so
// callers (_remoteRelayStatusPayload, _remoteHostedPairingReady) never see undefined.
function degradedRemoteStatus(reason) {
  // The escape hatch's URL fields carry the same ''-or-plugin-default value the healthy path
  // computes, never null: a core build without the relay plugin reports '' here too.
  const origin = defaultRelayOrigin();
  return {
    ok: true,
    degraded: true,
    degraded_reason: reason || 'status_unavailable',
    mode: 'memda_relay',
    recommended: true,
    configured: false,
    connected: false,
    instance: null,
    relay: {
      url: origin,
      mobile_url: origin,
      connected: false,
      status: 'unavailable',
      outbound_only: true,
    },
    pairing: {
      hosted_pairing: false,
      hosted_pairing_ready: false,
      relay_url: origin,
      mobile_url: origin,
    },
    production_ready: false,
    capabilities: {
      local_pairing: true,
      hosted_pairing: false,
      typed_messages: true,
      generic_proxy: false,
      high_risk_remote_actions: false,
    },
  };
}

function buildRemoteStatus(db, options = {}) {
  // A status read must never crash the process because the write lock was briefly
  // busy (the first schema-ensure / instance-create can still hit the lock before
  // it is memoized). Fail open with a degraded snapshot; re-throw anything else.
  try {
    return _buildRemoteStatus(db, options);
  } catch (err) {
    if (classifySqliteError(err) === 'sqlite_busy') return degradedRemoteStatus('db_write_lock_busy');
    throw err;
  }
}

function _buildRemoteStatus(db, options = {}) {
  const fallbackOrigin = defaultRelayOrigin();
  const instance = getOrCreateInstance(db, options.instance || {});
  const relayUrl = normalizeUrl(options.relayUrl || instance.relay_url, fallbackOrigin);
  const mobileUrl = normalizeUrl(options.mobileUrl || instance.mobile_url, fallbackOrigin);
  const relayAccountId = String(options.relayAccountId || options.relay_account_id || instance.relay_account_id || process.env.MEMDA_RELAY_ACCOUNT_ID || '');
  const connected = !!(options.connected || truthy(process.env.MEMDA_RELAY_CONNECTED));
  const hostedPairing = hostedPairingEnabled(options);
  const configured = !!(instance.enabled && relayUrl && mobileUrl);
  const hostedPairingReady = !!(configured && connected && hostedPairing);
  return {
    ok: true,
    mode: 'memda_relay',
    recommended: true,
    configured,
    connected,
    production_ready: hostedPairingReady,
    instance: {
      ...instance,
      relay_account_id: relayAccountId,
      relay_url: relayUrl,
      mobile_url: mobileUrl,
    },
    relay: {
      url: relayUrl,
      mobile_url: mobileUrl,
      connected,
      status: connected ? 'connected' : (configured ? 'local_ready' : 'unavailable'),
      outbound_only: true,
    },
    pairing: {
      hosted_pairing: hostedPairing,
      hosted_pairing_ready: hostedPairingReady,
      relay_url: relayUrl,
      mobile_url: mobileUrl,
      account_id: relayAccountId,
    },
    capabilities: {
      local_pairing: true,
      hosted_pairing: hostedPairingReady,
      typed_messages: true,
      generic_proxy: false,
      high_risk_remote_actions: false,
    },
  };
}

module.exports = {
  buildRemoteStatus, bumpSubmissionAttempt, completeRemoteCommand: remoteCommandStore.completeRemoteCommand,
  ensureRemoteRelaySchema,
  expireOrphanedSubmissions,
  getIdempotentResult,
  getOrCreateInstance,
  getRemoteCommandReceipt: remoteCommandStore.getRemoteCommandReceipt, getRemoteSubmission,
  getSubmissionText,
  getSubmissionTextReadonly,
  insertAudit,
  listAudit,
  listRemoteSubmissions,
  listRemoteSubmissionsReadonly,
  listStaleBlockedSubmissions,
  listUndeliveredRetryableSubmissions,
  markConnected, markRemoteCommandUnknown: remoteCommandStore.markRemoteCommandUnknown,
  pruneSubmissionText,
  randomId, reserveRemoteCommand: remoteCommandStore.reserveRemoteCommand,
  remoteSubmissionConflict,
  submissionFromRow,
  storeIdempotentResult, SUBMISSION_SENT_STATUSES,
  // The supersede responsibility now lives in lib/remote-submission-supersede.js; re-exported
  // here because callers (and tests) have always read it from this store.
  SUPERSEDABLE_BLOCKED_REASONS: supersede.SUPERSEDABLE_BLOCKED_REASONS,
  isSupersededRow: supersede.isSupersededRow,
  submissionTextHash,
  submissionTextPreview,
  updateInstance,
  updateRemoteSubmission,
  upsertRemoteSubmission,
};
