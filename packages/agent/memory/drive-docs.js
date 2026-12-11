'use strict';

// Ingest the TEXT of the owner's own Google Docs.
//
// Only user-authored text is voice evidence (latest text only, size-bounded).
//
// Storage decision (this supersedes the doc's separate table): each doc's LATEST text is
// stored as ordinary `memories` rows (one row per chunk), so it reuses the existing FTS
// index, embedding pipeline, replication and retention with no schema migration:
//
//   source       = 'drive'
//   memory_type  = 'drive_doc_chunk'
//   source_id    = 'drive-doc:<docId>:<chunkIndex>'
//   subject      = the doc name
//   content      = one chunk of the doc's plain text
//   metadata     = { doc_id, name, version, modified_time, authorship, chunk_index,
//                    chunk_count, doc_sha256, bytes, account }
//
// This module is pure orchestration over an INJECTED `gws` runner and an INJECTED brain:
// it makes no network call of its own and never opens a brain connection. The runner has
// the same shape as the one `skills/_bundled/gws-workspace/run.js` builds —
// `gws(cmdArgs, opts) -> Promise<parsed JSON | { error }>`, so every call is awaited; a
// failed request is reported as `{ error }`, never thrown, so the `!result || result.error`
// checks below still hold.
//
// Budget: MEMDA_DOCS_MAX_BYTES caps the text stored per user (default 50 MB);
// a single doc's text over MAX_DOC_BYTES is `too_large`. Both are HARD caps: a doc that
// does not fit has all of its existing rows deleted, so a shrunk budget cannot leave the
// stale over-budget text behind. Docs are considered newest-first, so the OLDEST docs are
// the ones dropped.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const envFlags = require('../lib/env-flags');

// Chunk size in characters. Well under the FTS/embedding sweet spot: a chunk is one
// embedding unit, and the contrastive pairs this corpus feeds are paragraph-sized.
const DOC_CHUNK_CHARS = 3200;
// The largest single doc text we will store (bytes). Above this the doc is skipped whole —
// a partially stored doc would be indistinguishable from a complete one downstream.
const MAX_DOC_BYTES = 1_000_000;
// Total text budget per account/user (bytes), overridable via MEMDA_DOCS_MAX_BYTES.
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
// A runaway page loop must not spin: 20 pages × 1000 files is far past any personal doc corpus.
const MAX_LIST_PAGES = 20;
const LIST_PAGE_SIZE = 1000;
const LIST_FIELDS = 'nextPageToken,files(id,name,modifiedTime,version)';
const OWNED_DOCS_QUERY = "'me' in owners and mimeType='application/vnd.google-apps.document' and trashed=false";
const EXPORT_MIME_TYPE = 'text/plain';
const DOC_MEMORY_SOURCE = 'drive';
const DOC_MEMORY_TYPE = 'drive_doc_chunk';
const DOC_SOURCE_ID_PREFIX = 'drive-doc:';
const EXPORT_TIMEOUT_MS = 120000;
const LIST_TIMEOUT_MS = 60000;

envFlags.registerFlag('MEMDA_DOCS_MAX_BYTES', {
  kind: 'int',
  default: DEFAULT_MAX_TOTAL_BYTES,
  desc: 'Total bytes of the owner\'s own Google Docs text that drive-docs ingests (hard cap).',
});

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function docSourceId(docId, chunkIndex) {
  return `${DOC_SOURCE_ID_PREFIX}${docId}:${chunkIndex}`;
}

/**
 * The paragraph split `chunkText` packs. Each returned piece is either "a line plus the
 * newline run that follows it" or "a bare newline run" (a text that starts with newlines);
 * concatenating the pieces reproduces `text` exactly, which is what makes `chunkText`
 * reversible. Exported so the owner-voice document classifier indexes paragraphs
 * with the SAME split, never a second one.
 */
function splitParagraphs(text) {
  if (typeof text !== 'string' || text === '') return [];
  return text.match(/[^\n]+\n*|\n+/g) || [];
}

/**
 * Split `text` into chunks of at most DOC_CHUNK_CHARS characters.
 *
 * Reversible by construction: concatenating the returned chunks reproduces `text` exactly
 * (the newline runs between lines stay attached to the line they follow), so no character
 * of the document is dropped. Lines are packed together while they fit — a paragraph is
 * therefore kept whole whenever it fits — and a single over-long line is cut at sentence
 * boundaries, then at whitespace, then hard.
 */
