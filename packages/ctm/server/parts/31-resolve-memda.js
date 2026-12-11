const S = require('../state');
const { resolveTitleView, membershipForRow } = require('../../lib/session-title/policy');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const notifyConversation = require('./09-notify-conversation');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const loadCursor = require('./22-load-cursor');
const loadMessages = require('./23-load-messages');
const pactiveSession = require('./42-active-session');
const sessionPayload = require('./44-session-payload');
const path = require('path');



// Prefer source-authority resolution (most user rows); legacy exists-check falls back.
function _memdaTranscriptPathForSession(ctmSessionId, chatSessionId) {
  const resolved = S.memdaTranscript.resolveMemdaTranscriptSource(
    { id: ctmSessionId, chatSessionId }, { candidates: markServer._memdaTranscriptRootCandidates(), countRows: false },
  );
  if (resolved?.path) return resolved.path;
  const providerSessionId = S.memdaTranscript.resolveSessionTranscriptId(ctmSessionId, chatSessionId, { roots: [S.MEMDA_SESSIONS_DIR] });
  // The id -> FILE step is nested-aware, mirroring session-integrity.js's
  // resolveMemdaLiveTranscriptPath (the comment above the matching block there says the two mirror each
  // other). A flat `sessionPath()` join here missed the agent's own `<root>/<projectSlug>/<id>.jsonl`
  // layout. The final `sessionPath()` is the unchanged "nothing on disk" answer: the flat path a
  // caller opens/creates.
  const providerPath = S.memdaTranscript.findSessionFile(S.MEMDA_SESSIONS_DIR, providerSessionId);
  if (providerPath) return providerPath;
  const legacyPath = S.memdaTranscript.findSessionFile(S.MEMDA_SESSIONS_DIR, ctmSessionId);
  if (legacyPath) return legacyPath;
  return S.memdaTranscript.sessionPath(S.MEMDA_SESSIONS_DIR, providerSessionId);
}

// The `… || <prefix><id>` mint/fallback shared by every site in this file: a carried LEGACY id wins
// when its transcript file exists (one stat per candidate, no directory walk -- lib/memda-transcript.js
// resolveSessionTranscriptId), so the export never opens or creates a SECOND transcript file for a
// carried session, while a brand-new session mints the CURRENT prefix. In tools the pair is the
// identity, so this is exactly the old `memda-<id>` literal.
function _memdaAgentSessionId(id) {
  return S.memdaTranscript.resolveSessionTranscriptId(id, '', { roots: [S.MEMDA_SESSIONS_DIR] });
}

function _normalizeMemdaClientContextMessages(messages, { dropLastUser = false } = {}) {
  const raw = Array.isArray(messages) ? messages : [];
  const normalized = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const role = String(item.role || '').trim();
    if (role !== 'user' && role !== 'assistant') continue;
    const content = typeof item.content === 'string'
      ? item.content
      : (typeof item.text === 'string' ? item.text : '');
    const out = { role, content };
    const messageId = item.uuid || item.id || item.message_id || item.messageId || '';
    if (messageId) {
      out.id = messageId;
      out.uuid = messageId;
    }
    if (item.displayParentUuid !== undefined) out.parentUuid = item.displayParentUuid;
    else if (item.parentUuid !== undefined) out.parentUuid = item.parentUuid;
    else if (item.parent_uuid !== undefined) out.parentUuid = item.parent_uuid;
    const timestamp = item.timestamp || item.created_at || item.createdAt || '';
    if (timestamp) out.timestamp = timestamp;
    const model = item.model_id || item.model || '';
    if (model) {
      out.model = model;
      out.model_id = model;
    }
    if (Array.isArray(item.attachments) && item.attachments.length) {
      try {
        out.attachments = JSON.parse(JSON.stringify(item.attachments));
      } catch {
        out.attachments = item.attachments;
      }
    }
    if (content || out.attachments) normalized.push(out);
  }
  if (dropLastUser && normalized.length && normalized[normalized.length - 1].role === 'user') {
    normalized.pop();
  }
  return normalized.slice(-120);
}

