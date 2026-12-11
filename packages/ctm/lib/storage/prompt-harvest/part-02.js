// @a4-section prompt-harvest/part-02 -- moved verbatim from ../prompt-harvest.js (V lines 858-1705) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const __dirname = srv.$dirname;
let _bm25, _positiveMs, callBackgroundLlm, copilotChatLocal, dbModule, getAutocompleteIndex,
  getLifecycleRefreshCursor, invalidateAutocompleteCache, normalizePrompt, path, runHarvest,
  setLifecycleRefreshCursor, updateHarvestState;
srv.$mirrors({
  _bm25: (v) => { _bm25 = v; }, _positiveMs: (v) => { _positiveMs = v; },
  callBackgroundLlm: (v) => { callBackgroundLlm = v; }, copilotChatLocal: (v) => { copilotChatLocal = v; },
  dbModule: (v) => { dbModule = v; }, getAutocompleteIndex: (v) => { getAutocompleteIndex = v; },
  getLifecycleRefreshCursor: (v) => { getLifecycleRefreshCursor = v; },
  invalidateAutocompleteCache: (v) => { invalidateAutocompleteCache = v; },
  normalizePrompt: (v) => { normalizePrompt = v; }, path: (v) => { path = v; },
  runHarvest: (v) => { runHarvest = v; }, setLifecycleRefreshCursor: (v) => { setLifecycleRefreshCursor = v; },
  updateHarvestState: (v) => { updateHarvestState = v; },
});
// @a4-prelude-end

// Copilot chat — answer questions about prompt history
async function copilotChat(userMessage, conversationHistory = []) {
  // Build context from prompt history
  const d = dbModule.getDomainDb('telemetry'); // prompt_executions + prompt_patterns are telemetry
  const recentPrompts = d.prepare(`
    SELECT message_text, project_path, role, executed_at, session_id, message_index
    FROM prompt_executions
    WHERE role = 'user'
    ORDER BY executed_at DESC
    LIMIT 20
  `).all();

  const patterns = d.prepare('SELECT * FROM prompt_patterns ORDER BY frequency DESC LIMIT 10').all();

  const historyContext = recentPrompts.map(p =>
    `[${p.executed_at}] ${p.message_text.slice(0, 150)}`
  ).join('\n');

  const patternContext = patterns.map(p =>
    `"${p.example_text?.slice(0, 100)}" (used ${p.frequency}x)`
  ).join('\n');

  const systemPrompt = `You are Prompt Copilot — a helpful assistant that knows the user's prompting history with Claude Code.

Recent prompts (newest first):
${historyContext || '(no history yet)'}

Frequently used patterns:
${patternContext || '(no patterns detected yet)'}

Help the user with:
- Finding past prompts ("what did I ask about auth last week?")
- Improving prompts ("how can I make this prompt clearer?")
- Suggesting approaches ("what's the best way to ask Claude to refactor X?")
- Pattern insights ("what kinds of prompts do I use most?")

Be concise and practical. Reference specific past prompts when relevant.`;

  const messages = [
    ...conversationHistory.slice(-10),
    { role: 'user', content: userMessage },
  ];

  try {
    const result = await callBackgroundLlm(messages, {
      task: 'prompt-copilot',
      system: systemPrompt,
      maxTokens: 500,
    });
    return { reply: result.text || 'No response', error: false };
  } catch (e) {
    // The model call failed: answer from local prompt history instead.
    console.error('[copilot] chat error:', e.message);
    return copilotChatLocal(userMessage, recentPrompts, patterns);
  }
}

// ============================================================
// Automated Lifecycle Tracking
// ============================================================

