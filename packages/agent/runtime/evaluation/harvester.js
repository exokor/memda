'use strict';

const fs = require('fs');
const path = require('path');
const { classifyTaskType } = require('../shadow-task-type');
// memda/training/** is personal (routing rule removed-4), so the two training helpers are optional
// requires. Absent in the OSS export, the harvester degrades instead of failing to load: a plain-file stat
// (the zst-aware resolver is tools-only, so an archived transcript simply does not harvest here) and
// no cross-source sample collapse (every sample keeps its own identity).
let dedupeSamplesById = null;
try { ({ dedupeSamplesById } = require('./sample-provenance')); } // export: optional (memda/training is personal)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const runtimeHealth = require('../../lib/runtime-health');
const { perfLogsEnabled } = require('../../lib/diagnostics-flags');
const {
  decodeCtmPairCursor,
  encodeCtmPairCursor,
} = require('../../memory/ctm-prompt-executions-client');
const { brainWrite } = require('../../loops/brain-write');
let statPlainHarvestFile = null;
try { ({ statPlainHarvestFile } = require('./harvest-file-stat')); } // export: optional (memda/training is personal)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const { strFlag } = require('../../lib/env-flags');
const { homeDir } = require('@memda/shared/platform/fs-path.js');
const { getDataDir } = require('../../lib/ctm-data-dir.js');
const transcriptSource = require('@memda/ctm/lib/transcript-source');

// Degraded (OSS) fallbacks for the two optional training helpers above; in tools both stay unset.
if (!dedupeSamplesById) dedupeSamplesById = (samples = []) => samples.filter((sample) => sample && String(sample.id || '').trim());
if (!statPlainHarvestFile) {
  statPlainHarvestFile = (file) => {
    try {
      const stat = fs.statSync(file);
      return stat.isFile() ? stat : null;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; // expected: the file vanished after the listing; the rest of the source still harvests
      throw error;
    }
  };
}

// runHarvest/_writeHarvestQuarantine take `brain` via a
// caller-supplied parameter (their own unit tests, e.g.
// tests-integration/eval/harvester.test.js, pass a lightweight fake) — route
// through brainWrite only when the caller's `brain` IS the real singleton.
const _realBrain = require('../../brain');
function _write(brain, method, ...args) {
  return brain === _realBrain ? brainWrite(method, ...args) : brain[method](...args);
}

let claudeDesktopSessions = null;
function getClaudeDesktopSessions() {
  if (claudeDesktopSessions) return claudeDesktopSessions;
  try {
    claudeDesktopSessions = require('@memda/ctm/lib/claude-desktop-sessions');
  } catch {
    return null;
  }
  return claudeDesktopSessions;
}

// --- Content hash for dedup ---

function contentHash(source, prompt) {
  return createHash('sha256').update(`${source}:${prompt}`).digest('hex').slice(0, 16);
}

// --- Claude Code Session Harvesting ---

async function harvestClaudeCodeSessions(since, options = {}) {
  const claudeDir = options.projectsDir
    || path.join(options.homeDir || homeDir(), '.claude', 'projects');
  if (!fs.existsSync(claudeDir)) return [];

  const samples = [];
  const harvestCtx = options.context || createHarvestContext('claude-code', options.brain, options);
  const jsonlFiles = findJsonlFiles(claudeDir);

  for (const file of jsonlFiles) {
    if (shouldStopHarvestSource(harvestCtx)) break;
    const stat = statPlainHarvestFile(file);
    if (!stat) continue;
    if (since && stat.mtime < new Date(since)) continue;
    if (shouldSkipHarvestFile(harvestCtx, file, stat)) continue;

    try {
      let pendingUser = null;
      const diagnostics = await forEachJsonlObject(file, (msg) => {
        if (msg.type === 'human' || msg.role === 'user' || (msg.type === 'user' && msg.message?.role === 'user')) {
          pendingUser = msg;
          return;
        }
        if (!pendingUser) return;
        if (msg.type !== 'assistant' && msg.role !== 'assistant' && msg.message?.role !== 'assistant') return;

        const userContent = extractContent(pendingUser);
        const assistantContent = extractContent(msg);
        if (userContent && userContent.length >= 20 && assistantContent && assistantContent.length >= 20) {
          const id = contentHash('claude-code', userContent);
          samples.push({
            id,
            source: 'claude-code',
            session_id: path.basename(file, '.jsonl'),
            source_message_id: String(pendingUser.uuid || pendingUser.id || '').trim() || undefined,
            timestamp: pendingUser.timestamp || stat.mtime.toISOString(),
            task_type: classifyTaskType(userContent),
            prompt: userContent,
            response: assistantContent,
            tool_calls: extractToolCalls(msg),
            outcome: 'unknown',
            outcome_signal: { git_committed: false, git_diff: null, task_status: null, user_corrected: false },
            model: msg.model || 'unknown',
            quality_label: 0.5,
          });
        }
        pendingUser = null;
      });
      recordHarvestFileDiagnostics(harvestCtx, file, stat, diagnostics);
    } catch (err) {
      recordHarvestFileError(harvestCtx, file, stat, err);
      console.error(`[harvester] Error parsing ${file}:`, err.message);
    }
  }
  return finishHarvestSamples(samples, harvestCtx);
}

// --- Claude Desktop Session Harvesting ---