function _resolveMemdaHistorySource(sessionOrId) {
  if (sessionOrId && typeof sessionOrId === 'object' && sessionOrId.type === 'memda') {
    return {
      ctmSessionId: sessionOrId.id,
      conversationSessionId: sessionOrId.id,
      agentSessionId: sessionOrId.agentSessionId || sessionOrId.chatSessionId || _memdaAgentSessionId(sessionOrId.id),
      chatSessionId: sessionOrId.chatSessionId || _memdaAgentSessionId(sessionOrId.id),
      jsonlPath: sessionOrId.jsonlPath || _memdaTranscriptPathForSession(sessionOrId.id, sessionOrId.chatSessionId),
      cwd: sessionOrId.cwd || '',
      title: sessionOrId.title || sessionOrId.label || '',
      model_id: sessionOrId.model_id || '',
      model_provider: sessionOrId.model_provider || '',
      createdAt: sessionOrId.createdAt || '',
      hostname: S.HOSTNAME,
    };
  }

  const requestedId = String(sessionOrId || '').trim();
  if (!requestedId) return null;
  const liveSession = S.sessions.get(requestedId);
  if (liveSession?.type === 'memda') return _resolveMemdaHistorySource(liveSession);

  let identity = null;
  try { identity = S.dbModule.getSessionIdentity(requestedId); } catch {}
  const ctmSessionId = identity?.ctm_session_id || requestedId;
  const provider = S.normalizeAgentType(identity?.ctm?.provider || identity?.primaryAgent?.provider || '');
  const task = loadMessages._taskForSession(ctmSessionId);
  const isMemda = provider === 'memda' || task?.type === 'memda' || !!task?.chat_session_id;
  if (!isMemda) return null;
  let titleInfo = null;
  try { titleInfo = S.dbModule.getSessionDisplayTitleInfo?.(ctmSessionId); } catch {}

  const agentRow = identity?.primaryAgent || null;
  const activeChatSessionId = String(task?.chat_session_id || '').trim();
  const activeAgentSessionId = activeChatSessionId || agentRow?.agent_session_id || _memdaAgentSessionId(ctmSessionId);
  const activeJsonlPath = activeChatSessionId
    ? _memdaTranscriptPathForSession(ctmSessionId, activeChatSessionId)
    : (agentRow?.jsonl_path || _memdaTranscriptPathForSession(ctmSessionId, ''));
  return {
    ctmSessionId,
    conversationSessionId: ctmSessionId,
    agentSessionId: activeAgentSessionId,
    chatSessionId: activeChatSessionId || activeAgentSessionId,
    jsonlPath: activeJsonlPath,
    cwd: identity?.ctm?.cwd || task?.cwd || agentRow?.project_path || '',
    title: titleInfo?.title || task?.label || identity?.ctm?.title || '',
    model_id: agentRow?.model || task?.model_id || '',
    model_provider: identity?.ctm?.provider === 'memda' ? '' : '',
    createdAt: identity?.ctm?.created_at || '',
    hostname: agentRow?.hostname || S.HOSTNAME,
  };
}

// The ONE
// importable jsonl for a memda CTM session, exposed to api-prompts.js's _importMemdaSessionFile
// via setMemdaImportAuthorityResolver (api-prompts.js cannot require server.js — that would be
// a cycle). Deliberately just a thin wrapper over _resolveMemdaHistorySource: same precedence
// (startup_tasks.chat_session_id's file, then the agent row, then the legacy path), no new
// resolution logic. Returns null on anything unresolvable — the caller treats null as "no
// authority to compare against" and imports proceed exactly as before.
function resolveMemdaImportAuthority(ctmSessionId) {
  let resolved = null;
  try { resolved = _resolveMemdaHistorySource(ctmSessionId); } catch { resolved = null; }
  if (!resolved || !resolved.jsonlPath) return null;
  return { jsonlPath: resolved.jsonlPath };
}

async function _resolveMemdaHistorySourceOffThread(sessionOrId) {
  if (sessionOrId && typeof sessionOrId === 'object') {
    return _resolveMemdaHistorySource(sessionOrId);
  }
  const requestedId = String(sessionOrId || '').trim();
  if (!requestedId) return null;
  const liveSession = S.sessions.get(requestedId);
  if (liveSession?.type === 'memda') return _resolveMemdaHistorySource(liveSession);

  const identity = await loadCursor._loadCompactSessionIdentityOffThread(requestedId);
  const provider = S.normalizeAgentType(
    identity?.ctmProvider
    || identity?.primaryProvider
    || identity?.scrollbackAgentType
    || '',
  );
  if (provider !== 'memda') return null;
  const ctmSessionId = String(identity?.ctmSessionId || requestedId);
  const agentSessionId = String(identity?.primaryAgentSessionId || _memdaAgentSessionId(ctmSessionId));
  const chatSessionId = String(identity?.scrollbackProviderResumeId || agentSessionId);
  return {
    ctmSessionId,
    conversationSessionId: ctmSessionId,
    agentSessionId,
    chatSessionId,
    jsonlPath: String(identity?.primaryJsonlPath || _memdaTranscriptPathForSession(ctmSessionId, chatSessionId)),
    cwd: String(identity?.ctmCwd || identity?.primaryProjectPath || identity?.scrollbackCwd || ''),
    title: '',
    model_id: '',
    model_provider: '',
    createdAt: '',
    hostname: S.HOSTNAME,
  };
}
async function _loadMemdaHistoryOffThread(jsonlPath, options = {}) {
  if (!jsonlPath) return [];
  return scheduleRecent._offthreadRead({
    breaker: S._memdaHistoryReadBreaker,
    op: 'loadMemdaCtmHistory',
    timeoutMs: S._MEMDA_HISTORY_READPOOL_TIMEOUT_MS,
    payload: { path: jsonlPath },
    onSuccess: (res) => Array.isArray(res) ? res : [],
    onFail: () => null,
  });
}