// Match library prompts against harvested session text to auto-promote lifecycle status.
// Rules:
//   draft → used: prompt text found in any session (even copy-pasted in terminal)
//   used → frequent: found in 3+ distinct sessions
//   (stale): not used in 30+ days → flagged for archiving
// Never auto-demotes: template and archived are manual statuses.
function refreshLifecycleStatuses(options = {}) {
  // MULTI-DOMAIN: prompts + prompt_usage (read) and the prompts lifecycle_status UPDATE txn are
  // CORE; the prompt_executions corpus read is TELEMETRY. Route `d` (everything except that one
  // read, including the write transaction) to core; the prompt_executions query below to
  // telemetry. Flag-off / pre-flip both are getDb(), so behaviour is unchanged.
  const d = dbModule.getDomainDb('core');
  const budgetMs = _positiveMs(options.budgetMs, 0);
  const startedAt = Date.now();
  const budgetElapsed = () => budgetMs > 0 && Date.now() - startedAt >= budgetMs;
  const maxPrompts = Math.min(50, Math.max(1, Number(options.maxPrompts) || 25));
  const maxExecutionRows = Math.min(10000, Math.max(100, Number(options.maxExecutionRows) || 5000));
  const totalPrompts = Number(d.prepare('SELECT COUNT(*) AS count FROM prompts').get()?.count || 0);
  if (totalPrompts === 0) return { updated: [], stale: [], refreshedAt: new Date().toISOString() };
  const cursor = getLifecycleRefreshCursor(totalPrompts);
  const prompts = d.prepare(`
    SELECT id, title, content, lifecycle_status
    FROM prompts
    ORDER BY id
    LIMIT ? OFFSET ?
  `).all(maxPrompts, cursor);
  let processedPrompts = 0;
  let partial = cursor + prompts.length < totalPrompts;

  // Gather all user messages from prompt_executions (TELEMETRY) for matching.
  const allExecs = dbModule.getDomainDb('telemetry').prepare(`
    SELECT DISTINCT session_id, message_text, executed_at
    FROM prompt_executions
    WHERE role = 'user' AND length(message_text) > 20
    ORDER BY executed_at DESC, id DESC
    LIMIT ?
  `).all(maxExecutionRows);
  const executionRowsPartial = allExecs.length >= maxExecutionRows;

  // Gather complete explicit usage only for this bounded prompt page.
  const promptIds = prompts.map((prompt) => prompt.id);
  const placeholders = promptIds.map(() => '?').join(',');
  const allUsage = promptIds.length > 0
    ? d.prepare(`SELECT prompt_id, session_id, used_at FROM prompt_usage WHERE prompt_id IN (${placeholders})`).all(...promptIds)
    : [];
  const usageByPrompt = new Map();
  for (const u of allUsage) {
    if (!usageByPrompt.has(u.prompt_id)) usageByPrompt.set(u.prompt_id, new Set());
    usageByPrompt.get(u.prompt_id).add(u.session_id);
  }

  const updated = [];
  const stale = [];
  const now = Date.now();
  const STALE_DAYS = 30;

  // Phase 1 — MATCH (read + CPU only, NO write lock). This nested loop is
  // O(prompts × execs × words) substring matching over arrays already loaded
  // above; it touches no DB and must not hold the SQLite write lock. It used to
  // run inside d.transaction(), which could pin the write lock for a long time on the
  // db-owner worker and fail-fast every main-thread write — including user-visible
  // ones such as a hotkey screenshot INSERT. Computing the
  // status changes here and applying them in a separate short transaction below
  // shortens the lock hold to milliseconds.
  for (let promptIndex = 0; promptIndex < prompts.length; promptIndex++) {
    if (processedPrompts > 0 && budgetElapsed()) {
      partial = true;
      break;
    }
    const prompt = prompts[promptIndex];
    const currentStatus = prompt.lifecycle_status || 'draft';
    // Skip manually managed statuses
    if (currentStatus === 'template' || currentStatus === 'archived') {
      processedPrompts++;
      continue;
    }

    const content = (prompt.content || '').trim();
    if (content.length < 15) {
      processedPrompts++;
      continue;
    }

    // Find sessions where this prompt's text appears
    const matchedSessions = new Set();
    let latestMatch = null;
    let promptPartial = false;

    // 1. Check explicit sends via prompt_usage
    const explicitSessions = usageByPrompt.get(prompt.id);
    if (explicitSessions) {
      for (const sid of explicitSessions) matchedSessions.add(sid);
    }

    // 2. Text-match against harvested session messages
    const contentWords = content.toLowerCase().split(/\s+/).filter(w => w.length > 4);
    if (contentWords.length >= 3) {
      const contentNorm = normalizePrompt(content);
      const minMatchCount = Math.max(3, Math.ceil(contentWords.length * 0.5));

      for (let execIndex = 0; execIndex < allExecs.length; execIndex++) {
        if (processedPrompts > 0 && execIndex > 0 && execIndex % 100 === 0 && budgetElapsed()) {
          promptPartial = true;
          break;
        }
        const exec = allExecs[execIndex];
        if (matchedSessions.has(exec.session_id) && latestMatch) continue;

        const execLower = exec.message_text.toLowerCase();

        let matchCount = 0;
        for (const w of contentWords) {
          if (execLower.includes(w)) matchCount++;
        }

        const matched = matchCount >= minMatchCount;
        let substringMatched = false;
        if (!matched) {
          const execNorm = normalizePrompt(exec.message_text);
          substringMatched = execNorm.length >= 30 && (execNorm.includes(contentNorm.slice(0, 80)) || contentNorm.includes(execNorm.slice(0, 80)));
        }

        if (matched || substringMatched) {
          matchedSessions.add(exec.session_id);
          if (!latestMatch || (exec.executed_at && exec.executed_at > latestMatch)) {
            latestMatch = exec.executed_at;
          }
        }
      }
    }
    if (promptPartial) {
      partial = true;
      break;
    }

    const sessionCount = matchedSessions.size;
    let newStatus = currentStatus;

    if (sessionCount >= 3 && (currentStatus === 'draft' || currentStatus === 'used')) {
      newStatus = 'frequent';
    } else if (sessionCount >= 1 && currentStatus === 'draft') {
      newStatus = 'used';
    }

    if (newStatus !== currentStatus) {
      updated.push({ id: prompt.id, title: prompt.title, from: currentStatus, to: newStatus, sessions: sessionCount });
    }

    // Check staleness (for used/frequent prompts only)
    if (!executionRowsPartial && (newStatus === 'used' || newStatus === 'frequent') && latestMatch) {
      const lastUsedDate = new Date(latestMatch);
      const daysSince = (now - lastUsedDate.getTime()) / 86400000;
      if (daysSince > STALE_DAYS) {
        stale.push({ id: prompt.id, title: prompt.title, status: newStatus, daysSinceUsed: Math.round(daysSince), lastUsed: latestMatch });
      }
    }
    processedPrompts++;
  }

  // Phase 2 — APPLY (write lock held only for the handful of status UPDATEs).
  if (updated.length > 0) {
    const updateStmt = d.prepare(`UPDATE prompts SET lifecycle_status = ?, updated_at = datetime('now') WHERE id = ?`);
    const applyTxn = d.transaction((rows) => {
      for (const u of rows) updateStmt.run(u.to, u.id);
    });
    applyTxn(updated);
  }

  const refreshedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
  if (partial) {
    setLifecycleRefreshCursor(Math.min(cursor + processedPrompts, Math.max(totalPrompts - 1, 0)));
  } else {
    setLifecycleRefreshCursor(0);
    // Update last_lifecycle_refresh_at only after a full prompt pass. Partial
    // cooperative slices should stay due so the next timer tick resumes.
    updateHarvestState({ last_lifecycle_refresh_at: refreshedAt });
  }

  if (updated.length > 0) {
    console.log(`[lifecycle] Auto-updated ${updated.length} prompt(s):`, updated.map(u => `${u.title}: ${u.from}→${u.to}`).join(', '));
  }
  if (stale.length > 0) {
    console.log(`[lifecycle] ${stale.length} stale prompt(s) (unused ${STALE_DAYS}+ days)`);
  }

  return {
    updated,
    stale,
    refreshedAt,
    partial,
    processedPrompts,
    totalPrompts,
    executionRowsPartial,
    nextCursor: partial ? Math.min(cursor + processedPrompts, Math.max(totalPrompts - 1, 0)) : 0,
  };
}

