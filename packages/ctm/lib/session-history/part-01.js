// @a4-section session-history/part-01 -- moved verbatim from ../session-history.js (V lines 21-736) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let _codexRolloutRowWithFileInfo, _hydrateCodexStateThreadRow, _readCodexRolloutMetadata, codexPaths, fs,
  getAgentResumeSpec, getCodexThreadResumeCwdInfo, homeDirectory, normalizeAgentType, path, transcriptSource;
srv.$mirrors({
  _codexRolloutRowWithFileInfo: (v) => { _codexRolloutRowWithFileInfo = v; },
  _hydrateCodexStateThreadRow: (v) => { _hydrateCodexStateThreadRow = v; },
  _readCodexRolloutMetadata: (v) => { _readCodexRolloutMetadata = v; }, codexPaths: (v) => { codexPaths = v; },
  fs: (v) => { fs = v; }, getAgentResumeSpec: (v) => { getAgentResumeSpec = v; },
  getCodexThreadResumeCwdInfo: (v) => { getCodexThreadResumeCwdInfo = v; },
  homeDirectory: (v) => { homeDirectory = v; }, normalizeAgentType: (v) => { normalizeAgentType = v; },
  path: (v) => { path = v; }, transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end

const DEFAULT_CODEX_LOOKBACK_SEC = 10;
const DEFAULT_CODEX_MAX_DELAY_SEC = 180;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_ROLLOUT_BASENAME_RE = /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.bak)?(?:\.zst)?$/i;

// Rollout candidates on disk: live `.jsonl` plus zstd-compressed cold
// archives (`.jsonl.zst`) that newer Codex versions write.
function isCodexRolloutCandidateName(name) {
  const n = String(name || '');
  return n.endsWith('.jsonl') || transcriptSource.isZstSiblingName(n);
}

// Rollouts are addressed by logical `.jsonl` name; lib/transcript-source.js serves a Codex `.zst` sibling
// (or an archive) from its frame cache, so every read below goes through it.
function _transcriptExists(filePath) {
  return transcriptSource.statTranscriptSync(filePath).exists;
}

// A candidate list may name a rollout by its `.jsonl` and its `.jsonl.zst` sibling: one entry each.
function dedupeLogicalRollouts(filePaths) {
  return [...new Set((Array.isArray(filePaths) ? filePaths : []).map(transcriptSource.logicalTranscriptPath))];
}

function getResumeSpec(agentType, resumeId) {
  return getAgentResumeSpec(agentType || 'claude', resumeId);
}

function extractResumeTarget(agentType, args) {
  agentType = normalizeAgentType(agentType) || agentType;
  const list = Array.isArray(args) ? args : [];
  if (agentType === 'codex') {
    const idx = list.indexOf('resume');
    return idx >= 0 && list[idx + 1] ? { index: idx, valueIndex: idx + 1, sessionId: list[idx + 1] } : null;
  }
  if (agentType === 'gemini') {
    const idx = list.indexOf('--session');
    return idx >= 0 && list[idx + 1] ? { index: idx, valueIndex: idx + 1, sessionId: list[idx + 1] } : null;
  }
  const idx = list.indexOf('--resume');
  return idx >= 0 && list[idx + 1] ? { index: idx, valueIndex: idx + 1, sessionId: list[idx + 1] } : null;
}

function codexRolloutFileInfo(filePath) {
  if (!filePath) return null;
  const match = path.basename(filePath).match(CODEX_ROLLOUT_BASENAME_RE);
  if (!match) return null;
  return {
    rolloutPrefix: match[1],
    threadId: match[2].toLowerCase(),
  };
}

function codexRolloutIdFromPath(filePath) {
  return codexRolloutFileInfo(filePath)?.threadId || '';
}

function codexRolloutFileMatchesThread(filePath, threadId) {
  const wanted = String(threadId || '').trim().toLowerCase();
  if (!UUID_RE.test(wanted)) return false;
  const pathId = codexRolloutIdFromPath(filePath);
  if (pathId && pathId !== wanted) {
    const meta = _readCodexRolloutMetadata(filePath);
    return String(meta?.id || '').toLowerCase() === wanted;
  }
  if (pathId === wanted) {
    const meta = _readCodexRolloutMetadata(filePath);
    return !meta?.id || String(meta.id).toLowerCase() === wanted;
  }
  const meta = _readCodexRolloutMetadata(filePath);
  return String(meta?.id || '').toLowerCase() === wanted;
}

function codexSessionSearchRoots(sessionsRoot, homeDir = homeDirectory()) {
  if (sessionsRoot) return fs.existsSync(sessionsRoot) ? [sessionsRoot] : [];
  return codexPaths.codexSessionSearchRoots(homeDir, { existingOnly: true });
}

function sortCodexRolloutFiles(files) {
  return [...new Set(files)]
    .map((filePath) => {
      let mtimeMs = 0;
      mtimeMs = transcriptSource.statTranscriptSync(filePath).mtimeMs || 0;
      return { filePath, info: codexRolloutFileInfo(filePath), mtimeMs };
    })
    .sort((a, b) => {
      if (a.info && b.info) {
        const byPrefix = b.info.rolloutPrefix.localeCompare(a.info.rolloutPrefix);
        return byPrefix || b.filePath.localeCompare(a.filePath);
      }
      if (a.info && !b.info) return -1;
      if (!a.info && b.info) return 1;
      return (b.mtimeMs - a.mtimeMs) || b.filePath.localeCompare(a.filePath);
    })
    .map((entry) => entry.filePath);
}

function codexStateDbPath(homeDir = homeDirectory()) {
  return codexPaths.codexStateDbPath(homeDir);
}

function openCodexStateDb(homeDir = homeDirectory(), options = {}) {
  const Database = require('better-sqlite3');
  const dbPath = codexStateDbPath(homeDir);
  if (!fs.existsSync(dbPath)) return null;
  return new Database(dbPath, { readonly: options.readonly !== false });
}

function getCodexStateThreadById(threadId, homeDir = homeDirectory()) {
  const wanted = String(threadId || '').trim().toLowerCase();
  if (!UUID_RE.test(wanted)) return null;
  let db = null;
  try {
    db = openCodexStateDb(homeDir);
    if (!db) return null;
    return db.prepare('SELECT * FROM threads WHERE id = ?').get(wanted) || null;
  } catch {
    return null; /* expected: an unreadable/corrupt state DB degrades to "unknown thread" for
      this best-effort lookup -- callers that need to distinguish that from a genuine unknown
      thread use locateCodexRollout() below, which surfaces state_db_unavailable instead. */
  } finally {
    try { if (db) db.close(); } catch { /* expected: the state-db handle may be null (open threw) or already invalid after a failed open/query; closing is best-effort teardown and a close failure must not mask the result or throw out of finally */ }
  }
}

// The boundary parser for a `codex resume <X>` target. The Codex state
// DB (~/.codex/state_5.sqlite, `threads` table) is the authority for "does thread X exist" --
// Codex itself resolves `resume <id>` through that table (see findCodexStateRolloutPath's
// comment above). This NEVER walks the filesystem; it only stats the one rollout path the state
// row names (plus, on a filename/id mismatch, consults the prebuilt in-memory rollout index
// while it's fresh -- never a fresh directory walk).
//
// @param {string} threadId
// @param {{ homeDir?: string, openStateDb?: (homeDir) => import('better-sqlite3').Database|null }} [opts]
//   openStateDb is DI for tests; default is openCodexStateDb (readonly).
// @returns {{ status: 'found'|'unknown_thread'|'rollout_missing'|'state_db_unavailable'|'invalid_id', rolloutPath: string, stateRow: object|null, error: string }}
function locateCodexRollout(threadId, opts = {}) {
  const wanted = String(threadId || '').trim().toLowerCase();
  if (!UUID_RE.test(wanted)) {
    return { status: 'invalid_id', rolloutPath: '', stateRow: null, error: '' };
  }
  const homeDir = opts.homeDir !== undefined ? opts.homeDir : homeDirectory();
  const openStateDb = typeof opts.openStateDb === 'function' ? opts.openStateDb : openCodexStateDb;
  let db = null;
  try {
    db = openStateDb(homeDir);
    if (!db) {
      return { status: 'state_db_unavailable', rolloutPath: '', stateRow: null, error: 'state_db_missing' };
    }
    const row = db.prepare('SELECT * FROM threads WHERE id = ?').get(wanted) || null;
    if (!row) {
      return { status: 'unknown_thread', rolloutPath: '', stateRow: null, error: '' };
    }
    const rolloutPath = row.rollout_path || '';
    if (!rolloutPath || !_transcriptExists(rolloutPath)) { // a rollout that exists only as its .zst sibling is found
      return { status: 'rollout_missing', rolloutPath, stateRow: row, error: '' };
    }
    if (codexRolloutFileMatchesThread(rolloutPath, wanted)) {
      return { status: 'found', rolloutPath, stateRow: row, error: '' };
    }
    // The row's rollout_path exists but doesn't verify against this thread id (filename/
    // session_meta id mismatch). Fall back to the prebuilt rollout index for a verified
    // alternate path ONLY while it's fresh -- an id missing from a stale/absent index is
    // "rollout_missing", never a fresh filesystem walk from this function.
    if (_codexRolloutIndexFresh(homeDir)) {
      const indexHits = _codexRolloutIndexCandidates(wanted, null, homeDir) || [];
      const verified = indexHits.find((candidate) => codexRolloutFileMatchesThread(candidate, wanted));
      if (verified) return { status: 'found', rolloutPath: verified, stateRow: row, error: '' };
    }
    return { status: 'rollout_missing', rolloutPath, stateRow: row, error: '' };
  } catch (e) {
    return { status: 'state_db_unavailable', rolloutPath: '', stateRow: null, error: e?.code || e?.message || 'unknown_error' };
  } finally {
    try { if (db) db.close(); } catch { /* expected: db handle may already be invalid after a partial-open failure */ }
  }
}

function findCodexStateRolloutPath(threadId, homeDir = homeDirectory()) {
  const row = getCodexStateThreadById(threadId, homeDir);
  try {
    const rolloutPath = row?.rollout_path || '';
    if (!rolloutPath || !_transcriptExists(rolloutPath)) return '';
    // Codex `resume <thread-id>` resolves through this table. In real state
    // files, threads.id can point at a rollout whose filename/session_meta id is
    // different, so treating the filename id as authoritative makes CTM read a
    // stale transcript while the live process writes elsewhere.
    return rolloutPath;
  } catch {
    return '';
  }
}

function findCodexSessionFiles(threadId, sessionsRoot, homeDir = homeDirectory(), options = {}) {
  const wanted = String(threadId || '').trim().toLowerCase();
  if (!UUID_RE.test(wanted)) return [];
  const matches = [];
  const metadataFallbackCandidates = [];
  const indexedPath = sessionsRoot ? '' : findCodexStateRolloutPath(wanted, homeDir);
  const indexedPathMatchesWanted = indexedPath && codexRolloutFileMatchesThread(indexedPath, wanted);
  if (indexedPathMatchesWanted) {
    matches.push(indexedPath);
  }
  // Consult the prebuilt rollout index first. Only trust it when it yields a verified
  // filename match — an empty/failed result falls through to the legacy walk, which also owns
  // the metadata-fallback scan (rollouts whose filename id differs from their session_meta id).
  const indexHits = _codexRolloutIndexCandidates(wanted, sessionsRoot, homeDir);
  if (indexHits) {
    const verified = indexHits.filter((fullPath) => codexRolloutFileMatchesThread(fullPath, wanted));
    if (verified.length > 0) {
      matches.push(...verified);
      const sortedIndexed = sortCodexRolloutFiles(dedupeLogicalRollouts(matches));
      return indexedPathMatchesWanted
        ? [indexedPath, ...sortedIndexed.filter((filePath) => filePath !== indexedPath)]
        : sortedIndexed;
    }
  }
  // `options.indexOnly` returns [] here without ever falling through to
  // the legacy walk below -- a caller on this path (e.g. the launch-plan worker's cwd lookup)
  // gets an honest "nothing indexed", not a directory tree scan on every call. Callers that need
  // to distinguish "not a Codex thread" from "state DB unreadable" for that same target use
  // locateCodexRollout() (state-DB-authoritative, also never walks the filesystem) instead.
  if (options.indexOnly === true) return indexedPathMatchesWanted ? [indexedPath] : [];
  const stack = codexSessionSearchRoots(sessionsRoot, homeDir);
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = transcriptSource.logicalTranscriptPath(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (entry.isFile() && codexRolloutIdFromPath(fullPath) === wanted) {
        if (!codexRolloutFileMatchesThread(fullPath, wanted)) continue;
        matches.push(fullPath);
      } else if (entry.isFile() && isCodexRolloutCandidateName(entry.name)) {
        metadataFallbackCandidates.push(fullPath);
      }
    }
  }
  if (matches.length === 0) {
    for (const fullPath of metadataFallbackCandidates) {
      if (codexRolloutFileMatchesThread(fullPath, wanted)) matches.push(fullPath);
    }
  }
  const sorted = sortCodexRolloutFiles(dedupeLogicalRollouts(matches));
  return indexedPathMatchesWanted
    ? [indexedPath, ...sorted.filter((filePath) => filePath !== indexedPath)]
    : sorted;
}

