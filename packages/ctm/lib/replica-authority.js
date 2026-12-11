'use strict';

// The ONE
// strict reader and checker of the two closed machine RESPONSIBILITIES (`memory-home`,
// `fleet-updates`), shared by the memory/join receiver fences and the fleet update sender/receiver, so
// the two sides cannot drift into different notions of "who is the coordinator".
//
// WHAT THIS MODULE IS NOT. No election, no assignment of its own, no topology, no I/O, no store read.
// A responsibility is target-owned configuration: this module only READS what the owner already
// assigned (from the hub-role facade cache, a box's own status body, or an injected accessor) and
// compares it with the AUTHENTICATED source of the caller.
//
// STRICTNESS IS THE WHOLE POINT. The ORIGINAL values are validated — nothing is trimmed, sliced or
// coerced into a different identity:
//   * the row must carry the EXACT closed name (no String()/number coercion);
//   * `assigneeInstanceId` must be a non-empty string of at most 160 chars with NO whitespace (a
//     padded value is refused, never normalized — the in-flight raw-home fix uses the same rule);
//   * `revision` must be a POSITIVE SAFE integer, on the raw value;
//   * a malformed row, a malformed cache, or an accessor that throws reads as UNAVAILABLE authority
//     (both names null) — fail closed, never a guess and never another machine's configuration.
//
// The identity is `req.ctmAuth.peerInstanceId` and ONLY when the auth wall authenticated the caller
// (`ctmAuth.authenticated === true`). A body actor field or an `X-CTM-Instance-Id` header is NOT an
// identity and is never read here.

const RESPONSIBILITY_NAMES = Object.freeze(['memory-home', 'fleet-updates']);
const MAX_ID_LENGTH = 160;
// Non-empty, at most MAX_ID_LENGTH, and no whitespace at all: `" hub-1 "` is refused rather than
// normalized into `hub-1`.
const ID_NO_WHITESPACE_RE = /^\S{1,160}$/;

/** The business code -> HTTP status map for this family (mirrors lib/hub-role.js's table). */
const BUSINESS_STATUS = Object.freeze({
  coordinator_assignment_required: 409,
  coordinator_mismatch: 403,
  coordinator_revision_conflict: 409,
  invalid_memory_home: 400,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 0;
}

function authorityError(code, message, extra = {}) {
  const error = new Error(message);
  error.name = 'ReplicaAuthorityError';
  error.code = code;
  error.status = statusForCode(code) || 500;
  Object.assign(error, extra);
  return error;
}

/** The closed name set. A non-string is not a closed name — never coerced into one. */
function isClosedResponsibilityName(name) {
  return RESPONSIBILITY_NAMES.includes(name);
}

/**
 * ONE strict row: `{ name, assigneeInstanceId, revision, updatedAt }` or `null`. Every field is
 * validated on its ORIGINAL value; `updatedAt` is presentation only and reads as 0 when absent.
 */
function normalizeResponsibilityRow(name, row) {
  if (!isClosedResponsibilityName(name)) return null;
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.name !== name) return null;
  const assignee = row.assigneeInstanceId;
  if (typeof assignee !== 'string' || !ID_NO_WHITESPACE_RE.test(assignee)) return null;
  const revision = row.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) return null;
  return {
    name,
    assigneeInstanceId: assignee,
    revision,
    updatedAt: Number.isSafeInteger(row.updatedAt) ? row.updatedAt : 0,
  };
}

/**
 * The two closed names as a safe map, each row normalized or `null`. This module NEVER resolves a
 * production default itself: it does not import the role facade (that would put a back edge in the
 * dependency graph — the facade already imports this module). An `undefined` accessor therefore reads
 * as NO authority, and each CONSUMER resolves its own default (its lazy hub-role cache) before calling
 * here. An accessor that throws, a non-object cache or a malformed row is UNAVAILABLE authority —
 * never a guessed assignee.
 */
function readResponsibilities(accessor) {
  let raw;
  if (accessor === undefined) {
    raw = null;
  } else if (typeof accessor === 'function') {
    try {
      raw = accessor();
    } catch {
      raw = null; // expected: a throwing accessor is UNAVAILABLE authority — fail closed
    }
  } else {
    raw = accessor;
  }
  const map = {};
  for (const name of RESPONSIBILITY_NAMES) {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw[name] : null;
    map[name] = normalizeResponsibilityRow(name, row);
  }
  return map;
}

