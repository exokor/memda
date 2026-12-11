'use strict';
const S = require('../state');
const fs = require('fs');
const { homeDir: homeDirectory, homeEnv } = require('@memda/shared/platform/fs-path.js');
const AGENT_MODEL_CACHE_TTL = 5000;
const MODEL_SYNC_BATCH_ITEMS = 8;



// Walk a JSONL chunk backwards for the per-session model facts Claude Code records:
// `identity` (the `attachment.type === 'model'` record written at session start and on `/model` —
// what the session was SET to, verbatim), `turn` (the latest non-sidechain assistant row's
// `message.model` — what actually SERVED), and `failure` (the newest assistant row Claude Code
// flagged with `isApiErrorMessage`, which is what a REFUSED turn looks like: `message.model` is
// `<synthetic>` and `apiErrorStatus` carries the provider status when there was one).
// normalizeClaudeModelId refuses to invent a concrete id for a bare alias literal such as "sonnet".
//
// `failure` is recorded ONLY while `turn` is still null in this newest-first walk, so a
// newer successful turn (which is reached first) clears it -- and a failure found first never stops
// the scan before the older good turn is found. The refusal row still can never become `turn`:
// `<synthetic>` keeps failing normalizeClaudeModelId.
function _scanJsonlForClaudeModelInfo(raw) {
  const lines = raw.split('\n');
  let identity = null;
  let turn = null;
  let failure = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    // Cheap pre-filter so we don't JSON.parse every user/system line.
    if (line.indexOf('"model"') === -1 && line.indexOf('"attachment"') === -1 && line.indexOf('"isApiErrorMessage"') === -1) continue;
    try {
      const rec = JSON.parse(line);
      if (!rec) continue;
      const observedAtMs = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
      const atMs = Number.isFinite(observedAtMs) ? observedAtMs : 0;
      if (!identity && rec.type === 'attachment' && rec.attachment && rec.attachment.type === 'model') {
        const modelId = rec.attachment.identity && rec.attachment.identity.modelId;
        if (typeof modelId === 'string' && modelId.trim()) {
          identity = {
            modelId,
            marketingName: (rec.attachment.identity && rec.attachment.identity.marketingName) || '',
            observedAtMs: atMs,
          };
        }
      } else if (!turn && rec.type === 'assistant' && rec.isSidechain !== true) {
        const norm = S.normalizeClaudeModelId(rec.message && rec.message.model);
        // `<synthetic>` (API-error) rows fail normalizeClaudeModelId, so they never carry an effort either.
        if (norm) {
          const effort = [rec.effort, rec.perTurnEffort].find((v) => typeof v === 'string' && v.trim());
          turn = { model: norm.id, context1m: norm.context1m, observedAtMs: atMs, effort: effort ? effort.trim() : null };
        } else if (!failure && rec.isApiErrorMessage === true) {
          failure = {
            status: Number.isSafeInteger(rec.apiErrorStatus) ? rec.apiErrorStatus : null,
            atMs, turnId: rec.uuid ?? null, requestId: rec.requestId ?? null,
          };
        }
      }
      if (identity && turn) break;
    } catch { /* skip malformed line */ }
  }
  return { identity, turn, failure };
}

function getClaudeCodeModelInfoFromJsonl(jsonlPath) {
  if (!jsonlPath) return null;
  try {
    const view = S.transcriptSource.statTranscriptSync(jsonlPath);
    if (!view.exists) return null; // missing/unreadable
    const size = view.size;
    if (size <= S._CLAUDE_JSONL_MODEL_TAIL_BYTES) {
      return _scanJsonlForClaudeModelInfo(S.transcriptSource.readTranscriptBufferSync(jsonlPath).toString('utf8'));
    }
    // Large file: read only the trailing window, dropping the leading partial line
    // (the tail boundary almost certainly splits one).
    const tail = S.transcriptSource.readTranscriptRangeSync(jsonlPath, size - S._CLAUDE_JSONL_MODEL_TAIL_BYTES, size).toString('utf8');
    const nl = tail.indexOf('\n');
    const found = _scanJsonlForClaudeModelInfo(nl >= 0 ? tail.slice(nl + 1) : tail);
    // An identity record older than the tail window is legitimately superseded by a newer turn
    // inside it, so a tail that found EITHER fact is answer enough. Only a tail that found
    // nothing pays the full read (the cost the old code always paid).
    if (found.identity || found.turn) return found;
    return _scanJsonlForClaudeModelInfo(S.transcriptSource.readTranscriptBufferSync(jsonlPath).toString('utf8'));
  } catch { /* file unreadable */ }
  return null;
}

// The per-session Claude model truth (shape: claude-model-truth.js truthFromTranscriptFacts),
// read ONLY from that session's own transcript. No global file is consulted: a `/model` switch in
// one session must never relabel another.
// The third transcript fact (a refused turn) rides along as `lastTurnFailure`; it feeds the
// lead-model switch's failure branch and NOTHING that names a model.
function getClaudeSessionModelTruth({ jsonlPath } = {}) {
  const info = getClaudeCodeModelInfoFromJsonl(jsonlPath) || {};
  return S.truthFromTranscriptFacts(info.identity || null, info.turn || null, info.failure || null);
}

function openCodexStateDb(homeDir = homeDirectory()) {
  const Database = require('better-sqlite3');
  const dbPath = S.codexPaths.codexStateDbPath(homeDir);
  if (!fs.existsSync(dbPath)) return null;
  return new Database(dbPath, { readonly: true });
}

