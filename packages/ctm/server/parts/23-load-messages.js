const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const scheduleRecent = require('./17-schedule-recent');
const apiSession2 = require('./21-api-session-2');
const loadCursor = require('./22-load-cursor');
const broadcastAnalysis = require('./25-broadcast-analysis');
const waitState = require('./30-wait-state');
const cachedSnapshot = require('./35-cached-snapshot');
const pactiveSession = require('./42-active-session');
const heartbeatToken = require('./46-heartbeat-token');
// The permanent-delete clear for a session's GitHub account selector:
// lib/github-session-wiring.js is NOT required at boot. This file's only use of it is the
// permanent-delete clear far below, so it is loaded on the first delete that needs it
// (memoized getter, literal specifier).
let _githubSessionWiring = null;
const githubSessionWiring = () => (_githubSessionWiring ||= require('../../lib/github-session-wiring'));
// The in-flight DELETE fence the JSONL fs-watcher consults (server/parts/16-recent-session.js
// #_handleClaudeWatcherNew) so its owner branch cannot re-insert a row whose cascade delete is still
// uncommitted on the db-owner worker. See lib/session-delete-fence.js for the full race.
const { markSessionDeleting, clearSessionDeleting } = require('../../lib/session-delete-fence');
const path = require('path');
const os = require('os');
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const PROJECT_ENTRY_RE = /^[a-zA-Z0-9._-]+$/;



/**
 * Load messages from session_message_rows for ALL agent sessions linked
 * to a CTM session. Detailed mode can return stale cache rows for latency-
 * sensitive UI paths that must not parse very large provider JSONL files.
 */
async function _loadMessagesFromCacheDetailed(sessionId, options = {}) {
  const allowStale = options.allowStale === true;
  const agentIds = apiSession2._messageCacheAgentCandidatesForSession(sessionId, options.reason || 'messages-cache');

  // Collect cached messages from all agent sessions. session_message_rows is the
  // canonical DB source.
  // The JSONL fallback/import path runs when rows are missing or stale.
  const allMessages = [];
  let allCacheFresh = true;
  let conversationsFound = 0;
  let parsedConversations = 0;
  const sourceIds = [];
  const staleSourceIds = [];
  const missingSourceIds = [];

  for (const { id, dbFileSize, provider } of agentIds) {
    sourceIds.push(id);
    try {
      let rowMessages = [];
      try {
        rowMessages = await apiSession2._fetchSessionMessagesArrayOffThread(id, { reason: options.reason || 'cache-detailed' }) || [];
      } catch {}
      if (Array.isArray(rowMessages) && rowMessages.length > 0) {
        conversationsFound += 1;
        parsedConversations += 1;
        allMessages.push(...rowMessages);
        try {
          if (typeof S.dbModule.sessionContentRowsAvailable === 'function' && !S.dbModule.sessionContentRowsAvailable(id)) {
            allCacheFresh = false;
            staleSourceIds.push(id);
          }
        } catch {
          allCacheFresh = false;
          staleSourceIds.push(id);
        }
        continue;
      }

      allCacheFresh = false;
      missingSourceIds.push(id);
      continue;
    } catch {
      allCacheFresh = false;
      missingSourceIds.push(id);
    }
  }

  if (allMessages.length === 0) {
    return {
      messages: null,
      cacheAvailable: conversationsFound > 0,
      cacheFresh: false,
      usable: false,
      sourceIds,
      staleSourceIds,
      missingSourceIds,
      conversationsFound,
      parsedConversations,
    };
  }

  // Sort merged messages chronologically.
  S.sortTimelineMessagesInPlace(allMessages);
  return {
    messages: allMessages,
    cacheAvailable: conversationsFound > 0,
    cacheFresh: allCacheFresh,
    usable: allowStale || allCacheFresh,
    sourceIds,
    staleSourceIds,
    missingSourceIds,
    conversationsFound,
    parsedConversations,
  };
}

