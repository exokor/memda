// @a4-section session-history/part-02 -- moved verbatim from ../session-history.js (V lines 737-1380) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let DEFAULT_CODEX_LOOKBACK_SEC, DEFAULT_CODEX_MAX_DELAY_SEC, _transcriptExists, classifyCodexUserText,
  cleanCodexUserText, codexCwdMatches, codexCwdVariants, codexMessageFromEntry, codexPaths,
  extractTitleSignalFromRecord, findCodexSessionFiles, fs, getCodexStateThreadById, homeDirectory,
  isCodexRolloutCandidateName, normalizeSessionTitle, openCodexStateDb, parseSessionStartMs, path,
  transcriptSource;
srv.$mirrors({
  DEFAULT_CODEX_LOOKBACK_SEC: (v) => { DEFAULT_CODEX_LOOKBACK_SEC = v; },
  DEFAULT_CODEX_MAX_DELAY_SEC: (v) => { DEFAULT_CODEX_MAX_DELAY_SEC = v; },
  _transcriptExists: (v) => { _transcriptExists = v; },
  classifyCodexUserText: (v) => { classifyCodexUserText = v; },
  cleanCodexUserText: (v) => { cleanCodexUserText = v; }, codexCwdMatches: (v) => { codexCwdMatches = v; },
  codexCwdVariants: (v) => { codexCwdVariants = v; },
  codexMessageFromEntry: (v) => { codexMessageFromEntry = v; }, codexPaths: (v) => { codexPaths = v; },
  extractTitleSignalFromRecord: (v) => { extractTitleSignalFromRecord = v; },
  findCodexSessionFiles: (v) => { findCodexSessionFiles = v; }, fs: (v) => { fs = v; },
  getCodexStateThreadById: (v) => { getCodexStateThreadById = v; },
  homeDirectory: (v) => { homeDirectory = v; },
  isCodexRolloutCandidateName: (v) => { isCodexRolloutCandidateName = v; },
  normalizeSessionTitle: (v) => { normalizeSessionTitle = v; },
  openCodexStateDb: (v) => { openCodexStateDb = v; }, parseSessionStartMs: (v) => { parseSessionStartMs = v; },
  path: (v) => { path = v; }, transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end

function getCodexThreadResumeCwdInfo(threadId, {
  fallbackCwd = '',
  expectedCwd = '',
  homeDir = homeDirectory(),
  indexOnly = false,
  preferExpectedCwd = false,
} = {}) {
  const fallback = fallbackCwd || '';
  if (!threadId) {
    return {
      cwd: fallback,
      source: fallback ? 'fallback' : 'missing',
      expectedCwd: expectedCwd || '',
      stateCwd: '',
      rolloutCwd: '',
      rolloutPath: '',
      mismatch: false,
    };
  }

  // Codex `resume` uses the provider state DB as the resume locator. A rollout
  // file's session_meta.cwd is only the cwd at rollout creation time and can be
  // stale after Codex has moved the resumable thread to a different worktree.
  const stateThread = getCodexStateThreadById(threadId, homeDir);
  const stateCwd = stateThread?.cwd || '';
  let rolloutCwd = '';
  let rolloutPath = '';
  const files = findCodexSessionFiles(threadId, null, homeDir, { indexOnly });
  for (const filePath of files) {
    const row = _readCodexRolloutMetadata(filePath);
    if (row?.cwd) {
      rolloutCwd = row.cwd;
      rolloutPath = filePath;
      break;
    }
  }

  // A CTM launch plan can supply the canonical agent_sessions.project_path. In
  // that context CTM owns the tab-to-thread mapping, so mutable Codex state must
  // not silently move the resumed tab to another worktree.
  if (preferExpectedCwd && expectedCwd) {
    return {
      cwd: expectedCwd,
      source: 'ctm_expected',
      expectedCwd,
      stateCwd,
      rolloutCwd,
      rolloutPath,
      mismatch: !!(stateCwd && !codexCwdMatches(expectedCwd, stateCwd)),
    };
  }

  // CTM owns the tab-to-agent-session mapping. If the provider state cwd
  // disagrees but the immutable rollout metadata agrees with CTM's mapped cwd,
  // do not let mutable provider state move the tab into another worktree.
  if (expectedCwd && stateCwd && !codexCwdMatches(expectedCwd, stateCwd)
      && rolloutCwd && codexCwdMatches(expectedCwd, rolloutCwd)) {
    return {
      cwd: expectedCwd,
      source: 'ctm_expected_rollout',
      expectedCwd,
      stateCwd,
      rolloutCwd,
      rolloutPath,
      mismatch: true,
    };
  }

  if (stateCwd) {
    return {
      cwd: stateCwd,
      source: 'codex_state',
      expectedCwd: expectedCwd || '',
      stateCwd,
      rolloutCwd,
      rolloutPath,
      mismatch: !!(expectedCwd && !codexCwdMatches(expectedCwd, stateCwd)),
    };
  }
  if (rolloutCwd) {
    return {
      cwd: rolloutCwd,
      source: 'codex_rollout',
      expectedCwd: expectedCwd || '',
      stateCwd,
      rolloutCwd,
      rolloutPath,
      mismatch: false,
    };
  }
  return {
    cwd: fallback,
    source: fallback ? 'fallback' : 'missing',
    expectedCwd: expectedCwd || '',
    stateCwd,
    rolloutCwd,
    rolloutPath,
    mismatch: false,
  };
}

function readFilePrefix(filePath, maxBytes = 64 * 1024) {
  try {
    return transcriptSource.readTranscriptRangeSync(filePath, 0, maxBytes).toString('utf8');
  } catch {
    return '';
  }
}

function codexThreadPreciseCreatedMs(row, homeDir = homeDirectory()) {
  const fallback = Number.isFinite(row?.created_at) ? row.created_at * 1000 : null;
  if (!row?.id) return fallback;
  const files = findCodexSessionFiles(row.id, null, homeDir);
  for (const filePath of files) {
    const prefix = readFilePrefix(filePath);
    if (!prefix) continue;
    for (const line of prefix.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type !== 'session_meta') continue;
      if (entry.payload?.id && entry.payload.id !== row.id) continue;
      return parseSessionStartMs(entry.payload?.timestamp || entry.timestamp) || fallback;
    }
  }
  return fallback;
}

function codexSessionLineageFromPayload(payload = {}) {
  const sourcePayload = payload.source && typeof payload.source === 'object' ? payload.source : null;
  const subagent = sourcePayload?.subagent || {};
  const threadSpawn = subagent.thread_spawn || {};
  const parentThreadId = payload.parent_thread_id
    || payload.parent_agent_session_id
    || threadSpawn.parent_thread_id
    || '';
  const threadSource = payload.thread_source
    || (parentThreadId || sourcePayload?.subagent ? 'subagent' : '');
  return {
    source: typeof payload.source === 'string' ? payload.source : (threadSource || ''),
    thread_source: threadSource,
    parent_agent_session_id: parentThreadId,
    parent_thread_id: parentThreadId,
    agent_nickname: payload.agent_nickname || subagent.agent_nickname || threadSpawn.agent_nickname || '',
    agent_role: payload.agent_role || subagent.agent_role || threadSpawn.agent_role || '',
  };
}

// Memoize rollout-metadata reads. Everything this returns (session_meta, the first user
// message, the title signals) comes out of the file's first _CODEX_ROLLOUT_PREFIX_BYTES — see
// _readCodexRolloutMetadataUncached, which reads exactly that window and stops. The restore loop
// re-reads the same rollouts repeatedly (codexRolloutFileMatchesThread alone calls this per
// candidate), so the memo has to hold. Bounded LRU; negative results (null) are cached too.
//
// The key is the identity of that PREFIX WINDOW, not the file's mtime.
//
// Keying on mtime looked right — "same mtime => same bytes => same result" is true — but the
// CONVERSE does not hold, and that is what matters for a cache. Codex rollouts are APPEND-ONLY:
// every event lands at the END of the file and bumps mtime, while the header window is untouched.
// So a live session invalidated this memo on every single append, and re-read + JSON.parse'd
// the window per call, on the main thread. The live sessions are exactly the big ones — a large
// rollout is past the window — so the memo effectively never hit for the sessions that call it
// most. It showed up as multi-second `(unknown)` main-loop freezes at low CPU: off-CPU in
// blocking file I/O, unattributable to any
// perf probe.
//
// Once the file is at least a window long, that window is full and frozen for the rest of the
// session, so (dev, ino) alone pins its contents. Below a window, growth still extends INTO the
// window, so size must be in the key — and mtime with it, to catch a same-size rewrite of a small
// file. A .zst rollout is materialized elsewhere (_codexReadablePath) but is itself immutable, so
// stat'ing the source is correct for it too.
const _codexRolloutMetadataMemo = new Map(); // filePath -> { key, row }
const _CODEX_ROLLOUT_METADATA_MEMO_MAX = 512;
const _CODEX_ROLLOUT_PREFIX_BYTES = 512 * 1024;

// `exact` pins the file's current bytes. `frozen` (only once the file is at least a window long)
// pins just the prefix window, which is what this function actually reads — so it survives appends.
function _codexRolloutMetadataMemoKeys(st) {
  const size = Number(st.size) || 0;
  return {
    exact: `${st.dev}:${st.ino}:${size}:${st.mtimeMs}`,
    frozen: size >= _CODEX_ROLLOUT_PREFIX_BYTES ? `${st.dev}:${st.ino}:full` : null,
  };
}

function _readCodexRolloutMetadata(filePath) {
  const st = transcriptSource.statTranscriptSync(filePath);
  if (!st.exists) return null;
  const { exact, frozen } = _codexRolloutMetadataMemoKeys(st);
  const hit = _codexRolloutMetadataMemo.get(filePath);
  if (hit && (hit.key === exact || (frozen && hit.key === frozen))) {
    // refresh LRU recency
    _codexRolloutMetadataMemo.delete(filePath);
    _codexRolloutMetadataMemo.set(filePath, hit);
    return hit.row;
  }
  const row = _readCodexRolloutMetadataUncached(filePath);
  // Only a POSITIVE result earns the frozen key. A null can be transient — _codexReadablePath
  // returns null when a .zst fails to materialize — and freezing that would poison this rollout
  // for the life of the process, since the frozen key never changes again. Parking nulls on the
  // exact key means the next append retries them, exactly as the old mtime key did. Nulls here
  // mean the file is malformed or unreadable, so re-reading them costs nothing in practice.
  _codexRolloutMetadataMemo.delete(filePath);
  _codexRolloutMetadataMemo.set(filePath, { key: (row && frozen) ? frozen : exact, row });
  if (_codexRolloutMetadataMemo.size > _CODEX_ROLLOUT_METADATA_MEMO_MAX) {
    const oldest = _codexRolloutMetadataMemo.keys().next().value;
    if (oldest !== undefined) _codexRolloutMetadataMemo.delete(oldest);
  }
  return row;
}

function _resetCodexRolloutMetadataMemoForTests() { _codexRolloutMetadataMemo.clear(); }

// The prefix parser shared by the sync (memoized) and async (fresh, bounded) readers.
// Pure: takes the decoded prefix text, returns the metadata
// row or null. Never touches the filesystem, the memo, or exact-size discovery.
function _codexRolloutMetadataFromPrefix(prefix) {
  if (!prefix) return null;
  let meta = null;
  let firstUser = '';
  let providerTitle = '';
  let customTitle = '';
  let titleSource = '';
  for (const line of prefix.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const titleSignal = extractTitleSignalFromRecord(entry);
    if (titleSignal.userTitle) {
      customTitle = titleSignal.userTitle;
      titleSource = 'user';
    } else if (titleSignal.providerTitle && !customTitle) {
      providerTitle = titleSignal.providerTitle;
      titleSource = 'provider_title';
    }
    if (!meta && entry?.type === 'session_meta') {
      const payload = entry.payload || {};
      if (!payload.id) return null;
      const lineage = codexSessionLineageFromPayload(payload);
      meta = {
        id: payload.id,
        cwd: payload.cwd || '',
        model: payload.model || payload.model_id || '',
        model_provider: payload.model_provider || '',
        source: lineage.source,
        thread_source: lineage.thread_source,
        parent_agent_session_id: lineage.parent_agent_session_id,
        agent_nickname: lineage.agent_nickname,
        agent_role: lineage.agent_role,
        cli_version: payload.cli_version || '',
        git_branch: payload.git_branch || '',
        createdMs: parseSessionStartMs(payload.timestamp || entry.timestamp),
 // codex persists this on the
        // rollout's own session_meta record (protocol::ThreadHistoryMode). Absent key ⇒ legacy
        // (codex's own serde default) — never assume the reader's caller knows which.
        history_mode: typeof payload.history_mode === 'string' ? payload.history_mode : '',
      };
    }
    if (!firstUser) {
      const msg = codexMessageFromEntry(entry);
      if (msg?.role === 'user') firstUser = msg.text || '';
    }
    if (meta && firstUser && (providerTitle || customTitle)) break;
  }
  if (!meta || !Number.isFinite(meta.createdMs)) return null;
  const title = normalizeSessionTitle(customTitle || providerTitle);
  return {
    id: meta.id,
    title,
    provider_title: providerTitle,
    custom_title: customTitle,
    title_source: title ? titleSource : '',
    first_user_message: firstUser,
    model: meta.model,
    model_provider: meta.model_provider,
    source: meta.source,
    thread_source: meta.thread_source,
    parent_agent_session_id: meta.parent_agent_session_id,
    parent_thread_id: meta.parent_agent_session_id,
    agent_nickname: meta.agent_nickname,
    agent_role: meta.agent_role,
    cli_version: meta.cli_version,
    cwd: meta.cwd,
    git_branch: meta.git_branch,
    history_mode: meta.history_mode,
    created_at: Math.floor(meta.createdMs / 1000),
    updated_at: Math.floor(meta.createdMs / 1000),
    _preciseCreatedMs: meta.createdMs,
  };
}

function _readCodexRolloutMetadataUncached(filePath) {
  // 512KB covers the large turn_context blob that Codex injects before the user_message event.
  // _codexRolloutMetadataMemoKey assumes this exact window — keep them the same constant.
  return _codexRolloutMetadataFromPrefix(readFilePrefix(filePath, _CODEX_ROLLOUT_PREFIX_BYTES));
}

function readCodexRolloutMetadata(filePath) {
  return _readCodexRolloutMetadata(filePath);
}

/**
 * Async twin of readCodexRolloutMetadata: reads a
 * FRESH bounded prefix through readTranscriptPrefix. It consults neither the sync memo nor
 * statTranscript's exact-size path, so a replaced source yields fresh metadata. Returns the same
 * pure-parser row shape (null for a missing/unreadable/malformed source, matching the sync reader).
 */
async function readCodexRolloutMetadataAsync(filePath, options = {}) {
  let prefix;
  try {
    prefix = (await transcriptSource.readTranscriptPrefix(filePath, _CODEX_ROLLOUT_PREFIX_BYTES, options)).toString('utf8');
  } catch {
    return null;
  }
  return _codexRolloutMetadataFromPrefix(prefix);
}

function _codexRolloutRowWithFileInfo(row, filePath, extra = {}) {
  if (!row) return null;
  const out = { ...row, ...extra };
  const st = transcriptSource.statTranscriptSync(filePath);
  out._jsonlPath = filePath;
  if (st.exists) {
    out.updated_at = Math.max(out.updated_at || 0, Math.floor(st.mtimeMs / 1000));
    out._fileSize = st.size || 0;
    out._modifiedAt = st.mtimeMs ? new Date(st.mtimeMs).toISOString() : '';
  }
  return out;
}

function _hydrateCodexStateThreadRow(row, homeDir = homeDirectory()) {
  if (!row) return null;
  const base = { ...row, _source: 'codex_state' };
  const rolloutPath = String(row.rollout_path || '').trim();
  if (!rolloutPath || !_transcriptExists(rolloutPath)) return base;
  const rollout = _readCodexRolloutMetadata(rolloutPath);
  if (!rollout) return base;
  const hydrated = _codexRolloutRowWithFileInfo(rollout, rolloutPath, {
    _source: 'codex_rollout_from_state',
    _originalThreadId: row.id || '',
    _rolloutSessionId: rollout.id || '',
  });
  const sameCanonicalThread = String(row.id || '').toLowerCase() === String(hydrated.id || '').toLowerCase();
  return {
    ...base,
    ...hydrated,
    id: row.id || hydrated.id,
    title: hydrated.title || (sameCanonicalThread ? (row.title || '') : ''),
    provider_title: hydrated.provider_title || (sameCanonicalThread ? (row.title || '') : ''),
    custom_title: hydrated.custom_title || '',
    title_source: hydrated.title_source || ((hydrated.title || (sameCanonicalThread ? row.title : '')) ? 'provider_title' : ''),
    first_user_message: hydrated.first_user_message || '',
    model: hydrated.model || row.model || '',
    cwd: hydrated.cwd || row.cwd || '',
    git_branch: hydrated.git_branch || row.git_branch || '',
    providerResumeId: row.id && hydrated.id && row.id !== hydrated.id ? row.id : '',
  };
}

function codexRolloutSearchRoots(homeDir, minMs, maxMs) {
  const root = codexPaths.codexSessionsDir(homeDir);
  if (!fs.existsSync(root)) return [];
  const dayMs = 24 * 60 * 60 * 1000;
  const firstDay = Math.floor(minMs / dayMs) * dayMs;
  const roots = [];
  for (let day = firstDay; day <= maxMs; day += dayMs) {
    const date = new Date(day);
    const dir = path.join(
      root,
      String(date.getUTCFullYear()),
      String(date.getUTCMonth() + 1).padStart(2, '0'),
      String(date.getUTCDate()).padStart(2, '0')
    );
    if (fs.existsSync(dir)) roots.push(dir);
  }
  return roots.length > 0 ? roots : [root];
}

// A Codex subagent runs in its own thread (own model) in the spawning tab's cwd; the
// cwd/time scan must never adopt one as the tab's thread. Works on a state-DB row or a rollout row.
function isCodexSubagentThreadRow(row) {
  if (!row) return false;
  if (row.thread_source === 'subagent') return true;
  let source = row.source;
  if (typeof source === 'string') {
    try { source = JSON.parse(source); } catch { return false; /* expected: plain-string source ('cli', 'exec') is not a subagent */ }
  }
  return !!(source && typeof source === 'object' && 'subagent' in source);
}

function findCodexThreadFromRolloutsForSession({
  cwd,
  createdAtMs,
  homeDir = homeDirectory(),
  lookbackSec = DEFAULT_CODEX_LOOKBACK_SEC,
  maxDelaySec = DEFAULT_CODEX_MAX_DELAY_SEC,
  allowAmbiguous = false,
  excludeSubagents = true,
} = {}) {
  if (!cwd) return null;
  const startMs = parseSessionStartMs(createdAtMs);
  if (!Number.isFinite(startMs)) return null;
  const minMs = startMs - (lookbackSec * 1000);
  const maxMs = startMs + (maxDelaySec * 1000);

  const matches = [];
  const stack = codexRolloutSearchRoots(homeDir, minMs, maxMs);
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
      if (!entry.isFile() || !isCodexRolloutCandidateName(entry.name)) continue;
      const row = _readCodexRolloutMetadata(fullPath);
      if (!row || !codexCwdMatches(row.cwd, cwd)) continue;
      if (excludeSubagents && isCodexSubagentThreadRow(row)) continue;
      const ms = row._preciseCreatedMs;
      if (ms < minMs || ms > maxMs) continue;
      matches.push({ row, distance: Math.abs(ms - startMs) });
    }
  }

  if (matches.length === 0) return null;
  matches.sort((a, b) => a.distance - b.distance || a.row.created_at - b.row.created_at);
  const best = matches[0];
  const tied = matches.filter(m => m.distance === best.distance);
  if (tied.length > 1 && !allowAmbiguous) return null;
  const row = { ...best.row };
  delete row._preciseCreatedMs;
  return row;
}

