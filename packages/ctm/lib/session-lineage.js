/**
 * session-lineage — slug-first verification that a Claude JSONL legitimately
 * belongs to a given CTM tab.
 *
 * Background: Claude Code writes a `slug` field on every JSONL row (a stable,
 * human-readable conversation-level identifier like "starry-churning-glacier").
 * The slug persists across `--resume` boundaries: if session X is resumed as
 * session Y, Y.jsonl starts with prefix-copied rows carrying X's sessionId,
 * then switches to Y's sessionId, and slug stays the same throughout.
 *
 * This module replaces the word-overlap heuristic in session-relink, which
 * was too easily fooled by short candidate messages against long drifted
 * baselines. Layering (in order):
 *   0. forkedFrom.sessionId match against a known agent_session of this tab (the provider's own
 *      compaction/fork link — an explicit proof that outranks the slug heuristic)
 *   1. slug match against the tab's canonical slug
 *   2. prefix-copy sessionId match against a known agent_session of this tab
 *   3. (future) lsof on the tab's live PTY process
 *   4. fallback refuse — safe default when no signal is usable
 *
 * Backward-compat: JSONLs without a slug field (older Claude Code versions)
 * return slug=null; verifyLineage then refuses with reason 'unverifiable_no_slug'
 * — better to leave unlinked than cross-link without evidence.
 */

'use strict';

const fs = require('fs');
const transcriptSource = require('./transcript-source');
const { normalizeCwd } = require('./session-verify.js');

// Claude Code JSONLs often begin with a very large file-history-snapshot
// row (tracking many backed-up files), sometimes 20KB+ each. Some files
// have 20+ such snapshot/progress rows before the first row with a slug.
// The default scan budget needs to be large enough to reach the first
// user/system row in the tail of the bookkeeping preamble.
const DEFAULT_HEADER_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_PREFIX_ROWS = 50;
const MAX_LINE_LENGTH = 4 * 1024 * 1024; // skip individual rows larger than 4MB

/**
 * Read the JSONL incrementally until we find a row with `slug`, or we hit
 * our byte budget, or we run out of lines.
 *
 * Returns { slug, sessionId, parentUuid, cwd, timestamp } — any field may
 * be null if unavailable.
 *
 * Incremental reading matters because Claude Code's JSONL sometimes has
 * single rows larger than 20 KB (file-history-snapshots for tracked backups),
 * and a naive fixed-size buffer that splits mid-row fails to JSON.parse
 * subsequent rows. We buffer bytes, emit complete lines (bounded by
 * MAX_LINE_LENGTH to avoid unbounded memory), and stop as soon as we see slug.
 */
const EMPTY_SLUG_HEADER = { slug: null, sessionId: null, parentUuid: null, cwd: null, timestamp: null };