async function _loadMemdaTurnContextOffThread(jsonlPath, { parentUuid = null } = {}) {
  if (!jsonlPath) return { history: [], llmContext: [] };
  return scheduleRecent._offthreadRead({
    breaker: S._memdaHistoryReadBreaker,
    op: 'loadMemdaTurnContext',
    timeoutMs: S._MEMDA_HISTORY_READPOOL_TIMEOUT_MS,
    payload: { path: jsonlPath, parentUuid },
    onSuccess: (res) => (res && Array.isArray(res.history) && Array.isArray(res.llmContext)) ? res : null,
    onFail: () => null,
  });
}

async function _cacheMemdaSessionConversation(sessionOrId, history = null) {
  const source = _resolveMemdaHistorySource(sessionOrId);
  if (!source) return 0;
  try {
    const result = await notifyConversation.requestTargetedConversationImport(
      source.ctmSessionId || source.sessionId,
      'memda-cache-requested',
      { cursorOnly: false, priority: 'high' },
    );
    return Number(result?.imported || 0);
  } catch (e) {
    // REPORT: the submit path never awaits this, so its own
    // .catch only ever sees a synchronous-throw failure mode — this is the
    // real one (a rejected/livelocked targeted import) and must not go to
    // console-only, or it silently vanishes from the error sink rollup.
    S.errorSink.report('memda-session-cache', e, {
      sessionId: source.ctmSessionId || source.sessionId,
      reason: 'memda-cache-requested',
    });
    return 0;
  }
}

// Canonical Memda persistence is always source-file incremental. Callers may
// already hold a live/history projection for rendering or LLM context, but it
// must never be converted back into a snapshot write.
function _persistMemdaSessionOffThread(sessionId, source) {
  if (!source?.jsonlPath) return;
  notifyConversation.requestTargetedConversationImport(sessionId, 'memda-incremental-persist', {
    cursorOnly: false,
    priority: 'high',
  }).then((result) => {
    if (Number(result?.imported || 0) > 0) {
      notifyConversation._notifyConversationUpdated(sessionId, {
        reason: 'memda-incremental-persist',
        projectionChanged: true,
      });
    }
  }).catch((err) => {
    if (err && err.code !== 'CTM_DB_OWNER_WORKER_DEGRADED') {
      console.error('[memda-session] incremental persist failed:', err.message);
    }
  });
}

async function _refreshMemdaSessionIndex(session, history = null, overrides = {}) {
  if (!session || session.type !== 'memda') return;
  const id = session.id;
  const filePath = session.jsonlPath;
  const agentId = session.agentSessionId;
  const chatId = session.chatSessionId;
  const revision = session._memdaTranscriptRevision;
  const owner = S.getSession(id);
  const current = () => {
    const live = S.getSession(id);
    return session.id === id && session.jsonlPath === filePath
      && session.agentSessionId === agentId && session.chatSessionId === chatId
      && session._memdaTranscriptRevision === revision
      && (owner ? owner === session && live === owner : !live || live === session);
  };
  if (!current()) return;
  const persistedHistory = Array.isArray(history) ? history : null;
  const userCount = persistedHistory ? persistedHistory.filter((m) => m && m.role === 'user').length : 0;
  const firstUser = persistedHistory?.find((m) => m && m.role === 'user' && (m.content || m.text));
  try {
    const stats = await S._mainTranscriptReads.statPaths([filePath]);
    if (!current()) return;
    const st = stats?.get(filePath);
    if (!st || !st.exists || st.state === 'error') throw new Error('Memda transcript metadata unavailable');
    const modifiedAt = new Date(Math.round(st.mtimeMs)).toISOString();
    const agentSessionId = agentId || chatId || _memdaAgentSessionId(id);
    if (!current()) return;
    if (persistedHistory === null) {
      // Incomplete append receipts refresh only file metadata: never synthesize/reset history fields.
      await runCtm._runCtmDbWorkerOp('updateAgentSessionFileMetadata', {
        sessionId: agentSessionId, fileSize: st.size || 0, modifiedAt,
      });
    } else {
      await S.dbModule.upsertSession(id, {
        agentSessionId,
        provider: 'memda',
        cwd: session.cwd,
        projectPath: session.cwd,
        title: session.title || session.label,
        userRenamed: !!session.userRenamed,
        // Forward the stored SOURCE (falling back to the legacy flag), never a re-derived word.
        titleSource: session.titleSource || (session.userRenamed ? 'user' : ''),
        titleStatus: session.userRenamed ? 'user_renamed' : '',
        firstMessage: firstUser?.content || firstUser?.text || overrides.firstMessageFallback || '',
        jsonlPath: filePath,
        fileSize: st.size || 0,
        modifiedAt,
        model: overrides.model || session.model_id || '',
        userMsgCount: userCount || 0,
        hostname: S.HOSTNAME,
      });
    }
    if (!current()) return;
    session._memdaTranscriptFileSize = st.size || 0;
    session._memdaTranscriptModifiedAt = modifiedAt;
  } catch (e) {
    console.error('[memda-session] index update error:', e.message);
  }
}

