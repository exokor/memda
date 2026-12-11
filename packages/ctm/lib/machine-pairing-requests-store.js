'use strict';

// The COORDINATOR-side store for a reverse join — the durable, single-use, ten-minute request an
// outbound-only box M creates against C, the owner decision on C, and the ONE poll that yields the
// pool grant.
//
// The shape is copied from the phone lane (lib/mobile-auth-store.js `createPairingRequest` /
// `approvePairingRequest` / `rejectPairingRequest` / `verifyPairingRequestSecret`) — create → owner
// approve → single-use yield, with expiry and a source-keyed rate limit — NOT its device-token output.
// What is genuinely different here: the yield is a pool grant and the request carries the
// requester's member key, so approving registers a MACHINE in the roster rather than minting a device
// token.
//
// SECRET DISCIPLINE. The 32-byte poll secret exists in exactly two places: the create response body
// (the one wire form, handed to the caller that will poll) and the `secret_hash` column (sha256). It
// is never logged. Every compare is constant-time over equal-length digests.
//
// LEAF-NESS. This module requires only node built-ins, so no lib/** dependency cycle is introduced;
// `db` arrives through `deps` — never a top-level require — so a bare harness stays loadable.

const crypto = require('node:crypto');

const DEFAULT_REQUEST_TTL_MS = 10 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_PER_WINDOW = 5;
const NAME_MAX = 80;
const INSTANCE_ID_MAX = 160;
const MEMBER_KEY_MAX = 4096;
const COMPARE_RE = /^\d{6}$/;
// base64 SPKI: standard or url alphabet, optional padding, no whitespace. The key is opaque here —
// lib/peer-identity.js owns what a key MEANS; this store only bounds the string.
const MEMBER_KEY_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

function nowMs() {
  return Date.now();
}

/** sha256 of a value, lowercase hex. The ONE digest spelling both sides of a compare use. */
function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex');
}

/** Constant-time digest compare. A length mismatch is simply "no match", never a throw. */
function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a == null ? '' : a), 'utf8');
  const right = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function randomId(prefix, bytes = 16) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

/** The 6-digit compare code M sends (it generates one per request); C only ever stores the digits. */
function isValidCompare(value) {
  return typeof value === 'string' && COMPARE_RE.test(value);
}

/** The 32 random bytes of the poll secret, base64url so the caller can carry it in a JSON body. */
function newSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * The public key fingerprint the owner card prints: the first 8 hex of sha256(member key). The key
 * itself is never echoed on the card, and this is a hash of a PUBLIC value — no secret.
 */
function memberKeyFingerprint(memberKey) {
  return sha256Hex(memberKey).slice(0, 8);
}

/**
 * Validate a create body. Every field is bounded on its ORIGINAL value; nothing is coerced into a
 * different identity. Returns the normalized input or an `{ error }` naming the offending field.
 */
function normalizeCreateInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_body' };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > NAME_MAX) return { error: 'invalid_name' };
  const memberKey = typeof body.memberKey === 'string' ? body.memberKey.trim() : '';
  if (!memberKey || memberKey.length > MEMBER_KEY_MAX || !MEMBER_KEY_RE.test(memberKey)) return { error: 'invalid_member_key' };
  const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
  if (!instanceId || instanceId.length > INSTANCE_ID_MAX) return { error: 'invalid_instance_id' };
  if (!isValidCompare(body.compare)) return { error: 'invalid_compare' };
  return { name, memberKey, instanceId, compare: body.compare };
}

function rowToRecord(row) {
  return {
    id: String(row.id),
    name: String(row.name || ''),
    memberKey: String(row.member_key || ''),
    instanceId: String(row.instance_id || ''),
    compare: String(row.compare_code || ''),
    remoteIp: String(row.remote_ip || ''),
    createdAt: Number(row.created_at || 0),
    expiresAt: Number(row.expires_at || 0),
    approvedAt: row.approved_at == null ? null : Number(row.approved_at),
    deniedAt: row.denied_at == null ? null : Number(row.denied_at),
    consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
    dismissedAt: row.dismissed_at == null ? null : Number(row.dismissed_at),
    decisionBy: row.decision_by == null ? null : String(row.decision_by),
  };
}