// The incremental line-parsing state machine shared by
// readFirstSlug (sync, fs.openSync/readSync) and readFirstSlugAsync (fs.promises open/read)
// — identical parsing either way, only the byte source differs. feedChunk() returns the
// resolved header as soon as a row carries `slug`; finish() handles the no-trailing-newline
// tail the same way the original inline sync version did.
function _createSlugScanner() {
  let carry = '';
  let firstRowMeta = null;
  let skippedLine = false;
  function feedChunk(text) {
    carry += text;
    // Guard: an extremely long line (no newline) shouldn't blow up RAM. If we've
    // accumulated >4MB without a newline, drop the carry and skip ahead to the next
    // newline if/when it appears.
    if (carry.length > MAX_LINE_LENGTH && carry.indexOf('\n') === -1) {
      carry = '';
      skippedLine = true;
      return null;
    }
    let nlIdx;
    while ((nlIdx = carry.indexOf('\n')) !== -1) {
      const line = carry.slice(0, nlIdx);
      carry = carry.slice(nlIdx + 1);
      if (skippedLine) { skippedLine = false; continue; } // recover from dropped giant line
      if (!line || line[0] !== '{') continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!firstRowMeta) {
        firstRowMeta = {
          slug: row.slug || null,
          sessionId: row.sessionId || null,
          parentUuid: typeof row.parentUuid === 'string' ? row.parentUuid : null,
          cwd: row.cwd || null,
          timestamp: row.timestamp || null,
        };
      }
      if (row.slug) {
        return {
          slug: row.slug,
          sessionId: row.sessionId || firstRowMeta.sessionId,
          parentUuid: typeof row.parentUuid === 'string' ? row.parentUuid : firstRowMeta.parentUuid,
          cwd: row.cwd || firstRowMeta.cwd,
          timestamp: row.timestamp || firstRowMeta.timestamp,
        };
      }
    }
    return null;
  }
  function finish() {
    // Final flush: if there's no trailing newline, try to parse the carry.
    if (carry && carry[0] === '{') {
      try {
        const row = JSON.parse(carry);
        if (row.slug) {
          return {
            slug: row.slug,
            sessionId: row.sessionId || (firstRowMeta && firstRowMeta.sessionId) || null,
            parentUuid: typeof row.parentUuid === 'string' ? row.parentUuid : (firstRowMeta && firstRowMeta.parentUuid) || null,
            cwd: row.cwd || (firstRowMeta && firstRowMeta.cwd) || null,
            timestamp: row.timestamp || (firstRowMeta && firstRowMeta.timestamp) || null,
          };
        }
      } catch {}
    }
    return firstRowMeta;
  }
  return { feedChunk, finish };
}

function readFirstSlug(filePath, maxBytes = DEFAULT_HEADER_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const CHUNK = 64 * 1024;
    const chunk = Buffer.alloc(CHUNK);
    let offset = 0;
    const scanner = _createSlugScanner();
    while (offset < maxBytes) {
      const want = Math.min(CHUNK, maxBytes - offset);
      const n = fs.readSync(fd, chunk, 0, want, offset);
      if (n <= 0) break;
      offset += n;
      const result = scanner.feedChunk(chunk.subarray(0, n).toString('utf8'));
      if (result) return result;
    }
    return scanner.finish() || EMPTY_SLUG_HEADER;
  } catch {
    return EMPTY_SLUG_HEADER;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// Async twin of readFirstSlug — fs.promises open/read instead
// of openSync/readSync, sharing _createSlugScanner's line-parsing so both stay in sync. Used
// by the session-relink scheduler tick (verifyLineageAsync below), which must never block the
// main thread with a sync read of up to 2MB on a lineage match.
async function readFirstSlugAsync(filePath, maxBytes = DEFAULT_HEADER_BYTES, sourceOptions) {
  let fh;
  try {
    if (sourceOptions !== undefined) {
      const prefix = await transcriptSource.readTranscriptPrefix(filePath, maxBytes, sourceOptions);
      const scanner = _createSlugScanner();
      for (let offset = 0; offset < prefix.length; offset += 64 * 1024) {
        const result = scanner.feedChunk(prefix.subarray(offset, offset + 64 * 1024).toString('utf8'));
        if (result) return result;
      }
      return scanner.finish() || EMPTY_SLUG_HEADER;
    }
    fh = await fs.promises.open(filePath, 'r');
    const CHUNK = 64 * 1024;
    const chunk = Buffer.alloc(CHUNK);
    let offset = 0;
    const scanner = _createSlugScanner();
    while (offset < maxBytes) {
      const want = Math.min(CHUNK, maxBytes - offset);
      const { bytesRead } = await fh.read(chunk, 0, want, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const result = scanner.feedChunk(chunk.subarray(0, bytesRead).toString('utf8'));
      if (result) return result;
    }
    return scanner.finish() || EMPTY_SLUG_HEADER;
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    return EMPTY_SLUG_HEADER;
  } finally {
    if (fh) { try { await fh.close(); } catch { /* expected: best-effort fd close, mirrors the sync twin's closeSync catch */ } }
  }
}

/**
 * Scan the first N rows of a JSONL and return the distinct sessionId values
 * that appear. In the `--resume` flow, the first rows are prefix-copied from
 * the parent session (carrying the parent's sessionId), then the file switches
 * to its own sessionId. Returning both identifies the lineage.
 */
// Shared by readPrefixSessionIds and readPrefixSessionIdsAsync — identical parsing of an
// already-read buffer's text, only the read call that produced `text` differs.
function _parsePrefixSessionIdsFromText(text, maxRows) {
  const seen = [];
  let rowCount = 0;
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    if (rowCount >= maxRows) break;
    rowCount++;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const sid = row.sessionId;
    if (sid && !seen.includes(sid)) seen.push(sid);
  }
  return seen;
}

// The provider's explicit compaction/fork link. Claude Code 2.1.330
// `/compact` mints a NEW session file whose top-level sessionId is the new id; it names its
// predecessor only in a top-level `forkedFrom.sessionId` field (rows from the 4th on). Unlike the
// prefix-copy rule, the parent id never appears as a top-level sessionId in the new file, so it
// needs its own pass over the same first-N-row buffer `_parsePrefixSessionIdsFromText` reads.
function _parseForkedFromIdsFromText(text, maxRows) {
  const seen = [];
  let rowCount = 0;
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    if (rowCount >= maxRows) break;
    rowCount++;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const fid = row.forkedFrom && row.forkedFrom.sessionId;
    if (fid && !seen.includes(fid)) seen.push(fid);
  }
  return seen;
}

