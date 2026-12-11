'use strict';

// test-reach remedy (tools/test-reach-lint.js hubFilesOver25Pct): the canonical corpus-row note
// normaliser, moved VERBATIM out of `./corpus.js`.
//
// WHY IT MOVED. `./corpus.js` requires `../../brain`, `../../loops/brain-custom-writes` and
// `../../tests/helpers/temp-brain-db` — all of which reach a hub in the merged tree. The study
// rules need ONLY `corpusNote` (the corpus id -> note-type join), so requiring the whole corpus module
// pulled that hub into the rules leaf's unit test and pushed the hub over the 25 % ceiling. This leaf
// is pure over its input (JSON.parse, String, Number) and requires nothing at all.
//
// NOT A SECOND COPY. `./corpus.js` requires this module and re-exports `corpusNote` unchanged, so
// every existing caller is untouched and the body lives in exactly ONE file. Same shape
// `shared/agent-memory-accept-support.js`'s own extraction follows.

/**
 * ONE corpus row → the canonical note shape. A frozen row keeps its own `metadata_json` and is
 * inserted RAW from it; this canonical shape is what `_insertNote`'s write-door path wants for
 * a SYNTHETIC note that carries no `metadata_json` of its own.
 *
 * Stores a RAW knowledge row (`SELECT *`), whose agent-memory scope lives in
 * `metadata_json.agent_memory.scope` (`brain/agent-memory.js`: "conditions, scope and evidence live in
 * `metadata_json.agent_memory`"). The write door wants `{key, summary, body, type, repository_id,
 * session_id, created_at_ms}`. The join lives HERE, not in each caller, so every consumer of a frozen
 * set rebuilds its notes identically — the eval replay today, and any future reader.
 *
 * `created_at_ms` falls back to 0 for a row that does not carry one: a frozen `corpus.jsonl` row dates
 * itself by `first_seen`/`valid_from`, not by `created_at_ms`, so such a row is eligible from the first
 * turn. The chronological rule still governs every row that DOES carry a timestamp.
 *
 * @param {object} row a raw knowledge row, or an already-canonical note (idempotent)
 * @returns {object|null} the canonical note, or null when the row has no id
 */
function corpusNote(row) {
  if (!row || row.id === undefined) return null;
  let meta = {};
  if (typeof row.metadata_json === 'string' && row.metadata_json.trim()) {
    try { meta = (JSON.parse(row.metadata_json) || {}).agent_memory || {}; } catch { /* expected: a hand-edited JSON column reads as no metadata */ }
  }
  const scope = meta.scope && typeof meta.scope === 'object' ? meta.scope : {};
  const body = meta.body || row.body || row.object || row.summary || row.subject || '';
  // An AGENT note's real scope (kind + id) rides through UNCHANGED. Leaving it out of the
  // canonical shape made `_insertNote`'s fallback (`note.scope_kind || note.scope.kind || 'repository'`)
  // FLATTEN a global/session agent note to a repository scope — a global owner note then failed the
  // write door's `scope_not_permitted` (or, worse, was written under the wrong axis). A scope is
  // carried only when the metadata declares a non-empty kind, so a raw generic row and an
  // already-canonical note both keep exactly the shape they had.
  const agentScope = typeof scope.kind === 'string' && scope.kind ? { kind: scope.kind, id: scope.id } : null;
  return {
    ...row,
    ...(agentScope ? { scope: agentScope } : {}),
    key: meta.key || row.key || row.predicate || String(row.id),
    type: meta.type || row.type || row.category || 'preference',
    summary: meta.summary || row.summary || body.slice(0, 120),
    body,
    repository_id: scope.kind === 'repository' ? scope.id : (row.repository_id || null),
    session_id: scope.kind === 'session' ? scope.id : (row.session_id || null),
    created_at_ms: Number.isFinite(row.created_at_ms) ? row.created_at_ms : 0,
  };
}

module.exports = { corpusNote };
