'use strict';

// The ONE strict definition of the owner-pinned population assignment
// `{poolId, authorityId, revision, coordinatorIds}` — shared by the DB-owner store
// (lib/storage/hub-role-store.js), the cache facade (lib/population-configuration.js) and the future
// receiver/runtime (which is NOT wired here), so the writer, the reader and the checker cannot drift
// into different notions of "which two machines are the population coordinators".
//
// WHAT THIS MODULE IS NOT. No election, no quorum, no signing, no consensus proof, no I/O, no clock,
// no store read. `authorityId` is the owner's pinned CONFIGURATION LABEL — not a cryptographic
// certificate and not evidence that any coordinator agreed to anything. The existing shared pool
// credential stays the only symmetric trust boundary.
//
// STRICTNESS IS THE WHOLE POINT (mirrors lib/replica-authority.js). Every field is validated on its
// ORIGINAL value: nothing is trimmed, sliced, stringified or truncated into a different identity, and
// a caller that hands over three roots gets a refusal rather than the first two.
//   * poolId / authorityId / each coordinator id: a non-empty string of at most 160 chars with NO
//     whitespace at all (`" box-a "` is refused, never normalized to `box-a`);
//   * revision: a POSITIVE SAFE integer, on the raw value (`'1'`, `1.5`, `0` and `-1` are refused);
//   * coordinatorIds: an array of exactly 1..MAX_POPULATION_COORDINATORS DISTINCT ids, in
//     PRIMARY-then-STANDBY order — the order IS the protocol, so it is preserved, never sorted.
//
// The canonical JSON is fixed-field-order and keeps the roots ordered, so the digest is a stable
// identity for an assignment and a REVERSED root list has a different digest.

const crypto = require('node:crypto');

// One primary and at most one standby — a fixed bound independent of N and H.
const MAX_POPULATION_COORDINATORS = 2;
const MAX_ID_LENGTH = 160;
// Non-empty, at most MAX_ID_LENGTH, and no whitespace at all.
const ID_NO_WHITESPACE_RE = /^\S{1,160}$/;