/** One normalized row out of an accessor (or `null`) — the box-status read uses this shape. */
function responsibilityRow(name, accessor) {
  if (!isClosedResponsibilityName(name)) return null;
  return readResponsibilities(accessor)[name];
}

/** Copy map — a caller can never mutate what the next reader sees. */
function copyResponsibilities(map) {
  const copy = {};
  for (const name of RESPONSIBILITY_NAMES) {
    const row = map ? map[name] : null;
    copy[name] = row ? { ...row } : null;
  }
  return copy;
}

/**
 * The AUTHENTICATED source of the caller: `req.ctmAuth.peerInstanceId`, and only when the auth wall
 * authenticated the request. Missing/garbage/unauthenticated reads as `''` (never a fallback identity).
 */
function authenticatedSource(ctmAuth) {
  if (!ctmAuth || ctmAuth.authenticated !== true) return '';
  const id = ctmAuth.peerInstanceId;
  return typeof id === 'string' && ID_NO_WHITESPACE_RE.test(id) ? id : '';
}

/**
 * The raw home CLAIM (`X-CTM-Memory-Sync-Home`). The claim is an OPAQUE brain-side home id: a non-empty
 * string of at most 160 chars with no SURROUNDING whitespace (the value must equal its own `trim()`), so
 * it is forwarded byte-for-byte and never normalized into another identity. Internal spaces are legal
 * here — this is the Memda `parseMemoryHome` rule — and it is deliberately LOOSER than the strict,
 * whitespace-free rule above for CTM responsibility/source ids, which are machine identities.
 * The claim is a DIFFERENT namespace from the CTM source identity: the two are never compared.
 */
function isValidHomeClaim(raw) {
  return typeof raw === 'string' && raw.length >= 1 && raw.length <= MAX_ID_LENGTH && raw === raw.trim();
}

/**
 * The required coordinator revision (`X-CTM-Fleet-Coordinator-Revision`): an EXACT decimal positive
 * safe integer, from a string or a number. `'07'`, `' 7'`, `'7.0'`, `'1e3'`, `'-1'`, `'0'`, `''` and
 * anything above `Number.MAX_SAFE_INTEGER` are all refused.
 */
function parseRequiredRevision(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The memory-home fence: `{ ok: true, source, row }` or `{ ok: false, status, code }`.
 * An absent/invalid assignment is `coordinator_assignment_required` (409); a missing or different
 * authenticated source is `coordinator_mismatch` (403). The TARGET's row is the only authority — a
 * source can never declare itself the home.
 */
function checkMemoryHomeAuthority({ responsibilities, ctmAuth } = {}) {
  const row = responsibilityRow('memory-home', responsibilities);
  const source = authenticatedSource(ctmAuth);
  if (!row) {
    return { ok: false, status: statusForCode('coordinator_assignment_required'), code: 'coordinator_assignment_required' };
  }
  if (!source || source !== row.assigneeInstanceId) {
    return { ok: false, status: statusForCode('coordinator_mismatch'), code: 'coordinator_mismatch' };
  }
  return { ok: true, source, row };
}

/**
 * The fleet-updates fence: the same assignment/source rules plus the required revision. The revision is
 * checked AFTER the identity (an unassigned target is 409, a foreign caller is 403, a stale revision is
 * 409) so a caller cannot probe revisions it is not authorized to know.
 */
function checkFleetCoordinator({ responsibilities, ctmAuth, requiredRevision } = {}) {
  const row = responsibilityRow('fleet-updates', responsibilities);
  const source = authenticatedSource(ctmAuth);
  if (!row) {
    return { ok: false, status: statusForCode('coordinator_assignment_required'), code: 'coordinator_assignment_required' };
  }
  if (!source || source !== row.assigneeInstanceId) {
    return { ok: false, status: statusForCode('coordinator_mismatch'), code: 'coordinator_mismatch' };
  }
  const revision = parseRequiredRevision(requiredRevision);
  if (revision === null || revision !== row.revision) {
    return { ok: false, status: statusForCode('coordinator_revision_conflict'), code: 'coordinator_revision_conflict' };
  }
  return { ok: true, source, row, revision };
}

module.exports = {
  RESPONSIBILITY_NAMES,
  MAX_ID_LENGTH,
  BUSINESS_STATUS,
  statusForCode,
  authorityError,
  isClosedResponsibilityName,
  normalizeResponsibilityRow,
  readResponsibilities,
  responsibilityRow,
  copyResponsibilities,
  authenticatedSource,
  isValidHomeClaim,
  parseRequiredRevision,
  checkMemoryHomeAuthority,
  checkFleetCoordinator,
};
