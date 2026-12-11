'use strict';

const { randomUUID: uuidv4 } = require('node:crypto'); const { deterministicMemoryId } = require('./deterministic-id');
const conversationProjectionV2 = require('../memory/conversation-projection-v2');
const { EXTRACTABLE_PREDICATE, EXTRACTABLE_PARAMS } = require('./knowledge-categories');
// The context-only "current state, not stale hand-offs" lineage policy (eligibility + the one
// shared window CTE). Pure SQL-shaping module: it owns the predicates, never the caller's values.
const currentStateMemory = require('./current-state-memory');
// The ONE brand-family reader. The two journal predicates below bind their source list from
// it rather than spelling a literal, so the export's rewrite cannot make a peer spelling invisible.
const { tolerantSpellings } = require('@memda/shared/brand-family');
// The residual single-literal readers below take their source spellings from that same reader
// through these shapers, owned by brain/current-state-memory.js beside the note on the partial
// indexes whose own predicate names `source` (and why the pin is emitted only while the window is
// shut). Closed, each shaper renders the literal the site spelt before, byte for byte.
const { sourcePredicate, codingSessionExclusion, partialIndexPin: sourcePin } = currentStateMemory;

// Extracted from brain.js.
// Memory CRUD domain. Byte-identical bodies to the original brain.js copy;
// getDb/getKv/_tableExists/_shadowPrimaryStart/_stripNoise/findEntityFuzzy/
// registerPromptArtifactProvenance (from brain/conversation.js) and
// PROJECT_JOURNAL_OPEN_WORK_LIMIT (from brain/migrations.js) are injected via
// createMemoriesModule(deps) — no second db singleton.
//
// _memoriesFtsAvailable is a per-open-db probe cache; initDb()/initReadonlyDb()
// in brain.js reset it to null on every (re)open. Since it's private module state
// here (not a shared global), that reset is exposed as resetMemoriesFtsProbe()
// instead of brain.js poking the variable directly — same effect, same call sites.
function createMemoriesModule({
  getDb,
  getKv,
  logWrite,
  _emitBrainEvent,
  _kvShadow,
  _tableExists,
  _shadowPrimaryStart,
  _stripNoise,
  findEntityFuzzy,
  registerPromptArtifactProvenance,
  PROJECT_JOURNAL_OPEN_WORK_LIMIT,
}) {
// -- Memory CRUD --

function insertMemory(mem) {
  const primaryStart = _shadowPrimaryStart();
  if (!mem.source) throw new Error('Memory requires source');
  if (!mem.memory_type) throw new Error('Memory requires memory_type');
  if (!mem.content) throw new Error('Memory requires content');
  if (!mem.timestamp) throw new Error('Memory requires timestamp');

  // Dedup: if source+source_id already exists, skip
  if (mem.source_id) {
    const existing = getDb().prepare(
      'SELECT id FROM memories WHERE source = ? AND source_id = ?'
    ).get(mem.source, mem.source_id);
    if (existing) {
      if (mem.provenance) {
        registerPromptArtifactProvenance({
          ...mem.provenance,
          artifactStore: 'memories',
          artifactType: mem.memory_type,
          artifactId: existing.id,
        });
      }
      mirrorMemoryToShadow(existing.id, { primaryStart, durable: false });
      return null;
    }
  }

  // Strip noise from content at ingestion time (preserves raw in content_raw)
  const cleanContent = _stripNoise ? _stripNoise(mem.content) : mem.content;
  // Only persist content_raw when it actually differs from the stored content; otherwise
  // NULL and readers fall back via `content_raw ?? content`. Avoids duplicating the text
  // for every memory whose raw == content (the common no-noise-stripped case).
  const _effectiveRaw = mem.content_raw || mem.content;
  const _rawToStore = _effectiveRaw === cleanContent ? null : _effectiveRaw;

  const id = mem.source_id ? deterministicMemoryId(mem.source, mem.source_id) : uuidv4(); // Same item, same id on every machine
  const ingestedAt = String(mem.ingested_at || new Date().toISOString());
  const triggerHint = _memoryRecallHint(mem.metadata);
  // occurred_at_ms is the sortable form of `timestamp` (which
  // is a free-form ISO or RFC-2822 string depending on the source channel), for the
  // redesign's chronology readers. NULL when the string is not parseable.
  const occurredAtMsRaw = Date.parse(String(mem.timestamp));
  const occurredAtMs = Number.isFinite(occurredAtMsRaw) ? occurredAtMsRaw : null;
  const db = getDb();
  const write = () => {
    const result = db.prepare(`
      INSERT OR IGNORE INTO memories (id, source, source_id, source_channel, memory_type, direction, participants, subject, content, content_raw, metadata, importance, timestamp, ingested_at, trigger_hint, occurred_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, mem.source, mem.source_id || null, mem.source_channel || null,
      mem.memory_type, mem.direction || null, mem.participants || null,
      mem.subject || null, cleanContent, _rawToStore,
      mem.metadata || null, mem.importance ?? 0.5, mem.timestamp, ingestedAt, triggerHint,
      occurredAtMs
    );
    if (result.changes && mem.provenance) {
      registerPromptArtifactProvenance({
        ...mem.provenance,
        artifactStore: 'memories',
        artifactType: mem.memory_type,
        artifactId: id,
      });
    }
    return result;
  };
  const result = mem.provenance && !db.inTransaction ? db.transaction(write).immediate() : write();
  if (result.changes === 0) {
    const existing = mem.source_id ? getDb().prepare(
      'SELECT id FROM memories WHERE source = ? AND source_id = ?'
    ).get(mem.source, mem.source_id) : null;
    if (existing) mirrorMemoryToShadow(existing.id, { primaryStart, durable: false });
    return null;
  }
  logWrite('insert', 'memories', { id, source: mem.source, subject: mem.subject });
  _emitBrainEvent('memory:insert', { id, source: mem.source, memory_type: mem.memory_type, subject: mem.subject, timestamp: mem.timestamp });
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id);
  _kvShadow.recordWrite('insertMemory', [row || { ...mem, id, content: cleanContent, content_raw: _rawToStore }, id], { primaryStart });
  return { id };
}

function updateMemoryMetadata(id, metadata) {
  const primaryStart = _shadowPrimaryStart();
  const value = typeof metadata === 'string' ? metadata : JSON.stringify(metadata || {});
  const result = getDb().prepare('UPDATE memories SET metadata = ?, trigger_hint = ? WHERE id = ?')
    .run(value, _memoryRecallHint(value), id);
  if (result.changes) {
    const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id);
    _kvShadow.recordWrite('updateMemoryMetadata', [id, value], { primaryStart });
    _emitBrainEvent('memory:update', { id, field: 'metadata' });
    return row || null;
  }
  return null;
}

function supersedeOpenCodingJournals(subject, supersededBy, supersededAt = new Date().toISOString()) {
  const sessionId = String(subject || '').trim();
  const successorId = String(supersededBy || '').trim();
  if (!sessionId || !successorId) return 0;
  const timestamp = String(supersededAt || new Date().toISOString());
  const primaryStart = _shadowPrimaryStart();
  // Both source expressions are BOUND, never a second SQL literal list, so a mixed store's
  // peer-spelled journal rows are seen — and superseded — beside this build's own. The index
  // predicate no longer names `source` (migration 113 / brain/schema.js), which is what makes a
  // bound list legal under `INDEXED BY`. `source = '<own>'` is strictly narrower than the IN list,
  // so the two clauses move together.
  const codingSpellings = tolerantSpellings('memda-coding');
  const journalSpellings = [...new Set([...codingSpellings, ...tolerantSpellings('memda-diary')])];
  const codingPlaceholders = codingSpellings.map(() => '?').join(', ');
  const journalPlaceholders = journalSpellings.map(() => '?').join(', ');
  const result = getDb().prepare(`
    WITH head AS (
      SELECT source_id, timestamp
        FROM memories INDEXED BY idx_memories_session_summary
       WHERE archived_at IS NULL
         AND source IN (${journalPlaceholders})
         AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary')
         AND source IN (${codingPlaceholders})
         AND memory_type = 'coding_journal'
         AND subject = ?
         AND COALESCE(source_id, '') <> ''
         AND json_valid(COALESCE(metadata, '{}'))
         AND json_type(COALESCE(metadata, '{}')) = 'object'
         AND COALESCE(json_extract(metadata, '$.superseded_by'), '') = ''
       ORDER BY timestamp DESC, (source_id = ?) DESC, source_id DESC
       LIMIT 1
    )
    UPDATE memories INDEXED BY idx_memories_session_summary
       SET metadata = json_set(
         metadata,
         '$.superseded_by', (SELECT source_id FROM head),
         '$.superseded_at', COALESCE((SELECT timestamp FROM head), ?),
         '$.open_work_status', 'superseded'
       )
     WHERE archived_at IS NULL
       AND source IN (${journalPlaceholders})
       AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary')
       AND source IN (${codingPlaceholders})
       AND memory_type = 'coding_journal'
       AND subject = ?
       AND EXISTS (SELECT 1 FROM head)
       AND COALESCE(source_id, '') <> (SELECT source_id FROM head)
       AND json_valid(COALESCE(metadata, '{}'))
       AND json_type(COALESCE(metadata, '{}')) = 'object'
       AND COALESCE(json_extract(metadata, '$.superseded_by'), '') = ''
       AND ((json_type(metadata, '$.blockers') = 'array'
             AND json_array_length(metadata, '$.blockers') > 0)
         OR (json_type(metadata, '$.nextSteps') = 'array'
             AND json_array_length(metadata, '$.nextSteps') > 0))
  `).run(...journalSpellings, ...codingSpellings, sessionId, successorId, timestamp,
    ...journalSpellings, ...codingSpellings, sessionId);
  _kvShadow.recordWrite(
    'supersedeOpenCodingJournals',
    [sessionId, successorId, timestamp],
    { primaryStart },
  );
  return result.changes;
}

function updateMemory(id, patch = {}) {
  const primaryStart = _shadowPrimaryStart();
  const allowed = ['content', 'subject', 'metadata', 'timestamp', 'importance'];
  const fields = [];
  const params = [];
  for (const field of allowed) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
    if (field === 'metadata') {
      const value = typeof patch.metadata === 'string' ? patch.metadata : JSON.stringify(patch.metadata || {});
      fields.push('metadata = ?', 'trigger_hint = ?');
      params.push(value, _memoryRecallHint(value));
    } else {
      fields.push(`${field} = ?`);
      params.push(patch[field]);
      if (field === 'content') fields.push('content_raw = NULL');
    }
  }
  if (!fields.length) return getMemory(id);
  params.push(id);
  const result = getDb().prepare(`UPDATE memories SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  if (!result.changes) return null;
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id) || null;
  _kvShadow.recordWrite('updateMemory', [id, patch], { primaryStart });
  _emitBrainEvent('memory:update', { id, field: 'record' });
  return row;
}

function archiveMemory(id, { archivedAt = new Date().toISOString(), reason = '' } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const transaction = getDb().transaction(() => {
    const current = getDb().prepare('SELECT metadata FROM memories WHERE id = ?').get(id);
    if (!current) return null;
    let metadata;
    try { metadata = JSON.parse(current.metadata || '{}'); } catch { metadata = {}; }
    const value = JSON.stringify({
      ...metadata,
      archive_reason: String(reason || metadata.archive_reason || '').slice(0, 240),
      archived_at: archivedAt,
    });
    getDb().prepare('UPDATE memories SET archived_at = ?, metadata = ?, trigger_hint = ? WHERE id = ?')
      .run(archivedAt, value, _memoryRecallHint(value), id);
    return getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id) || null;
  });
  // SELECT precedes the UPDATE inside this transaction — BEGIN IMMEDIATE takes the
  // write lock upfront instead of upgrading from a read lock mid-transaction.
  const row = transaction.immediate();
  if (!row) return null;
  _kvShadow.recordWrite('archiveMemory', [id, { archivedAt, reason }], { primaryStart });
  _emitBrainEvent('memory:update', { id, field: 'archived_at' });
  return row;
}

function _memoryRecallHint(metadata) {
  try {
    const parsed = typeof metadata === 'string' ? JSON.parse(metadata || '{}') : (metadata || {});
    return String(parsed?.trigger_hint || '').trim();
  } catch {
    return '';
  }
}

function mirrorMemoryToShadow(id, opts = {}) {
  if (!id) return false;
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!row) return false;
  _kvShadow.recordWrite('insertMemory', [row, row.id], {
    primaryStart: opts.primaryStart || _shadowPrimaryStart(),
    durable: opts.durable !== false,
  });
  return true;
}

