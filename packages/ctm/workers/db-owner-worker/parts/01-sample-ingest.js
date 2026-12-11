'use strict';
const S = require('../state');
const fs = require('node:fs');
const { homeDir } = require('@memda/shared/platform/fs-path.js');



function _sampleIngestAdmission(now = Date.now()) {
  if (now - S.lastWalSampleAt >= 1000) {
    S.lastWalSampleAt = now;
    try { S.lastWalBytes = fs.statSync(`${S.workerData.dbPath}-wal`).size || 0; }
    catch { S.lastWalBytes = 0; }
  }
  const status = S.ingestAdmission.sample({
    walBytes: S.lastWalBytes,
    sojournMs: S.queue.oldestInteractiveSojournMs(now),
  });
  const logKey = `${status.tier}:${status.reason}`;
  if (logKey !== S.lastAdmissionLogKey) {
    const log = status.tier === 'normal' ? console.log : console.warn;
    log(
      `[db-owner-ingest] tier=${status.tier} reason=${status.reason || 'recovered'} `
      + `walBytes=${status.walBytes} sojournMs=${status.sojournMs}`,
    );
    S.lastAdmissionLogKey = logKey;
  }
  S.ingestAdmissionSignal?.publish(status);
  S.hardTierWalRepair.maybeRepair(status);
  return status;
}

function _urgentRequestPending() {
  return !!S.workSignal && S.workSignal.snapshot().urgentPending > 0;
}
function _interactiveRequestPending() {
  return S.shouldYieldToPending(S.workSignal?.view, {
    bulkElapsedMs: S.activeSince ? Date.now() - S.activeSince : 0,
  });
}

// Keep the deadline-fired log (it fires rarely — a genuine op-level
// deadline breach, not a mass-rejection event) but cap the printed stack to a
// handful of frames so one deadline line cannot itself become a wall of text.
function _capStackFrames(stack, maxFrames = 5) {
  const text = String(stack || '');
  if (!text) return '';
  const lines = text.split('\n');
  return lines.length <= maxFrames + 1 ? text : `${lines.slice(0, maxFrames + 1).join('\n')}\n    ... (${lines.length - maxFrames - 1} more frame(s) truncated)`;
}

function _wedgeDir() {
  const path = require('node:path');
  return path.join(homeDir(), '.memda', 'logs');
}