async function _resolveAllSessionFilesOffThread(sessionId, projectEntry, { requireAvailable = false, origin = '' } = {}) {
  // A missing/degraded read pool must not turn this directory/SQLite scan back
  // into synchronous main-loop work. Callers already tolerate an empty result
  // and retry on their next poll after the pool recovers.
  const unavailable = () => Object.assign(new Error('Session file preparation is unavailable; retry shortly'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  if (!runCtm._getReadPoolClient()) {
    if (requireAvailable) throw unavailable();
    return [];
  }
  const live = S.getSession(sessionId);
  const captured = live && {
    provider: live._providerId, agentType: live.agentType, agentId: live._claudeSessionId,
    resumeId: live._providerResumeId, generation: live._launchPlanGeneration,
  };
  const ownsLive = () => live && S.getSession(sessionId) === live
    && live._providerId === captured.provider && live.agentType === captured.agentType
    && live._claudeSessionId === captured.agentId && live._providerResumeId === captured.resumeId
    && live._launchPlanGeneration === captured.generation;
  const knownPaths = [
    live?.jsonlPath,
    live?._jsonlPath,
    live?.rolloutPath,
    live?._codexRolloutPathCache?.path,
  ].map(value => String(value || '').trim()).filter(Boolean);
  return scheduleRecent._offthreadRead({
    breaker: S._sessionFileResolveBreaker,
    op: 'resolveSessionFiles',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      sessionId,
      projectEntry,
      // Which entry family issued this resolve. Trace-only (the worker ignores it); it is
      // what names the trigger on the coalesced-join line for the next storm.
      origin: String(origin || 'unknown').slice(0, 48),
      homeDir: S.serverConfig.HOME,
      memdaSessionsDir: S.MEMDA_SESSIONS_DIR,
      memdaProjectEntry: S.memdaTranscript.MEMDA_PROJECT_ENTRY,
      knownPaths,
      sessionHint: {
        provider: live?._providerId || live?.agentType || '',
        agentSessionId: live?._claudeSessionId || '',
        providerResumeId: live?._providerResumeId || '',
        cmd: live?.cmd || '',
        cwd: live?.cwd || '',
        createdAt: live?._ctmOriginalCreatedAt || live?.createdAt || '',
      },
    },
    timeoutMs: Math.max(5_000, Number(S.serverConfig.CTM_SESSION_FILE_RESOLVE_TIMEOUT_MS) || 30_000),
    // Identical in-flight resolves for the same session share one worker
    // execution instead of fanning out eight identical walks on wake. requireAvailable and
    // projectEntry change the answer, so callers that differ in either never share one.
    coalesceKey: `resolveSessionFiles:${sessionId}:${requireAvailable ? 'required' : 'optional'}:${String(projectEntry || '')}`,
    onSuccess: (result) => {
      if (!result || !Array.isArray(result.files) || result.files.some((p) => typeof p !== 'string' || !p)) {
        if (requireAvailable) throw unavailable();
        return [];
      }
      const recovered = result?.recoveredCodex;
      if (ownsLive() && recovered?.rolloutPath) {
        const prior = S.codexRolloutHistory._matchingPublishedCodexRollout(live, sessionId);
        live._codexRolloutPathCache = {
          ...(prior?.path === recovered.rolloutPath ? prior : { historyMode: 'unknown', metadataPresent: false }),
          threadId: live._claudeSessionId || sessionId,
          providerResumeId: live._providerResumeId && live._providerResumeId !== live._claudeSessionId ? live._providerResumeId : '',
          path: recovered.rolloutPath,
        };
      }
      return _excludeNonLogAdapterSessionFiles(result.files);
    },
    // A worker failure must not move directory walks and SQLite identity reads
    // back to the event loop. The next poll retries after the breaker cools.
    onFail: () => { if (requireAvailable) throw unavailable(); return []; },
  });
}

// Default ON in source per repo flag convention (`!== '0'`).
function _ingestDeadletterEnabled() {
  return String(process.env.CTM_INGEST_DEADLETTER ?? '1').trim() !== '0';
}

// Memda's history has its own complete ingestion lane (structured-projection —
// lib/memda-history-migrator-v2.js scheduled by lib/memda-history-migration-runtime.js)
// entirely separate from the jsonl compound-log/append-log catch-up lane
// (catchUpTranscriptFiles). A memda session's own jsonl file nonetheless enters THIS
// file-resolution path — agent_sessions.jsonl_path is populated for every provider,
// memda included — and every producer above (canonical identity lookup, the
// project-entry fallback, the legacy `sessions` table fallback, ...) can pick it up.
// Handing it to the jsonl lane would be wrong: the
// jsonl ingest throws CTM_HISTORY_SOURCE_UNSUPPORTED for memda/structured-projection,
// wedging transcript_files at offset=0 forever while the real file keeps growing.
// Filtering here — the return path every caller of _resolveAllSessionFilesOffThread
// converges on, regardless of which internal step produced the path — is the
// narrowest chokepoint that covers all of them without touching producers that
// legitimately need memda's own path for non-ingest purposes (this filter only
// removes memda paths from the LIST HANDED TO THE JSONL LANE; nothing here touches
// memda's own session storage).
function _isMemdaSessionFilePath(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  const root = path.resolve(S.MEMDA_SESSIONS_DIR);
  return resolved === root || resolved.startsWith(root + path.sep);
}

function _excludeNonLogAdapterSessionFiles(filePaths) {
  if (!_ingestDeadletterEnabled()) return filePaths;
  return (filePaths || []).filter((fp) => !_isMemdaSessionFilePath(fp));
}

/**
 * Resolve ALL JSONL file paths for a session (CTM tab ID or agent session ID).
 * Returns array of existing file paths.
 */

function _safeSessionArtifactRootPaths() {
  return [
    path.join(S.serverConfig.HOME, '.claude', 'projects'),
    S.MEMDA_SESSIONS_DIR,
    S.codexPaths.codexSessionsDir(),
  ].map(root => path.resolve(root));
}

function _isSafeSessionArtifactPath(filePath) {
  if (!filePath) return false;
  const resolved = path.resolve(filePath);
  return _safeSessionArtifactRootPaths().some(root => resolved === root || resolved.startsWith(root + path.sep));
}

// Never unlink/rm a transcript -- move it into the trash (session-transcript-trash.js).
// Async (trashSessionArtifacts uses fs.promises) -- both callers below are
// already async and await it.
async function _deleteSessionArtifacts(jsonlPaths, { ctmSessionId = null } = {}) {
  const seen = new Set();
  const candidatePaths = [];
  for (const rawPath of jsonlPaths || []) {
    if (!rawPath) continue;
    const filePath = path.resolve(rawPath);
    if (seen.has(filePath) || !_isSafeSessionArtifactPath(filePath)) continue;
    seen.add(filePath);
    candidatePaths.push(filePath);
    if (!filePath.endsWith('.bak')) candidatePaths.push(filePath + '.bak');
    const sessionDir = filePath.replace(/\.jsonl(\.bak)?$/, '');
    if (sessionDir !== filePath) candidatePaths.push(sessionDir);
  }
  if (candidatePaths.length === 0) return { trashed: 0, kept: 0 };
  return S.sessionTranscriptTrash.trashSessionArtifacts({
    paths: candidatePaths, roots: _safeSessionArtifactRootPaths(), reason: 'delete-session',
    ctmSessionId, isPrimary: S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT,
  });
}

function _codexThreadTitle(thread) {
  if (thread?._source === 'codex_state') return '';
  const title = thread?.title || thread?.first_user_message || '';
  return title ? title.slice(0, 80) : '';
}

function _preferAgentOwnerRow(existing, row, agentSessionId) {
  if (!row || !agentSessionId) return false;
  if (!existing) return true;
  const rowIsOwner = row.id && row.id !== agentSessionId;
  const existingIsStandaloneAgent = existing.id === agentSessionId;
  if (rowIsOwner && existingIsStandaloneAgent && (row.user_renamed || !existing.user_renamed)) return true;
  if (row.user_renamed && !existing.user_renamed) return true;
  return false;
}

function _scheduleCodexRolloutMaterialization(ctmSessionId, liveSession, resumeId, source) {
  if (!ctmSessionId || !liveSession || !resumeId) return;
  if (liveSession._codexRolloutMaterializeTimer) return;
  const attempt = Number(liveSession._codexRolloutMaterializeAttempts || 0);
  const delay = S.CODEX_ROLLOUT_MATERIALIZE_DELAYS_MS[attempt];
  if (!delay) return;
  const captured = { provider: liveSession._providerId, agent: liveSession._claudeSessionId,
    resume: liveSession._providerResumeId, generation: Number(liveSession._launchPlanGeneration || 0) };
  const owns = () => S.getSession(ctmSessionId) === liveSession
    && liveSession._providerId === captured.provider && liveSession._claudeSessionId === captured.agent
    && liveSession._providerResumeId === captured.resume && Number(liveSession._launchPlanGeneration || 0) === captured.generation;
  liveSession._codexRolloutMaterializeAttempts = attempt + 1;
  liveSession._codexRolloutMaterializeTimer = setTimeout(async () => {
    liveSession._codexRolloutMaterializeTimer = null;
    if (!owns()) return;
    try {
      const result = await runCtm._queueCodexSessionLink(ctmSessionId, liveSession, {
        kind: 'materialize', threadId: resumeId, source: `${source || 'codex-link'}-rollout`,
      });
      if (!result.linked && result.status !== 'stale' && owns()) _scheduleCodexRolloutMaterialization(ctmSessionId, liveSession, resumeId, source);
    } catch (error) {
      S.errorSink.report('codex-link:materialize', error);
      if (owns()) _scheduleCodexRolloutMaterialization(ctmSessionId, liveSession, resumeId, source);
    }
  }, delay);
  if (liveSession._codexRolloutMaterializeTimer && typeof liveSession._codexRolloutMaterializeTimer.unref === 'function') {
    liveSession._codexRolloutMaterializeTimer.unref();
  }
}

function _recordCodexAgentIdentityMismatch(ctmSessionId, { resumeId, canonicalAgentId, rolloutPath, source }) {
  if (!resumeId || !canonicalAgentId || resumeId === canonicalAgentId) return;
  const details = {
    source: source || '',
    resume_id: String(resumeId).slice(0, 8),
    agent_session_id: String(canonicalAgentId).slice(0, 8),
    jsonl_basename: rolloutPath ? path.basename(rolloutPath) : '',
  };
  console.warn(
    `[codex-link] resume id ${details.resume_id} differs from jsonl agent id ${details.agent_session_id}; ` +
    `using jsonl filename id as agent_session_id (${details.jsonl_basename})`
  );
  wsOutbound.recordSessionDiagnostic(ctmSessionId, 'codex-agent-jsonl-id-mismatch', details);
  try { S.telemetry.track('session_identity_mismatch', { agent_type: 'codex', session_id: String(ctmSessionId || '').slice(0, 8), source: details.source }); } catch {}
}


function _restoredSessionIndexPayload(session) {
  const agentType = S.detectAgentType(session.cmd || '') || session.type || 'unknown';
  const agentSessionId = String(session?._claudeSessionId || '').trim();
  return {
    sessionId: session.id,
    agentType,
    agentSessionId,
    providerResumeId: agentType === 'codex' ? (session._providerResumeId || agentSessionId) : '',
    cwd: session.cwd || '',
    projectPath: session.cwd || '',
    title: session.title || session.label || '',
    model: session.model_id || '',
    gitBranch: session.branch || '',
    hostname: os.hostname(),
    projectDir: session._claudeProjectDir || '',
  };
}

function _materializeRestoredSessionIndex(session) {
  if (!session?.id) return;
  const payload = _restoredSessionIndexPayload(session);
  getHeadless._runBestEffortWorkerOpOrDrop(
    'materializeRestoredSessionIndex',
    payload,
    { timeoutMs: 30 * 1000, priority: 'low' },
    `restore-index:${payload.sessionId}`,
  ).catch((e) => {
    console.error('[restore] materialize session index error:', e.message);
  });
}

function _taskForSession(sessionId) {
  try {
    // startup_tasks is a CORE table — flip-aware handle (post-flip it lives in core.db, not base).
    return S.dbModule.getDomainDb('core').prepare('SELECT * FROM startup_tasks WHERE ctm_session_id = ?').get(sessionId) || null;
  } catch {
    return null;
  }
}

function _projectDirFromAgentRow(row, fallback = '') {
  const jsonlPath = String(row?.jsonl_path || '').trim();
  if (jsonlPath) return path.dirname(jsonlPath);
  return String(row?.agent_project_dir || row?.claude_project_dir || row?.project_path || fallback || '').trim();
}

function _persistStartupTaskAgentResume(ctmSessionId, {
  agentType,
  agentSessionId,
  resumeSessionId,
  agentProjectDir,
  args,
} = {}) {
  const sessionId = String(ctmSessionId || '').trim();
  const agentId = String(agentSessionId || '').trim();
  if (!sessionId || !agentId || typeof S.dbModule.updateStartupTaskAgentSession !== 'function') return;
  const resumeId = String(resumeSessionId || '').trim() || agentId;
  const resumeSpec = Array.isArray(args)
    ? { args }
    : S.getResumeSpec(agentType, resumeId);
  try {
    void pdbOwner._detachOwnerMutation('persist-startup-task-agent-resume', () => S.dbModule.updateStartupTaskAgentSession(
      sessionId,
      agentId,
      String(agentProjectDir || '').trim(),
      resumeSpec?.args
    ));
  } catch (e) {
    console.error('[startup-task] persist agent resume error:', e.message);
  }
}


function _existingAgentOwner(agentSessionId) {
  if (!agentSessionId) return null;
  try {
    return S.dbModule.getDomainDb('core').prepare( // agent_sessions is core
      'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id = ?'
    ).get(agentSessionId) || null;
  } catch {
    return null;
  }
}

// Read the Codex thread's OWN name (threads.name) and apply it through the shared
// applyProviderTitle path (tier rules live there, never here) — the ONE entry point for the link
// path and every Codex rollout event, never a timer. Main-thread-only effects: live label, the
// startup-task label and one session-list broadcast.
function _refreshCodexThreadName(ref, liveSession = broadcastAnalysis.findLiveSessionByAnyId(ref)) {
  const threadId = String(liveSession?._claudeSessionId || liveSession?._providerResumeId || '');
  const agentName = threadId ? S.getCodexThreadAgentName(threadId) : '';
  if (!liveSession || !agentName) return { applied: 'none' };
  const outcome = S.applyProviderTitle({ db: S.dbModule, sessionId: liveSession.id, provider: 'codex', agentName });
  if (outcome.applied !== 'agent') return outcome;
  const label = `Codex: ${agentName}`;
  if (liveSession.label !== label) { liveSession.label = label; pactiveSession._invalidateTitleInfoCache(liveSession); }
  void pdbOwner._detachOwnerMutation('agent-title-label', () => S.dbModule.updateStartupTaskLabel(liveSession.id, agentName));
  heartbeatToken.broadcastSessionList(false, { reason: 'agent-title-label' });
  return outcome;
}

function _shouldReclaimStandaloneAgentOwner(agentSessionId, ctmSessionId) {
  return S.classifyCodexThreadOwner(S.dbModule.getDomainDb('core'), {
    agentSessionId,
    requestingCtmSessionId: ctmSessionId,
    liveCtmSessionIds: [...S.sessions.keys()],
  }).state === 'self_linked';
}

// Thin forwarder: keeps the pre-extraction name and signature for the existing callsites and reads
// no source itself -- all classification, preparation, owner and publication work is the module's.
// The optional third argument is forwarded as-is; `undefined` means "no selection".
async function _ensureCodexThreadLinkOffThread(ctmSessionId, source, opts) {
  return S._codexRestoreLinker.ensure(ctmSessionId, source, opts);
}


function _linkCodexThreadToSession(ctmSessionId, liveSession, thread, source, resolved = null) {
  if (!ctmSessionId || !liveSession || !thread?.id || !resolved
      || typeof resolved.agentSessionId !== 'string' || !resolved.agentSessionId
      || typeof resolved.rolloutPath !== 'string') return false;

  const resumeId = resolved?.providerResumeId || thread.id || resolved?.agentSessionId;
  let prepared = resolved;
  let { rolloutPath, fileSize, modifiedAt } = prepared;
  let agentSessionId = prepared.agentSessionId;
  let owner = _existingAgentOwner(agentSessionId);
  const priorAgentSessionId = liveSession._claudeSessionId || '';
  const priorProjectDir = liveSession._claudeProjectDir || '';
  if (owner?.ctm_session_id && owner.ctm_session_id !== ctmSessionId && liveSession._claudeSessionId === resumeId) {
    const direct = resolved.directResumeCandidate;
    if (direct?.rolloutPath && direct.agentSessionId === resumeId) {
      prepared = direct;
      rolloutPath = direct.rolloutPath;
      fileSize = direct.fileSize;
      modifiedAt = direct.modifiedAt;
      agentSessionId = resumeId;
      owner = _existingAgentOwner(agentSessionId);
    }
  }
  _recordCodexAgentIdentityMismatch(ctmSessionId, {
    resumeId,
    canonicalAgentId: agentSessionId,
    rolloutPath,
    source,
  });
  if (owner?.ctm_session_id && owner.ctm_session_id !== ctmSessionId && !_shouldReclaimStandaloneAgentOwner(agentSessionId, ctmSessionId)) {
    // Carry the actual main-thread refusal through the operation-local DTO. The queue's
    // boolean apply contract remains unchanged; no session state is published on refusal.
    Object.assign(resolved, prepared, {
      agentSessionId, providerResumeId: resumeId !== agentSessionId ? resumeId : '',
      blocked: true, reason: 'agent-owned-by-other-ctm', ownerCtmSessionId: owner.ctm_session_id,
    });
    console.log(`[codex-link] not linking ${ctmSessionId.slice(0,8)} to ${agentSessionId.slice(0,8)}; already owned by ${owner.ctm_session_id.slice(0,8)}`);
    wsOutbound.recordSessionDiagnostic(ctmSessionId, 'codex-agent-claim-blocked', {
      source: source || '',
      agent_session_id: agentSessionId.slice(0, 8),
      existing_ctm_session_id: owner.ctm_session_id.slice(0, 8),
    });
    try { S.telemetry.track('session_identity_claim_blocked', { agent_type: 'codex', session_id: ctmSessionId.slice(0, 8), existing: owner.ctm_session_id.slice(0, 8), source: source || '' }); } catch {}
    return false;
  }
  if (rolloutPath) liveSession._claudeProjectDir = path.dirname(rolloutPath);
  liveSession._claudeSessionId = agentSessionId;
  liveSession._providerResumeId = resumeId !== agentSessionId ? resumeId : '';
  liveSession._codexRolloutPathCache = {
    threadId: agentSessionId, providerResumeId: liveSession._providerResumeId, path: rolloutPath,
    fileSize, mtimeMs: prepared.mtimeMs, modifiedAt, historyMode: prepared.historyMode,
    metadataPresent: prepared.metadataPresent,
  };
  liveSession._fileInfoPayloadCache = { at: Date.now(), value: {
    filePath: rolloutPath, fileSize: fileSize || 0, modifiedAt: modifiedAt || '',
    _stat: Number.isFinite(prepared.mtimeMs) ? { size: fileSize || 0, mtimeMs: prepared.mtimeMs } : undefined,
  } };
  delete liveSession._lightPayloadMemo;
  delete liveSession._agentSessionsPayloadCache;
  if (rolloutPath) {
    if (liveSession._codexRolloutMaterializeTimer) {
      clearTimeout(liveSession._codexRolloutMaterializeTimer);
      liveSession._codexRolloutMaterializeTimer = null;
    }
    liveSession._codexRolloutMaterializeAttempts = 0;
  } else {
    _scheduleCodexRolloutMaterialization(ctmSessionId, liveSession, resumeId, source);
  }
  void pdbOwner._detachOwnerMutation('codex-link-scrollback-identity', () =>
    S.dbModule.setScrollbackIdentity(ctmSessionId, cachedSnapshot._scrollbackIdentityForSession(liveSession)));
  if (thread.model && !liveSession.model_id) {
    liveSession.model_id = thread.model;
    liveSession.model_provider = liveSession.model_provider || 'openai';
    liveSession.model_source = 'codex:link'; liveSession.model_observed_at = Date.now();
  }

  const title = _codexThreadTitle(thread);
  // The thread's OWN name (threads.name) is read at link through the shared
  // applyProviderTitle path; no `_codexTitleSynced` latch is set from the index title any more.
  try { _refreshCodexThreadName(ctmSessionId, liveSession); } catch (e) { console.error('[codex-link] thread name read error:', e.message); }

  const candidateTransitionId = String(liveSession._modelExecutionRecipe?.transitionId || '');
  const startupPointerWritten = S.persistCodexStartupResumeFromLink({ session: liveSession, dbModule: S.dbModule,
    persist: () => _persistStartupTaskAgentResume(ctmSessionId, {
      agentType: 'codex', agentSessionId, resumeSessionId: resumeId,
      agentProjectDir: rolloutPath ? path.dirname(rolloutPath) : '',
    }) });
  if (!startupPointerWritten) {
    wsOutbound.recordSessionDiagnostic(ctmSessionId, 'codex-candidate-startup-pointer-deferred', {
      transition_id: candidateTransitionId.slice(0, 16), provider_thread_prefix: String(resumeId).slice(0, 8),
    });
  }

  liveSession._agentMappingPromise = pdbOwner._detachOwnerMutation('codex-link-session', () => S.dbModule.upsertSession(ctmSessionId, {
      agentSessionId,
      providerResumeId: resumeId !== agentSessionId ? resumeId : '',
      provider: 'codex',
      cwd: liveSession.cwd || thread.cwd || '',
      projectPath: thread.cwd || liveSession.cwd || '',
      title: liveSession.label || title || '',
      jsonlPath: rolloutPath,
      fileSize,
      modifiedAt,
      model: thread.model || liveSession.model_id || '',
      gitBranch: thread.git_branch || liveSession.branch || '',
      hostname: os.hostname(),
  }, _shouldReclaimStandaloneAgentOwner(agentSessionId, ctmSessionId) ? { allowReclaim: true } : undefined));

  if (S._sessionStream && rolloutPath) {
    try { S._sessionStream.linkSession(ctmSessionId, agentSessionId, rolloutPath); }
    catch (e) { console.error('[codex-link] stream link error:', e.message); }
  }
  if (priorAgentSessionId !== agentSessionId || (rolloutPath && !priorProjectDir)) {
    wsOutbound.recordSessionDiagnostic(ctmSessionId, rolloutPath ? 'codex-thread-linked' : 'codex-thread-linked-state-only', {
      source: source || '',
      resume_id: String(resumeId || '').slice(0, 8),
      agent_session_id: String(agentSessionId || '').slice(0, 8),
      jsonl_basename: rolloutPath ? path.basename(rolloutPath) : '',
    });
  }
  if (priorAgentSessionId !== agentSessionId) console.log(`[codex-link] ${ctmSessionId.slice(0, 8)} → ${String(agentSessionId).slice(0, 13)} source=${source || 'codex-link'}`);
  waitState.broadcastToAll({
    type: 'agent-linked',
    ctmSessionId,
    agentSessionId,
    providerResumeId: resumeId !== agentSessionId ? resumeId : null,
    agentType: 'codex',
    model_id: liveSession.model_id || thread.model || null,
    model_provider: liveSession.model_provider || null,
    source,
  });
  heartbeatToken.broadcastSessionList(true, { reason: 'codex-thread-link' });
  return true;
}

function _linkGenericAgentSession(ctmSessionId, liveSession, agentSessionId, agentType, source) {
  if (!ctmSessionId || !liveSession || !agentSessionId || !agentType) return false;
  const caps = S.getAgentCapabilities(agentType);
  liveSession._claudeSessionId = agentSessionId;
  liveSession.sessionToken = agentSessionId;
  void pdbOwner._detachOwnerMutation(`${agentType}-link-scrollback-identity`, () =>
    S.dbModule.setScrollbackIdentity(ctmSessionId, cachedSnapshot._scrollbackIdentityForSession(liveSession)));

  try {
    void pdbOwner._detachOwnerMutation(`${agentType}-link-agent-session`, () =>
      S.dbModule.updateStartupTaskAgentSession(ctmSessionId, agentSessionId, ''));
  } catch (e) {
    console.error(`[${agentType}-link] updateStartupTaskAgentSession error:`, e.message);
  }

  try {
    liveSession._agentMappingPromise = pdbOwner._detachOwnerMutation(`${agentType}-link-session`, () => S.dbModule.upsertSession(ctmSessionId, {
      agentSessionId,
      provider: caps.agentType || agentType,
      cwd: liveSession.cwd || '',
      projectPath: liveSession.cwd || '',
      title: liveSession.label || `${caps.label}: ${liveSession.cwd || ''}`.trim(),
      jsonlPath: liveSession.jsonlPath || '',
      fileSize: 0,
      modifiedAt: new Date().toISOString(),
      model: liveSession.model_id || '',
      gitBranch: liveSession.branch || '',
      hostname: os.hostname(),
    }));
  } catch (e) {
    console.error(`[${agentType}-link] upsertSession error:`, e.message);
  }

  waitState.broadcastToAll({ type: 'agent-linked', ctmSessionId, agentSessionId, agentType: caps.agentType || agentType, source });
  heartbeatToken.broadcastSessionList(true, { reason: 'agent-link' });
  return true;
}

function _persistTelemetrySessionToken({ ctmSessionId, agentSessionId, existingAgentSessionId, serviceName, session, eventName, conflict }) {
  if (!ctmSessionId || !agentSessionId) return;
  const liveSession = session || S.sessions.get(ctmSessionId);
  if (!liveSession) return;

  const agentType = serviceName === 'codex_cli_rs'
    ? 'codex'
    : serviceName === 'gemini_cli'
      ? 'gemini'
      : S.detectAgentType(liveSession.cmd || '');
  if (conflict) {
    wsOutbound.recordSessionDiagnostic(ctmSessionId, 'agent-token-conflict', {
      agentType,
      serviceName: serviceName || '',
      eventName: eventName || '',
      existingAgentSessionId: existingAgentSessionId || '',
      incomingAgentSessionId: agentSessionId || '',
      currentSessionToken: liveSession.sessionToken || '',
      mappedAgentSessionId: liveSession._claudeSessionId || '',
    });
    try {
      S.telemetry.track('session_token_conflict', {
        agent_type: agentType,
        service_name: serviceName || '',
        event_name: eventName || '',
        session_id: ctmSessionId.slice(0, 8),
      });
    } catch {}
    return;
  }
  if (agentType === 'gemini' || agentType === 'opencode') {
    _linkGenericAgentSession(ctmSessionId, liveSession, agentSessionId, agentType, serviceName || 'session-token');
    return Promise.resolve(liveSession._agentMappingPromise).then(() => undefined);
  }
  if (agentType !== 'codex') return;

  return S._mainTranscriptReads.queueCodexTelemetryLink(ctmSessionId, liveSession, {
    threadId: agentSessionId, source: serviceName === 'codex_cli_rs' ? 'telemetry' : 'session-token',
  }).then(() => undefined);
}

function _jsonlAgentId(filePath) {
  return path.basename(filePath || '').replace(/\.jsonl(\.bak)?$/, '');
}

function _sessionIdsForMutation(id, filePath) {
  const ids = new Set();
  if (id) ids.add(id);
  const agentId = _jsonlAgentId(filePath);
  if (agentId) ids.add(agentId);
  try {
    const resolved = S.dbModule.resolveSessionId(id);
    if (resolved?.ctm_session_id) {
      ids.add(resolved.ctm_session_id);
      try {
        for (const agent of S.dbModule.getAgentSessions(resolved.ctm_session_id) || []) {
          if (agent.agent_session_id) ids.add(agent.agent_session_id);
        }
      } catch {}
    }
    if (resolved?.agent_session_id) ids.add(resolved.agent_session_id);
  } catch {}
  return [...ids].filter(Boolean);
}

async function _invalidateSessionCachesForIds(ids) {
  const uniqueIds = [...new Set((ids || []).filter(Boolean))];
  if (uniqueIds.length === 0) return { messages: 0, analyses: 0 };
  return S.dbModule.invalidateSessionCachesForIds(uniqueIds);
}

// The durable store's timeline and the JSONL
// timeline are NOT the same sequence: the store synthesizes rows the JSONL has
// no line for (activity_summary, reasoning_hidden, progress) and drops rows the
// JSONL does have (tool results, image echoes). So a v2 page record's ordinal
// can never be used to index `messages[]` here, and truncation resolves a v2
// record by IDENTITY instead: the record's stableKey -> the store row's
// provider_message_digest (sha256 of the provider message id, the only form the
// store keeps) -> the JSONL message whose uuid hashes to it.
function _conversationStoreHandle() {
  return S.dbModule.dbFor
    ? S.dbModule.dbFor('conversation_text_items_v2')
    : S.dbModule.getDb();
}

// REFUSE, NEVER GUESS -- and never a bare 500 or a silent
// no-op. Three distinct ways this can fail to locate a cut point, each named
// with the actual stableKey so the caller (and this handler's own logs) can
// tell them apart:
//   1. no row for this stableKey in this session at all -- 404, not found.
//   2. the row exists but `providerMessageDigestFor` produced '' because the
//      adapter that wrote it never had a provider message id (a synthesized
//      row -- activity_summary/reasoning_hidden/progress -- the JSONL has no
//      line for at all) -- 409, a real conflict: this record can never be
//      addressed by stableKey, not a transient "not found".
//   3. the digest resolved, but no JSONL message hashes to it (stale/rotated
//      JSONL) -- 404, not found.

// REFUSE, NEVER GUESS. A v2-served Review page names its rows by stableKey; its
// ordinals are positions in the STORE's timeline, which the comment above
// explains can never index the JSONL timeline this cut operates on. A truncate
// request that carries only an index, for a session whose page came from v2, is
// therefore a request the server cannot honour -- and honouring it by guessing
// cuts the file at the wrong line, destructively. The index branch survives only
// for sessions served from the JSONL itself (no v2 rows for that session), where
// the ordinal is the JSONL's own.
function _truncateStableKeyRequirement(sessionId, stableKey) {
  if (stableKey) return null;
  let servedFromV2 = false;
  try {
    servedFromV2 = require('../../lib/session-messages-page')
      .sessionHistoryServedFromV2(_conversationStoreHandle(), sessionId);
  } catch (error) {
    // REPORT, then refuse: an unreadable store is not permission to guess. We
    // cannot show the request is safe, so it is treated as the v2 case.
    console.error(`[truncate] store probe failed for ${sessionId}: ${String(error?.message || error)}`);
    servedFromV2 = true;
  }
  return require('../../lib/conversation-store-v2').truncateStableKeyRefusal({ servedFromV2, stableKey });
}

async function _resolveTruncateTarget(id, project, targetMsgIndex, { stableKey = '', cutFrom = false } = {}) {
  const claudeProjectsDir = path.resolve(S.serverConfig.HOME, '.claude', 'projects');
  const filePaths = (await _resolveAllSessionFilesOffThread(id, project, { requireAvailable: true, origin: 'truncate-target' }))
    .map(fp => path.resolve(fp))
    .filter(fp => fp.startsWith(claudeProjectsDir + path.sep) && _isSafeSessionArtifactPath(fp));
  if (filePaths.length === 0) {
    const err = new Error('Session JSONL not found for truncation');
    err.statusCode = 404;
    throw err;
  }

  const unavailable = () => Object.assign(new Error('Truncation preparation is unavailable; retry shortly'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  let result;
  try {
    result = await runCtm._runReadPoolOp('parseSessionFiles', {
      dbPath: S.dbModule.getDbPath(), files: filePaths,
      truncate: { sessionId: id, targetMsgIndex, stableKey: String(stableKey || ''), cutFrom: cutFrom === true },
    }, { timeoutMs: scheduleRecent._effectiveOffthreadTimeoutMs(S._RECENT_READPOOL_TIMEOUT_MS), heavy: true });
  } catch { throw unavailable(); /* expected: transport failure is not missing history */ }
  if (result?.error) {
    const error = result.error;
    if (!Number.isInteger(error.statusCode) || error.statusCode < 400 || error.statusCode > 599
        || typeof error.code !== 'string' || typeof error.message !== 'string') throw unavailable();
    throw Object.assign(new Error(error.message), { code: error.code, statusCode: error.statusCode });
  }
  const plan = result?.plan;
  const fence = plan?.fence;
  if (!plan || !filePaths.includes(plan.filePath) || plan.appendNewline !== true
      || !['targetLineIdx', 'prefixEnd', 'keptLines', 'removedLines'].every((key) => Number.isSafeInteger(plan[key]) && plan[key] >= 0)
      || !fence || !['plain', 'archived', 'trashed'].includes(fence.state)
      || !Number.isSafeInteger(fence.size) || fence.size < 0 || !Number.isFinite(fence.mtimeMs)
      || plan.prefixEnd > fence.size
      || !['dev', 'ino'].every((key) => (typeof fence[key] === 'number' && Number.isFinite(fence[key]))
        || (typeof fence[key] === 'string' && fence[key].length > 0))) throw unavailable();
  return plan;
}

async function _applyTranscriptTruncatePlan(plan) {
  return require('../../lib/resume-transcript-writers').applyTranscriptTruncatePlan(plan, { db: S.dbModule.getDb() });
}

function apiTruncateSession(req, res, url) {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    try {
      const parsed = JSON.parse(body);
      const { id, project } = parsed;
      // Support both old afterMsgIndex (keep this msg + response) and new cutFromMsgIndex (remove this msg and after)
      const cutFromMsgIndex = parsed.cutFromMsgIndex != null ? parsed.cutFromMsgIndex : null;
      const afterMsgIndex = parsed.afterMsgIndex != null ? parsed.afterMsgIndex : null;
      if (!id || !project || (cutFromMsgIndex == null && afterMsgIndex == null)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing id, project, or cutFromMsgIndex/afterMsgIndex' }));
        return;
      }
      if (!SESSION_ID_RE.test(id) || !PROJECT_ENTRY_RE.test(project)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid id or project format' }));
        return;
      }

      const targetMsgIndex = cutFromMsgIndex != null ? cutFromMsgIndex : afterMsgIndex;
      const stableKey = String(parsed.stableKey || '');
      const refusal = _truncateStableKeyRequirement(id, stableKey);
      if (refusal) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(refusal));
        return;
      }
      let target;
      try {
        // A v2 page record carries a stableKey; an index alone is only meaningful
        // for a client that paged the JSONL timeline itself.
        target = await _resolveTruncateTarget(id, project, targetMsgIndex, { stableKey, cutFrom: cutFromMsgIndex != null });
      } catch (e) {
        // Same body shape as the 409 stableKey refusal above: `error` is the
        // code-like summary, `message` the human explanation the client toasts.
        res.writeHead(e.statusCode || 500, { 'Content-Type': 'application/json', ...(e.statusCode === 503 ? { 'Retry-After': '2' } : {}) });
        res.end(JSON.stringify({ error: e.code || (e.statusCode ? 'truncate_target_unresolved' : 'truncate_failed'), message: e.message }));
        return;
      }

      const { filePath } = target;
      const { backupPath } = await _applyTranscriptTruncatePlan(target);
      await _invalidateSessionCachesForIds(_sessionIdsForMutation(id, filePath));
      scheduleRecent._invalidateRecentSessionsCache();

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        keptLines: target.keptLines,
        removedLines: target.removedLines,
        backup: backupPath
      }));
    } catch (e) {
      const status = e.statusCode || 500;
      res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 503 ? { 'Retry-After': '2' } : {}) });
      res.end(JSON.stringify({ error: e.code || e.message, ...(e.code ? { message: e.message } : {}) }));
    }
  });
}