// Run incremental harvest + lifecycle refresh (used by timer and startup).
// Async because runHarvest -> harvestSession -> parseFullSession now yields the
// event loop periodically while reading and parsing JSONL.
async function runIncrementalLifecycleRefresh(options = {}) {
  try {
    const maxFiles = Math.max(1, Number(options.maxFiles ?? process.env.CTM_HARVEST_MAX_FILES_PER_RUN ?? 2));
    const budgetMs = _positiveMs(options.budgetMs ?? process.env.CTM_HARVEST_TIMER_BUDGET_MS, 5000);
    const lifecycleBudgetMs = _positiveMs(options.lifecycleBudgetMs ?? process.env.CTM_LIFECYCLE_REFRESH_BUDGET_MS, 3000);
    const harvestResult = await runHarvest({ scope: 'incremental', maxFiles, budgetMs, lifecycleBudgetMs });
    invalidateAutocompleteCache();
    let suffix = harvestResult.partial
      ? ` (partial, next ${harvestResult.nextCursor}/${harvestResult.eligibleFiles})`
      : '';
    if (harvestResult.lifecycle?.partial) {
      suffix += ` (lifecycle partial, next ${harvestResult.lifecycle.nextCursor}/${harvestResult.lifecycle.totalPrompts})`;
    }
    console.log(`[lifecycle-timer] Harvested ${harvestResult.messagesHarvested} messages from ${harvestResult.filesScanned} files${suffix}`);
    return harvestResult.lifecycle;
  } catch (e) {
    console.error('[lifecycle-timer] Error:', e.message);
    return null;
  }
}

// ============================================================
// Prompt-Session Mapping — bidirectional links
// ============================================================

