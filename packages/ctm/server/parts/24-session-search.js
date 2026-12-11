const S = require('../state');
const handleMemda = require('./04-handle-memda');
const runCtm = require('./06-run-ctm');
const recentSession = require('./16-recent-session');
const scheduleRecent = require('./17-schedule-recent');
const loadMessages = require('./23-load-messages');
const broadcastAnalysis = require('./25-broadcast-analysis');
const { resolveTitleView, membershipForRow } = require('../../lib/session-title/policy');
// The SAME never-throw selector clear the permanent-delete route uses, so every permanent
// deletion path drops the session's GitHub account selection immediately.
// The bulk clean-empty clear for a session's GitHub account selector:
// lib/github-session-wiring.js is NOT required at boot. This file's only use of it is the
// clean-empty clear below, so it is loaded on the first clean-empty pass that needs it
// (memoized getter, literal specifier).
let _githubSessionWiring = null;
const githubSessionWiring = () => (_githubSessionWiring ||= require('../../lib/github-session-wiring'));



async function apiCleanEmptySessions(req, res) {
  let cleaned = 0;
  let allRows = [];
  let sessionsMap = {};
  try {
    const catalog = await scheduleRecent._readSessionCatalogOffThread('clean-empty');
    allRows = catalog.rows;
    sessionsMap = await recentSession.buildSessionRowLookup(allRows, catalog.providerChildMappings);
  } catch (e) {
    console.error('[clean-empty] sessionsMap build error:', e.message);
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
    res.end(JSON.stringify({ error: 'Session catalog is busy; retry shortly' }));
    return;
  }

  // 1. Trash empty JSONL files on disk (move, never unlink -- session-transcript-trash.js).
  // Walk + parse off the main thread: a null batch means the
  // read pool is unavailable, so we defer rather than parse synchronously on main.
  const allFiles = await S.getAllSessionFilesAsyncOnMain();
  const CLEAN_EMPTY_PARSE_BATCH_SIZE = 16;
  const cleanEmptyIsPrimary = S.isPrimaryInstance({ configDir: S.CONFIG_DIR });
  const cleanEmptySafeRoots = loadMessages._safeSessionArtifactRootPaths();
  let transcriptsTrashed = 0;
  let transcriptsKept = 0;
  let identityKept = 0;
  for (let start = 0; start < allFiles.length; start += CLEAN_EMPTY_PARSE_BATCH_SIZE) {
    const batch = allFiles.slice(start, start + CLEAN_EMPTY_PARSE_BATCH_SIZE)
      .map(({ filePath, projectPath, projectEntry }) => ({ filePath, projectPath, projectEntry }));
    const results = await scheduleRecent._parseSessionMetaBatchOffThread(batch);
    if (results === null) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
    const sessionIdByPath = new Map(results.filter(r => r?.filePath && r.parsed?.sessionId).map(r => [r.filePath, r.parsed.sessionId]));
    for (const filePath of S.selectSafelyEmptyFiles(results, sessionsMap)) {
      const dirPath = filePath.replace(/\.jsonl$/, '');
      const trashResult = await S.sessionTranscriptTrash.trashSessionArtifacts({
        paths: [filePath, dirPath], roots: cleanEmptySafeRoots, reason: 'clean-empty',
        ctmSessionId: sessionIdByPath.get(filePath) || null, isPrimary: cleanEmptyIsPrimary, trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT,
      });
      transcriptsTrashed += trashResult.trashed;
      transcriptsKept += trashResult.kept;
      if (trashResult.trashed > 0) cleaned++;
    }
  }

  // 2. Delete empty DB-only sessions (ctm_sessions rows with no conversation
  // content and no remaining JSONL file). Without this, starred-but-empty
  // sessions keep showing in the list with no way to remove them in bulk.
  let fileStats;
  try {
    fileStats = await S._mainTranscriptReads.statPaths(recentSession._recentTranscriptPathsForRows(allRows), { requireAvailable: true });
  } catch (e) {
    console.error('[clean-empty] transcript metadata unavailable:', e.message);
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
    res.end(JSON.stringify({ deferred: true, retry: true }));
    return;
  }
  let cleanEmptyTrashIndex;
  try { cleanEmptyTrashIndex = S.loadTrashIndex(S.SESSION_TRANSCRIPT_TRASH_ROOT); } catch { /* expected: unreadable trash -> guard_error keeps every row */ }
  try {
    for (const row of allRows) {
      const paths = recentSession._recentTranscriptPathsForRows([row]);
      if (paths.some((p) => !fileStats.get(p) || fileStats.get(p).state === 'error')) continue;
      const session = recentSession._recentSessionFromDbRow(row, { fileStats });
      if (!session.isEmpty) continue;
      // Logical archives and normalized Desktop backing paths retain the row just like plain files.
      if (paths.some((p) => fileStats.get(p).exists)) continue;
      // Skip active sessions (currently running)
      if (S.sessions.has(row.id)) continue;
      // Delete only a TRUE ghost: stored text, pin, manifest row or trash entry keeps it.
      if (!S.isTrueGhost(S.dbModule.getDb(), { ctmSessionId: row.id, agentSessionId: '', jsonlPath: row.jsonl_path || '' }, { textDb: S.dbModule.dbFor('conversation_text_items_v2'), trashIndex: cleanEmptyTrashIndex }).ghost) { identityKept++; continue; }
      try {
        await S.dbModule.deleteCtmSession(row.id);
        S.agentSessionKernel.forgetSession(row.id);
        S.sessionDiagnostics.clear(row.id); // Session fully deleted -- ring must not outlive it
        // Clear the session's GitHub account SELECTOR right
        // after the canonical row is gone, through the SAME never-throw helper the permanent-delete
        // route calls -- so a bulk clean-empty can never leave a selector pointing at a deleted
        // session. It holds no DB handle, runs after the awaited delete, and a clear failure is one
        // bounded diagnostic (the boot reconciliation sweeps it), never a mislabelled delete error.
        await githubSessionWiring().clearDeletedGithubSelection(S.githubSessionService || null, row.id);
        cleaned++;
      } catch (e) {
        console.error('[clean-empty] deleteCtmSession error:', e.message);
      }
    }
  } catch (e) {
    console.error('[clean-empty] DB cleanup error:', e.message);
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, cleaned, transcriptsTrashed, transcriptsKept, identityKept }));
}