// Budget-bounded structural truncation: walk `value` accumulating ~`budget.left` serialized bytes,
// then prune the rest (replace with a marker). The walk STOPS at the budget, so a huge object costs
// about the budget, NOT a full serialize. Used for OBJECT tool outputs (a string output
// is capped with a cheap length-check + slice instead). Mutates budget.left/.truncated.
function _capDisplayValue(value, budget) {
  if (budget.left <= 0) { budget.truncated = true; return '…[truncated]'; }
  if (typeof value === 'string') {
    if (value.length > budget.left) { const s = value.slice(0, budget.left); budget.left = 0; budget.truncated = true; return s + '…[truncated]'; }
    budget.left -= value.length; return value;
  }
  if (value == null || typeof value !== 'object') { budget.left -= 8; return value; }
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) {
      if (budget.left <= 0) { budget.truncated = true; out.push('…[truncated]'); break; }
      out.push(_capDisplayValue(value[i], budget));
    }
    return out;
  }
  const out = {};
  for (const k of Object.keys(value)) {
    if (budget.left <= 0) { budget.truncated = true; out.__truncated = true; break; }
    budget.left -= k.length + 4;
    out[k] = _capDisplayValue(value[k], budget);
  }
  return out;
}

function _capToolCallsForDisplay(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  // Shallow-clone + cap. Do NOT cloneToolCalls() here: that deep-clones (JSON.parse(JSON.stringify))
  // the multi-MB output before capping, moving the cost rather than removing it. A string output is
  // length-checked + sliced (cheap); an object output (e.g. a large session result) is
  // bounded-truncated so the multi-MB value never reaches the serialized payload.
  return toolCalls.map((tc) => {
    if (!tc || typeof tc !== 'object') return tc;
    const out = tc.output;
    if (typeof out === 'string') {
      if (out.length > S.MEMDA_DISPLAY_TOOL_OUTPUT_CAP) {
        return { ...tc, output: out.slice(0, S.MEMDA_DISPLAY_TOOL_OUTPUT_CAP), outputTruncated: true, outputFullBytes: out.length };
      }
      return { ...tc };
    }
    if (out && typeof out === 'object') {
      const budget = { left: S.MEMDA_DISPLAY_TOOL_OUTPUT_CAP, truncated: false };
      const capped = _capDisplayValue(out, budget);
      return budget.truncated ? { ...tc, output: capped, outputTruncated: true } : { ...tc };
    }
    return { ...tc };
  });
}

function _memdaPromptEntriesForSessionUi(history, baseIndex = 0) {
  const offset = Number.isFinite(Number(baseIndex)) ? Number(baseIndex) : 0;
  const entries = [];
  const rows = Array.isArray(history) ? history : [];
  for (let index = 0; index < rows.length; index++) {
    const m = rows[index];
    if (!m || m.role !== 'user') continue;
    const content = String(m.content || m.text || '');
    entries.push({
      historyIndex: Number.isFinite(Number(m.historyIndex)) ? Number(m.historyIndex) : offset + index,
      historyRowUuid: String(m.historyRowUuid || m.uuid || ''),
      content: content.length > 2000 ? content.slice(0, 2000) : content,
      timestamp: m.timestamp || m.created_at || m.createdAt || 0,
    });
  }
  return entries;
}

