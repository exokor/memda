'use strict';

// Which document paragraphs are the owner's own voice evidence.
//
// Only user-authored
// text is voice evidence.
//
// Input is the stored corpus: `memories` rows `source='drive'`, `memory_type='drive_doc_chunk'`,
// `source_id='drive-doc:<docId>:<chunkIndex>'`, metadata carrying `authorship:'solo'|'multi'|'unknown'`.
//
// For the `document` register, only a `solo` doc (every revision by the user) is voice evidence, minus
// three paragraph classes:
//   1. quote    — the paragraph is mostly inside double quotes (`"…"`, `“…”`; an apostrophe is NOT a
//                 quote mark, contractions stay prose);
//   2. template — the same 5-word-shingle content also appears in >= 2 OTHER owned docs (any
//                 authorship) at Jaccard >= 0.8;
//   3. agent    — >= 0.5 shingle overlap with agent-produced text (an injected `overlap(text)` index,
//                 `getAgentTextIndex()` in production). When that index is unavailable the paragraph is
//                 `agent_unchecked` and EXCLUDED: an unverified paragraph is not voice evidence (fail
//                 closed).
// Multi-editor and `unknown` docs are recall only — never voice evidence.
//
// This module is pure orchestration over an INJECTED brain handle (a raw better-sqlite3 handle, or a
// brain module exposing `getDb()`) and an INJECTED agent index. It never opens a connection of its own.
// The verdict is written back into each chunk row's metadata (`voice_paragraphs`, `voice_excluded`,
// `voice_checked_at`) in ONE transaction; `content` is never touched.

const driveDocs = require('./drive-docs');
const aiShingleIndex = require('../lib/ai-shingle-index');

// Rule 2: 5-word shingles, Jaccard >= 0.8, and the paragraph must recur in at least this many
// OTHER owned docs.
const TEMPLATE_SHINGLE_N = 5;
const TEMPLATE_JACCARD = 0.8;
const TEMPLATE_MIN_OTHER_DOCS = 2;
// Rule 1: quoted characters >= half the paragraph's non-space characters.
const QUOTE_SHARE = 0.5;
// Rule 3: shingle overlap with agent-produced text >= 0.5.
const AGENT_OVERLAP = 0.5;

// The row-contract prefix stamped on every chunk `source_id` (`drive-doc:<docId>:<chunkIndex>`).
const DOC_SOURCE_ID_PREFIX = 'drive-doc:';

// Straight plus curly double quotes. A single quote is deliberately absent: apostrophes are prose.
const QUOTE_MARKS = new Set(['"', '“', '”']);
const SPACE_RE = /\s/;

// A raw handle, or a brain module exposing getDb(); anything else resolves to null (no rows to classify).
function resolveHandle(brainDb) {
  if (!brainDb) return null;
  if (typeof brainDb.prepare === 'function') return brainDb;
  if (typeof brainDb.getDb === 'function') {
    try {
      return brainDb.getDb();
    } catch {
      return null; // REPORT: a brain whose handle cannot be opened has no chunk rows to classify
    }
  }
  return null;
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return { ...value };
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // REPORT: unparsable metadata is treated as absent; the row is still classified
  }
}

// The doc id the row belongs to: the stored `doc_id`, else the `drive-doc:<docId>:<chunkIndex>` scheme.
function rowDocId(row, metadata) {
  if (metadata.doc_id) return String(metadata.doc_id);
  const sourceId = String(row.source_id || '');
  return sourceId.startsWith(DOC_SOURCE_ID_PREFIX) ? sourceId.slice(DOC_SOURCE_ID_PREFIX.length).split(':')[0] : '';
}

// Quoted non-space characters / non-space characters. Toggles "inside a quote" on every double-quote
// mark, so straight `"…"` and curly `“…”` both work and an unmatched mark simply leaves the tail open.
function quotedShare(text) {
  let nonSpace = 0;
  let quoted = 0;
  let open = false;
  for (const ch of String(text ?? '')) {
    if (QUOTE_MARKS.has(ch)) {
      open = !open;
      continue;
    }
    if (SPACE_RE.test(ch)) continue;
    nonSpace += 1;
    if (open) quoted += 1;
  }
  return nonSpace ? quoted / nonSpace : 0;
}