async function harvestClaudeDesktopSessions(since, options = {}) {
  const reader = Object.prototype.hasOwnProperty.call(options, 'reader')
    ? options.reader
    : getClaudeDesktopSessions();
  if (!reader) return [];

  const sessions = reader.listSessions();
  const samples = [];

  for (const session of sessions) {
    if (since && session.updatedAt && session.updatedAt <= since) continue;
    const messages = Array.isArray(session.messages) ? session.messages : [];
    for (let i = 0; i < messages.length - 1; i++) {
      const userMsg = messages[i];
      const assistantMsg = messages[i + 1];
      if (userMsg.role !== 'user' || assistantMsg.role !== 'assistant') continue;
      const userContent = userMsg.text || '';
      const assistantContent = assistantMsg.text || '';
      if (!userContent || userContent.length < 20) continue;
      if (!assistantContent || assistantContent.length < 20) continue;

      samples.push({
        id: contentHash('claude-desktop', `${session.uuid}:${i}:${userContent}`),
        source: 'claude-desktop',
        session_id: session.uuid,
        source_message_id: String(userMsg.uuid || userMsg.id || '').trim() || undefined,
        timestamp: userMsg.timestamp || session.updatedAt || session.createdAt || new Date().toISOString(),
        task_type: classifyTaskType(userContent),
        prompt: userContent,
        response: assistantContent,
        tool_calls: [],
        outcome: 'unknown',
        outcome_signal: { git_committed: false, git_diff: null, task_status: null, user_corrected: false },
        model: session.model || 'unknown',
        quality_label: 0.5,
      });
    }
  }
  return samples;
}

// --- Codex Session Harvesting ---

async function harvestCodexSessions(since, options = {}) {
  const codexDir = options.sessionsDir
    || path.join(options.homeDir || homeDir(), '.codex', 'sessions');
  if (!fs.existsSync(codexDir)) return [];

  const samples = [];
  const harvestCtx = options.context || createHarvestContext('codex', options.brain, options);
  const jsonlFiles = findJsonlFiles(codexDir);

  for (const file of jsonlFiles) {
    if (shouldStopHarvestSource(harvestCtx)) break;
    const stat = statPlainHarvestFile(file);
    if (!stat) continue;
    if (since && stat.mtime < new Date(since)) continue;
    if (shouldSkipHarvestFile(harvestCtx, file, stat)) continue;

    try {
      let pendingUser = null;
      const diagnostics = await forEachJsonlObject(file, (event) => {
        const msg = normalizeCodexMessageEvent(event);
        if (!msg) return;
        if (msg.role === 'user') {
          pendingUser = msg;
          return;
        }
        if (msg.role !== 'assistant' || !pendingUser) return;
        const userMsg = pendingUser;
        const assistantMsg = msg;
        const userContent = extractContent(userMsg);
        const assistantContent = extractContent(assistantMsg);
        if (userContent && userContent.length >= 20 && assistantContent && assistantContent.length >= 20) {
          const id = contentHash('codex', userContent);
          samples.push({
            id,
            source: 'codex',
            session_id: path.basename(file, '.jsonl'),
            source_message_id: String(userMsg.uuid || userMsg.id || '').trim() || undefined,
            timestamp: pendingUser.timestamp || stat.mtime.toISOString(),
            task_type: classifyTaskType(userContent),
            prompt: userContent,
            response: assistantContent,
            tool_calls: extractToolCalls(assistantMsg),
            outcome: 'unknown',
            outcome_signal: { git_committed: false, git_diff: null, task_status: null, user_corrected: false },
            model: assistantMsg.model || 'unknown',
            quality_label: 0.5,
          });
        }
        pendingUser = null;
      });
      recordHarvestFileDiagnostics(harvestCtx, file, stat, diagnostics);
    } catch (err) {
      recordHarvestFileError(harvestCtx, file, stat, err);
      console.error(`[harvester] Error parsing ${file}:`, err.message);
    }
  }
  return finishHarvestSamples(samples, harvestCtx);
}

// --- CTM Session Harvesting ---

async function harvestCtmSessions(harvestState, dataDirOverride = null, options = {}) {
  const state = harvestState && typeof harvestState === 'object'
    ? harvestState
    : { last_processed_at: harvestState || null, last_session_id: null };
  const cursor = decodeCtmPairCursor(state.last_session_id);
  if (options.enabled === false) {
    return { samples: [], nextCursor: cursor, hasMore: false, succeeded: true, skipped: true };
  }
  try {
    const listPromptExecutionPairs = options.listPromptExecutionPairs
      || require('../../memory/ctm-prompt-executions-client').listPromptExecutionPairs;
    const page = await listPromptExecutionPairs({
      after: cursor?.executedAt || state.last_processed_at || null,
      afterSessionId: cursor?.sessionId || null,
      afterMessageIndex: cursor?.messageIndex,
      limit: 500,
      timeoutMs: 5000,
    });
    const samples = page.pairs.map(row => ({
      id: contentHash('ctm', row.prompt),
      source: 'ctm-session',
      session_id: row.session_id,
      source_message_id: String(row.source_message_id || '').trim() || undefined,
      timestamp: row.executed_at,
      task_type: classifyTaskType(row.prompt),
      prompt: row.prompt,
      response: row.response,
      tool_calls: (() => { try { return JSON.parse(row.tool_uses || '[]'); } catch { return []; } })(),
      outcome: 'unknown',
      outcome_signal: { git_committed: false, git_diff: null, task_status: null, user_corrected: false },
      model: 'claude',
      quality_label: 0.7,
    }));
    return {
      samples,
      nextCursor: page.nextCursor || cursor,
      hasMore: page.hasMore,
      succeeded: true,
    };
  } catch (err) {
    console.error('[harvester] Error reading CTM sessions through API:', err.message);
    return { samples: [], nextCursor: cursor, hasMore: false, succeeded: false };
  }
}

// --- Memda Chat Harvesting ---

