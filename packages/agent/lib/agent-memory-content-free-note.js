'use strict';

// Extracted from lib/agent-memory-tools.js, which
// sits exactly on its file-size ratchet (lint/file-size.config.json#maxFileLines) and may not grow. Pure
// leaf: no requires, no state, no memda module edge — the ONE caller is
// lib/agent-memory-tools.js#executeRecall, which re-exports it under its old local name `_contentFreeNote`.
//
// The content-free identity of a canonical note that was selected but NOT delivered: id, revision,
// row status, kind, scope, provenance label and source ids. The readable content (assertion, summary,
// rationale, application condition) is deliberately absent — a caller that wants it either widens the
// budget or uses the explicit `memda_memory_read`.
function contentFreeNote(note) {
  return {
    id: note.id,
    revision: note.revision,
    status: note.status,
    kind: note.kind,
    scope: note.scope,
    provenance: note.provenance,
    sources: note.sources,
    // The retrieval provenance rides the content-free identity too; see brain/agent-memory-recall.js#_plannedRows.
    recall_provenance: note.recall_provenance || null,
    owner_assertion: true,
    // The ranking evidence travels on the CONTENT-FREE identity too — a note withheld by
    // the budget still reports where it ranked and what it scored, so a caller can see the selection
    // without the content. Both are carried verbatim from the store's note (never re-derived here).
    rank: Number.isInteger(note.rank) ? note.rank : null,
    score: Number.isFinite(note.score) ? note.score : null,
  };
}

module.exports = { contentFreeNote };
