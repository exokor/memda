'use strict';

// The CARD FINGERPRINT.
//
// Same key, same parameters: a decision is bound to the EXACT card the owner was looking
// at. The box computes the fingerprint from the row's stored fields and returns it on the pending
// list and on the card read; a queued decide POST carries the fingerprint it captured, and a mismatch
// is `409 {code:'card_changed', settled:true}` — the row is never moved by a decision taken against a
// card that has since changed (a new target, a new expiry, a new pending window).
//
// The formula is fixed by
//   sha256(JSON.stringify([id, action, target_json, expires_at, pending_until || ''])).slice(0, 32)
// `target_json` is the TEXT AS STORED (lib/program/grants.js:1156 writes it) — both reads must hash the
// same bytes, so a caller that only has the parsed row must carry the raw text (`targetJson`).
//
// DI-free and dependency-free: `node:crypto` only, so a unit test drives it with a plain row.

const crypto = require('crypto');

/** The first present of the snake_case (a raw DB row) and camelCase (a `toGrantRow` result) spellings. */
function _field(row, snake, camel) {
  return row[snake] !== undefined ? row[snake] : row[camel];
}

/**
 * The 32-hex fingerprint of one grant row.
 *
 * @param {object} row `{id, action, target_json|targetJson|target, expires_at|expiresAt, pending_until|pendingUntil}`
 * @returns {string} 32 lowercase hex characters (or '' for a non-row — a caller always has a row)
 */
function grantFingerprint(row) {
  if (!row || typeof row !== 'object') return '';
  const id = row.id == null ? '' : String(row.id);
  const action = row.action == null ? '' : String(row.action);
  const text = _field(row, 'target_json', 'targetJson');
  // The stored text when the caller has it; otherwise the parsed target re-serialised (the same
  // bytes the store wrote, because JSON.stringify(JSON.parse(x)) === x for a JSON.stringify output).
  const targetJson = text === undefined || text === null ? JSON.stringify(row.target == null ? null : row.target) : String(text);
  const rawExpires = _field(row, 'expires_at', 'expiresAt');
  const expiresAt = rawExpires == null ? '' : String(rawExpires);
  const pendingUntil = _field(row, 'pending_until', 'pendingUntil') || '';
  return crypto.createHash('sha256').update(JSON.stringify([id, action, targetJson, expiresAt, pendingUntil])).digest('hex').slice(0, 32);
}

/**
 * Should a decide POST carrying `expect` be refused as `card_changed`? True iff an `expect` was
 * supplied and it disagrees with this row's fingerprint. An absent/blank `expect` is today's behaviour
 * (a bare nonce decide), and an unknown row is NOT refused here — the caller's own `grant_not_found`
 * 404 answers that case, so a stale fingerprint on a missing grant is never reported as a change.
 *
 * @param {object|null} row a `readGrant` result, or null
 * @param {*} expect the body's `expect_fingerprint`
 * @returns {boolean}
 */
function expectFingerprintRefused(row, expect) {
  const want = expect === undefined || expect === null ? '' : String(expect).trim();
  if (!want) return false;
  if (!row || typeof row !== 'object') return false;
  return grantFingerprint(row) !== want;
}

module.exports = { grantFingerprint, expectFingerprintRefused };