function getSessionsForPrompt(promptId, limit = 20) {
  // MULTI-DOMAIN: prompt_usage/prompts/ctm_sessions/agent_sessions are core; prompt_executions is telemetry
  const coreDb = dbModule.getDomainDb('core');
  const telDb = dbModule.getDomainDb('telemetry');

  // 1. Explicit sends via prompt_usage
  const usage = coreDb.prepare(`
    SELECT session_id, used_at as at, 'sent' as source
    FROM prompt_usage
    WHERE prompt_id = ?
    ORDER BY used_at DESC
  `).all(promptId);

  const seen = new Set(usage.map(u => u.session_id));
  const results = [...usage];

  // 2. Text-match against harvested prompt_executions (same logic as lifecycle refresh)
  const prompt = coreDb.prepare('SELECT content FROM prompts WHERE id = ?').get(promptId);
  if (prompt && prompt.content && prompt.content.trim().length >= 15) {
    const content = prompt.content.trim();
    const contentWords = content.toLowerCase().split(/\s+/).filter(w => w.length > 4);

    if (contentWords.length >= 3) {
      const contentNorm = normalizePrompt(content);
      const ctmCwd = path.resolve(__dirname);
      const minMatchCount = Math.max(3, Math.ceil(contentWords.length * 0.5));
      const execs = telDb.prepare(`
        SELECT DISTINCT session_id, message_text, MAX(executed_at) as at, cwd
        FROM prompt_executions
        WHERE role = 'user'
        GROUP BY session_id, message_text
      `).all();

      for (const exec of execs) {
        if (seen.has(exec.session_id)) continue;
        if (exec.cwd && path.resolve(exec.cwd) === ctmCwd) continue; // skip CTM sessions

        const execLower = exec.message_text.toLowerCase();
        let matchCount = 0;
        for (const w of contentWords) {
          if (execLower.includes(w)) matchCount++;
        }

        const matched = matchCount >= minMatchCount;
        let substringMatched = false;
        if (!matched) {
          const execNorm = normalizePrompt(exec.message_text);
          substringMatched = execNorm.length >= 30 && (execNorm.includes(contentNorm.slice(0, 80)) || contentNorm.includes(execNorm.slice(0, 80)));
        }

        if (matched || substringMatched) {
          seen.add(exec.session_id);
          results.push({ session_id: exec.session_id, at: exec.at, source: 'matched' });
        }
      }
    }
  }

  // Sort by date desc and limit
  results.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  const limited = results.slice(0, limit);

  // Enrich with session titles from ctm_sessions (single source of truth)
  const titleStmt = coreDb.prepare(`
    SELECT cs.title FROM ctm_sessions cs
    LEFT JOIN agent_sessions a ON a.ctm_session_id = cs.id
    WHERE cs.id = ? OR a.agent_session_id = ?
    ORDER BY cs.user_renamed DESC, cs.updated_at DESC LIMIT 1
  `);
  for (const r of limited) {
    const row = titleStmt.get(r.session_id, r.session_id);
    r.title = row?.title || null;
  }

  return limited;
}

function getPromptsForSession(sessionId) {
  // MULTI-DOMAIN: prompt_executions is telemetry; prompt_usage/prompts are core
  const coreDb = dbModule.getDomainDb('core');
  const telDb = dbModule.getDomainDb('telemetry');
  // Get executions for this session
  const executions = telDb.prepare(`
    SELECT id, message_text, message_index, role, '[]' AS tool_uses,
           '[]' AS image_refs, source, executed_at
    FROM prompt_executions
    WHERE session_id = ? AND role = 'user'
    ORDER BY message_index ASC
  `).all(sessionId);

  // Also check if any library prompts were sent via prompt_usage
  const sentPrompts = coreDb.prepare(`
    SELECT pu.prompt_id, p.title, pu.used_at
    FROM prompt_usage pu
    JOIN prompts p ON p.id = pu.prompt_id
    WHERE pu.session_id = ?
    ORDER BY pu.used_at ASC
  `).all(sessionId);

  return { executions, sentPrompts };
}

// ============================================================
// Outcome Tracking
// ============================================================

function setExecutionOutcome(executionId, outcome, notes) {
  const d = dbModule.getDomainDb('telemetry'); // prompt_executions is telemetry
  d.prepare('UPDATE prompt_executions SET outcome = ?, outcome_notes = ? WHERE id = ?')
    .run(outcome, notes || null, executionId);
}

