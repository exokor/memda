'use strict';

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { tolerantSpellings } = require('@memda/shared/brand-family');

const registeredSchedulers = new WeakMap();
const stoppingSchedulers = new WeakMap();
const CODING_JOURNAL_OUTCOME_BATCH_SIZE = 250;
const CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS = 5000;

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

function listText(values) {
  return (Array.isArray(values) ? values : []).map((value) => {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    const status = value.pass === true ? 'PASS ' : value.pass === false ? 'FAIL ' : '';
    return `${status}${value.command || value.summary || value.content || value.title || value.name || ''}`.trim();
  }).filter(Boolean).join('; ') || 'none';
}

function boundedFieldText(value, maxBytes) {
  const text = String(value ?? '');
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  const encodedBytes = (candidate) => Buffer.byteLength(JSON.stringify(candidate));
  if (!limit || encodedBytes(text) <= limit) return text;
  const suffix = ' [truncated]';
  if (encodedBytes(suffix) >= limit) return suffix.slice(0, limit);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = text.slice(0, mid);
    if (encodedBytes(candidate + suffix) <= limit) low = mid;
    else high = mid - 1;
  }
  let prefix = text.slice(0, low);
  if (/\p{Surrogate}$/u.test(prefix)) prefix = prefix.slice(0, -1);
  return `${prefix}${suffix}`;
}

function analysisFingerprint(session, journal) {
  if (!journal) return String(session.modifiedAt || '');
  const metadata = parseMetadata(journal.metadata);
  const digest = crypto.createHash('sha256').update(JSON.stringify({
    id: String(journal.id || ''),
    sourceId: String(journal.source_id || ''),
    timestamp: String(journal.timestamp || ''),
    content: String(journal.content || ''),
    metadata: metadataFingerprintValue(journal.metadata),
    status: String(journal.status || journal.extraction_status || metadata.terminalStatus || ''),
    archivedAt: String(journal.archived_at || ''),
    consolidatedAt: String(journal.consolidated_at || ''),
  })).digest('hex');
  return `${session.modifiedAt || ''}|journal:${digest}`;
}

function metadataFingerprintValue(value) {
  if (value && typeof value === 'object') return stableObject(value);
  try { return stableObject(JSON.parse(String(value || '{}'))); }
  catch { return String(value || ''); }
}

function stableObject(value) {
  if (Array.isArray(value)) return value.map(stableObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableObject(value[key])]));
}

function buildOutcomeAwareAnalysisInput(session, journal, options = {}) {
  const metadata = parseMetadata(journal?.metadata);
  const fieldBudgets = options.fieldBudgets && typeof options.fieldBudgets === 'object'
    ? options.fieldBudgets
    : null;
  const bounded = (name, value) => fieldBudgets
    ? boundedFieldText(value, fieldBudgets[name])
    : value;
  const lines = [
    `ID: ${session.sessionId}`,
    `Project: ${session.project || ''}`,
    `Branch: ${session.gitBranch || '-'}`,
    `First message: ${session.firstMessage || '(none)'}`,
    `Messages: ${session.userMsgCount || 0}`,
    `Modified: ${session.modifiedAt || ''}`,
  ];
  if (journal) {
    lines.push(
      `Outcome: ${bounded('outcome', metadata.terminalStatus || 'unknown')}`,
      `Request: ${bounded('request', metadata.request || session.firstMessage || '(none)')}`,
      `Changed files: ${bounded('changedFiles', listText(metadata.changedFiles))}`,
      `Tests: ${bounded('testEvidence', listText(metadata.testEvidence))}`,
      `Commits: ${bounded('commits', listText(metadata.commits))}`,
      `Blockers: ${bounded('blockers', listText(metadata.blockers))}`,
      `Next steps: ${bounded('nextSteps', listText(metadata.nextSteps))}`,
    );
  }
  return lines.join('\n');
}

