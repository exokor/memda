'use strict';
const S = require('../state');
const functions1 = require('./01-functions');
// The ONE title pass. This route no longer
// carries its own prompt, parser or write loop — it hands the same generator the boot job uses the
// session ids it was asked about. The generator's own deps are built per request below.
const { runTitlePass } = require('../../../session-title/generator');
// The user-facing line for a systemic pause class (keeps `{generated, skipped}`; the page's toast
// reads titleStatus.userMessage — see public/index.html's generateAiTitles).
const TITLE_PAUSE_MESSAGE = Object.freeze({
  rate_limited: 'AI title generation is rate limited right now. Existing session names are still available; retry later or switch provider/model in Setup.',
  auth_error: 'AI title generation cannot authenticate. Check the configured API key or auth token in Setup.',
  model_unavailable: 'AI title generation cannot reach the configured model. Choose an available coding model in Setup.',
});



async function buildSessionSearchResponse(query, options = {}) {
  const q = String(query || '').trim();
  const qLookup = S._deps.SessionSearchUtils.normalizeSearchValue(q);
  const limit = Math.min(Math.max(parseInt(options.limit || '50', 10) || 50, 1), 100);
  if (!qLookup || qLookup.length < 2) return S._deps._emptySessionSearchResponse(qLookup, limit);

  const plan = S._deps._sessionSearchPlan(qLookup, q);
  if (plan.terms.length === 0) return S._deps._emptySessionSearchResponse(qLookup, limit);

  try {
    S._deps.requestConversationImport('session-search');

    // Search is DB-only on the request path. Provider JSONL files are source
    // logs consumed by import/watch/repair jobs; this route must not discover or
    // parse them per keystroke.
    const ftsCorpusPromise = S._deps._searchSessionFtsCorpusOffThread(qLookup, plan, limit);
    const catalog = await S._deps._sessionCatalogForSearch();
    const ftsCorpus = await ftsCorpusPromise;
    const allSessionRows = catalog.rows;
    const _searchSessionsMap = catalog.map;

    // Search uses the durable DB corpus. The request path should not parse the
    // JSONL filesystem on each keystroke; the background importer keeps these
    // rows fresh and is woken above when search runs.
    const { allSessions } = S._deps._loadSearchCorpusSessions(
      allSessionRows, _searchSessionsMap, ftsCorpus.conversationRows,
    );
    const sessionMap = S._deps._buildSearchSessionMap(allSessions);

    const stripTags = (s) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

    // Build analysis lookup for enriching results
    const analysisMap = new Map();
    for (const a of ftsCorpus.analysisRows) {
      const rowId = a.ctm_session_id || a.session_id;
      if (!rowId) continue;
      analysisMap.set(rowId, a);
      const canonicalId = S._deps._canonicalSearchSessionId(rowId, _searchSessionsMap);
      if (canonicalId && !analysisMap.has(canonicalId)) analysisMap.set(canonicalId, a);
    }

    // --- Source 1: FTS5 on session_analyses ---
    const ftsResults = S._deps._analysisFtsSearchRows(ftsCorpus.analysisFtsRows);
    const ftsScored = [];
    for (let i = 0; i < ftsResults.length; i++) {
      const r = ftsResults[i];
      const sourceSessionId = r.session_id;
      const dbRow = _searchSessionsMap ? _searchSessionsMap[sourceSessionId] : null;
      const sessionId = S._deps._canonicalSearchSessionId(sourceSessionId, _searchSessionsMap);
      const a = analysisMap.get(sourceSessionId) || analysisMap.get(sessionId);
      if (!a) continue;

      // Find best highlighted field for display
      let matchField = '';
      let matchSnippet = '';
      const highlights = [
        ['title', r.h_title], ['summary', r.h_summary], ['topics', r.h_topics],
        ['category', r.h_category], ['skills_used', r.h_skills],
        ['first_message', r.h_first_message], ['project', r.h_project],
      ];
      for (const [field, hl] of highlights) {
        if (hl && hl.includes('<mark>')) {
          matchField = field;
          // Extract snippet around first highlight
          const markIdx = hl.indexOf('<mark>');
          const start = Math.max(0, markIdx - 40);
          const end = Math.min(hl.length, markIdx + 100);
          matchSnippet = stripTags((start > 0 ? '...' : '') + hl.slice(start, end) + (end < hl.length ? '...' : ''));
          break;
        }
      }
      // session_analyses_fts is contentless, so SQLite can identify a matching
      // row without returning highlight text. Recover field attribution from
      // the durable analysis row using the exact terms FTS expanded.
      if (!matchField) {
        const expandedTerms = (r._fuzzyExpansions || []).flatMap(expansion => expansion?.variants || []);
        const matchTerms = [...new Set([...(plan.terms || []), ...expandedTerms])]
          .map(term => String(term || '').toLowerCase())
          .filter(Boolean);
        const analysisFields = [
          ['title', a.title], ['summary', a.summary], ['topics', a.topics],
          ['category', a.category], ['skills_used', a.skills_used],
          ['first_message', a.first_message], ['project', a.project],
        ];
        for (const [field, value] of analysisFields) {
          const text = String(value || '');
          const lower = text.toLowerCase();
          const term = matchTerms.find(candidate => lower.includes(candidate));
          if (!term) continue;
          const index = lower.indexOf(term);
          const start = Math.max(0, index - 40);
          const end = Math.min(text.length, index + term.length + 60);
          matchField = field;
          matchSnippet = stripTags((start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : ''));
          break;
        }
      }

      const raw = sessionMap.get(sessionId) || sessionMap.get(sourceSessionId);
      const titleFields = S._deps._searchResultTitleFields({ analysis: a, raw, dbRow, stripTags });
      const agentSessions = dbRow ? S._deps._apiAgentSessionsFromDbRow(dbRow, { useFileStats: false }) : (raw?.agentSessions || []);
      const primaryAgent = dbRow ? S._deps._primaryApiAgentSession(dbRow, agentSessions) : null;
      ftsScored.push({
        id: sessionId,
        sessionId,
        source: 'analysisFts',
        project: a.project || raw?.project || '',
        projectEntry: raw?.projectEntry || '',
        cwd: raw?.cwd || a.project || '',
        firstMessage: a.first_message || raw?.firstMessage || '',
        title: titleFields.title,
        aiTitle: titleFields.aiTitle,
        displayTitle: titleFields.displayTitle,
        analysisTitle: titleFields.analysisTitle,
        userRenamed: titleFields.userRenamed,
        isEmpty: false,
        userMsgCount: S._deps.maxUserMsgCount(a.message_count, raw?.userMsgCount),
        modifiedAt: raw?.modifiedAt || a.session_modified_at || '',
        timestamp: raw?.modifiedAt || a.session_modified_at || '',
        version: raw?.version || '',
        gitBranch: raw?.gitBranch || '',
        fileSize: raw?.fileSize || 0,
        agent: dbRow?.provider || primaryAgent?.provider || raw?.agent || undefined,
        provisionalId: dbRow?.id && dbRow.id !== sourceSessionId ? dbRow.id : undefined,
        agentSessionIds: S._deps.dbRowAgentSessionIds(dbRow),
        agentSessionId: primaryAgent && primaryAgent.agentSessionId !== dbRow?.id ? primaryAgent.agentSessionId : undefined,
        agentSessions,
        _matchField: matchField,
        _matchSnippet: matchSnippet,
      });
    }

    // --- Source 3: FTS5 on session_messages ---
    const msgResults = S._deps._dedupeSearchRows(ftsCorpus.messageRows, 'session_id');
    const msgBySession = S._deps._groupMessageResults(msgResults, _searchSessionsMap, plan);

    // --- Source 4: FTS5 on transcript_events ---
    // This covers provider append-tail rows, including Codex rollout events, from
    // SQLite. It must not fall back to scanning provider JSONL files.
    const eventScored = S._deps._scoreTranscriptEventFtsRows(ftsCorpus.eventRows, plan, limit, _searchSessionsMap, stripTags);

    // --- Source 6: direct id matches across CTM ids + agent ids ---
    const idScored = S._deps.SessionSearchUtils.buildIdMatchResults(allSessions, qLookup);

    // --- Source 5: exact session-id/URL references in prompts and transcripts ---
    const referenceScored = S._deps._sessionReferenceSearch(
      q, limit, _searchSessionsMap, sessionMap, stripTags, ftsCorpus.referenceRows,
    );

    // --- Metadata LIKE search for exact title/path recovery ---
    const likeScored = S._deps._likeSearchMetadata(allSessions, plan.terms, stripTags, q, plan.phrases);

    // --- Source 2: vector search over session analysis rows when cheaper
    // sources do not already provide enough candidates. Semantic search is
    // helpful for true "describe the thing I remember" queries, but local
    // embedding initialization can be expensive; keyword/id/message hits should
    // stay fast and local.
    const cheapCandidateCount = ftsScored.length + msgResults.length + eventScored.length + referenceScored.length + idScored.length + likeScored.length;
    const semanticResult = options.includeSemantic === false || !plan.descriptive || cheapCandidateCount >= S._deps.CTM_SEARCH_SEMANTIC_MIN_LEXICAL_RESULTS
      ? { vectorScored: [], semantic: S._deps._skippedSessionSearchSemanticStatus() }
      : await S._deps._semanticSessionSearch(qLookup, limit, analysisMap, sessionMap, _searchSessionsMap, stripTags);
    const vectorScored = semanticResult.vectorScored;

    // --- Merge all sources using RRF ---
    // With owner=self the owner filter runs BEFORE the final slice, so the fusion is
    // asked for every ranked candidate it has (the sources are limit-bounded upstream) and the
    // caller's limit is enforced on the FILTERED set — a foreign-owned hit can never starve an
    // owned one out of the list. Without owner the merge is called exactly as before.
    const ownerLocalIds = options.owner === 'self' ? functions1._localOwnerInstanceIds() : null;
    const merged = S._deps._mergeSearchSources(
      ftsScored, vectorScored, msgBySession, eventScored, referenceScored, idScored, likeScored,
      ownerLocalIds ? Number.MAX_SAFE_INTEGER : limit,
      analysisMap, sessionMap, stripTags, plan,
    );
    const ownerFor = (row) => {
      const id = String(row?.sessionId || row?.id || '');
      if (!id || !_searchSessionsMap || !Object.prototype.hasOwnProperty.call(_searchSessionsMap, id)) return '';
      return functions1.catalogRowOwner(_searchSessionsMap[id]);
    };
    const projected = functions1.applyOwnerFilterToSearchResults(merged, { ownerLocalIds, ownerFor });
    const results = ownerLocalIds ? projected.slice(0, limit) : projected;

    return {
      results,
      total: results.length,
      mode: 'smart',
      query: { normalized: qLookup, terms: plan.terms, descriptive: plan.descriptive },
      sources: {
        analysisFts: ftsScored.length,
        messageFts: msgResults.length,
        transcriptEvents: eventScored.length,
        references: referenceScored.length,
        ids: idScored.length,
        metadata: likeScored.length,
        codex: 0,
        semantic: vectorScored.length,
      },
      semantic: semanticResult.semantic,
      degraded: ftsCorpus.degraded || { ftsCorpus: 'ok', message: null },
      ftsLagRows: Math.max(0, Number(ftsCorpus.ftsLagRows) || 0),
      ftsLagAlert: Number(ftsCorpus.ftsLagRows || 0)
        >= (Number(process.env.CTM_FTS_LAG_ALERT_ROWS) || 50_000),
      limit,
    };
  } catch (e) {
    console.error('[search] Error:', e.message);
    throw e;
  }
}