function apiSessionStar(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1e4) req.destroy(); });
  req.on('end', async () => {
    try {
      const { id, starred } = JSON.parse(body);
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing id' }));
        return;
      }
      // a BOX-owned session's star is the box's write — forward the body to the owning machine's own
      // route and write nothing locally (a local/unclaimed id returns false and keeps this path).
      if (await S.remoteMachineCatalog.forwardSessionTitleWrite(req, res, { id, starred: !!starred })) return;
      await S.dbModule.setSessionStar(id, !!starred);
      scheduleRecent._invalidateStarredIdsCache(); // bust the apiRecentSessions starred cache so the change shows immediately
      // Also update legacy ui_pinned_sessions for backward compat
      try {
        const pinnedIds = S._controlSnapshot.getSetting('ui_pinned_sessions', []);
        const idx = pinnedIds.indexOf(id);
        if (starred && idx < 0) { pinnedIds.push(id); await S.dbModule.setSetting('ui_pinned_sessions', pinnedIds); }
        else if (!starred && idx >= 0) { pinnedIds.splice(idx, 1); await S.dbModule.setSetting('ui_pinned_sessions', pinnedIds); }
      } catch (e) { console.error('[star-session] legacy pinned update error:', e.message); }
      scheduleRecent._invalidateRecentSessionsCache(); // Invalidate cache (stale-while-revalidate)
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id, starred: !!starred }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request' }));
    }
  });
}