function findCodexThreadForSession({
  cwd,
  createdAtMs,
  homeDir = homeDirectory(),
  lookbackSec = DEFAULT_CODEX_LOOKBACK_SEC,
  maxDelaySec = DEFAULT_CODEX_MAX_DELAY_SEC,
  allowAmbiguous = false,
  excludeSubagents = true,
} = {}) {
  if (!cwd) return null;
  const startMs = parseSessionStartMs(createdAtMs);
  if (!Number.isFinite(startMs)) return null;
  const startSec = Math.floor(startMs / 1000);
  const cwdVariants = codexCwdVariants(cwd);
  const fallbackFromRollouts = () => findCodexThreadFromRolloutsForSession({
    cwd,
    createdAtMs,
    homeDir,
    lookbackSec,
    maxDelaySec,
    allowAmbiguous,
    excludeSubagents,
  });
  if (cwdVariants.length === 0) return null;
  const rolloutMatch = fallbackFromRollouts();
  if (rolloutMatch) return rolloutMatch;
  let db = null;
  try {
    db = openCodexStateDb(homeDir);
    if (!db) return null;
    const cwdPlaceholders = cwdVariants.map(() => '?').join(', ');
    // SELECT * so thread_source/source (subagent filter) ride along when the schema has them.
    const rows = db.prepare(
      `SELECT rowid, *
         FROM threads
        WHERE cwd IN (${cwdPlaceholders}) AND created_at >= ? AND created_at <= ?
        ORDER BY ABS(created_at - ?) ASC, created_at ASC`
    ).all(...cwdVariants, startSec - lookbackSec, startSec + maxDelaySec, startSec)
      .filter(r => !(excludeSubagents && isCodexSubagentThreadRow(r)));
    if (rows.length === 0) return null;
    const best = rows[0];
    const bestDistance = Math.abs((best.created_at || 0) - startSec);
    const tied = rows.filter(r => Math.abs((r.created_at || 0) - startSec) === bestDistance);
    if (tied.length > 1 && !allowAmbiguous) {
      const precise = tied
        .map(row => ({ row, distance: Math.abs((codexThreadPreciseCreatedMs(row, homeDir) || 0) - startMs) }))
        .sort((a, b) => a.distance - b.distance);
      const preciseBest = precise[0];
      const preciseTied = precise.filter(p => p.distance === preciseBest.distance);
      if (preciseTied.length === 1) return _hydrateCodexStateThreadRow(preciseBest.row, homeDir);
      return null;
    }
    return _hydrateCodexStateThreadRow(best, homeDir);
  } catch {
    return null;
  } finally {
    try { if (db) db.close(); } catch { /* expected: the state-db handle may be null (open threw) or already invalid after a failed open/query; closing is best-effort teardown and a close failure must not mask the result or throw out of finally */ }
  }
}