function _emptySessionSearchResponse(query = '', limit = 50) {
  return {
    results: [],
    total: 0,
    mode: 'smart',
    query: { normalized: query, terms: [], descriptive: false },
    sources: { analysisFts: 0, messageFts: 0, transcriptEvents: 0, ids: 0, metadata: 0, codex: 0, semantic: 0 },
    semantic: _skippedSessionSearchSemanticStatus(),
    degraded: { ftsCorpus: 'ok', message: null },
    limit,
  };
}

// Classify why the off-thread FTS corpus op failed so the response can surface a
// visible degraded marker instead of silently returning metadata-only, HTTP 200 results.
function _classifySessionSearchFtsCorpusError(error) {
  if (error?.code === 'CTM_READ_POOL_OUTPUT_TOO_LARGE') return 'output-too-large';
  const message = String(error?.message || '');
  if (message.includes('timed out') || error?.code === 'CTM_READ_POOL_REQUEST_EXPIRED') return 'timeout';
  return 'error';
}

function _skippedSessionSearchSemanticStatus(error = null) {
  return {
    attempted: false,
    available: false,
    runtimeAvailable: false,
    model: null,
    embeddedSessions: 0,
    error,
  };
}

function _sessionSearchPlan(qLookup, rawQuery = qLookup) {
  const rawTerms = String(qLookup || '')
    .split(/\s+/)
    .map(t => t.replace(/^[$/]+/, '').replace(/[^a-z0-9_-]/gi, '').toLowerCase())
    .filter(t => t.length >= 2);
  const significant = rawTerms
    .filter(t => t.length >= 3 && !S.SESSION_SEARCH_STOP_WORDS.has(t))
    .slice(0, 10);
  const terms = significant.length >= 2 ? significant : rawTerms.slice(0, 10);
  return {
    rawTerms,
    terms,
    descriptive: rawTerms.length >= 4 || significant.length >= 3,
    phrases: S.SessionSearchGrammar.parseSearchQuery(rawQuery).phrases,
  };
}

function _dedupeSearchRows(rows, idKey = 'session_id') {
  const byId = new Map();
  for (const row of rows || []) {
    const id = row?.[idKey] || row?.rowid;
    if (!id || byId.has(id)) continue;
    byId.set(id, row);
  }
  return Array.from(byId.values());
}

function _analysisFtsSearchRows(rows) {
  return _dedupeSearchRows(rows, 'session_id');
}