function getMemory(id) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id) || null;
  // content_raw is NULL when identical to content (dedup); present it as the effective raw.
  if (row && row.content_raw == null) row.content_raw = row.content;
  _kvShadow.recordRead('getMemory', [id], row, { primaryStart });
  return row;
}

// extractionRetryable (think loop): pending, or failed with 1..2 attempts. Legacy failed rows
// (attempts 0/NULL) stay failed so the paid think loop does not re-run them. Distinct from
// extractionStatus:'pending', whose meaning other callers rely on.
const MAX_EXTRACTION_ATTEMPTS = 3;

function listMemories({ source, since, extractionStatus, extractionRetryable, memoryType, subject, limit } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const conditions = ['archived_at IS NULL'];
  const params = [];

  if (source) {
    conditions.push('source = ?');
    params.push(source);
  }
  if (since) {
    conditions.push('timestamp >= ?');
    params.push(since);
  }
  if (extractionStatus) {
    conditions.push('extraction_status = ?');
    params.push(extractionStatus);
  }
  if (extractionRetryable) {
    conditions.push("(extraction_status = 'pending' OR (extraction_status = 'failed' AND extraction_attempts BETWEEN 1 AND ?))");
    params.push(MAX_EXTRACTION_ATTEMPTS - 1);
    conditions.push(EXTRACTABLE_PREDICATE);
    params.push(...EXTRACTABLE_PARAMS);
  }
  if (memoryType) {
    conditions.push('memory_type = ?');
    params.push(memoryType);
  }
  if (subject) {
    conditions.push('subject = ?');
    params.push(subject);
  }

  let sql = 'SELECT * FROM memories';
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY timestamp DESC';
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }

  const rows = getDb().prepare(sql).all(...params);
  _kvShadow.recordRead('listMemories', [{ source, since, extractionStatus, extractionRetryable, memoryType, subject, limit }], rows, { primaryStart });
  return rows;
}