// Prebuilt rollout index (filename-id → paths). The restore loop resolved every codex
// session through findCodexSessionFilesByFilename / findCodexSessionFiles, each doing a FULL
// synchronous readdirSync walk of ~/.codex/sessions (a deep date-sharded tree) on main. The
// orchestrator prebuilds this index ONCE with async fs.promises.readdir before the loop
// (mirroring server.js's _prebuildRestoreProjectsIndex); while fresh, filename-id lookups are
// Map hits. An id MISSING from the index falls through to the legacy walk (identical behavior
// for genuinely-new/absent rollouts), so the index can only make hits cheaper, never change
// results. CTM_CODEX_ROLLOUT_INDEX_TTL_MS tunes freshness (default 120s ≈ one restore pass).
let _codexRolloutIndex = null; // { builtAt, homeDir, byId: Map<threadId, string[]> }
let _CODEX_ROLLOUT_INDEX_TTL_MS; srv.$step(() => { (_CODEX_ROLLOUT_INDEX_TTL_MS = Math.max(5000, Number(process.env.CTM_CODEX_ROLLOUT_INDEX_TTL_MS) || 120000)); }, 'const');

async function prebuildCodexRolloutIndex(homeDir = homeDirectory()) {
  const fsp = fs.promises;
  const byId = new Map();
  const stack = codexSessionSearchRoots(null, homeDir);
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = transcriptSource.logicalTranscriptPath(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const id = codexRolloutIdFromPath(fullPath);
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(fullPath);
    }
  }
  _codexRolloutIndex = { builtAt: Date.now(), homeDir: homeDir || '', byId };
  return _codexRolloutIndex;
}