async function _searchSessionFtsCorpusOffThread(qLookup, plan, limit) {
  const eventLimit = Math.max(50, Math.min(500, (Number(limit) || 50) * 8));
  const key = JSON.stringify([qLookup, plan.terms, !!plan.descriptive, eventLimit]);
  const now = Date.now();
  const cached = S._sessionSearchFtsCache.get(key);
  if (cached && (now - cached.at) < S._SESSION_SEARCH_FTS_CACHE_TTL_MS) return cached.value;
  const active = S._sessionSearchFtsInFlight.get(key);
  if (active) return active;

  let request = null;
  request = (async () => {
    try {
      const result = await runCtm._runReadPoolOp('searchSessionFtsCorpus', {
        dbPath: S.dbModule.getDbPath(),
        query: qLookup,
        terms: plan.terms,
        descriptive: plan.descriptive,
        messageLimit: 50,
        eventLimit,
        referenceTerms: _sessionReferenceSqlTerms(S.SessionSearchUtils.parseSessionIdentityQuery(qLookup)),
        referenceLimit: Math.max(25, Math.min(500, (Number(limit) || 50) * 8)),
        telemetryReason: 'session-search',
      }, { heavy: true, timeoutMs: Math.max(3000, Number(process.env.CTM_SEARCH_DB_TIMEOUT_MS) || 15000) });
      const value = {
        messageRows: Array.isArray(result?.messageRows) ? result.messageRows : [],
        eventRows: Array.isArray(result?.eventRows) ? result.eventRows : [],
        analysisFtsRows: Array.isArray(result?.analysisFtsRows) ? result.analysisFtsRows : [],
        analysisRows: Array.isArray(result?.analysisRows) ? result.analysisRows : [],
        conversationRows: Array.isArray(result?.conversationRows) ? result.conversationRows : [],
        referenceRows: Array.isArray(result?.referenceRows) ? result.referenceRows : [],
        ftsLagRows: Math.max(0, Number(result?.ftsLagRows) || 0),
        degraded: { ftsCorpus: 'ok', message: null },
      };
      // Only a SUCCESSFUL corpus read is cached — a failure must not be served for the
      // remainder of the TTL as though it were a real (empty) result. See the catch below,
      // which returns without ever touching _sessionSearchFtsCache.
      S._sessionSearchFtsCache.delete(key);
      S._sessionSearchFtsCache.set(key, { at: Date.now(), value });
      while (S._sessionSearchFtsCache.size > S._SESSION_SEARCH_FTS_CACHE_MAX) {
        S._sessionSearchFtsCache.delete(S._sessionSearchFtsCache.keys().next().value);
      }
      return value;
    } catch (error) {
      console.error('[search] off-thread FTS corpus unavailable:', error.message);
      return {
        messageRows: [], eventRows: [], analysisFtsRows: [], analysisRows: [],
        conversationRows: [], referenceRows: [], ftsLagRows: 0,
        degraded: {
          ftsCorpus: _classifySessionSearchFtsCorpusError(error),
          message: String(error?.message || error),
        },
      };
    } finally {
      if (S._sessionSearchFtsInFlight.get(key) === request) S._sessionSearchFtsInFlight.delete(key);
    }
  })();
  S._sessionSearchFtsInFlight.set(key, request);
  return request;
}

function _conversationSearchSessionFromRow(row) {
  const id = String(row?.ctm_session_id || '').trim();
  if (!id) return null;
  // The ONE resolver; the legacy fields stay for old clients.
  const titleView = resolveTitleView(row);
  const displayTitle = titleView.text || id.slice(0, 8);
  const provider = S.normalizeAgentType(row?.model_provider || '') || undefined;
  return {
    id,
    sessionId: id,
    project: row.project_path || '',
    projectEntry: row.project_path ? recentSession.encodeProjectEntry(row.project_path) : '',
    cwd: row.project_path || '',
    firstMessage: row.first_message || '',
    titleView,
    title: row.title || '',
    aiTitle: row.title || '',
    titleSource: titleView.source,
    displayTitle,
    isEmpty: false,
    userMsgCount: maxUserMsgCount(row.user_msg_count),
    modifiedAt: row.imported_at || row.session_created_at || '',
    fileModifiedAt: row.imported_at || '',
    timestamp: row.session_created_at || row.imported_at || '',
    version: '',
    gitBranch: row.git_branch || '',
    fileSize: row.file_size || 0,
    agent: provider,
    model: row.model_id || '',
    modelProvider: row.model_provider || '',
    hostname: row.hostname || S.HOSTNAME,
    provisionalId: id,
    agentSessionIds: [],
    agentSessions: [],
  };
}

function _loadSearchCorpusSessions(dbRows, dbSessionsMap, conversationRows = []) {
  const allSessions = [];
  const allSessionIds = new Set();

  for (const row of dbRows || []) {
    const session = recentSession._dbOnlySearchSessionFromRow(row);
    if (!session?.sessionId) continue;
    allSessions.push(session);
    for (const id of S.SessionSearchUtils.getSearchableSessionIds(session)) allSessionIds.add(id);
  }

  for (const row of conversationRows) {
    const id = String(row?.ctm_session_id || '').trim();
    if (!id || allSessionIds.has(id)) continue;
    if (dbSessionsMap && dbSessionsMap[id]) continue;
    const session = _conversationSearchSessionFromRow(row);
    if (!session) continue;
    allSessions.push(session);
    allSessionIds.add(id);
  }

  return { allSessions, allSessionIds };
}