// Pending memories outside the extraction allowlist (think marks them 'skipped'); ids only.
function listMemoriesToSkipExtraction({ limit = 200 } = {}) {
  return getDb().prepare(`SELECT id FROM memories WHERE extraction_status = 'pending' AND archived_at IS NULL AND NOT (${EXTRACTABLE_PREDICATE}) LIMIT ?`)
    .all(...EXTRACTABLE_PARAMS, Math.min(Math.max(Number(limit) || 200, 1), 1000)).map((row) => row.id);
}

function listMemoryConsolidationCandidates({ limit = 500 } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const bounded = Math.min(Math.max(Number(limit) || 500, 1), 500);
  const rows = getDb().prepare(`
    SELECT *
      FROM memories${sourcePin('idx_memories_consolidation_pending', 'memda-coding', 'memda-diary')}
     WHERE archived_at IS NULL AND consolidated_at IS NULL
       AND ((${sourcePredicate('source', 'memda-coding')} AND memory_type = 'coding_journal')
         OR (${sourcePredicate('source', 'memda-diary')} AND memory_type = 'agent_diary'))
     ORDER BY ingested_at ASC, id ASC
     LIMIT ?
  `).all(bounded);
  _kvShadow.recordRead('listMemoryConsolidationCandidates', [{ limit: bounded }], rows, { primaryStart });
  return rows;
}

function markMemoryConsolidated(id, consolidatedAt = new Date().toISOString()) {
  const primaryStart = _shadowPrimaryStart();
  const changed = getDb().prepare(
    'UPDATE memories SET consolidated_at = ? WHERE id = ? AND consolidated_at IS NULL'
  ).run(String(consolidatedAt), id);
  if (!changed.changes) return null;
  const row = getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id) || null;
  _kvShadow.recordWrite('markMemoryConsolidated', [id, String(consolidatedAt)], { primaryStart });
  return row;
}

function getProjectMemorySummary(repoKey) {
  const primaryStart = _shadowPrimaryStart();
  const key = String(repoKey || '');
  if (!key) return null;
  // Follow-up: a peer-spelled summary row (`memda-consolidation`) was invisible to this reader
  // while the window is open. `idx_memories_project_summary` is a partial index whose own predicate
  // names `source` literally (brain/schema.js:204-205), so `sourcePin` drops the pin while the window
  // is open (see its note in current-state-memory.js) and the pair is byte-identical when shut.
  const row = getDb().prepare(`
    SELECT * FROM memories${sourcePin('idx_memories_project_summary', 'memda-consolidation')}
     WHERE archived_at IS NULL AND ${sourcePredicate('source', 'memda-consolidation')}
       AND memory_type = 'project_memory_summary' AND source_channel = ?
     LIMIT 1
  `).get(key) || null;
  _kvShadow.recordRead('getProjectMemorySummary', [key], row, { primaryStart });
  return row;
}

function listStaleUnrecalledJournals(cutoff, { limit = 100 } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const normalizedCutoff = String(cutoff || '');
  const bounded = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const rows = getDb().prepare(`
    SELECT * FROM memories${sourcePin('idx_memories_stale_unrecalled', 'memda-coding', 'memda-diary')}
     WHERE archived_at IS NULL
       AND ((${sourcePredicate('source', 'memda-coding')} AND memory_type = 'coding_journal')
         OR (${sourcePredicate('source', 'memda-diary')} AND memory_type = 'agent_diary'))
       AND COALESCE(last_accessed, timestamp) < ?
     ORDER BY COALESCE(last_accessed, timestamp) ASC, id ASC
     LIMIT ?
  `).all(normalizedCutoff, bounded);
  _kvShadow.recordRead('listStaleUnrecalledJournals', [normalizedCutoff, { limit: bounded }], rows, { primaryStart });
  return rows;
}

function archiveMemoryIfUnrecalled(id, { cutoff, archivedAt = new Date().toISOString(), reason = '' } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const row = getDb().transaction(() => {
    const current = getDb().prepare('SELECT metadata FROM memories WHERE id = ?').get(id);
    if (!current) return null;
    let metadata;
    try { metadata = JSON.parse(current.metadata || '{}'); } catch { metadata = {}; }
    const value = JSON.stringify({ ...metadata, archive_reason: String(reason).slice(0, 240), archived_at: archivedAt });
    const changed = getDb().prepare(`
      UPDATE memories SET archived_at = ?, metadata = ?, trigger_hint = ?
       WHERE id = ? AND archived_at IS NULL
         AND ((${sourcePredicate('source', 'memda-coding')} AND memory_type = 'coding_journal')
           OR (${sourcePredicate('source', 'memda-diary')} AND memory_type = 'agent_diary'))
         AND COALESCE(last_accessed, timestamp) < ?
    `).run(archivedAt, value, _memoryRecallHint(value), id, String(cutoff || ''));
    return changed.changes ? getDb().prepare('SELECT * FROM memories WHERE id = ?').get(id) : null;
  // SELECT precedes the UPDATE inside this transaction — BEGIN IMMEDIATE takes the
  // write lock upfront instead of upgrading from a read lock mid-transaction.
  }).immediate();
  if (row) _kvShadow.recordWrite('archiveMemoryIfUnrecalled', [id, { cutoff, archivedAt, reason }], { primaryStart });
  return row;
}