function _memdaSessionCreatedPayload(session, extra = {}) {
  if (!session || session.type !== 'memda') return null;
  const isChatSession = session.agentMode === 'chat' || session.taskType === 'chat';
  const titlePayload = pactiveSession._activeSessionTitlePayload(session);
  return {
    type: 'created',
    id: session.id,
    label: titlePayload.title || session.title || session.label,
    // The memda `created` frame carries the same `titleView` as every other
    // session payload; the legacy fields stay one release.
    titleView: titlePayload.titleView || resolveTitleView(
      { title: titlePayload.title || session.title || session.label || '', title_source: titlePayload.titleSource || '' },
      membershipForRow(session),
    ),
    title: titlePayload.title || session.title || session.label || '',
    aiTitle: titlePayload.aiTitle || '',
    displayTitle: titlePayload.displayTitle || titlePayload.title || session.title || session.label || '',
    titleSource: titlePayload.titleSource || '',
    titleStatus: titlePayload.titleStatus || '',
    titleStatusReason: titlePayload.titleStatusReason || '',
    titleUpdatedAt: titlePayload.titleUpdatedAt || '',
    renameName: titlePayload.renameName || '',
    userRenamed: !!(titlePayload.userRenamed || session.userRenamed),
    cwd: session.cwd,
    sessionType: 'memda',
    chatSessionId: session.chatSessionId || _memdaAgentSessionId(session.id),
    chat_session_id: session.chatSessionId || _memdaAgentSessionId(session.id),
    agentSessionId: session.agentSessionId || session.chatSessionId || _memdaAgentSessionId(session.id),
    agent_session_id: session.agentSessionId || session.chatSessionId || _memdaAgentSessionId(session.id),
    model_id: session.model_id || null,
    model_provider: session.model_provider || null,
    model_registry_id: session.model_registry_id || '',
    model_provider_id: session.model_provider_id || '',
    model_pinned: !!session.model_pinned,
    agentMode: session.agentMode,
    agentKind: session.agentKind,
    taskType: session.taskType,
    memda_chat_session: isChatSession,
    memdaChatSession: isChatSession,
    ...extra,
  };
}

function _sendMemdaSessionCreated(ws, session, extra = {}) {
  if (!ws || ws.readyState !== 1) return false;
  const payload = _memdaSessionCreatedPayload(session, extra);
  if (!payload) return false;
  wsOutbound._wsSend(ws, JSON.stringify(payload));
  return true;
}

// The `created` frame a DUPLICATE same-id create for an ALREADY LIVE native session
// is re-answered with. Byte-for-byte the frame the spawn path sends (lib/session-create/response.js's
// sendCreated): the SAME builder, the SAME `_sessionPayload` projection, the same arguments -- read
// off the LIVE session object instead of the spawn's locals. No attach, no snapshot, no
// client-list mutation, no state-sync subscription: the client attaches itself on `created`, exactly
// as it does after a fresh create (public/index.html's onCreated replaces the tab in place).
function _sendNativeSessionCreated(ws, session) {
  if (!ws || ws.readyState !== 1 || !session || typeof session !== 'object') return false;
  const cmd = session.cmd || session.shell || '';
  const createAgentType = session.agentType || S.detectAgentType(cmd);
  wsOutbound._wsSend(ws, JSON.stringify(S.buildCreatedSessionPayload({
    sessionPayload: sessionPayload._sessionPayload(session, { lightweight: true, stormSafe: true }),
    session,
    id: session.id,
    // The session's CURRENT pid. On a hosted PTY the adapter re-points `ptyProcess.pid` from the
    // wrapper to the real child once the host receipt lands, so this can differ from the pid the
    // first `created` named; the re-answer reports the live truth, not a replay.
    pid: session.ptyProcess.pid,
    cwd: session.cwd || '',
    cmd,
    args: Array.isArray(session.args) ? session.args : [],
    branch: session.branch ?? null,
    createAgentType,
    projectDirName: session._claudeProjectDir ? path.basename(session._claudeProjectDir) : null,
    getAgentCapabilities: S.getAgentCapabilities,
  })));
  return true;
}