function _searchResultTitleFields({ analysis, raw, dbRow, stripTags }) {
  const clean = (value) => {
    const s = String(value || '');
    return stripTags ? stripTags(s) : s.replace(/\s+/g, ' ').trim();
  };
  const userRenamed = !!(dbRow?.user_renamed || raw?.userRenamed);
  // The ONE resolver names the hit; the legacy fields are derived from it.
  const titleView = resolveTitleView({
    title: dbRow?.title || raw?.title || '',
    title_source: dbRow?.title_source !== undefined ? dbRow.title_source : raw?.titleSource,
    user_renamed: dbRow?.user_renamed !== undefined ? dbRow.user_renamed : raw?.userRenamed,
    rename_name: raw?.renameName || raw?.rename_name || '',
    first_message: raw?.firstMessage || raw?.first_message || '',
    last_user_content: raw?.lastUserContent || raw?.last_user_content || '',
    first_assistant_text: raw?.firstAssistantText || raw?.first_assistant_text || '',
    program: raw?.program,
    agentRole: raw?.agentRole,
  }, membershipForRow(raw));
  const text = clean(titleView.text);
  const analysisTitle = clean(analysis?.title || '');
  const shown = text || analysisTitle;
  return {
    titleView: { ...titleView, text, base: clean(titleView.base) },
    // `title`/`displayTitle` may fall back to the analysis title as a last resort, but `aiTitle`
    // never does — an analysis title is not canonical identity (the long-standing contract here).
    title: shown,
    aiTitle: text,
    displayTitle: shown,
    analysisTitle,
    userRenamed,
  };
}

function _sessionSearchSemanticStatus(attempted, error = null, snapshot = {}) {
  const model = snapshot.model || snapshot.embeddingModel || null;
  const embeddedSessions = Math.max(0, Number(snapshot.embeddedSessions) || 0);
  const runtimeAvailable = snapshot.runtimeAvailable === true;
  return {
    attempted: !!attempted,
    available: runtimeAvailable && embeddedSessions > 0,
    runtimeAvailable,
    model,
    embeddedSessions,
    error: error || snapshot.embeddingError || null,
  };
}
function _apiSessionSearchStatus(res) {
  const finish = (counts, stale = false) => {
    const semantic = _sessionSearchSemanticStatus(false, null, counts);
    const status = {
      fts5: !!counts.fts5,
      embeddings: semantic.available,
      embeddingModel: semantic.model,
      embeddingStats: semantic,
      embeddedSessions: semantic.embeddedSessions,
      totalSessions: Math.max(0, Number(counts.totalSessions) || 0),
      messageFts: !!counts.messageFts,
      // Light standup-deep-search observability, folded onto this existing
      // search-related diagnostics endpoint rather than minting a new one.
      standupSearch: S._standupSearchMetrics.snapshot(),
      ...(stale ? { stale: true } : {}),
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status));
    return status;
  };
  return Promise.resolve().then(() => runCtm._runReadPoolOp('sessionSearchStatus', {
    dbPath: S.dbModule.getDbPath(),
    model: '',
  }, {
    timeoutMs: Math.max(1000, Number(process.env.CTM_SEARCH_STATUS_READPOOL_TIMEOUT_MS) || 5000),
  })).then((counts) => {
    S._sessionSearchStatusLastGood = counts;
    return finish(counts, false);
  }).catch((error) => {
    S._degradedOperations.degradeInsteadOfMain('sessionSearchStatus', S._sessionSearchStatusLastGood, error?.code || 'read_pool_unavailable');
    return finish(S._sessionSearchStatusLastGood || {
      totalSessions: 0,
      fts5: false,
      messageFts: false,
      embeddedSessions: 0,
    }, true);
  });
}

