'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { readByteRange } = require('./jsonl-range-reader');
const { _manifestTimestampMs, DEFAULT_MATCH_TOLERANCE_MS } = require('./session-image-refs');
const { boundedMatch } = require('./regex-scan-bound');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MANAGED_DRAFT_PATH_RE = new RegExp('(?:^|[\\\\/])terminal-drafts[\\\\/](' + UUID + ')(?:-r\\d+)?(?:\\.[A-Za-z0-9]+)?', 'gi');
const IMAGE_TOKEN_RE = /\[Image #\d+\]/gi;
const DEFAULT_MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_MANIFESTS = 5000;

function _promptTextHash(text) {
  return crypto.createHash('sha256').update(String(text || '').trim()).digest('hex').slice(0, 16);
}

function _promptTextHashes(text) {
  const source = String(text || '').trim();
  const hashes = new Set([_promptTextHash(source)]);
  // Codex reconstructs image-bearing rows from structured content and can add
  // horizontal whitespace between the image token and following punctuation.
  // The browser hashes the submitted input before that provider projection.
  const providerCanonical = source.replace(
    /(\[Image #\d+\])[ \t]+([,.;:!?])/gi,
    (_match, token, punctuation) => token + punctuation
  );
  hashes.add(_promptTextHash(providerCanonical));
  return hashes;
}

function extractManagedDraftAttachmentIds(source) {
  const ids = [];
  const seen = new Set();
  const text = String(source || '').replace(/\\\//g, '/');
  let match;
  MANAGED_DRAFT_PATH_RE.lastIndex = 0;
  while ((match = MANAGED_DRAFT_PATH_RE.exec(text))) {
    const id = String(match[1] || '').toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

async function _manifestFiles(sessionImagesDir, maxManifests, afterManifest = '') {
  const files = [];
  const after = String(afterManifest || '').split(path.sep).join('/');
  let hasMore = false;
  let sessionDirs = [];
  try { sessionDirs = await fs.promises.readdir(sessionImagesDir, { withFileTypes: true }); } catch {
    return { files, hasMore, nextCursor: '' };
  }
  sessionDirs.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sessionDirs) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(sessionImagesDir, entry.name);
    let names = [];
    try { names = (await fs.promises.readdir(dir)).filter(name => name.endsWith('.json')).sort(); } catch { continue; }
    for (const name of names) {
      const relative = `${entry.name}/${name}`;
      if (after && relative.localeCompare(after) <= 0) continue;
      if (files.length >= maxManifests) {
        hasMore = true;
        break;
      }
      files.push(path.join(dir, name));
    }
    if (hasMore) break;
  }
  const nextCursor = files.length
    ? path.relative(sessionImagesDir, files[files.length - 1]).split(path.sep).join('/')
    : after;
  return { files, hasMore, nextCursor };
}

async function _readManifest(filePath) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function _isDraftTarget(link) {
  return /(?:^|[\\/])terminal-drafts[\\/]/i.test(String(link && link.target || ''));
}

function _isSecureManifest(manifest) {
  const links = Array.isArray(manifest && manifest.links) ? manifest.links : [];
  const skipped = Array.isArray(manifest && manifest.skipped) ? manifest.skipped : [];
  return Number(manifest && manifest.schema_version || 0) >= 2 &&
    skipped.length === 0 && links.length > 0 &&
    links.every(link => link && link.attachment_id && Number(link.attachment_revision) > 0 && !_isDraftTarget(link));
}

function _directDraftTargetRefs(manifest) {
  const links = Array.isArray(manifest && manifest.links) ? manifest.links : [];
  if (!links.some(_isDraftTarget)) return null;
  const refs = [];
  for (const [index, link] of links.entries()) {
    const parsedIds = extractManagedDraftAttachmentIds(String(link && link.target || ''));
    const attachmentId = String(link && link.attachment_id || parsedIds[0] || '').toLowerCase();
    if (!attachmentId) return null;
    refs.push({
      attachmentId,
      revision: Number(link && link.attachment_revision || 0),
      label: String(link && link.label || `[Image #${index + 1}]`),
    });
  }
  return refs;
}

function _sourceCandidate(row, maxSourceBytes) {
  const rowMs = new Date(row.timestamp || '').getTime();
  if (!Number.isFinite(rowMs)) return null;
  const start = Number(row.byte_start || 0);
  const end = Number(row.byte_end || 0);
  const length = end - start;
  if (!row.source_path || length <= 0 || length > maxSourceBytes) return null;
  let source = '';
  try { source = readByteRange(row.source_path, start, length); } catch { return null; }
  const attachmentIds = extractManagedDraftAttachmentIds(source);
  return attachmentIds.length ? {
    row,
    attachmentIds,
    promptTextHashes: _promptTextHashes(row.text),
    timestampMs: rowMs,
  } : null;
}

function _candidateMatchesManifest(candidate, manifest) {
  if (!candidate || !candidate.promptTextHashes.has(String(manifest.prompt_text_hash || ''))) return false;
  const manifestMs = _manifestTimestampMs(manifest);
  return Number.isFinite(manifestMs) &&
    Math.abs(candidate.timestampMs - manifestMs) <= DEFAULT_MATCH_TOLERANCE_MS;
}

function _draftReferences(db, sessionId, attachments) {
  const requested = attachments.map(item => typeof item === 'string'
    ? { attachmentId: item, revision: 0 }
    : { attachmentId: item.attachmentId, revision: Number(item.revision || 0) });
  const rows = requested.map(item => db.prepare(`
    SELECT attachment_id, revision, state, submitted_input_id
      FROM terminal_draft_images
     WHERE session_id = ? AND attachment_id = ?
  `).get(sessionId, item.attachmentId));
  if (rows.some(row => !row || !['frozen', 'submitted'].includes(String(row.state || '')))) return null;
  for (let index = 0; index < rows.length; index += 1) {
    if (requested[index].revision < 1) continue;
    const revision = db.prepare(`
      SELECT 1
        FROM terminal_draft_image_revisions
       WHERE attachment_id = ? AND revision = ?
    `).get(rows[index].attachment_id, requested[index].revision);
    if (!revision) return null;
  }
  const submissionIds = new Set(rows.map(row => String(row.submitted_input_id || '')).filter(Boolean));
  if (submissionIds.size !== 1) return null;
  return {
    submissionId: [...submissionIds][0],
    refs: rows.map((row, index) => ({
      attachmentId: row.attachment_id,
      revision: requested[index].revision || Number(row.revision || 0),
    })),
  };
}

// The v2 conversation store keeps no source byte ranges, so the repair re-reads
// the session's transcript files (transcript_files owns the live source cursors)
// and keeps only user prompts that mention an image token. Row shape matches what
// _sourceCandidate() expects: { text, timestamp, source_path, byte_start, byte_end }.
function _loadUserPromptSourceRows(sourceDb, sessionId) {
  let files = [];
  try {
    files = sourceDb.prepare(`
      SELECT DISTINCT jsonl_path, provider
        FROM transcript_files
       WHERE ctm_session_id = ? AND jsonl_path != ''
    `).all(String(sessionId));
  } catch {
    return [];
  }
  const rows = [];
  const { parseTranscriptTail } = require('./transcript-store');
  for (const file of files) {
    let parsed;
    try {
      parsed = parseTranscriptTail({ filePath: file.jsonl_path, provider: file.provider, fromOffset: 0 });
    } catch {
      continue;
    }
    for (const message of parsed?.messages || []) {
      if (String(message?.role || '').toLowerCase() !== 'user') continue;
      // The parser keeps the provider's <image path="..."> tag in the prompt text;
      // the retired row store (and the browser's prompt hash) never saw it.
      const text = (message.text != null
        ? String(message.text)
        : (typeof message.content === 'string' ? message.content : '')).replace(/<image\b[^>]*>/gi, '').trim();
      if (!text.includes('[Image #')) continue;
      rows.push({
        message_index: rows.length,
        text,
        timestamp: String(message.timestamp || ''),
        source_path: file.jsonl_path,
        byte_start: Number(message.byteStart || 0),
        byte_end: Number(message.byteEnd || 0),
      });
    }
  }
  return rows;
}

async function repairSessionImageRefManifests(options = {}) {
  const db = options.db;
  const sourceDb = options.sourceDb || db;
  const draftDb = options.draftDb || db;
  const recordSessionImageRefs = options.recordSessionImageRefs;
  const sessionImagesDirValue = String(options.sessionImagesDir || '').trim();
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  if (!sourceDb || typeof sourceDb.prepare !== 'function') throw new TypeError('sourceDb is required');
  if (!draftDb || typeof draftDb.prepare !== 'function') throw new TypeError('draftDb is required');
  if (typeof recordSessionImageRefs !== 'function') throw new TypeError('recordSessionImageRefs is required');
  if (!sessionImagesDirValue) throw new TypeError('sessionImagesDir is required');
  const sessionImagesDir = path.resolve(sessionImagesDirValue);
  const maxSourceBytes = Math.max(1024, Number(options.maxSourceBytes || DEFAULT_MAX_SOURCE_BYTES));
  const maxManifests = Math.max(1, Number(options.maxManifests || DEFAULT_MAX_MANIFESTS));
  const page = await _manifestFiles(sessionImagesDir, maxManifests, options.afterManifest);
  const { files } = page;
  const repairedSessions = new Set();
  const sourceCandidatesBySession = new Map();
  const stats = { scanned: 0, alreadySecure: 0, repaired: 0, unresolved: 0, ambiguous: 0, failed: 0 };
  // v23 retired session_message_rows. Candidate user prompts (and their byte
  // ranges in the source transcript) now come from the session's transcript
  // files themselves; tests may inject `loadUserPromptRows(sessionId)`.
  const loadUserPromptRows = typeof options.loadUserPromptRows === 'function'
    ? options.loadUserPromptRows
    : (sessionId) => _loadUserPromptSourceRows(sourceDb, sessionId);

  for (const filePath of files) {
    stats.scanned += 1;
    const manifest = await _readManifest(filePath);
    if (!manifest || !manifest.session_id || !manifest.prompt_text_hash) {
      stats.unresolved += 1;
      continue;
    }
    if (_isSecureManifest(manifest)) {
      stats.alreadySecure += 1;
      continue;
    }
    const sessionId = String(manifest.session_id);
    const directRefs = _directDraftTargetRefs(manifest);
    if (directRefs) {
      const exact = _draftReferences(draftDb, sessionId, directRefs);
      if (!exact || (manifest.submission_id && String(manifest.submission_id) !== exact.submissionId)) {
        stats.unresolved += 1;
        continue;
      }
      const labelsById = new Map(directRefs.map(ref => [ref.attachmentId, ref.label]));
      exact.refs.forEach((ref, index) => {
        ref.label = labelsById.get(ref.attachmentId) || `[Image #${index + 1}]`;
      });
      try {
        const result = await recordSessionImageRefs({
          sessionId,
          submissionId: exact.submissionId,
          submittedAt: _manifestTimestampMs(manifest),
          promptHash: manifest.prompt_hash || manifest.prompt_text_hash,
          promptTextHash: manifest.prompt_text_hash,
          images: exact.refs,
        });
        if (!result || result.manifest !== path.basename(filePath)
            || (result.skipped || []).length || (result.links || []).length !== exact.refs.length) {
          throw new Error('direct repair output did not replace the expected manifest exactly');
        }
        stats.repaired += 1;
        repairedSessions.add(sessionId);
      } catch {
        stats.failed += 1;
      }
      continue;
    }
    let sourceCandidates = sourceCandidatesBySession.get(sessionId);
    if (!sourceCandidates) {
      sourceCandidates = loadUserPromptRows(sessionId)
        .map(row => _sourceCandidate(row, maxSourceBytes))
        .filter(Boolean);
      sourceCandidatesBySession.set(sessionId, sourceCandidates);
    }
    const candidates = sourceCandidates.filter(candidate => _candidateMatchesManifest(candidate, manifest));
    if (candidates.length !== 1) {
      if (candidates.length > 1) stats.ambiguous += 1;
      else stats.unresolved += 1;
      continue;
    }
    const exact = _draftReferences(draftDb, sessionId, candidates[0].attachmentIds);
    if (!exact) {
      stats.unresolved += 1;
      continue;
    }
    // Bounded — see lib/regex-scan-bound.js — the same OOM class as
    // session-image-refs.js's _distinctImageTokens: an unbounded `.match(/…/g)`
    // over a raw session_message_rows.text value can flatten+scan a
    // multi-hundred-MB row in one call.
    const labels = boundedMatch(candidates[0].row.text, IMAGE_TOKEN_RE) || [];
    if (labels.length !== exact.refs.length) {
      stats.unresolved += 1;
      continue;
    }
    exact.refs.forEach((ref, index) => { ref.label = labels[index] || `[Image #${index + 1}]`; });
    try {
      const result = await recordSessionImageRefs({
        sessionId,
        submissionId: exact.submissionId,
        submittedAt: _manifestTimestampMs(manifest),
        promptHash: manifest.prompt_hash || manifest.prompt_text_hash,
        promptTextHash: manifest.prompt_text_hash,
        promptText: candidates[0].row.text,
        images: exact.refs,
      });
      if (!result || result.manifest !== path.basename(filePath) || result.skipped.length || result.links.length !== exact.refs.length) {
        throw new Error('repair output did not replace the expected manifest exactly');
      }
      stats.repaired += 1;
      repairedSessions.add(sessionId);
    } catch {
      stats.failed += 1;
    }
  }
  return {
    ...stats,
    repairedSessions: [...repairedSessions],
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

module.exports = {
  extractManagedDraftAttachmentIds,
  repairSessionImageRefManifests,
  DEFAULT_MAX_SOURCE_BYTES,
  DEFAULT_MAX_MANIFESTS,
};