function _codexRolloutIndexFresh(homeDir) {
  return !!_codexRolloutIndex
    && _codexRolloutIndex.homeDir === (homeDir || '')
    && (Date.now() - _codexRolloutIndex.builtAt) < _CODEX_ROLLOUT_INDEX_TTL_MS;
}

// Indexed candidates for a thread id, or null when the index can't answer (stale index, id not
// indexed, or a sessionsRoot the index doesn't cover) — null means "use the legacy walk".
function _codexRolloutIndexCandidates(wanted, sessionsRoot, homeDir) {
  if (!_codexRolloutIndexFresh(homeDir)) return null;
  const all = _codexRolloutIndex.byId.get(wanted);
  if (!all || all.length === 0) return null;
  if (!sessionsRoot) return all;
  const rootPrefix = path.resolve(sessionsRoot) + path.sep;
  const scoped = all.filter((p) => p.startsWith(rootPrefix));
  return scoped.length > 0 ? scoped : null;
}

function _resetCodexRolloutIndexForTests() { _codexRolloutIndex = null; }

// the index above was
// prebuilt only on main and in the launch-plan worker, so every read-pool worker's codex resolve
// fell to the synchronous readdirSync walk. Build/refresh it in whatever thread calls this;
// concurrent callers for one homeDir share a single in-flight build.
let _codexRolloutIndexBuild = null; // { homeDir, promise }
function ensureCodexRolloutIndex(homeDir = homeDirectory()) {
  const key = homeDir || '';
  if (_codexRolloutIndexFresh(key)) return Promise.resolve(_codexRolloutIndex);
  if (!_codexRolloutIndexBuild || _codexRolloutIndexBuild.homeDir !== key) {
    const promise = Promise.resolve()
      .then(() => prebuildCodexRolloutIndex(key))
      .finally(() => { if (_codexRolloutIndexBuild?.promise === promise) _codexRolloutIndexBuild = null; });
    _codexRolloutIndexBuild = { homeDir: key, promise };
  }
  return _codexRolloutIndexBuild.promise;
}

