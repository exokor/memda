const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const remoteTerminal = require('./13-remote-terminal');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const recordLifecycle = require('./26-record-lifecycle');
const stateSync = require('./27-state-sync');
const pactiveSession = require('./42-active-session');
const heartbeatToken = require('./46-heartbeat-token');
const fs = require('fs');
const path = require('path');



function apiAiSearch(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) { req.destroy(); return; } });
  req.on('end', () => {
    (async () => {
      const { query } = JSON.parse(body);
      if (!query) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing query' }));
        return;
      }
      const search = await S.sessionMessagesApi.buildSessionSearchResponse(query, { limit: 50 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Backward-compatible shape: the legacy frontend expected an array.
      // Search metadata is available on the primary GET /api/sessions/search.
      res.end(JSON.stringify(search.results));
    })().catch((e) => {
      const status = e instanceof SyntaxError ? 400 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
  });
}

// --- Migrate analysis cache from JSON → SQLite (one-time) ---
async function migrateAnalysisCacheToDb() {
  const ANALYSIS_CACHE_FILE = path.join(S.CONFIG_DIR, 'analysis-cache.json');
  if (!fs.existsSync(ANALYSIS_CACHE_FILE)) return;
  // Only migrate if DB is empty
  if (S.dbModule.getSessionAnalysisCount() > 0) return;
  try {
    const cache = JSON.parse(fs.readFileSync(ANALYSIS_CACHE_FILE, 'utf8'));
    let count = 0;
    for (const [id, s] of Object.entries(cache.sessions || {})) {
      await S.dbModule.upsertSessionAnalysis({
        session_id: id,
        project: s.project || '',
        title: s.title || '',
        category: s.category || 'other',
        topics: s.topics || [],
        skills_used: s.skills_used || [],
        complexity: s.complexity || '',
        summary: s.summary || '',
        pattern: s.pattern || '',
        first_message: s.firstMessage || '',
        session_modified_at: s.modifiedAt || '',
        message_count: 0,
      });
      count++;
    }
    // Migrate grouping
    if (cache.grouping) {
      const g = cache.grouping;
      if (g.groups) await S.dbModule.replaceInsightGroups(g.groups.map(grp => ({
        ...grp, is_internal: /session.?tit|session.?class|ctm|task.?manager/i.test(grp.name),
      })));
      if (g.skill_suggestions) await S.dbModule.replaceInsightSkills(g.skill_suggestions.map(sk => ({
        ...sk, is_internal: /session.?tit|session.?class|ctm|task.?manager/i.test(sk.name + ' ' + sk.title),
      })));
    }
    // Rename old file so it's not re-migrated
    fs.renameSync(ANALYSIS_CACHE_FILE, ANALYSIS_CACHE_FILE + '.migrated');
    console.log(`  Migrated ${count} session analyses from JSON cache → SQLite`);
  } catch (e) {
    console.error('  Analysis cache migration error:', e.message);
  }
}

// --- Session Analysis & Grouping (SQLite-backed) ---

// Call the configured Memda/default provider for background tasks like title
// generation and analysis. The historical name is kept because several older
// analysis paths still call it.
async function callClaudeAsync(prompt, opts = {}) {
  const result = await S.callBackgroundLlm(prompt, {
    brain: null,
    env: process.env,
    model: opts.model,
    modelTier: opts.modelTier,
    system: opts.system,
    maxTokens: opts.maxTokens || 2048,
    temperature: opts.temperature ?? 0.2,
    thinking: opts.thinking || 'disabled',
    reasoningEffort: opts.reasoningEffort || 'low',
    timeoutMs: opts.timeoutMs || 60000,
    task: opts.task || 'background',
    // Forward the title generator's two extra knobs. `lastDitch:false` reaches
    // lib/background-llm.js's last-ditch Ollama hop gate; `feature` names the calling feature.
    feature: opts.feature,
    lastDitch: opts.lastDitch,
    sessionId: opts.sessionId,
  });
  return result.text;
}

function apiRenameSession(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1024 * 1024) { req.destroy(); return; } });
  req.on('end', async () => {
    try {
      const { sessionId, title, label } = JSON.parse(body);
      const requestedTitle = title || label;
      if (!sessionId || !requestedTitle) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'sessionId and title required' }));
        return;
      }
      const trimmed = String(requestedTitle).trim().slice(0, 120);
      // a BOX-owned session's rename is the box's write — forward the body to the owning machine's own
      // route and write nothing locally (a local/unclaimed id returns false and keeps this path).
      if (await S.remoteMachineCatalog.forwardSessionTitleWrite(req, res, { sessionId, title: trimmed })) return;
      const liveSession = findLiveSessionByAnyId(sessionId);
      const liveSessionId = liveSession ? liveSession.id : sessionId;

      // Update in-memory session if active
      if (liveSession) {
        liveSession.title = trimmed;
        liveSession.label = trimmed;
        liveSession.userRenamed = true;
        pactiveSession._invalidateTitleInfoCache(liveSession);
        heartbeatToken.broadcastSessionList(false, { reason: 'session-rename' });
      }
      // Answer only once the rename is durable. The DB-owner worker cancels every QUEUED op when it
      // closes (the db-owner shutdown contract), and renameSession is not resumable, so a 200 sent
      // before the write lands could report a rename that a restart then silently drops (a migrated
      // title can fall back to the create-time label under load). Persisting resolves; it never rejects.
      const persisted = await getHeadless._persistSessionRenameOnDbOwner(sessionId, liveSessionId, trimmed);
      if (persisted && persisted.error) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, title: trimmed, persisted: false, error: `rename not saved: ${persisted.error}` }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, title: trimmed }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