// One row's classification accumulator. `voice` holds paragraph indexes within the row's own content.
function emptyRowState() {
  return { voice: [], excluded: { quote: 0, template: 0, agent: 0, agent_unchecked: 0 } };
}

function readChunkRows(db) {
  try {
    return db.prepare(
      `SELECT id, source_id, content, metadata FROM memories
        WHERE source = ? AND memory_type = ?`,
    ).all(driveDocs.DOC_MEMORY_SOURCE, driveDocs.DOC_MEMORY_TYPE);
  } catch {
    return []; // expected: a brain without the memories table (bootstrap) has no chunk rows
  }
}

function chunkIndexOf(metadata) {
  const value = Number(metadata.chunk_index);
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

/**
 * Rule 2, without all-pairs: one inverted index `shingleHash -> Set<paragraph>` over EVERY owned
 * doc's paragraphs (any authorship), then for each paragraph only the paragraphs that share a shingle
 * with it are compared. Marks `paragraph.template` when >= TEMPLATE_MIN_OTHER_DOCS other docs hold a
 * paragraph at Jaccard >= TEMPLATE_JACCARD.
 */
function markTemplates(paragraphs) {
  const inverted = new Map();
  for (const paragraph of paragraphs) {
    paragraph.shingles = new Set(aiShingleIndex.shingleHashes(paragraph.text, TEMPLATE_SHINGLE_N));
    for (const hash of paragraph.shingles) {
      let bucket = inverted.get(hash);
      if (!bucket) {
        bucket = new Set();
        inverted.set(hash, bucket);
      }
      bucket.add(paragraph);
    }
  }
  for (const paragraph of paragraphs) {
    paragraph.template = false;
    if (!paragraph.shingles.size) continue; // shorter than the shingle window: never a template
    const shared = new Map(); // OTHER paragraph -> shared shingle count
    for (const hash of paragraph.shingles) {
      const bucket = inverted.get(hash);
      if (!bucket) continue;
      for (const other of bucket) {
        if (other === paragraph || other.docId === paragraph.docId) continue;
        shared.set(other, (shared.get(other) || 0) + 1);
      }
    }
    const matchDocs = new Set();
    for (const [other, sharedCount] of shared) {
      const union = paragraph.shingles.size + other.shingles.size - sharedCount;
      if (union > 0 && sharedCount / union >= TEMPLATE_JACCARD) matchDocs.add(other.docId);
    }
    if (matchDocs.size >= TEMPLATE_MIN_OTHER_DOCS) paragraph.template = true;
  }
}

function writeMetadata(db, updates, checkedAt, brainModule = null) {
  if (!updates.length) return 0;
  // Through the brain's own metadata write when we were handed the brain module (production): it also
  // refreshes the recall hint, records the KV shadow write and emits `memory:update`. A raw handle
  // (tests) gets the plain statement.
  const viaBrain = brainModule && typeof brainModule.updateMemoryMetadata === 'function';
  const statement = viaBrain ? null : db.prepare('UPDATE memories SET metadata = ? WHERE id = ?');
  const apply = () => {
    let changed = 0;
    for (const update of updates) {
      const verdict = JSON.stringify({
        ...update.metadata,
        voice_paragraphs: update.voice,
        voice_excluded: update.excluded,
        voice_checked_at: checkedAt,
      });
      if (viaBrain) changed += brainModule.updateMemoryMetadata(update.id, verdict) ? 1 : 0;
      else changed += statement.run(verdict, update.id).changes;
    }
    return changed;
  };
// One transaction over every chunk row (the verdict is written once per row, never per paragraph).
  return typeof db.transaction === 'function' ? db.transaction(apply)() : apply();
}

/**
 * Classify every paragraph of the stored Docs corpus and write the verdict back into each chunk row.
 *
 * @param {{ brainDb?: object, agentIndex?: object|null, now?: () => Date }} [deps]
 *   `agentIndex` is `getAgentTextIndex()` in production (an object with `overlap(text) -> number`);
 *   `null` (or an index the caller knows is unavailable) fails closed to `agent_unchecked`.
 * @returns {{docs:number, solo_docs:number, paragraphs:number, voice:number,
 *   excluded:{quote:number,template:number,agent:number,agent_unchecked:number,not_solo:number},
 *   agent_index:'ok'|'unavailable', docs_with_agent_overlap:number}}
 */
function classifyDocVoice({ brainDb, agentIndex, now = () => new Date() } = {}) {
  const summary = {
    docs: 0,
    solo_docs: 0,
    paragraphs: 0,
    voice: 0,
    excluded: { quote: 0, template: 0, agent: 0, agent_unchecked: 0, not_solo: 0 },
    agent_index: 'unavailable',
    docs_with_agent_overlap: 0,
  };
  const db = resolveHandle(brainDb);
  if (!db) return summary;

  const rows = readChunkRows(db);
  if (!rows.length) return summary;

  // `undefined` means "not injected": production resolves the agent index now; an explicit `null`
  // stays null (the caller already knows it is unavailable) and fails closed.
  const index = agentIndex === undefined ? aiShingleIndex.getAgentTextIndex() : agentIndex;
  summary.agent_index = index ? 'ok' : 'unavailable';

  const docs = new Map(); // docId -> { docId, authorship, rows: [{ row, metadata }] }
  for (const row of rows) {
    const metadata = parseMetadata(row.metadata);
    const docId = rowDocId(row, metadata);
    if (!docId) continue;
    let doc = docs.get(docId);
    if (!doc) {
      doc = { docId, authorship: metadata.authorship, rows: [] };
      docs.set(docId, doc);
    }
    doc.rows.push({ row, metadata });
  }

  summary.docs = docs.size;
  for (const doc of docs.values()) {
    doc.rows.sort((a, b) => chunkIndexOf(a.metadata) - chunkIndexOf(b.metadata)
      || String(a.row.id).localeCompare(String(b.row.id)));
    if (doc.authorship === 'solo') summary.solo_docs += 1;
  }

  // Every non-blank paragraph of every doc, in doc/chunk/paragraph order. `solo` comes from the row's
  // own authorship so a mislabelled chunk can never smuggle text in.
  const paragraphs = [];
  for (const doc of docs.values()) {
    for (const { row, metadata } of doc.rows) {
      const parts = driveDocs.splitParagraphs(String(row.content ?? ''));
      parts.forEach((text, index) => {
        if (!String(text).trim()) return; // a bare newline run is not a paragraph
        paragraphs.push({ docId: doc.docId, rowId: row.id, index, text, solo: metadata.authorship === 'solo' });
      });
    }
  }

  markTemplates(paragraphs);

  const rowStates = new Map();
  const agentDocs = new Set();
  for (const paragraph of paragraphs) {
    summary.paragraphs += 1;
    let state = rowStates.get(paragraph.rowId);
    if (!state) {
      state = emptyRowState();
      rowStates.set(paragraph.rowId, state);
    }
    if (!paragraph.solo) {
      summary.excluded.not_solo += 1;
      continue;
    }
    if (quotedShare(paragraph.text) >= QUOTE_SHARE) {
      summary.excluded.quote += 1;
      state.excluded.quote += 1;
      continue;
    }
    if (paragraph.template) {
      summary.excluded.template += 1;
      state.excluded.template += 1;
      continue;
    }
    if (!index) {
      summary.excluded.agent_unchecked += 1;
      state.excluded.agent_unchecked += 1;
      continue;
    }
    const overlap = Number(index.overlap(paragraph.text));
    if (Number.isFinite(overlap) && overlap >= AGENT_OVERLAP) {
      summary.excluded.agent += 1;
      state.excluded.agent += 1;
      agentDocs.add(paragraph.docId);
      continue;
    }
    state.voice.push(paragraph.index);
    summary.voice += 1;
  }
  summary.docs_with_agent_overlap = agentDocs.size;

  const checkedAt = now().toISOString();
  const updates = [];
  for (const doc of docs.values()) {
    for (const { row, metadata } of doc.rows) {
      const state = rowStates.get(row.id) || emptyRowState();
      updates.push({ id: row.id, metadata, voice: state.voice, excluded: { ...state.excluded } });
    }
  }
  writeMetadata(db, updates, checkedAt, brainDb && typeof brainDb.prepare !== 'function' ? brainDb : null);

  return summary;
}

module.exports = {
  QUOTE_SHARE,
  TEMPLATE_SHINGLE_N,
  TEMPLATE_JACCARD,
  TEMPLATE_MIN_OTHER_DOCS,
  AGENT_OVERLAP,
  quotedShare,
  classifyDocVoice,
};