/**
 * The request's state. Precedence matters: a consumed request reads `consumed` forever (the "exactly once" rule);
 * a denied one reads `denied`, an expired one reads `expired`, an approved
 * one reads `approved`, and anything else is `pending`.
 */
function machinePairingRequestState(record, atMs = nowMs()) {
  if (!record) return 'unknown';
  if (record.consumedAt) return 'consumed';
  if (record.deniedAt) return 'denied';
  if (Number(record.expiresAt) > 0 && atMs >= Number(record.expiresAt)) return 'expired';
  if (record.approvedAt) return 'approved';
  return 'pending';
}

function getMachinePairingRequest(db, id) {
  const row = db.prepare('SELECT * FROM machine_pairing_requests WHERE id = ?').get(String(id == null ? '' : id));
  return row ? rowToRecord(row) : null;
}

/** The owner-facing list: requests that still need a decision, newest first. */
function listPendingMachinePairingRequests(db, { atMs = nowMs(), limit = 50 } = {}) {
  const rows = db.prepare(`
    SELECT * FROM machine_pairing_requests
    WHERE consumed_at IS NULL AND denied_at IS NULL AND expires_at > ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(Number(atMs), Math.max(1, Math.min(200, Number(limit) || 50)));
  return rows.map(rowToRecord);
}

/**
 * The owner approval card: `"<name> asks to join the pool · key <fp8> · code <compare>"`. The
 * every warning/card is dismissible, so `dismissible` is always true, and a dismissal only
 * HIDES the card — it never decides the request ("dismiss != deny").
 */
function cardForRequest(recordOrRow) {
  const record = recordOrRow && recordOrRow.memberKey !== undefined ? recordOrRow : rowToRecord(recordOrRow || {});
  const name = String(record.name || '').trim() || 'A machine';
  return {
    detectId: `machine-pairing:${record.id}`,
    text: `${name} asks to join the pool · key ${memberKeyFingerprint(record.memberKey)} · code ${record.compare}`,
    name,
    keyFingerprint: memberKeyFingerprint(record.memberKey),
    compare: String(record.compare || ''),
    dismissible: true,
  };
}

/**
 * Mint a reverse-join request. Rate limited to 5 per 10 minutes per SOURCE (the remote address:
 * there is no principal — the caller is unpaired by definition). Throws
 * `machine_pairing_request_rate_limited` past the cap.
 *
 * @returns {{request: object, secret: string, card: object}}
 */
function createMachinePairingRequest(db, options = {}) {
  const input = normalizeCreateInput(options.body);
  if (input.error) throw new Error(input.error);
  const at = Number(options.nowMs || nowMs());
  const remoteIp = String(options.remoteIp || '');
  const windowMs = Math.max(1000, Number(options.windowMs || RATE_WINDOW_MS));
  const maxPerWindow = Math.max(1, Number(options.maxPerWindow || RATE_MAX_PER_WINDOW));
  const recent = db.prepare(
    'SELECT COUNT(*) AS count FROM machine_pairing_requests WHERE created_at >= ? AND remote_ip = ?',
  ).get(at - windowMs, remoteIp)?.count || 0;
  if (recent >= maxPerWindow) throw new Error('machine_pairing_request_rate_limited');

  const id = randomId('mpair');
  const secret = newSecret();
  const expiresAt = at + Math.max(1000, Number(options.ttlMs || DEFAULT_REQUEST_TTL_MS));
  db.prepare(`
    INSERT INTO machine_pairing_requests
      (id, name, member_key, instance_id, compare_code, secret_hash, remote_ip, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.name, input.memberKey, input.instanceId, input.compare, sha256Hex(secret), remoteIp, at, expiresAt);
  const request = getMachinePairingRequest(db, id);
  return { request, secret, card: cardForRequest(request) };
}

/**
 * Prove the poll secret in constant time. Throws `machine_pairing_request_not_found` on a missing
 * request OR a wrong secret — the two are indistinguishable to the caller by design (a
 * caller learns nothing about which ids exist from a refusal).
 */
function verifyMachinePairingRequestSecret(db, id, secret) {
  const record = getMachinePairingRequest(db, id);
  if (!record) throw new Error('machine_pairing_request_not_found');
  const row = db.prepare('SELECT secret_hash FROM machine_pairing_requests WHERE id = ?').get(String(id));
  const stored = row ? String(row.secret_hash || '') : '';
  if (!constantTimeEqual(stored, sha256Hex(secret))) throw new Error('machine_pairing_request_not_found');
  return record;
}

/**
 * The owner approves. Refused for a missing (`not_found`), expired (`expired`) or already-denied
 * (`denied`) request, so an approval can never resurrect a dead request. The expiry is pushed out to
 * `at + TTL` on approval so the member has a full window to collect the grant (mirrors the phone
 * lane's approve).
 */
function approveMachinePairingRequest(db, id, options = {}) {
  const at = Number(options.nowMs || nowMs());
  const record = getMachinePairingRequest(db, id);
  if (!record) throw new Error('machine_pairing_request_not_found');
  const state = machinePairingRequestState(record, at);
  if (state === 'expired') throw new Error('machine_pairing_request_expired');
  if (state === 'denied') throw new Error('machine_pairing_request_denied');
  if (state !== 'pending' && state !== 'approved') throw new Error(`machine_pairing_request_${state}`);
  const nextExpiresAt = Math.max(Number(record.expiresAt || 0), at + DEFAULT_REQUEST_TTL_MS);
  db.prepare(`
    UPDATE machine_pairing_requests
    SET approved_at = COALESCE(approved_at, ?), expires_at = ?, decision_by = ?
    WHERE id = ?
  `).run(at, nextExpiresAt, String(options.decisionBy || 'owner'), String(id));
  return getMachinePairingRequest(db, id);
}

/** The owner denies. Idempotent on an already-denied request; refused only when it does not exist. */
function denyMachinePairingRequest(db, id, options = {}) {
  const at = Number(options.nowMs || nowMs());
  const record = getMachinePairingRequest(db, id);
  if (!record) throw new Error('machine_pairing_request_not_found');
  if (record.consumedAt) throw new Error('machine_pairing_request_consumed');
  db.prepare(`
    UPDATE machine_pairing_requests
    SET denied_at = COALESCE(denied_at, ?), decision_by = ?
    WHERE id = ?
  `).run(at, String(options.decisionBy || 'owner'), String(id));
  return getMachinePairingRequest(db, id);
}

/**
 * Dismiss the CARD. Writes only `dismissed_at`; the request stays exactly as pending as it
 * was, so a later approve or deny still works ("dismiss != deny").
 */
function dismissMachinePairingRequest(db, id, options = {}) {
  const at = Number(options.nowMs || nowMs());
  const record = getMachinePairingRequest(db, id);
  if (!record) throw new Error('machine_pairing_request_not_found');
  db.prepare('UPDATE machine_pairing_requests SET dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ?')
    .run(at, String(id));
  return getMachinePairingRequest(db, id);
}

/**
 * Claim the grant EXACTLY ONCE. A single conditional UPDATE decides the race — the caller
 * that flips `consumed_at` from NULL owns the yield; every later caller sees `changes === 0` and must
 * answer `consumed`. Atomic by construction (SQLite serializes the write), so no read-then-write gap.
 *
 * @returns {boolean} true for the one caller that consumed it
 */
function consumeMachinePairingRequest(db, id, options = {}) {
  const at = Number(options.nowMs || nowMs());
  const result = db.prepare('UPDATE machine_pairing_requests SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL')
    .run(at, String(id));
  return Number(result && result.changes) === 1;
}

/** Undo a consume whose grant could not be built, so the approved request stays collectable. */
function releaseMachinePairingRequest(db, id) {
  const result = db.prepare('UPDATE machine_pairing_requests SET consumed_at = NULL WHERE id = ? AND consumed_at IS NOT NULL')
    .run(String(id));
  return Number(result && result.changes) === 1;
}

module.exports = {
  DEFAULT_REQUEST_TTL_MS,
  RATE_WINDOW_MS,
  RATE_MAX_PER_WINDOW,
  NAME_MAX,
  INSTANCE_ID_MAX,
  sha256Hex,
  constantTimeEqual,
  randomId,
  memberKeyFingerprint,
  normalizeCreateInput,
  machinePairingRequestState,
  getMachinePairingRequest,
  listPendingMachinePairingRequests,
  cardForRequest,
  createMachinePairingRequest,
  verifyMachinePairingRequestSecret,
  approveMachinePairingRequest,
  denyMachinePairingRequest,
  dismissMachinePairingRequest,
  consumeMachinePairingRequest,
  releaseMachinePairingRequest,
};