function getExecutionStats(promptId) {
  // MULTI-DOMAIN: prompts is core; prompt_executions is telemetry
  const coreDb = dbModule.getDomainDb('core');
  const telDb = dbModule.getDomainDb('telemetry');
  // Find executions that match this prompt's content
  const prompt = coreDb.prepare('SELECT content FROM prompts WHERE id = ?').get(promptId);
  if (!prompt) return null;

  const norm = normalizePrompt(prompt.content);
  const executions = telDb.prepare(`
    SELECT outcome, count(*) as count
    FROM prompt_executions
    WHERE role = 'user' AND outcome IS NOT NULL
    GROUP BY outcome
  `).all();

  return { outcomes: executions };
}

// ============================================================
// Multi-Session Question Surfacing
// ============================================================

function getFrequentQuestions(limit = 20) {
  const d = dbModule.getDomainDb('telemetry'); // prompt_executions is telemetry
  // Find user messages that appear in 2+ sessions (normalized)
  const rows = d.prepare(`
    SELECT message_text, COUNT(DISTINCT session_id) as session_count,
           GROUP_CONCAT(DISTINCT session_id) as sessions,
           MAX(executed_at) as last_used
    FROM prompt_executions
    WHERE role = 'user' AND length(message_text) > 30
    GROUP BY message_text
    HAVING session_count >= 2
    ORDER BY session_count DESC, last_used DESC
    LIMIT ?
  `).all(limit);

  // Also find normalized duplicates (same prompt, slightly different wording)
  const normalizedRows = d.prepare(`
    SELECT message_text, session_id, executed_at
    FROM prompt_executions
    WHERE role = 'user' AND length(message_text) > 30
    ORDER BY executed_at DESC
    LIMIT 3000
  `).all();

  const normMap = new Map();
  for (const row of normalizedRows) {
    const norm = normalizePrompt(row.message_text).slice(0, 150);
    if (norm.length < 20) continue;
    if (!normMap.has(norm)) normMap.set(norm, { text: row.message_text, sessions: new Set(), lastUsed: row.executed_at });
    normMap.get(norm).sessions.add(row.session_id);
    if (row.executed_at > normMap.get(norm).lastUsed) {
      normMap.get(norm).lastUsed = row.executed_at;
      normMap.get(norm).text = row.message_text;
    }
  }

  const normalizedDups = [];
  for (const [norm, data] of normMap) {
    if (data.sessions.size >= 2) {
      normalizedDups.push({
        text: data.text.slice(0, 200),
        sessionCount: data.sessions.size,
        sessions: [...data.sessions].slice(0, 5),
        lastUsed: data.lastUsed,
      });
    }
  }
  normalizedDups.sort((a, b) => b.sessionCount - a.sessionCount);

  // Merge exact and normalized, dedup
  const seen = new Set();
  const results = [];
  for (const r of rows) {
    const key = r.message_text.slice(0, 100).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      text: r.message_text.slice(0, 200),
      sessionCount: r.session_count,
      sessions: r.sessions.split(',').slice(0, 5),
      lastUsed: r.last_used,
      type: 'exact',
    });
  }
  for (const r of normalizedDups) {
    const key = r.text.slice(0, 100).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ ...r, type: 'normalized' });
  }

  results.sort((a, b) => b.sessionCount - a.sessionCount);
  return results.slice(0, limit);
}