async function _semanticSessionSearch(qLookup, limit, analysisMap, sessionMap, dbSessionsMap, stripTags) {
  if (Date.now() < S._ctmSemanticSearchDisabledUntil) {
    return {
      vectorScored: [],
      semantic: _skippedSessionSearchSemanticStatus('semantic search cooling down after timeout'),
    };
  }
  if (S._ctmSemanticSearchInFlight) {
    return {
      vectorScored: [],
      semantic: _skippedSessionSearchSemanticStatus('semantic search already in progress'),
    };
  }

  S._ctmSemanticSearchInFlight = true;
  try {
    const result = await runCtm._runReadPoolOp('searchSessionVectors', {
      dbPath: S.dbModule.getDbPath(),
      query: qLookup,
      limit: Math.max(50, Number(limit) || 50),
    }, { timeoutMs: S.CTM_SEARCH_SEMANTIC_TIMEOUT_MS });
    const semantic = _sessionSearchSemanticStatus(true, result?.error || null, result);
    if (!semantic.runtimeAvailable || semantic.embeddedSessions <= 0 || !Array.isArray(result?.rows)) {
      return { vectorScored: [], semantic };
    }
    const vecResults = result.rows;
    const vectorScored = [];
    for (const vr of vecResults) {
      const sourceSessionId = vr.entity_id;
      const vDbRow = dbSessionsMap ? dbSessionsMap[sourceSessionId] : null;
      const sessionId = recentSession._canonicalSearchSessionId(sourceSessionId, dbSessionsMap);
      const a = analysisMap.get(sourceSessionId) || analysisMap.get(sessionId);
      if (!a) continue;
      const raw = sessionMap.get(sessionId) || sessionMap.get(sourceSessionId);
      const titleFields = _searchResultTitleFields({ analysis: a, raw, dbRow: vDbRow, stripTags });
      const vAgentSessions = vDbRow ? recentSession._apiAgentSessionsFromDbRow(vDbRow, { useFileStats: false }) : (raw?.agentSessions || []);
      const vPrimaryAgent = vDbRow ? recentSession._primaryApiAgentSession(vDbRow, vAgentSessions) : null;
      vectorScored.push({
        id: sessionId,
        sessionId,
        project: a.project || raw?.project || '',
        projectEntry: raw?.projectEntry || '',
        cwd: raw?.cwd || a.project || '',
        firstMessage: a.first_message || raw?.firstMessage || '',
        titleView: titleFields.titleView,
        titleSource: titleFields.titleView.source,
        title: titleFields.title,
        aiTitle: titleFields.aiTitle,
        displayTitle: titleFields.displayTitle,
        analysisTitle: titleFields.analysisTitle,
        userRenamed: titleFields.userRenamed,
        isEmpty: false,
        userMsgCount: maxUserMsgCount(a.message_count, raw?.userMsgCount),
        modifiedAt: raw?.modifiedAt || a.session_modified_at || '',
        timestamp: raw?.modifiedAt || a.session_modified_at || '',
        version: raw?.version || '',
        gitBranch: raw?.gitBranch || '',
        fileSize: raw?.fileSize || 0,
        agent: vDbRow?.provider || vPrimaryAgent?.provider || raw?.agent || undefined,
        provisionalId: vDbRow?.id && vDbRow.id !== sourceSessionId ? vDbRow.id : undefined,
        agentSessionIds: recentSession.dbRowAgentSessionIds(vDbRow),
        agentSessionId: vPrimaryAgent && vPrimaryAgent.agentSessionId !== vDbRow?.id ? vPrimaryAgent.agentSessionId : undefined,
        agentSessions: vAgentSessions,
        _matchField: 'semantic',
        _matchSnippet: stripTags(a.summary || a.title || '').slice(0, 140),
        _semanticDistance: vr.distance,
      });
    }
    return { vectorScored, semantic };
  } catch (e) {
    if (String(e.message || '').includes('timed out')) {
      S._ctmSemanticSearchDisabledUntil = Date.now() + S.CTM_SEARCH_SEMANTIC_COOLDOWN_MS;
    }
    console.error('[search] Semantic search error (non-fatal):', e.message);
    return { vectorScored: [], semantic: _sessionSearchSemanticStatus(true, e.message) };
  } finally {
    S._ctmSemanticSearchInFlight = false;
  }
}


function apiSessionSearch(req, res, url) {
  const q = (url.searchParams.get('q') || '').trim();
  const limit = url.searchParams.get('limit') || '50';
  // The same owner contract as /api/recent-sessions — `self` drops foreign-owned hits
  // before the limit; absent keeps today's answer; anything else is a client bug, not a query.
  const owner = S.sessionMessagesApi.normalizeOwnerFilter(url.searchParams.get('owner'));
  if (!owner.ok) return handleMemda.sendJsonResponse(res, 400, { error: 'owner_invalid' });
  S.sessionMessagesApi.buildSessionSearchResponse(q, { limit, owner: owner.owner }).then((payload) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  }).catch((e) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
}

function _groupMessageResults(msgResults, dbSessionsMap = null, plan = null) {
  return S.SessionSearchFusion.groupMessageResults(msgResults, {
    canonicalize: sessionId => recentSession._canonicalSearchSessionId(sessionId, dbSessionsMap),
    plan,
  });
}

function maxUserMsgCount(...values) {
  return Math.max(0, ...values.map(v => Number(v) || 0));
}