async function harvestMemdaChat(brain, since) {
  const messages = brain.listChatMessages ? brain.listChatMessages() : [];
  const samples = [];

  // Group by session
  const sessions = new Map();
  for (const msg of messages) {
    if (since && msg.created_at && msg.created_at < since) continue;
    const sid = msg.session_id || '__default__';
    if (!sessions.has(sid)) sessions.set(sid, []);
    sessions.get(sid).push(msg);
  }

  for (const [sid, msgs] of sessions) {
    for (let i = 0; i < msgs.length - 1; i++) {
      const userMsg = msgs[i];
      const assistantMsg = msgs[i + 1];
      if (userMsg.role !== 'user' || assistantMsg.role !== 'assistant') continue;
      if (!userMsg.content || userMsg.content.length < 20) continue;
      if (!assistantMsg.content || assistantMsg.content.length < 20) continue;
      // Skip tool-use-only messages
      if (isToolUseOnly(assistantMsg.content)) continue;

      const id = contentHash('memda-chat', userMsg.content);
      samples.push({
        id,
        source: 'memda-chat',
        session_id: sid,
        source_message_id: String(userMsg.id || userMsg.uuid || '').trim() || undefined,
        timestamp: userMsg.created_at || new Date().toISOString(),
        task_type: classifyTaskType(userMsg.content),
        prompt: userMsg.content,
        response: assistantMsg.content,
        tool_calls: [],
        outcome: 'unknown',
        outcome_signal: { git_committed: false, git_diff: null, task_status: null, user_corrected: false },
        model: assistantMsg.model_id || 'unknown',
        quality_label: 0.5,
      });
    }
  }
  return samples;
}

// --- Git Correlation ---

function findCommitsInWindow(cwd, startTime, endTime) {
  try {
    const result = execFileSync(
      'git', ['log', `--after=${startTime}`, `--before=${endTime}`, '--format=%H|%s|%aI'],
      { cwd, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }
    ).trim();
    if (!result) return [];
    return result.split('\n').map(line => {
      const [hash, subject, date] = line.split('|');
      return { hash, subject, date };
    });
  } catch {
    return [];
  }
}

function getCommitDiff(cwd, hash) {
  try {
    if (!/^[0-9a-f]{7,40}$/i.test(hash)) return null;
    const result = execFileSync(
      'git', ['show', '--stat', '--format=', hash],
      { cwd, encoding: 'utf8', timeout: 10000, stdio: ['pipe', 'pipe', 'pipe'] }
    ).trim();
    return result;
  } catch {
    return null;
  }
}

async function correlateGitOutcomes(samples, cwd) {
  if (!cwd || !fs.existsSync(path.join(cwd, '.git'))) return samples;

  for (const sample of samples) {
    if (sample.source !== 'claude-code' && sample.source !== 'codex') continue;

    const ts = new Date(sample.timestamp);
    const startTime = ts.toISOString();
    const endTime = new Date(ts.getTime() + 3600000).toISOString(); // +1 hour window

    const commits = findCommitsInWindow(cwd, startTime, endTime);
    if (commits.length > 0) {
      sample.outcome = 'committed';
      sample.outcome_signal.git_committed = true;
      sample.outcome_signal.git_diff = getCommitDiff(cwd, commits[0].hash);
      sample.quality_label = 1.0;
    }
  }
  return samples;
}

// --- Helpers ---

function findJsonlFiles(dir) {
  const results = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true, recursive: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        // node 20+ returns parentPath, older returns path property
        const parent = entry.parentPath || entry.path || dir;
        results.push(path.join(parent, entry.name));
      }
    }
  } catch { /* expected: readdirSync throws ENOENT for a source directory the user simply does not
    have (e.g. no ~/.claude or ~/.codex on this machine) and EACCES for one macOS TCC withholds.
    "No transcripts from this source" is the correct reading of both, and it is what the empty
    `results` array below tells the caller — other sources still harvest. */ }
  return results;
}

const DEFAULT_MAX_JSONL_LINE_CHARS = 8 * 1024 * 1024;
const HARD_MAX_JSONL_LINE_CHARS = 16 * 1024 * 1024;
const DEFAULT_MAX_HARVEST_TEXT_CHARS = 200 * 1024;
const HARD_MAX_HARVEST_TEXT_CHARS = 512 * 1024;
const HARVEST_QUARANTINE_KV = 'harvest_quarantine_v1';
const DEFAULT_HARVEST_MAX_FILE_BYTES = 64 * 1024 * 1024;
const HARD_HARVEST_MAX_FILE_BYTES = 1024 * 1024 * 1024;
const DEFAULT_HARVEST_MAX_SOURCE_BYTES = 160 * 1024 * 1024;
const HARD_HARVEST_MAX_SOURCE_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_HARVEST_MAX_FILES_PER_SOURCE = 500;
const HARD_HARVEST_MAX_FILES_PER_SOURCE = 10000;
const DEFAULT_HARVEST_SOURCE_BUDGET_MS = 20 * 1000;
const HARD_HARVEST_SOURCE_BUDGET_MS = 120 * 1000;
const DEFAULT_HARVEST_QUARANTINE_MS = 24 * 60 * 60 * 1000;
const HARD_HARVEST_QUARANTINE_MS = 14 * 24 * 60 * 60 * 1000;
const HARVEST_SOURCE_LOG_THRESHOLD_MS = Math.max(0, Number(strFlag('MEMDA_HARVEST_SOURCE_LOG_THRESHOLD_MS', '') || 1000));

function _boundedPositiveInt(value, fallback, hardCap) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(n), hardCap));
}

function maxJsonlLineChars() {
  const configured = Number(strFlag('MEMDA_HARVEST_MAX_JSONL_LINE_CHARS', ''));
  return _boundedPositiveInt(configured, DEFAULT_MAX_JSONL_LINE_CHARS, HARD_MAX_JSONL_LINE_CHARS);
}

function maxHarvestTextChars() {
  const configured = Number(strFlag('MEMDA_HARVEST_MAX_TEXT_CHARS', ''));
  return _boundedPositiveInt(configured, DEFAULT_MAX_HARVEST_TEXT_CHARS, HARD_MAX_HARVEST_TEXT_CHARS);
}