// Diagnostics/tests: freshness against `homeDir` plus the built index's shape (null/0 when absent).
function codexRolloutIndexStatus(homeDir = homeDirectory()) {
  return {
    fresh: _codexRolloutIndexFresh(homeDir),
    builtAt: _codexRolloutIndex ? _codexRolloutIndex.builtAt : null,
    size: _codexRolloutIndex ? _codexRolloutIndex.byId.size : 0,
  };
}

function findCodexSessionFilesByFilename(threadId, sessionsRoot, homeDir = homeDirectory(), options = {}) {
  const wanted = String(threadId || '').trim().toLowerCase();
  if (!UUID_RE.test(wanted)) return [];
  const matches = [];
  const indexed = _codexRolloutIndexCandidates(wanted, sessionsRoot, homeDir);
  if (indexed) {
    for (const fullPath of indexed) {
      if (codexRolloutFileMatchesThread(fullPath, wanted)) matches.push(fullPath);
    }
    return sortCodexRolloutFiles(dedupeLogicalRollouts(matches));
  }
  if (options.indexOnly === true) return [];
  const stack = codexSessionSearchRoots(sessionsRoot, homeDir);
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = transcriptSource.logicalTranscriptPath(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (entry.isFile() && codexRolloutIdFromPath(fullPath) === wanted) {
        if (!codexRolloutFileMatchesThread(fullPath, wanted)) continue;
        matches.push(fullPath);
      }
    }
  }
  return sortCodexRolloutFiles(dedupeLogicalRollouts(matches));
}

function parseSessionStartMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return parseSessionStartMs(Number(raw));
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function cleanCodexCwdPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const normalized = path.normalize(path.isAbsolute(raw) ? raw : path.resolve(raw));
  return normalized.replace(/\/+$/, '') || path.parse(normalized).root;
}

function realpathCodexCwdPath(value) {
  const cleaned = cleanCodexCwdPath(value);
  if (!cleaned) return '';
  try {
    const realpath = fs.realpathSync.native ? fs.realpathSync.native(cleaned) : fs.realpathSync(cleaned);
    return cleanCodexCwdPath(realpath);
  } catch {
    // The cwd may point at an already-removed worktree; fall back to lexical aliases.
    return cleaned;
  }
}

function codexCwdVariants(value) {
  const variants = new Set();
  const add = (candidate) => {
    const cleaned = cleanCodexCwdPath(candidate);
    if (!cleaned) return;
    variants.add(cleaned);
    if (cleaned === '/tmp') variants.add('/private/tmp');
    else if (cleaned.startsWith('/tmp/')) variants.add(`/private${cleaned}`);
    else if (cleaned === '/private/tmp') variants.add('/tmp');
    else if (cleaned.startsWith('/private/tmp/')) variants.add(`/tmp/${cleaned.slice('/private/tmp/'.length)}`);
  };
  add(value);
  add(realpathCodexCwdPath(value));
  return [...variants];
}

function codexCwdMatches(a, b) {
  const bVariants = new Set(codexCwdVariants(b));
  return codexCwdVariants(a).some((variant) => bVariants.has(variant));
}

function getCodexThreadById(threadId, homeDir = homeDirectory()) {
  if (!threadId) return null;
  const rolloutFiles = findCodexSessionFilesByFilename(threadId, null, homeDir);
  for (const filePath of rolloutFiles) {
    const row = _readCodexRolloutMetadata(filePath);
    if (row) return _codexRolloutRowWithFileInfo(row, filePath, { source: 'codex_rollout' });
  }
  let db = null;
  try {
    db = openCodexStateDb(homeDir);
    if (!db) return null;
    const row = db.prepare(
      'SELECT * FROM threads WHERE id = ?'
    ).get(threadId) || null;
    return _hydrateCodexStateThreadRow(row, homeDir);
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch { /* expected: the state-db handle may be null (open threw) or already invalid after a failed open/query; closing is best-effort teardown and a close failure must not mask the result or throw out of finally */ }
  }
}

function sameResolvedPath(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left || !right) return false;
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

function checkCodexStateDbHealth(homeDir = homeDirectory()) {
  const dbPath = codexStateDbPath(homeDir);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'state_db_missing', dbPath };
  }
  let db = null;
  try {
    db = openCodexStateDb(homeDir);
    if (!db) return { ok: false, reason: 'state_db_missing', dbPath };
    const rows = db.prepare('PRAGMA integrity_check').all();
    const messages = rows
      .map((row) => String(Object.values(row)[0] || '').trim())
      .filter(Boolean);
    const ok = messages.length === 1 && messages[0].toLowerCase() === 'ok';
    return {
      ok,
      reason: ok ? 'ok' : 'state_db_corrupt',
      dbPath,
      messages: messages.slice(0, 20),
    };
  } catch (e) {
    return { ok: false, reason: 'state_db_unreadable', dbPath, error: e.message };
  } finally {
    try { if (db) db.close(); } catch { /* expected: the state-db handle may be null (open threw) or already invalid after a failed open/query; closing is best-effort teardown and a close failure must not mask the result or throw out of finally */ }
  }
}

function checkCodexStateIntegrity(homeDir = homeDirectory()) {
  const health = checkCodexStateDbHealth(homeDir);
  if (health.ok) return { ok: true, reason: 'ok', messages: health.messages || ['ok'] };
  return {
    ok: false,
    reason: health.reason || 'state_db_unreadable',
    messages: Array.isArray(health.messages) && health.messages.length
      ? health.messages
      : (health.error ? [health.error] : []),
    dbPath: health.dbPath || codexStateDbPath(homeDir),
    error: health.error || '',
  };
}