function _likeSearchMetadata(allSessions, terms, stripTags, exactQuery = '', phrases = []) {
  const results = [];
  for (const s of allSessions) {
    // Metadata matches remain important even when a session has analysis rows.
    // FTS/message hits can be incidental, while title/path hits often reflect
    // exactly what the user is trying to recover.
    const fields = {
      title: {
        text: s.aiTitle || s.title || '',
        weight: S.SessionSearchUtils.SEARCH_LIKE_FIELD_WEIGHTS.TITLE,
      },
      firstMessage: {
        text: s.firstMessage || '',
        weight: S.SessionSearchUtils.SEARCH_LIKE_FIELD_WEIGHTS.FIRST_MESSAGE,
      },
      project: {
        text: s.project || '',
        weight: S.SessionSearchUtils.SEARCH_LIKE_FIELD_WEIGHTS.PATH,
      },
      gitBranch: {
        text: s.gitBranch || '',
        weight: S.SessionSearchUtils.SEARCH_LIKE_FIELD_WEIGHTS.PATH,
      },
    };

    let score = 0;
    let matchField = '';
    let matchSnippet = '';
    const titleText = s.aiTitle || s.title || '';
    const grade = S.SessionSearchUtils.titleMatchGrade(
      titleText,
      exactQuery || terms.join(' '),
      { phrases },
    );
    const titleClass = grade.grade === S.SessionSearchUtils.TITLE_GRADE.EXACT
      || grade.grade === S.SessionSearchUtils.TITLE_GRADE.STEM_EXACT
      ? (grade.grade === S.SessionSearchUtils.TITLE_GRADE.EXACT ? 'exact' : 'near')
      : grade.grade === S.SessionSearchUtils.TITLE_GRADE.NONE ? 'none' : 'contains';

    for (const term of terms) {
      for (const [fname, { text, weight }] of Object.entries(fields)) {
        const idx = text.toLowerCase().indexOf(term);
        if (idx >= 0) {
          score += weight;
          if (!matchField || weight > (fields[matchField]?.weight || 0)) {
            matchField = fname;
            const start = Math.max(0, idx - 40);
            const end = Math.min(text.length, idx + term.length + 60);
            matchSnippet = stripTags((start > 0 ? '...' : '') + text.slice(start, end).trim() + (end < text.length ? '...' : ''));
          }
        }
      }
    }

    if (score > 0) {
      results.push({
        ...s,
        id: s.sessionId,
        aiTitle: s.aiTitle || s.title,
        _isExactTitle: titleClass === 'exact' || titleClass === 'near',
        _titleMatchClass: titleClass,
        _matchField: matchField,
        _matchSnippet: matchSnippet,
        _likeScore: score,
        _titleGrade: grade.grade,
        _titleCoverage: grade.coverage,
        _titlePosition: grade.position,
        _relevance: matchField === 'title' && grade.grade !== S.SessionSearchUtils.TITLE_GRADE.NONE
          ? grade.score
          : 0,
      });
    }
  }
  return results;
}

function _sessionSearchMessageSnippet(text, terms, stripTags) {
  const raw = stripTags ? stripTags(text || '') : String(text || '').replace(/\s+/g, ' ').trim();
  const lower = raw.toLowerCase();
  let idx = -1;
  for (const term of terms || []) {
    idx = lower.indexOf(term);
    if (idx >= 0) break;
  }
  if (idx < 0) return raw.slice(0, 180);
  const start = Math.max(0, idx - 60);
  const end = Math.min(raw.length, idx + 140);
  return (start > 0 ? '...' : '') + raw.slice(start, end).trim() + (end < raw.length ? '...' : '');
}

function _sessionReferenceSqlTerms(queryInfo) {
  const terms = [];
  for (const id of queryInfo?.sessionIds || []) {
    terms.push(id, `session=${id}`, `review=${id}`);
  }
  return [...new Set(terms.map(t => String(t || '').trim().toLowerCase()).filter(t => t.length >= 8))];
}

function _snippetAroundNeedle(text, needles, stripTags) {
  const raw = stripTags ? stripTags(text || '') : String(text || '').replace(/\s+/g, ' ').trim();
  const lower = raw.toLowerCase();
  let idx = -1;
  let needleLen = 0;
  for (const needle of needles || []) {
    const n = String(needle || '').toLowerCase();
    if (!n) continue;
    idx = lower.indexOf(n);
    if (idx >= 0) {
      needleLen = n.length;
      break;
    }
  }
  if (idx < 0) return raw.slice(0, 180);
  const start = Math.max(0, idx - 60);
  const end = Math.min(raw.length, idx + Math.max(needleLen, 1) + 80);
  return (start > 0 ? '...' : '') + raw.slice(start, end).trim() + (end < raw.length ? '...' : '');
}

function _sessionSearchResultFromDbRow(row, sessionId, fallback = {}) {
  const base = row ? recentSession._dbOnlySearchSessionFromRow(row) : { ...fallback };
  return {
    ...base,
    id: sessionId,
    sessionId,
    project: base.project || fallback.project || '',
    projectEntry: base.projectEntry || fallback.projectEntry || '',
    cwd: base.cwd || fallback.cwd || '',
    firstMessage: base.firstMessage || fallback.firstMessage || '',
    title: base.title || fallback.title || '',
    aiTitle: base.aiTitle || fallback.aiTitle || fallback.title || '',
    displayTitle: base.displayTitle || fallback.displayTitle || fallback.title || fallback.firstMessage || '',
    isEmpty: base.isEmpty === undefined ? false : base.isEmpty,
    userMsgCount: maxUserMsgCount(base.userMsgCount, fallback.userMsgCount),
    modifiedAt: base.modifiedAt || fallback.modifiedAt || '',
    timestamp: base.timestamp || fallback.timestamp || '',
    gitBranch: base.gitBranch || fallback.gitBranch || '',
    fileSize: base.fileSize || fallback.fileSize || 0,
    agent: base.agent || fallback.agent || undefined,
    model: base.model || fallback.model || '',
    modelProvider: base.modelProvider || fallback.modelProvider || '',
  };
}

