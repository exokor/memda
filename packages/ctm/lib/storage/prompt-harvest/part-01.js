// @a4-section prompt-harvest/part-01 -- moved verbatim from ../prompt-harvest.js (V lines 11-857) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let _getEffectivenessQuick, assessPromptQuality, callBackgroundLlm, dbModule, ensureEffectivenessTable, fs, fsp,
  getEffectivenessForPrompt, path, refreshLifecycleStatuses, sessionUtils;
srv.$mirrors({
  _getEffectivenessQuick: (v) => { _getEffectivenessQuick = v; },
  assessPromptQuality: (v) => { assessPromptQuality = v; },
  callBackgroundLlm: (v) => { callBackgroundLlm = v; }, dbModule: (v) => { dbModule = v; },
  ensureEffectivenessTable: (v) => { ensureEffectivenessTable = v; }, fs: (v) => { fs = v; },
  fsp: (v) => { fsp = v; }, getEffectivenessForPrompt: (v) => { getEffectivenessForPrompt = v; },
  path: (v) => { path = v; }, refreshLifecycleStatuses: (v) => { refreshLifecycleStatuses = v; },
  sessionUtils: (v) => { sessionUtils = v; },
});
// @a4-prelude-end

// Yield to the host event loop every N parsed lines so a 50–100MB JSONL file
// doesn't sit on the worker (or, on the rare DISABLED-worker path, the main)
// for tens of seconds. setImmediate is precise and cheap.
let HARVEST_YIELD_LINES; srv.$step(() => { (HARVEST_YIELD_LINES = Math.max(1, Number(process.env.CTM_HARVEST_YIELD_LINES) || 500)); }, 'const');
const _yieldImmediate = () => new Promise((r) => setImmediate(r));

// BM25 scoring from Memda (graceful fallback if unavailable)
let _bm25;
srv.$step(() => { try { srv.$set('_bm25', require('@memda/agent/search/bm25')); } catch { srv.$set('_bm25', null); } });

// ============================================================
// Session Harvester — extracts user messages + assistant context
// ============================================================

function getHarvestState() {
  try {
    // harvest_state is telemetry
    return dbModule.dbFor('harvest_state').prepare('SELECT * FROM harvest_state WHERE id = 1').get() || null;
  } catch { return null; }
}

const HARVEST_STATE_COLS = new Set(['last_scan_at', 'files_scanned', 'prompts_harvested', 'last_lifecycle_refresh_at']);

function updateHarvestState(updates) {
  const d = dbModule.getDomainDb('telemetry'); // harvest_state is telemetry
  const safeUpdates = {};
  for (const [k, v] of Object.entries(updates)) {
    if (!HARVEST_STATE_COLS.has(k)) throw new Error(`Invalid harvest_state column: ${k}`);
    safeUpdates[k] = v;
  }
  const existing = d.prepare('SELECT id FROM harvest_state WHERE id = 1').get();
  if (existing) {
    const sets = Object.entries(safeUpdates).map(([k]) => `${k} = ?`).join(', ');
    d.prepare(`UPDATE harvest_state SET ${sets} WHERE id = 1`).run(...Object.values(safeUpdates));
  } else {
    d.prepare('INSERT INTO harvest_state (id, last_scan_at, files_scanned, prompts_harvested) VALUES (1, ?, ?, ?)').run(
      updates.last_scan_at || null, updates.files_scanned || 0, updates.prompts_harvested || 0
    );
  }
}