function inspectCodexStateThreadRollout(threadId, expectedRolloutPath, opts = {}) {
  const wanted = String(threadId || '').trim().toLowerCase();
  const rolloutPath = String(expectedRolloutPath || '').trim();
  const homeDir = opts.homeDir || homeDirectory();
  if (!UUID_RE.test(wanted)) return { ok: false, mismatch: false, reason: 'invalid_thread_id' };
  if (!rolloutPath) return { ok: false, mismatch: false, reason: 'missing_expected_rollout_path' };
  if (!_transcriptExists(rolloutPath)) return { ok: false, mismatch: false, reason: 'expected_rollout_missing' };
  if (codexRolloutIdFromPath(rolloutPath) !== wanted) {
    return { ok: false, mismatch: false, reason: 'expected_rollout_filename_mismatch' };
  }
  if (!codexRolloutFileMatchesThread(rolloutPath, wanted)) {
    return { ok: false, mismatch: false, reason: 'expected_rollout_metadata_mismatch' };
  }

  const stateRow = getCodexStateThreadById(wanted, homeDir);
  if (!stateRow) return { ok: false, mismatch: false, reason: 'state_thread_missing' };
  const currentRolloutPath = String(stateRow.rollout_path || '').trim();
  const currentRolloutId = codexRolloutIdFromPath(currentRolloutPath);
  if (sameResolvedPath(currentRolloutPath, rolloutPath)) {
    return {
      ok: true,
      mismatch: false,
      reason: 'already_matches',
      stateRolloutPath: currentRolloutPath,
      expectedRolloutPath: rolloutPath,
      stateRolloutId: currentRolloutId,
      expectedRolloutId: wanted,
    };
  }
  return {
    ok: false,
    mismatch: true,
    reason: currentRolloutPath ? 'state_rollout_mismatch' : 'state_rollout_missing',
    stateRolloutPath: currentRolloutPath,
    expectedRolloutPath: rolloutPath,
    stateRolloutId: currentRolloutId || '',
    expectedRolloutId: wanted,
  };
}

function backupCodexStateDb(dbPath, opts = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return '';
  const backupDir = opts.backupDir || path.dirname(dbPath);
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `state_5.sqlite.ctm-backup-${stamp}.bak`);
  fs.copyFileSync(dbPath, backupPath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.copyFileSync(sidecar, `${backupPath}${suffix}`);
    }
  }
  return backupPath;
}

function _codexStateRepairValues(threadId, rolloutPath, existing = {}) {
  const rollout = _codexRolloutRowWithFileInfo(_readCodexRolloutMetadata(rolloutPath), rolloutPath);
  if (!rollout) return null;
  const createdAt = rollout.created_at || existing.created_at || Math.floor(Date.now() / 1000);
  const updatedAt = rollout.updated_at || existing.updated_at || createdAt;
  const createdAtMs = rollout._preciseCreatedMs || existing.created_at_ms || (createdAt * 1000);
  const updatedAtMs = Math.max(updatedAt * 1000, createdAtMs);
  return {
    id: String(threadId || '').trim().toLowerCase(),
    rollout_path: rolloutPath,
    created_at: createdAt,
    updated_at: updatedAt,
    source: rollout.source || existing.source || 'cli',
    model_provider: rollout.model_provider || existing.model_provider || 'openai',
    cwd: rollout.cwd || existing.cwd || '',
    // On repair the row must reflect the CORRECT rollout. Codex's own convention is
    // title == first user message, so when the rollout has no explicit title signal fall back to
    // its first_user_message rather than keeping the stale (wrong-session) title.
    title: rollout.title || rollout.first_user_message || existing.title || '',
    sandbox_policy: existing.sandbox_policy || '',
    approval_mode: existing.approval_mode || '',
    tokens_used: existing.tokens_used || 0,
    has_user_event: rollout.first_user_message || existing.has_user_event ? 1 : 0,
    archived: existing.archived || 0,
    archived_at: existing.archived_at || null,
    git_sha: existing.git_sha || null,
    git_branch: rollout.git_branch || existing.git_branch || null,
    git_origin_url: existing.git_origin_url || null,
    cli_version: rollout.cli_version || existing.cli_version || '',
    first_user_message: rollout.first_user_message || existing.first_user_message || '',
    agent_nickname: existing.agent_nickname || null,
    agent_role: existing.agent_role || null,
    memory_mode: existing.memory_mode || 'enabled',
    model: rollout.model || existing.model || null,
    reasoning_effort: existing.reasoning_effort || null,
    agent_path: existing.agent_path || null,
    created_at_ms: createdAtMs,
    updated_at_ms: updatedAtMs,
  };
}