// One read, both lists: the same first-N-row text feeds the prefix-copy sessionIds and the
// forkedFrom ids, so a lineage check pays one prefix read for both proofs.
function _parsePrefixLineageFromText(text, maxRows) {
  return {
    sessionIds: _parsePrefixSessionIdsFromText(text, maxRows),
    forkedFromIds: _parseForkedFromIdsFromText(text, maxRows),
  };
}

function readPrefixLineage(filePath, maxRows = DEFAULT_PREFIX_ROWS, maxBytes = DEFAULT_HEADER_BYTES * 8) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (n <= 0) return { sessionIds: [], forkedFromIds: [] };
    return _parsePrefixLineageFromText(buf.subarray(0, n).toString('utf8'), maxRows);
  } catch {
    return { sessionIds: [], forkedFromIds: [] };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* expected: best-effort fd close, mirrors readPrefixSessionIds */ } }
  }
}

function readPrefixSessionIds(filePath, maxRows = DEFAULT_PREFIX_ROWS, maxBytes = DEFAULT_HEADER_BYTES * 8) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (n <= 0) return [];
    return _parsePrefixSessionIdsFromText(buf.subarray(0, n).toString('utf8'), maxRows);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

// Async twin, fs.promises open/read — used by
// verifyLineageAsync's prefix-copy layer so the session-relink tick never blocks main with
// this file's own up-to-16MB sync read either.
async function readPrefixSessionIdsAsync(filePath, maxRows = DEFAULT_PREFIX_ROWS, maxBytes = DEFAULT_HEADER_BYTES * 8, sourceOptions) {
  let fh;
  try {
    if (sourceOptions !== undefined) {
      const prefix = await transcriptSource.readTranscriptPrefix(filePath, maxBytes, sourceOptions);
      return _parsePrefixSessionIdsFromText(prefix.toString('utf8'), maxRows);
    }
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return [];
    return _parsePrefixSessionIdsFromText(buf.subarray(0, bytesRead).toString('utf8'), maxRows);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    return [];
  } finally {
    if (fh) { try { await fh.close(); } catch { /* expected: best-effort fd close, mirrors the sync twin's closeSync catch */ } }
  }
}