function findLiveSessionByAnyId(id) {
  const direct = S.sessions.get(id);
  if (direct) return direct;
  for (const session of S.sessions.values()) {
    if (session && session._claudeSessionId === id) return session;
  }
  return null;
}

// CTM no longer resolves
// provider credentials/runtime-access itself — that machinery (backgroundProviderRuntimeState,
// resolveBackgroundLlmSelection) was deleted with the second provider system. Title
// generation no longer preflight-gates on "do we have credentials"; it just calls
// callClaudeAsync and lets titleGenerationFailureInfo() classify any failure
// (including a Memda chain-exhausted 502) after the fact. backgroundTitleProviderState()
// and its hasRuntimeAccess gate are removed accordingly (see the two former call sites).

function providerTargetLabel(provider, model) {
  const providerName = S.SETUP_PROVIDER_NAMES[provider] || provider || 'provider';
  return model ? `${providerName} (${model})` : providerName;
}


function titleGenerationFailureInfo(err) {
  const message = err && err.message ? String(err.message) : String(err || '');
  const provider = S.sanitizeSetupProviderType(err?.provider || '') || '';
  const model = err?.model || '';
  const target = providerTargetLabel(provider, model);
  if (/(\b429\b|rate.?limit|too many requests|quota)/i.test(message)) {
    return {
      reason: 'rate_limited',
      provider,
      model,
      userMessage: `AI title generation is rate limited by ${target}. Existing session names are still available; retry later or switch provider/model in Setup.`,
      detail: message.slice(0, 240),
    };
  }
  if (/api key|auth|unauthorized|forbidden|401|403/i.test(message)) {
    return {
      reason: 'auth_error',
      provider,
      model,
      userMessage: `AI title generation cannot authenticate with ${target}. Check the configured API key or auth token in Setup.`,
      detail: message.slice(0, 240),
    };
  }
  if (/(abort|aborted|timeout|timed out|ETIMEDOUT|ECONNRESET)/i.test(message)) {
    return {
      reason: 'timeout',
      provider,
      model,
      userMessage: `AI title generation timed out while calling ${target}. Existing session names are still available; retry later or switch provider/model in Setup.`,
      detail: message.slice(0, 240),
    };
  }
  if (/(model|not found|invalid).*(not found|invalid|unsupported)|model_not_found|invalid_model/i.test(message)) {
    return {
      reason: 'model_unavailable',
      provider,
      model,
      userMessage: `AI title generation cannot use ${target}. Choose an available coding model in Setup.`,
      detail: message.slice(0, 240),
    };
  }
  return {
    reason: 'provider_error',
    provider,
    model,
    userMessage: `AI title generation failed while calling ${target}. Existing session names are still available.`,
    detail: message.slice(0, 240),
  };
}

function persistTitleStatus(sessionId, status, reason, source = 'ai_title') {
  try {
    S.dbModule.setSessionTitleStatusNew?.(sessionId, status, reason, source);
  } catch (err) {
    console.warn('[titles] Could not persist title status:', err && err.message ? err.message : err);
  }
}