function _sqliteDefaultValueForColumn(name) {
  if (name === 'source') return 'cli';
  if (name === 'model_provider') return 'openai';
  if (name === 'cwd' || name === 'title' || name === 'sandbox_policy' || name === 'approval_mode') return '';
  if (name === 'first_user_message' || name === 'cli_version') return '';
  if (name === 'memory_mode') return 'enabled';
  if (name === 'tokens_used' || name === 'has_user_event' || name === 'archived') return 0;
  if (name.endsWith('_at') || name.endsWith('_at_ms')) return Math.floor(Date.now() / 1000);
  return '';
}

function _writeCodexStateThread(db, values, exists) {
  const cols = db.prepare('PRAGMA table_info(threads)').all();
  const colNames = new Set(cols.map((col) => col.name));
  if (exists) {
    const names = Object.keys(values).filter((name) => name !== 'id' && colNames.has(name) && values[name] !== undefined);
    const sql = `UPDATE threads SET ${names.map((name) => `${name} = ?`).join(', ')} WHERE id = ?`;
    db.prepare(sql).run(...names.map((name) => values[name]), values.id);
    return 'updated';
  }

  const insertValues = {};
  for (const col of cols) {
    if (values[col.name] !== undefined) {
      insertValues[col.name] = values[col.name];
    } else if (col.notnull && col.dflt_value == null) {
      insertValues[col.name] = _sqliteDefaultValueForColumn(col.name);
    }
  }
  const names = Object.keys(insertValues);
  const placeholders = names.map(() => '?').join(', ');
  db.prepare(`INSERT INTO threads (${names.join(', ')}) VALUES (${placeholders})`)
    .run(...names.map((name) => insertValues[name]));
  return 'inserted';
}

function repairCodexStateThreadRollout(threadId, expectedRolloutPath, opts = {}) {
  const wanted = String(threadId || '').trim().toLowerCase();
  const rolloutPath = String(expectedRolloutPath || '').trim();
  const homeDir = opts.homeDir || homeDirectory();
  if (!UUID_RE.test(wanted)) return { ok: false, repaired: false, mismatch: false, blocked: false, reason: 'invalid_thread_id' };
  if (!rolloutPath || !_transcriptExists(rolloutPath)) return { ok: false, repaired: false, mismatch: false, blocked: false, reason: 'expected_rollout_missing' };
  if (codexRolloutIdFromPath(rolloutPath) !== wanted) return { ok: false, repaired: false, mismatch: false, blocked: false, reason: 'expected_rollout_filename_mismatch' };
  if (!codexRolloutFileMatchesThread(rolloutPath, wanted)) return { ok: false, repaired: false, mismatch: false, blocked: false, reason: 'expected_rollout_metadata_mismatch' };

  const before = inspectCodexStateThreadRollout(wanted, rolloutPath, { homeDir });
  if (before.ok) return { ...before, repaired: false, blocked: false };
  if (!['state_rollout_mismatch', 'state_rollout_missing', 'state_thread_missing'].includes(before.reason)) {
    return { ...before, repaired: false, blocked: false };
  }

  const health = checkCodexStateDbHealth(homeDir);
  if (!health.ok) {
    const integrity = {
      ok: false,
      reason: health.reason,
      messages: Array.isArray(health.messages) && health.messages.length
        ? health.messages
        : (health.error ? [health.error] : []),
      dbPath: health.dbPath || codexStateDbPath(homeDir),
      error: health.error || '',
    };
    return {
      ...before,
      ok: false,
      repaired: false,
      blocked: false,
      repairAttempted: false,
      repairReason: health.reason,
      reason: health.reason,
      error: health.error || '',
      integrity,
      integrityMessages: integrity.messages,
      expectedRolloutPath: rolloutPath,
    };
  }
  if (opts.repair === false) return { ...before, repaired: false, blocked: false, repairAttempted: false };

  let db = null;
  let action = '';
  let backupPath = '';
  try {
    backupPath = backupCodexStateDb(health.dbPath, opts);
    db = openCodexStateDb(homeDir, { readonly: false });
    if (!db) {
      return { ...before, ok: false, repaired: false, blocked: false, repairAttempted: false, repairReason: 'state_db_missing', reason: 'state_db_missing', backupPath };
    }
    try { db.pragma('busy_timeout = 3000'); } catch { /* expected: setting busy_timeout is a best-effort contention hint on a just-opened writable db; if the pragma is rejected the repair transaction still runs under the default timeout, so a failure here must not abort the repair */ }
    const existing = db.prepare('SELECT * FROM threads WHERE id = ?').get(wanted) || null;
    const values = _codexStateRepairValues(wanted, rolloutPath, existing || {});
    if (!values) {
      return { ...before, ok: false, repaired: false, blocked: false, repairAttempted: false, repairReason: 'rollout_metadata_unreadable', reason: 'rollout_metadata_unreadable', backupPath };
    }
    const tx = db.transaction(() => {
      action = _writeCodexStateThread(db, values, !!existing);
    });
    tx();
  } catch (e) {
    return { ...before, ok: false, repaired: false, blocked: false, repairAttempted: true, repairReason: 'state_repair_failed', reason: 'state_repair_failed', error: e.message, backupPath };
  } finally {
    try { if (db) db.close(); } catch { /* expected: the state-db handle may be null (open threw) or already invalid after a failed open/query; closing is best-effort teardown and a close failure must not mask the result or throw out of finally */ }
  }

  const after = inspectCodexStateThreadRollout(wanted, rolloutPath, { homeDir });
  return {
    ...after,
    reason: after.ok ? 'state_rollout_repaired' : after.reason,
    repaired: !!after.ok,
    blocked: false,
    repairAttempted: true,
    repairAction: action,
    previousStateRolloutPath: before.stateRolloutPath || '',
    previousStateRolloutId: before.stateRolloutId || '',
    backupPath,
  };
}