// Async twin of readPrefixLineage — fs.promises (or transcript-source when sourceOptions is given),
// returning BOTH the prefix-copy sessionIds and the forkedFrom ids from one read.
async function readPrefixLineageAsync(filePath, maxRows = DEFAULT_PREFIX_ROWS, maxBytes = DEFAULT_HEADER_BYTES * 8, sourceOptions) {
  let fh;
  try {
    if (sourceOptions !== undefined) {
      const prefix = await transcriptSource.readTranscriptPrefix(filePath, maxBytes, sourceOptions);
      return _parsePrefixLineageFromText(prefix.toString('utf8'), maxRows);
    }
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return { sessionIds: [], forkedFromIds: [] };
    return _parsePrefixLineageFromText(buf.subarray(0, bytesRead).toString('utf8'), maxRows);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    return { sessionIds: [], forkedFromIds: [] };
  } finally {
    if (fh) { try { await fh.close(); } catch { /* expected: best-effort fd close, mirrors readPrefixSessionIdsAsync */ } }
  }
}

// Memo per (path, birthtimeMs). A transcript's first rows never change
// once written, so the parsed forkedFrom id list is stable for a given file identity; the caller's
// knownIds is applied at call time (a later tick's grown chain must not be masked by a stale hit).
// Bounded at 512 entries, dropping the oldest insertion (the file set of a project dir is small).
const FORKED_SUCCESSOR_CACHE_MAX = 512;
const _forkedSuccessorIdsCache = new Map(); // `${path}\u0000${birthtimeMs}` -> string[]

/**
 * True when the candidate's first DEFAULT_PREFIX_ROWS rows carry a `forkedFrom.sessionId` that is
 * one of `knownIds` — the provider's own proof this file is a compaction successor of the tab's
 * chain. Reads the prefix once per (path, birthtimeMs); an 8-arg sourceOptions is
 * forwarded to transcript-source when present.
 */
async function isForkedSuccessorAsync(candidatePath, knownIds, sourceOptions) {
  if (!knownIds || knownIds.size === 0) return false;
  let birthtimeMs = 0;
  try {
    const st = await fs.promises.stat(candidatePath);
    birthtimeMs = Number(st.birthtimeMs) || 0;
  } catch {
    return false; // expected: the candidate vanished between readdir/stat and this read; nothing to adopt
  }
  const cacheKey = `${candidatePath}\u0000${birthtimeMs}`;
  let forkedFromIds = _forkedSuccessorIdsCache.get(cacheKey);
  if (forkedFromIds === undefined) {
    forkedFromIds = (await readPrefixLineageAsync(candidatePath, DEFAULT_PREFIX_ROWS, DEFAULT_HEADER_BYTES * 8, sourceOptions)).forkedFromIds;
    _forkedSuccessorIdsCache.set(cacheKey, forkedFromIds);
    if (_forkedSuccessorIdsCache.size > FORKED_SUCCESSOR_CACHE_MAX) {
      _forkedSuccessorIdsCache.delete(_forkedSuccessorIdsCache.keys().next().value); // drop oldest
    }
  }
  for (const id of forkedFromIds) {
    if (knownIds.has(id)) return true;
  }
  return false;
}

/**
 * Compute the canonical slug for a CTM tab.
 *
 * Preference order:
 *   1. Self-ref agent_sessions row (agent_session_id == ctm_session_id).
 *      This is the tab's original conversation; its slug is authoritative.
 *   2. Earliest non-empty slug among agent_sessions rows for this tab.
 *      Covers tabs where the self-ref was deleted or never existed (e.g.
 *      tabs created via --resume of an already-continued session).
 *
 * Returns the slug string, or null if no row has a populated slug.
 *
 * Backward-compat: empty slug values (un-backfilled) are skipped, not treated
 * as the canonical. This lets the migration progressively backfill without
 * poisoning the lookup during the transition.
 */
function canonicalSlugForTab(db, ctmSessionId) {
  try {
    const selfRef = db.prepare(
      "SELECT slug FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id = ? AND slug IS NOT NULL AND slug != ''"
    ).get(ctmSessionId, ctmSessionId);
    if (selfRef && selfRef.slug) return selfRef.slug;
    const earliest = db.prepare(
      "SELECT slug FROM agent_sessions WHERE ctm_session_id = ? AND slug IS NOT NULL AND slug != '' ORDER BY created_at ASC LIMIT 1"
    ).get(ctmSessionId);
    return (earliest && earliest.slug) || null;
  } catch {
    return null;
  }
}