async function apiDeleteSession(req, res, url) {
  const sessionId = url.searchParams.get('id');
  const projectEntry = url.searchParams.get('project') || '';
  if (!sessionId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing id' }));
    return;
  }
  if (!SESSION_ID_RE.test(sessionId)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid id format' }));
    return;
  }

  let ctmSessionId = loadCursor._resolveOwnerCtmSessionId(sessionId);

  let fallbackJsonlPaths = [];
  try {
    const resolved = S.dbModule.resolveSession(sessionId);
    if (resolved?.id) ctmSessionId = resolved.id;
    if (resolved?.jsonl_path) fallbackJsonlPaths.push(resolved.jsonl_path);
  } catch {}
  try {
    for (const agent of S.dbModule.getAgentSessions(ctmSessionId) || []) {
      if (agent.jsonl_path) {
        fallbackJsonlPaths.push(agent.jsonl_path);
      } else if (agent.agent_session_id && projectEntry && PROJECT_ENTRY_RE.test(projectEntry)) {
        const claudeProjectsDir = path.join(S.serverConfig.HOME, '.claude', 'projects');
        const agentPath = path.resolve(claudeProjectsDir, projectEntry, `${agent.agent_session_id}.jsonl`);
        if (agentPath.startsWith(path.resolve(claudeProjectsDir) + path.sep)) fallbackJsonlPaths.push(agentPath);
      }
    }
  } catch {}
  if (fallbackJsonlPaths.length === 0 && projectEntry && PROJECT_ENTRY_RE.test(projectEntry)) {
    const claudeProjectsDir = path.join(S.serverConfig.HOME, '.claude', 'projects');
    const directPath = path.resolve(claudeProjectsDir, projectEntry, `${sessionId}.jsonl`);
    if (directPath.startsWith(path.resolve(claudeProjectsDir) + path.sep)) fallbackJsonlPaths.push(directPath);
  }

  // Delete DB first, then disk — if DB delete fails, don't touch files
  // (prevents orphaned DB rows pointing at deleted files)
  let linkedJsonlPaths = [];
  // Fence the id for the whole owner-routed cascade, cleared in the finally. The fs-watcher's
  // owner branch reads its owner on the main thread and only then posts an upsert BEHIND this delete on
  // the db-owner worker queue; that read can still show the pre-delete row, so the queued upsert would
  // re-INSERT ctm_sessions after this route already replied 200. The mark here and the watcher's check
  // are each one synchronous block on this thread, so they order totally (lib/session-delete-fence.js).
  markSessionDeleting(ctmSessionId);
  try {
    // Cascade delete: ctm_sessions → agent_sessions + child tables
    linkedJsonlPaths = await S.dbModule.deleteCtmSession(ctmSessionId) || [];
    S.agentSessionKernel.forgetSession(ctmSessionId);
    S.sessionDiagnostics.clear(ctmSessionId); // Session fully deleted -- ring must not outlive it
    // The session file is gone, so its scrollback snapshot should go too (the orphan
    // sweep would catch it eventually; remove it now for immediate cleanup).
    try { getHeadless._getScrollbackStore().remove(ctmSessionId); } catch {}
    // The session's durable log of painted rows goes with it (the host removes the directory; an orphan is also swept after 14 days).
    try { S.headlessWorker.postMessage({ type: 'drop-painted', sessionId: ctmSessionId }); } catch (error) { wsOutbound._reportWorkerIpc('drop-painted', error, String(ctmSessionId)); }
  } catch (e) {
    console.error('[delete-session] cascade delete error:', e.message);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Failed to delete session from database' }));
    return;
  } finally {
    clearSessionDeleting(ctmSessionId);
  }

  // The session's GitHub account SELECTOR is cleared here --
  // AFTER the canonical ctm_sessions row is gone and OUTSIDE the try/catch above, so a clear failure
  // can never be reported as a failed DB delete. The helper never throws and never touches the DB
  // (it holds no DB handle at all), so it cannot delete before this point; on its own failure it
  // writes one bounded diagnostic and the next boot reconciliation sweeps the leftover selector.
  await githubSessionWiring().clearDeletedGithubSelection(S.githubSessionService || null, ctmSessionId, {
    report: (event, detail) => wsOutbound.recordSessionDiagnostic('__host__', event, detail),
  });

  // Now safe to move disk files to trash (DB already cleaned; this path never unlinks).
  const trashResult = await _deleteSessionArtifacts([...linkedJsonlPaths, ...fallbackJsonlPaths], { ctmSessionId });
  scheduleRecent._invalidateRecentSessionsCache();

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, deleted: trashResult.trashed > 0, transcriptsTrashed: trashResult.trashed, transcriptsKept: trashResult.kept }));
}
exports._loadMessagesFromCacheDetailed = _loadMessagesFromCacheDetailed;
exports._resolveAllSessionFilesOffThread = _resolveAllSessionFilesOffThread;
exports._ingestDeadletterEnabled = _ingestDeadletterEnabled;
exports._isMemdaSessionFilePath = _isMemdaSessionFilePath;
exports._excludeNonLogAdapterSessionFiles = _excludeNonLogAdapterSessionFiles;
exports._safeSessionArtifactRootPaths = _safeSessionArtifactRootPaths;
exports._isSafeSessionArtifactPath = _isSafeSessionArtifactPath;
exports._deleteSessionArtifacts = _deleteSessionArtifacts;
exports._codexThreadTitle = _codexThreadTitle;
exports._preferAgentOwnerRow = _preferAgentOwnerRow;
exports._scheduleCodexRolloutMaterialization = _scheduleCodexRolloutMaterialization;
exports._recordCodexAgentIdentityMismatch = _recordCodexAgentIdentityMismatch;
exports._restoredSessionIndexPayload = _restoredSessionIndexPayload;
exports._materializeRestoredSessionIndex = _materializeRestoredSessionIndex;
exports._taskForSession = _taskForSession;
exports._projectDirFromAgentRow = _projectDirFromAgentRow;
exports._persistStartupTaskAgentResume = _persistStartupTaskAgentResume;
exports._existingAgentOwner = _existingAgentOwner;
exports._refreshCodexThreadName = _refreshCodexThreadName;
exports._shouldReclaimStandaloneAgentOwner = _shouldReclaimStandaloneAgentOwner;
exports._ensureCodexThreadLinkOffThread = _ensureCodexThreadLinkOffThread;
exports._linkCodexThreadToSession = _linkCodexThreadToSession;
exports._linkGenericAgentSession = _linkGenericAgentSession;
exports._persistTelemetrySessionToken = _persistTelemetrySessionToken;
exports._jsonlAgentId = _jsonlAgentId;
exports._sessionIdsForMutation = _sessionIdsForMutation;
exports._invalidateSessionCachesForIds = _invalidateSessionCachesForIds;
exports._conversationStoreHandle = _conversationStoreHandle;
exports._truncateStableKeyRequirement = _truncateStableKeyRequirement;
exports._resolveTruncateTarget = _resolveTruncateTarget;
exports._applyTranscriptTruncatePlan = _applyTranscriptTruncatePlan;
exports.apiTruncateSession = apiTruncateSession;
exports.apiSessionStar = apiSessionStar;
exports.apiDeleteSession = apiDeleteSession;
