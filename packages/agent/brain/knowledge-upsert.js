'use strict';

// Write-side primitives for consolidate-on-write.
//   findKnowledgeByNormalizedKey — active rows whose subject/predicate differ from the entry's only by
//                                  case or whitespace; bounded, served by idx_knowledge_active_subject.
//   findKnowledgeByEntity        — active rows linked to a subject entity; bounded, idx_knowledge_subject_entity.
//   upsertKnowledgeWithVerdict   — apply one CONFIRM / SUPERSEDE / ADD verdict (extraction/consolidation.js).
// Built like brain/knowledge-search.js: a factory over the brain functions it needs.

const MAX_LIMIT = 200;
const MAX_SOURCE_IDS = 20;

function _limit(limit) {
  const n = Number(limit);
  return Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(n))) : 40;
}

function _forms(value) {
  const raw = String(value ?? '');
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return [...new Set([raw, collapsed, collapsed.toLowerCase()])];
}

// The index is (status, subject, predicate) with binary collation, so case/whitespace variants are
// enumerated as IN-list members rather than wrapped in lower(), which would defeat the index.
function buildNormalizedKeySql(subjectCount, predicateCount) {
  const marks = (n) => new Array(n).fill('?').join(',');
  return `SELECT * FROM knowledge WHERE status = 'active' AND subject IN (${marks(subjectCount)}) AND predicate IN (${marks(predicateCount)}) ORDER BY confidence DESC LIMIT ?`;
}

function _parseIds(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch { return []; /* expected: a legacy row with unparseable source_memory_ids merges as empty */ }
}

function createKnowledgeUpsertModule({ getDb, getKnowledge, insertKnowledge, supersedeKnowledge, confirmKnowledge }) {
  function findKnowledgeByNormalizedKey(subject, predicate, { limit } = {}) {
    if (!subject || !predicate) return [];
    const subjects = _forms(subject);
    const predicates = _forms(predicate);
    return getDb().prepare(buildNormalizedKeySql(subjects.length, predicates.length)).all(...subjects, ...predicates, _limit(limit));
  }

  function findKnowledgeByEntity(entityId, { limit } = {}) {
    if (!entityId) return [];
    return getDb().prepare("SELECT * FROM knowledge WHERE subject_entity_id = ? AND status = 'active' ORDER BY last_confirmed DESC LIMIT ?").all(entityId, _limit(limit));
  }

  function _insertable(entry) {
    return {
      category: entry.category,
      subject: entry.subject,
      predicate: entry.predicate,
      object: entry.object,
      confidence: entry.confidence ?? 0.5,
      source_memory_ids: typeof entry.source_memory_ids === 'string' ? entry.source_memory_ids : JSON.stringify(entry.source_memory_ids || []),
      ...(entry.metadata_json ? { metadata_json: entry.metadata_json } : {}),
      ...(entry.extraction_method ? { extraction_method: entry.extraction_method } : {}),
    };
  }

  function _confirm(entry, targetId) {
    const existing = getKnowledge(targetId);
    if (!existing || existing.status !== 'active') return null; // vanished or superseded between the read and the commit: caller ADDs, never re-activates it
    confirmKnowledge(targetId); // status, last_confirmed, valid_to, times_confirmed + shadow write, log, event
    const merged = [..._parseIds(existing.source_memory_ids)];
    for (const id of _parseIds(entry.source_memory_ids)) if (!merged.includes(id)) merged.push(id);
    // These two bookkeeping columns are not mirrored to the PG shadow.
    getDb().prepare('UPDATE knowledge SET confidence = MAX(COALESCE(confidence, 0), ?), source_memory_ids = ? WHERE id = ?')
      .run(entry.confidence ?? 0.5, JSON.stringify(merged.slice(-MAX_SOURCE_IDS)), targetId);
    return { id: targetId, verdict: 'confirmed', supersededIds: [], skippedOldIds: 0 };
  }

  // verdict: {kind:'CONFIRM', targetId} | {kind:'SUPERSEDE', oldIds} | {kind:'ADD'}. A superseded id that is
  // missing or no longer active is skipped and counted — never thrown (a hallucinated id must not
  // roll back the whole think batch).
  function upsertKnowledgeWithVerdict(entry, verdict = { kind: 'ADD' }) {
    if (verdict.kind === 'CONFIRM') {
      const confirmed = _confirm(entry, verdict.targetId);
      if (confirmed) return confirmed;
    }
    const { id } = insertKnowledge(_insertable(entry));
    if (verdict.kind !== 'SUPERSEDE') return { id, verdict: 'added', supersededIds: [], skippedOldIds: 0 };
    const supersededIds = [];
    let skippedOldIds = 0;
    for (const oldId of verdict.oldIds || []) {
      const old = getKnowledge(oldId);
      if (!old || old.status !== 'active') { skippedOldIds += 1; continue; }
      supersedeKnowledge(oldId, id);
      supersededIds.push(oldId);
    }
    return { id, verdict: 'superseded', supersededIds, skippedOldIds };
  }

  return { findKnowledgeByNormalizedKey, findKnowledgeByEntity, upsertKnowledgeWithVerdict };
}

module.exports = createKnowledgeUpsertModule;
module.exports.buildNormalizedKeySql = buildNormalizedKeySql;