function apiGetAnalysis(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const includeInternal = url.searchParams.get('includeInternal') === '1';
  const data = S.dbModule.getInsightsData(includeInternal);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function broadcastAnalysisProgress(msg) {
  S.analysisProgress.push(msg);
  const payload = JSON.stringify({ type: 'analysis-progress', message: msg });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

function broadcastAnalysisDone(data) {
  const payload = JSON.stringify({ type: 'analysis-done', ...data });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
}

function apiAnalyzeSessions(req, res) {
  if (S.analysisRunning) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'already-running', progress: S.analysisProgress }));
    return;
  }

  S.analysisRunning = true;
  S.analysisProgress = [];

  // Respond immediately
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, status: 'started' }));

  // Run in background
  setImmediate(() => runAnalysisBackground());
}

async function _loadCodingJournalOutcomesOffThread(sessionIds) {
  return S.loadCodingJournalOutcomesInBatches(sessionIds, {
    loadBatch: async (batch) => {
      const result = await scheduleRecent._offthreadRead({
        breaker: S._journalOutcomeReadBreaker,
        op: 'loadCodingJournalOutcomes',
        payload: {
          dbPath: S.defaultBrainDbPath(process.env),
          sessionIds: batch,
        },
        timeoutMs: Math.max(1000, Number(process.env.CTM_SESSION_ANALYSIS_JOURNAL_TIMEOUT_MS) || 5000),
        onSuccess: (value) => value,
        onFail: () => ({ ok: false, error: 'journal outcome read-pool operation unavailable' }),
      });
      return S.decodeCodingJournalOutcomeRows(result, {
        onFailure: (error) => {
          console.warn(`[session-analysis] ${error}`);
          broadcastAnalysisProgress(`Warning: ${error}`);
        },
      });
    },
  });
}

async function _loadScheduledAnalysisCandidatesOffThread() {
  const activeSessionIds = S.collectActiveSessionIds(S.sessions.values(), (session) => (
    remoteTerminal._isLiveTerminalSession(session)
    || !!session?.generating
    || markServer._backgroundAgentsActive(session)
  ));
  const result = await S._analysisWorkerCoordinator.load({
    dbPath: S.dbModule.getDbPath(),
    brainDbPath: S.defaultBrainDbPath(process.env),
    desktopSnapshotPath: S._desktopIndex.snapshotPath,
    desktopProviderDisabled: !S._desktopIndexEnabled
      || process.env.CTM_DISABLE_CLAUDE_DESKTOP_SESSIONS === '1'
      || process.env.CLAUDE_DESKTOP_SESSIONS === '0',
    inventoryArtifactDir: S._analysisInventoryArtifactDir,
    shadow: S._analysisWorkerShadowEnabled,
    now: Date.now(),
    activeSessionIds: [...activeSessionIds],
    idleAfterMs: Math.max(30_000, Number(process.env.CTM_SESSION_ANALYSIS_IDLE_MS) || 2 * 60_000),
    maxAgeMs: Math.max(60 * 60_000, Number(process.env.CTM_SESSION_ANALYSIS_MAX_AGE_MS) || 7 * 24 * 60 * 60_000),
    maxCandidates: Math.min(25, Math.max(1, Number(process.env.CTM_SESSION_ANALYSIS_IDLE_LIMIT) || 25)),
  }, {
    requestClass: 'batch',
    priority: 'low',
    timeoutMs: 20_000,
    coalesceKey: 'scheduled-session-analysis-candidates',
  });
  if (result?.deferred) {
    const reason = result.reason || 'candidate-request-failed';
    console.warn(`[session-analysis] deferred scheduled analysis: ${reason}`);
  }
  return result;
}