function maxHarvestFileBytes() {
  return _boundedPositiveInt(
    Number(strFlag('MEMDA_HARVEST_MAX_FILE_BYTES', '')),
    DEFAULT_HARVEST_MAX_FILE_BYTES,
    HARD_HARVEST_MAX_FILE_BYTES
  );
}

function maxHarvestSourceBytes() {
  return _boundedPositiveInt(
    Number(strFlag('MEMDA_HARVEST_MAX_SOURCE_BYTES', '')),
    DEFAULT_HARVEST_MAX_SOURCE_BYTES,
    HARD_HARVEST_MAX_SOURCE_BYTES
  );
}

function maxHarvestFilesPerSource() {
  return _boundedPositiveInt(
    Number(strFlag('MEMDA_HARVEST_MAX_FILES_PER_SOURCE', '')),
    DEFAULT_HARVEST_MAX_FILES_PER_SOURCE,
    HARD_HARVEST_MAX_FILES_PER_SOURCE
  );
}

function harvestSourceBudgetMs() {
  return _boundedPositiveInt(
    Number(strFlag('MEMDA_HARVEST_SOURCE_BUDGET_MS', '')),
    DEFAULT_HARVEST_SOURCE_BUDGET_MS,
    HARD_HARVEST_SOURCE_BUDGET_MS
  );
}

function harvestQuarantineMs() {
  return _boundedPositiveInt(
    Number(strFlag('MEMDA_HARVEST_QUARANTINE_MS', '')),
    DEFAULT_HARVEST_QUARANTINE_MS,
    HARD_HARVEST_QUARANTINE_MS
  );
}

