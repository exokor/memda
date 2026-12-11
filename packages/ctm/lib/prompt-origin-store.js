'use strict';

/*
 * The CTM
 * core-owner writer for the prompt-origin journal.
 *
 * The ONLY writer of ctm_prompt_origins / ctm_prompt_origin_coverage, reachable exclusively through
 * the typed, non-resumable db-owner operations registered in lib/db-owner-op-registry.js. It is never
 * an HTTP body handler, so an actor/authority field on a request cannot reach it.
 *
 * REFUSES: an actor/source pair outside the shared closed vocabulary; any caller-supplied
 * `authority_revision`/`state` (the revision is COMPUTED here, so a supplied authority object is never
 * persisted as proof); a malformed or over-long id/epoch/cursor; and ANY re-write that contradicts an
 * existing row — immutable facts AND already-bound proof columns, including submission_id.
 *
 * A replay of an identical write is a no-op that returns the ACTUAL stored row and its stored
 * revision. No prompt text is ever passed in, stored, logged or returned: only a content hash.
 */

const {
  validateOriginWrite,
  isOptionalBoundedId,
  isBoundedId,
  sealPromptOrigin,
  isSealedPromptOrigin,
} = require('@memda/shared/agent-memory-contract');
const { computeAuthorityRevision, REVISION_FIELDS } = require('./prompt-origin-authority');

const ORIGIN_COLUMNS = Object.freeze([
  'origin_id', 'ctm_session_id', 'provider_session_id', 'process_generation', 'actor', 'source',
  'submission_id', 'text_sha256', 'source_cursor', 'coverage_epoch', 'authority_revision',
  'source_repository_id', 'source_memory_repository_id', 'created_at_ms', 'matched_stable_key',
]);

// Once written, these can never differ on a later write.
const IMMUTABLE_FIELDS = Object.freeze([
  'ctm_session_id', 'process_generation', 'actor', 'source',
  'submission_id', 'text_sha256', 'coverage_epoch',
]);
// These may be filled in later ("immutable except binding a proved provider
// identity/cursor/matched stable key"), but only from NULL — a conflicting non-null value is refused.
const BINDING_COLUMNS = Object.freeze([
  'provider_session_id', 'source_cursor', 'matched_stable_key',
  'source_repository_id', 'source_memory_repository_id',
]);

function _refuse(reason, detail) {
  const error = new Error(`prompt origin refused: ${reason}${detail ? ` (${detail})` : ''}`);
  error.code = 'CTM_PROMPT_ORIGIN_INVALID';
  error.reason = reason;
  return error;
}

function _requireHandle(db) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('a database handle is required');
  return db;
}

function _readOrigin(db, originId) {
  return db.prepare(`SELECT ${ORIGIN_COLUMNS.join(', ')} FROM ctm_prompt_origins WHERE origin_id = ?`).get(originId) || null;
}

function _nullish(value) {
  return value === null || value === undefined || value === '';
}

// Exactly the fields computeAuthorityRevision commits to, on both the write and the replay path, so a
// stored row always recomputes to its own revision.
function _revisionInput(source) {
  const input = {};
  for (const field of REVISION_FIELDS) input[field] = source[field] === undefined ? null : source[field];
  return input;
}