function _sessionReferenceSearch(query, limit, dbSessionsMap, sessionMap, stripTags, referenceRows = []) {
  const queryInfo = S.SessionSearchUtils.parseSessionIdentityQuery(query);
  if (!queryInfo.looksLikeSessionIdentity) return [];
  const sqlTerms = _sessionReferenceSqlTerms(queryInfo);
  if (sqlTerms.length === 0) return [];

  const bySession = new Map();
  for (const row of referenceRows) {
    const sourceId = String(row.session_id || row.agent_session_id || '').trim();
    if (!sourceId) continue;
    const dbRow = dbSessionsMap ? (dbSessionsMap[sourceId] || dbSessionsMap[row.agent_session_id]) : null;
    const sessionId = recentSession._canonicalSearchSessionId(sourceId, dbSessionsMap);
    if (!sessionId || bySession.has(sessionId)) continue;

    const raw = sessionMap.get(sessionId) || sessionMap.get(sourceId);
    const snippet = _snippetAroundNeedle(row.content || '', sqlTerms, stripTags);
    const fallbackTitle = raw?.aiTitle || raw?.title || raw?.firstMessage || snippet;
    const result = _sessionSearchResultFromDbRow(dbRow, sessionId, {
      ...raw,
      title: fallbackTitle,
      aiTitle: fallbackTitle,
      displayTitle: fallbackTitle,
      modifiedAt: row.timestamp || raw?.modifiedAt || '',
      timestamp: row.timestamp || raw?.timestamp || '',
      userMsgCount: raw?.userMsgCount || 1,
    });

    bySession.set(sessionId, {
      ...result,
      isEmpty: false,
      _matchField: 'session_reference',
      _matchSnippet: snippet,
      _messageSnippet: {
        role: row.role || 'user',
        snippet,
        sourceSessionId: sourceId,
        source: row.source,
      },
      _referenceQueryIds: queryInfo.sessionIds,
    });
    if (bySession.size >= limit) break;
  }
  return [...bySession.values()];
}

function _scoreTranscriptEventFtsRows(rows, plan, limit, dbSessionsMap, stripTags) {
  const terms = (plan?.terms || [])
    .map(t => String(t || '').trim().toLowerCase())
    .filter(t => t.length >= 2);
  if (terms.length === 0) return [];
  try {
    const bySession = new Map();
    for (const row of (Array.isArray(rows) ? rows : [])) {
      const agentId = String(row.agent_session_id || '').trim();
      const ctmId = String(row.ctm_session_id || '').trim();
      const sourceId = ctmId || agentId;
      if (!sourceId) continue;
      const dbRow = dbSessionsMap ? (dbSessionsMap[sourceId] || dbSessionsMap[agentId] || dbSessionsMap[ctmId]) : null;
      const sessionId = dbRow?.id || sourceId;
      if (bySession.has(sessionId)) continue;

      const agentSessions = dbRow ? recentSession._apiAgentSessionsFromDbRow(dbRow, { useFileStats: false }) : [];
      const primaryAgent = dbRow ? recentSession._primaryApiAgentSession(dbRow, agentSessions) : null;
      const userRenamed = !!(dbRow && dbRow.user_renamed);
      const userTitle = userRenamed && dbRow.title ? dbRow.title : '';
      const snippet = _sessionSearchMessageSnippet(row.h_content || row.content, terms, stripTags);
      const title = userTitle || dbRow?.title || dbRow?.first_message || snippet;
      const provider = S.normalizeAgentType(row.provider || dbRow?.provider || primaryAgent?.provider || '') || row.provider || dbRow?.provider || primaryAgent?.provider || '';
      bySession.set(sessionId, {
        id: sessionId,
        sessionId,
        project: dbRow?.project_path || dbRow?.cwd || '',
        projectEntry: dbRow?.project_entry || '',
        cwd: dbRow?.cwd || dbRow?.project_path || '',
        firstMessage: dbRow?.first_message || '',
        title: stripTags ? stripTags(title) : title,
        aiTitle: stripTags ? stripTags(title) : title,
        displayTitle: stripTags ? stripTags(title) : title,
        isEmpty: false,
        userMsgCount: dbRow?.user_msg_count || 1,
        userRenamed,
        modifiedAt: row.timestamp || row.created_at || dbRow?.modified_at || '',
        timestamp: row.timestamp || row.created_at || dbRow?.created_at || '',
        version: '',
        gitBranch: dbRow?.git_branch || '',
        fileSize: Number(row.file_size || dbRow?.file_size || 0),
        agent: provider || undefined,
        model: dbRow?.model || '',
        provisionalId: dbRow?.id && dbRow.id !== sourceId ? dbRow.id : undefined,
        agentSessionIds: recentSession.dbRowAgentSessionIds(dbRow),
        agentSessionId: primaryAgent && primaryAgent.agentSessionId !== dbRow?.id ? primaryAgent.agentSessionId : (agentId && agentId !== sessionId ? agentId : undefined),
        agentSessions,
        _matchField: 'message',
        _matchSnippet: snippet,
        _messageSnippet: {
          role: row.role || 'user',
          snippet,
          sourceSessionId: sourceId,
        },
      });
      if (bySession.size >= limit) break;
    }
    return [...bySession.values()];
  } catch (e) {
    console.error('[search] Transcript-event FTS search error (non-fatal):', e.message);
    return [];
  }
}