function apiGenerateTitles(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) { req.destroy(); return; } });
  req.on('end', async () => {
    try {
      const { sessions } = JSON.parse(body);
      if (!Array.isArray(sessions) || sessions.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'sessions array required' }));
        return;
      }

      // Filter to sessions that don't already have titles (or user-renamed), skip CTM-internal sessions
      // Build title lookup from sessions table (single source of truth)
      const { rows: _allRows } = await S._deps._readSessionCatalogOffThread('generate-titles');
      const existingTitles = {};
      for (const r of _allRows) {
        if (r.title) existingTitles[r.id] = { title: r.title, userRenamed: !!r.user_renamed, titleSource: r.title_source || '' };
        if (r.agent_session_id && r.title) existingTitles[r.agent_session_id] = { title: r.title, userRenamed: !!r.user_renamed, titleSource: r.title_source || '' };
      }
      const flattenExistingTitles = () => {
        const flatTitles = {};
        for (const [id, v] of Object.entries(existingTitles)) flatTitles[id] = v.title;
        return flatTitles;
      };
      // A row at the 'provider_title' tier (the
      // coding agent's own session name) is never overwritten by this tier-3 AI-title generator
      // same "lower tier never overwrites a higher one" rule as the `userRenamed` check right
      // beside it. `existing.title` truthy already implies one of these two guards fired for
      // every populated row (existingTitles is only ever populated when r.title is set), so this
      // is belt-and-suspenders for the case a future caller narrows that population condition.
      const candidates = sessions.filter(s => {
        const existing = existingTitles[s.sessionId];
        if (existing && (existing.userRenamed || existing.titleSource === 'provider_title' || existing.title)) return false;
        return !!s.firstMessage;
      });
      // Harness/provider boilerplate (<local-command-caveat>, <task-notification>
      // "# AGENTS.md instructions for", a compaction summary) is not a human prompt — the same
      // predicate server/boot.js's background auto-title job gates its candidates on.
      const needTitles = [];
      for (const s of candidates) {
        if (S._deps.isCtmInternalSession(s.firstMessage)) {
          S._deps.persistTitleStatus(s.sessionId, 'skipped', 'ctm_internal');
          continue;
        }
        if (!S._deps.isHumanPromptCandidate(s.provider, s.firstMessage)) {
          S._deps.persistTitleStatus(s.sessionId, 'skipped', 'not_human_prompt');
          continue;
        }
        needTitles.push(s);
      }

      if (needTitles.length === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ titles: flattenExistingTitles(), generated: 0 }));
        return;
      }

      // Batch up to 20 sessions at a time
      const batch = needTitles.slice(0, 20);

      // The ONE generator. Title generation is a background enhancement served entirely
      // through Memda's routing authority — CTM never preflight-checks provider credentials itself; a
      // credential-less setup surfaces as a normal call failure the generator classifies. The
      // generator reads its own candidates (read-pool op 'titleCandidates'), prompts, parses, writes
      // through the db-owner and applies the per-session backoff. Response shape is kept: {generated,
      // skipped} plus the {id:title} map and titleStatus the page reads.
      const result = await runTitlePass({
        readPool: (op, payload) => S._deps.runReadPoolOp(op, { dbPath: S._deps.dbModule.getDbPath(), ...payload }),
        dbOwner: S._deps.dbModule,
        callBackgroundLlm: (prompt, opts) => S._deps.callBackgroundLlm(prompt, opts),
        isCtmInternalSession: S._deps.isCtmInternalSession,
        titleGenerationFailureInfo: S._deps.titleGenerationFailureInfo,
        now: () => Date.now(),
        log: console,
      }, { sessionIds: batch.map((s) => s.sessionId) });

      for (const applied of result.applied) {
        if (applied && applied.id && applied.title) existingTitles[applied.id] = { title: applied.title, userRenamed: false };
      }
      const response = { titles: flattenExistingTitles(), generated: result.generated + result.regenerated };
      if (result.paused) {
        response.skipped = result.paused;
        response.titleStatus = {
          status: 'failed',
          reason: result.paused,
          userMessage: TITLE_PAUSE_MESSAGE[result.paused] || 'AI title generation is unavailable right now. Existing session names are still available.',
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}
exports.buildSessionSearchResponse = buildSessionSearchResponse;
exports.apiGenerateTitles = apiGenerateTitles;