function selectRecentlyIdleSessions(sessions, options = {}) {
  if (options.isUnderLoad) return [];
  const now = Number(options.now) || Date.now();
  const idleAfterMs = Math.max(0, Number(options.idleAfterMs) || 2 * 60_000);
  const maxAgeMs = Math.max(idleAfterMs, Number(options.maxAgeMs) || 7 * 24 * 60 * 60_000);
  const limit = Math.max(1, Number(options.limit) || 25);
  const fingerprints = options.analyzedFingerprints || new Map();
  const activeSessionIds = options.activeSessionIds instanceof Set
    ? options.activeSessionIds
    : new Set(options.activeSessionIds || []);
  return (Array.isArray(sessions) ? sessions : []).filter((session) => {
    const modified = Date.parse(session.modifiedAt || '');
    const age = now - modified;
    return Number.isFinite(modified)
      && age >= idleAfterMs
      && age <= maxAgeMs
      && !activeSessionIds.has(String(session.sessionId || ''))
      && fingerprints.get(session.sessionId) !== session.analysisFingerprint;
  }).sort((a, b) => Date.parse(b.modifiedAt || '') - Date.parse(a.modifiedAt || '')).slice(0, limit);
}

function collectActiveSessionIds(sessions, isActive = (session) => !!(
  session?.ptyProcess
  && !session?._restoreDeferred
  && !session?._exited
  && !session?._closing
  && session?.status !== 'exited'
  && session?.status !== 'closed'
)) {
  const ids = new Set();
  for (const session of sessions || []) {
    if (!session || !isActive(session)) continue;
    const candidates = [
      session.id,
      session.sessionId,
      session.agentSessionId,
      session.chatSessionId,
      session._claudeSessionId,
      session._providerResumeId,
      ...(Array.isArray(session.agentSessionIds) ? session.agentSessionIds : []),
    ];
    for (const candidate of candidates) {
      const id = String(candidate || '').trim();
      if (id) ids.add(id);
    }
  }
  return ids;
}

function decideRecentlyIdleAnalysisAdmission({
  analysisRunning = false,
  restoreStorm = false,
  loadPressure = {},
  lastUserInteractiveInputAt = 0,
  now = Date.now(),
  quietWindowMs = 2_000,
  hostPressureThreshold = 0.7,
} = {}) {
  if (analysisRunning) return { allowed: false, reason: 'analysis-running' };
  if (restoreStorm) return { allowed: false, reason: 'restore-storm' };
  if (loadPressure?.pauseBatch === true) return { allowed: false, reason: 'batch-paused' };
  if (loadPressure?.shedding === true
    || Number(loadPressure?.hostPressure) >= Math.max(0, Number(hostPressureThreshold) || 0.7)) {
    return { allowed: false, reason: 'host-pressure' };
  }
  const inputAt = Math.max(0, Number(lastUserInteractiveInputAt) || 0);
  const quietForMs = Number(now) - inputAt;
  if (inputAt > 0 && quietForMs < Math.max(0, Number(quietWindowMs) || 0)) {
    return { allowed: false, reason: 'active-input' };
  }
  return { allowed: true, reason: 'ready' };
}