function listDailyCodingJournals(day, { limit = 40 } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const normalizedDay = String(day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDay)) return [];
  const start = `${normalizedDay}T00:00:00.000Z`;
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return [];
  const end = new Date(startMs + 24 * 60 * 60 * 1000).toISOString();
  const bounded = Math.min(Math.max(Number(limit) || 40, 1), 200);
  const rows = getDb().prepare(`
    SELECT * FROM (
      SELECT *
        FROM memories${sourcePin('idx_memories_daily_journal', 'memda-coding')}
       WHERE archived_at IS NULL
         AND ${sourcePredicate('source', 'memda-coding')}
         AND memory_type = 'coding_journal'
         AND timestamp >= ? AND timestamp < ?
       ORDER BY timestamp DESC, id DESC
       LIMIT ?
    )
    ORDER BY timestamp ASC, id ASC
  `).all(start, end, bounded);
  _kvShadow.recordRead('listDailyCodingJournals', [normalizedDay, { limit: bounded }], rows, { primaryStart });
  return rows;
}

function getProjectJournalMemories(repoKey, { recentLimit = 5 } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const key = String(repoKey || '');
  if (!key) return [];
  const limit = Math.min(Math.max(Number(recentLimit) || 5, 1), 50);
  const rows = getDb().prepare(`
    WITH eligible AS (
      SELECT *
        FROM memories${sourcePin('idx_memories_project_journal', 'memda-coding')}
       WHERE archived_at IS NULL
         AND ${sourcePredicate('source', 'memda-coding')}
         AND memory_type = 'coding_journal'
         AND source_channel = ?
         AND json_valid(COALESCE(metadata, '{}'))
         AND COALESCE(json_extract(metadata, '$.provenance'), '') != 'tool'
         AND COALESCE(json_extract(metadata, '$.superseded_by'), '') = ''
    ), recent AS (
      SELECT id FROM eligible ORDER BY timestamp DESC, id DESC LIMIT ?
    ), open_work AS (
      SELECT id FROM eligible
       WHERE (json_type(metadata, '$.blockers') = 'array' AND json_array_length(metadata, '$.blockers') > 0)
          OR (json_type(metadata, '$.nextSteps') = 'array' AND json_array_length(metadata, '$.nextSteps') > 0)
       ORDER BY timestamp DESC, id DESC
       LIMIT ?
    ), picked AS (
      SELECT id FROM recent
      UNION
      SELECT id FROM open_work
    )
    SELECT eligible.*
      FROM eligible JOIN picked USING (id)
     ORDER BY timestamp DESC, id DESC
  `).all(key, limit, PROJECT_JOURNAL_OPEN_WORK_LIMIT);
  _kvShadow.recordRead('getProjectJournalMemories', [key, { recentLimit: limit }], rows, { primaryStart });
  return rows;
}

function getSessionMemorySummaries(sessionAliases, { limit = 50, current_state = false } = {}) {
  // The selection (both modes — historical per-alias page, and the context-only latest-state
  // per lineage) lives in brain/current-state-memory.js so this wire stays one delegation.
  const primaryStart = _shadowPrimaryStart();
  const rows = currentStateMemory.sessionMemorySummaryRows(getDb(), sessionAliases, { limit, current_state });
  _kvShadow.recordRead('getSessionMemorySummaries', [sessionAliases, { limit, current_state }], rows, { primaryStart });
  return rows;
}

// COUNT variant of listMemories: callers that only need `.length` no longer materialize
// every matching row (with content blobs) — counts in the DB instead (350k-row brain).
function countMemories({ source, since, extractionStatus } = {}) {
  const conditions = ['archived_at IS NULL'];
  const params = [];
  if (source) { conditions.push('source = ?'); params.push(source); }
  if (since) { conditions.push('timestamp >= ?'); params.push(since); }
  if (extractionStatus) { conditions.push('extraction_status = ?'); params.push(extractionStatus); }
  const sql = 'SELECT count(*) AS c FROM memories WHERE ' + conditions.join(' AND ');
  return getDb().prepare(sql).get(...params).c;
}

// Low-signal words + the free-text tokenizer live in brain/current-state-memory.js so the ordinary
// search and the context-only state selection tokenize a query IDENTICALLY (one implementation, no
// drift). Exported under the same names this module always exposed.
const _MEMORY_STOPWORDS = currentStateMemory.MEMORY_STOPWORDS;
const _memoryQueryTerms = currentStateMemory.memoryQueryTerms;

// Lexical memory search. Matches a memory if it contains ANY of the high-signal
// terms (OR), then ranks by how many distinct terms it matched (so all-terms hits
// rank above any-term hits) and recency. This keeps recall high for multi-word /
// natural-language queries while preserving precision at the top of the list.
// FTS5 fast path for the canonical search API. The historical implementation
// was a full-table `LIKE '%term%'` scan — non-sargable, materializing content
// blobs across a ~400k-row memories table on EVERY search (including the MCP
// search_memories tool) while a trigger-maintained external-content FTS5 index
// (memories_fts, scripts/db-optimize/migrate.js) sat unused by this path.
let _memoriesFtsAvailable = null;
const _CODING_SESSION_MEMORY_SOURCES = Object.freeze([
  'claude-code-jsonl', 'codex-jsonl', 'gemini-jsonl', 'opencode-jsonl', 'memda-jsonl',
]);
const _CODING_SOURCE_SET = new Set(_CODING_SESSION_MEMORY_SOURCES);
// Follow-up: the two `source NOT IN (...)` reader filters below (the FTS leg and the LIKE leg)
// shape their placeholder run and bound values with `codingSessionExclusion(_CODING_SESSION_MEMORY_SOURCES)`
// from brain/current-state-memory.js (`_CODING_SOURCE_SET` stays unwidened — reason note by the shaper).
const _DURABLE_CONVERSATION_MEMORY_TYPES = new Set([
  'user_prompt', 'assistant_final', 'assistant_progress_summary', 'assistant_context_summary',
]);
function _hasMemoriesFts() {
  if (_memoriesFtsAvailable !== null) return _memoriesFtsAvailable;
  try {
    _memoriesFtsAvailable = !!getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'")
      .get();
  } catch {
    _memoriesFtsAvailable = false;
  }
  return _memoriesFtsAvailable;
}