async function _analyzeSessionCandidateBatches(
  sessionsToAnalyze,
  journalOutcomes = new Map(),
  options = {},
) {
  let analyzedCount = 0;
  const BATCH_SIZE = 10;
  const assertCurrentGeneration = typeof options.assertCurrentGeneration === 'function'
    ? options.assertCurrentGeneration
    : () => {};
  const generationSignal = options.generationSignal || null;
  const upsertAnalysis = typeof options.upsertAnalysis === 'function'
    ? options.upsertAnalysis
    : (analysis) => S.dbModule.upsertSessionAnalysis(analysis);
  const assertGenerationOwned = () => {
    assertCurrentGeneration();
    if (!generationSignal?.aborted) return;
    const error = new Error('new interactive input superseded scheduled analysis');
    error.code = 'CTM_ANALYSIS_STALE_GENERATION';
    throw error;
  };
  for (let i = 0; i < sessionsToAnalyze.length; i += BATCH_SIZE) {
    assertGenerationOwned();
    const batch = sessionsToAnalyze.slice(i, i + BATCH_SIZE);
    broadcastAnalysisProgress(`Analyzing sessions ${i + 1}-${Math.min(i + BATCH_SIZE, sessionsToAnalyze.length)} of ${sessionsToAnalyze.length}...`);

    const batchPrompt = `Analyze these Claude Code sessions. For each, provide a JSON object with:
- "id": the session ID
- "category": one of [coding, debugging, devops, data, design, research, config, communication, ctm-internal, other]
- "topics": array of 2-4 specific topic tags
- "skills_used": array of skills/tools used
- "complexity": "simple" | "moderate" | "complex"
- "summary": 1-sentence summary
- "pattern": workflow pattern description
- "is_internal": true if this session is about the Coding Task Manager tool itself (session titling, analysis, classification, CTM UI development), false otherwise

Return ONLY a JSON array. No markdown, no explanation.

Sessions:
${batch.map(s => `---\n${s.analysisInput || S.buildOutcomeAwareAnalysisInput(s, journalOutcomes.get(s.sessionId))}\n`).join('\n')}`;

    try {
      const result = await callClaudeAsync(batchPrompt, { task: 'session-analysis' });
      assertGenerationOwned();
      const match = result.match(/\[[\s\S]*\]/);
      if (match) {
        const analyses = JSON.parse(match[0]);
        const boundedAnalyses = Array.isArray(analyses)
          ? analyses.slice(0, batch.length)
          : [];
        for (const analysis of boundedAnalyses) {
          const orig = batch.find(s => s.sessionId === analysis.id);
          if (orig) {
            assertGenerationOwned();
            await upsertAnalysis({
              session_id: analysis.id,
              project: orig.project,
              title: orig.title || '',
              category: analysis.is_internal ? 'ctm-internal' : (analysis.category || 'other'),
              topics: analysis.topics,
              skills_used: analysis.skills_used,
              complexity: analysis.complexity,
              summary: analysis.summary,
              pattern: analysis.pattern,
              first_message: orig.firstMessage || '',
              session_modified_at: orig.analysisFingerprint,
              message_count: orig.userMsgCount || 0,
            });
            assertGenerationOwned();
            analyzedCount++;
            // Opportunistically push this session's analysis text to Memda's
            // embedding store so semantic session search has something to read.
            // Fire-and-forget — deliberately not awaited so a slow/unavailable
            // Memda never adds latency to (or fails) the analysis-save path. No
            // mass backfill: existing sessions gain an embedding the next time
            // their analysis runs, per design.
            S.pushSessionAnalysisEmbedding(analysis.id, [
              analysis.summary || '',
              Array.isArray(analysis.topics) ? analysis.topics.join(', ') : '',
              analysis.pattern || '',
            ].filter(Boolean).join('\n'));
          }
        }
      }
    } catch (e) {
      if (e?.code === 'CTM_ANALYSIS_STALE_GENERATION') throw e;
      if (generationSignal?.aborted
          && (e?.name === 'AbortError'
            || e?.code === 'ABORT_ERR'
            || e?.code === 'CTM_DB_OWNER_REQUEST_CANCELLED')) {
        const staleError = new Error('new interactive input superseded scheduled analysis');
        staleError.code = 'CTM_ANALYSIS_STALE_GENERATION';
        staleError.cause = e;
        throw staleError;
      }
      broadcastAnalysisProgress(`Warning: batch failed: ${e.message}`);
      S.errorSink.report('session-analysis-batch', e, {
        firstSessionId: String(batch[0]?.sessionId || ''),
        candidateCount: batch.length,
      });
    }
  }
  return analyzedCount;
}

