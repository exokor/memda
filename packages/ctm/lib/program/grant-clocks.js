'use strict';

// The TWO CLOCKS a grant row carries, as ONE set of pure helpers, so lib/program/grants.js (the
// request/activation path) and lib/program/pending-grant-summary.js (the owner's card surface) judge
// them by the same rule instead of each re-deriving "has this row run out?".
//
// The PENDING window. A row waiting on the owner has its OWN deadline, pending_until =
// created_at + GRANT_PENDING_WINDOW_MS (24 h). It is deliberately NOT the duration the owner's approval
// will buy: a window that expires while the row still waits leaves the owner's later click landing on
// a dead row that has to be re-filed. Legacy rows
// (pending_until NULL, written before this change) fall back to the same 24 h window computed from
// created_at, so no backfill is needed.
//
// The ACTIVE duration. The requested duration (ttl_ms, clamped at request time) starts when the
// owner approves, never when the EM asked. Legacy rows (ttl_ms NULL) fall back to the duration the old
// single clock implied: expires_at - created_at.
//
// Leaf by construction: `../env-flags` and `node:` only — no require of grants.js — so both callers
// import it without a cycle.
const { boolFlag } = require('../env-flags');

// The pending window. A day is long enough that waiting for the owner never mints a second
// card, and short enough that a forgotten row does not sit on the owner's screen forever.
const GRANT_PENDING_WINDOW_MS = 24 * 60 * 60 * 1000;

// The two-clock switch. Default ON (`boolFlag`'s falsy set is `'0'`/false/no/off,
// i.e. the `!== '0'` polarity). OFF restores today's single clock — the TTL starts at request
// and an activation writes no expiry of its own.
const TTL_FROM_APPROVAL_FLAG = 'CTM_GRANT_TTL_FROM_APPROVAL';

function ttlFromApprovalEnabled() {
  return boolFlag(TTL_FROM_APPROVAL_FLAG, true);
}

/** One field from a row that may be camelCase (grants.js#toGrantRow) or snake_case (a raw SQL row). */
function field(row, camel, snake) {
  const source = row && typeof row === 'object' ? row : {};
  return source[camel] === undefined ? source[snake] : source[camel];
}

/** An ISO/ms value in ms, or NaN when it is blank/unreadable — an unreadable clock is NOT "expired". */
function msOf(value) {
  if (value === null || value === undefined) return NaN;
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? at : NaN;
}

/**
 * A pending row's own deadline in ms — `pending_until` when readable, else `created_at` + the 24 h
 * window (a legacy row). NaN when neither can be read: the owner can still see a grant whose clock
 * could not be read, which is the safe direction for a "waiting on you" surface.
 */
function pendingDeadlineMs(row) {
  const until = msOf(field(row, 'pendingUntil', 'pending_until'));
  if (Number.isFinite(until)) return until;
  const created = msOf(field(row, 'createdAt', 'created_at'));
  return Number.isFinite(created) ? created + GRANT_PENDING_WINDOW_MS : NaN;
}

/** Is this (pending) row past its own window? OFF means there is no window (today's behaviour). */
function pendingWindowExpired(row, nowMs) {
  if (!ttlFromApprovalEnabled()) return false;
  const deadline = pendingDeadlineMs(row);
  return Number.isFinite(deadline) && deadline <= nowMs;
}

/** The duration an activation buys, in ms — `ttl_ms` when readable, else `expires_at` − `created_at`. */
function activeTtlMs(row) {
  const ttl = Number(field(row, 'ttlMs', 'ttl_ms'));
  if (Number.isFinite(ttl) && ttl > 0) return Math.trunc(ttl);
  const expires = msOf(field(row, 'expiresAt', 'expires_at'));
  const created = msOf(field(row, 'createdAt', 'created_at'));
  if (Number.isFinite(expires) && Number.isFinite(created)) return expires - created;
  return null;
}

/**
 * The `expires_at` an activation writes — now + the row's TTL (`fallbackTtlMs` when no TTL is
 * readable). NULL when the flag is off: the request-time expiry is left exactly as it was.
 */
function activationExpiresAt(row, nowMs, fallbackTtlMs) {
  if (!ttlFromApprovalEnabled()) return null;
  const ttl = activeTtlMs(row);
  const ms = Number.isFinite(ttl) && ttl > 0 ? ttl : Number(fallbackTtlMs);
  return Number.isFinite(ms) && ms > 0 ? new Date(nowMs + ms).toISOString() : null;
}

/** The `pending_until` a request writes — created_at + the window, or NULL when the flag is off. */
function pendingUntilIso(nowMs) {
  return ttlFromApprovalEnabled() ? new Date(nowMs + GRANT_PENDING_WINDOW_MS).toISOString() : null;
}

/**
 * The args an ACTIVATION spreads into its one `programGrantSetState` call — `{expiresAt}` when the
 * flag is on, `{}` (today's request-time expiry left untouched) when it is off. Keeps the "TTL starts at
 * approval" write to ONE key at every activation site.
 */
function activationPatch(row, nowMs, fallbackTtlMs) {
  const expiresAt = activationExpiresAt(row, nowMs, fallbackTtlMs);
  return expiresAt ? { expiresAt } : {};
}

/**
 * The ORDERED disposition of an owner APPROVE click, decided from the row alone (no write).
 *   {kind:'activate'}              — a live pending row: the caller writes the activation
 *   {kind:'expire',  result:{...}} — a pending row past its own window: flip it expired, then return result
 *   {kind:'answer',  result:{...}} — missing or already decided: return `result` verbatim
 * The order is: missing first, then idempotent already-active/already-consumed, then the
 * settled states (denied/revoked/expired), then the pending-window expiry.
 */
function clickDisposition(row, nowMs) {
  if (!row) return { kind: 'answer', result: { ok: false, reason: 'grant_not_found' } };
  const state = String(row.state);
  if (state === 'active' || state === 'consumed') return { kind: 'answer', result: { ok: true, already: state } };
  if (state === 'pending') {
    return pendingWindowExpired(row, nowMs)
      ? { kind: 'expire', result: { ok: false, reason: 'pending_expired', settled: true } }
      : { kind: 'activate' };
  }
  return { kind: 'answer', result: { ok: false, reason: state, settled: true } };
}

/**
 * The SAME ordered disposition for a DENY click. Symmetric with `clickDisposition`, except an
 * already-denied row answers `already:'denied'` (idempotent) rather than a settled refusal.
 */
function denyDisposition(row, nowMs) {
  if (!row) return { kind: 'answer', result: { ok: false, reason: 'grant_not_found' } };
  const state = String(row.state);
  if (state === 'denied') return { kind: 'answer', result: { ok: true, already: 'denied' } };
  if (state === 'pending') {
    return pendingWindowExpired(row, nowMs)
      ? { kind: 'expire', result: { ok: false, reason: 'pending_expired', settled: true } }
      : { kind: 'deny' };
  }
  return { kind: 'answer', result: { ok: false, reason: state, settled: true } };
}

module.exports = {
  GRANT_PENDING_WINDOW_MS,
  TTL_FROM_APPROVAL_FLAG,
  ttlFromApprovalEnabled,
  pendingDeadlineMs,
  pendingWindowExpired,
  activeTtlMs,
  activationExpiresAt,
  activationPatch,
  clickDisposition,
  denyDisposition,
  pendingUntilIso,
};