function _searchMemoriesFts(searchTerms, { limit, source, memory_type, since, until, current_state = false } = {}) {
  // Context mode: the match only IDENTIFIES a lineage — the helper collapses every eligible
  // match to its latest state in one shared window CTE before its single LIMIT.
  if (current_state) return currentStateMemory.searchCurrentState(getDb(), { searchTerms, limit, source, memory_type, since, until, hasFts: _hasMemoriesFts() });
  if (!_hasMemoriesFts()) return null;
  // Phrase-quote each term: terms may contain spaces ("Jordan Example") and
  // FTS5 operators/quotes must not leak in as syntax.
  const tokens = searchTerms
    .map((t) => String(t).replace(/["']/g, ' ').trim())
    .filter((t) => t.length >= 2);
  if (!tokens.length) return null;
  const ftsQuery = tokens.map((t) => `"${t}"`).join(' OR ');
  // Follow-up: the exclusion is the spelling list, per call (closed: the literal list itself).
  const exclusion = codingSessionExclusion(_CODING_SESSION_MEMORY_SOURCES);
  const conditions = [
    'm.archived_at IS NULL',
    `m.source NOT IN (${exclusion.placeholders})`,
  ];
  const params = [ftsQuery, Math.max((limit || 50) * 4, 100)];
  params.push(...exclusion.params);
  if (source) { conditions.push('m.source = ?'); params.push(source); }
  if (memory_type) { conditions.push('m.memory_type = ?'); params.push(memory_type); }
  if (since) { conditions.push('m.timestamp >= ?'); params.push(since); }
  if (until) { conditions.push('m.timestamp <= ?'); params.push(until); }
  params.push(limit);
  try {
    // -rank: FTS5 rank is negative-better bm25; flip so match_score keeps the
    // LIKE path's higher-is-better contract for downstream sorters.
    return getDb().prepare(`
      SELECT m.*, f.match_score
        FROM (SELECT rowid, -rank AS match_score FROM memories_fts
               WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?) f
        JOIN memories m ON m.rowid = f.rowid
       WHERE ${conditions.join(' AND ')}
       ORDER BY f.match_score DESC, m.timestamp DESC
       LIMIT ?
    `).all(...params);
  } catch (err) {
    // Malformed MATCH (exotic input) or an FTS index mid-rebuild — fall back.
    console.warn(`[brain] FTS search fell back to LIKE: ${err.message}`);
    return null;
  }
}

function _conversationSourceForProvider(provider) {
  return ({
    claude: 'claude-code-jsonl',
    openai: 'codex-jsonl',
    gemini: 'gemini-jsonl',
    opencode: 'opencode-jsonl',
    memda: 'memda-jsonl',
  })[provider] || 'conversation-v2';
}

function _searchConversationMemories({ query, limit, source, memory_type, since, until, match } = {}) {
  if (source && source !== 'conversation-v2' && !_CODING_SOURCE_SET.has(source)) return [];
  if (memory_type && !_DURABLE_CONVERSATION_MEMORY_TYPES.has(memory_type)) return [];
  let rows = conversationProjectionV2.searchConversationProjectionV2(getDb(), { query, limit, match: match === 'any' ? 'any' : 'all' });
  rows = rows.filter((item) => {
    const mappedSource = _conversationSourceForProvider(item.provider);
    const timestamp = new Date(item.createdAtMs).toISOString();
    return (!source || source === 'conversation-v2' || source === mappedSource)
      && (!memory_type || memory_type === item.kind)
      && (!since || timestamp >= since)
      && (!until || timestamp <= until);
  });
  return rows.map((item) => ({
    id: `conversation-v2:${item.stableKey}`,
    source: _conversationSourceForProvider(item.provider),
    source_id: item.stableKey,
    source_channel: item.sessionId,
    memory_type: item.kind,
    direction: item.kind === 'user_prompt' ? 'outbound' : 'observed',
    participants: '',
    subject: item.sessionId,
    content: item.text,
    content_raw: null,
    // item.stableKey (source_id above) is a content-addressed hash, not the
    // colon-delimited "provider:session" shape mcp-server.js's
    // inferSourceId()/formatSessionMemory() parse a human-readable session_id
    // out of for legacy `memories` rows. item.sessionId is the real, readable
    // session identity — surface it through metadata.sessionId (the field
    // formatSessionMemory() already prefers) so callers of memda_search_sessions
    // can still attribute a v2-projection row to its session. This table has no
    // cwd column (memory/conversation-projection-v2.js) and nothing upstream of
    // it threads one through either, so cwd is genuinely unavailable here.
    metadata: JSON.stringify({ sessionId: item.sessionId, itemId: item.stableKey }),
    importance: 0.55,
    timestamp: new Date(item.createdAtMs).toISOString(),
    match_score: 1,
  }));
}

function searchMemories({ query, limit, source, memory_type, since, until, terms, current_state = false } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const searchTerms = _memoryQueryTerms(query, terms);
  if (!searchTerms.length) return [];
  const lim = Math.min(Math.max(limit || 50, 1), 200);

  // The durable-conversation leg is the SAME in both modes (it already restricts the four durable
  // kinds and applies the caller's source/date filters): context mode only collapses the
  // journal/diary `memories` rows, it never drops the provider conversation items.
  const conversationRows = _searchConversationMemories({ query, limit: lim, source, memory_type, since, until });
  const ftsRows = _searchMemoriesFts(searchTerms, { limit: lim, source, memory_type, since, until, current_state });
  if (current_state) {
    // The helper owns the whole context leg (FTS then LIKE) and already collapses each matched
    // journal/diary lineage to its current state before its one LIMIT; the ordinary LIKE leg and the
    // generic `memories` scan must not run beside it.
    const rows = [...conversationRows, ...(ftsRows || [])].slice(0, lim);
    _kvShadow.recordRead('searchMemories', [{ query, limit, source, memory_type, since, until, terms, current_state: true }], rows, { primaryStart });
    return rows;
  }
  if (ftsRows && ftsRows.length > 0) {
    const rows = [...conversationRows, ...ftsRows].slice(0, lim);
    _kvShadow.recordRead('searchMemories', [{ query, limit, source, memory_type, since, until, terms }], rows, { primaryStart });
    return rows;
  }

  // LIKE fallback: FTS unavailable, unusable query, or zero FTS hits (substring
  // matches inside words — "memda" in "hi-memda-bot" — only LIKE can find).
  const likePatterns = searchTerms.map(t => '%' + t.replace(/[%_\\]/g, '\\$&') + '%');
  const scoreExpr = likePatterns.map(() => "(content LIKE ? ESCAPE '\\')").join(' + ');
  const orExpr = '(' + likePatterns.map(() => "content LIKE ? ESCAPE '\\'").join(' OR ') + ')';
  const params = [...likePatterns, ...likePatterns];   // score CASEs first, then WHERE OR
  // Follow-up: the exclusion is the spelling list, per call (closed: the literal list itself).
  const exclusion = codingSessionExclusion(_CODING_SESSION_MEMORY_SOURCES);
  const conditions = [
    orExpr,
    `source NOT IN (${exclusion.placeholders})`,
  ];
  params.push(...exclusion.params);
  if (source) { conditions.push('source = ?'); params.push(source); }
  if (memory_type) { conditions.push('memory_type = ?'); params.push(memory_type); }
  if (since) { conditions.push('timestamp >= ?'); params.push(since); }
  if (until) { conditions.push('timestamp <= ?'); params.push(until); }
  params.push(lim);
  const legacyRows = getDb().prepare(
    `SELECT *, (${scoreExpr}) AS match_score FROM memories
     WHERE archived_at IS NULL AND ${conditions.join(' AND ')}
     ORDER BY match_score DESC, timestamp DESC LIMIT ?`
  ).all(...params);
  const rows = [...conversationRows, ...legacyRows].slice(0, lim);
  _kvShadow.recordRead('searchMemories', [{ query, limit, source, memory_type, since, until, terms }], rows, { primaryStart });
  return rows;
}

function commitConversationProjectionV2(items, options) {
  return conversationProjectionV2.commitConversationProjectionV2(getDb(), items, options);
}

function readConversationProjectionV2(options) {
  return conversationProjectionV2.readConversationProjectionV2(getDb(), options);
}

function searchConversationProjectionV2(options) {
  return conversationProjectionV2.searchConversationProjectionV2(getDb(), options);
}

function searchMemoryRecallHints({ query, limit, source, memory_type, since, until, terms, current_state = false } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const searchTerms = _memoryQueryTerms(query, terms);
  if (!searchTerms.length || !_tableExists(getDb(), 'memories_recall_hints_fts')) return [];
  if (current_state) {
    const rows = currentStateMemory.searchCurrentStateRecallHints(getDb(), { searchTerms, limit, source, memory_type, since, until }) || [];
    _kvShadow.recordRead('searchMemoryRecallHints', [{ query, limit, source, memory_type, since, until, terms, current_state: true }], rows, { primaryStart });
    return rows;
  }
  const ftsQuery = searchTerms
    .map((term) => String(term).replace(/["']/g, ' ').trim())
    .filter((term) => term.length >= 2)
    .map((term) => `"${term}"`)
    .join(' AND ');
  if (!ftsQuery) return [];
  const conditions = ['m.archived_at IS NULL'];
  const params = [ftsQuery];
  if (source) { conditions.push('m.source = ?'); params.push(source); }
  if (memory_type) { conditions.push('m.memory_type = ?'); params.push(memory_type); }
  if (since) { conditions.push('m.timestamp >= ?'); params.push(since); }
  if (until) { conditions.push('m.timestamp <= ?'); params.push(until); }
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  params.push(lim);
  const rows = getDb().prepare(`
    SELECT m.*, 1 AS trigger_match, (100000 - f.rank) AS match_score
      FROM memories_recall_hints_fts f
      JOIN memories m ON m.rowid = f.rowid
     WHERE memories_recall_hints_fts MATCH ?
       AND ${conditions.join(' AND ')}
     ORDER BY f.rank, m.timestamp DESC
     LIMIT ?
  `).all(...params);
  _kvShadow.recordRead('searchMemoryRecallHints', [{ query, limit, source, memory_type, since, until, terms }], rows, { primaryStart });
  return rows;
}

// Resolve a person's name to all of their searchable identities — canonical name,
// aliases, emails, @handles — by consulting the people table and the entity graph.
// Lets a memory search match messages that reference someone by email/handle even
// when the brain has no memory containing their full display name.
// Returns { found, canonical, terms: [...] }.
function resolvePersonIdentities(name) {
  const clean = String(name || '').trim();
  const out = { found: false, canonical: clean, terms: [] };
  if (!clean) return out;
  const push = (v) => {
    const s = String(v == null ? '' : v).trim();
    if (s && !out.terms.some(t => t.toLowerCase() === s.toLowerCase())) out.terms.push(s);
  };
  push(clean);
  const lower = clean.toLowerCase();
  const db = getDb();
  let person = null;
  try {
    person = db.prepare('SELECT * FROM people WHERE LOWER(name) = ?').get(lower)
      || db.prepare('SELECT * FROM people WHERE LOWER(name) LIKE ? LIMIT 1').get('%' + lower.replace(/[%_\\]/g, '\\$&') + '%');
    if (!person) {
      // Alias match inside SQLite via json_each — the previous implementation
      // pulled EVERY person row and JSON.parse'd each aliases blob in JS on
      // the calling thread for every name miss.
      try {
        person = db.prepare(`
          SELECT p.* FROM people p, json_each(p.aliases) a
           WHERE p.aliases IS NOT NULL AND LOWER(TRIM(a.value)) = ?
           LIMIT 1
        `).get(lower) || null;
      } catch {
        // Malformed aliases JSON in any row makes json_each throw for the whole
        // query — fall back to the tolerant per-row scan.
        const withAliases = db.prepare('SELECT * FROM people WHERE aliases IS NOT NULL').all();
        person = withAliases.find(p => {
          try { return (JSON.parse(p.aliases) || []).some(a => String(a).toLowerCase().trim() === lower); }
          catch { return false; }
        }) || null;
      }
    }
  } catch { /* expected: `people` table absent on a brain that never ran people extraction (pre-people schema); the entity-graph lookup below still runs and the caller searches by the raw name */ }
  if (person) {
    out.found = true;
    out.canonical = person.name || clean;
    push(person.name);
    try { (JSON.parse(person.aliases || '[]') || []).forEach(push); } catch { /* expected: legacy non-JSON aliases on this person row; the canonical name is already pushed */ }
    try {
      const ids = JSON.parse(person.identities || '[]');
      if (Array.isArray(ids)) ids.forEach(id => push(typeof id === 'string' ? id : (id && (id.value || id.email || id.handle || id.id))));
      else if (ids && typeof ids === 'object') Object.values(ids).forEach(push);
    } catch { /* expected: legacy non-JSON identities on this person row; emails/handles from it are simply not added as search terms */ }
  }
  try {
    const ent = findEntityFuzzy(clean);
    if (ent) {
      out.found = true;
      if (!person) out.canonical = ent.canonical_name || out.canonical;
      push(ent.canonical_name);
      try { (JSON.parse(ent.aliases || '[]') || []).forEach(push); } catch { /* expected: legacy non-JSON aliases on this entity row; canonical_name is already pushed */ }
    }
  } catch { /* expected: `entities` table absent on a brain that never ran entity extraction; out carries whatever the people lookup found */ }
  return out;
}

function updateMemoryExtraction(id, status) {
  const primaryStart = _shadowPrimaryStart();
  // A failed extraction counts one attempt in the same write.
  getDb().prepare("UPDATE memories SET extraction_status = ?, extraction_attempts = COALESCE(extraction_attempts, 0) + (? = 'failed') WHERE id = ?").run(status, status, id);
  _kvShadow.recordWrite('updateMemoryExtraction', [id, status], { primaryStart });
  logWrite('update_extraction', 'memories', { id, source: `status:${status}` });
  _emitBrainEvent('memory:update', { id, field: 'extraction_status', value: status });
}

function updateMemoryClassification(id, domain, topic) {
  const primaryStart = _shadowPrimaryStart();
  getDb().prepare('UPDATE memories SET domain = ?, topic = ? WHERE id = ?').run(domain || null, topic || null, id);
  _kvShadow.recordWrite('updateMemoryClassification', [id, domain, topic], { primaryStart });
  logWrite('update_classification', 'memories', { id, subject: `${domain}/${topic}` });
  _emitBrainEvent('memory:update', { id, field: 'classification', domain, topic });
}

function touchMemory(id) {
  const primaryStart = _shadowPrimaryStart();
  const res = getDb().prepare(
    "UPDATE memories SET last_accessed = datetime('now'), access_count = COALESCE(access_count, 0) + 1 WHERE id = ?"
  ).run(id);
  if (!res.changes) return;
  const row = getDb().prepare('SELECT id, last_accessed, access_count FROM memories WHERE id = ?').get(id);
  if (row) _kvShadow.recordWrite('touchMemory', [id, row], { primaryStart });
}

// Batched touch: one UPDATE (one write-lock acquisition) instead of N. Hot paths like
// search_memories touch every result row; the per-row loop was an N+1 of write-locked
// statements. Ids are parameterized.
function touchMemories(ids) {
  const primaryStart = _shadowPrimaryStart();
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  const res = getDb().prepare(
    `UPDATE memories SET last_accessed = datetime('now'), access_count = COALESCE(access_count, 0) + 1 WHERE id IN (${placeholders})`
  ).run(...list);
  if (res.changes) {
    const rows = getDb().prepare(
      `SELECT id, last_accessed, access_count FROM memories WHERE id IN (${placeholders})`
    ).all(...list);
    _kvShadow.recordWrite('touchMemories', [list, rows], { primaryStart });
  }
  return res.changes;
}

function decayImportance({ windowSize = 5000, maxRows, now = Date.now(), cursorKey = 'maintenance:importance-decay' } = {}) {
  const primaryStart = _shadowPrimaryStart();
  const db = getDb();
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const thirtyDaysAgo = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
  if (['0', 'false', 'off', 'no'].includes(String(process.env.MEMDA_REFLECT_DECAY_CURSOR || '').toLowerCase())) {
    const step = Math.max(500, Number(windowSize) || 5000);
    const maxRow = db.prepare('SELECT max(rowid) AS m FROM memories').get().m || 0;
    const decayStmt = db.prepare(`UPDATE memories SET importance = MAX(0.1, importance * 0.95)
      WHERE rowid >= ? AND rowid < ? AND (last_accessed IS NULL OR last_accessed < ?) AND importance > 0.1`);
    const boostStmt = db.prepare(`UPDATE memories SET importance = MIN(1.0, importance * 1.02)
      WHERE rowid >= ? AND rowid < ? AND last_accessed IS NOT NULL AND last_accessed >= ? AND importance < 1.0`);
    let decayed = 0;
    let boosted = 0;
    for (let lo = 0; lo <= maxRow; lo += step) {
      decayed += decayStmt.run(lo, lo + step, thirtyDaysAgo).changes;
      boosted += boostStmt.run(lo, lo + step, thirtyDaysAgo).changes;
    }
    return { decayed, boosted, processed: maxRow, legacy: true };
  }
  const epoch = new Date(nowMs).toISOString().slice(0, 10);
  const step = Math.max(1, Math.min(50_000, Number(maxRows ?? windowSize) || 5000));
  let state = null;
  try { state = JSON.parse(getKv(cursorKey) || 'null'); } catch { /* expected: a corrupt/legacy decay-cursor value in kv_store; state=null restarts this epoch's sweep from row 0 */ }
  if (!state || state.epoch !== epoch) {
    state = {
      epoch,
      cursor: 0,
      upperBound: Number(db.prepare('SELECT max(rowid) AS m FROM memories').get().m) || 0,
      complete: false,
    };
  }
  if (state.complete) {
    return {
      decayed: 0,
      boosted: 0,
      processed: 0,
      cursor: state.cursor,
      hasMore: false,
      completedEpoch: epoch,
    };
  }

  const rowids = db.prepare(`
    SELECT rowid
    FROM memories
    WHERE rowid > ? AND rowid <= ?
    ORDER BY rowid
    LIMIT ?
  `).all(Number(state.cursor) || 0, Number(state.upperBound) || 0, step);
  if (rowids.length === 0) {
    state.complete = true;
    db.prepare(`
      INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(cursorKey, JSON.stringify(state));
    return { decayed: 0, boosted: 0, processed: 0, cursor: state.cursor, hasMore: false, completedEpoch: epoch };
  }

  const lo = rowids[0].rowid;
  const hi = rowids[rowids.length - 1].rowid;
  const decayStmt = db.prepare(`
    UPDATE memories SET importance = MAX(0.1, importance * 0.95)
    WHERE rowid >= ? AND rowid <= ? AND (last_accessed IS NULL OR last_accessed < ?) AND importance > 0.1
  `);
  const boostStmt = db.prepare(`
    UPDATE memories SET importance = MIN(1.0, importance * 1.02)
    WHERE rowid >= ? AND rowid <= ? AND last_accessed IS NOT NULL AND last_accessed >= ? AND importance < 1.0
  `);
  const saveCursor = db.prepare(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  let decayed = 0;
  let boosted = 0;
  const apply = db.transaction(() => {
    decayed = decayStmt.run(lo, hi, thirtyDaysAgo).changes;
    boosted = boostStmt.run(lo, hi, thirtyDaysAgo).changes;
    state.cursor = hi;
    state.complete = hi >= state.upperBound;
    saveCursor.run(cursorKey, JSON.stringify(state));
  });
  apply();
  if (decayed || boosted) {
    _kvShadow.recordWrite('decayImportance', [{ maxRows: step, cutoff: thirtyDaysAgo, epoch }], { primaryStart });
  }
  return {
    decayed,
    boosted,
    processed: rowids.length,
    cursor: state.cursor,
    hasMore: !state.complete,
    completedEpoch: state.complete ? epoch : null,
  };
}

// -- Rule-host hygiene: deny-rules must not re-seed the denied host into
// model context. A 'rule' category knowledge row whose predicate/object reads
// as a prohibition ("does-not-authorize-network-access-to", "never access", …)
// AND names an http(s) URL or bare hostname gets the host(s) moved into
// metadata_json; the stored prose gets the host replaced with the neutral
// phrase `[restricted host]` so no future context build re-advertises the
// literal denied host to the model (the tool-layer refusal in
// packages/shared/network/external-network-guard.js still names the host at call
// time — that's unaffected by this). Non-rule knowledge (e.g. reference
// URLs to docs) is left untouched: the boundary is category === 'rule' AND
// prohibition intent, not "any knowledge row with a URL in it".
// Read live (not cached at module load) so tests and operators can flip the
// flag at runtime without a process restart.
function _ruleHostHygieneEnabled() { return process.env.MEMDA_RULE_HOST_HYGIENE !== '0'; }
const RULE_HOST_HYGIENE_INTENT_RE = /\b(prohibit(?:s|ed|ion)?|den(?:y|ies|ied)|denylist(?:ed|s)?|blocklist(?:ed|s)?|not-?authoriz(?:e|ed|es|ation)|avoid(?:s|ed)?|never\s+access(?:es)?)\b/i;
// http(s) URL, or a bare dotted hostname with a plausible TLD label (2+ alpha chars).
const RULE_HOST_URL_RE = /https?:\/\/[^\s)"'>]+|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}\b/gi;

function _ruleHostExtractHosts(text) {
  const matches = String(text || '').match(RULE_HOST_URL_RE) || [];
  const hosts = new Set();
  for (const raw of matches) {
    let host = raw;
    if (/^https?:\/\//i.test(raw)) {
      try { host = new URL(raw).hostname; } catch { host = raw; }
    }
    host = host.toLowerCase().replace(/[.,;:!?)'"]+$/, '');
    if (host) hosts.add(host);
  }
  return Array.from(hosts);
}

function _ruleHostRedact(text, hosts) {
  let out = String(text || '');
  for (const host of hosts.slice().sort((a, b) => b.length - a.length)) {
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Full URLs naming the host first (so `[restricted host]` doesn't leave a
    // dangling path), then any remaining bare occurrences of the hostname.
    out = out.replace(new RegExp(`https?:\\/\\/${escaped}[^\\s)"'>]*`, 'gi'), '[restricted host]');
    out = out.replace(new RegExp(escaped, 'gi'), '[restricted host]');
  }
  return out;
}

/** Detect a prohibition rule naming a host in free prose. Returns
 * { hosts, predicate, object, metadataJson } (redacted prose + metadata to
 * store) or null when this row is out of scope (not a rule, no prohibition
 * intent, or no host found). */
function detectRuleHostHygiene(k) {
  if (!_ruleHostHygieneEnabled()) return null;
  if (!k || (k.category !== 'rule' && k.category !== 'preference')) return null; // 'rule' is legacy; new rule writes are 'preference'
  const subject = String(k.subject || '');
  const predicate = String(k.predicate || '');
  const object = String(k.object || '');
  // Subject included on both sides: a rule row can carry the prohibited host AS
  // the subject ('a restricted destination', 'is denylisted for', 'a legacy dev host').
  if (!RULE_HOST_HYGIENE_INTENT_RE.test(`${subject} ${predicate} ${object}`)) return null;
  const hosts = _ruleHostExtractHosts(`${subject} ${predicate} ${object}`);
  if (hosts.length === 0) return null;
  let metadata = {};
  if (k.metadata_json) {
    try { metadata = JSON.parse(k.metadata_json) || {}; } catch { metadata = {}; }
  }
  metadata.restricted_hosts = Array.from(new Set([...(metadata.restricted_hosts || []), ...hosts]));
  return {
    hosts,
    subject: _ruleHostRedact(subject, hosts),
    predicate: _ruleHostRedact(predicate, hosts),
    object: _ruleHostRedact(object, hosts),
    metadataJson: JSON.stringify(metadata),
  };
}

  function resetMemoriesFtsProbe() {
    _memoriesFtsAvailable = null;
  }

  return {
    RULE_HOST_HYGIENE_INTENT_RE,
    RULE_HOST_URL_RE,
    _CODING_SESSION_MEMORY_SOURCES,
    _CODING_SOURCE_SET,
    _DURABLE_CONVERSATION_MEMORY_TYPES,
    _MEMORY_STOPWORDS,
    _conversationSourceForProvider,
    _hasMemoriesFts,
    _memoryQueryTerms,
    _memoryRecallHint,
    _ruleHostExtractHosts,
    _ruleHostHygieneEnabled,
    _ruleHostRedact,
    _searchConversationMemories,
    _searchMemoriesFts,
    archiveMemory,
    archiveMemoryIfUnrecalled,
    commitConversationProjectionV2,
    countMemories,
    getBackfillBootCounts: (opts = {}) => require('../loops/backfill-predicate').bootCounts(getDb(), opts),
    decayImportance,
    detectRuleHostHygiene,
    getMemory,
    getProjectJournalMemories,
    getProjectMemorySummary,
    getSessionMemorySummaries,
    insertMemory,
    listDailyCodingJournals,
    listMemories, listMemoriesToSkipExtraction,
    listMemoryConsolidationCandidates,
    listStaleUnrecalledJournals,
    markMemoryConsolidated,
    mirrorMemoryToShadow,
    readConversationProjectionV2,
    resolvePersonIdentities,
    searchConversationProjectionV2,
    searchMemories,
    searchMemoryRecallHints,
    supersedeOpenCodingJournals,
    touchMemories,
    touchMemory,
    updateMemory,
    updateMemoryClassification,
    updateMemoryExtraction,
    updateMemoryMetadata,
    resetMemoriesFtsProbe,
  };
}

module.exports = createMemoriesModule;