async function runAnalysisBackground({ recentlyIdleOnly = false } = {}) {
  const runId = await S.dbModule.startAnalysisRun();
  let analyzedCount = 0;
  let skippedCount = 0;

  try {
    if (recentlyIdleOnly) {
      const scheduled = await S.orchestrateScheduledAnalysisTick({
        loadSelection: _loadScheduledAnalysisCandidatesOffThread,
        isCurrentGeneration: (generation) => S._analysisWorkerCoordinator.isCurrentGeneration(generation),
        deleteStale: async (artifact) => {
          const staleResult = await runCtm._runCtmDbWorkerOp('deleteStaleSessionAnalysesFromArtifact', {
            artifactDir: S._analysisInventoryArtifactDir,
            artifact,
          }, {
            requestClass: 'background',
            priority: 'low',
            timeoutMs: 20_000,
          });
          const removed = Math.max(0, Number(staleResult?.removed) || 0);
          if (removed > 0) broadcastAnalysisProgress(`Removed ${removed} stale session analyses.`);
          return staleResult;
        },
        analyzeCandidates: async (candidates, selection) => {
          const generationSignal = S._analysisWorkerCoordinator.signalForGeneration(
            selection.generation,
          );
          const assertCurrentGeneration = () => {
            if (S._analysisWorkerCoordinator.isCurrentGeneration(selection.generation)
                && generationSignal && !generationSignal.aborted) return;
            const error = new Error('new interactive input superseded scheduled analysis');
            error.code = 'CTM_ANALYSIS_STALE_GENERATION';
            throw error;
          };
          skippedCount = Math.max(0, Number(selection?.cachedCount) || 0);
          const totalSessionCount = Math.max(0, Number(selection.sessionInventoryArtifact.count) || 0);
          broadcastAnalysisProgress(`Found ${candidates.length} new/changed sessions to analyze (${totalSessionCount} total, ${skippedCount} cached)`);
          const boundedAnalyzedCount = await _analyzeSessionCandidateBatches(
            candidates,
            new Map(),
            {
              assertCurrentGeneration,
              generationSignal,
              upsertAnalysis: (analysis) => runCtm._runCtmDbWorkerOp('runDbMutation', {
                action: 'upsertSessionAnalysis',
                args: [analysis],
              }, {
                signal: generationSignal,
                requestClass: 'background',
                priority: 'low',
                timeoutMs: 20_000,
              }),
            },
          );
          await S.dbModule.completeAnalysisRun(runId, {
            sessions_analyzed: boundedAnalyzedCount,
            sessions_skipped: skippedCount,
            status: 'completed',
          });
          broadcastAnalysisProgress(`Scheduled analysis complete (${boundedAnalyzedCount} updated).`);
          broadcastAnalysisDone({ scheduled: true, sessionsAnalyzed: boundedAnalyzedCount });
          return { analyzedCount: boundedAnalyzedCount };
        },
      });
      if (scheduled?.deferred) {
        broadcastAnalysisProgress(`Scheduled analysis deferred (${scheduled.reason || 'worker unavailable'}); no local fallback was run.`);
        await S.dbModule.completeAnalysisRun(runId, {
          sessions_analyzed: 0,
          sessions_skipped: 0,
          status: 'completed',
        });
        broadcastAnalysisProgress('Analysis tick complete (deferred).');
        return;
      }
      analyzedCount = Math.max(0, Number(scheduled.analyzedCount) || 0);
      return;
    }

    const sessionsToAnalyze = [];
    // The manual/legacy analysis path used to
    // walk and parse EVERY transcript synchronously on main. Walk off-thread and
    // parse in read-pool batches instead; a `null` batch result means the pool is
    // unavailable — complete this run with zero counts rather than falling back to
    // an on-main parse.
    const allFiles = await S.getAllSessionFilesAsyncOnMain();
    const currentSessionIds = new Set();
    const parsedSessions = [];
    const ANALYSIS_LEGACY_PARSE_BATCH_SIZE = 16;
    for (let start = 0; start < allFiles.length; start += ANALYSIS_LEGACY_PARSE_BATCH_SIZE) {
      const batch = allFiles.slice(start, start + ANALYSIS_LEGACY_PARSE_BATCH_SIZE)
        .map(({ filePath, projectPath, projectEntry }) => ({ filePath, projectPath, projectEntry }));
      const results = await scheduleRecent._parseSessionMetaBatchOffThread(batch);
      if (results === null) {
        broadcastAnalysisProgress('Analysis deferred: read pool unavailable');
        await S.dbModule.completeAnalysisRun(runId, { sessions_analyzed: 0, sessions_skipped: 0, status: 'completed' });
        return;
      }
      for (const result of results) {
        if (!result || result.error || !result.parsed) {
          if (result?.error && !String(result.error).startsWith('ENOENT')) {
            S.errorSink.report('session-analysis-legacy-parse', new Error(result.error), { filePath: result?.filePath });
          }
          continue;
        }
        const parsed = result.parsed;
        if (parsed.isEmpty) continue;
        currentSessionIds.add(parsed.sessionId);
        parsedSessions.push(parsed);
      }
    }
    const journalOutcomes = await _loadCodingJournalOutcomesOffThread(
      parsedSessions.map((session) => session.sessionId),
    );
    for (const parsed of parsedSessions) {
      const journal = journalOutcomes.get(parsed.sessionId) || null;
      parsed.analysisFingerprint = S.analysisFingerprint(parsed, journal);
      const existing = S.dbModule.getSessionAnalysis(parsed.sessionId);
      if (existing && existing.session_modified_at === parsed.analysisFingerprint) {
        skippedCount++;
        continue;
      }
      sessionsToAnalyze.push(parsed);
    }
    const totalSessionCount = currentSessionIds.size;
    // Manual analysis retains the legacy synchronous cleanup contract.
    const removed = await S.dbModule.deleteStaleAnalyses([...currentSessionIds]);
    if (removed > 0) broadcastAnalysisProgress(`Removed ${removed} stale session analyses.`);

    broadcastAnalysisProgress(`Found ${sessionsToAnalyze.length} new/changed sessions to analyze (${totalSessionCount} total, ${skippedCount} cached)`);
    analyzedCount = await _analyzeSessionCandidateBatches(sessionsToAnalyze, journalOutcomes);

    // Only regenerate grouping/skills/recommendations if new sessions were analyzed
    if (analyzedCount === 0) {
      broadcastAnalysisProgress(`No new sessions to analyze — skipping group/skill/recommendation regeneration.`);
      await S.dbModule.completeAnalysisRun(runId, { sessions_analyzed: analyzedCount, sessions_skipped: skippedCount, status: 'completed' });
      broadcastAnalysisProgress('Analysis complete! (no changes)');
      broadcastAnalysisDone(S.dbModule.getInsightsData(false));
      return;
    }

    // Generate grouping, skills, and recommendations
    const allAnalyses = S.dbModule.getAllSessionAnalyses();
    broadcastAnalysisProgress(`Generating groups, skills, and recommendations from ${allAnalyses.length} sessions...`);

    const groupPrompt = `Analyze this Claude Code session history. Identify patterns, suggest reusable skills, and give recommendations.

Sessions:
${allAnalyses.map(s => {
  const topics = JSON.parse(s.topics || '[]');
  return `- [${s.category}] ${s.summary || s.title || '?'} (topics: ${topics.join(', ')}; pattern: ${s.pattern || '?'}; project: ${s.project}; msgs: ${s.message_count || '?'})`;
}).join('\n')}

Return a JSON object with:
1. "groups": [{name, description, session_ids (array of session IDs), count, category, is_internal (true if group is about CTM tool itself like session-titling/classification/analysis)}]
2. "skill_suggestions": [{name (kebab-case), title, description, trigger, based_on, priority ("high"|"medium"|"low"), category, is_internal (true if skill is for CTM tool itself)}]
3. "recommendations": [{type ("prompt-effectiveness"|"cost-saving"|"workflow"|"skill-gap"), title, description, evidence (object with supporting data), impact ("high"|"medium"|"low"), actionable (concrete suggestion string), category}]

For recommendations, analyze:
- Prompt effectiveness: sessions with high iteration counts vs low - what makes prompts succeed faster?
- Cost saving: patterns that waste tokens (excessive exploration, vague initial prompts, repeated failures)
- Workflow: repetitive manual tasks that could be automated with skills
- Skill gaps: areas where skills/templates would save time

Return ONLY JSON. No markdown fences.`;

    try {
      const result = await callClaudeAsync(groupPrompt, { task: 'session-insights' });
      const match = result.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);

        if (parsed.groups) await S.dbModule.replaceInsightGroups(parsed.groups);
        if (parsed.skill_suggestions) await S.dbModule.replaceInsightSkills(parsed.skill_suggestions);
        if (parsed.recommendations) await S.dbModule.replaceInsightRecommendations(parsed.recommendations);
      }
    } catch (e) {
      broadcastAnalysisProgress(`Warning: grouping failed: ${e.message}`);
    }

    await S.dbModule.completeAnalysisRun(runId, { sessions_analyzed: analyzedCount, sessions_skipped: skippedCount, status: 'completed' });
    broadcastAnalysisProgress('Analysis complete!');
    broadcastAnalysisDone(S.dbModule.getInsightsData(false));
  } catch (e) {
    broadcastAnalysisProgress(`Error: ${e.message}`);
    S.errorSink.report('session-analysis-run', e, { recentlyIdleOnly });
    await S.dbModule.completeAnalysisRun(runId, { sessions_analyzed: analyzedCount, sessions_skipped: skippedCount, status: 'failed' });
  } finally {
    S.analysisRunning = false;
  }
}

