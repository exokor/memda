// @a4-section server/session-integrity/part-01 -- moved verbatim from ../../session-integrity.js (V lines 36-936) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let NOOP_LAP, buildCodexSessionFileResolver, claudeDesktopSessions, codexRolloutIdFromPath,
  findCodexSessionFilesByFilename, findCodexStateRolloutPath, fs, homeDir, memdaTranscript, path,
  readCodexRolloutMetadata, sessionIds, transcriptSource;
srv.$mirrors({
  NOOP_LAP: (v) => { NOOP_LAP = v; },
  buildCodexSessionFileResolver: (v) => { buildCodexSessionFileResolver = v; },
  claudeDesktopSessions: (v) => { claudeDesktopSessions = v; },
  codexRolloutIdFromPath: (v) => { codexRolloutIdFromPath = v; },
  findCodexSessionFilesByFilename: (v) => { findCodexSessionFilesByFilename = v; },
  findCodexStateRolloutPath: (v) => { findCodexStateRolloutPath = v; }, fs: (v) => { fs = v; },
  homeDir: (v) => { homeDir = v; }, memdaTranscript: (v) => { memdaTranscript = v; },
  path: (v) => { path = v; }, readCodexRolloutMetadata: (v) => { readCodexRolloutMetadata = v; },
  sessionIds: (v) => { sessionIds = v; }, transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end

let CLAUDE_PROJECTS_DIR; srv.$step(() => { (CLAUDE_PROJECTS_DIR = path.join(homeDir(), '.claude', 'projects')); }, 'const');
// Same directory server.js resolves as MEMDA_SESSIONS_DIR; computed here to avoid a server.js import.
let MEMDA_SESSIONS_DIR; srv.$step(() => { (MEMDA_SESSIONS_DIR = memdaTranscript.defaultSessionsDir(process.env)); }, 'const');

// A memda CTM session's transcript lives at
// `<MEMDA_SESSIONS_DIR>/memda-<ctmSessionId>.jsonl` (or, for a re-attached chat session id,
// `<MEMDA_SESSIONS_DIR>/<chatSessionId>.jsonl`) — NOT under CLAUDE_PROJECTS_DIR / the
// Codex rollout tree that resolveDbSessionFile()/fileIndex are built from. A memda row whose
// agent_session_id equals the bare ctm_session_id (the common "legacy" shape — no "memda-"
// prefix) never resolves through fileIndex/resolveDbSessionFile even though the file exists,
// which used to flag it `missing_file` and then clear its file_size ("file deleted, legacy
// row"). NOTE: such a legacy row can carry provider='' AND jsonl_path=''
// (observed in practice), so callers must NOT gate this probe on any memda marker in the row —
// only the on-disk probe itself can identify the session as memda. Mirrors server.js's
// `_memdaTranscriptPathForSession`.
function resolveMemdaLiveTranscriptPath(ctmSessionId, chatSessionId) {
  const sid = String(ctmSessionId || '').trim();
  if (!sid) return '';
  const providerSessionId = memdaTranscript.resolveSessionTranscriptId(sid, chatSessionId, {
    roots: [MEMDA_SESSIONS_DIR],
  });
  // Nested-aware id -> FILE (see lib/memda-transcript.js findSessionFile) -- a flat join
  // here read a live `<root>/<projectSlug>/<id>.jsonl` as "no file" and flagged missing_file for it.
  const providerPath = memdaTranscript.findSessionFile(MEMDA_SESSIONS_DIR, providerSessionId);
  return providerPath || memdaTranscript.findSessionFile(MEMDA_SESSIONS_DIR, sid);
}

// The legacy content-fingerprint mismatch check (Check 4b) only reads the first 128 KB of a JSONL to
// extract the file's first user message. On a pathologically large rollout (a long-lived Codex
// session whose pasted screenshots are persisted inline as base64 can reach many GB), the real first
// prompt is pushed far past that window, so the header yields wrapper/partial text that won't match
// the DB prompt → a FALSE wrong_mapping flagged on every sweep (one such session flagged 721x,
// recovery skipped as MANUAL forever). A 128 KB sample cannot adjudicate a multi-GB file, so above
// this size we skip the legacy fingerprint; the slug/lineage/codex_state checks (1–4a) and the
// stale-metadata check (2) still run.
const INTEGRITY_CONTENT_CHECK_MAX_BYTES = 256 * 1024 * 1024;

// --- Perf attribution (measurement only; see lib/perf-phase-trace.js) ---
// One slot is enough: detectMismatches is synchronous and never re-entrant.
let _activeDetectPerfTrace = null;

function codexSessionFileIdsCounted(run, sessionId) {
  if (run.seen.has(sessionId)) return [];
  run.seen.add(sessionId);
  return _activeDetectPerfTrace ? _activeDetectPerfTrace.timed('codexResolverLookups', () => run.files.filesFor(sessionId)) : run.files.filesFor(sessionId);
}

// --- Detection ---

// `<prefix><uuid>` transcript base name, either brand's prefix (regex-escaped, built once from the helper).
let _memdaSessionFileIdReCache = null;
function _memdaSessionFileIdRe() {
  if (!_memdaSessionFileIdReCache) {
    const alternate = sessionIds.sessionIdPrefixes().map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    _memdaSessionFileIdReCache = new RegExp(`^(?:${alternate})[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, 'i');
  }
  return _memdaSessionFileIdReCache;
}

function sessionFileIdFromPath(filePath) {
  const virtual = claudeDesktopSessions.parseVirtualSessionPath(filePath);
  if (virtual) return virtual.sessionId;
  const codexId = codexRolloutIdFromPath(filePath);
  if (codexId) return codexId;
  const base = path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');
  if (_memdaSessionFileIdRe().test(base)) {
    return base.toLowerCase();
  }
  const uuid = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuid ? uuid[1].toLowerCase() : base;
}

function fileEntryFromPath(filePath, expectedFileId, projectEntry = '') {
  if (!filePath) return null;
  const actualFileId = sessionFileIdFromPath(filePath);
  if (expectedFileId && actualFileId !== expectedFileId) return null;
  try {
    const sourcePath = claudeDesktopSessions.sourcePathForStat(filePath);
    const stat = transcriptSource.statTranscriptOrThrowSync(sourcePath);
    if (!stat.isFile()) return null;
    return { filePath, stat, projectEntry };
  } catch {
    return null;
  }
}

function addFileIndexEntry(fileIndex, filePath, projectEntry) {
  const file = fileEntryFromPath(filePath, null, projectEntry);
  if (file) fileIndex[sessionFileIdFromPath(filePath)] = file;
}

function isCodexSessionRow(row) {
  return (row?.provider === 'codex')
    || String(row?.jsonl_path || '').includes(`${path.sep}.codex${path.sep}sessions${path.sep}`);
}

function providerChildThreadFields(row = {}) {
  const threadSource = String(row.thread_source || row.threadSource || '').trim().toLowerCase();
  const parentAgentSessionId = String(
    row.parent_agent_session_id
    || row.parentAgentSessionId
    || row.parent_thread_id
    || row.parentThreadId
    || ''
  ).trim();
  return { threadSource, parentAgentSessionId };
}

function isProviderChildAgentRow(row = {}) {
  const provider = String(row.provider || '').trim().toLowerCase();
  const { threadSource, parentAgentSessionId } = providerChildThreadFields(row);
  return provider === 'codex' && threadSource === 'subagent' && !!parentAgentSessionId;
}

function addAgentRowFileIds(dbFileIds, row = {}) {
  if (row.id) dbFileIds.add(row.id);
  if (row.agent_session_id) dbFileIds.add(row.agent_session_id);
  const jsonlPath = String(row.jsonl_path || '').trim();
  if (jsonlPath) {
    const fileId = sessionFileIdFromPath(jsonlPath);
    if (fileId) dbFileIds.add(fileId);
    const rolloutId = codexRolloutIdFromPath(jsonlPath);
    if (rolloutId) dbFileIds.add(rolloutId);
    if (isCodexSessionRow(row)) {
      try {
        const meta = readCodexRolloutMetadata(jsonlPath) || {};
        if (meta.id) dbFileIds.add(String(meta.id));
      } catch {}
    }
  }
}

function resolveCodexCanonicalFile(expectedFileId, fileIndex) {
  if (!expectedFileId) return null;
  if (fileIndex[expectedFileId]) return fileIndex[expectedFileId];
  try {
    for (const filePath of findCodexSessionFilesByFilename(expectedFileId)) {
      const file = fileEntryFromPath(filePath, expectedFileId);
      if (file) return file;
    }
  } catch {}
  return null;
}

function resolveCodexStateAliasFile(expectedFileId) {
  if (!expectedFileId) return null;
  try {
    const filePath = findCodexStateRolloutPath(expectedFileId);
    const file = fileEntryFromPath(filePath, null);
    if (!file) return null;
    const fileId = sessionFileIdFromPath(file.filePath);
    if (fileId && fileId !== expectedFileId) return file;
  } catch {}
  return null;
}

function resolveDbSessionFile(row, expectedFileId, fileIndex) {
  if (!expectedFileId) return null;

  const isCodex = isCodexSessionRow(row);
  if (isCodex) return resolveCodexCanonicalFile(expectedFileId, fileIndex) || fileEntryFromPath(row?.jsonl_path, expectedFileId);

  if (fileIndex[expectedFileId]) return fileIndex[expectedFileId];

  const stored = fileEntryFromPath(row?.jsonl_path, isCodex ? null : expectedFileId);
  if (stored) return stored;

  return null;
}

function dbTimestampFromIso(value) {
  if (!value) return '';
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

function parseDbTimestampMs(value) {
  if (!value) return NaN;
  const str = String(value).trim();
  if (!str) return NaN;
  const hasZone = /(?:Z|[+-]\d\d:?\d\d)$/.test(str);
  return new Date(hasZone ? str : str.replace(' ', 'T') + 'Z').getTime();
}

function isLowSignalIntegrityUserText(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/^\[Request interrupted\b/i.test(s)) return true;
  if (/^\[(?:request\s+)?interrupted\b/i.test(s)) return true;
  if (/^<command-(?:message|name)>/i.test(s)) return true;
  // Codex injects these as separate user-role messages before the human prompt;
  // comparing them against db.first_message produces false wrong_mapping flags.
  if (/^<environment_context\b/i.test(s)) return true;
  if (/^<image\b/i.test(s)) return true;
  if (/^<\/image>/i.test(s)) return true;
  if (/^<skill>/i.test(s)) return true;
  return false;
}

function normalizedWordSet(text) {
  return new Set(String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length > 3));
}

function wordSimilarity(a, b) {
  const aWords = normalizedWordSet(a);
  const bWords = normalizedWordSet(b);
  if (aWords.size <= 3 || bWords.size <= 3) return null;
  let overlap = 0;
  for (const w of aWords) if (bWords.has(w)) overlap++;
  return overlap / Math.min(aWords.size, bWords.size);
}

function textFromUserEntry(entry) {
  if (!entry) return '';
  if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'user') {
    const c = entry.payload.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c
        .filter(b => b && (b.type === 'input_text' || b.type === 'text'))
        .map(b => b.text || '')
        .join('\n');
    }
    return '';
  }
  if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
    return String(entry.payload.message || '');
  }
  if (entry.type !== 'user' || entry.message?.role !== 'user') return '';
  const c = entry.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n');
  return '';
}

function readJsonlHeaderSignals(filePath, stat, {
  maxBytes = 128 * 1024,
  maxUserMessages = 5,
} = {}) {
  const result = { timestamp: '', rawTimestamp: '', userMessages: [] };
  let fallbackTimestamp = '';
  let fd = null;
  try {
    const sourcePath = claudeDesktopSessions.sourcePathForStat(filePath);
    fd = fs.openSync(sourcePath, 'r');
    const buf = Buffer.alloc(Math.min(stat.size || 0, maxBytes));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const chunk = buf.toString('utf8', 0, bytesRead);
    const lines = chunk.split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (!fallbackTimestamp && entry.timestamp) fallbackTimestamp = entry.timestamp;
        const text = textFromUserEntry(entry);
        if (text && !isLowSignalIntegrityUserText(text)) {
          if (!result.timestamp && entry.timestamp) result.timestamp = entry.timestamp;
          result.userMessages.push(text);
          if (result.userMessages.length >= maxUserMessages && result.timestamp) break;
        }
      } catch {
        if (!fallbackTimestamp) {
          const ts = line.match(/"timestamp"\s*:\s*"([^"]+)"/);
          if (ts) fallbackTimestamp = ts[1];
        }
      }
    }
  } catch {
    // Integrity checks are advisory; unreadable files are handled elsewhere.
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  result.rawTimestamp = fallbackTimestamp;
  if (!result.timestamp) result.timestamp = fallbackTimestamp;
  return result;
}

function getJsonlHeaderSignals(file) {
  if (!file) return { timestamp: '', userMessages: [] };
  if (!file._headerSignals) file._headerSignals = readJsonlHeaderSignals(file.filePath, file.stat);
  return file._headerSignals;
}

function aliasFileMatchesDbFirstMessage(aliasFile, firstMessage) {
  const dbFirstMessage = String(firstMessage || '').trim();
  if (!aliasFile || dbFirstMessage.length <= 20) return false;
  const messages = getJsonlHeaderSignals(aliasFile).userMessages
    .filter(m => m && m.length > 20);
  if (messages.length === 0) return false;
  const normalize = (value) => String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  const dbNormalized = normalize(dbFirstMessage);
  if (dbNormalized.length > 20 && messages.some(m => {
    const msgNormalized = normalize(m);
    return msgNormalized === dbNormalized || msgNormalized.includes(dbNormalized) || dbNormalized.includes(msgNormalized);
  })) {
    return true;
  }
  const similarities = messages
    .map(m => wordSimilarity(dbFirstMessage, m))
    .filter(score => score !== null);
  return similarities.length > 0 && Math.max(...similarities) >= 0.1;
}

function parseStartupArgs(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function codexResumeTargetFromArgs(args) {
  const list = parseStartupArgs(args);
  const resumeIdx = list.indexOf('resume');
  if (resumeIdx >= 0 && list[resumeIdx + 1]) {
    return { target: String(list[resumeIdx + 1]), canonicalShape: true };
  }
  if (list.length === 1 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(list[0] || ''))) {
    return { target: String(list[0]), canonicalShape: false };
  }
  return { target: '', canonicalShape: false };
}

function codexResumeIdForAgentRow(row) {
  return String(row?.provider_resume_id || '').trim() || String(row?.agent_session_id || '').trim();
}

function codexAgentRowHasTranscript(row) {
  return Number(row?.file_size || 0) > 0 || !!String(row?.jsonl_path || '').trim();
}

/**
 * Run a full integrity check between the sessions DB and JSONL files on disk.
 * Returns an array of issue objects, each with { type, severity, sessionId, details, suggestion }.
 */
function _detectMismatchesInner(db, getAllSessionFiles, trace, opts = {}) {
  const lap = trace ? trace.lap : NOOP_LAP;
  const issues = [];
  // 1. Load all DB sessions (v1 schema: ctm_sessions + agent_sessions)
  let allSessions;
  try {
    // Backward-compat: older DBs (pre-v2) don't have agent_sessions.slug.
    // Check first and select accordingly.
    let hasSlugColumn = false;
    let hasProviderResumeColumn = false;
    let hasThreadSourceColumn = false;
    let hasParentAgentSessionColumn = false;
    let hasAgentNicknameColumn = false;
    let hasAgentRoleColumn = false;
    try {
      const cols = db.prepare('PRAGMA table_info(agent_sessions)').all();
      hasSlugColumn = cols.some((c) => c.name === 'slug');
      hasProviderResumeColumn = cols.some((c) => c.name === 'provider_resume_id');
      hasThreadSourceColumn = cols.some((c) => c.name === 'thread_source');
      hasParentAgentSessionColumn = cols.some((c) => c.name === 'parent_agent_session_id');
      hasAgentNicknameColumn = cols.some((c) => c.name === 'agent_nickname');
      hasAgentRoleColumn = cols.some((c) => c.name === 'agent_role');
    } catch {}
    const slugCol = hasSlugColumn ? 'a.slug' : "'' AS slug";
    const providerResumeCol = hasProviderResumeColumn ? 'a.provider_resume_id' : "'' AS provider_resume_id";
    const threadSourceCol = hasThreadSourceColumn ? 'a.thread_source' : "'' AS thread_source";
    const parentAgentSessionCol = hasParentAgentSessionColumn ? 'a.parent_agent_session_id' : "'' AS parent_agent_session_id";
    const agentNicknameCol = hasAgentNicknameColumn ? 'a.agent_nickname' : "'' AS agent_nickname";
    const agentRoleCol = hasAgentRoleColumn ? 'a.agent_role' : "'' AS agent_role";
    allSessions = db.prepare(`
      SELECT c.id, c.provider, c.title, c.user_renamed, c.starred, c.project_path, c.cwd,
        c.created_at, c.updated_at,
        a.agent_session_id, ${providerResumeCol}, a.jsonl_path, a.file_size, a.first_message,
        a.modified_at, a.hostname, a.model, a.git_branch, a.user_msg_count,
        ${threadSourceCol}, ${parentAgentSessionCol}, ${agentNicknameCol}, ${agentRoleCol},
        ${slugCol}
      FROM ctm_sessions c
      LEFT JOIN agent_sessions a ON a.ctm_session_id = c.id
    `).all();
  } catch (e) {
    lap('load_sessions', 0);
    issues.push({ type: 'db_error', severity: 'critical', sessionId: null,
      details: { error: e.message }, suggestion: 'Check DB connectivity' });
    return issues;
  }
  lap('load_sessions', 1);

  // 2. Build file index from disk
  const fileIndex = {}; // uuid -> { filePath, stat, projectEntry }
  try {
    for (const { filePath, projectEntry } of getAllSessionFiles()) {
      addFileIndexEntry(fileIndex, filePath, projectEntry);
    }
  } catch (e) {
    issues.push({ type: 'scan_error', severity: 'warning', sessionId: null,
      details: { error: e.message }, suggestion: 'JSONL directory may be inaccessible' });
  }
  lap('build_file_index', Object.keys(fileIndex).length);

  const timestampStartBySession = new Map();
  for (const row of allSessions) {
    const sid = row.id;
    const agentId = row.agent_session_id;
    const expectedFileId = (agentId && agentId !== sid) ? agentId : sid;
    const file = resolveDbSessionFile(row, expectedFileId, fileIndex);
    if (!file) continue;
    const headerSignals = getJsonlHeaderSignals(file);
    if (!headerSignals.timestamp) continue;
    const tsMs = new Date(headerSignals.timestamp).getTime();
    if (!Number.isFinite(tsMs)) continue;
    const prev = timestampStartBySession.get(sid);
    if (!prev || tsMs < prev.tsMs) {
      timestampStartBySession.set(sid, {
        tsMs,
        timestamp: headerSignals.timestamp,
        rawTimestamp: headerSignals.rawTimestamp || '',
        fileId: expectedFileId,
      });
    }
  }
  lap('timestamp_start_pass', allSessions.length);

  // 3. Track claims to detect duplicates
  const agentIdClaims = {}; // agent_session_id -> [session ids that claim it]
  const timestampDriftChecked = new Set();
  const agentOwnerById = new Map();
  for (const row of allSessions) {
    if (row.agent_session_id) agentOwnerById.set(row.agent_session_id, row.id);
  }

  for (const row of allSessions) {
    const sid = row.id;
    const agentId = row.agent_session_id;

    // Track duplicate claims
    if (agentId && agentId !== sid) {
      if (!agentIdClaims[agentId]) agentIdClaims[agentId] = [];
      agentIdClaims[agentId].push(sid);
    }

    // Skip DB-only rows with no file expectation (legacy tabs with no agent_session_id)
    const expectedFileId = (agentId && agentId !== sid) ? agentId : sid;
    const file = resolveDbSessionFile(row, expectedFileId, fileIndex);
    let reportedCodexAgentJsonlMismatch = false;
    lap('check0_row_prep', 1);

    if (isCodexSessionRow(row) && agentId) {
      const providerResumeId = String(row.provider_resume_id || '').trim();
      if (providerResumeId && providerResumeId !== agentId) {
        const resumeOwner = agentOwnerById.get(providerResumeId);
        if (resumeOwner && resumeOwner !== sid) {
          issues.push({
            type: 'codex_provider_resume_cross_claim', severity: 'warning', sessionId: sid,
            details: {
              agent_session_id: agentId,
              provider_resume_id: providerResumeId,
              provider_resume_owner: resumeOwner,
            },
            suggestion: 'Codex provider_resume_id points at another CTM tab; clear the stale alias and resume this tab by its own agent_session_id.',
          });
        }
      }

      const storedFile = fileEntryFromPath(row.jsonl_path, null);
      const storedFileAgentId = storedFile ? sessionFileIdFromPath(storedFile.filePath) : '';
      const aliasFile = storedFileAgentId && storedFileAgentId !== agentId
        ? storedFile
        : (!file ? resolveCodexStateAliasFile(agentId) : null);
      const fileAgentId = aliasFile ? sessionFileIdFromPath(aliasFile.filePath) : '';
      const detector = storedFileAgentId && storedFileAgentId !== agentId ? 'stored_jsonl_path' : 'codex_state_rollout_path';
      const shouldReportAlias = detector === 'stored_jsonl_path' || aliasFileMatchesDbFirstMessage(aliasFile, row.first_message || '');
      if (fileAgentId && fileAgentId !== agentId && shouldReportAlias) {
        issues.push({
          type: 'codex_agent_jsonl_mismatch', severity: 'error', sessionId: sid,
          details: {
            agent_session_id: agentId,
            file_agent_session_id: fileAgentId,
            provider_resume_id: row.provider_resume_id || '',
            jsonl_path: aliasFile.filePath,
            db_jsonl_path: row.jsonl_path || '',
            db_first_message: row.first_message || '',
            file_size: aliasFile.stat.size,
            modified_at: aliasFile.stat.mtime.toISOString(),
            detector,
          },
          suggestion: 'Codex agent_session_id must match the rollout JSONL filename; store the resume/thread id in provider_resume_id.',
        });
        reportedCodexAgentJsonlMismatch = true;
      }
    }
    lap('check0_codex_alias', (isCodexSessionRow(row) && agentId) ? 1 : 0);

    // Check 1: Missing file
    if (!file && row.file_size > 0 && !reportedCodexAgentJsonlMismatch) {
      // Before flagging, re-resolve at the memda live-data path — the
      // fileIndex/resolveDbSessionFile() lookup above never looks there (see
      // resolveMemdaLiveTranscriptPath's comment). A hit means the file is fine; skip.
      // Deliberately UNGATED by any provider/path memda marker: the exact incident row
      // was a legacy agent_sessions row with provider='' AND jsonl_path='' — it
      // carries NO memda marker at all, so any such gate lets it through to a false missing_file.
      // Missing-file candidates are rare, so 1-2 extra existsSync probes per candidate per
      // sweep are negligible.
      // Only pass agentId as the chatSessionId hint when it's actually a DISTINCT provider
      // session id — the common "legacy" shape (agentId === sid) carries no real chatSessionId,
      // and passing the bare ctm id through would make the resolver look for a file named
      // exactly `<sid>.jsonl` instead of falling through to its `memda-<sid>` default.
      const memdaLivePath = resolveMemdaLiveTranscriptPath(sid, agentId && agentId !== sid ? agentId : '');
      // Absence from an inventory that was never read is not evidence of deletion: the
      // read-pool worker's Desktop snapshot may be unloaded, so a Desktop row with no file index
      // entry is expected — do not call it missing. Recovery would otherwise zero its file_size.
      const desktopInventoryUnread = opts.desktopInventory === 'unavailable'
        && row.project_path === claudeDesktopSessions.DESKTOP_PROJECT_PATH;
      if (!memdaLivePath && !desktopInventoryUnread) {
        issues.push({
          type: 'missing_file', severity: 'warning', sessionId: sid,
          details: {
            expected_file_id: expectedFileId,
            db_file_size: row.file_size,
            db_jsonl_path: row.jsonl_path || '',
            db_provider: row.provider || '',
            db_title: row.title || '',
          },
          suggestion: 'File may have been deleted or moved. Check .jsonl.bak variant.',
        });
      }
      lap('check1_missing_file', 1);
      continue;
    }

    if (!file) {
      lap('check1_missing_file', 1);
      continue; // No file expected or found — OK for legacy entries
    }
    lap('check1_missing_file', 1);

    // Check 2: Stale metadata (file_size mismatch)
    if (row.file_size > 0 && file.stat.size > 0) {
      const sizeDiff = Math.abs(row.file_size - file.stat.size);
      // Only flag if the DB is significantly behind (file grew) — small diffs from
      // race conditions during active writing are normal
      if (sizeDiff > 1024 && file.stat.size > row.file_size * 1.5) {
        issues.push({
          type: 'stale_metadata', severity: 'info', sessionId: sid,
          details: {
            agent_session_id: agentId || '',
            file_id: expectedFileId,
            db_file_size: row.file_size,
            actual_file_size: file.stat.size,
            size_diff: sizeDiff,
            db_jsonl_path: row.jsonl_path || '',
            db_provider: row.provider || '',
          },
          suggestion: 'DB metadata is stale — will be refreshed on next session list load.',
        });
      }
    }
    lap('check2_stale_metadata', 1);

    // Check 3: Timestamp drift (created_at vs JSONL timestamp)
    // Filesystem birthtime is not reliable for Claude JSONL sessions: cloud-sync,
    // restores, rsync/copy, and fresh dev databases can all make birthtime mean
    // "when this file arrived here", not "when the conversation started".
    const headerSignals = timestampStartBySession.get(sid);
    if (!timestampDriftChecked.has(sid) && row.created_at && headerSignals?.timestamp) {
      timestampDriftChecked.add(sid);
      const dbMs = parseDbTimestampMs(row.created_at);
      const fileMs = new Date(headerSignals.timestamp).getTime();
      const rawMs = headerSignals.rawTimestamp ? new Date(headerSignals.rawTimestamp).getTime() : NaN;
      const drift = Math.abs(dbMs - fileMs);
      const rawDrift = Math.abs(dbMs - rawMs);
      const matchesRawStart = Number.isFinite(rawMs) && rawDrift <= 300000;
      if (Number.isFinite(dbMs) && Number.isFinite(fileMs) && drift > 300000 && !matchesRawStart) { // >5 minutes off
        issues.push({
          type: 'timestamp_drift', severity: 'info', sessionId: sid,
          details: {
            file_id: headerSignals.fileId,
            db_created_at: row.created_at,
            file_created_at: dbTimestampFromIso(headerSignals.timestamp),
            file_timestamp: headerSignals.timestamp,
            raw_file_timestamp: headerSignals.rawTimestamp || '',
            drift_seconds: Math.round(drift / 1000),
          },
          suggestion: 'DB created_at differs from the JSONL conversation timestamp.',
        });
      }
    }
    lap('check3_timestamp_drift', 1);

    // Check 4a: Wrong mapping via slug mismatch (primary, slug-based detector).
    // Flags rows whose slug differs from the tab's canonical slug AND whose
    // JSONL isn't a prefix-copy continuation of the tab's chain. Backward-compat:
    // if either slug is empty, fall through to the legacy content check.
    try {
      const { canonicalSlugForTab, readFirstSlug, readPrefixSessionIds, knownAgentIdsForTab } = require('./lib/session-lineage');
      const agentSid = row.agent_session_id;
      if (agentSid && agentSid !== row.id && row.slug) {
        const canonical = canonicalSlugForTab(db, row.id);
        if (canonical && canonical !== row.slug) {
          // Prefix-copy rescue: if candidate's JSONL prefix contains a known
          // sibling sessionId, treat as lineage and skip.
          let prefixRescue = false;
          if (row.jsonl_path && !claudeDesktopSessions.isVirtualSessionPath(row.jsonl_path) && transcriptSource.statTranscriptSync(row.jsonl_path).exists) {
            const known = knownAgentIdsForTab(db, row.id);
            const prefixIds = readPrefixSessionIds(row.jsonl_path);
            for (const pid of prefixIds) {
              if (pid !== agentSid && known.has(pid)) { prefixRescue = true; break; }
            }
          }
          if (!prefixRescue) {
            issues.push({
              type: 'wrong_mapping', severity: 'error', sessionId: sid,
              details: {
                detector: 'slug_mismatch',
                ctm_session_id: row.id,
                agent_session_id: agentSid,
                canonical_slug: canonical,
                agent_slug: row.slug,
              },
              suggestion: 'Slug mismatch — agent_session belongs to a different conversation.',
            });
          }
        }
      } else if (agentSid && agentSid !== row.id && !row.slug && row.jsonl_path) {
        // Backward-compat: slug empty in DB. Try reading the JSONL directly
        // so we don't miss the detection just because backfill hasn't caught up.
        const canonical = canonicalSlugForTab(db, row.id);
        if (canonical && !claudeDesktopSessions.isVirtualSessionPath(row.jsonl_path) && transcriptSource.statTranscriptSync(row.jsonl_path).exists) {
          const hdr = readFirstSlug(row.jsonl_path);
          if (hdr && hdr.slug && hdr.slug !== canonical) {
            const known = knownAgentIdsForTab(db, row.id);
            const prefixIds = readPrefixSessionIds(row.jsonl_path);
            let prefixRescue = false;
            for (const pid of prefixIds) {
              if (pid !== agentSid && known.has(pid)) { prefixRescue = true; break; }
            }
            if (!prefixRescue) {
              issues.push({
                type: 'wrong_mapping', severity: 'error', sessionId: sid,
                details: {
                  detector: 'slug_mismatch_ondisk',
                  ctm_session_id: row.id,
                  agent_session_id: agentSid,
                  canonical_slug: canonical,
                  agent_slug: hdr.slug,
                },
                suggestion: 'Slug mismatch (read from disk) — mapping likely wrong.',
              });
            }
          }
        }
      }
    } catch (e) { /* lineage helpers unavailable — fall through to content check */ }
    lap('check4a_slug_mapping', 1);

    // Check 4b: Wrong mapping detection via content fingerprint (legacy).
    // Kept for pre-slug JSONLs and as a defense-in-depth check.
    // If the DB has a first_message and the file's first user message is completely different,
    // the mapping is likely wrong.
    const contentCheckBytes = Math.max(
      Number(row.file_size || 0),
      Number((file && file.stat && file.stat.size) || 0),
    );
    if (row.first_message && row.first_message.length > 20 &&
        contentCheckBytes <= INTEGRITY_CONTENT_CHECK_MAX_BYTES) {
      try {
        const fileUserMessages = getJsonlHeaderSignals(file).userMessages
          .filter(m => m && m.length > 20)
          .slice(0, 5);
        if (fileUserMessages.length > 0) {
          const similarities = fileUserMessages
            .map(m => ({ text: m, score: wordSimilarity(row.first_message, m) }))
            .filter(s => s.score !== null);
          if (similarities.length > 0) {
            similarities.sort((a, b) => b.score - a.score);
            const best = similarities[0];
            if (best.score < 0.1) { // <10% word overlap = likely wrong mapping
              issues.push({
                type: 'wrong_mapping', severity: 'error', sessionId: sid,
                details: {
                  file_id: expectedFileId,
                  db_first_message: row.first_message.slice(0, 100),
                  file_first_message: best.text.slice(0, 100),
                  word_similarity: Math.round(best.score * 100) + '%',
                },
                suggestion: 'Content mismatch — DB row may be linked to wrong JSONL file.',
              });
            }
          }
        }
      } catch {}
    }
    lap('check4b_content_mapping', 1);
  }

  // Check 5: Duplicate claims
  for (const [agentId, claimers] of Object.entries(agentIdClaims)) {
    if (claimers.length > 1) {
      issues.push({
        type: 'duplicate_claim', severity: 'warning', sessionId: agentId,
        details: {
          agent_session_id: agentId,
          claimed_by: claimers,
          claimer_count: claimers.length,
        },
        suggestion: 'Multiple DB rows claim the same JSONL file. Resolve by keeping the most recent.',
      });
    }
  }
  lap('check5_duplicate_claims', Object.keys(agentIdClaims).length);

  // Check 6: Orphan files (on disk but not in DB)
  const dbFileIds = new Set();
  const codexRun = { seen: new Set(), files: _activeDetectPerfTrace ? _activeDetectPerfTrace.timed('codexResolverBuild', buildCodexSessionFileResolver) : buildCodexSessionFileResolver() };
  for (const row of allSessions) {
    addAgentRowFileIds(dbFileIds, row);
    if (isCodexSessionRow(row) && row.agent_session_id) {
      try {
        for (const filePath of codexSessionFileIdsCounted(codexRun, row.agent_session_id)) {
          const rolloutFileId = sessionFileIdFromPath(filePath);
          if (rolloutFileId) dbFileIds.add(rolloutFileId);
        }
      } catch {}
    }
  }
  lap('check6_pass1', allSessions.length);
  let agentRowCount = 0;
  try {
    const agentCols = new Set(db.prepare('PRAGMA table_info(agent_sessions)').all().map(c => c.name));
    const threadSourceCol = agentCols.has('thread_source') ? 'thread_source' : "'' AS thread_source";
    const parentAgentSessionCol = agentCols.has('parent_agent_session_id') ? 'parent_agent_session_id' : "'' AS parent_agent_session_id";
    const allAgentRows = db.prepare(`
      SELECT agent_session_id, ctm_session_id, provider, jsonl_path,
        ${threadSourceCol}, ${parentAgentSessionCol}
      FROM agent_sessions
    `).all();
    agentRowCount = allAgentRows.length;
    for (const row of allAgentRows) {
      addAgentRowFileIds(dbFileIds, row);
      if (isCodexSessionRow(row) && row.agent_session_id) {
        try {
          for (const filePath of codexSessionFileIdsCounted(codexRun, row.agent_session_id)) {
            const rolloutFileId = sessionFileIdFromPath(filePath);
            if (rolloutFileId) dbFileIds.add(rolloutFileId);
          }
        } catch {}
      }
    }
  } catch {}
  lap('check6_pass2', agentRowCount);
  for (const issue of issues) {
    if (issue.type === 'codex_agent_jsonl_mismatch' && issue.details?.file_agent_session_id) {
      dbFileIds.add(issue.details.file_agent_session_id);
    }
  }
  let orphanCount = 0;
  for (const [uuid, file] of Object.entries(fileIndex)) {
    if (!dbFileIds.has(uuid)) {
      orphanCount++;
      if (orphanCount <= 10) { // Cap detail reporting to avoid noise
        issues.push({
          type: 'orphan_file', severity: 'info', sessionId: uuid,
          details: {
            file_path: file.filePath,
            file_size: file.stat.size,
            project_entry: file.projectEntry,
            birthtime: file.stat.birthtime.toISOString(),
          },
          suggestion: 'JSONL file exists on disk but has no DB entry. Will be indexed on next session list load.',
        });
      }
    }
  }
  if (orphanCount > 10) {
    issues.push({
      type: 'orphan_file_summary', severity: 'info', sessionId: null,
      details: { total_orphans: orphanCount, reported: 10 },
      suggestion: `${orphanCount} orphan files total. Only first 10 reported.`,
    });
  }
  lap('check6_orphan_count', orphanCount);

  // Check 6b: Codex startup_tasks must contain provider-native resume args.
  // A CTM tab UUID is a lifecycle id, not a Codex resume id. If a crash restart
  // launches `codex <ctm-id>` or `codex resume <ctm-id>`, Codex will report
  // "No saved session found" even when CTM has the real rollout in agent_sessions.
  try {
    const startupCols = db.prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name);
    if (startupCols.includes('ctm_session_id') && startupCols.includes('args')) {
      const startupRows = db.prepare('SELECT * FROM startup_tasks').all();
      const ctmProviders = new Map(allSessions.map(row => [row.id, row.provider || '']));
      const agentRowsByCtm = new Map();
      for (const row of allSessions) {
        if (!row.id || !row.agent_session_id) continue;
        if (!agentRowsByCtm.has(row.id)) agentRowsByCtm.set(row.id, []);
        agentRowsByCtm.get(row.id).push(row);
      }
      for (const task of startupRows) {
        const sid = String(task.ctm_session_id || '').trim();
        const cmd = String(task.cmd || '').toLowerCase();
        const isCodexTask = cmd.includes('codex') || ctmProviders.get(sid) === 'codex';
        if (!sid || !isCodexTask) continue;
        const candidates = (agentRowsByCtm.get(sid) || [])
          .filter(row => isCodexSessionRow(row) && row.agent_session_id && codexAgentRowHasTranscript(row))
          .sort((a, b) => {
            const at = parseDbTimestampMs(a.modified_at || a.updated_at || a.created_at) || 0;
            const bt = parseDbTimestampMs(b.modified_at || b.updated_at || b.created_at) || 0;
            return bt - at;
          });
        const canonical = candidates[0] || null;
        const canonicalResumeId = codexResumeIdForAgentRow(canonical);
        if (!canonical?.agent_session_id || !canonicalResumeId) continue;
        const resume = codexResumeTargetFromArgs(task.args);
        if (resume.canonicalShape && resume.target === canonicalResumeId) continue;
        const hasEmptySelfRow = (agentRowsByCtm.get(sid) || []).some(row =>
          row.agent_session_id === sid
          && !codexAgentRowHasTranscript(row)
          && codexResumeIdForAgentRow(row) === sid
        );
        issues.push({
          type: 'codex_startup_resume_target_stale',
          severity: 'warning',
          sessionId: sid,
          details: {
            startup_resume_target: resume.target,
            startup_args: task.args || '[]',
            agent_session_id: canonical.agent_session_id,
            provider_resume_id: canonical.provider_resume_id || '',
            canonical_resume_id: canonicalResumeId,
            jsonl_path: canonical.jsonl_path || '',
            has_empty_self_row: hasEmptySelfRow,
          },
          suggestion: 'Codex startup task must restart with `codex resume <provider-thread-id>` from agent_sessions, not the CTM tab UUID.',
        });
      }
    }
  } catch (e) {
    issues.push({
      type: 'startup_scan_error',
      severity: 'warning',
      sessionId: null,
      details: { error: e.message },
      suggestion: 'Startup task integrity scan failed; check startup_tasks schema.',
    });
  }
  lap('check6b_startup_resume', 1);

  // Check 7: Orphan top-level agent_sessions (no valid ctm_session parent).
  // Provider-native child threads (Codex subagents, etc.) are deliberately
  // indexed as agent identities without top-level CTM tabs. Promoting them here
  // creates the one-message "ghost sessions" that pollute Recent Sessions.
  try {
    const agentCols = new Set(db.prepare('PRAGMA table_info(agent_sessions)').all().map(c => c.name));
    const threadSourceCol = agentCols.has('thread_source') ? 'a.thread_source' : "'' AS thread_source";
    const parentAgentSessionCol = agentCols.has('parent_agent_session_id') ? 'a.parent_agent_session_id' : "'' AS parent_agent_session_id";
    const agentNicknameCol = agentCols.has('agent_nickname') ? 'a.agent_nickname' : "'' AS agent_nickname";
    const agentRoleCol = agentCols.has('agent_role') ? 'a.agent_role' : "'' AS agent_role";
    const orphanAgents = db.prepare(`
      SELECT a.agent_session_id, a.ctm_session_id, a.provider, a.project_path,
        a.jsonl_path, a.file_size,
        ${threadSourceCol}, ${parentAgentSessionCol}, ${agentNicknameCol}, ${agentRoleCol}
      FROM agent_sessions a
      LEFT JOIN ctm_sessions c ON c.id = a.ctm_session_id
      WHERE a.ctm_session_id IS NULL OR c.id IS NULL
    `).all();
    for (const row of orphanAgents) {
      if (isProviderChildAgentRow(row)) continue;
      issues.push({
        type: 'orphan_agent_session', severity: 'warning', sessionId: row.agent_session_id,
        details: {
          agent_session_id: row.agent_session_id,
          stale_ctm_id: row.ctm_session_id || null,
          provider: row.provider || '',
          project_path: row.project_path || '',
          jsonl_path: row.jsonl_path || '',
          file_size: row.file_size || 0,
          thread_source: row.thread_source || '',
          parent_agent_session_id: row.parent_agent_session_id || '',
          agent_nickname: row.agent_nickname || '',
          agent_role: row.agent_role || '',
        },
        suggestion: 'agent_session has no valid ctm_session parent. Will auto-create parent.',
      });
    }
  } catch (e) {
    console.error('[session-integrity] Error checking orphan agent_sessions:', e.message);
  }
  lap('check7_orphan_agents', 1);

  return issues;
}
// @a4-epilogue-begin
srv.$provide({
  get CLAUDE_PROJECTS_DIR() { return CLAUDE_PROJECTS_DIR; },
  get resolveMemdaLiveTranscriptPath() { return resolveMemdaLiveTranscriptPath; },
  get _activeDetectPerfTrace() { return _activeDetectPerfTrace; }, set _activeDetectPerfTrace(v) { _activeDetectPerfTrace = v; },
  get sessionFileIdFromPath() { return sessionFileIdFromPath; },
  get fileEntryFromPath() { return fileEntryFromPath; }, get addFileIndexEntry() { return addFileIndexEntry; },
  get isProviderChildAgentRow() { return isProviderChildAgentRow; },
  get resolveCodexCanonicalFile() { return resolveCodexCanonicalFile; },
  get resolveDbSessionFile() { return resolveDbSessionFile; }, get wordSimilarity() { return wordSimilarity; },
  get readJsonlHeaderSignals() { return readJsonlHeaderSignals; },
  get _detectMismatchesInner() { return _detectMismatchesInner; },
}, 'cflfffffffff');
}; // @a4-epilogue-end