function isCodexProviderControlUserText(text) {
  return classifyCodexUserText(text) === 'provider_control';
}

function isCodexSyntheticUserText(text) {
  const kind = classifyCodexUserText(text);
  return kind === 'provider_control' || kind === 'provider_context';
}

function codexUserKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

// --- Codex prompt-provenance audit (OBSERVE-ONLY; no behavior change) -------------------------
// Step 1 of the prompt-provenance plan: measure, per parse,
// how many KEPT human prompts have a composer source and how many KEPT prompts still LOOK injected,
// so the eventual provenance flip (trust event_msg, drop replay echoes/injection) is gated on data.
//   composer = event_msg/user_message  (definitely human-typed)
//   replay   = response_item role:user (injection + prompt echoes + resume-history)
// A kept prompt is "covered" when a composer entry existed for its text (regardless of which copy
// won the echo dedup). "injectedLooking" flags a kept prompt that survived the denylist but still
// has an envelope shape (<tag> / "# … instructions") — i.e. a candidate new leak shape.
const CODEX_INJECTED_LOOKING_RE = /^\s*(<[a-z][\w-]*>|#[^\n]*\binstructions\b)/i;
function _looksInjectedCodexText(text) {
  return CODEX_INJECTED_LOOKING_RE.test(String(text || ''));
}
function _codexEntryUserProvenance(entry) {
  const p = entry && entry.payload;
  if (entry && entry.type === 'event_msg' && p && p.type === 'user_message') return 'composer';
  if (entry && entry.type === 'response_item' && p && p.type === 'message' && p.role === 'user') return 'replay';
  return null;
}
function createCodexPromptAudit() {
  return { composerKeys: new Set(), keptKeys: new Set(), injectedLookingKept: 0 };
}
function recordCodexPromptAudit(audit, entry, keptMsg) {
  if (!audit) return;
  if (_codexEntryUserProvenance(entry) === 'composer') {
    // A composer existed for this prompt, whether or not it survived the echo dedup.
    const key = codexUserKey(cleanCodexUserText(entry.payload.message));
    if (key) audit.composerKeys.add(key);
  }
  if (keptMsg && keptMsg.role === 'user' && keptMsg.text) {
    audit.keptKeys.add(codexUserKey(keptMsg.text));
    if (_looksInjectedCodexText(keptMsg.text)) audit.injectedLookingKept += 1;
  }
}
function summarizeCodexPromptAudit(audit) {
  if (!audit) return { keptUserPrompts: 0, composerCovered: 0, injectedLookingKept: 0 };
  let composerCovered = 0;
  for (const k of audit.keptKeys) if (audit.composerKeys.has(k)) composerCovered += 1;
  return { keptUserPrompts: audit.keptKeys.size, composerCovered, injectedLookingKept: audit.injectedLookingKept };
}

const CODEX_USER_ECHO_DEDUP_WINDOW_MS = 5000;

function _codexTimestampMs(timestamp) {
  const value = String(timestamp || '').trim();
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function createCodexUserDeduper(seedMessages = [], options = {}) {
  const windowMs = Math.max(0, Number(options.windowMs ?? CODEX_USER_ECHO_DEDUP_WINDOW_MS));
  const byText = new Map();

  const rememberKey = (key, timestamp) => {
    if (!key) return false;
    const tsMs = _codexTimestampMs(timestamp);
    let seen = byText.get(key);
    if (!seen) {
      seen = [];
      byText.set(key, seen);
    }
    for (const prior of seen) {
      if (tsMs == null || prior == null) return false;
      if (Math.abs(tsMs - prior) <= windowMs) return false;
    }
    seen.push(tsMs);
    if (seen.length > 256) seen.splice(0, seen.length - 256);
    return true;
  };

  const deduper = {
    remember(text, timestamp) {
      return rememberKey(codexUserKey(text), timestamp);
    },
    has(text, timestamp) {
      const key = codexUserKey(text);
      if (!key) return false;
      const tsMs = _codexTimestampMs(timestamp);
      const seen = byText.get(key) || [];
      return seen.some((prior) => {
        if (tsMs == null || prior == null) return true;
        return Math.abs(tsMs - prior) <= windowMs;
      });
    },
    seed(message) {
      if (!message) return false;
      const text = message.text || message.content || message.message || '';
      const timestamp = message.timestamp || message.created_at || message.createdAt || '';
      return this.remember(text, timestamp);
    },
  };

  if (seedMessages instanceof Set) {
    for (const key of seedMessages) rememberKey(key, null);
  } else {
    for (const message of Array.isArray(seedMessages) ? seedMessages : []) deduper.seed(message);
  }
  return deduper;
}

function normalizeCodexUserDeduper(value) {
  if (value && typeof value.remember === 'function') return value;
  return createCodexUserDeduper(value instanceof Set ? value : []);
}

// Codex's exec/custom tools wrap function_call_output in a plain-text envelope that Codex's own TUI
// strips. Two observed shapes (a single output may carry several chunks back-to-back):
//   Chunk ID: <hex>\nWall time: <n>s\nProcess exited with code <n>\nOriginal token count: <n>\nOutput:\n<payload>
//   Exit code: <n>\nWall time: <n>s\nOutput:\n<payload>
// Strip every header line so the rollout-history compose renders the payload only — matching the live
// Codex frame. Returns { output, exitCode } when the envelope is recognized (the first two lines are both
// known headers, so normal tool output that merely starts with one such line is left untouched), else null.
const _CODEX_ENVELOPE_HEADER = /^(Chunk ID:\s|Exit code:\s*-?\d|Wall time:\s|Process exited with code\b|Process running with session ID\b|Original token count:\s|Output:\s*$)/;
function unwrapCodexChunkedToolOutput(text) {
  const s = String(text == null ? '' : text);
  const lines = s.split('\n').map((ln) => ln.replace(/\r$/, ''));
  if (!_CODEX_ENVELOPE_HEADER.test(lines[0] || '') || !_CODEX_ENVELOPE_HEADER.test(lines[1] || '')) return null;
  let exitCode;
  const kept = lines.filter((ln) => {
    if (/^Chunk ID:\s/.test(ln)) return false;
    if (/^Wall time:\s/.test(ln)) return false;
    if (/^Original token count:\s/.test(ln)) return false;
    if (/^Output:\s*$/.test(ln)) return false;
    if (/^Process running with session ID\b/.test(ln)) return false;
    let m = ln.match(/^Process exited with code (-?\d+)\s*$/);
    if (m) { exitCode = Number(m[1]); return false; }
    m = ln.match(/^Exit code:\s*(-?\d+)\s*$/);
    if (m) { exitCode = Number(m[1]); return false; }
    return true;
  });
  return { output: kept.join('\n').replace(/^\n+/, '').replace(/\n+$/, ''), exitCode };
}
// @a4-epilogue-begin
srv.$provide({
  get getCodexThreadResumeCwdInfo() { return getCodexThreadResumeCwdInfo; },
  get codexSessionLineageFromPayload() { return codexSessionLineageFromPayload; },
  get _readCodexRolloutMetadata() { return _readCodexRolloutMetadata; },
  get _resetCodexRolloutMetadataMemoForTests() { return _resetCodexRolloutMetadataMemoForTests; },
  get readCodexRolloutMetadata() { return readCodexRolloutMetadata; },
  get readCodexRolloutMetadataAsync() { return readCodexRolloutMetadataAsync; },
  get _codexRolloutRowWithFileInfo() { return _codexRolloutRowWithFileInfo; },
  get _hydrateCodexStateThreadRow() { return _hydrateCodexStateThreadRow; },
  get findCodexThreadFromRolloutsForSession() { return findCodexThreadFromRolloutsForSession; },
  get findCodexThreadForSession() { return findCodexThreadForSession; },
  get isCodexProviderControlUserText() { return isCodexProviderControlUserText; },
  get isCodexSyntheticUserText() { return isCodexSyntheticUserText; },
  get codexUserKey() { return codexUserKey; }, get createCodexPromptAudit() { return createCodexPromptAudit; },
  get recordCodexPromptAudit() { return recordCodexPromptAudit; },
  get summarizeCodexPromptAudit() { return summarizeCodexPromptAudit; },
  get createCodexUserDeduper() { return createCodexUserDeduper; },
  get normalizeCodexUserDeduper() { return normalizeCodexUserDeduper; },
  get unwrapCodexChunkedToolOutput() { return unwrapCodexChunkedToolOutput; },
}, 'fffffffffffffffffff');
}; // @a4-epilogue-end