// The open turn's activity card, for the NEWEST page of a history reply only while the session's turn is
// really in flight (`abortController` is set when a Memda turn starts and cleared when it ends). The v2
// store is text-only, so a reload would otherwise lose the card. Transient: appended to the outgoing
// page, never written to any store. Runs on the main loop: stat + incremental fold of the bytes appended
// since the last read of the cached fold (readMemdaCtmTurnSource's own cost), no full re-read.
function _memdaOpenTurnActivityForNewestPage(session, source, page) {
  const newest = page.mode === 'replace' && page.offset === 0 && !page.before && !page.around
    && page.hasMoreNewer !== true;
  if (!newest || !source?.jsonlPath || !session?.abortController) return null;
  try {
    return require('../../lib/memda-ctm-history').readMemdaOpenTurnActivity(source.jsonlPath, source.ctmSessionId);
  } catch (error) {
    // REPORT: the card is an enhancement; a fold failure must not fail the whole history reply.
    S.errorSink.report('memda-history:open-turn-activity', error, { sessionId: source.ctmSessionId });
    return null;
  }
}
function _reportMemdaFreshnessReadKeyMismatch(cursorSourceId, readSessionId) {
  const key = `${cursorSourceId}:${readSessionId}`;
  const now = Date.now();
  if (now - Number(S._memdaFreshnessReadKeyMismatchAt.get(key) || 0) < 60 * 60 * 1000) return;
  S._memdaFreshnessReadKeyMismatchAt.set(key, now);
  const error = new Error('Memda freshness cursor source does not match the durable history read key');
  error.code = 'CTM_MEMDA_FRESHNESS_READ_KEY_MISMATCH';
  S.errorSink.report('memda:freshness-read-key-mismatch', error, {
    cursorSourceId,
    readSessionId,
  });
}

function _memdaSessionRowsFreshness(source) {
  if (!source) {
    return {
      fresh: false, state: 'missing_source', cacheFresh: false,
      importedSize: 0, expectedSize: 0, lagBytes: 0, lagMs: 0, lagSeconds: 0,
    };
  }
  const readSessionId = String(source.ctmSessionId || source.id || '').trim();
  const ids = [
    readSessionId,
    source.agentSessionId,
    source.chatSessionId,
    source.conversationSessionId,
    source.id,
  ].map((id) => String(id || '').trim()).filter((id, index, values) => id && values.indexOf(id) === index);
  for (const id of ids) {
    const cursor = S.rowCursorRegistry.get(id);
    if (!cursor || Number(cursor.rowCount || 0) <= 0) continue;
    if (readSessionId && id !== readSessionId) {
      _reportMemdaFreshnessReadKeyMismatch(id, readSessionId);
    }
    const lag = S.projectionLagFromCursor(cursor);
    const expectedSize = lag.expectedBytes;
    const importedSize = lag.committedBytes;
    const lagBytes = lag.lagBytes;
    if (lagBytes === 0) {
      return {
        fresh: true,
        state: expectedSize > 0 ? 'fresh' : 'db_only',
        cacheFresh: true,
        importedSize,
        expectedSize,
        lagBytes,
        lagMs: lag.lagMs,
        lagSeconds: lag.lagSeconds,
      };
    }
    return {
      fresh: false,
      state: 'rows_behind_cursor',
      cacheFresh: false,
      importedSize,
      expectedSize,
      lagBytes,
      lagMs: lag.lagMs,
      lagSeconds: lag.lagSeconds,
    };
  }
  return {
    fresh: false,
    state: 'registry_unseeded',
    cacheFresh: false,
    importedSize: 0,
    expectedSize: 0,
    lagBytes: 0,
    lagMs: 0,
    lagSeconds: 0,
  };
}
function _scheduleMemdaSessionRowsCatchUp(source, reason = 'memda-session-rows-stale') {
  if (!source?.ctmSessionId || !source?.jsonlPath) return false;
  const key = source.ctmSessionId;
  if (S._memdaRowsCatchUpInFlight.has(key)) return false;
  S._memdaRowsCatchUpInFlight.add(key);
  setTimeout(async () => {
    try {
      const result = await notifyConversation.requestTargetedConversationImport(source.ctmSessionId, reason, {
        cursorOnly: false,
        priority: 'high',
      });
      if (Number(result?.imported || 0) > 0) {
        notifyConversation._notifyConversationUpdated(source.ctmSessionId, {
          reason,
          projectionChanged: true,
        });
      } else {
        // A zero-byte catch-up (nothing new to ingest) still owes a SEEDED cursor a
        // correction -- only a real ingest recomputes byte truth, so an idle session's
        // phantom seed lag would otherwise persist forever across a restart.
        const seededEntry = S.rowCursorRegistry.get(source.agentSessionId || source.ctmSessionId);
        if (seededEntry?.publicationKind === 'seed') {
          require('../../lib/transcript-store').reconcileSeededCursor(S.dbModule.getDomainDb('firehose'), {
            ctmSessionId: source.ctmSessionId,
            agentSessionId: source.agentSessionId,
            coreDb: S.dbModule.getDomainDb('core'),
          });
        }
      }
      try {
        S.telemetry.track('memda_session_rows_catchup_requested', {
          session_id: String(source.ctmSessionId || '').slice(0, 8),
          reason,
          imported: Number(result?.imported || 0),
          has_more: result?.hasMore === true,
        });
      } catch {}
    } catch (e) {
      console.error('[memda-session] background row catch-up failed:', e.message);
    } finally {
      S._memdaRowsCatchUpInFlight.delete(key);
    }
  }, 0).unref?.();
  return true;
}
// A non-catching-up fresh page for the session means its lag episode (if any) has closed --
// reset so the NEXT lag episode records its own fresh firstSeenMs instead of inheriting a
// stale one from a previous, already-resolved episode.
function _resetMemdaHistoryCatchUpEpisode(id) {
  if (id) S._memdaHistoryCatchUpEpisodes.delete(id);
}