function chunkText(text) {
  if (typeof text !== 'string' || text === '') return [];
  const tokens = splitParagraphs(text);
  const chunks = [];
  let current = '';
  for (const token of tokens) {
    if (current && current.length + token.length > DOC_CHUNK_CHARS) {
      chunks.push(current);
      current = '';
    }
    current += token;
    while (current.length > DOC_CHUNK_CHARS) {
      const piece = splitLongSegment(current);
      chunks.push(piece.head);
      current = piece.rest;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// Cut the head of an over-long segment at the last sentence end that fits, else at the
// last space, else hard at the limit. Returns { head, rest } with head + rest === segment.
function splitLongSegment(segment) {
  const window = segment.slice(0, DOC_CHUNK_CHARS);
  let cut = -1;
  const sentenceRe = /[.!?]["')\]]?\s/g;
  let match;
  while ((match = sentenceRe.exec(window)) !== null) cut = match.index + match[0].length;
  if (cut <= 0) {
    const space = window.lastIndexOf(' ');
    cut = space > DOC_CHUNK_CHARS / 2 ? space + 1 : DOC_CHUNK_CHARS;
  }
  return { head: segment.slice(0, cut), rest: segment.slice(cut) };
}

/**
 * List the Docs the account OWNS (`'me' in owners`), newest-first. Follows nextPageToken.
 * Throws on a failed list — the caller decides how a total list failure is reported.
 */
async function listOwnedDocs(gws) {
  const byId = new Map();
  let pageToken = null;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const params = { q: OWNED_DOCS_QUERY, fields: LIST_FIELDS, pageSize: LIST_PAGE_SIZE };
    if (pageToken) params.pageToken = pageToken;
    const result = await gws(['drive', 'files', 'list', '--params', JSON.stringify(params), '--format', 'json'], { timeout: LIST_TIMEOUT_MS });
    if (!result || result.error) {
      const detail = result && result.error ? (result.error.message || JSON.stringify(result.error)) : 'no response';
      throw new Error(`drive files.list failed: ${detail}`);
    }
    for (const file of (result.files || [])) {
      if (!file || !file.id) continue;
      byId.set(file.id, {
        id: file.id,
        name: file.name || '',
        modifiedTime: file.modifiedTime || '',
        version: file.version === undefined || file.version === null ? null : String(file.version),
      });
    }
    pageToken = result.nextPageToken || null;
    if (!pageToken) break;
  }
  // Newest first: the budget drops the OLDEST docs, so the newest must be consumed first.
  return [...byId.values()].sort((a, b) => String(b.modifiedTime).localeCompare(String(a.modifiedTime)));
}

// The gws CLI writes a binary/media response to the path given with `-o`; some responses
// also name the file they wrote. Accept either, preferring a path that actually exists.
function exportPathFromResult(result) {
  if (!result) return null;
  if (typeof result === 'string') return result;
  for (const key of ['file', 'filePath', 'path', 'output', 'outputPath', 'savedTo', 'saved_to', 'downloadPath']) {
    const value = result[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

/**
 * Export one doc as plain text and return the text. The export lands in a private temp
 * dir that is always removed, so no exported text is left on disk.
 */
async function exportText(gws, id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-drive-doc-'));
  const outPath = path.join(dir, 'export.txt');
  try {
    const params = JSON.stringify({ fileId: id, mimeType: EXPORT_MIME_TYPE });
    const result = await gws(['drive', 'files', 'export', '--params', params, '-o', outPath, '--format', 'json'], { timeout: EXPORT_TIMEOUT_MS });
    if (result && result.error) {
      throw new Error(`drive files.export failed: ${result.error.message || JSON.stringify(result.error)}`);
    }
    for (const candidate of [exportPathFromResult(result), outPath]) {
      if (candidate && fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8');
    }
    throw new Error('drive files.export produced no readable file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Authorship tier from Drive's revision list: `solo` iff EVERY revision was last
 * modified by this user. Google cannot attribute text, so this is the only
 * per-document signal available; anything unprovable reads `unknown`, never `solo`.
 */
async function revisionAuthorship(gws, id) {
  let pageToken = null;
  let seen = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const params = { fileId: id, fields: 'nextPageToken,revisions(lastModifyingUser(me))', pageSize: LIST_PAGE_SIZE };
    if (pageToken) params.pageToken = pageToken;
    const result = await gws(['drive', 'revisions', 'list', '--params', JSON.stringify(params), '--format', 'json'], { timeout: LIST_TIMEOUT_MS });
    if (!result || result.error) return 'unknown';
    const revisions = Array.isArray(result.revisions) ? result.revisions : [];
    seen += revisions.length;
    for (const revision of revisions) {
      if (revision?.lastModifyingUser?.me !== true) return 'multi';
    }
    pageToken = result.nextPageToken || null;
    if (!pageToken) break;
  }
  return seen > 0 ? 'solo' : 'unknown';
}

function resolveMaxTotalBytes(explicit) {
  const value = Number(explicit);
  if (Number.isFinite(value) && value >= 0) return value;
  const configured = Number(envFlags.intFlag('MEMDA_DOCS_MAX_BYTES', DEFAULT_MAX_TOTAL_BYTES));
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MAX_TOTAL_BYTES;
}

// Existing chunk rows for this corpus. `listMemories({source, memoryType})` is the public
// equivalent of the raw `source='drive' AND memory_type='drive_doc_chunk'` predicate (it
// adds only `archived_at IS NULL`, which is the correct live-row filter).
function listStoredChunkRows(brain) {
  if (typeof brain.listMemories === 'function') {
    return brain.listMemories({ source: DOC_MEMORY_SOURCE, memoryType: DOC_MEMORY_TYPE }) || [];
  }
  return brain.getDb().prepare('SELECT * FROM memories WHERE source = ? AND memory_type = ?')
    .all(DOC_MEMORY_SOURCE, DOC_MEMORY_TYPE);
}

function parseMetadata(row) {
  try {
    const parsed = JSON.parse(row.metadata || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; // REPORT: unparseable metadata is treated as absent, never as a version match
  }
}

// Group stored chunk rows by doc_id (metadata.doc_id, falling back to the source_id scheme).
function groupStoredRows(rows) {
  const byDoc = new Map();
  for (const row of rows || []) {
    if (!row || !row.id) continue;
    const metadata = parseMetadata(row);
    const docId = metadata.doc_id
      || String(row.source_id || '').slice(DOC_SOURCE_ID_PREFIX.length).split(':')[0];
    if (!docId) continue;
    const entry = byDoc.get(docId) || { docId, rows: [], metadata: {}, ids: [] };
    entry.rows.push(row);
    entry.ids.push(row.id);
    if (Object.keys(entry.metadata).length === 0) Object.assign(entry.metadata, metadata);
    byDoc.set(docId, entry);
  }
  return byDoc;
}

async function deleteStoredRows(brain, stored) {
  if (!stored) return 0;
  let deleted = 0;
  for (const id of stored.ids) {
    await brain.deleteMemory(id);
    deleted += 1;
  }
  return deleted;
}

function docMetadata(doc, authorship, chunkIndex, chunkCount, digest, bytes, accountEmail) {
  return {
    doc_id: doc.id,
    name: doc.name || '',
    version: doc.version,
    modified_time: doc.modifiedTime || '',
    authorship,
    chunk_index: chunkIndex,
    chunk_count: chunkCount,
    doc_sha256: digest,
    bytes,
    account: accountEmail || null,
  };
}

/**
 * Sync the text of the owner's own Docs into brain memories.
 *
 * @param {{ brain: object, gws: Function, accountEmail?: string, maxTotalBytes?: number }} deps
 * @returns {Promise<{docs:number,exported:number,unchanged:number,removed:number,
 *   skipped:{too_large:number,over_budget:number,export_error:number},bytes:number,error?:string}>}
 */
async function syncOwnedDocs({ brain, gws, accountEmail = null, maxTotalBytes } = {}) {
  if (!brain || typeof gws !== 'function') {
    throw new Error('syncOwnedDocs requires { brain, gws }');
  }
  const summary = {
    docs: 0,
    exported: 0,
    unchanged: 0,
    removed: 0,
    skipped: { too_large: 0, over_budget: 0, export_error: 0 },
    bytes: 0,
  };
  const budget = resolveMaxTotalBytes(maxTotalBytes);

  const storedByDoc = groupStoredRows(listStoredChunkRows(brain));

  let owned;
  try {
    owned = await listOwnedDocs(gws);
  } catch (err) {
    // REPORT: a failed listing is reported on the summary, never thrown into the sync loop;
    // nothing is deleted, because an unreadable listing is not evidence that a doc is gone.
    summary.error = err.message;
    console.error(`[drive-docs] ${err.message}`);
    return summary;
  }
  summary.docs = owned.length;

  const ownedIds = new Set();
  let used = 0;
  let budgetExhausted = false;

  for (const doc of owned) {
    ownedIds.add(doc.id);
    const stored = storedByDoc.get(doc.id) || null;

    if (budgetExhausted) {
      await deleteStoredRows(brain, stored);
      summary.skipped.over_budget += 1;
      continue;
    }

    const storedVersion = stored ? stored.metadata.version : null;
    if (stored && storedVersion !== null && storedVersion !== undefined && String(storedVersion) === String(doc.version)) {
      // Unchanged: no export, no revision call. Its stored bytes still count against the cap.
      const storedBytes = Number.isFinite(Number(stored.metadata.bytes)) ? Number(stored.metadata.bytes) : 0;
      if (used + storedBytes > budget) {
        await deleteStoredRows(brain, stored);
        summary.skipped.over_budget += 1;
        budgetExhausted = true;
        continue;
      }
      used += storedBytes;
      summary.unchanged += 1;
      continue;
    }

    let text;
    try {
      text = await exportText(gws, doc.id);
    } catch (err) {
      // REPORT: one bad doc never aborts the sync; its existing rows are left untouched so a
      // transient failure cannot discard the copy already stored.
      summary.skipped.export_error += 1;
      console.error(`[drive-docs] export failed for ${doc.id}: ${err.message}`);
      continue;
    }

    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_DOC_BYTES) {
      await deleteStoredRows(brain, stored);
      summary.skipped.too_large += 1;
      continue;
    }
    if (used + bytes > budget) {
      await deleteStoredRows(brain, stored);
      summary.skipped.over_budget += 1;
      budgetExhausted = true;
      continue;
    }

    const digest = sha256(text);
    const authorship = await revisionAuthorship(gws, doc.id);

    if (stored && stored.metadata.doc_sha256 === digest) {
      // Same text, new Drive version: refresh the version (and authorship when it is provable)
      // in place, without re-embedding a single unchanged chunk.
      for (const row of stored.rows) {
        const metadata = parseMetadata(row);
        const next = { ...metadata, version: doc.version, modified_time: doc.modifiedTime || '', bytes };
        if (authorship !== 'unknown') next.authorship = authorship;
        if (typeof brain.updateMemoryMetadata === 'function') brain.updateMemoryMetadata(row.id, next);
      }
      used += bytes;
      summary.unchanged += 1;
      continue;
    }

    await deleteStoredRows(brain, stored);
    const chunks = chunkText(text);
    for (let index = 0; index < chunks.length; index += 1) {
      brain.insertMemory({
        source: DOC_MEMORY_SOURCE,
        source_id: docSourceId(doc.id, index),
        source_channel: accountEmail,
        memory_type: DOC_MEMORY_TYPE,
        subject: doc.name || '',
        content: chunks[index],
        metadata: JSON.stringify(docMetadata(doc, authorship, index, chunks.length, digest, bytes, accountEmail)),
        importance: 0.3,
        timestamp: doc.modifiedTime || new Date().toISOString(),
      });
    }
    used += bytes;
    summary.exported += 1;
  }

  // Docs no longer owned (or trashed) lose their rows: the corpus must not keep text the
  // owner has moved out of scope.
  for (const [docId, stored] of storedByDoc) {
    if (ownedIds.has(docId)) continue;
    await deleteStoredRows(brain, stored);
    summary.removed += 1;
  }

  summary.bytes = used;
  return summary;
}

module.exports = {
  DOC_CHUNK_CHARS,
  MAX_DOC_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  DOC_MEMORY_SOURCE,
  DOC_MEMORY_TYPE,
  listOwnedDocs,
  exportText,
  revisionAuthorship,
  splitParagraphs,
  chunkText,
  syncOwnedDocs,
};