function createRecentlyIdleAnalysisScheduler({
  run,
  isUnderLoad = () => false,
  getAdmission = null,
  intervalMs = 15 * 60_000,
  retryMinMs = 500,
  retryMaxMs = 1_500,
  random = Math.random,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  onError = (error) => console.error('[session-analysis] scheduler tick failed:', error),
} = {}) {
  let stopped = false;
  let activeTick = null;
  let timer = null;
  let retryTimer = null;

  function clearRetry() {
    if (retryTimer !== null) clearTimeoutFn(retryTimer);
    retryTimer = null;
  }

  function scheduleActiveInputRetry() {
    if (stopped || retryTimer !== null) return;
    const minDelay = Math.max(0, Number(retryMinMs) || 0);
    const maxDelay = Math.max(minDelay, Number(retryMaxMs) || minDelay);
    const jitter = Math.max(0, Math.min(1, Number(random()) || 0));
    const delay = minDelay + Math.floor((maxDelay - minDelay) * jitter);
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      tick().catch(onError);
    }, delay);
    retryTimer?.unref?.();
  }

  function tick() {
    if (stopped) return Promise.resolve({ ran: false, reason: 'stopped' });
    if (activeTick) return Promise.resolve({ ran: false, reason: 'already_running' });
    const pending = (async () => {
      let admission;
      if (typeof getAdmission === 'function') admission = await getAdmission();
      else if (await isUnderLoad()) admission = { allowed: false, reason: 'under_load' };
      else admission = { allowed: true, reason: 'ready' };
      if (admission?.allowed !== true) {
        const reason = admission?.allowed === false
          ? String(admission.reason || 'not-admitted')
          : 'invalid-admission';
        if (reason === 'active-input') scheduleActiveInputRetry();
        else clearRetry();
        return { ran: false, reason };
      }
      if (stopped) return { ran: false, reason: 'stopped' };
      clearRetry();
      await run();
      return { ran: true };
    })();
    activeTick = pending;
    const clearActive = () => { if (activeTick === pending) activeTick = null; };
    pending.then(clearActive, clearActive);
    return pending;
  }
  return {
    tick,
    start() {
      if (stopped) return null;
      if (timer !== null) return timer;
      timer = setIntervalFn(() => { tick().catch(onError); }, intervalMs);
      timer?.unref?.();
      return timer;
    },
    stop() {
      stopped = true;
      if (timer !== null) clearIntervalFn(timer);
      timer = null;
      clearRetry();
      return activeTick || Promise.resolve({ ran: false, reason: 'stopped' });
    },
  };
}

function registerRecentlyIdleAnalysisScheduler(scheduler, env = process.env) {
  if (!scheduler || env.CTM_DISABLE_IDLE_SESSION_ANALYSIS === '1') return null;
  if (registeredSchedulers.has(scheduler)) return registeredSchedulers.get(scheduler);
  const timer = scheduler.start();
  registeredSchedulers.set(scheduler, timer);
  return timer;
}

function stopRecentlyIdleAnalysisScheduler(scheduler) {
  if (!scheduler) return Promise.resolve(false);
  if (stoppingSchedulers.has(scheduler)) return stoppingSchedulers.get(scheduler);
  registeredSchedulers.delete(scheduler);
  let activeTick;
  try {
    activeTick = scheduler.stop();
  } catch (error) {
    activeTick = Promise.reject(error);
  }
  const stopping = Promise.resolve(activeTick).then(() => true);
  stoppingSchedulers.set(scheduler, stopping);
  return stopping;
}

