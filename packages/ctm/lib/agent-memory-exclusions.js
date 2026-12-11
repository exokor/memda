'use strict';

// (no-repeat delivery): the exclusion CTM's automatic recall carries.
//
// A note this session was already handed is not handed again until the session is compacted. The
// broker names the ids on the wire (`exclude_ids`) and Memda leaves them out of EVERY leg — and an
// already-delivered note does not spend the caller's result budget, so another eligible note takes
// its place.
//
// This module owns the exclusion's WHOLE contract, so the broker only spends a few lines on it:
//   * the bounds, which MIRROR the recall tool's own (`packages/agent/lib/agent-memory-tools.js#MAX_EXCLUDE_IDS`
//     / `#MAX_EXCLUDE_ID_CHARS`) — a longer list or a longer id would be dropped on arrival;
// * the ONE closed code a turn carries when the exclusion could not be computed
//   * the two production readers (the firehose delivery ledger and the session's newest compaction);
//   * `resolveExcludeIds`, the single fail-soft entry the broker calls.
//
// Failure policy: a MISSING database handle, a missing `memory_injections` table, or a session
// with no runtime events is the EMPTY answer — nothing has been delivered, nothing is excluded, and no
// code is recorded. Any OTHER failure (an unreadable ledger, a broken SELECT, a throwing accessor)
// PROPAGATES out of `resolveExcludeIds` as the closed code `exclude_unavailable`, so the prompt is
// still served exactly as it was before and the turn says why it was not deduplicated.

// The wire bound: the same 64 ids of at most 200 characters the recall tool accepts.
const MAX_EXCLUDE_IDS = 64;
const MAX_EXCLUDE_ID_CHARS = 200;
// The ONE closed code a turn carries when the exclusion could not be computed.
const EXCLUDE_UNAVAILABLE = 'exclude_unavailable';

/**
 * The bounded exclusion list: strings only, at most MAX_EXCLUDE_ID_CHARS each, deduplicated, at most
 * MAX_EXCLUDE_IDS — most recently delivered first, so truncation keeps the newest. Anything else is
 * DROPPED, never coerced.
 * @param {unknown} ids
 * @returns {string[]}
 */
function boundedExcludeIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (out.length >= MAX_EXCLUDE_IDS) break;
    if (typeof id !== 'string' || !id || id.length > MAX_EXCLUDE_ID_CHARS || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * The `table`'s own domain handle, or null when this process has NO database at all (a worker, a unit
 * test, a build step) — the one condition that reads as the empty answer rather than as a failure.
 * `dbFor` throwing is that condition and nothing else; a closed-but-open handle is a real failure and
 * is left to the read below.
 * @param {object} db the db module
 * @param {string} table
 * @returns {object|null}
 */
function domainHandle(db, table) {
  if (!db || typeof db.dbFor !== 'function') return null;
  try {
    const handle = db.dbFor(table);
    return handle && typeof handle.prepare === 'function' ? handle : null;
  } catch {
    // expected: no database in this process — nothing has been read or delivered yet
    return null;
  }
}

/**
 * The PRODUCTION delivered-id reader: the firehose delivery ledger
 * (lib/storage/memory-injections-store.js), resolved per call so a domain flip or a re-opened database
 * is honoured rather than captured.
 *
 * No database handle, or a database that has never created the ledger table, is the empty answer.
 * Once a handle exists, a failing read PROPAGATES: the caller turns it into the closed code, never
 * into a silently unexcluded turn.
 * @param {string} sessionId
 * @param {number} sinceMs
 * @returns {string[]}
 */
function defaultDeliveredNoteIds(sessionId, sinceMs) {
  const handle = domainHandle(require('../db'), 'memory_injections');
  if (!handle) return [];
  // Required HERE (not at module load) so a caller that injects its own reader never loads the ledger
  // writer at all.
  const { createMemoryInjectionsStore } = require('./storage/memory-injections-store');
  const store = createMemoryInjectionsStore({ getDb: () => handle });
  return store.listDeliveredNoteIds({ session_id: sessionId, since_ms: sinceMs, limit: MAX_EXCLUDE_IDS });
}

/**
 * The PRODUCTION compaction-time reader: the session's newest `context_compacted`/`compact_boundary`
 * runtime event (db.js's indexed O(1) accessor, the SAME one lib/runtime-context-truth.js reads).
 * Sync on purpose — the recipe is built before the recall starts.
 *
 * `0` means "never compacted", which excludes every delivery of the session; a session with no such
 * event and a process with no database at all are both that same empty answer. A read that really
 * fails propagates to the caller's closed code.
 * @param {string} sessionId
 * @returns {number}
 */
function defaultCompactionTimeMs(sessionId) {
  const db = require('../db');
  if (typeof db.latestRuntimeEventOfTypes !== 'function') return 0;
  if (!domainHandle(db, 'ctm_runtime_events')) return 0;
  const event = db.latestRuntimeEventOfTypes(sessionId, ['context_compacted', 'compact_boundary']);
  const at = event ? Number(event.createdAtMs) : 0;
  return Number.isFinite(at) && at > 0 ? at : 0;
}

/**
 * The ONE call the broker makes per prompt: the ids this session was already handed, and the closed
 * code a turn carries when they could not be read.
 *
 * A reader that throws (or is missing) yields `{ ids: [], code: 'exclude_unavailable' }` — today's
 * request, byte for byte, plus one closed diagnostic. The caller forwards `ids` only when non-empty,
 * so `code === null` and `ids.length === 0` both leave the recall request exactly as it was before.
 * @param {{sessionId?: string, deliveredNoteIds?: Function, compactionTimeMs?: Function}} input
 * @returns {{ids: string[], code: string|null, sinceMs: number}}
 */
function resolveExcludeIds({ sessionId = '', deliveredNoteIds = defaultDeliveredNoteIds, compactionTimeMs = defaultCompactionTimeMs } = {}) {
  try {
    const rawSince = Number(compactionTimeMs(sessionId));
    const sinceMs = Number.isFinite(rawSince) && rawSince > 0 ? rawSince : 0;
    const ids = boundedExcludeIds(deliveredNoteIds(sessionId, sinceMs));
    return { ids, code: null, sinceMs };
  } catch {
    // REPORT: the closed code IS the report — it rides the attempt row, so an unexcluded turn is
    // diagnosable without printing private content or failing the prompt.
    return { ids: [], code: EXCLUDE_UNAVAILABLE, sinceMs: 0 };
  }
}

module.exports = {
  MAX_EXCLUDE_IDS,
  MAX_EXCLUDE_ID_CHARS,
  EXCLUDE_UNAVAILABLE,
  boundedExcludeIds,
  defaultDeliveredNoteIds,
  defaultCompactionTimeMs,
  resolveExcludeIds,
};