// Prompt quality assessment — purely local, no API calls
function assessPromptQuality(text) {
  if (!text || text.length < 5) return { quality: 'neutral', hint: '' };

  const words = text.split(/\s+/).filter(w => w.length > 1);
  const totalWords = words.length;
  if (totalWords < 3) return { quality: 'red', hint: 'Too short — add context about what you want done' };

  // Check for specificity signals
  const hasFilePath = /\/[\w.-]+/.test(text) || /\.(js|ts|py|css|html|json|md|sh|yml|yaml|go|rs|rb|java|c|cpp|h)\b/.test(text);
  const hasFunctionName = /\b[a-z][a-zA-Z0-9]*(?:_[a-z][a-zA-Z0-9]*)+\b/.test(text) || /\b[a-z]+[A-Z][a-zA-Z]+\b/.test(text);
  const hasConcreteVerb = /\b(add|remove|fix|refactor|rename|move|extract|replace|update|create|delete|implement|test|debug|optimize|migrate)\b/i.test(text);
  const hasCodeRef = /`[^`]+`/.test(text) || /\b(function|class|method|variable|component|module|endpoint|route|table|column|field)\b/i.test(text);
  const hasLineNumber = /line\s*\d+|L\d+/i.test(text);

  // Count specificity signals
  let signals = 0;
  if (hasFilePath) signals += 2;
  if (hasFunctionName) signals += 2;
  if (hasConcreteVerb) signals++;
  if (hasCodeRef) signals++;
  if (hasLineNumber) signals++;
  if (totalWords >= 10) signals++;

  // Vagueness signals
  const stopWords = new Set(['the','a','an','is','are','was','were','be','been','it','this','that','some','any','all','just','make','do','thing','stuff','something','everything','fix','change','update','help','please','can','you','i','my','we']);
  const contentWords = words.filter(w => !stopWords.has(w.toLowerCase()));
  const contentRatio = contentWords.length / totalWords;

  if (signals >= 3 || (signals >= 2 && contentRatio > 0.6)) {
    return { quality: 'green', hint: 'Prompt is specific and actionable' };
  } else if (signals >= 1 || (contentRatio > 0.5 && totalWords >= 8)) {
    let hint = '';
    if (!hasFilePath && !hasFunctionName) hint = 'Consider specifying which file or function to modify';
    else if (!hasConcreteVerb) hint = 'Consider using a specific action verb (add, fix, refactor, etc.)';
    else hint = 'Could be more specific about the expected outcome';
    return { quality: 'yellow', hint };
  } else {
    let hint = 'Too vague — specify the file, function, or concrete action';
    if (totalWords < 6) hint = 'Very short — describe what you want in more detail';
    return { quality: 'red', hint };
  }
}

// Ghost text completion — returns single best match for line prefix
function getGhostCompletion(prefix, context) {
  if (!prefix || prefix.length < 5) return null;
  const prefixLower = prefix.toLowerCase().trim();
  const index = getAutocompleteIndex();

  // Strategy 1: Find prompts starting with this prefix (history + library)
  const candidates = [];
  const seen = new Set();
  for (const entry of index) {
    if (entry.type === 'tool_context') continue;
    const fullText = (entry.fullText || entry.text || '');
    const fullLower = fullText.toLowerCase();
    const dedup = fullLower.slice(0, 150);
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    // Check if the entry starts with or contains the prefix
    if (fullLower.startsWith(prefixLower)) {
      const completion = fullText.slice(prefix.length);
      if (completion.trim().length > 0) {
        candidates.push({ completion, confidence: 95, source: entry.type, text: fullText });
      }
    } else {
      // Check line-level: does any line in the entry start with prefix?
      const lines = fullLower.split('\n');
      for (const line of lines) {
        if (line.trimStart().startsWith(prefixLower.trimStart()) && line.trim().length > prefixLower.trim().length) {
          const origLine = fullText.split('\n').find(l => l.toLowerCase() === line);
          if (origLine) {
            const idx = origLine.toLowerCase().indexOf(prefixLower.trimStart());
            const completion = origLine.slice(idx + prefixLower.trimStart().length);
            if (completion.trim().length > 0) {
              candidates.push({ completion, confidence: 70, source: entry.type, text: origLine });
            }
          }
          break;
        }
      }
    }
  }

  // Boost candidates with higher historical effectiveness
  for (const c of candidates) {
    try {
      const eff = getEffectivenessForPrompt(c.text);
      if (eff && eff.sample_count >= 2) {
        c.confidence += Math.round(eff.avg_outcome * 15); // ±15 points based on outcome
      }
    } catch {}
  }

  // Strategy 2: BM25 ranking of candidates if multiple
  if (candidates.length === 0) return null;

  if (_bm25 && candidates.length > 1) {
    const docs = candidates.map(c => ({ ...c, text: c.text }));
    const ranked = _bm25.bm25Rerank(docs, prefix);
    // Combine BM25 score with prefix confidence
    for (const r of ranked) {
      r.finalScore = r.confidence + (r._bm25 || 0) * 5;
    }
    ranked.sort((a, b) => b.finalScore - a.finalScore);
    const best = ranked[0];
    if (best.confidence < 50) return null;
    return { completion: best.completion, confidence: best.confidence, source: best.source };
  }

  // Sort by confidence, return best
  candidates.sort((a, b) => b.confidence - a.confidence);
  const best = candidates[0];
  if (best.confidence < 50) return null;
  return { completion: best.completion, confidence: best.confidence, source: best.source };
}

// ============================================================
// Session Learning Pipeline — Implicit Outcome Detection
// ============================================================

// Infer outcomes for user prompts based on assistant responses and follow-up patterns
function inferOutcomes(sessionMessages) {
  if (!sessionMessages || sessionMessages.length < 2) return [];
  const outcomes = [];

  for (let i = 0; i < sessionMessages.length; i++) {
    const msg = sessionMessages[i];
    if (msg.role !== 'user') continue;

    let score = 0;
    let signals = [];
    const next = sessionMessages[i + 1]; // assistant response
    const followUp = sessionMessages[i + 2]; // next user message

    if (!next) continue; // No response yet

    const assistantText = (next.message_text || '').toLowerCase();
    const userText = (msg.message_text || '').toLowerCase();

    // Success signals from assistant response
    if (/\b(done|completed|i've (updated|modified|created|added|fixed|removed)|changes applied|successfully)\b/i.test(next.message_text || '')) {
      score += 0.3;
      signals.push('assistant_confirmed');
    }
    if (/\b(edit|write|bash|read)\b/i.test(assistantText) && assistantText.length > 200) {
      score += 0.2;
      signals.push('used_tools');
    }

    // Failure signals from assistant response
    if (/\b(sorry|apologize|i (can't|cannot)|error|failed|unable to)\b/i.test(next.message_text || '')) {
      score -= 0.3;
      signals.push('assistant_error');
    }

    // Follow-up signals
    if (followUp && followUp.role === 'user') {
      const followText = (followUp.message_text || '').toLowerCase();

      // Rephrased same request = failure
      if (userText.length > 20 && followText.length > 20) {
        const userWords = new Set(userText.split(/\s+/).filter(w => w.length > 3));
        const followWords = followText.split(/\s+/).filter(w => w.length > 3);
        const overlap = followWords.filter(w => userWords.has(w)).length;
        const ratio = overlap / Math.max(userWords.size, 1);
        if (ratio > 0.6) {
          score -= 0.3;
          signals.push('rephrased_request');
        }
      }

      // Explicit negative feedback
      if (/\b(no|wrong|try again|that's not|incorrect|undo|revert)\b/i.test(followText.slice(0, 100))) {
        score -= 0.4;
        signals.push('negative_feedback');
      }

      // Topic change = likely completed
      const userTopicWords = new Set(userText.split(/\s+/).filter(w => w.length > 4));
      const followTopicWords = followText.split(/\s+/).filter(w => w.length > 4);
      const topicOverlap = followTopicWords.filter(w => userTopicWords.has(w)).length;
      if (topicOverlap === 0 && followTopicWords.length > 3) {
        score += 0.2;
        signals.push('topic_changed');
      }
    } else if (!followUp) {
      // Last message in session — if assistant confirmed, likely success
      if (signals.includes('assistant_confirmed')) {
        score += 0.1;
        signals.push('session_ended_after_confirm');
      }
    }

    // Clamp to [-1.0, 1.0]
    score = Math.max(-1.0, Math.min(1.0, score));

    outcomes.push({
      messageIndex: msg.message_index,
      sessionId: msg.session_id,
      inferredOutcome: Math.round(score * 100) / 100,
      signals,
    });
  }

  return outcomes;
}

// ============================================================
// Prompt Effectiveness Table
// ============================================================

function ensureEffectivenessTable() {
  const d = dbModule.getDomainDb('telemetry'); // prompt_effectiveness + prompt_executions are telemetry
  d.exec(`
    CREATE TABLE IF NOT EXISTS prompt_effectiveness (
      normalized_text TEXT PRIMARY KEY,
      avg_outcome REAL DEFAULT 0,
      sample_count INTEGER DEFAULT 0,
      best_variant TEXT,
      worst_variant TEXT,
      topics TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);
  // Also ensure the inferred_outcome column on
  // prompt_executions. This used to be a bare try/catch ALTER that swallowed every error —
  // not just "column already exists", but also a busy lock or a wrong-domain handle. Probe
  // via PRAGMA table_info instead and only ALTER when the column is actually missing, so real
  // errors (SQLITE_BUSY, no such table on a stale/wrong-domain handle) propagate to the
  // caller's own error handling instead of being silently no-op'd.
  const hasInferredOutcome = d.prepare('PRAGMA table_info(prompt_executions)').all()
    .some((col) => col.name === 'inferred_outcome');
  if (!hasInferredOutcome) {
    d.exec('ALTER TABLE prompt_executions ADD COLUMN inferred_outcome REAL');
  }
}