/**
 * Fetch all known agent_session_ids for a tab — the "chain" against which
 * prefix-copy sessionIds are checked.
 */
function knownAgentIdsForTab(db, ctmSessionId) {
  try {
    const rows = db.prepare(
      'SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ?'
    ).all(ctmSessionId);
    return new Set(rows.map((r) => r.agent_session_id));
  } catch {
    return new Set();
  }
}

/**
 * Verify that a candidate JSONL legitimately belongs to the given CTM tab.
 *
 * tabContext:
 *   {
 *     ctmSessionId: string  (required)
 *     cwd:          string  (tab's cwd for structural check)
 *     createdAt:    number  (ms epoch for timestamp sanity)
 *   }
 *
 * Returns:
 *   { ok: true, reason: 'forked_from' | 'slug_match' | 'prefix_copy', details?: object }
 *   { ok: false, reason: string, details?: object }
 *
 * Reasons for rejection include:
 *   'unreadable', 'cwd_mismatch', 'unverifiable_no_slug', 'slug_mismatch',
 *   'no_canonical_slug'.
 */
function verifyLineage(candidatePath, tabContext, db) {
  const header = readFirstSlug(candidatePath);
  if (!header.sessionId && !header.slug) {
    return { ok: false, reason: 'unreadable', details: { filePath: candidatePath } };
  }

  // Structural gate: cwd must match. Preserves the one check from the old
  // verifier that is authoritatively cheap.
  if (tabContext.cwd && header.cwd &&
      normalizeCwd(header.cwd) !== normalizeCwd(tabContext.cwd)) {
    return {
      ok: false,
      reason: 'cwd_mismatch',
      details: { tab: tabContext.cwd, file: header.cwd },
    };
  }

  const canonicalSlug = canonicalSlugForTab(db, tabContext.ctmSessionId);

  // Layer 0: the provider's explicit compaction/fork link outranks the slug heuristic. Checked
  // after the cwd gate (a structural refusal still wins) and before slug — an explicit link is
  // stronger proof than a heuristic match. One prefix read feeds this and the prefix-copy layer.
  const knownIds = knownAgentIdsForTab(db, tabContext.ctmSessionId);
  if (knownIds.size > 0) {
    const { sessionIds, forkedFromIds } = readPrefixLineage(candidatePath);
    for (const fid of forkedFromIds) {
      if (knownIds.has(fid)) {
        return { ok: true, reason: 'forked_from', details: { matchedAgentId: fid } };
      }
    }

    // Layer 1: slug match. The primary, cheap, reliable signal.
    if (canonicalSlug && header.slug && canonicalSlug === header.slug) {
      return { ok: true, reason: 'slug_match', details: { slug: canonicalSlug } };
    }

    // Layer 2: prefix-copy. If any of the candidate's first N sessionIds
    // match an existing agent_session of this tab, the candidate is a
    // --resume of our chain.
    for (const sid of sessionIds) {
      if (knownIds.has(sid)) {
        return { ok: true, reason: 'prefix_copy', details: { matchedAgentId: sid } };
      }
    }
  } else if (canonicalSlug && header.slug && canonicalSlug === header.slug) {
    // No known agent ids can still carry a canonical slug in principle; keep the slug layer reachable.
    return { ok: true, reason: 'slug_match', details: { slug: canonicalSlug } };
  }

  // Layer 3: lsof — deferred. Wiring it in requires passing the tab's PTY
  // PID into tabContext; the scheduler job has it on `session.ptyProcess.pid`.
  // For now we leave the layer open and refuse below. When wired, this is:
  //   if (tabContext.ptyPid && (await lsofSessionIdForPty(ptyPid)) === expectedSid) return ok
  // (Non-async now; relink is synchronous.)

  // Refusal cases. Order matters for diagnostics:
  if (!header.slug) {
    // Backward-compat: older Claude Code might not write slug. We can't
    // confirm, so we refuse — safer than cross-linking.
    return { ok: false, reason: 'unverifiable_no_slug', details: { filePath: candidatePath } };
  }
  if (!canonicalSlug) {
    return { ok: false, reason: 'no_canonical_slug', details: { ctmSessionId: tabContext.ctmSessionId } };
  }
  return {
    ok: false,
    reason: 'slug_mismatch',
    details: { canonical: canonicalSlug, candidate: header.slug },
  };
}