// exact-id only (state DB row, then that thread's rollout turn_context tail); never another
// thread, never rollout session_meta. null when the thread has no observed model.
function getCodexThreadModelTruth(threadId, homeDir = homeDirectory()) {
  const stateRow = S.getCodexStateThreadById(threadId, homeDir);
  if (stateRow?.model) {
    const at = Number(stateRow.updated_at_ms) || (Number(stateRow.updated_at) || 0) * 1000;
    return { model_id: String(stateRow.model), model_source: 'codex:state-db', model_observed_at: at || Date.now() };
  }
  for (const filePath of S.findCodexSessionFilesByFilename(threadId, null, homeDir)) {
    const model = getCodexTurnContextModelFromJsonl(filePath);
    if (!model) continue;
    const at = Math.floor(S.transcriptSource.statTranscriptSync(filePath).mtimeMs) || 0;
    return { model_id: model, model_source: 'codex:turn-context', model_observed_at: at || Date.now() };
  }
  return null;
}

function getCodexThreadModel(threadId, homeDir = homeDirectory()) {
  return getCodexThreadModelTruth(threadId, homeDir)?.model_id || null;
}

function _scanJsonlForCodexTurnContextModel(raw) {
  const lines = String(raw || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || line.indexOf('"model"') === -1 || line.indexOf('"turn_context"') === -1) continue;
    try {
      const rec = JSON.parse(line);
      if (rec?.type !== 'turn_context') continue;
      const model = rec.payload?.model || rec.payload?.model_id;
      if (model) return String(model);
    } catch { /* skip malformed/partial lines */ }
  }
  return null;
}

function getCodexTurnContextModelFromJsonl(jsonlPath) {
  if (!jsonlPath) return null;
  try {
    const view = S.transcriptSource.statTranscriptSync(jsonlPath);
    if (!view.exists) return null;
    const size = view.size;
    if (size <= S._CODEX_JSONL_MODEL_TAIL_BYTES) {
      return _scanJsonlForCodexTurnContextModel(S.transcriptSource.readTranscriptBufferSync(jsonlPath).toString('utf8'));
    }
    const tail = S.transcriptSource.readTranscriptRangeSync(jsonlPath, size - S._CODEX_JSONL_MODEL_TAIL_BYTES, size).toString('utf8');
    const nl = tail.indexOf('\n');
    const found = _scanJsonlForCodexTurnContextModel(nl >= 0 ? tail.slice(nl + 1) : tail);
    if (found) return found;
    return _scanJsonlForCodexTurnContextModel(S.transcriptSource.readTranscriptBufferSync(jsonlPath).toString('utf8'));
  } catch { /* file unreadable */ }
  return null;
}

// OpenCode persists the model REALLY in use for each session in its own SQLite
// store (~/.local/share/opencode/opencode.db, `session.model` as JSON
// {id, providerID}), and rewrites it the instant the user switches models inside
// the TUI. CTM passes `--model` only for an explicit pick (and none otherwise),
// so the model chip would otherwise lie whenever the session is actually running a
// different model (e.g. the user picked Kimi inside the TUI). Read the live value back so the chip
// reflects the truth. Matched by working directory — CTM launches one OpenCode per
// (worktree) cwd, and OpenCode records the absolute directory on the session row.
function opencodeDataDbPath(homeDir = homeDirectory(), env = process.env) {
  const diagnosticPath = !env.OPENCODE_DATA_DIR && !env.XDG_DATA_HOME ? process.env.CTM_OPENCODE_DB_PATH : '';
  return env.OPENCODE_DB_PATH || diagnosticPath || S.OPENCODE_DB_PATH(undefined, { ...env, ...homeEnv(homeDir) });
}

function _parseOpencodeModelValue(raw) {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  // Newer OpenCode stores `{"id":"...","providerID":"..."}`; tolerate a plain
  // string id from older builds. Return the bare model id — resolveModelToRegistry
  // infers the provider (kimi→moonshot, glm→zai, claude→anthropic, …) and the
  // client pretty-prints it.
  if (text[0] === '{') {
    try {
      const obj = JSON.parse(text);
      const id = obj && (obj.id || obj.modelID || obj.model);
      return id ? String(id) : null;
    } catch { return null; }
  }
  return text;
}

function getOpencodeSessionModel({ sessionId, homeDir = homeDirectory(), env = process.env } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const dbPath = opencodeDataDbPath(homeDir, env);
  if (!fs.existsSync(dbPath)) return null;
  let db = null;
  try {
    const Database = require('better-sqlite3');
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 2000');
    const row = db.prepare('SELECT model FROM session WHERE id = ?').get(id);
    return row ? _parseOpencodeModelValue(row.model) : null;
  } catch {
    // OpenCode not installed, schema drift (older JSON-file storage), or a locked
    // DB — model detection is best-effort UI sugar, so degrade to null and the
    // caller keeps the launch default.
    return null;
  } finally {
    try { if (db) db.close(); } catch {}
  }
}

function getCodexThreadTitle(sessionCwd, sessionCreatedAt, homeDir = homeDirectory()) {
  const row = S.findCodexThreadForSession({
    cwd: sessionCwd,
    createdAtMs: sessionCreatedAt,
    homeDir,
    maxDelaySec: 180,
  });
  if (row?._source === 'codex_state') return null;
  const title = row?.title || row?.provider_title || '';
  return title ? title.slice(0, 80) : null;
}

function getCodexThreadTitleById(threadId, homeDir = homeDirectory()) {
  const row = S.getCodexThreadById(threadId, homeDir);
  if (row?._source === 'codex_state') return null;
  const title = row?.title || row?.provider_title || '';
  return title ? title.slice(0, 80) : null;
}