// Both maps above are otherwise only-growing --
// _resetMemdaHistoryCatchUpEpisode covers the normal close-of-episode path (fresh page,
// session delete, WS detach) but a session that never closes its episode cleanly (crash,
// dropped socket the close handler never fires for) still leaks. Bound both maps with a
// shared idle-TTL sweep: an entry not touched in idleMs is stale enough to drop regardless
// of how its episode ended. Scheduled once at module init, unref'd so it never holds the
// process open.
function _sweepMemdaHistoryCatchUpEpisodes(now = Date.now(), idleMs = 600_000) {
  for (const [id, episode] of S._memdaHistoryCatchUpEpisodes) {
    if (now - episode.lastTouchedMs >= idleMs) S._memdaHistoryCatchUpEpisodes.delete(id);
  }
  for (const [id, lastAt] of S._memdaHistoryCursorExpiredDiagnosticAt) {
    if (now - lastAt >= idleMs) S._memdaHistoryCursorExpiredDiagnosticAt.delete(id);
  }
}

function _syncMemdaDurableRowsAfterTurn(session, reason = 'memda-turn-finished') {
  if (!session || !session.id) return;
  const key = session.id;
  if (S._memdaTurnCloseSyncInFlight.has(key)) return;
  S._memdaTurnCloseSyncInFlight.add(key);
  (async () => {
    try {
      const source = _resolveMemdaHistorySource(session);
      if (!source || !source.jsonlPath) return;
      await notifyConversation.requestTargetedConversationImport(source.ctmSessionId, reason, {
        cursorOnly: false,
        priority: 'high',
      });
      notifyConversation._notifyConversationUpdated(source.ctmSessionId, { reason });
    } catch (e) {
      console.error('[memda-session] turn-close durable sync failed:', e && e.message);
    } finally {
      S._memdaTurnCloseSyncInFlight.delete(key);
    }
  })();
}

async function _handleMemdaProjectionReadResult(sessionId, window) {
  const inlineRepairManifest = window?.projection?._inlineRepairManifest || null;
  if (window?.projection && Object.prototype.hasOwnProperty.call(
    window.projection, '_inlineRepairManifest'
  )) {
    delete window.projection._inlineRepairManifest;
  }
  if (inlineRepairManifest) {
    void runCtm._runCtmDbWorkerOp('persistMemdaProjectionManifest', {
      sessionId,
      manifest: inlineRepairManifest,
    }, {
      timeoutMs: 5000,
      priority: 'high',
      requestClass: 'interactive',
    }).catch((error) => {
      S.errorSink.report('memda-history:inline-repair-persist', error, { sessionId });
      runCtm._scheduleMemdaProjectionRepair(sessionId, 'memda-history-inline-repair-persist-failed');
    });
  }
  const { shouldForceStructuralRebuild, structuralRepairDispatchOptions } = require('../../lib/memda-structural-repair');
  const rowGeneration = Number(window?.projection?.rowGeneration || 0);
  if (shouldForceStructuralRebuild(window?.projection || {})) {
    try {
      // Bulk op → low lane only (see structuralRepairDispatchOptions); the read
      // that triggered this is a viewed one, so keep the interactive request class.
      const batch = await runCtm._runCtmDbWorkerOp('repairMemdaHistoryProjectionManifests', {
        sessionId,
        limit: 1,
        force: true,
        forceEvidence: true,
      }, {
        timeoutMs: 30_000,
        ...structuralRepairDispatchOptions({ viewed: true }),
      });
      const rebuilt = batch?.results?.[0];
      if (rebuilt) {
        window.projection = {
          ...window.projection,
          valid: rebuilt.valid === true,
          status: String(rebuilt.status || window.projection.status),
          error: rebuilt.valid === true ? '' : String(rebuilt.error || window.projection.error || ''),
          epoch: Number(rebuilt.projectionEpoch || window.projection.epoch || 0),
          rowGeneration: Number(rebuilt.rowGeneration || rowGeneration),
          rowCount: Number(rebuilt.rowCount || window.projection.rowCount || 0),
          diagnostics: rebuilt.diagnostics || {
            ...(window.projection.diagnostics || {}),
            forcedRebuild: { rowGeneration, at: new Date().toISOString() },
          },
        };
      }
    } catch (error) {
      runCtm._scheduleMemdaProjectionRepair(sessionId, 'memda-history-viewed-structural-retry', {
        force: true,
        viewed: true,
      });
      S.errorSink.report('memda-history:forced-structural-rebuild', error, { sessionId, rowGeneration });
    }
  }
  if (Number(window?.total) > 0 && (window?.projection?.revalidating === true
      || window?.projection?.staleReason === 'projection_manifest_missing'
      || window?.projection?.staleReason === 'projection_manifest_stale'
      || window?.projection?.error === 'projection_manifest_missing'
      || window?.projection?.error === 'projection_manifest_stale'
      || window?.projection?.valid === false)) {
    runCtm._scheduleMemdaProjectionRepair(sessionId, 'memda-history-projection-read-repair');
  }
  return window;
}