// The business code -> HTTP status map for this family (mirrors lib/hub-role.js's table, so a
// refusal that crossed the owner RPC without its status still answers 400/403/409/503).
const BUSINESS_STATUS = Object.freeze({
  population_invalid: 400,
  not_owner: 403,
  population_revision_conflict: 409,
  population_pool_required: 409,
  population_pool_mismatch: 409,
  population_coordinator_unknown: 409,
  // The revision-fencing family on the wire and in the store.
  // `population_moved` / `population_assignment_newer` are answered by a RECEIVER that is behind /
  // ahead of the caller (the wiring does); `population_assignment_stale` /
  // `population_assignment_conflict` are the store's monotonic refusal of a write that would move the
  // assignment revision backwards or sideways. All four are 409 — the caller must re-read, not retry.
  population_moved: 409,
  population_assignment_newer: 409,
  population_assignment_stale: 409,
  population_assignment_conflict: 409,
  population_unavailable: 503,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 0;
}

function contractError(code, message, field) {
  const error = new Error(message);
  error.name = 'PopulationContractError';
  error.code = code;
  error.status = statusForCode(code) || 500;
  if (field) error.field = field;
  return error;
}

/** Restore a business status the owner RPC dropped (never changes the code or the message). */
function withStatus(error) {
  if (error && !Number.isFinite(Number(error.status))) {
    const restored = statusForCode(error.code);
    if (restored) error.status = restored;
  }
  return error;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireId(value, field) {
  if (typeof value !== 'string' || !ID_NO_WHITESPACE_RE.test(value)) {
    throw contractError('population_invalid', `${field} must be a non-empty string of at most ${MAX_ID_LENGTH} chars with no whitespace`, field);
  }
  return value;
}

/**
 * The strict assignment: a validated COPY, or a thrown `population_invalid` (400) naming the field.
 * The caller's objects are never aliased, so a later mutation of the input cannot change what the
 * store persisted or what the digest covered.
 */
function validateAssignment(input) {
  if (!isPlainObject(input)) {
    throw contractError('population_invalid', 'assignment must be an object', 'assignment');
  }
  const poolId = requireId(input.poolId, 'poolId');
  const authorityId = requireId(input.authorityId, 'authorityId');
  const revision = input.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) {
    throw contractError('population_invalid', 'revision must be a positive safe integer', 'revision');
  }
  if (!Array.isArray(input.coordinatorIds)) {
    throw contractError('population_invalid', 'coordinatorIds must be an array', 'coordinatorIds');
  }
  const coordinatorIds = [...input.coordinatorIds];
  if (coordinatorIds.length < 1 || coordinatorIds.length > MAX_POPULATION_COORDINATORS) {
    throw contractError('population_invalid', `coordinatorIds must be 1..${MAX_POPULATION_COORDINATORS} ids`, 'coordinatorIds');
  }
  for (const id of coordinatorIds) requireId(id, 'coordinatorIds');
  if (new Set(coordinatorIds).size !== coordinatorIds.length) {
    throw contractError('population_invalid', 'coordinatorIds must be distinct', 'coordinatorIds');
  }
  return { poolId, authorityId, revision, coordinatorIds };
}

/**
 * The canonical JSON: a FIXED field order and the roots in their given (primary, then standby)
 * order. `JSON.stringify` of an object literal is the one canonical form this module owns, so a
 * digest can never depend on the caller's key order.
 */
function canonicalAssignmentJson(assignment) {
  const validated = validateAssignment(assignment);
  return JSON.stringify({
    poolId: validated.poolId,
    authorityId: validated.authorityId,
    revision: validated.revision,
    coordinatorIds: [...validated.coordinatorIds],
  });
}

/** The stable identity of an assignment: SHA-256 (hex) over its canonical JSON. Pure, no I/O. */
function assignmentDigest(assignment) {
  return crypto.createHash('sha256').update(canonicalAssignmentJson(assignment)).digest('hex');
}

/**
 * The AUTHORITY coordinator
 * list is the identity a local machine-id re-key must never move, so the two things below are the ONE
 * place that turns a stored row (or a configuration view) into that identity.
 *
 * One stored id CELL as a valid coordinator list, or `null`. Mirrors `validateAssignment`'s id rules
 * (1..MAX_POPULATION_COORDINATORS DISTINCT non-empty ids, no whitespace, <=160 chars) so a caller can
 * hash the result without a second guard.
 */
function parseStoredCoordinatorIds(cell) {
  let parsed;
  try {
    parsed = JSON.parse(String(cell === undefined || cell === null ? '[]' : cell));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > MAX_POPULATION_COORDINATORS) return null;
  if (!parsed.every((id) => typeof id === 'string' && ID_NO_WHITESPACE_RE.test(id))) return null;
  return new Set(parsed).size === parsed.length ? parsed : null;
}

/**
 * The two coordinator lists a stored `population_assignment` row carries: the WORKING list (re-keyed;
 * roots, dialling, role checks) and the AUTHORITY list the row was WRITTEN with. A NULL/absent
 * `authority_coordinator_ids_json` is a PRE-MIGRATION row — its authority list IS its working list,
 * never a guessed backfill. `null` when either cell is not a valid list.
 */
function storedCoordinatorIds(row) {
  const working = parseStoredCoordinatorIds(row && row.coordinator_ids_json);
  if (!working) return null;
  const raw = row ? row.authority_coordinator_ids_json : null;
  if (raw === undefined || raw === null) return { working, authority: working };
  const authority = parseStoredCoordinatorIds(raw);
  return authority ? { working, authority } : null;
}

/**
 * The digest that identifies the assignment a caller HOLDS — the stored/view `digest` when it is a
 * non-empty string (the AUTHORITY digest the configuration view or store row carried), else the digest
 * of `view.assignment`. `null` when neither is usable, so a caller never hashes a malformed assignment
 * and never attests to nothing. Pure, no I/O.
 */
function storedAssignmentDigest(view) {
  if (isPlainObject(view) && typeof view.digest === 'string' && view.digest) return view.digest;
  const assignment = isPlainObject(view) ? view.assignment : null;
  if (!isPlainObject(assignment)) return null;
  try {
    return assignmentDigest(assignment);
  } catch {
    return null; // expected: a malformed assignment attests nothing
  }
}

/** A deep copy of an assignment, or `null` — a caller can never mutate what the next reader sees. */
function copyAssignment(assignment) {
  if (!isPlainObject(assignment) || !Array.isArray(assignment.coordinatorIds)) return null;
  return {
    poolId: assignment.poolId,
    authorityId: assignment.authorityId,
    revision: assignment.revision,
    coordinatorIds: [...assignment.coordinatorIds],
  };
}

module.exports = {
  MAX_POPULATION_COORDINATORS,
  MAX_ID_LENGTH,
  BUSINESS_STATUS,
  statusForCode,
  contractError,
  withStatus,
  validateAssignment,
  canonicalAssignmentJson,
  assignmentDigest,
  parseStoredCoordinatorIds,
  storedCoordinatorIds,
  storedAssignmentDigest,
  copyAssignment,
};