function _mergeSearchSources(ftsScored, vectorScored, msgBySession, eventScored, referenceScored, idScored, likeScored, limit, analysisMap, sessionMap, stripTags, plan = null) {
  const messageItems = [...msgBySession].map(([sessionId, match]) => ({
    id: sessionId,
    sessionId,
    _matchField: 'message',
    _matchSnippet: match?.snippet || '',
    _messageStrong: !!match?._messageStrong,
    _messageSnippet: match,
  }));
  const synthesizeMessageResult = (sessionId) => {
    const a = analysisMap?.get(sessionId);
    const raw = sessionMap?.get(sessionId);
    if (!a && !raw) return null;
    const titleFields = _searchResultTitleFields({ analysis: a, raw, dbRow: null, stripTags });
    return {
      id: sessionId,
      sessionId,
      project: a?.project || raw?.project || '',
      projectEntry: raw?.projectEntry || '',
      cwd: raw?.cwd || a?.project || '',
      firstMessage: a?.first_message || raw?.firstMessage || '',
      titleView: titleFields.titleView,
      titleSource: titleFields.titleView.source,
      title: titleFields.title,
      aiTitle: titleFields.aiTitle,
      displayTitle: titleFields.displayTitle,
      analysisTitle: titleFields.analysisTitle,
      userRenamed: titleFields.userRenamed,
      isEmpty: false,
      userMsgCount: maxUserMsgCount(a?.message_count, raw?.userMsgCount),
      modifiedAt: raw?.modifiedAt || a?.session_modified_at || '',
      timestamp: raw?.modifiedAt || a?.session_modified_at || '',
      version: raw?.version || '',
      gitBranch: raw?.gitBranch || '',
      fileSize: raw?.fileSize || 0,
    };
  };
  const { results } = S.SessionSearchFusion.fuseSessionSearchSources({
    sources: [
      { name: 'analysisFts', items: ftsScored },
      { name: 'vector', items: vectorScored },
      { name: 'message', items: messageItems, synthesize: synthesizeMessageResult },
      { name: 'events', items: eventScored },
      { name: 'reference', items: referenceScored },
      { name: 'id', items: idScored },
      { name: 'like', items: likeScored },
    ],
    plan,
    opts: { limit, tiered: S.CTM_SEARCH_TIERED_RANKING, isLive: (id) => Boolean(broadcastAnalysis.findLiveSessionByAnyId(id)) },
  });
  return results;
}
exports.apiCleanEmptySessions = apiCleanEmptySessions;
exports._emptySessionSearchResponse = _emptySessionSearchResponse;
exports._classifySessionSearchFtsCorpusError = _classifySessionSearchFtsCorpusError;
exports._skippedSessionSearchSemanticStatus = _skippedSessionSearchSemanticStatus;
exports._sessionSearchPlan = _sessionSearchPlan;
exports._dedupeSearchRows = _dedupeSearchRows;
exports._analysisFtsSearchRows = _analysisFtsSearchRows;
exports._searchSessionFtsCorpusOffThread = _searchSessionFtsCorpusOffThread;
exports._conversationSearchSessionFromRow = _conversationSearchSessionFromRow;
exports._loadSearchCorpusSessions = _loadSearchCorpusSessions;
exports._searchResultTitleFields = _searchResultTitleFields;
exports._sessionSearchSemanticStatus = _sessionSearchSemanticStatus;
exports._apiSessionSearchStatus = _apiSessionSearchStatus;
exports._semanticSessionSearch = _semanticSessionSearch;
exports.apiSessionSearch = apiSessionSearch;
exports._groupMessageResults = _groupMessageResults;
exports.maxUserMsgCount = maxUserMsgCount;
exports._likeSearchMetadata = _likeSearchMetadata;
exports._sessionSearchMessageSnippet = _sessionSearchMessageSnippet;
exports._sessionReferenceSqlTerms = _sessionReferenceSqlTerms;
exports._snippetAroundNeedle = _snippetAroundNeedle;
exports._sessionSearchResultFromDbRow = _sessionSearchResultFromDbRow;
exports._sessionReferenceSearch = _sessionReferenceSearch;
exports._scoreTranscriptEventFtsRows = _scoreTranscriptEventFtsRows;
exports._mergeSearchSources = _mergeSearchSources;