function getCodexThreadAgentName(threadId, homeDir = homeDirectory(), getTitleSpecFn = S.getTitleSpec) { // threads.name, state DB only, never spawns
  if (!getTitleSpecFn('codex')?.readsUserName) return ''; // honour titleSpec:null kill switch on the inbound read
  const stateName = (S.getCodexStateThreadById(threadId, homeDir) || {}).name;
  return String(stateName || (S.getCodexThreadById(threadId, homeDir) || {}).name || '');
}
function normalizeTitleText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function isGenericCodingSessionLabel(label, agentType = 'codex') {
  const text = normalizeTitleText(label);
  if (!text) return true;
  const lower = text.toLowerCase();
  if (agentType === 'codex') {
    return lower === 'codex'
      || lower === 'codex session'
      || lower === 'new codex session'
      || lower === 'coding...'
      || /^codex:\s*(~|\/|\.\.?\/|$)/i.test(text);
  }
  return lower === 'coding...'
    || lower === 'new session'
    || lower === 'session';
}

function resolveModelToRegistry(modelName) {
  if (!modelName) return null;
  let provider = null;
  const slash = String(modelName).indexOf('/');
  if (slash > 0) provider = String(modelName).slice(0, slash).toLowerCase();
  else if (/^claude-/i.test(modelName)) provider = 'anthropic';
  else if (/^(gpt|o[1-9])/i.test(modelName)) provider = 'openai';
  else if (/^(gemini|text-embedding)/i.test(modelName)) provider = 'google';
  else if (/^deepseek/i.test(modelName)) provider = 'deepseek';
  else if (/^(kimi|moonshot)/i.test(modelName)) provider = 'moonshot';
  else if (/^glm-/i.test(modelName)) provider = 'zai';
  return { model_id: modelName, model_provider: provider };
}

function _modelArgValue(args) {
  if (!Array.isArray(args)) return null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || '');
    if ((arg === '--model' || arg === '-m') && args[i + 1]) return String(args[i + 1]);
    if (arg.startsWith('--model=') || arg.startsWith('-m=')) return arg.slice(arg.indexOf('=') + 1);
  }
  return null;
}