function _lifecycleClientKind(ws, msg = {}) {
  if (msg.clientKind) return S.normalizeClientKind(msg.clientKind);
  if (!ws) return 'api';
  const ua = String(ws._ctmRequest?.headers?.['user-agent'] || '');
  return /Android|iPhone|iPad|Mobile/i.test(ua) ? 'mobile' : 'desktop';
}

function _persistSessionLifecycle(session, options = {}) {
  if (!session?.id) return;
  const now = Date.now();
  const includesPin = options.lifecyclePinned != null;
  if (!includesPin && now - Number(session._lifecyclePersistedAt || 0) < 60_000) return;
  session._lifecyclePersistedAt = now;
  runCtm._runCtmDbWorkerOp('updateStartupTaskLifecycle', {
    sessionId: session.id,
    options: {
      ...(options.lastMeaningfulActivityAt != null
        ? { lastMeaningfulActivityAt: options.lastMeaningfulActivityAt }
        : {}),
      ...(includesPin ? { lifecyclePinned: !!options.lifecyclePinned } : {}),
    },
  }, { bestEffort: true, timeoutMs: 15_000 }).catch((error) => {
    console.warn(`[lifecycle] persistence failed id=${String(session.id).slice(0, 8)} error=${error.message}`);
  });
}
function _isUserInitiatedActivation(source, clientKind) {
  void clientKind; // no CLIENT_KINDS value ('desktop'/'mobile'/'api') disambiguates further
  return S.USER_ACTIVATION_SOURCES.has(String(source || ''));
}