function getCodexThreadResumeCwd(threadId, {
  fallbackCwd = '',
  expectedCwd = '',
  homeDir = homeDirectory(),
} = {}) {
  return getCodexThreadResumeCwdInfo(threadId, { fallbackCwd, expectedCwd, homeDir }).cwd;
}
// @a4-epilogue-begin
srv.$provide({
  get DEFAULT_CODEX_LOOKBACK_SEC() { return DEFAULT_CODEX_LOOKBACK_SEC; },
  get DEFAULT_CODEX_MAX_DELAY_SEC() { return DEFAULT_CODEX_MAX_DELAY_SEC; }, get UUID_RE() { return UUID_RE; },
  get isCodexRolloutCandidateName() { return isCodexRolloutCandidateName; },
  get _transcriptExists() { return _transcriptExists; },
  get dedupeLogicalRollouts() { return dedupeLogicalRollouts; }, get getResumeSpec() { return getResumeSpec; },
  get extractResumeTarget() { return extractResumeTarget; },
  get codexRolloutFileInfo() { return codexRolloutFileInfo; },
  get codexRolloutIdFromPath() { return codexRolloutIdFromPath; },
  get codexRolloutFileMatchesThread() { return codexRolloutFileMatchesThread; },
  get codexSessionSearchRoots() { return codexSessionSearchRoots; },
  get sortCodexRolloutFiles() { return sortCodexRolloutFiles; },
  get openCodexStateDb() { return openCodexStateDb; },
  get getCodexStateThreadById() { return getCodexStateThreadById; },
  get locateCodexRollout() { return locateCodexRollout; },
  get findCodexStateRolloutPath() { return findCodexStateRolloutPath; },
  get findCodexSessionFiles() { return findCodexSessionFiles; },
  get prebuildCodexRolloutIndex() { return prebuildCodexRolloutIndex; },
  get _codexRolloutIndexFresh() { return _codexRolloutIndexFresh; },
  get _resetCodexRolloutIndexForTests() { return _resetCodexRolloutIndexForTests; },
  get ensureCodexRolloutIndex() { return ensureCodexRolloutIndex; },
  get codexRolloutIndexStatus() { return codexRolloutIndexStatus; },
  get findCodexSessionFilesByFilename() { return findCodexSessionFilesByFilename; },
  get parseSessionStartMs() { return parseSessionStartMs; },
  get codexCwdVariants() { return codexCwdVariants; }, get codexCwdMatches() { return codexCwdMatches; },
  get getCodexThreadById() { return getCodexThreadById; },
  get checkCodexStateDbHealth() { return checkCodexStateDbHealth; },
  get checkCodexStateIntegrity() { return checkCodexStateIntegrity; },
  get inspectCodexStateThreadRollout() { return inspectCodexStateThreadRollout; },
  get repairCodexStateThreadRollout() { return repairCodexStateThreadRollout; },
  get getCodexThreadResumeCwd() { return getCodexThreadResumeCwd; },
}, 'cccffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end