function _safeJsonParse(value, fallback) {
  try {
    const parsed = JSON.parse(value || '');
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function _readHarvestQuarantine(brain) {
  if (!brain || typeof brain.getKv !== 'function') return {};
  const raw = brain.getKv(HARVEST_QUARANTINE_KV);
  const parsed = _safeJsonParse(raw, {});
  const entries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed;
  return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {};
}

async function _writeHarvestQuarantine(brain, entries) {
  if (!brain || typeof brain.setKv !== 'function') return false;
  const sorted = Object.entries(entries || {})
    .sort((a, b) => Date.parse(b[1]?.skipped_at || '') - Date.parse(a[1]?.skipped_at || ''))
    .slice(0, 1500);
  await _write(brain, 'setKv', HARVEST_QUARANTINE_KV, JSON.stringify({
    version: 1,
    updated_at: new Date().toISOString(),
    entries: Object.fromEntries(sorted),
  }));
  return true;
}

function _harvestFileSignature(stat) {
  return `${Number(stat?.size) || 0}:${Math.round(Number(stat?.mtimeMs) || 0)}`;
}

function _harvestFileKey(source, filePath) {
  return createHash('sha256')
    .update(`${String(source || 'unknown')}:${String(filePath || '')}`)
    .digest('hex')
    .slice(0, 24);
}

function createHarvestContext(source, brain, options = {}) {
  const enabled = Boolean(brain && typeof brain.getKv === 'function' && typeof brain.setKv === 'function');
  return {
    source,
    brain: enabled ? brain : null,
    startedMs: Date.now(),
    nowMs: Date.now(),
    quarantine: enabled ? _readHarvestQuarantine(brain) : {},
    dirty: false,
    maxFileBytes: Number.isFinite(Number(options.maxFileBytes)) ? Number(options.maxFileBytes) : maxHarvestFileBytes(),
    maxSourceBytes: Number.isFinite(Number(options.maxSourceBytes)) ? Number(options.maxSourceBytes) : maxHarvestSourceBytes(),
    maxFiles: Number.isFinite(Number(options.maxFiles)) ? Number(options.maxFiles) : maxHarvestFilesPerSource(),
    sourceBudgetMs: Number.isFinite(Number(options.sourceBudgetMs)) ? Number(options.sourceBudgetMs) : harvestSourceBudgetMs(),
    quarantineMs: Number.isFinite(Number(options.quarantineMs)) ? Number(options.quarantineMs) : harvestQuarantineMs(),
    stats: {
      files_considered: 0,
      files_parsed: 0,
      bytes_parsed: 0,
      skipped_quarantined: 0,
      skipped_too_large: 0,
      skipped_budget: 0,
      quarantined: 0,
      oversized_lines: 0,
      malformed_lines: 0,
      budget_stopped: false,
      budget_reason: '',
    },
  };
}

function _compactHarvestStats(stats) {
  if (!stats) return null;
  const compact = {};
  for (const [key, value] of Object.entries(stats)) {
    if (value === 0 || value === false || value === '') continue;
    compact[key] = value;
  }
  return Object.keys(compact).length ? compact : null;
}

function shouldStopHarvestSource(ctx) {
  if (!ctx) return false;
  if (ctx.stats.files_parsed >= ctx.maxFiles) {
    ctx.stats.budget_stopped = true;
    ctx.stats.budget_reason = 'max_files';
    return true;
  }
  if (ctx.stats.bytes_parsed >= ctx.maxSourceBytes) {
    ctx.stats.budget_stopped = true;
    ctx.stats.budget_reason = 'max_source_bytes';
    return true;
  }
  if (Date.now() - ctx.startedMs >= ctx.sourceBudgetMs) {
    ctx.stats.budget_stopped = true;
    ctx.stats.budget_reason = 'source_time_budget';
    return true;
  }
  return false;
}

function _removeStaleHarvestQuarantine(ctx, key) {
  if (!ctx?.quarantine?.[key]) return;
  delete ctx.quarantine[key];
  ctx.dirty = true;
}

function quarantineHarvestFile(ctx, filePath, stat, reason, details = {}) {
  if (!ctx?.brain) return false;
  const key = _harvestFileKey(ctx.source, filePath);
  const now = new Date();
  ctx.quarantine[key] = {
    source: ctx.source,
    basename: path.basename(filePath || ''),
    signature: _harvestFileSignature(stat),
    size: Number(stat?.size) || 0,
    mtime_ms: Math.round(Number(stat?.mtimeMs) || 0),
    reason: String(reason || 'unknown').slice(0, 80),
    skipped_at: now.toISOString(),
    until: new Date(now.getTime() + ctx.quarantineMs).toISOString(),
    ...details,
  };
  ctx.stats.quarantined += 1;
  ctx.dirty = true;
  return true;
}

function shouldSkipHarvestFile(ctx, filePath, stat) {
  if (!ctx) return false;
  ctx.stats.files_considered += 1;
  const key = _harvestFileKey(ctx.source, filePath);
  const entry = ctx.quarantine?.[key];
  const signature = _harvestFileSignature(stat);
  const nowMs = Date.now();
  if (entry) {
    const untilMs = Date.parse(entry.until || '');
    if (entry.signature === signature && Number.isFinite(untilMs) && untilMs > nowMs) {
      ctx.stats.skipped_quarantined += 1;
      return true;
    }
    _removeStaleHarvestQuarantine(ctx, key);
  }
  if (Number(stat?.size) > ctx.maxFileBytes) {
    ctx.stats.skipped_too_large += 1;
    quarantineHarvestFile(ctx, filePath, stat, 'file_too_large', { max_file_bytes: ctx.maxFileBytes });
    return true;
  }
  if (ctx.stats.files_parsed > 0 && ctx.stats.bytes_parsed + Number(stat?.size || 0) > ctx.maxSourceBytes) {
    ctx.stats.skipped_budget += 1;
    ctx.stats.budget_stopped = true;
    ctx.stats.budget_reason = 'max_source_bytes';
    return true;
  }
  ctx.stats.files_parsed += 1;
  ctx.stats.bytes_parsed += Number(stat?.size) || 0;
  return false;
}

function recordHarvestFileDiagnostics(ctx, filePath, stat, diagnostics = {}) {
  if (!ctx) return;
  const oversized = Number(diagnostics.skippedOversize) || 0;
  const malformed = Number(diagnostics.skippedMalformed) || 0;
  ctx.stats.oversized_lines += oversized;
  ctx.stats.malformed_lines += malformed;
  if (oversized > 0) {
    quarantineHarvestFile(ctx, filePath, stat, 'oversized_jsonl_line', {
      skipped_oversized: oversized,
      skipped_malformed: malformed,
    });
  } else if (malformed >= 100 && malformed > Math.max(10, (Number(diagnostics.lineNo) || 0) / 2)) {
    quarantineHarvestFile(ctx, filePath, stat, 'malformed_jsonl_file', {
      skipped_malformed: malformed,
    });
  }
}

function recordHarvestFileError(ctx, filePath, stat, err) {
  if (!ctx) return;
  const reason = isStringTooLongError(err) ? 'string_too_large' : 'parse_error';
  quarantineHarvestFile(ctx, filePath, stat, reason, {
    error_code: String(err?.code || err?.name || '').slice(0, 80),
  });
}

async function finishHarvestSamples(samples, ctx) {
  if (ctx?.dirty) {
    try { await _writeHarvestQuarantine(ctx.brain, ctx.quarantine); }
    catch (err) { console.warn(`[harvester] Failed to persist harvest quarantine: ${err.message}`); }
  }
  const compactStats = _compactHarvestStats(ctx?.stats);
  if (compactStats && Array.isArray(samples)) {
    Object.defineProperty(samples, 'harvestStats', {
      value: compactStats,
      enumerable: false,
      configurable: true,
    });
  }
  return samples;
}

function truncateHarvestText(value, maxChars = maxHarvestTextChars()) {
  const text = String(value || '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated ${text.length - maxChars} chars by Memda harvester]`;
}

async function measureHarvestSource(name, fn) {
  const started = Date.now();
  try {
    const result = await fn();
    const durationMs = Date.now() - started;
    const count = Array.isArray(result)
      ? result.length
      : (Array.isArray(result?.samples) ? result.samples.length : Number(result?.length || 0));
    const meta = { count };
    if (result && result.harvestStats) meta.stats = result.harvestStats;
    runtimeHealth.recordOperation(`harvest.source.${name}`, durationMs, { ok: true, meta });
    if (perfLogsEnabled() && durationMs >= HARVEST_SOURCE_LOG_THRESHOLD_MS) {
      const stats = result?.harvestStats ? ` stats=${JSON.stringify(result.harvestStats)}` : '';
      console.log(`[harvester-perf] source=${name} durationMs=${durationMs} count=${count}${stats}`);
    }
    return result;
  } catch (error) {
    const durationMs = Date.now() - started;
    runtimeHealth.recordOperation(`harvest.source.${name}`, durationMs, { ok: false, error, meta: {} });
    if (perfLogsEnabled()) {
      console.warn(`[harvester-perf] source=${name} failed durationMs=${durationMs} error=${error && (error.code || error.name || error.message)}`);
    }
    throw error;
  }
}

const jsonlSkipLogCache = new Map();

function isStringTooLongError(err) {
  return /Cannot create a string longer/i.test(String(err && err.message || ''));
}

function _shouldLogJsonlSkip(filePath, kind, count) {
  let statKey = 'unknown';
  try {
    const st = fs.statSync(filePath);
    statKey = `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch { /* expected: the stat only builds a size:mtime fingerprint used to de-duplicate the
    skip warning for an unchanged file; statSync throws ENOENT when the transcript was rotated
    away between the read and this log call. `statKey` keeps its 'unknown' default, which makes
    the cache key less specific — at worst the same warning is printed again. */ }
  const key = `${kind}:${filePath}:${statKey}:${count}`;
  const cacheKey = `${kind}:${filePath}`;
  if (jsonlSkipLogCache.get(cacheKey) === key) return false;
  jsonlSkipLogCache.set(cacheKey, key);
  if (jsonlSkipLogCache.size > 500) {
    const first = jsonlSkipLogCache.keys().next().value;
    if (first) jsonlSkipLogCache.delete(first);
  }
  return true;
}

async function forEachJsonlObject(filePath, onObject, options = {}) {
  const maxLineChars = Number.isFinite(options.maxLineChars) ? options.maxLineChars : maxJsonlLineChars();
  const yieldEvery = Number.isFinite(options.yieldEvery) ? options.yieldEvery : 1000;
  let skippedOversize = 0;
  let skippedMalformed = 0;
  let lineNo = 0;
  const stream = transcriptSource.createTranscriptReadStream(filePath, { highWaterMark: 256 * 1024 }).setEncoding('utf8');

  let buffer = '';
  let bufferedLen = 0;
  let skippingOversize = false;

  const processLine = async (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    let parsed;
    if (!line.trim()) return;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      if (isStringTooLongError(err)) {
        skippedOversize++;
        return;
      }
      skippedMalformed++;
      return;
    }
    await onObject(parsed, { lineNo, filePath });
  };

  try {
    for await (const chunk of stream) {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) !== 10) continue; // \n
        const segment = chunk.slice(start, i);
        lineNo++;
        if (skippingOversize) {
          skippingOversize = false;
          buffer = '';
          bufferedLen = 0;
        } else if (bufferedLen + segment.length > maxLineChars) {
          skippedOversize++;
          buffer = '';
          bufferedLen = 0;
        } else {
          try {
            await processLine(buffer + segment);
          } catch (err) {
            if (!isStringTooLongError(err)) throw err;
            skippedOversize++;
          }
          buffer = '';
          bufferedLen = 0;
        }
        start = i + 1;
        if (yieldEvery > 0 && lineNo % yieldEvery === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      const tail = chunk.slice(start);
      if (skippingOversize) {
        continue;
      }
      if (bufferedLen + tail.length > maxLineChars) {
        skippedOversize++;
        skippingOversize = true;
        buffer = '';
        bufferedLen = 0;
      } else if (tail.length > 0) {
        buffer += tail;
        bufferedLen += tail.length;
      }
    }
  } catch (err) {
    if (!isStringTooLongError(err)) throw err;
    skippedOversize++;
    buffer = '';
    bufferedLen = 0;
  }

  if (!skippingOversize && buffer.length > 0) {
    lineNo++;
    try {
      await processLine(buffer);
    } catch (err) {
      if (!isStringTooLongError(err)) throw err;
      skippedOversize++;
    }
    if (yieldEvery > 0 && lineNo % yieldEvery === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  if (skippedOversize > 0 && _shouldLogJsonlSkip(filePath, 'oversized', skippedOversize)) {
    console.warn(`[harvester] Skipped ${skippedOversize} oversized JSONL line(s) in ${filePath}`);
  }
  if (skippedMalformed > 0 && _shouldLogJsonlSkip(filePath, 'malformed', skippedMalformed)) {
    console.warn(`[harvester] Skipped ${skippedMalformed} malformed JSONL line(s) in ${filePath}`);
  }
  return { lineNo, skippedOversize, skippedMalformed };
}

function normalizeCodexMessageEvent(event) {
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : null;
  const item = payload?.item || payload || event?.item || event;
  const role = event?.role || item?.role || payload?.role || null;
  if (role !== 'user' && role !== 'assistant') return null;
  if (event?.type && event.type !== 'response_item' && event.type !== 'message') return null;
  if (item?.type && item.type !== 'message') return null;
  return {
    ...event,
    ...item,
    role,
    timestamp: event.timestamp || payload?.timestamp || item.timestamp,
    model: event.model || payload?.model || item.model,
  };
}

function _extractTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  const textParts = [];
  let remaining = maxHarvestTextChars();
  let totalTextChars = 0;
  for (const block of content) {
    if (block.type !== 'text' && block.type !== 'input_text' && block.type !== 'output_text') continue;
    const text = String(block.text || '');
    totalTextChars += text.length;
    if (remaining <= 0) continue;
    textParts.push(text.slice(0, remaining));
    remaining -= Math.min(remaining, text.length);
  }
  let text = textParts.join('\n');
  if (totalTextChars > text.length) {
    text = `${text}\n[truncated ${totalTextChars - text.length} chars by Memda harvester]`;
  } else {
    text = truncateHarvestText(text);
  }
  return text;
}

function extractContent(msg) {
  if (typeof msg.content === 'string') return truncateHarvestText(msg.content);
  if (Array.isArray(msg.content)) {
    // Count user-attached non-text blocks (images, documents) so the
    // replay path can warn the agent that input was incomplete. Without
    // this marker, an agent replaying a multimodal session sees only
    // the text portion of the user's prompt and goes off-target — a
    // replay can burn on this (a user attached an image showing a UI
    // bug, but the replay saw only the text portion of the prompt and
    // edited the wrong file). tool_use/tool_result are assistant
    // turn artifacts, not user attachments — don't count them.
    const imageCount = msg.content.filter(b => b.type === 'image').length;
    const docCount = msg.content.filter(b => b.type === 'document').length;
    let text = _extractTextBlocks(msg.content);
    if (imageCount > 0 || docCount > 0) {
      const parts = [];
      if (imageCount > 0) parts.push(`${imageCount} image${imageCount > 1 ? 's' : ''}`);
      if (docCount > 0) parts.push(`${docCount} document${docCount > 1 ? 's' : ''}`);
      const verb = (imageCount + docCount) > 1 ? 'are' : 'is';
      text = truncateHarvestText(`[NOTE: User originally attached ${parts.join(' + ')} that ${verb} NOT visible in this replay. The text below may reference visual content you cannot see (e.g. "this button", "the screenshot shows"). Make BEST-EFFORT PROGRESS on the textual prompt — investigate the codebase, find the most likely intent, and make a concrete change. State your assumption explicitly in the final summary. Do NOT freeze or refuse to edit; producing a wrong edit is more useful for review than no edit at all.]\n\n${text}`);
    }
    return text;
  }
  if (msg.message?.content) return extractContent(msg.message);
  if (msg.item?.content) {
    if (Array.isArray(msg.item.content)) {
      return _extractTextBlocks(msg.item.content);
    }
  }
  return '';
}

function extractToolCalls(msg) {
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter(b => b.type === 'tool_use')
      .map(b => ({ name: b.name, input: b.input }));
  }
  return [];
}

function isToolUseOnly(content) {
  if (typeof content !== 'string') return false;
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed.every(b => b.type === 'tool_use');
  } catch { /* expected: this predicate asks "is this message body a JSON array of tool_use
    blocks?" — JSON.parse throwing IS the negative answer for ordinary assistant prose. The
    `return false` below is that answer, and the message is then harvested as normal text. */ }
  return false;
}

// --- Coding Agent Session Harvesting ---

function scoreCodingSession(session) {
  let score = 0;
  const toolCalls = session.tool_calls || [];
  if (toolCalls.length > 3) score += 0.2;
  if (session.git_committed) score += 0.3;
  if ((session.turns || 0) > 5) score += 0.1;
  // Check for review phase: tool calls that include grep/read after edit/write suggest review
  const toolNames = toolCalls.map(t => typeof t === 'string' ? t : t.name || '');
  const lastEditIdx = Math.max(
    toolNames.lastIndexOf('edit_file'),
    toolNames.lastIndexOf('write_file'),
  );
  const hasReviewAfterEdit = lastEditIdx >= 0 && toolNames.slice(lastEditIdx + 1).some(
    n => /read_file|grep|test|npm/.test(n)
  );
  if (hasReviewAfterEdit) score += 0.1;
  if ((session.files_modified || []).length > 1) score += 0.1;
  if (!session.user_corrected) score += 0.2;
  return Math.min(score, 1);
}

async function harvestCodingAgentSessions(since, options = {}) {
  const dataDir = options.dataDir
    || strFlag('MEMDA_DATA_DIR', '')
    || path.join(options.homeDir || homeDir(), '.memda', 'data');
  const logDir = path.join(dataDir, 'coding-logs');
  if (!fs.existsSync(logDir)) return [];

  const sessions = [];
  const harvestCtx = options.context || createHarvestContext('coding-agent', options.brain, options);
  let files;
  try {
    files = fs.readdirSync(logDir).filter(f => f.endsWith('.jsonl'));
  } catch { return []; }

  for (const file of files) {
    if (shouldStopHarvestSource(harvestCtx)) break;
    const filePath = path.join(logDir, file);
    const stat = fs.statSync(filePath);
    if (since && stat.mtime < new Date(since)) continue;
    if (shouldSkipHarvestFile(harvestCtx, filePath, stat)) continue;

    try {
      const turns = [];
      const diagnostics = await forEachJsonlObject(filePath, (turn) => {
        if (turn && typeof turn === 'object') turns.push(turn);
      });
      recordHarvestFileDiagnostics(harvestCtx, filePath, stat, diagnostics);

      if (turns.length === 0) continue;

      // First turn content is the initial prompt
      const firstTurn = turns[0];
      const prompt = firstTurn.content || '';
      if (!prompt || prompt.length < 20) continue;

      // Collect all tool calls across turns
      const allToolCalls = [];
      const filesModified = new Set();
      let hasUserCorrection = false;

      for (const t of turns) {
        const tcs = t.toolCalls || [];
        for (const tc of tcs) {
          allToolCalls.push(tc);
          // Track files modified by write/edit tools
          const name = tc.name || '';
          const input = tc.input || {};
          if (/edit_file|write_file|write_to_file/.test(name)) {
            const fp = input.path || input.file_path || input.filePath || '';
            if (fp) filesModified.add(fp);
          }
        }
      }

      // Check for git commits in the tool calls
      const gitCommitted = allToolCalls.some(tc => {
        const name = tc.name || '';
        const input = tc.input || {};
        const cmd = typeof input === 'string' ? input : input.command || '';
        return name === 'run_shell' && /git\s+commit/.test(cmd);
      });

      // Extract git diff if available
      let gitDiff = null;
      const diffCall = allToolCalls.find(tc => {
        const name = tc.name || '';
        const input = tc.input || {};
        const cmd = typeof input === 'string' ? input : input.command || '';
        return name === 'run_shell' && /git\s+diff/.test(cmd);
      });
      if (diffCall && diffCall.output) gitDiff = diffCall.output;

      const sessionId = path.basename(file, '.jsonl');
      const id = contentHash('coding-agent', `${sessionId}:${prompt}`);

      const session = {
        id,
        session_id: sessionId,
        prompt,
        tool_calls: allToolCalls,
        turns: turns.length,
        files_modified: [...filesModified],
        git_committed: gitCommitted,
        git_diff: gitDiff,
        user_corrected: hasUserCorrection,
        created_at: stat.mtime.toISOString(),
      };

      session.significance_score = scoreCodingSession(session);
      sessions.push(session);
    } catch (err) {
      recordHarvestFileError(harvestCtx, filePath, stat, err);
      console.error(`[harvester] Error parsing coding log ${file}:`, err.message);
    }
  }

  return finishHarvestSamples(sessions, harvestCtx);
}

// --- Main Orchestrator ---

async function runHarvest({ incremental = true, brain, dataDir, sourceOptions = {} } = {}) {
  if (!brain) throw new Error('brain is required');
  if (!dataDir) {
    // MEMDA_DATA_DIR first (memda's own override, honoured the same way at the
    // other two sites in this module), then the canonical resolver for the
    // HOME-based default.
    dataDir = strFlag('MEMDA_DATA_DIR', '') || getDataDir();
  }

  const outputDir = path.join(dataDir, 'training', 'harvested');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  const allSamples = [];
  const stats = { total: 0, bySource: {}, byTaskType: {} };

  // Determine "since" for incremental harvesting
  const getSince = (source) => {
    if (!incremental) return null;
    const state = brain.getHarvestState(source);
    return state?.last_processed_at || null;
  };

  // Harvest from each source
  const claudeSamples = await measureHarvestSource('claude-code', () => harvestClaudeCodeSessions(
    getSince('claude-code'),
    { brain, ...(sourceOptions.claudeCode || {}) }
  ));
  const claudeDesktopSamples = await measureHarvestSource('claude-desktop', () => harvestClaudeDesktopSessions(
    getSince('claude-desktop'),
    sourceOptions.claudeDesktop || {}
  ));
  const codexSamples = await measureHarvestSource('codex', () => harvestCodexSessions(
    getSince('codex'),
    { brain, ...(sourceOptions.codex || {}) }
  ));
  const chatSamples = await measureHarvestSource('memda-chat', () => harvestMemdaChat(brain, getSince('memda-chat')));
  const ctmState = incremental ? brain.getHarvestState('ctm-sessions') : null;
  const ctmHarvest = await measureHarvestSource('ctm-sessions', () => harvestCtmSessions(
    ctmState,
    dataDir,
    sourceOptions.ctm || {}
  ));
  const ctmSamples = ctmHarvest.samples;

  // Harvest coding agent sessions and store in brain
  const codingAgentSessions = await measureHarvestSource('coding-agent', () => harvestCodingAgentSessions(
    getSince('coding-agent'),
    { brain, ...(sourceOptions.codingAgent || {}) }
  ));
  for (const session of codingAgentSessions) {
    try {
      const { classifyCodingType } = require('./benchmark-generator');
      session.classified_type = classifyCodingType(session);
    } catch { /* expected: the lazy require throws MODULE_NOT_FOUND when eval/benchmark-generator.js
      is not present (harvesting runs in installs that ship without the eval generator) and
      TypeError if classifyCodingType is not exported. `session.classified_type` is then left
      unset, and the insertCodingSession call on the next line still stores the session — the
      classification is a label used later by session-miner, not a precondition for storage. */ }
    if (typeof brain.insertCodingSession === 'function') await _write(brain, 'insertCodingSession', session);
  }

  allSamples.push(...claudeSamples, ...claudeDesktopSamples, ...codexSamples, ...chatSamples, ...ctmSamples);

  // Preserve every exact source identity when identical content collapses into
  // one training sample. Any contributing prompt must be able to purge it.
  const dedupedSamples = dedupeSamplesById(allSamples);

  // Build stats
  for (const s of dedupedSamples) {
    stats.bySource[s.source] = (stats.bySource[s.source] || 0) + 1;
    stats.byTaskType[s.task_type] = (stats.byTaskType[s.task_type] || 0) + 1;
  }
  stats.total = dedupedSamples.length;

  // Write to output file (EAGAIN-safe — data dir may be on Dropbox)
  if (dedupedSamples.length > 0) {
    const today = new Date().toISOString().slice(0, 10);
    const outputPath = path.join(outputDir, `${today}.jsonl`);
    const jsonl = dedupedSamples.map(s => JSON.stringify(s)).join('\n') + '\n';
    try {
      fs.appendFileSync(outputPath, jsonl);
    } catch (writeErr) {
      console.error(`[harvester] Write failed (${writeErr.code || writeErr.message}), skipping persist`);
    }
  }

  // Update harvest state for each source (EAGAIN-safe)
  const now = new Date().toISOString();
  try {
    if (claudeSamples.length > 0) {
      await _write(brain, 'updateHarvestState', 'claude-code', { lastProcessedAt: now, totalHarvested: claudeSamples.length });
    }
    if (claudeDesktopSamples.length > 0) {
      await _write(brain, 'updateHarvestState', 'claude-desktop', { lastProcessedAt: now, totalHarvested: claudeDesktopSamples.length });
    }
    if (codexSamples.length > 0) {
      await _write(brain, 'updateHarvestState', 'codex', { lastProcessedAt: now, totalHarvested: codexSamples.length });
    }
    if (chatSamples.length > 0) {
      await _write(brain, 'updateHarvestState', 'memda-chat', { lastProcessedAt: now, totalHarvested: chatSamples.length });
    }
    if (ctmHarvest.succeeded && ctmHarvest.nextCursor) {
      await _write(brain, 'updateHarvestState', 'ctm-sessions', {
        lastProcessedAt: ctmHarvest.nextCursor.executedAt,
        lastSessionId: encodeCtmPairCursor(ctmHarvest.nextCursor),
        totalHarvested: ctmSamples.length,
      });
    }
    if (codingAgentSessions.length > 0) {
      await _write(brain, 'updateHarvestState', 'coding-agent', { lastProcessedAt: now, totalHarvested: codingAgentSessions.length });
    }
  } catch (stateErr) {
    console.error(`[harvester] State update failed (${stateErr.code || stateErr.message}), will retry next cycle`);
  }

  return { samples: dedupedSamples, stats, codingAgentSessions: codingAgentSessions.length };
}

module.exports = {
  classifyTaskType,
  contentHash,
  decodeCtmPairCursor,
  encodeCtmPairCursor,
  harvestClaudeCodeSessions,
  harvestClaudeDesktopSessions,
  harvestCodexSessions,
  harvestCtmSessions,
  harvestMemdaChat,
  harvestCodingAgentSessions,
  scoreCodingSession,
  correlateGitOutcomes,
  findCommitsInWindow,
  getCommitDiff,
  runHarvest,
  // Helpers (exported for testing)
  extractContent,
  extractToolCalls,
  isToolUseOnly,
  findJsonlFiles,
  maxJsonlLineChars,
  maxHarvestTextChars,
};