function createCodingAgentModelSync({
  sessions,
  dbModule,
  broadcastSessionList,
  resolveClaudeJsonlPath,
  // Batch variant — resolves many sessions' claude JSONL paths in ONE off-thread pass
  // (identity DB reads happen on the read pool, not per-session on main inside the gather loop).
  // Optional: absent → the legacy per-session resolveClaudeJsonlPath callback is used.
  resolveClaudeJsonlPathsBatch,
  resolveAgentModelsOffThread,
  persistModelSelections,
  modelSyncYield,
  modelSyncNow,
  reportModelSyncDiagnostic,
  mustResolve, // optional (id) => boolean: resolve this session every pass even if its signature is unchanged (pending lead-model request)
  modelStateRuntime,
}) {
  // Per-key { resolved, at } entries. A GLOBAL cache timestamp (the old shape) let any session's
  // successful resolve refresh the TTL for every other cached key, so a stale per-key entry (e.g. a
  // session whose jsonl watcher stopped firing) could never expire as long as other sessions kept
  // resolving. Stamping `at` per key means each entry expires on its own schedule.
  const agentModelCache = {};
  // The slice clock is defined BEFORE the state factory so the factory can be handed it; the factory
  // never invokes it (or any other injected callback) during construction.
  const nowForSlice = typeof modelSyncNow === 'function' ? modelSyncNow : () => Date.now();
  /*
   * The per-factory model-scan state AND the skip-cache signature/completion
   * state (signature + opencode source-revision maps, the ONE signature builder, the captured-currentness
   * predicate, the completion recorder) now live in lib/coding-session-model-sync-state.js -- see its
   * header for the invariants. The parent keeps the environment-derived TTL constant, its loops, batches,
   * generation/in-flight admission, diagnostics, title persistence and the applier, and injects its
   * existing callbacks. The generation callback is a THUNK, so nothing is evaluated before
   * `modelSyncGeneration` below is initialized.
   */
  const modelSyncState = S.createCodingSessionModelSyncState({
    modelProviderEnv: S.modelProviderEnv, sameOwner: S.sameOwner, liveSession: _liveSession, fileMtime: _modelSyncFileMtime,
    modelStateRuntime, currentGeneration: () => modelSyncGeneration,
    modelArgValue: _modelArgValue, now: nowForSlice,
  });
  let modelSyncGeneration = 0;
  let modelSyncInFlight = null, repairCensusReported = false; // Repair census printed once per process
  let modelSyncRerunRequested = false;
  // Windowed (never dedup-forever) diagnostics — a persisting reason re-reports every
  // MODEL_SYNC_DIAGNOSTIC_REPEAT_MS with an occurrence count instead of staying silent after boot.
  const _modelSyncDiagnostics = S.createModelSyncDiagnosticReporter({ sink: reportModelSyncDiagnostic, now: nowForSlice });
  // ONE per-factory model-truth ledger: transcript facts are fed in below; hook
  // observations arrive through observeClaudeModel and outrank them.
  const claudeModelLedger = S.createClaudeModelTruth();
  const yieldForSlice = typeof modelSyncYield === 'function'
    ? modelSyncYield
    : () => new Promise((resolve) => setImmediate(resolve));

  // The ONE raw session-map read in this file (session-access ratchet): both the off-thread
  // staleness check and observeClaudeModel resolve a live session through it.
  function _liveSession(sessionKey) {
    return sessions.get(sessionKey);
  }

  function _applyClaudeTruthFields(session, truth) {
    let changed = false;
    const next = S.claudeTruthFields(truth);
    for (const key of Object.keys(next)) {
      if (session[key] !== next[key]) {
        session[key] = next[key];
        changed = true;
      }
    }
    return changed;
  }

  function _claudeTruthNeedsApply(session, truth) { // lastTurn/observedAt too — comparing only selected/source froze the tooltip's "Last turn:"/"as of" at the first observation once a session's source settled
    if (!truth) return false;
    return String(session.model_selected || '') !== (truth.selected || '')
      || String(session.model_source || '') !== (truth.source || '') || String(session.model_last_turn || '') !== (truth.lastTurn || '') || Number(session.model_observed_at || 0) !== (truth.observedAtMs || 0)
      || String(session.model_effort || '') !== (truth.effort || '');
  }

  function _forgetClaudeModelCache(sessionId) {
    const prefix = `claude:${sessionId}:`;
    for (const key of Object.keys(agentModelCache)) {
      if (key.startsWith(prefix)) delete agentModelCache[key];
    }
  }

  function _modelSyncFileMtime(session) {
    const sourceIds = [session?._claudeSessionId, session?.agentSessionId, session?.id];
    for (const sourceId of sourceIds) {
      const cursor = S.rowCursorRegistry.get(sourceId);
      if (cursor && Number(cursor.jsonlMtimeMs) > 0) return Number(cursor.jsonlMtimeMs);
    }
    const direct = Number(
      session?.jsonlMtimeMs
      ?? session?._jsonlMtimeMs
      ?? session?.fileMtimeMs
      ?? session?.modifiedAt,
    );
    if (Number.isFinite(direct) && direct > 0) return direct;
    return Date.parse(String(session?.modifiedAt || '')) || 0;
  }

  function _reportModelSyncDiagnostic(reason, err, generation = modelSyncGeneration, intent = null) {
    _modelSyncDiagnostics.report(reason, err, generation, intent);
  }

  async function _persistModelSelectionBatch(intents, generation) {
    if (typeof persistModelSelections === 'function') {
      return persistModelSelections(intents, { generation });
    }
    const dbPath = typeof dbModule.getDbPath === 'function' ? dbModule.getDbPath() : '';
    return S.requestOnActiveDbOwner(
      dbPath,
      'persistModelSelections',
      { generation, intents },
      { bestEffort: true, timeoutMs: 30 * 1000 },
    );
  }

  function _persistSessionModel(session, model) {
    if (!session || !model?.model_id) return;
    try {
      if (typeof dbModule.updateCodingSessionModel === 'function') {
        S.dispatchOwnerMutation(dbModule, 'updateCodingSessionModel', [session.id, model.model_provider || '', model.model_id, session._claudeSessionId || session.agentSessionId || '', { selected: session.model_selected || '', source: session.model_source || '', observedAtMs: Number(session.model_observed_at || 0) || 0, lastTurn: session.model_last_turn || '' }], 'coding-agent model');
      } else if (typeof dbModule.updateSessionModel === 'function') {
        S.dispatchOwnerMutation(dbModule, 'updateSessionModel', [session.id, model.model_provider || '', model.model_id], 'session model');
      }
    } catch (err) {
      console.warn('[coding-agent-models] Failed to persist session model:', err?.message || err);
    }
  }

  function getSessionAgentModel(session) {
    const agentType = S.detectAgentType(session.cmd);
    if (!agentType) return null;
    if (modelStateRuntime) {
      return S.projectModelState(session);
    }

    const now = Date.now();

    // For claude, resolve the transcript path up front. session.jsonlPath is
    // only populated by the JSONL file-watcher on a write event, so idle and
    // freshly-restored sessions lack it even though the transcript on disk
    // already records the model — leaving the picker stuck on "(detecting…)".
    // resolveClaudeJsonlPath derives the deterministic path
    // (~/.claude/projects/<encoded-cwd>/<agentSessionId>.jsonl) so detection
    // works without waiting for the next write.
    const claudeJsonlPath = agentType === 'claude'
      ? (session.jsonlPath || (resolveClaudeJsonlPath ? resolveClaudeJsonlPath(session) : '') || '')
      : '';

    // Per-session cache key for claude too because JSONL fallback is
    // per-session. Codex also includes the matched thread id because it can
    // be discovered after spawn.
    const cacheKey = agentType === 'claude'
      ? `claude:${session.id}:${claudeJsonlPath}`
      : agentType === 'codex'
        ? `codex:${session.id}:${session._claudeSessionId || ''}`
        // OpenCode/Gemini models are per-session (live store / launch arg), so the
        // key must be per-session — a bare agentType key returned the first
        // session's model for every session of that type.
        : `${agentType}:${session.id}`;

    const cached = agentModelCache[cacheKey];
    if (cached && (now - cached.at) < AGENT_MODEL_CACHE_TTL) {
      return cached.resolved;
    }

    let modelName = null;
    switch (agentType) {
      case 'claude': {
        // The session's OWN transcript is the only source: Claude Code writes its identity
        // record there on `/model` and the served model on every assistant turn. Feeding the
        // ledger lets a higher-ranked hook observation outrank the transcript.
        const truth = S.observeTranscriptTruth(claudeModelLedger, String(session.id), getClaudeSessionModelTruth({ jsonlPath: claudeJsonlPath }));
        session._claudeModelTruth = truth;
        modelName = truth.resolved;
        break;
      }
      case 'codex':
        // No newest-thread fallback: a session with no known thread id has no truth yet,
        // and model-sync treats a null result as "no change" (chip keeps its last model).
        modelName = session._claudeSessionId ? getCodexThreadModel(session._claudeSessionId) : null;
        break;
      case 'gemini':
        modelName = _modelArgValue(session.args);
        break;
      case 'opencode':
        // Exact provider session only. Cwd is shared by unrelated tabs, and argv is a request rather than evidence.
        modelName = getOpencodeSessionModel({
          sessionId: session._claudeSessionId || session.agentSessionId || session.sessionToken || '',
          homeDir: session._launchEnvOverrides?.HOME || homeDirectory(),
          env: session._launchEnvOverrides || process.env,
        });
        break;
    }

    const resolved = resolveModelToRegistry(modelName);
    if (resolved) {
      agentModelCache[cacheKey] = { resolved, at: now };
    }
    return resolved;
  }

  // Resolve titles for ALL live sessions in one batch (two queries) instead of a per-session
  // getSessionTitleNew point read inside the gather loop — that N+1 under SQLite write-lock
  // contention was the model-sync main-loop block (up to ~12.9s). Returns a Map<id,{title,userRenamed}>;
  // a miss is `undefined` (parity with getSessionTitleNew returning null). Falls back to per-id reads
  // when dbModule is a partial mock without the batch (tests); the live session count is small.
  function _titlesForLiveSessions() {
    const ids = Array.from(sessions.values()).map((s) => s.id);
    if (typeof dbModule.getSessionTitlesByIds === 'function') {
      try { return dbModule.getSessionTitlesByIds(ids); } catch { /* fall through to per-id */ }
    }
    const m = new Map();
    for (const id of ids) {
      try { const t = dbModule.getSessionTitleNew(id); if (t) m.set(String(id), t); } catch {}
    }
    return m;
  }

  function syncCodingSessionModels() {
    let changed = false;
    const titlesById = _titlesForLiveSessions();
    for (const [, session] of sessions) {
      const agentType = S.detectAgentType(session.cmd);
      if (!agentType) continue;
      const model = getSessionAgentModel(session);
      if (!modelStateRuntime && agentType === 'claude' && session._claudeModelTruth // Apply BEFORE _persistSessionModel, which reads provenance off the session — otherwise the NEW model_id is written with the PREVIOUS (empty/db:restore) provenance
        && _applyClaudeTruthFields(session, session._claudeModelTruth)) {
        changed = true;
      }
      if (model && session.model_id !== model.model_id) {
        session.model_id = model.model_id;
        session.model_provider = model.model_provider;
        if (!modelStateRuntime) _persistSessionModel(session, model);
        changed = true;
      }
      if (agentType === 'codex') {
        const existingTitle = titlesById.get(session.id) || null;
        // The thread's OWN name (threads.name) is read on EVERY tick — there is no
        // one-shot `_codexTitleSynced` latch any more, and no title-vs-label precedence test that
        // could let a CTM title block the name. applyProviderTitle owns the tier rules: it
        // re-asserts a drifted tier-1 (user-renamed) row outward, skips a row already carrying this
        // exact name, and writes the agent name over an older tier-2/tier-3 title.
        const agentName = session._claudeSessionId ? getCodexThreadAgentName(session._claudeSessionId) : '';
        if (agentName) {
          const outcome = S.applyProviderTitle({ db: dbModule, sessionId: session.id, provider: 'codex', agentName }); // not a dbModule method — no dispatchOwnerMutation
          if (outcome.applied === 'agent') {
            session.label = `Codex: ${agentName}`;
            changed = true;
          }
        } else {
          // No thread name at all: the CTM live label is the only signal left, so it repairs a
          // stale auto-title. Never a tier-2 (`provider_title`) row, never the user's own name.
          const liveLabel = normalizeTitleText(session.label);
          if (liveLabel
            && !isGenericCodingSessionLabel(liveLabel, 'codex')
            && (!existingTitle || normalizeTitleText(existingTitle.title) !== liveLabel) && S.canWriteTitle({ userRenamed: existingTitle?.userRenamed, titleSource: dbModule.getSessionTitleSourceById?.(session.id) }, 'default')) {
            S.dispatchOwnerMutation(dbModule, 'setSessionTitleNew', [session.id, liveLabel, false], 'coding-agent title');
            changed = true;
          }
        }
      }
    }
    if (changed && typeof broadcastSessionList === 'function') broadcastSessionList(false, { reason: 'model-sync' });
  }

  // Off-main-loop variant of syncCodingSessionModels. The fs/DB-heavy resolution (claude JSONL
  // scan + Codex state-DB reads + getCodexThreadTitleById) runs on the read-pool worker via
  // resolveAgentModelsOffThread; only the small DECIDE/APPLY work (model→registry mapping, the
  // CTM-DB title decision, mutating the in-memory session) stays on main. On pool
  // unavailable/timeout (returns null) we SKIP the tick rather than dragging the work back onto
  // the loop — model/title detection is best-effort UI sugar and converges next tick.
  // The applier's currentness/signature/completion callbacks, the scan currentness proof and the scan ACK
  // handoff are the state leaf's own methods; the parent keeps the applier, its loops/batches, the TTL
  // constant and its scheduling.
  const _applyDurableModelResults = S.createDurableModelResultApplier({ modelStateRuntime, isCurrent: modelSyncState.contextIsCurrent, isOwnerCurrent: (c) => _liveSession(c.sessionKey) === c.session && S.sameOwner(modelStateRuntime.snapshot(c.session, c.agentType), c.ownerSnapshot), isSourceCurrent: modelSyncState.sourceStillCurrent, currentGeneration: () => modelSyncGeneration, refreshSignature: modelSyncState.signature, reportDiagnostic: _reportModelSyncDiagnostic, cacheCompleted: modelSyncState.cacheCompletedContext, persistTitleBatch: _persistModelSelectionBatch, normalizeTitle: normalizeTitleText, broadcastSessionList,
    observeScanProgress: modelSyncState.observeProgress });

  async function _runCodingSessionModelGeneration(generation) {
    if (typeof resolveAgentModelsOffThread !== 'function') {
      _reportModelSyncDiagnostic('resolver-unavailable', null, generation);
      return { rerun: false };
    }

    const contexts = [];
    const liveIds = new Set();
    for (const [sessionKey, session] of sessions) {
      const id = String(session.id);
      liveIds.add(id);
      const agentType = S.detectAgentType(session.cmd);
      if (!agentType) continue;
      const ownerSnapshot = modelStateRuntime?.snapshot(session, agentType) || null;
      if (modelStateRuntime && !ownerSnapshot) { _reportModelSyncDiagnostic('model-owner-unbound', null, generation, { id }); continue; }
      const capturedSignature = modelSyncState.signature(session, agentType);
      const mustProbeStore = modelStateRuntime ? agentType !== 'claude' : agentType === 'opencode';
      const cachedSig = modelSyncState.cachedSignature(id);
      // A matching signature normally means "unchanged, skip" — but the signature embeds a jsonl
      // mtime sourced from rowCursorRegistry (_modelSyncFileMtime), which can wedge on a stale
      // conversation-import cursor and freeze the signature forever. CTM_MODEL_SYNC_SIGNATURE_TTL_MS
      // bounds how long a frozen signature can keep skipping resolution, so a wedged source still
      // gets periodically rechecked.
      const sigFreshEnoughToSkip = !!cachedSig
        && cachedSig.sig === capturedSignature
        // The entry must belong to THIS session object: an identical-fields replacement is a new object and
        // must be resolved, never skipped on the strength of the old one's signature.
        && cachedSig.token === modelSyncState.identityToken(session)
        && (nowForSlice() - cachedSig.at) < S.CTM_MODEL_SYNC_SIGNATURE_TTL_MS;
      // An unacknowledged/pending scan recovery forces the NEXT ORDINARY probe even while
      // the old signature is fresh -- it is never expressed as rerun=true.
      const scanRecoveryPending = modelSyncState.isPending(session);
      if (!mustProbeStore && !scanRecoveryPending && !(typeof mustResolve === 'function' && mustResolve(id) === true) && sigFreshEnoughToSkip) continue;
      contexts.push({
        sessionKey,
        session,
        agentType,
        ownerSnapshot,
        capturedSignature,
        scanInputRevision: null,
        generation,
        result: null,
        intent: null,
      });
    }
    for (const id of modelSyncState.signatureKeys()) {
      if (!liveIds.has(id)) {
        modelSyncState.forgetSignature(id);
        claudeModelLedger.forget(id);
      }
    }
    if (contexts.length === 0) return { rerun: false };

    // Batch-resolve claude JSONL paths BEFORE the gather loop, so the loop performs
    // zero per-session getSessionIdentity DB reads on main (the profiled scheduler:model-sync
    // 220–1784ms cpu-bound blocks). On batch failure the affected sessions get '' this tick
    // (model detection returns null and converges next tick) — never the sync DB fallback.
    const prefetchedJsonl = new Map(); // sessionId -> path ('' = unresolved this tick)
    if (typeof resolveClaudeJsonlPathsBatch === 'function') {
      const needPath = contexts.filter((c) => c.agentType === 'claude' && !c.session.jsonlPath);
      if (needPath.length > 0) {
        let resolved = null;
        try {
          resolved = await resolveClaudeJsonlPathsBatch(needPath.map((c) => ({
            id: c.session.id,
            agentId: c.session._claudeSessionId || c.session._providerResumeId || '',
            cwd: c.session.cwd || (c.session.meta && c.session.meta.cwd) || '',
          })));
        } catch { resolved = null; }
        for (const c of needPath) {
          prefetchedJsonl.set(String(c.session.id), (resolved instanceof Map ? resolved.get(String(c.session.id)) : '') || '');
        }
      }
    }

    const items = [];
    // Yield every 8ms unconditionally (was gated on contexts.length > 8, so a small
    // set of sessions with expensive per-item work never yielded).
    let sliceStartedAt = nowForSlice();
    for (let index = 0; index < contexts.length; index += 1) {
      const context = contexts[index];
      const { session, agentType } = context;
      const prefetched = prefetchedJsonl.get(String(session.id));
      const claudeJsonlPath = agentType === 'claude' ? (session._claudeHookTranscriptPath || session.jsonlPath || (prefetched !== undefined ? prefetched : (resolveClaudeJsonlPath ? resolveClaudeJsonlPath(session) : '')) || '') : '';
      if (agentType === 'gemini' && !modelStateRuntime) {
        context.result = { id: session.id, modelName: _modelArgValue(session.args) };
      } else {
        const item = { id: session.id, agentType, directory: session.cwd || (session.meta && session.meta.cwd) || '', knownSourceRevision: agentType === 'opencode' ? modelSyncState.knownSourceRevision(session.id) : '', claudeJsonlPath, codexThreadId: agentType === 'codex' ? (session._providerResumeId || session._claudeSessionId || '') : (session._claudeSessionId || session._providerResumeId || null), wantCodexTitle: agentType === 'codex' && !!(session._providerResumeId || session._claudeSessionId) }; // No one-shot latch gates the name read
        if (modelStateRuntime) {
          Object.assign(item, { owner: context.ownerSnapshot, providerSessionId: context.ownerSnapshot.providerSessionId, processGeneration: context.ownerSnapshot.processGeneration, providerEnv: S.modelProviderEnv(session), geminiTranscriptPath: session._geminiTranscriptPath || '' });
          // The pre-await half of the source binding, and the prior checkpoint this request may carry.
          modelSyncState.captureItem(context, item, claudeJsonlPath);
        }
        items.push(item);
      }
      if (index < contexts.length - 1
          && nowForSlice() - sliceStartedAt >= 8) {
        await yieldForSlice();
        sliceStartedAt = nowForSlice();
      }
    }

    if (items.length > 0) {
      // The PRODUCTION batch is 8 items and the hard guard is `MAX_AGENT_MODEL_ITEMS`
      // (32), enforced by the read op itself. Chunking here is what keeps a single item's 2 MiB native
      // scan budget a PER-ITEM budget: a page is never treated as one shared bound.
      const results = [];
      for (let at = 0; at < items.length; at += MODEL_SYNC_BATCH_ITEMS) {
        let part;
        try {
          part = await resolveAgentModelsOffThread(items.slice(at, at + MODEL_SYNC_BATCH_ITEMS));
        } catch (err) {
          _reportModelSyncDiagnostic('resolver-unavailable', err, generation);
          return { rerun: false };
        }
        if (!Array.isArray(part)) {
          _reportModelSyncDiagnostic('resolver-unavailable', null, generation);
          return { rerun: false };
        }
        results.push(...part);
      }
      const byId = new Map(results.map((result) => [String(result.id), result]));
      for (const context of contexts) {
        context.result = byId.get(String(context.session.id)) || null;
      }
    }

    if (modelStateRuntime) return _applyDurableModelResults(contexts, generation);

    const intents = [];
    let rerun = false, repairedStamps = 0, claudeResolved = 0; // Poisoned rows are repaired by this loop, counted once
    for (const context of contexts) {
      if (!modelSyncState.contextIsCurrent(context)) {
        rerun = true;
        continue;
      }
      const { session, agentType, result } = context;
      if (!result) continue;
      if (agentType === 'codex' && !result.modelName && !(session._claudeSessionId || session._providerResumeId) && !S.noThreadIdLogged.has(String(session.id))) {
        S.noThreadIdLogged.add(String(session.id));
        console.log(`[model-sync] codex ${String(session.id).slice(0, 8)} no thread id; model unknown`);
      }
      if (agentType === 'opencode') {
        context.nextSourceRevision = String(result.sourceRevision || result.modelName || '');
      }
      // The worker returns the claude session's transcript truth; merge it through the ledger so a
      // higher-ranked hook observation still wins, then carry it on the context for the apply pass.
      const truth = agentType === 'claude' && result.modelTruth
        ? S.observeTranscriptTruth(claudeModelLedger, String(session.id), result.modelTruth)
        : null;
      context.modelTruth = truth;
      const model = resolveModelToRegistry(truth ? truth.resolved : result.modelName);
      context.model = model;
      const modelChanged = !!model
        && (session.model_id !== model.model_id || session.model_provider !== model.model_provider);
      if (agentType === 'claude' && model) claudeResolved += 1; if (modelChanged && session.model_id && String(session.model_source || '') === 'db:restore') repairedStamps += 1; // ONLY a stamp still carrying the pre-apply db:restore provenance is a repair; a mid-session /model switch on a live-sourced row is a normal change
      const truthChanged = _claudeTruthNeedsApply(session, truth);
      const needsTitleDecision = agentType === 'codex'; // A title decision is taken on every probe, never once
      // Codex: the effort of the rollout's latest turn_context (observed, never requested).
      const codexEffortChanged = agentType === 'codex' && result.modelEffort !== undefined
        && String(session.model_effort || '') !== String(result.modelEffort || '');
      if (!modelChanged && !truthChanged && !needsTitleDecision && !codexEffortChanged) {
        modelSyncState.cacheCompletedContext(context);
        continue;
      }
      const intent = {
        id: session.id,
        agentType,
        generation,
        capturedSignature: context.capturedSignature,
        agentSessionId: session._claudeSessionId || (agentType === 'codex' ? session._providerResumeId : session.agentSessionId) || '',
        liveLabel: normalizeTitleText(session.label),
        ...(modelChanged ? {
          modelId: model.model_id,
          modelProvider: model.model_provider || '',
        } : {}),
        ...(modelChanged && agentType === 'codex' ? { modelSource: result.modelSource || 'codex:state-db', modelObservedAt: result.modelObservedAt || Date.now() } : {}),
        ...(truth ? {
          modelSelected: truth.selected || '',
          modelSource: truth.source || '',
          modelObservedAt: truth.observedAtMs || 0,
          modelLastTurn: truth.lastTurn || '',
        } : {}),
        ...(needsTitleDecision && result.codexTitle
          ? { title: normalizeTitleText(result.codexTitle) }
          : {}),
      };
      context.intent = intent;
      intents.push(intent);
    }
    if (!repairCensusReported && claudeResolved > 0) { repairCensusReported = true; console.log(`[model-sync] repaired ${repairedStamps} stale model stamps`); } // Latch on the first generation that RESOLVED >= 1 Claude session, and print even when N is 0 — a census that prints 0 is evidence; one that never prints is not
    if (intents.length === 0) return { rerun };

    let persisted;
    try {
      persisted = await _persistModelSelectionBatch(intents, generation);
    } catch (err) {
      _reportModelSyncDiagnostic('owner-unavailable', err, generation, intents[0]);
      return { rerun: false };
    }
    if (!persisted || persisted.skipped) {
      _reportModelSyncDiagnostic('owner-unavailable', persisted?.skipped || null, generation, intents[0]);
      return { rerun: false };
    }
    if (Number(persisted?.generation) !== generation) {
      _reportModelSyncDiagnostic('stale-owner-generation', null, generation);
      return { rerun: false };
    }
    const persistedById = new Map(
      (Array.isArray(persisted?.entries) ? persisted.entries : [])
        .map((entry) => [String(entry.id), entry]),
    );
    let changed = false;
    S._perfTracker.runSyncProbed(
      'model-sync:apply',
      () => {
        for (const context of contexts) {
          if (!context.intent) continue;
          const { session, agentType, model } = context;
          const entry = persistedById.get(String(session.id));
          const current = modelSyncState.contextIsCurrent(context);
          const matchingToken = entry
            && Number(entry.generation) === generation
            && entry.capturedSignature === context.capturedSignature;
          if (!current || !matchingToken) {
            rerun = true;
            continue;
          }
          if (entry.modelPersisted && model) {
            if (session.model_id !== model.model_id || session.model_provider !== model.model_provider) {
              session.model_id = model.model_id;
              session.model_provider = model.model_provider;
              changed = true;
            }
            const { modelSource: src, modelObservedAt: at } = context.intent;
            if (agentType === 'codex' && src && (session.model_source !== src || session.model_observed_at !== at)) {
              session.model_source = src; session.model_observed_at = at; changed = true;
            }
          }
          if (context.modelTruth && _applyClaudeTruthFields(session, context.modelTruth)) changed = true;
          if (agentType === 'codex' && context.result && context.result.modelEffort !== undefined
            && String(session.model_effort || '') !== String(context.result.modelEffort || '')) {
            session.model_effort = String(context.result.modelEffort || '');
            changed = true;
          }
          if (entry.titleApplied && entry.title && entry.titleKind !== 'live') {
            const label = `Codex: ${entry.title}`;
            if (session.label !== label) {
              session.label = label;
              changed = true;
            }
          }
          // entry.titleSynced is the batch's "the title decision ran" receipt (the completion cache
          // below and the durable applier's latch both consume it); the session no longer carries a
          // one-shot `_codexTitleSynced` gate of its own.
          const complete = (!context.intent.modelId || entry.modelPersisted)
            && (agentType !== 'codex' || entry.titleSynced);
          if (complete) modelSyncState.cacheCompletedContext(context);
        }
        if (changed && typeof broadcastSessionList === 'function') broadcastSessionList(false, { reason: 'model-sync' });
      },
      { context: () => ({ results: persistedById.size, sessions: contexts.length }) },
    );
    return { rerun };
  }

  function syncCodingSessionModelsOffThread() {
    if (modelSyncInFlight) {
      modelSyncRerunRequested = true;
      return modelSyncInFlight;
    }
    modelSyncInFlight = (async () => {
      do {
        modelSyncRerunRequested = false;
        const outcome = await _runCodingSessionModelGeneration(++modelSyncGeneration);
        if (outcome?.rerun) modelSyncRerunRequested = true;
      } while (modelSyncRerunRequested);
    })().finally(() => {
      modelSyncInFlight = null;
    });
    return modelSyncInFlight;
  }

  // Entry point: a hook observation for one session. Outranks transcript facts, so it
  // applies without waiting for the next assistant turn to reach the JSONL.
  function observeClaudeModel(sessionId, obs) {
    if (modelStateRuntime) return { changed: false, deferred: true, reason: 'runtime_owned' };
    const observed = claudeModelLedger.observe(String(sessionId), obs);
    const truth = S.viewToTruth(observed.view, S.EMPTY_CLAUDE_TRUTH);
    const session = _liveSession(sessionId);
    if (!session) return { changed: observed.changed, view: observed.view };
    _forgetClaudeModelCache(sessionId);
    session._claudeModelTruth = truth;
    const model = truth.resolved ? resolveModelToRegistry(truth.resolved) : null;
    let resolvedChanged = false;
    if (model && (session.model_id !== model.model_id || session.model_provider !== model.model_provider)) {
      session.model_id = model.model_id;
      session.model_provider = model.model_provider;
      resolvedChanged = true;
    }
    const fieldsChanged = _applyClaudeTruthFields(session, truth);
    if (resolvedChanged || fieldsChanged) _persistSessionModel(session, model || (session.model_id ? { model_id: session.model_id, model_provider: session.model_provider } : null)); // A hook changing only `selected` (opus -> opusplan, same resolved id) must still be written, or the alias/Plan-mode tag is lost on RESTART and the next sync tick sees no diff either
    if ((resolvedChanged || fieldsChanged) && typeof broadcastSessionList === 'function') broadcastSessionList(false, { reason: 'claude-model-truth' });
    return { changed: observed.changed || resolvedChanged || fieldsChanged, view: observed.view };
  }

  function getClaudeModelView(sessionId) {
    return claudeModelLedger.view(String(sessionId));
  }

  // Seed from the agent_sessions row before the first sync tick (always 'db:restore').
  function seedClaudeModel(sessionId, row) {
    if (modelStateRuntime) return _liveSession(String(sessionId || ''))?.model_state || null;
    const truth = S.viewToTruth(claudeModelLedger.seedFromDb(String(sessionId || ''), row), S.EMPTY_CLAUDE_TRUTH);
    const session = _liveSession(sessionId);
    if (!session) return truth;
    session._claudeModelTruth = truth; _applyClaudeTruthFields(session, truth);
    const model = (truth.resolved && !session.model_id) ? resolveModelToRegistry(truth.resolved) : null;
    if (model) { session.model_id = model.model_id; session.model_provider = model.model_provider; }
    return truth;
  }
  return {
    detectAgentType: S.detectAgentType, getSessionAgentModel, syncCodingSessionModels, syncCodingSessionModelsOffThread, getLiveModelSession: _liveSession,
    observeClaudeModel, getClaudeModelView, seedClaudeModel,
  };
}
exports._scanJsonlForClaudeModelInfo = _scanJsonlForClaudeModelInfo;
exports.getClaudeCodeModelInfoFromJsonl = getClaudeCodeModelInfoFromJsonl;
exports.getClaudeSessionModelTruth = getClaudeSessionModelTruth;
exports.openCodexStateDb = openCodexStateDb;
exports.getCodexThreadModelTruth = getCodexThreadModelTruth;
exports.getCodexThreadModel = getCodexThreadModel;
exports._scanJsonlForCodexTurnContextModel = _scanJsonlForCodexTurnContextModel;
exports.getCodexTurnContextModelFromJsonl = getCodexTurnContextModelFromJsonl;
exports.opencodeDataDbPath = opencodeDataDbPath;
exports._parseOpencodeModelValue = _parseOpencodeModelValue;
exports.getOpencodeSessionModel = getOpencodeSessionModel;
exports.getCodexThreadTitle = getCodexThreadTitle;
exports.getCodexThreadTitleById = getCodexThreadTitleById;
exports.getCodexThreadAgentName = getCodexThreadAgentName;
exports.normalizeTitleText = normalizeTitleText;
exports.isGenericCodingSessionLabel = isGenericCodingSessionLabel;
exports.resolveModelToRegistry = resolveModelToRegistry;
exports._modelArgValue = _modelArgValue;
exports.createCodingAgentModelSync = createCodingAgentModelSync;
