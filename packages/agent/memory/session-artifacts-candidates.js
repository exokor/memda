'use strict';

// The session-artifacts candidate source for AUTOMATIC memory recall.
//
// The gap this closes: a session's own artifact work — a document it edited on an earlier day — was
// invisible to recall. A follow-up turn that asked to redo that same work in a new tab planned its
// queries, matched nothing in the BRAIN store and injected nothing, because no recall leg read the
// session's own ledger. (Every example in this file and its tests is synthetic.)
//
// This module reads CTM's `session_artifacts` ledger — the same physical DB as
// `conversation_text_items_v2`, i.e. a DIFFERENT DB from the brain's — through the one sanctioned
// direct-read seam (`memory/ctm-session-context.js#openCtmDb`, read-only + `query_only`) and the thin
// store that owns the table (`packages/ctm/lib/storage/session-artifacts-store.js`). Nothing here ever
// issues raw SQL against the table.
//
// Scope: the CALLER's own session id ONLY. A row of any other session is never a candidate. A row that
// matches neither the lexical query nor one of the planner's queries is not a candidate either — the
// session's full artifact list belongs to the listing surface, never recall's to dump.
//
// Fail-open by construction: a missing store module (a standalone install with no CTM checkout), a
// missing/never-created table (the store's ensure is a no-op when the table exists and throws
// SQLITE_READONLY when it does not — both answer "no rows"), and every read fault answer the empty
// list, so a session-artifacts leg can never cost a recall its other notes.

const envFlags = require('../lib/env-flags');

// The closed leg literal CTM's agent-memory-plan-fields.js#RECALL_LEGS admits as retrieval provenance
// for one of these candidates.
const CANDIDATE_LEG = 'session_artifacts';
const CANDIDATE_KIND = 'session_artifact';
const CANDIDATE_TITLE = 'Session artifacts';
const CANDIDATE_ID_PREFIX = 'sa:';
// The candidate cap for ONE turn: a follow-up needs the session's own recent work, not an inventory.
const MAX_CANDIDATES = 5;
const MAX_CONTEXT_CHARS = 200;
const MAX_SEARCHES = 4; // the lexical prompt plus the planner's <= 3 queries

function _envFlags() {
  return envFlags;
}

/** Kill switch (default ON in source): `MEMDA_RECALL_SESSION_ARTIFACTS=0` removes the leg. */
function sessionArtifactsRecallEnabled() {
  try {
    _envFlags().registerFlag('MEMDA_RECALL_SESSION_ARTIFACTS', {
      kind: 'bool',
      default: true,
      desc: 'Session-artifacts recall leg: on the automatic surface, offer the CALLER session\'s '
        + 'own artifact rows that match the prompt or one of the planner\'s queries as recall candidates. '
        + 'Default ON; 0 removes the leg entirely (no ledger read at all).',
    });
  } catch { /* expected: a conflicting re-register is already the flag owner's problem, never this read's */ }
  return _envFlags().boolFlag('MEMDA_RECALL_SESSION_ARTIFACTS', true);
}

// The store is required LAZILY and OPTIONALLY, by its WORKSPACE NAME (the cross-package rule): `npm ci`
// links `@memda/ctm` beside this package, and a standalone (create-memda) payload with no CTM checkout
// beside it answers no candidates rather than reaching into a layout.
function _loadStore() {
  try {
    return require('@memda/ctm/lib/storage/session-artifacts-store');
  } catch (error) {
    // EXPECTED ONLY for the store's own specifier: no CTM checkout beside this package means there is no
    // artifact ledger to read, which is "no candidates", never a failed recall. A MODULE_NOT_FOUND for
    // any OTHER module (something the store itself could not load) is a real fault: it rethrows to the
    // caller, which reports it and answers no candidates.
    const missing = /Cannot find module '([^']+)'/.exec(String(error && error.message));
    if (error && error.code === 'MODULE_NOT_FOUND' && missing && missing[1].endsWith('/storage/session-artifacts-store')) return null;
    throw error;
  }
}

// The one sanctioned read-only CTM DB opener. Imported lazily so a recall that never runs this leg pays
// nothing for it, and guarded because the opener REFUSES inside `CTM_PROCESS_ROLE` (a CTM-owned shell).
function _openDefaultDb() {
  try {
    return require('./ctm-session-context').openCtmDb({ readonly: true });
  } catch {
    /* expected: a direct read refused (CTM_PROCESS_ROLE) or unavailable -> no artifact ledger */
    return null;
  }
}

/** The candidate id CTM's ledger and the verifier both see: `sa:<session_id>:<artifact_key>`. */
function sessionArtifactNoteId(sessionId, artifactKey) {
  return `${CANDIDATE_ID_PREFIX}${String(sessionId || '')}:${String(artifactKey || '')}`;
}

/** The ledger row's own labels, parsed defensively — a malformed `labels_json` reads as no labels. */
function _labels(json) {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map((value) => String(value)).filter(Boolean) : [];
  } catch { /* expected: a malformed labels_json reads as no labels rather than throwing */ return []; }
}