function _markMeaningfulActivity(session, source = 'activity', timestamp = Date.now()) {
  if (!session?.id) return 0;
  if (['input', 'queue-dispatch', 'approval'].includes(String(source || ''))) {
    _claimLifecyclePrewarm(session, source);
  }
  const at = Math.max(Number(session.lastMeaningfulActivityAt || 0), Number(timestamp) || Date.now());
  const shadowCandidateAt = Number(session._lifecycleShadowCandidateAt || 0);
  if (shadowCandidateAt > 0 && !session._lifecycleShadowObservedActivity) {
    const activityAfterMs = Math.max(0, at - shadowCandidateAt);
    if (activityAfterMs <= 15 * 60_000) {
      session._lifecycleShadowObservedActivity = true;
      S._lifecycleDiagnostics.recordShadow({
        id: session.id,
        action: 'false-positive',
        rssMB: Number(session._lifecycleShadowReclaimMB || 0),
        activityAfterMs,
      });
    }
    session._lifecycleShadowCandidateAt = 0;
    session._lifecycleShadowReclaimMB = 0;
    session._lifecycleShadowObservedActivity = false;
  }
  session.lastMeaningfulActivityAt = at;
  session._lastMeaningfulNonStatusAt = at;
  session._lastMeaningfulActivitySource = String(source || 'activity').slice(0, 40);
  _persistSessionLifecycle(session, { lastMeaningfulActivityAt: at });
  return at;
}

function _markLifecycleFocus(sessionId, timestamp = Date.now()) {
  const session = S.sessions.get(String(sessionId || ''));
  if (!session) return 0;
  _claimLifecyclePrewarm(session, 'focus');
  const at = Math.max(Number(session._lastFocusedAt || 0), Number(timestamp) || Date.now());
  session._lastFocusedAt = at;
  return at;
}

function _clearLifecyclePrewarm(session, outcome = '', reason = '') {
  if (!session) return false;
  const wasPrewarmed = !!(session._prewarmRequested || session._prewarmedAt || session._prewarmExpiryTimer);
  if (session._prewarmExpiryTimer) clearTimeout(session._prewarmExpiryTimer);
  session._prewarmExpiryTimer = null;
  session._prewarmRequested = false;
  session._prewarmClaimed = false;
  session._prewarmClaimedSource = '';
  session._prewarmedAt = 0;
  session._prewarmExpiresAt = 0;
  session._prewarmFocusBaselineAt = 0;
  if (wasPrewarmed && outcome) {
    S._lifecycleDiagnostics.recordPrewarm({ id: session.id, outcome, reason });
  }
  return wasPrewarmed;
}