async function quiesceRecentlyIdleAnalysisScheduler(scheduler, { timeoutMs = 5000 } = {}) {
  const cap = Math.max(1, Number(timeoutMs) || 5000);
  let timer = null;
  const stopped = stopRecentlyIdleAnalysisScheduler(scheduler)
    .then(
      () => ({ quiesced: true, timedOut: false }),
      (error) => ({ quiesced: true, timedOut: false, error: error?.message || String(error) }),
    );
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ quiesced: false, timedOut: true }), cap);
  });
  try {
    return await Promise.race([stopped, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function defaultBrainDbPath(env = process.env) {
  return path.join(env.MEMDA_DATA_DIR || path.join(env.HOME || os.homedir(), '.memda', 'data'), 'memda-brain.db');
}

function loadCodingJournalOutcomes(sessionIds, options = {}) {
  const ids = [...new Set((sessionIds || []).map(String).filter(Boolean))]
    .slice(0, CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS);
  if (!ids.length) return new Map();
  const dbPath = options.dbPath || defaultBrainDbPath(options.env);
  const Database = options.Database || require('better-sqlite3');
  const db = options.db || new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    db.pragma('busy_timeout = 250');
    const outcomes = new Map();
    for (let offset = 0; offset < ids.length; offset += CODING_JOURNAL_OUTCOME_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + CODING_JOURNAL_OUTCOME_BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(', ');
      // The source list is BUILT at call time from the family reader, never spelt as a second
      // SQL literal list. Both source expressions below move together — `source = '<own>'` is
      // strictly narrower than the IN list, so converting only one would leave the peer family's
      // spelling invisible. The index predicate no longer names `source`, and the implication check
      // is textual, so a bound list is the only form that both stays a `SEARCH ... (subject=?)` and
      // admits the peer spelling.
      const codingSpellings = tolerantSpellings('memda-coding');
      const journalSpellings = [...new Set([
        ...codingSpellings, ...tolerantSpellings('memda-diary'),
      ])];
      const codingPlaceholders = codingSpellings.map(() => '?').join(', ');
      const journalPlaceholders = journalSpellings.map(() => '?').join(', ');
      const rows = db.prepare(`
        WITH eligible AS (
          SELECT id, source_id, subject, metadata, content, timestamp,
                 archived_at, consolidated_at, extraction_status
            FROM memories INDEXED BY idx_memories_session_summary
           WHERE archived_at IS NULL
             AND source IN (${journalPlaceholders})
             AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary')
             AND source IN (${codingPlaceholders})
             AND memory_type = 'coding_journal'
             AND subject IN (${placeholders})
             AND json_valid(COALESCE(metadata, '{}'))
             AND COALESCE(json_extract(metadata, '$.provenance'), '') != 'tool'
             AND COALESCE(json_extract(metadata, '$.superseded_by'), '') = ''
        ), ranked AS (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY subject ORDER BY timestamp DESC, id DESC) AS subject_rank
            FROM eligible
        )
        SELECT id, source_id, subject, metadata, content, timestamp,
               archived_at, consolidated_at, extraction_status
          FROM ranked
         WHERE subject_rank = 1
      `).all(...journalSpellings, ...codingSpellings, ...batch);
      for (const row of rows) {
        if (!outcomes.has(row.subject)) outcomes.set(row.subject, row);
      }
    }
    return outcomes;
  } finally {
    if (!options.db) db.close();
  }
}

async function loadCodingJournalOutcomesInBatches(sessionIds, options = {}) {
  const ids = [...new Set((sessionIds || []).map(String).filter(Boolean))];
  const loadBatch = options.loadBatch || ((batch) => loadCodingJournalOutcomes(batch, options));
  const outcomes = new Map();
  for (let offset = 0; offset < ids.length; offset += CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS) {
    const batch = ids.slice(offset, offset + CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS);
    const page = await loadBatch(batch);
    for (const [subject, row] of page) {
      if (!outcomes.has(subject)) outcomes.set(subject, row);
    }
  }
  return outcomes;
}

function decodeCodingJournalOutcomeRows(result, { onFailure = () => {} } = {}) {
  if (!result?.ok) {
    onFailure(String(result?.error || 'journal outcome read unavailable'));
    return new Map();
  }
  if (result.truncated) {
    onFailure(`journal outcome read truncated at ${CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS} session ids`);
  }
  const outcomes = new Map();
  for (const row of Array.isArray(result.rows) ? result.rows : []) {
    const subject = String(row?.subject || '');
    if (subject && !outcomes.has(subject)) outcomes.set(subject, row);
  }
  return outcomes;
}

module.exports = {
  analysisFingerprint,
  buildOutcomeAwareAnalysisInput,
  collectActiveSessionIds,
  CODING_JOURNAL_OUTCOME_BATCH_SIZE,
  CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS,
  createRecentlyIdleAnalysisScheduler,
  decideRecentlyIdleAnalysisAdmission,
  decodeCodingJournalOutcomeRows,
  defaultBrainDbPath,
  loadCodingJournalOutcomes,
  loadCodingJournalOutcomesInBatches,
  quiesceRecentlyIdleAnalysisScheduler,
  registerRecentlyIdleAnalysisScheduler,
  selectRecentlyIdleSessions,
  stopRecentlyIdleAnalysisScheduler,
};