function updatePromptEffectiveness(options = {}) {
  const d = dbModule.getDomainDb('telemetry'); // prompt_executions + prompt_effectiveness are telemetry
  ensureEffectivenessTable();
  const maxSessions = Math.min(20, Math.max(1, Number(options.maxSessions) || 10));
  const maxMessagesPerSession = Math.min(1000, Math.max(50, Number(options.maxMessagesPerSession) || 500));

  // Get sessions with outcomes to process
  const sessions = d.prepare(`
    SELECT DISTINCT session_id FROM prompt_executions
    WHERE role = 'user' AND inferred_outcome IS NULL
    ORDER BY executed_at DESC LIMIT ?
  `).all(maxSessions);

  let processedCount = 0;
  const touchedTexts = new Set();

  for (const { session_id } of sessions) {
    const messages = d.prepare(`
      SELECT message_text, role, message_index, session_id, executed_at
      FROM prompt_executions
      WHERE session_id = ?
      ORDER BY message_index ASC
      LIMIT ?
    `).all(session_id, maxMessagesPerSession);

    for (const message of messages) {
      if (message.role === 'user' && String(message.message_text || '').length > 20) {
        touchedTexts.add(String(message.message_text));
        if (touchedTexts.size >= 500) break;
      }
    }

    const outcomes = inferOutcomes(messages);

    const updateStmt = d.prepare(`
      UPDATE prompt_executions SET inferred_outcome = ?
      WHERE session_id = ? AND message_index = ? AND role = 'user'
    `);

    for (const o of outcomes) {
      updateStmt.run(o.inferredOutcome, o.sessionId, o.messageIndex);
      processedCount++;
    }
  }

  // Aggregate only the bounded texts updated in this slice. The old global
  // GROUP BY plus correlated MAX/MIN subqueries rescanned the full corpus.
  const texts = [...touchedTexts].slice(0, 500);
  const aggregated = texts.length > 0
    ? d.prepare(`
        SELECT message_text, AVG(inferred_outcome) AS avg_outcome,
               COUNT(*) AS sample_count, message_text AS best_variant,
               message_text AS worst_variant
        FROM prompt_executions
        WHERE role = 'user' AND inferred_outcome IS NOT NULL
          AND message_text IN (${texts.map(() => '?').join(',')})
        GROUP BY message_text
        ORDER BY sample_count DESC
      `).all(...texts)
    : [];

  const upsert = d.prepare(`
    INSERT INTO prompt_effectiveness (normalized_text, avg_outcome, sample_count, best_variant, worst_variant, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(normalized_text) DO UPDATE SET
      avg_outcome = excluded.avg_outcome,
      sample_count = excluded.sample_count,
      best_variant = excluded.best_variant,
      worst_variant = excluded.worst_variant,
      updated_at = datetime('now')
  `);

  const txn = d.transaction(() => {
    for (const row of aggregated) {
      const norm = normalizePrompt(row.message_text);
      if (norm.length < 15) continue;
      upsert.run(
        norm.slice(0, 200),
        Math.round((row.avg_outcome || 0) * 100) / 100,
        row.sample_count,
        (row.best_variant || '').slice(0, 500),
        (row.worst_variant || '').slice(0, 500)
      );
    }
  });
  txn();

  return {
    processedOutcomes: processedCount,
    effectivenessEntries: aggregated.length,
    partial: sessions.length >= maxSessions,
  };
}