function _claimLifecyclePrewarm(session, source = 'focus') {
  if (!session || !(session._prewarmRequested || session._prewarmedAt || session._prewarmExpiryTimer)) return false;
  if (session._restoreDeferred && session._activationAdmissionPromise) {
    session._prewarmClaimed = true;
    session._prewarmClaimedSource = S.normalizeActivationSource(source === 'focus' ? 'attach' : source);
    return true;
  }
  return _clearLifecyclePrewarm(session, 'claimed', source);
}

async function _expireLifecyclePrewarm(id) {
  const current = S.sessions.get(id);
  if (!current || current._restoreDeferred || current._prewarmClaimed) return;
  current._prewarmExpiryTimer = null;
  if (
    stateSync._sessionHasViewer(id)
    || Number(current._lastFocusedAt || 0) > Number(current._prewarmFocusBaselineAt || 0)
  ) {
    _clearLifecyclePrewarm(current, 'claimed', 'focus-before-expiry');
    return;
  }
  const result = await S.sessionPark.parkSession(id, { reason: 'prewarm-expired', prewarmExpiry: true });
  if (result.ok) {
    _clearLifecyclePrewarm(current);
    S._lifecycleDiagnostics.recordPrewarm({ id, outcome: 'expired', reason: 'ttl' });
    return;
  }
  const transient = new Set(['running', 'restore']);
  if (Array.isArray(result.protections) && result.protections.some(protection => transient.has(protection))) {
    const retrySession = S.sessions.get(id);
    if (retrySession && !retrySession._restoreDeferred && !retrySession._prewarmClaimed) {
      const retry = setTimeout(() => _expireLifecyclePrewarm(id), 5_000);
      retry.unref?.();
      retrySession._prewarmExpiryTimer = retry;
    }
    return;
  }
  _clearLifecyclePrewarm(current, 'claimed', (result.protections || []).join(',') || result.code || 'protected');
}

function _scheduleLifecyclePrewarmExpiry(session) {
  if (!session?.id || session._restoreDeferred || session._prewarmClaimed) return false;
  if (session._prewarmExpiryTimer) clearTimeout(session._prewarmExpiryTimer);
  const ttlMs = Math.max(1_000, Number(S._lifecycleConfig.prewarmTtlMs || 60_000));
  session._prewarmRequested = true;
  session._prewarmedAt = Date.now();
  session._prewarmExpiresAt = session._prewarmedAt + ttlMs;
  session._prewarmFocusBaselineAt = Number(session._lastFocusedAt || 0);
  const timer = setTimeout(() => _expireLifecyclePrewarm(session.id), ttlMs);
  timer.unref?.();
  session._prewarmExpiryTimer = timer;
  return true;
}
exports.apiAiSearch = apiAiSearch;
exports.migrateAnalysisCacheToDb = migrateAnalysisCacheToDb;
exports.callClaudeAsync = callClaudeAsync;
exports.apiRenameSession = apiRenameSession;
exports.findLiveSessionByAnyId = findLiveSessionByAnyId;
exports.providerTargetLabel = providerTargetLabel;
exports.titleGenerationFailureInfo = titleGenerationFailureInfo;
exports.persistTitleStatus = persistTitleStatus;
exports.apiGetAnalysis = apiGetAnalysis;
exports.broadcastAnalysisProgress = broadcastAnalysisProgress;
exports.broadcastAnalysisDone = broadcastAnalysisDone;
exports.apiAnalyzeSessions = apiAnalyzeSessions;
exports._loadCodingJournalOutcomesOffThread = _loadCodingJournalOutcomesOffThread;
exports._loadScheduledAnalysisCandidatesOffThread = _loadScheduledAnalysisCandidatesOffThread;
exports._analyzeSessionCandidateBatches = _analyzeSessionCandidateBatches;
exports.runAnalysisBackground = runAnalysisBackground;
exports._lifecycleClientKind = _lifecycleClientKind;
exports._persistSessionLifecycle = _persistSessionLifecycle;
exports._isUserInitiatedActivation = _isUserInitiatedActivation;
exports._markMeaningfulActivity = _markMeaningfulActivity;
exports._markLifecycleFocus = _markLifecycleFocus;
exports._clearLifecyclePrewarm = _clearLifecyclePrewarm;
exports._claimLifecyclePrewarm = _claimLifecyclePrewarm;
exports._expireLifecyclePrewarm = _expireLifecyclePrewarm;
exports._scheduleLifecyclePrewarmExpiry = _scheduleLifecyclePrewarmExpiry;
