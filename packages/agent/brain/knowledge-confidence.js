'use strict';

// The utility pass's
// ONE write, plus the narrow note-facts read it needs.
//
// Why a module of its own rather than a brain.js export: brain.js is size-FROZEN (5732 lines, lead
// ruling) and sits a handful of lines under its ceiling, so no code is added there.
//
// Why here (brain/) and not memory/: tests/knowledge-read-bounds.test.js keeps raw `knowledge` SQL
// inside the storage layer, and `memory/*` is NOT in its allow-list (SQL_OK_PREFIXES: brain.js,
// brain/, bin/, utils/, packages/shared/, scripts/, two lib/ files). Both readers below are raw `knowledge`
// SQL, so they live here — the layer every other knowledge-row primitive already lives in — and
// `memory/claim-utility.js` reaches them through an ordinary module import (the dependency ladder
// lets `memda` import anything; only `packages/agent/lib` is restricted).
//
// Both exports are deliberately narrow, and neither opens a connection: the caller's own `brain`
// binding / db handle is the one used, so a read-only-brained process cannot write through this
// module by accident (it reaches the write through loops/brain-write.js's owner route instead).

const AGENT_MEMORY_KEY = 'agent_memory';
// One statement per chunk of ids: SQLite's default variable ceiling (999 in the builds this project
// ships) is well above this, and a review pass never needs more than a few hundred note facts.
const ID_CHUNK = 200;

/** The `agent_memory` overlay of a knowledge row's `metadata_json`, or null when it has none. */
function agentMemoryOf(row) {
  const raw = row && row.metadata_json;
  if (typeof raw !== 'string' || !raw) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null; // expected: a row whose metadata_json is not JSON carries no agent_memory overlay
  }
  const overlay = parsed && typeof parsed === 'object' ? parsed[AGENT_MEMORY_KEY] : null;
  return overlay && typeof overlay === 'object' ? overlay : null;
}

/**
 * The note facts the utility pass needs, for a bounded set of ids: `id`, `status`,
 * `extraction_method`, `first_seen` and `metadata_json` — exactly the columns `memory/claim-utility.js`
 * reads, no more (the row's own `confidence` is read by `setKnowledgeConfidence` itself). Missing ids
 * are simply absent from the map. Returns a `Map<id, row>`; an empty/absent id set reads nothing.
 *
 * `first_seen` is why this cannot reuse the review path's existing `knowledgeNoteById`
 * (packages/shared/memory-review-note-reads.js): that read does not select it, and a judgment older than the
 * row it would score must not count.
 */
function readKnowledgeNoteFacts(db, ids) {
  const out = new Map();
  if (!db || typeof db.prepare !== 'function') return out;
  const wanted = [...new Set((Array.isArray(ids) ? ids : [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean))];
  for (let start = 0; start < wanted.length; start += ID_CHUNK) {
    const chunk = wanted.slice(start, start + ID_CHUNK);
    const rows = db.prepare(
      `SELECT id, status, extraction_method, first_seen, metadata_json
         FROM knowledge WHERE id IN (${chunk.map(() => '?').join(',')})`,
    ).all(...chunk);
    for (const row of rows) out.set(String(row.id), row);
  }
  return out;
}

/**
 * The utility pass's ONE write: `knowledge.confidence = ?` for one row.
 *
 * Refusals are values, never throws: `invalid_confidence` (not a finite 0..1), `not_found` (no such
 * row, or no db handle), `stated_rule_immutable` (the row's `agent_memory.origin` is `stated` — the
 * owner's own words are never re-scored). A value equal to the row's current confidence is reported
 * as `{ok:true, changed:false}` and performs NO statement.
 *
 * @param {object} brainHandle the brain module (or anything exposing `getDb()`)
 * @param {string} id
 * @param {number} confidence
 * @returns {{ok:true, id:string, confidence:number, changed:boolean}|{ok:false, reason:string}}
 */
function setKnowledgeConfidence(brainHandle, id, confidence) {
  const value = typeof confidence === 'number' ? confidence : Number(confidence);
  if (!Number.isFinite(value) || value < 0 || value > 1) return { ok: false, reason: 'invalid_confidence' };
  const rowId = typeof id === 'string' ? id.trim() : '';
  if (!rowId) return { ok: false, reason: 'not_found' };
  const db = brainHandle && typeof brainHandle.getDb === 'function' ? brainHandle.getDb() : null;
  if (!db || typeof db.prepare !== 'function') return { ok: false, reason: 'not_found' };
  const row = db.prepare('SELECT id, confidence, metadata_json FROM knowledge WHERE id = ?').get(rowId);
  if (!row) return { ok: false, reason: 'not_found' };
  const overlay = agentMemoryOf(row);
  if (overlay && overlay.origin === 'stated') return { ok: false, reason: 'stated_rule_immutable' };
  const current = typeof row.confidence === 'number' ? row.confidence : null;
  if (current === value) return { ok: true, id: rowId, confidence: value, changed: false };
  const result = db.prepare('UPDATE knowledge SET confidence = ? WHERE id = ?').run(value, rowId);
  return { ok: true, id: rowId, confidence: value, changed: Number(result && result.changes) > 0 };
}

module.exports = {
  AGENT_MEMORY_KEY,
  agentMemoryOf,
  readKnowledgeNoteFacts,
  setKnowledgeConfidence,
};