function _day(ms) {
  const at = new Date(Number(ms));
  return Number.isFinite(at.getTime()) ? at.toISOString().slice(0, 10) : '';
}

/** The NEWEST context line of a row, capped — the store keeps at most three, newest last. */
function _newestContext(context) {
  const lines = String(context || '').split('\n').filter((line) => line.trim() !== '');
  return lines.length ? lines[lines.length - 1].trim().slice(0, MAX_CONTEXT_CHARS) : '';
}

/**
 * The one candidate line, in the pinned text shape:
 * `This session <action> <label or key> (<url or path>) on <YYYY-MM-DD>. Context: <newest line>`.
 */
function sessionArtifactText(row, now = Date.now) {
  const key = String(row && row.artifact_key ? row.artifact_key : '');
  const labels = _labels(row && row.labels_json);
  const label = labels.length ? labels[0] : key;
  const url = String((row && row.url) || '') || key;
  const action = String((row && row.action) || 'referenced');
  const at = Number.isFinite(row && row.last_seen_ms) ? row.last_seen_ms : now();
  const head = `This session ${action} ${label} (${url}) on ${_day(at)}.`;
  const context = _newestContext(row && row.context);
  return context ? `${head} Context: ${context}` : head;
}

/** One ledger row as a note-shaped verifier candidate (the shape `ownerProfileCandidates` established). */
function _candidateFor(row, { queryIndex, queryRank, now }) {
  const text = sessionArtifactText(row, now);
  return {
    id: sessionArtifactNoteId(row.session_id, row.artifact_key),
    revision: 1,
    status: 'active',
    kind: CANDIDATE_KIND,
    summary: text,
    why: null,
    how_to_apply: null,
    scope: null,
    sources: [],
    provenance: null,
    title: CANDIDATE_TITLE,
    text,
    // The retrieval provenance CTM's ledger stores: the closed leg, the planner-query INDEX (null for the
    // lexical prompt, exactly as the brain leg spells it) and this row's 1-based position. Never the
    // query TEXT.
    recall_provenance: { leg: CANDIDATE_LEG, query_index: queryIndex, query: null, query_rank: queryRank },
  };
}

// The searches to run, de-duplicated and bounded: the lexical prompt first, then the planner's own
// queries. `null`/absent queries is the lexical-only case.
function _searches(query, queries) {
  const out = [];
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text && !out.includes(text) && out.length < MAX_SEARCHES) out.push(text);
  };
  push(query);
  if (Array.isArray(queries)) for (const entry of queries) push(entry);
  return out;
}

/**
 * The caller's own session artifacts that match one of the searches, as note-shaped candidates.
 *
 * @param {{sessionId: string, query?: string, queries?: string[]|null, limit?: number,
 *          store?: object|null, openDb?: Function|null, now?: Function}} args
 * @returns {Array<object>} candidates in search order; `[]` when the flag is off, the session is
 *   unresolved, nothing matches, or the ledger cannot be read.
 */
function sessionArtifactCandidates({ sessionId, query = '', queries = null, limit = MAX_CANDIDATES, store = null, openDb = null, now = Date.now } = {}) {
  if (!sessionArtifactsRecallEnabled()) return [];
  const session = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!session) return [];
  const searches = _searches(query, queries);
  if (!searches.length) return [];
  const storeModule = store || _loadStore();
  if (!storeModule || typeof storeModule.searchArtifacts !== 'function') return [];
  const cap = Math.max(1, Math.min(MAX_CANDIDATES, Number(limit) || MAX_CANDIDATES));
  const owned = openDb ? null : _openDefaultDb();
  const db = openDb ? openDb() : (owned ? owned.db : null);
  if (!db) return [];
  const seen = new Set();
  const out = [];
  try {
    for (let index = 0; index < searches.length; index += 1) {
      if (out.length >= cap) break;
      let rows = [];
      try {
        rows = storeModule.searchArtifacts(db, { query: searches[index], limit: cap, sessionIds: [session] });
      } catch {
        /* expected: a missing table (or an unreadable ledger) answers "no rows", never a failed recall */
        rows = [];
      }
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (out.length >= cap) break;
        // The caller's OWN session only — a row of any other session is never a candidate, whatever the
        // store was asked for.
        if (!row || String(row.session_id || '') !== session) continue;
        const key = String(row.artifact_key || '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(_candidateFor(row, {
          queryIndex: index === 0 ? null : index - 1,
          queryRank: out.length + 1,
          now,
        }));
      }
    }
    return out;
  } finally {
    if (owned && typeof owned.close === 'function') {
      try { owned.close(); } catch { /* expected: a fixture handle is closed exactly once */ }
    }
  }
}

module.exports = {
  CANDIDATE_LEG,
  CANDIDATE_KIND,
  CANDIDATE_TITLE,
  CANDIDATE_ID_PREFIX,
  MAX_CANDIDATES,
  MAX_CONTEXT_CHARS,
  sessionArtifactsRecallEnabled,
  sessionArtifactNoteId,
  sessionArtifactText,
  sessionArtifactCandidates,
};
