'use strict';

/*
 * The PURE, SHARED origin-authority primitives.
 *
 * WHY SHARED: the same rules must answer "is this stored authority proof-grade?" in BOTH applications,
 * and Memda must never import a CTM lib module to ask. These four primitives are pure data rules over
 * one journal row — no database, no filesystem, no clock, no process state, no application import — so
 * they belong beside the other pure shared contracts (`packages/shared/agent-memory-contract.js`,
 * `packages/shared/agent-memory-source.js`) and both applications import them from here.
 *
 * The migration is value-preserving: `REVISION_FIELDS`, the version-tagged canonical tuple, the
 * well-formed-row rule and the two entry builders are the SAME code (same field order, same values) that
 * CTM's `lib/prompt-origin-authority.js` shipped; that module now re-exports them so every
 * existing caller keeps working, and nothing about the stored `authority_revision` changes.
 */

const crypto = require('node:crypto');
const {
  ORIGIN_SCHEMA_VERSION,
  isSha256Hex,
  isBoundedId,
  isOptionalBoundedId,
  validateActorSource,
} = require('./agent-memory-contract');

// The closed, ordered tuple the authority revision commits to. Binding columns are included because
// binding a proved provider identity/cursor/stable key is an explicit authority change.
const REVISION_FIELDS = Object.freeze([
  'ctm_session_id', 'provider_session_id', 'process_generation', 'actor', 'source',
  'submission_id', 'text_sha256', 'source_cursor', 'coverage_epoch',
  'matched_stable_key', 'source_repository_id', 'source_memory_repository_id',
]);

/**
 * The deterministic authority revision for one journal fact: a version-tagged canonical JSON array of
 * [field, value] pairs. JSON escaping means no value can forge a field boundary, so a delimiter inside
 * an id cannot collide with the tuple (the previous newline-joined form could).
 */
function computeAuthorityRevision(input = {}) {
  const tuple = REVISION_FIELDS.map((field) => [field, input[field] === undefined ? null : input[field]]);
  return crypto.createHash('sha256')
    .update(`agent-memory-origin-authority/v${ORIGIN_SCHEMA_VERSION}\n${JSON.stringify(tuple)}`, 'utf8')
    .digest('hex');
}

/** The closed "no proof" entry: a fixed reason, and no field that could be mistaken for evidence. */
function unknownEntry(reason) {
  return Object.freeze({
    version: ORIGIN_SCHEMA_VERSION,
    state: 'unknown',
    actor: 'unknown',
    source: 'unknown',
    revision: null,
    basis: null,
    reason: reason || null,
    source_process_generation: null,
    source_repository_id: null,
    source_memory_repository_id: null,
    source_provider_session_id: null,
  });
}

/** The proved entry for one well-formed journal row: the row's own actor/source/revision, never a guess. */
function provedEntry(row, basis) {
  return Object.freeze({
    version: ORIGIN_SCHEMA_VERSION,
    state: 'proved',
    actor: row.actor,
    source: row.source,
    revision: row.authority_revision,
    basis,
    reason: null,
    source_process_generation: row.process_generation,
    source_repository_id: typeof row.source_repository_id === 'string' ? row.source_repository_id : null,
    source_memory_repository_id: typeof row.source_memory_repository_id === 'string'
      ? row.source_memory_repository_id : null,
    source_provider_session_id: typeof row.provider_session_id === 'string' ? row.provider_session_id : null,
  });
}

// A stored row is evidence only if it is well formed: a legal actor/source PAIR and a revision that
// recomputes from the row's own fields. Every proof field is checked with the SAME shared bound/control
// rules the writer used (see validateOriginWrite), so a tampered, truncated or control-byte value can
// neither recompute nor slip past as weak evidence.
function isWellFormedRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (!validateActorSource(row).ok) return false;
  if (!isBoundedId(row.ctm_session_id)) return false;
  if (!Number.isSafeInteger(row.process_generation) || row.process_generation < 0) return false;
  if (!isSha256Hex(row.text_sha256)) return false;
  if (!isSha256Hex(row.authority_revision)) return false;
  if (!isBoundedId(row.coverage_epoch)) return false;
  if (!isOptionalBoundedId(row.provider_session_id)) return false;
  if (!isOptionalBoundedId(row.submission_id)) return false;
  if (!isOptionalBoundedId(row.source_cursor)) return false;
  if (!isOptionalBoundedId(row.matched_stable_key)) return false;
  if (!isOptionalBoundedId(row.source_repository_id)) return false;
  if (!isOptionalBoundedId(row.source_memory_repository_id)) return false;
  return computeAuthorityRevision(row) === row.authority_revision;
}

module.exports = {
  REVISION_FIELDS,
  computeAuthorityRevision,
  unknownEntry,
  provedEntry,
  isWellFormedRow,
};