function _formatRetryDuration(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}s`;
}

function _shortMemdaReadyError(err) {
  const code = err?.code ? `${err.code}: ` : '';
  return `${code}${String(err?.message || err || 'Memda unavailable')}`.slice(0, 240);
}

function _friendlyMemdaReadyFailure(err) {
  if (!S.isRetriableMemdaReadyError(err) && !err?.memdaReadyRetryExhausted) {
    return err?.message || 'Memda chat failed';
  }
  const waited = _formatRetryDuration(err?.memdaReadyElapsedMs || S.MEMDA_CHAT_READY_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0));
  const detail = _shortMemdaReadyError(err);
  return `Memda is not ready after waiting ${waited}. Your message was saved and no model call was started. Start or restart Memda, then send it again. (${detail})`;
}
exports._memdaTranscriptPathForSession = _memdaTranscriptPathForSession;
exports._normalizeMemdaClientContextMessages = _normalizeMemdaClientContextMessages;
exports._resolveMemdaHistorySource = _resolveMemdaHistorySource;
exports.resolveMemdaImportAuthority = resolveMemdaImportAuthority;
exports._resolveMemdaHistorySourceOffThread = _resolveMemdaHistorySourceOffThread;
exports._loadMemdaHistoryOffThread = _loadMemdaHistoryOffThread;
exports._loadMemdaTurnContextOffThread = _loadMemdaTurnContextOffThread;
exports._cacheMemdaSessionConversation = _cacheMemdaSessionConversation;
exports._persistMemdaSessionOffThread = _persistMemdaSessionOffThread;
exports._refreshMemdaSessionIndex = _refreshMemdaSessionIndex;
exports._capDisplayValue = _capDisplayValue;
exports._capToolCallsForDisplay = _capToolCallsForDisplay;
exports._memdaPromptEntriesForSessionUi = _memdaPromptEntriesForSessionUi;
exports._memdaSessionCreatedPayload = _memdaSessionCreatedPayload;
exports._sendMemdaSessionCreated = _sendMemdaSessionCreated;
exports._sendNativeSessionCreated = _sendNativeSessionCreated;
exports._memdaOpenTurnActivityForNewestPage = _memdaOpenTurnActivityForNewestPage;
exports._reportMemdaFreshnessReadKeyMismatch = _reportMemdaFreshnessReadKeyMismatch;
exports._memdaSessionRowsFreshness = _memdaSessionRowsFreshness;
exports._scheduleMemdaSessionRowsCatchUp = _scheduleMemdaSessionRowsCatchUp;
exports._resetMemdaHistoryCatchUpEpisode = _resetMemdaHistoryCatchUpEpisode;
exports._sweepMemdaHistoryCatchUpEpisodes = _sweepMemdaHistoryCatchUpEpisodes;
exports._syncMemdaDurableRowsAfterTurn = _syncMemdaDurableRowsAfterTurn;
exports._handleMemdaProjectionReadResult = _handleMemdaProjectionReadResult;
exports._formatRetryDuration = _formatRetryDuration;
exports._shortMemdaReadyError = _shortMemdaReadyError;
exports._friendlyMemdaReadyFailure = _friendlyMemdaReadyFailure;