// Async twin of verifyLineage — same decision logic, only the
// two fs reads (readFirstSlug/readPrefixSessionIds) are swapped for their async twins. The
// session-relink scheduler tick awaits this instead of calling verifyLineage synchronously.
// Kept as its own function (rather than threading a sync/async flag through verifyLineage)
// since the control flow is short and this keeps both callable independently — verifyLineage's
// sync form stays exported for callers that cannot await.
async function verifyLineageAsync(candidatePath, tabContext, db, sourceOptions) {
  const header = await readFirstSlugAsync(candidatePath, DEFAULT_HEADER_BYTES, sourceOptions);
  if (!header.sessionId && !header.slug) {
    return { ok: false, reason: 'unreadable', details: { filePath: candidatePath } };
  }

  if (tabContext.cwd && header.cwd &&
      normalizeCwd(header.cwd) !== normalizeCwd(tabContext.cwd)) {
    return {
      ok: false,
      reason: 'cwd_mismatch',
      details: { tab: tabContext.cwd, file: header.cwd },
    };
  }

  const canonicalSlug = canonicalSlugForTab(db, tabContext.ctmSessionId);

  // The provider's explicit `forkedFrom.sessionId` link, checked after the cwd gate and before
  // the slug heuristic (see the sync twin). One prefix read feeds this and the prefix-copy layer.
  const knownIds = knownAgentIdsForTab(db, tabContext.ctmSessionId);
  if (knownIds.size > 0) {
    const { sessionIds, forkedFromIds } = await readPrefixLineageAsync(candidatePath, DEFAULT_PREFIX_ROWS, DEFAULT_HEADER_BYTES * 8, sourceOptions);
    for (const fid of forkedFromIds) {
      if (knownIds.has(fid)) {
        return { ok: true, reason: 'forked_from', details: { matchedAgentId: fid } };
      }
    }
    if (canonicalSlug && header.slug && canonicalSlug === header.slug) {
      return { ok: true, reason: 'slug_match', details: { slug: canonicalSlug } };
    }
    for (const sid of sessionIds) {
      if (knownIds.has(sid)) {
        return { ok: true, reason: 'prefix_copy', details: { matchedAgentId: sid } };
      }
    }
  } else if (canonicalSlug && header.slug && canonicalSlug === header.slug) {
    return { ok: true, reason: 'slug_match', details: { slug: canonicalSlug } };
  }

  if (!header.slug) {
    return { ok: false, reason: 'unverifiable_no_slug', details: { filePath: candidatePath } };
  }
  if (!canonicalSlug) {
    return { ok: false, reason: 'no_canonical_slug', details: { ctmSessionId: tabContext.ctmSessionId } };
  }
  return {
    ok: false,
    reason: 'slug_mismatch',
    details: { canonical: canonicalSlug, candidate: header.slug },
  };
}

module.exports = {
  readFirstSlug,
  readFirstSlugAsync,
  readPrefixSessionIds,
  readPrefixSessionIdsAsync,
  readPrefixLineage,
  readPrefixLineageAsync,
  isForkedSuccessorAsync,
  _parseForkedFromIdsFromText,
  canonicalSlugForTab,
  knownAgentIdsForTab,
  verifyLineage,
  verifyLineageAsync,
};