function recordPromptOrigin(db, payload = {}) {
  _requireHandle(db);
  const validated = validateOriginWrite(payload);
  if (!validated.ok) throw _refuse(validated.reason);
  const record = {
    origin_id: payload.origin_id,
    ctm_session_id: payload.ctm_session_id,
    provider_session_id: payload.provider_session_id ?? null,
    process_generation: payload.process_generation,
    actor: validated.actor,
    source: validated.source,
    submission_id: payload.submission_id ?? null,
    text_sha256: payload.text_sha256,
    source_cursor: payload.source_cursor ?? null,
    coverage_epoch: payload.coverage_epoch,
    source_repository_id: payload.source_repository_id ?? null,
    source_memory_repository_id: payload.source_memory_repository_id ?? null,
    matched_stable_key: payload.matched_stable_key ?? null,
    created_at_ms: Number.isSafeInteger(payload.created_at_ms) ? payload.created_at_ms : Date.now(),
  };
  record.authority_revision = computeAuthorityRevision(_revisionInput(record));

  const write = db.transaction(() => {
    const existing = _readOrigin(db, record.origin_id);
    if (!existing) {
      db.prepare(`
        INSERT INTO ctm_prompt_origins (
          origin_id, ctm_session_id, provider_session_id, process_generation, actor, source,
          submission_id, text_sha256, source_cursor, coverage_epoch, authority_revision,
          source_repository_id, source_memory_repository_id, created_at_ms, matched_stable_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.origin_id, record.ctm_session_id, record.provider_session_id, record.process_generation,
        record.actor, record.source, record.submission_id, record.text_sha256, record.source_cursor,
        record.coverage_epoch, record.authority_revision, record.source_repository_id,
        record.source_memory_repository_id, record.created_at_ms, record.matched_stable_key,
      );
    } else {
      _bindImmutably(db, existing, record);
    }
    if (payload.coverage) _writeCoverage(db, payload.coverage, record);
  });
  write();

  // The caller is handed the ACTUAL stored row (and its stored revision), never the requested record:
  // a replay that contradicted nothing while changing nothing must not return a value the row lacks.
  const stored = _readOrigin(db, record.origin_id);
  if (!stored) throw _refuse('write_not_visible');
  return sealPromptOrigin(stored);
}

function _bindImmutably(db, existing, record) {
  for (const field of IMMUTABLE_FIELDS) {
    if (existing[field] !== record[field]) {
      throw _refuse('immutable_field_differs', field);
    }
  }
  const updates = [];
  const next = { ...existing };
  for (const column of BINDING_COLUMNS) {
    if (_nullish(record[column])) continue;            // an absent value never clears a binding
    if (_nullish(existing[column])) { updates.push(column); next[column] = record[column]; continue; }
    if (existing[column] !== record[column]) throw _refuse('binding_conflict', column);
  }
  if (updates.length === 0) return;
  const revision = computeAuthorityRevision(_revisionInput(next));
  db.prepare(`
    UPDATE ctm_prompt_origins
       SET ${updates.map((column) => `${column} = ?`).join(', ')}, authority_revision = ?
     WHERE origin_id = ?
  `).run(...updates.map((column) => next[column]), revision, record.origin_id);
}

function _writeCoverage(db, coverage, record) {
  const provider = coverage.provider_session_id ?? record.provider_session_id;
  if (!isBoundedId(provider)) throw _refuse('coverage_provider_invalid');
  if (coverage.state !== 'covered' && coverage.state !== 'unknown') throw _refuse('coverage_state_invalid');
  if (!isOptionalBoundedId(coverage.source_cursor)) throw _refuse('coverage_cursor_invalid');
  db.prepare(`
    INSERT INTO ctm_prompt_origin_coverage (
      ctm_session_id, provider_session_id, process_generation, coverage_epoch, source_cursor, state
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(ctm_session_id, provider_session_id, process_generation) DO UPDATE SET
      coverage_epoch = excluded.coverage_epoch,
      source_cursor = excluded.source_cursor,
      state = excluded.state
  `).run(
    record.ctm_session_id, provider, record.process_generation, record.coverage_epoch,
    coverage.source_cursor ?? record.source_cursor ?? null, coverage.state,
  );
}

/** Write ONLY a generation coverage row. Payload: { ctm_session_id, provider_session_id,
 *  process_generation, coverage_epoch, source_cursor?, state }. */
function recordPromptOriginCoverage(db, payload = {}) {
  _requireHandle(db);
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw _refuse('coverage_payload_invalid');
  if (!isBoundedId(payload.ctm_session_id)) throw _refuse('coverage_session_invalid');
  if (!Number.isSafeInteger(payload.process_generation) || payload.process_generation < 0) throw _refuse('coverage_generation_invalid');
  if (!isBoundedId(payload.coverage_epoch)) throw _refuse('coverage_epoch_invalid');
  _writeCoverage(db, payload, {
    ctm_session_id: payload.ctm_session_id,
    provider_session_id: payload.provider_session_id ?? null,
    process_generation: payload.process_generation,
    coverage_epoch: payload.coverage_epoch,
    source_cursor: payload.source_cursor ?? null,
  });
  return { ok: true };
}

module.exports = {
  ORIGIN_COLUMNS,
  IMMUTABLE_FIELDS,
  BINDING_COLUMNS,
  recordPromptOrigin,
  recordPromptOriginCoverage,
  isSealedPromptOrigin,
};