// Parse a single session JSONL file and extract all messages.
// ASYNC + chunked-yield: reads via fs.promises and setImmediate-yields every
// HARVEST_YIELD_LINES JSON.parse calls so a 50–100MB file can't sit on the
// event loop (worker or main) for tens of seconds — the harvest worker can time
// out and fall back in-process, where a synchronous parse would block the main
// thread for the whole read.
async function parseFullSession(filePath) {
  let content;
  try { content = await fsp.readFile(filePath, 'utf8'); }
  catch { return null; }

  const lines = content.split('\n').filter(Boolean);
  const messages = [];
  let sessionId = path.basename(filePath).replace(/\.jsonl(\.bak)?$/, '');
  let projectPath = '';
  let cwd = '';
  let version = '';

  let sinceYield = 0;
  for (const line of lines) {
    if (++sinceYield >= HARVEST_YIELD_LINES) {
      sinceYield = 0;
      await _yieldImmediate();
    }
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.role === 'user') {
        if (!projectPath && entry.cwd) {
          cwd = entry.cwd;
          version = entry.version || '';
        }

        const contentBlocks = entry.message.content;
        let text = '';
        const imageBlocks = [];

        if (typeof contentBlocks === 'string') {
          text = contentBlocks;
        } else if (Array.isArray(contentBlocks)) {
          for (const block of contentBlocks) {
            if (block.type === 'text') text += (text ? '\n' : '') + block.text;
            else if (block.type === 'image') imageBlocks.push(block);
          }
        }

        if (text.trim()) {
          messages.push({
            role: 'user',
            text: text.trim(),
            images: imageBlocks,
            timestamp: entry.timestamp,
            index: messages.length,
            uuid: entry.uuid,
          });
        }
      } else if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
        const contentBlocks = entry.message.content;
        let text = '';

        if (typeof contentBlocks === 'string') {
          text = contentBlocks;
        } else if (Array.isArray(contentBlocks)) {
          for (const block of contentBlocks) {
            if (block.type === 'text') text += (text ? '\n' : '') + block.text;
          }
        }

        if (text.trim()) {
          messages.push({
            role: 'assistant',
            text: text.trim().slice(0, 2000), // Limit assistant text
            index: messages.length,
            uuid: entry.uuid,
          });
        }
      }
    } catch { /* skip malformed lines */ }
  }

  return { sessionId, cwd, version, messages };
}

// Harvest a single session into prompt_executions. Async because parseFullSession
// now reads + parses with periodic event-loop yields.
async function harvestSession(filePath, projectPath) {
  const parsed = await parseFullSession(filePath);
  if (!parsed || parsed.messages.length === 0) return 0;

  const d = dbModule.getDomainDb('telemetry'); // prompt_executions is telemetry
  const insertExec = d.prepare(`
    INSERT OR IGNORE INTO prompt_executions
    (session_id, message_text, message_index, role, project_path, cwd,
      source, source_message_id, executed_at)
    VALUES (?, ?, ?, ?, ?, ?, 'harvested', ?, ?)
  `);

  let count = 0;
  // Insert in BOUNDED BATCHES, each its OWN transaction. A long active session can carry
  // thousands of messages; wrapping them all in a single transaction holds the db-owner
  // write lock for tens of seconds, which busy-waits CTM's main-loop synchronous reads
  // and freezes the loop — long enough to stall unrelated work waiting on the same lock.
  // Committing in small batches releases the lock between batches so the main loop + other
  // writers can interleave. INSERT OR IGNORE keeps it idempotent across batches/runs.
  const BATCH = Math.max(1, Number(process.env.CTM_HARVEST_MSG_BATCH || 250));
  const insertBatch = d.transaction((slice) => {
    for (const msg of slice) {
      try {
        insertExec.run(
          parsed.sessionId,
          msg.text.slice(0, 10000), // Limit text size
          msg.index,
          msg.role,
          projectPath,
          parsed.cwd || projectPath,
          String(msg.uuid || '').trim(),
          msg.timestamp || null
        );
        count++;
      } catch { /* ignore dups */ }

      // Detect /skill-name patterns in user messages
      if (msg.role === 'user') {
        const skillMatches = msg.text.match(/(?:^|\s)\/([\w-]+)/g);
        if (skillMatches) {
          for (const match of skillMatches) {
            const skillName = match.trim().slice(1); // remove leading /
            if (skillName.length >= 2 && skillName.length <= 50) {
              try { dbModule.upsertSkillUsage(skillName); } catch { /* ignore */ }
            }
          }
        }
      }
    }
  });

  const msgs = parsed.messages;
  for (let i = 0; i < msgs.length; i += BATCH) {
    insertBatch(msgs.slice(i, i + BATCH));
  }
  return count;
}

const HARVEST_CURSOR_SETTING = 'prompt_harvest_incremental_cursor';
const LIFECYCLE_REFRESH_CURSOR_SETTING = 'prompt_lifecycle_refresh_cursor';
const LIFECYCLE_REFRESH_DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