// Quick lookup without table init (for use in loops after ensureEffectivenessTable already called)
function _getEffectivenessQuick(text) {
  if (!text || text.length < 20) return null;
  try {
    const norm = normalizePrompt(text);
    if (norm.length < 15) return null;
    // prompt_effectiveness is telemetry
    return dbModule.dbFor('prompt_effectiveness').prepare('SELECT * FROM prompt_effectiveness WHERE normalized_text = ?').get(norm.slice(0, 200)) || null;
  } catch { return null; }
}

function getEffectivenessForPrompt(text) {
  if (!text || text.length < 20) return null;
  try {
    return _getEffectivenessQuick(text);
  } catch { return null; }
}
// @a4-epilogue-begin
srv.$provide({
  get copilotChat() { return copilotChat; },
  get refreshLifecycleStatuses() { return refreshLifecycleStatuses; },
  get runIncrementalLifecycleRefresh() { return runIncrementalLifecycleRefresh; },
  get getSessionsForPrompt() { return getSessionsForPrompt; },
  get getPromptsForSession() { return getPromptsForSession; },
  get setExecutionOutcome() { return setExecutionOutcome; },
  get getExecutionStats() { return getExecutionStats; },
  get getFrequentQuestions() { return getFrequentQuestions; },
  get assessPromptQuality() { return assessPromptQuality; },
  get getGhostCompletion() { return getGhostCompletion; }, get inferOutcomes() { return inferOutcomes; },
  get ensureEffectivenessTable() { return ensureEffectivenessTable; },
  get updatePromptEffectiveness() { return updatePromptEffectiveness; },
  get _getEffectivenessQuick() { return _getEffectivenessQuick; },
  get getEffectivenessForPrompt() { return getEffectivenessForPrompt; },
}, 'fffffffffffffff');
}; // @a4-epilogue-end