function _writeWedgeDump(extra = {}) {
  try {
    const fs = require('node:fs');
const { retireStartupTask } = require('../../../lib/startup-task-retirement');
    const path = require('node:path');
    const dir = _wedgeDir();
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      at: Date.now(),
      op: S.active,
      activeSince: S.activeSince,
      activeMs: S.active ? Date.now() - S.activeSince : 0,
      activeHint: S.activeHint,
      declaration: S.activeDecl,
      pending: S.queue.pending(),
      pendingUrgent: S.queue.pendingUrgent(),
      pendingHigh: S.queue.pendingHigh(),
      pendingLow: S.queue.pendingLow(),
      enqueued: S.enqueued,
      completed: S.completed,
      failed: S.failed,
      ...extra,
    };
    const file = path.join(dir, `ctm-dbowner-wedge-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2));
    console.error(`[db-owner-wedge] wrote ${file}`);
    try { S.parentPort.postMessage({ type: 'wedge', file, payload }); } catch {}
  } catch (e) {
    console.error(`[db-owner-wedge] dump failed: ${e.message}`);
  }
}

function _startWedgeProfile() {
  try {
    const inspector = require('node:inspector');
    const fs = require('node:fs');
const { retireStartupTask } = require('../../../lib/startup-task-retirement');
    const path = require('node:path');
    const session = new inspector.Session();
    session.connect();
    session.post('Profiler.enable', () => {
      session.post('Profiler.start', (err) => {
        if (err) { try { session.disconnect(); } catch {} ; return; }
        const t = setTimeout(() => {
          session.post('Profiler.stop', (stopErr, res) => {
            try {
              if (!stopErr && res && res.profile) {
                const dir = _wedgeDir();
                fs.mkdirSync(dir, { recursive: true });
                const file = path.join(dir, `ctm-dbowner-wedge-${Date.now()}.cpuprofile`);
                fs.writeFileSync(file, JSON.stringify(res.profile));
                console.error(`[db-owner-wedge] wrote ${file}`);
              }
            } catch {}
            try { session.disconnect(); } catch {}
          });
        }, S.WEDGE_PROFILE_MS);
        if (t.unref) t.unref();
      });
    });
  } catch {}
}

// Compact identifier for the active op's target (file path / session id) so the
// watchdog and status names WHICH file or session the head op is stuck on.
function _payloadHint(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const raw = payload.filePath || payload.jsonlPath || payload.path
    || payload.sessionId || payload.agentSessionId || payload.timelineId || '';
  return String(raw).slice(-160);
}

function _serializeError(err) {
  return {
    message: err && err.message ? err.message : String(err || 'unknown error'),
    code: err && err.code ? err.code : undefined,
    stack: err && err.stack ? String(err.stack) : undefined,
    retryAfterMs: Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : undefined,
    cleanupError: S.serializeCleanupError(err?.cleanupError),
  };
}

function _argsSummary(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const keys = Object.keys(payload).slice(0, 8);
  return keys.map((key) => {
    const value = payload[key];
    if (Array.isArray(value)) return `${key}[${value.length}]`;
    if (typeof value === 'string') return `${key}<string:${Buffer.byteLength(value, 'utf8')}>`;
    if (value && typeof value === 'object') return `${key}={...}`;
    return `${key}=${String(value)}`;
  }).join(' ');
}

function _withAsyncDeadline(task, declaration, body, dispatchStack) {
  return S.runWithAsyncDeadline({
    op: task.op,
    expectedMs: declaration.expectedMs,
    opClass: declaration.deadlineClass || declaration.opClass,
    body,
    dispatchStack,
    // Promise.race cannot stop the abandoned continuation. Revoke the task lease
    // before the queue advances so cooperative loops stop and the publication
    // fence below rejects any late result/cursor update.
    onDeadline: () => {
      task.cancelled = true;
      if (task.cancelView) Atomics.store(task.cancelView, 0, 1);
    },
  });
}

function _status() {
  const quarantine = S.opQuarantine.snapshot();
  const memory = process.memoryUsage();
  return {
    ready: S.ready,
    active: S.active,
    activeSince: S.active ? S.activeSince : 0,
    activeMs: S.active ? Date.now() - S.activeSince : 0,
    activeHint: S.active ? S.activeHint : '',
    activePriority: S.activeTask?.priority || '',
    activeDeclaration: S.active ? S.activeDecl : null,
    running: !!S.active,
    pending: S.queue.pending(),
    pendingUrgent: S.queue.pendingUrgent(),
    pendingHigh: S.queue.pendingHigh(),
    pendingLow: S.queue.pendingLow(),
    enqueued: S.enqueued,
    completed: S.completed,
    failed: S.failed,
    queueFull: S.queueFull,
    queueFullUrgent: S.queueFullUrgent,
    queueFullHigh: S.queueFullHigh,
    queueFullLow: S.queueFullLow,
    queueDepths: S.queue.depths(),
    queueCapacities: S.queue.capacities(),
    deadlineCount: S.deadlineCount,
    quarantinedCount: quarantine.quarantineCount,
    quarantinedOps: quarantine.quarantinedOps,
    consecutiveHeadDeadlines: S.consecutiveHeadDeadlines,
    isolationRecycleCount: S.isolationRecycleCount,
    ingestAdmission: S.ingestAdmission.getStatus(),
    ftsDebt: { ...S.ftsDebtStatus },
    errors: S.errorSink.snapshot(),
    insertChunkHoldMs: require('../../../lib/transcript-store').getInsertChunkHoldStats(),
    memory: {
      heapUsed: memory.heapUsed,
      heapTotal: memory.heapTotal,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
      rss: memory.rss,
      liveDecoders: S.liveDecoderCount(),
    },
    openConnections: S.ready ? 1 : 0,
  };
}

function _postStatus() {
  try { S.parentPort.postMessage({ type: 'status', status: _status() }); } catch {}
}

function _ensureReady() {
  if (!S.ready) throw new Error('DB owner worker is not ready');
}
function _apiPrompts() {
  if (!S.apiPrompts) S.apiPrompts = require('../../../api-prompts');
  return S.apiPrompts;
}
function _promptHarvest() {
  if (!S.promptHarvest) S.promptHarvest = require('../../../prompt-harvest');
  return S.promptHarvest;
}
function _sessionIntegrity() {
  if (!S.sessionIntegrity) S.sessionIntegrity = require('../../../session-integrity');
  return S.sessionIntegrity;
}
function _transcriptStore() {
  if (!S.transcriptStore) S.transcriptStore = require('../../../lib/transcript-store');
  return S.transcriptStore;
}
function _sessionUtils() {
  if (!S.sessionUtils) S.sessionUtils = require('../../../session-utils');
  return S.sessionUtils;
}
function _sessionHistory() {
  if (!S.sessionHistory) S.sessionHistory = require('../../../lib/session-history');
  return S.sessionHistory;
}

function _persistMemdaProjectionManifest(sessionId, manifest) {
  return require('../../../lib/memda-history-projection')
    .persistProjectionManifest(S.db.getDb(), sessionId, manifest);
}
function _stripTerminalReplies(value) {
  if (!S.stripTerminalReplies) S.stripTerminalReplies = require('../../../lib/terminal-query-protocol').stripReplies;
  return S.stripTerminalReplies(value);
}

function _numberOption(payload, key, envName, fallback) {
  const raw = payload && payload[key] !== undefined ? payload[key] : process.env[envName];
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function _backgroundTranscriptOptions(payload = {}) {
  const admission = S.ingestAdmission.getStatus();
  const configuredChunk = _numberOption(payload, 'ingestChunkSize', 'CTM_TRANSCRIPT_INGEST_CHUNK', 50);
  return {
    ...payload,
    catchUpBudgetMs: _numberOption(payload, 'catchUpBudgetMs', 'CTM_TRANSCRIPT_CATCHUP_BUDGET_MS', S.CATCH_UP_TRANSCRIPT_SLICE_MS),
    ingestBudgetMs: _numberOption(payload, 'ingestBudgetMs', 'CTM_TRANSCRIPT_INGEST_BUDGET_MS', 400),
    transcriptRowsBackfillLimit: _numberOption(payload, 'transcriptRowsBackfillLimit', 'CTM_TRANSCRIPT_CATCHUP_BACKFILL_LIMIT', 100),
    maxFilesPerRun: _numberOption(payload, 'maxFilesPerRun', 'CTM_TRANSCRIPT_CATCHUP_MAX_FILES_PER_RUN', 2),
    ingestChunkSize: Math.max(1, Math.floor(configuredChunk * admission.chunkMultiplier)),
  };
}

function _statJsonlCandidate(candidate) {
  const transcriptSource = require('../../../lib/transcript-source');
  const opts = { db: S.db.getDb() }; // the owner's own handle holds the archive manifest
  const jsonlPath = transcriptSource.statTranscriptSync(candidate, opts).exists ? candidate
    : transcriptSource.statTranscriptSync(candidate + '.bak', opts).exists ? candidate + '.bak'
    : '';
  if (!jsonlPath) return null;
  try {
    const st = transcriptSource.statTranscriptOrThrowSync(jsonlPath, opts);
    return {
      jsonlPath,
      fileSize: st.size || 0,
      modifiedAt: st.mtime ? st.mtime.toISOString() : '',
    };
  } catch {
    return null;
  }
}

function _agentSessionFileInfoForRestore(agentType, agentSessionId, projectDir) {
  const cleanAgentId = String(agentSessionId || '').trim();
  if (!cleanAgentId) return { jsonlPath: '', fileSize: 0, modifiedAt: '' };
  const fs = require('node:fs');
const { retireStartupTask } = require('../../../lib/startup-task-retirement');
  const path = require('node:path');
  if (agentType === 'codex') {
    try {
      const rolloutPaths = _sessionHistory().findCodexSessionFilesByFilename(cleanAgentId) || [];
      for (const rolloutPath of rolloutPaths) {
        const info = _statJsonlCandidate(rolloutPath);
        if (info) return info;
      }
    } catch {}
    return { jsonlPath: '', fileSize: 0, modifiedAt: '' };
  }

  const candidates = [];
  if (projectDir) candidates.push(path.join(projectDir, `${cleanAgentId}.jsonl`));
  if (agentType === 'claude') {
    const claudeProjectsDir = path.join(homeDir() || '', '.claude', 'projects');
    try {
      for (const entry of fs.readdirSync(claudeProjectsDir).slice(0, S.DB_OWNER_PAYLOAD_LIMITS.restoreProjectDirs)) {
        candidates.push(path.join(claudeProjectsDir, entry, `${cleanAgentId}.jsonl`));
      }
    } catch {}
  }
  for (const candidate of candidates) {
    const info = _statJsonlCandidate(candidate);
    if (info) return info;
  }
  return { jsonlPath: '', fileSize: 0, modifiedAt: '' };
}

function _taskCancelled(task) {
  if (!task) return false;
  if (task.cancelled) return true;
  if (task.deadline > 0 && Date.now() >= task.deadline) return true;
  return !!(task.cancelView && Atomics.load(task.cancelView, 0) !== 0);
}

function _assertTaskLive(task) {
  if (!_taskCancelled(task)) return;
  const expired = task?.deadline > 0 && Date.now() >= task.deadline;
  const error = new Error(`DB owner request ${expired ? 'expired' : 'cancelled'}: ${task?.op || 'unknown'}`);
  error.code = expired ? 'CTM_DB_OWNER_REQUEST_EXPIRED' : 'CTM_DB_OWNER_REQUEST_CANCELLED';
  throw error;
}
exports._sampleIngestAdmission = _sampleIngestAdmission;
exports._urgentRequestPending = _urgentRequestPending;
exports._interactiveRequestPending = _interactiveRequestPending;
exports._capStackFrames = _capStackFrames;
exports._wedgeDir = _wedgeDir;
exports._writeWedgeDump = _writeWedgeDump;
exports._startWedgeProfile = _startWedgeProfile;
exports._payloadHint = _payloadHint;
exports._serializeError = _serializeError;
exports._argsSummary = _argsSummary;
exports._withAsyncDeadline = _withAsyncDeadline;
exports._status = _status;
exports._postStatus = _postStatus;
exports._ensureReady = _ensureReady;
exports._apiPrompts = _apiPrompts;
exports._promptHarvest = _promptHarvest;
exports._sessionIntegrity = _sessionIntegrity;
exports._transcriptStore = _transcriptStore;
exports._sessionUtils = _sessionUtils;
exports._sessionHistory = _sessionHistory;
exports._persistMemdaProjectionManifest = _persistMemdaProjectionManifest;
exports._stripTerminalReplies = _stripTerminalReplies;
exports._numberOption = _numberOption;
exports._backgroundTranscriptOptions = _backgroundTranscriptOptions;
exports._statJsonlCandidate = _statJsonlCandidate;
exports._agentSessionFileInfoForRestore = _agentSessionFileInfoForRestore;
exports._taskCancelled = _taskCancelled;
exports._assertTaskLive = _assertTaskLive;