function _positiveMs(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function _settingCursor(key, total) {
  let cursor = 0;
  try { cursor = Number(dbModule.getSetting(key, 0)); } catch {}
  if (!Number.isFinite(cursor) || cursor < 0) return 0;
  if (total <= 0) return 0;
  return Math.min(Math.floor(cursor), total - 1);
}

function _setSettingCursor(key, cursor) {
  try { dbModule.setSetting(key, Math.max(0, Math.floor(cursor || 0))); } catch {}
}

function getHarvestCursor(total) {
  return _settingCursor(HARVEST_CURSOR_SETTING, total);
}

function setHarvestCursor(cursor) {
  _setSettingCursor(HARVEST_CURSOR_SETTING, cursor);
}

function getLifecycleRefreshCursor(total) {
  return _settingCursor(LIFECYCLE_REFRESH_CURSOR_SETTING, total);
}

function setLifecycleRefreshCursor(cursor) {
  _setSettingCursor(LIFECYCLE_REFRESH_CURSOR_SETTING, cursor);
}

function parseTimestampMs(value) {
  if (!value) return 0;
  const text = String(value).trim();
  if (!text) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(text)
    ? text.replace(' ', 'T') + (text.endsWith('Z') ? '' : 'Z')
    : text;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function getLifecycleRefreshIntervalMs() {
  const raw = Number(process.env.CTM_LIFECYCLE_REFRESH_INTERVAL_MS || 0);
  return Number.isFinite(raw) && raw > 0 ? raw : LIFECYCLE_REFRESH_DEFAULT_INTERVAL_MS;
}

function shouldRefreshLifecycleAfterHarvest(state, harvestResult) {
  if (harvestResult?.partial) return false;
  if ((harvestResult?.messagesHarvested || 0) > 0) return true;
  const lastRefreshMs = parseTimestampMs(state?.last_lifecycle_refresh_at);
  return !lastRefreshMs || (Date.now() - lastRefreshMs) >= getLifecycleRefreshIntervalMs();
}

// Incremental harvest — only scan modified sessions
async function runHarvest(options = {}) {
  const { scope = 'all', maxDays, projectFilter, onProgress } = options;
  const maxFiles = Math.max(0, Number(options.maxFiles || 0));
  const budgetMs = _positiveMs(options.budgetMs, 0);
  const startedAt = Date.now();
  const budgetElapsed = () => budgetMs > 0 && Date.now() - startedAt >= budgetMs;
  const state = getHarvestState();
  const lastScan = state?.last_scan_at ? new Date(state.last_scan_at + 'Z') : null;
  const allFiles = sessionUtils.getAllSessionFiles()
    .sort((a, b) => String(a.filePath || '').localeCompare(String(b.filePath || '')));

  // Filter by scope
  let filesToScan = allFiles;
  if (scope === 'incremental' && lastScan) {
    filesToScan = allFiles.filter(f => {
      try {
        // ctm-disable ctm/no-main-sync ledger:MT-PROMPT-HARVEST-DB-OWNER
        const mtime = fs.statSync(f.filePath).mtime;
        return mtime > lastScan;
      } catch { return false; }
    });
  }
  if (maxDays) {
    const cutoff = new Date(Date.now() - maxDays * 86400000);
    filesToScan = filesToScan.filter(f => {
      try {
        // ctm-disable ctm/no-main-sync ledger:MT-PROMPT-HARVEST-DB-OWNER
        return fs.statSync(f.filePath).mtime > cutoff;
      } catch { return false; }
    });
  }
  if (projectFilter) {
    filesToScan = filesToScan.filter(f => f.projectPath.includes(projectFilter));
  }

  const eligibleFiles = filesToScan.length;
  let partial = false;
  let cursor = 0;
  let nextCursor = 0;
  let cursorWindow = false;
  if (scope === 'incremental' && maxFiles > 0) {
    cursor = getHarvestCursor(eligibleFiles);
    if (eligibleFiles > maxFiles || cursor > 0) {
      cursorWindow = true;
      nextCursor = Math.min(cursor + maxFiles, eligibleFiles);
      filesToScan = filesToScan.slice(cursor, nextCursor);
      partial = nextCursor < eligibleFiles;
    }
  }

  let totalHarvested = 0;
  let filesScanned = 0;
  let budgetPartial = false;
  for (let i = 0; i < filesToScan.length; i++) {
    if (i > 0 && budgetElapsed()) {
      budgetPartial = true;
      break;
    }
    const f = filesToScan[i];
    try {
      const count = await harvestSession(f.filePath, f.projectPath);
      totalHarvested += count;
      filesScanned++;
      if (onProgress && i % 10 === 0) {
        onProgress({ current: filesScanned, total: filesToScan.length, harvested: totalHarvested });
      }
    } catch (e) {
      filesScanned++;
      console.error(`[harvest] Error processing ${f.filePath}:`, e.message);
    }
  }
  if (budgetPartial) partial = true;

  const partialNextCursor = partial
    ? Math.min((cursorWindow ? cursor : 0) + filesScanned, Math.max(eligibleFiles - 1, 0))
    : 0;
  if (scope === 'incremental' && maxFiles > 0) {
    if (partial) {
      setHarvestCursor(partialNextCursor);
    } else {
      setHarvestCursor(0);
    }
  }

  const stateUpdates = {
    files_scanned: (state?.files_scanned || 0) + filesScanned,
    prompts_harvested: (state?.prompts_harvested || 0) + totalHarvested,
  };
  if (!partial) {
    stateUpdates.last_scan_at = new Date().toISOString().replace('T', ' ').replace('Z', '');
  }
  updateHarvestState(stateUpdates);

  const harvestResult = {
    filesScanned: filesToScan.length,
    totalFiles: allFiles.length,
    eligibleFiles,
    messagesHarvested: totalHarvested,
    partial,
    budgetPartial,
    nextCursor: partialNextCursor,
  };

  // Auto-refresh lifecycle statuses after a completed harvest batch. This
  // matching pass compares all prompt templates against all harvested user
  // messages, so running it on every idle timer cycle can burn a CTM worker
  // thread for tens of seconds even when no session content changed.
  const lifecycleBudgetMs = _positiveMs(
    options.lifecycleBudgetMs ?? process.env.CTM_LIFECYCLE_REFRESH_BUDGET_MS,
    3000
  );
  const lifecycle = shouldRefreshLifecycleAfterHarvest(state, harvestResult)
    ? refreshLifecycleStatuses({ budgetMs: lifecycleBudgetMs })
    : {
        skipped: true,
        reason: partial ? 'partial_harvest_batch' : 'not_due',
        next_due_ms: getLifecycleRefreshIntervalMs(),
      };

  return {
    ...harvestResult,
    lifecycle,
  };
}

// Get harvest preview (stats without scanning)
function getHarvestPreview() {
  const allFiles = sessionUtils.getAllSessionFiles();
  const state = getHarvestState();
  const lastScan = state?.last_scan_at ? new Date(state.last_scan_at + 'Z') : null;

  let totalSize = 0;
  let modifiedSince = 0;
  let oldest = null;
  let newest = null;
  const byProject = {};

  for (const f of allFiles) {
    try {
      // ctm-disable ctm/no-main-sync ledger:MT-PROMPT-HARVEST-DB-OWNER
      const stat = fs.statSync(f.filePath);
      totalSize += stat.size;
      if (lastScan && stat.mtime > lastScan) modifiedSince++;
      if (!oldest || stat.mtime < oldest) oldest = stat.mtime;
      if (!newest || stat.mtime > newest) newest = stat.mtime;
      const proj = f.projectPath.replace(/^\/Users\/[^/]+\//, '~/');
      byProject[proj] = (byProject[proj] || 0) + 1;
    } catch {}
  }

  return {
    totalSessions: allFiles.length,
    totalSizeMB: (totalSize / 1024 / 1024).toFixed(1),
    modifiedSinceLastScan: modifiedSince,
    dateRange: { oldest: oldest?.toISOString(), newest: newest?.toISOString() },
    projects: Object.entries(byProject).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    lastScan: state?.last_scan_at || null,
    totalHarvested: state?.prompts_harvested || 0,
  };
}

// ============================================================
// Autocomplete Engine — local fuzzy search on harvested data
// ============================================================

let _autocompleteCache = null;
let _autocompleteCacheTime = 0;
const CACHE_TTL = 60000; // Refresh cache every 60s

function buildAutocompleteIndex() {
  let rows;
  try {
    const d = dbModule.getDomainDb('telemetry'); // prompt_executions is telemetry
    rows = d.prepare(`
      SELECT message_text, session_id, project_path, role, executed_at
      FROM prompt_executions
      ORDER BY executed_at DESC
      LIMIT 5000
    `).all();
  } catch (err) {
    console.error('[autocomplete] Failed to query prompt_executions:', err.code || err.message);
    return [];
  }

  const entries = [];
  for (const row of rows) {
    // User messages → autocomplete suggestions
    if (row.role === 'user') {
      // Strip XML/HTML tags and get first meaningful line
      const cleanText = row.message_text.replace(/<[^>]+>/g, '').trim();
      const firstLine = cleanText.split('\n').find(l => l.trim().length > 5)?.trim() || '';
      if (firstLine.length > 10) {
        entries.push({
          text: firstLine.slice(0, 200),
          fullText: cleanText.slice(0, 1000),
          type: 'history',
          sessionId: row.session_id,
          project: row.project_path,
          at: row.executed_at,
        });
      }
    }
  }

  // Also include prompts from the library
  try {
    const d = dbModule.getDomainDb('core'); // prompts is core
    const prompts = d.prepare('SELECT id, title, content FROM prompts ORDER BY updated_at DESC LIMIT 200').all();
    for (const p of prompts) {
      entries.push({
        text: p.title,
        fullText: (p.content || '').slice(0, 1000),
        type: 'library',
        promptId: p.id,
      });
    }
  } catch {}

  return entries;
}

function getAutocompleteIndex() {
  const now = Date.now();
  if (_autocompleteCache && now - _autocompleteCacheTime < CACHE_TTL) {
    return _autocompleteCache;
  }
  _autocompleteCache = buildAutocompleteIndex();
  _autocompleteCacheTime = now;
  return _autocompleteCache;
}

function invalidateAutocompleteCache() {
  _autocompleteCache = null;
}

// Fuzzy search autocomplete entries
function searchAutocomplete(query, limit = 8) {
  if (!query || query.length < 2) return [];
  const index = getAutocompleteIndex();
  const queryLower = query.toLowerCase().trim();
  const queryWords = queryLower.split(/\s+/).filter(w => w.length >= 2);
  if (queryWords.length === 0) return [];

  const scored = [];
  const seen = new Set();
  const nonPrefix = []; // collect non-prefix for BM25

  for (const entry of index) {
    const textLower = entry.text.toLowerCase();
    const dedup = textLower.slice(0, 150);
    if (seen.has(dedup)) continue;
    seen.add(dedup);

    // Prefix match (strongest signal — keep as fast path)
    if (textLower.startsWith(queryLower)) {
      scored.push({ ...entry, score: 100 + (entry.type === 'library' ? 2 : 0) });
      continue;
    }
    nonPrefix.push(entry);
  }

  // BM25 rank the non-prefix matches
  if (_bm25 && nonPrefix.length > 0) {
    const docs = nonPrefix.map(e => ({ ...e, text: (e.fullText || e.text) }));
    const ranked = _bm25.bm25Rerank(docs, query);
    for (const r of ranked) {
      if (r._bm25 > 0) {
        scored.push({ ...r, score: Math.min(r._bm25 * 10, 90) + (r.type === 'library' ? 2 : 0) });
      }
    }
  } else {
    // Fallback: original word-match scoring
    for (const entry of nonPrefix) {
      const textLower = entry.text.toLowerCase();
      const fullLower = (entry.fullText || '').toLowerCase();
      let allMatch = true;
      let wordScore = 0;
      for (const w of queryWords) {
        if (textLower.includes(w)) wordScore += 10;
        else if (fullLower.includes(w)) wordScore += 5;
        else { allMatch = false; break; }
      }
      if (allMatch && wordScore > 0) {
        if (entry.type === 'library') wordScore += 2;
        scored.push({ ...entry, score: wordScore });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.at || '').localeCompare(a.at || ''));
  return scored.slice(0, limit).map(({ score, _bm25, ...entry }) => entry);
}

function _augmentWithEffectiveness(results) {
  try { ensureEffectivenessTable(); } catch {} // init once, not per-row
  return results.map(r => {
    try {
      const text = r.fullText || r.text || '';
      if (text.length < 20) return r;
      const eff = _getEffectivenessQuick(text);
      if (eff && eff.sample_count >= 1) {
        r.avgOutcome = eff.avg_outcome;
        r.sampleCount = eff.sample_count;
      }
    } catch {}
    return r;
  });
}

// Find similar past prompts (more thorough than autocomplete)
function findSimilarPrompts(text, limit = 5, excludePromptId = null) {
  if (!text || text.length < 20) return [];
  const index = getAutocompleteIndex();
  const queryLower = text.toLowerCase().trim();

  // Filter candidates
  const candidates = [];
  const seen = new Set();
  for (const entry of index) {
    if (entry.type === 'tool_context') continue;
    if (excludePromptId && entry.type === 'library' && entry.promptId === excludePromptId) continue;
    const fullLower = (entry.fullText || entry.text).toLowerCase();
    if (fullLower.trim() === queryLower || queryLower.startsWith(fullLower.trim())) continue;
    const key = fullLower.slice(0, 100);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(entry);
  }

  if (candidates.length === 0) return [];

  // BM25 ranking
  if (_bm25) {
    const docs = candidates.map(e => ({ ...e, text: (e.fullText || e.text) }));
    const ranked = _bm25.bm25Rerank(docs, text);
    const results = ranked.filter(r => r._bm25 > 0).slice(0, limit).map(({ _bm25, ...entry }) => entry);
    return _augmentWithEffectiveness(results);
  }

  // Fallback: original word-overlap scoring
  const queryWords = text.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  if (queryWords.length === 0) return [];
  const scored = [];
  for (const entry of candidates) {
    const fullLower = (entry.fullText || entry.text).toLowerCase();
    let matchCount = 0;
    for (const w of queryWords) {
      if (fullLower.includes(w)) matchCount++;
    }
    const matchRatio = matchCount / queryWords.length;
    if (matchRatio >= 0.3) {
      scored.push({ ...entry, matchRatio, matchCount });
    }
  }
  scored.sort((a, b) => b.matchRatio - a.matchRatio || b.matchCount - a.matchCount);
  return _augmentWithEffectiveness(scored.slice(0, limit));
}

// ============================================================
// Pattern Detection — identify reusable prompt patterns
// ============================================================

function detectPatterns() {
  const d = dbModule.getDomainDb('telemetry'); // prompt_executions + prompt_patterns are telemetry
  const userMsgs = d.prepare(`
    SELECT message_text, project_path, session_id, executed_at
    FROM prompt_executions
    WHERE role = 'user' AND length(message_text) > 20
    ORDER BY executed_at DESC
    LIMIT 2000
  `).all();

  // Normalize and group
  const normalized = new Map(); // normalized_text -> [{original, session, project, at}]

  for (const msg of userMsgs) {
    const norm = normalizePrompt(msg.message_text);
    if (norm.length < 15) continue;

    if (!normalized.has(norm)) normalized.set(norm, []);
    normalized.get(norm).push({
      original: msg.message_text.slice(0, 500),
      session: msg.session_id,
      project: msg.project_path,
      at: msg.executed_at,
    });
  }

  // Find patterns with 2+ occurrences
  const patterns = [];
  for (const [norm, instances] of normalized) {
    if (instances.length >= 2) {
      patterns.push({
        normalizedText: norm.slice(0, 200),
        frequency: instances.length,
        example: instances[0].original,
        sessions: [...new Set(instances.map(i => i.session))].slice(0, 5),
        projects: [...new Set(instances.map(i => i.project))],
        lastUsed: instances[0].at,
      });
    }
  }

  patterns.sort((a, b) => b.frequency - a.frequency);

  // Save to DB
  const upsert = d.prepare(`
    INSERT INTO prompt_patterns (normalized_text, frequency, example_text, sessions, projects, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(normalized_text) DO UPDATE SET
      frequency = excluded.frequency,
      example_text = excluded.example_text,
      sessions = excluded.sessions,
      projects = excluded.projects,
      last_used_at = excluded.last_used_at,
      updated_at = datetime('now')
  `);

  const txn = d.transaction(() => {
    for (const p of patterns.slice(0, 100)) {
      upsert.run(
        p.normalizedText,
        p.frequency,
        p.example,
        JSON.stringify(p.sessions),
        JSON.stringify(p.projects),
        p.lastUsed
      );
    }
  });
  txn();

  return patterns.slice(0, 50);
}

// Normalize a prompt for pattern matching
function normalizePrompt(text) {
  return text
    .toLowerCase()
    .replace(/['"]/g, '')
    .replace(/\b(the|a|an|is|are|was|were|be|been|being|have|has|had|do|does|did|will|would|could|should|can|may|might|shall|this|that|these|those|it|its|my|your|our|their)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ============================================================
// Prompt Copilot — AI-powered suggestions
// ============================================================

async function getCopilotSuggestion(currentText, context = {}) {
  // Build context from similar prompts and recent session activity
  // Exclude the current prompt being edited so it doesn't suggest itself
  const excludeId = context.promptId ? Number(context.promptId) : null;
  const similar = findSimilarPrompts(currentText, 3, excludeId);

  // Local fallback when the model call fails — suggest based on similar prompts
  const localSuggestion = () => {
    if (similar.length === 0) return null;
    const best = similar[0];
    const suggestion = similar.length === 1
      ? `Similar prompt found: "${best.text.slice(0, 120)}"`
      : `${similar.length} similar prompts found. Most relevant: "${best.text.slice(0, 120)}"`;
    return { suggestion, improved: best.fullText || best.text, quality: 'unknown' };
  };
  const similarContext = similar.length > 0
    ? '\n\nSimilar prompts from history:\n' + similar.map(s =>
      `- "${s.text}" (${s.type === 'library' ? 'from library' : 'used ' + (s.at || 'before')})`
    ).join('\n')
    : '';

  const prompt = `You are a Prompt Copilot — helping a developer write better prompts for Claude Code.

The user is currently writing this prompt:
"${currentText.slice(0, 1000)}"
${similarContext}
${context.projectPath ? `\nProject: ${context.projectPath}` : ''}

Give a brief suggestion (2-3 sentences max) to improve this prompt. Focus on:
- Clarity: Is the intent clear?
- Specificity: Are file paths, function names, or scope mentioned?
- Efficiency: Could this be more concise without losing meaning?

If the prompt is already good, say so briefly. If you have a concrete improvement, show the improved version.

Respond in JSON: {"suggestion": "...", "improved": "..." or null, "quality": "good"|"needs_work"|"vague"}`;

  try {
    const result = await callBackgroundLlm([{ role: 'user', content: prompt }], {
      task: 'prompt-copilot',
      maxTokens: 300,
    });
    const text = result.text || '';
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return { suggestion: text.slice(0, 300), improved: null, quality: 'unknown' };
    return JSON.parse(match[0]);
  } catch (e) {
    console.error('[copilot] Error:', e.message);
    return localSuggestion();
  }
}

// Local copilot fallback — keyword search over prompt history (no API key needed)
function copilotChatLocal(userMessage, recentPrompts, patterns) {
  const msg = userMessage.toLowerCase();

  // Pattern queries
  if (msg.includes('pattern') || msg.includes('common') || msg.includes('frequent') || msg.includes('most')) {
    if (patterns.length === 0) return { reply: 'No patterns detected yet. Run "Harvest" first to scan your sessions, then "Re-detect" in the Patterns view.', error: false };
    const lines = patterns.slice(0, 8).map((p, i) =>
      `${i + 1}. "${(p.example_text || '').slice(0, 100)}" — used ${p.frequency}x`
    );
    return { reply: `Your top prompt patterns:\n\n${lines.join('\n')}\n\nTotal: ${patterns.length} patterns detected.`, error: false };
  }

  // Search queries
  if (msg.includes('search') || msg.includes('find') || msg.includes('about') || msg.includes('last') || msg.includes('when') || msg.includes('did i')) {
    const keywords = msg.replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(w => w.length > 3 && !['search','find','about','what','when','last','that','this','have','with','from','prompt'].includes(w));
    if (keywords.length === 0) return { reply: 'Try asking about a specific topic, e.g. "find prompts about authentication" or "when did I ask about refactoring?"', error: false };
    const matches = recentPrompts.filter(p => {
      const t = p.message_text.toLowerCase();
      return keywords.some(k => t.includes(k));
    }).slice(0, 5);
    if (matches.length === 0) return { reply: `No recent prompts found matching: ${keywords.join(', ')}. Try different keywords or run Harvest to scan more sessions.`, error: false };
    const lines = matches.map(p =>
      `- [${p.executed_at?.slice(0, 10) || '?'}] "${p.message_text.slice(0, 120)}..." (${p.project_path || 'unknown project'})`
    );
    return { reply: `Found ${matches.length} matching prompts:\n\n${lines.join('\n')}`, error: false };
  }

  // Stats
  if (msg.includes('stat') || msg.includes('how many') || msg.includes('count') || msg.includes('total')) {
    const d = dbModule.getDomainDb('telemetry'); // prompt_executions is telemetry
    const total = d.prepare('SELECT COUNT(*) as c FROM prompt_executions').get()?.c || 0;
    const userCount = d.prepare("SELECT COUNT(*) as c FROM prompt_executions WHERE role = 'user'").get()?.c || 0;
    const projects = d.prepare('SELECT COUNT(DISTINCT project_path) as c FROM prompt_executions').get()?.c || 0;
    return { reply: `Prompt stats:\n- Total harvested messages: ${total}\n- User prompts: ${userCount}\n- Projects: ${projects}\n- Patterns detected: ${patterns.length}`, error: false };
  }

  // Quality/improvement queries
  if (msg.includes('improve') || msg.includes('better') || msg.includes('quality') || msg.includes('how can i')) {
    const currentText = recentPrompts[0]?.message_text || '';
    if (currentText.length > 20) {
      const quality = assessPromptQuality(currentText);
      const eff = getEffectivenessForPrompt(currentText);
      let reply = `Quality assessment: ${quality.quality}\n${quality.hint}\n`;
      if (eff) {
        reply += `\nHistorical effectiveness: ${eff.avg_outcome > 0 ? '+' : ''}${eff.avg_outcome.toFixed(2)} across ${eff.sample_count} uses.`;
        if (eff.best_variant && eff.best_variant !== currentText) {
          reply += `\n\nA more effective variant:\n"${eff.best_variant.slice(0, 200)}"`;
        }
      }
      return { reply, error: false };
    }
    return { reply: 'Open a prompt first, then ask "How can I improve this prompt?"', error: false };
  }

  // Effectiveness/outcome queries
  if (msg.includes('effective') || msg.includes('success') || msg.includes('outcome') || (msg.includes('work') && msg.includes('well'))) {
    try {
      const d = dbModule.getDomainDb('telemetry'); // prompt_effectiveness is telemetry
      ensureEffectivenessTable();
      const top = d.prepare('SELECT normalized_text, avg_outcome, sample_count FROM prompt_effectiveness WHERE sample_count >= 3 ORDER BY avg_outcome DESC LIMIT 5').all();
      const bottom = d.prepare('SELECT normalized_text, avg_outcome, sample_count FROM prompt_effectiveness WHERE sample_count >= 3 ORDER BY avg_outcome ASC LIMIT 5').all();
      let reply = 'Prompt effectiveness analysis:\n\n';
      if (top.length > 0) {
        reply += 'Most effective prompts:\n' + top.map((r, i) => `${i + 1}. "${r.normalized_text.slice(0, 80)}" (${r.avg_outcome > 0 ? '+' : ''}${r.avg_outcome.toFixed(2)}, ${r.sample_count} uses)`).join('\n');
      }
      if (bottom.length > 0) {
        reply += '\n\nLeast effective:\n' + bottom.map((r, i) => `${i + 1}. "${r.normalized_text.slice(0, 80)}" (${r.avg_outcome.toFixed(2)}, ${r.sample_count} uses)`).join('\n');
      }
      return { reply: reply || 'No effectiveness data yet. Run "Harvest" and then update effectiveness.', error: false };
    } catch { return { reply: 'Effectiveness data not available. Run harvest first.', error: false }; }
  }

  // Workflow/trajectory queries
  if (msg.includes('workflow') || msg.includes('after') || msg.includes('follow') || msg.includes('sequence') || msg.includes('next')) {
    const keywords = msg.replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(w => w.length > 3 && !['workflow','after','follow','sequence','next','what','usually','typically','then'].includes(w));
    if (keywords.length > 0) {
      const matches = recentPrompts.filter(p => {
        const t = p.message_text.toLowerCase();
        return keywords.some(k => t.includes(k));
      }).slice(0, 3);
      if (matches.length > 0) {
        const d = dbModule.getDomainDb('telemetry'); // prompt_executions is telemetry
        let reply = 'Workflow analysis:\n';
        for (const m of matches) {
          const nextMsgs = d.prepare("SELECT message_text FROM prompt_executions WHERE session_id = ? AND message_index > ? AND role = 'user' ORDER BY message_index ASC LIMIT 3").all(m.session_id, m.message_index || 0);
          if (nextMsgs.length > 0) {
            reply += `\nAfter "${m.message_text.slice(0, 60)}...":\n`;
            reply += nextMsgs.map((n, i) => `  ${i + 1}. "${n.message_text.slice(0, 80)}"`).join('\n') + '\n';
          }
        }
        return { reply, error: false };
      }
    }
    return { reply: 'Try "What\'s my workflow for [topic]?" with a specific topic keyword.', error: false };
  }

  // Help / default
  return { reply: `I can help with your prompt history (no API key needed for local features):\n\n- "What are my most common patterns?" — show detected patterns\n- "Find prompts about [topic]" — search your history\n- "How many prompts?" — show stats\n\nFor AI-powered suggestions, set ANTHROPIC_API_KEY in the server environment.`, error: false };
}
// @a4-epilogue-begin
srv.$provide({
  get _bm25() { return _bm25; }, set _bm25(v) { _bm25 = v; }, get getHarvestState() { return getHarvestState; },
  get updateHarvestState() { return updateHarvestState; }, get harvestSession() { return harvestSession; },
  get _positiveMs() { return _positiveMs; },
  get getLifecycleRefreshCursor() { return getLifecycleRefreshCursor; },
  get setLifecycleRefreshCursor() { return setLifecycleRefreshCursor; },
  get runHarvest() { return runHarvest; }, get getHarvestPreview() { return getHarvestPreview; },
  get getAutocompleteIndex() { return getAutocompleteIndex; },
  get invalidateAutocompleteCache() { return invalidateAutocompleteCache; },
  get searchAutocomplete() { return searchAutocomplete; },
  get findSimilarPrompts() { return findSimilarPrompts; }, get detectPatterns() { return detectPatterns; },
  get normalizePrompt() { return normalizePrompt; },
  get getCopilotSuggestion() { return getCopilotSuggestion; },
  get copilotChatLocal() { return copilotChatLocal; },
}, 'lffffffffffffffff');
}; // @a4-epilogue-end
