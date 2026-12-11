// @a4-section server/api-prompts/part-04 -- moved verbatim from ../../api-prompts.js (V lines 3158-4190) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
let CLAUDE_MODEL_PROVIDER, CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED, CONVERSATION_IMPORT_IDLE_GIANT_DRAIN,
  CONVERSATION_IMPORT_RETRY_AFTER_MS, DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION,
  MEMDA_DELTA_PROJECTION_ENABLED, ORPHAN_BAK_STATUS, _backgroundTranscriptHardDeferBytes,
  _backgroundTranscriptIdleMs, _backgroundTranscriptImportMaxBytes, _backgroundTranscriptMaxBacklogBytes,
  _candidateAttribution, _conversationImportCandidates, _conversationSignalsFromMessages,
  _deferredBackgroundIngestWarned, _importCodexSessionFile, _importCompactPair, _importFailureCooldown,
  _importMemdaSessionFile, _ingestTranscriptStoreForParsedFile, _lastConversationImportAt, _markImportFailure,
  _markImportSuccess, _markTranscriptSourceStatus, _memdaCheckpointStructurallyValid,
  _noteCacheBehindImportResult, _shouldLogDeferredBackground, _unavailableMemdaMigrationResult,
  _upsertConversationImportMetadataOnly, buildDiscoverySnapshot, claudeDesktopSessions,
  commitDiscoveryWatermark, commitProviderSnapshot, conversationSourceRegistry, db, discoveryCursorKey,
  familyEquals, fs, fsp, getAllSessionFilesAsync, giantSessionLifecycle, importConversationSources,
  isMainThread, jsonResponse, localCodexRolloutMetadataBatch, manualConversationImportRunner,
  markTranscriptFileStatus, memdaTranscript, metadataPatchFromMessages, normalizeTranscriptProvider,
  parseSessionFile, path, reportRouteError, resolveDiscoveryPageSize, resolveOwnerBySessionKey, routeError,
  transcriptSource;
srv.$mirrors({
  CLAUDE_MODEL_PROVIDER: (v) => { CLAUDE_MODEL_PROVIDER = v; },
  CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED: (v) => { CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED = v; },
  CONVERSATION_IMPORT_IDLE_GIANT_DRAIN: (v) => { CONVERSATION_IMPORT_IDLE_GIANT_DRAIN = v; },
  CONVERSATION_IMPORT_RETRY_AFTER_MS: (v) => { CONVERSATION_IMPORT_RETRY_AFTER_MS = v; },
  DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION: (v) => { DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION = v; },
  MEMDA_DELTA_PROJECTION_ENABLED: (v) => { MEMDA_DELTA_PROJECTION_ENABLED = v; },
  ORPHAN_BAK_STATUS: (v) => { ORPHAN_BAK_STATUS = v; },
  _backgroundTranscriptHardDeferBytes: (v) => { _backgroundTranscriptHardDeferBytes = v; },
  _backgroundTranscriptIdleMs: (v) => { _backgroundTranscriptIdleMs = v; },
  _backgroundTranscriptImportMaxBytes: (v) => { _backgroundTranscriptImportMaxBytes = v; },
  _backgroundTranscriptMaxBacklogBytes: (v) => { _backgroundTranscriptMaxBacklogBytes = v; },
  _candidateAttribution: (v) => { _candidateAttribution = v; },
  _conversationImportCandidates: (v) => { _conversationImportCandidates = v; },
  _conversationSignalsFromMessages: (v) => { _conversationSignalsFromMessages = v; },
  _deferredBackgroundIngestWarned: (v) => { _deferredBackgroundIngestWarned = v; },
  _importCodexSessionFile: (v) => { _importCodexSessionFile = v; },
  _importCompactPair: (v) => { _importCompactPair = v; },
  _importFailureCooldown: (v) => { _importFailureCooldown = v; },
  _importMemdaSessionFile: (v) => { _importMemdaSessionFile = v; },
  _ingestTranscriptStoreForParsedFile: (v) => { _ingestTranscriptStoreForParsedFile = v; },
  _lastConversationImportAt: (v) => { _lastConversationImportAt = v; },
  _markImportFailure: (v) => { _markImportFailure = v; },
  _markImportSuccess: (v) => { _markImportSuccess = v; },
  _markTranscriptSourceStatus: (v) => { _markTranscriptSourceStatus = v; },
  _memdaCheckpointStructurallyValid: (v) => { _memdaCheckpointStructurallyValid = v; },
  _noteCacheBehindImportResult: (v) => { _noteCacheBehindImportResult = v; },
  _shouldLogDeferredBackground: (v) => { _shouldLogDeferredBackground = v; },
  _unavailableMemdaMigrationResult: (v) => { _unavailableMemdaMigrationResult = v; },
  _upsertConversationImportMetadataOnly: (v) => { _upsertConversationImportMetadataOnly = v; },
  buildDiscoverySnapshot: (v) => { buildDiscoverySnapshot = v; },
  claudeDesktopSessions: (v) => { claudeDesktopSessions = v; },
  commitDiscoveryWatermark: (v) => { commitDiscoveryWatermark = v; },
  commitProviderSnapshot: (v) => { commitProviderSnapshot = v; },
  conversationSourceRegistry: (v) => { conversationSourceRegistry = v; }, db: (v) => { db = v; },
  discoveryCursorKey: (v) => { discoveryCursorKey = v; }, familyEquals: (v) => { familyEquals = v; },
  fs: (v) => { fs = v; }, fsp: (v) => { fsp = v; },
  getAllSessionFilesAsync: (v) => { getAllSessionFilesAsync = v; },
  giantSessionLifecycle: (v) => { giantSessionLifecycle = v; },
  importConversationSources: (v) => { importConversationSources = v; },
  isMainThread: (v) => { isMainThread = v; }, jsonResponse: (v) => { jsonResponse = v; },
  localCodexRolloutMetadataBatch: (v) => { localCodexRolloutMetadataBatch = v; },
  manualConversationImportRunner: (v) => { manualConversationImportRunner = v; },
  markTranscriptFileStatus: (v) => { markTranscriptFileStatus = v; },
  memdaTranscript: (v) => { memdaTranscript = v; },
  metadataPatchFromMessages: (v) => { metadataPatchFromMessages = v; },
  normalizeTranscriptProvider: (v) => { normalizeTranscriptProvider = v; },
  parseSessionFile: (v) => { parseSessionFile = v; }, path: (v) => { path = v; },
  reportRouteError: (v) => { reportRouteError = v; },
  resolveDiscoveryPageSize: (v) => { resolveDiscoveryPageSize = v; },
  resolveOwnerBySessionKey: (v) => { resolveOwnerBySessionKey = v; }, routeError: (v) => { routeError = v; },
  transcriptSource: (v) => { transcriptSource = v; },
});
// @a4-prelude-end

function _resolveMemdaImportIdentity(agentSessionId) {
  const logicalSessionKey = String(agentSessionId || '').trim();
  if (!logicalSessionKey) return { sessionId: '', logicalSessionKey: '' };
  const ownerId = resolveOwnerBySessionKey(logicalSessionKey, {
    ownerOfKey: (key) => {
      try {
        return String(db.getDomainDb('core').prepare(
          'SELECT ctm_session_id FROM agent_sessions WHERE agent_session_id=?',
        ).get(key)?.ctm_session_id || '');
      } catch { return ''; /* expected: a core read error leaves the key unowned; the bare-id lookup still runs */ }
    },
    ownerOfBareId: (bareId) => {
      try {
        return db.getDomainDb('core').prepare('SELECT 1 AS found FROM ctm_sessions WHERE id=?').get(bareId) ? bareId : '';
      } catch { return ''; /* expected: a core read error leaves the key itself as the session id */ }
    },
  });
  return { sessionId: ownerId || logicalSessionKey, logicalSessionKey };
}

async function importSessionFile(filePath, projectPath, projectEntry, options = {}) {
  // Memda JSONL is append-only and can be tens of MiB. Route it directly to the
  // bounded v2 parser: calling the legacy parseSessionFile first would silently
  // materialize the entire source before a nominally 2 MiB migration step.
  if (familyEquals(projectEntry, memdaTranscript.MEMDA_PROJECT_ENTRY)) {
    const fileSessionId = String(options.memdaSessionId
      || path.basename(String(filePath || '')).replace(/\.jsonl(?:\.bak)?$/i, '')).trim();
    if (!fileSessionId) return options.returnDetails
      ? _unavailableMemdaMigrationResult({
        reason: 'missing-session-id', errorCode: 'missing_session_id', permanent: true,
      }) : false;
    return _importMemdaSessionFile({
      agent: 'memda',
      sessionId: fileSessionId,
      logicalSessionKey: fileSessionId,
      project: projectPath,
      cwd: projectPath,
      sourcePath: filePath,
      ..._resolveMemdaImportIdentity(fileSessionId),
    }, filePath, options);
  }
  const parsed = parseSessionFile(filePath, projectPath, projectEntry);
  if (parsed.agent === 'memda') {
    return _importMemdaSessionFile({
      ...parsed,
      ..._resolveMemdaImportIdentity(parsed.sessionId),
    }, filePath, options);
  }
  if (parsed.agent === claudeDesktopSessions.DESKTOP_AGENT) {
    const messages = claudeDesktopSessions.getMessages(parsed.sessionId) || [];
    if (messages.length === 0) return false;
    const userMessages = messages.filter(m => m.role === 'user');
    const assistantMessages = messages.filter(m => m.role === 'assistant');
    const signals = _conversationSignalsFromMessages(messages);
    const firstUser = signals.firstUserContent || userMessages[0]?.text || parsed.firstMessage || '';
    const lastUser = signals.lastUserContent || userMessages[userMessages.length - 1]?.text || parsed.lastUserContent || firstUser;
    const firstAssistant = signals.firstAssistantText || assistantMessages[0]?.text || parsed.firstAssistantText || '';
    const fingerprint = `${Number(parsed.fileSize || 0)}:${String(parsed.modifiedAt || '')}`;
    const existing = db.getSessionRowConversation(parsed.sessionId);
    await commitProviderSnapshot(db, {
      sourceId: `claude-desktop:${parsed.sessionId}`,
      provider: 'claude-desktop',
      adapterKind: 'snapshot',
      canonicalSessionId: parsed.sessionId,
      logicalSessionKey: parsed.sessionId,
      lineageGroup: `claude-desktop:${parsed.sessionId}`,
      parserVersion: DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION,
      messages,
      observedHwm: { fingerprint },
      snapshotComplete: true,
      replaceUnownedProjection: true,
      twoScanDeletionProof: true,
      memberId: 'desktop-cache',
      locator: parsed.sourcePath || filePath,
      memberProgress: [{
        memberId: 'desktop-cache', locator: parsed.sourcePath || filePath, role: 'snapshot',
        fingerprint, observedSize: Number(parsed.fileSize || 0),
        committedHwm: { fingerprint },
      }],
      reason: 'claude-desktop-snapshot',
    });
    await db.projectSessionMetadata({
      session_id: parsed.sessionId,
      project_path: parsed.cwd || parsed.project,
      user_msg_count: signals.userCount || userMessages.length,
      assistant_msg_count: signals.assistantCount || assistantMessages.length,
      title: parsed.title || (existing && existing.title) || '',
      first_message: firstUser,
      last_user_content: lastUser,
      first_assistant_text: firstAssistant,
      rename_name: '',
      git_branch: '',
      file_size: parsed.fileSize,
      session_created_at: parsed.timestamp,
      hostname: parsed.hostname,
      model_provider: parsed.modelProvider || (existing && existing.model_provider) || CLAUDE_MODEL_PROVIDER,
      model_id: parsed.modelId || (existing && existing.model_id) || '',
      import_parser_version: DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION,
      ...metadataPatchFromMessages(messages, {
        provider: parsed.modelProvider || CLAUDE_MODEL_PROVIDER,
        modelId: parsed.modelId || '',
      }),
    });
    return true;
  }
  // Compact-pair detection: Claude Code's /compact rotates <id>.jsonl →
  // <id>.jsonl.bak and writes a fresh <id>.jsonl re-using the same session
  // ID. Without this branch, importing only the post-compact .jsonl
  // overwrites the cache and the pre-compact 100MB of history vanishes.
  const jsonlPath = filePath.endsWith('.jsonl.bak') ? filePath.slice(0, -4) : filePath;
  const bakPath = jsonlPath + '.bak';
  const [bakStat, jsonlStat] = await Promise.all([
    transcriptSource.statTranscriptOrThrow(claudeDesktopSessions.sourcePathForStat(bakPath)).catch(() => null),
    transcriptSource.statTranscriptOrThrow(claudeDesktopSessions.sourcePathForStat(jsonlPath)).catch(() => null),
  ]);
  const bakSize = Number(bakStat?.size || 0);
  const jsonlSize = Number(jsonlStat?.size || 0);
  const isCompactPair = bakSize > 0 && jsonlSize > 0;
  const isOrphanBak = filePath.endsWith('.jsonl.bak') && !isCompactPair;

  if (isCompactPair) {
    return _importCompactPair(parsed, jsonlPath, bakPath, jsonlSize, bakSize, options);
  }
  if (isOrphanBak) {
    try { markTranscriptFileStatus(db.getDb(), filePath, ORPHAN_BAK_STATUS); } catch { /* expected: best-effort status marking; this path already returns false regardless of whether the marker write succeeds, so a DB failure here doesn't change the orphan-bak outcome */ }
    return false;
  }

  if (parsed.agent === 'codex') {
    const transcriptIngest = await _ingestTranscriptStoreForParsedFile(filePath, parsed, options);
    const imported = await _importCodexSessionFile(parsed, filePath, { ...options, transcriptIngest });
    return imported;
  }

  const transcriptIngest = await _ingestTranscriptStoreForParsedFile(filePath, parsed, options);
  const sourceOwnsRows = !!transcriptIngest;
  if (!sourceOwnsRows && parsed.agent === 'claude') return false;

  const existing = db.getSessionRowConversation(parsed.sessionId);
  if (sourceOwnsRows) {
    const committedOffset = Math.max(0, Number(transcriptIngest.offset || 0));
    _upsertConversationImportMetadataOnly(parsed, filePath, projectPath, projectEntry, {
      fileSize: committedOffset,
      compactBakSize: 0,
      parserVersion: DEFAULT_CONVERSATION_IMPORT_PARSER_VERSION,
      reason: 'append-log-owned',
    });
    return Number(transcriptIngest.sessionRowsInserted || 0) > 0
      || !existing || Number(existing.file_size || 0) !== committedOffset;
  }
  return false;
}

async function handleImportConversations(req, res) {
  try {
    if (isMainThread) {
      if (!manualConversationImportRunner) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ deferred: true, retry: true }));
        return;
      }
      const result = await manualConversationImportRunner();
      return jsonResponse(res, 200, { ok: true, ...(result || {}) });
    }
    let imported = 0;
    for (const { filePath, projectPath, projectEntry } of await getAllSessionFilesAsync({ codexRolloutMetadataBatch: isMainThread ? undefined : localCodexRolloutMetadataBatch /* off-main only */ })) {
      try {
        if (await importSessionFile(filePath, projectPath, projectEntry)) imported++;
      } catch (error) {
        reportRouteError('POST /api/conversations/import:file', error, { details: { filePath } });
      }
    }
    jsonResponse(res, 200, { ok: true, imported });
  } catch (e) { routeError(res, 'POST /api/conversations/import', e); }
}

// Incremental auto-import has two control planes. Enrolled sources are driven by the durable
// source-debt queue; this corpus scan is only for low-frequency discovery and migration-era
// sources that have not been enrolled yet. Discovery is partitioned into two disjoint lanes:
//   • first-import lane (sessions with NO cache row yet) — forward progress; a never-imported
//     session has no readable conversation anywhere, so this is the urgent, bounded backlog.
//   • refresh lane (already-readable sessions) — cheap O(Δ) appends + rebuilds/repairs.
// Each slice RESERVES capacity for the first-import lane so a steady stream of refresh churn can
// never starve a first-ever import (a "missing prompts" bug: a large session
// stuck at rank≥2 behind churning priority-0 refreshes, never imported for a long time). Everything runs
// inside the single serial db-owner worker op, so the cache + cooldown state are plain worker-side
// module singletons — no cross-thread machinery.

// Worker-side discovery cache. Rebuilt at most once per TTL (or when both lanes drain, or when the
// scan watermark advances). Lanes are consumed (shift) in place across slices within a generation.
let _sharedDiscovery = null;
function _conversationDiscoveryTtlMs() {
  const raw = Number(process.env.CTM_CONVERSATION_DISCOVERY_TTL_MS ?? 4000);
  return Number.isFinite(raw) && raw >= 0 ? raw : 4000;
}
// Partition the (already priority-sorted) candidate list into the two lanes by `existing` cache
// state, which is encoded in the candidate priority: first-import (!existing) = linkedMissingCache(2),
// compact-sibling cold(4), changedColdFile(5). Everything else refreshes/repairs an already-readable
// session. Error candidates (stat threw) go to the refresh lane so they cool down without consuming
// a reserved first-import slot. Each lane keeps the global priority/mtime order.
const _FIRST_IMPORT_PRIORITIES = new Set([2, 4, 5]);
function _partitionImportLanes(candidates) {
  const firstImport = [];
  const refresh = [];
  for (const c of candidates) {
    if (!c.error && _FIRST_IMPORT_PRIORITIES.has(c.priority)) firstImport.push(c);
    else refresh.push(c);
  }
  return { firstImport, refresh };
}

// bound constants. All
// default-ON in source per this repo's flag-gated-fix rule — never plist/.env.
let DISCOVERY_MAX_FILES_PER_PASS; srv.$step(() => { (DISCOVERY_MAX_FILES_PER_PASS = Math.max(1, Number(process.env.CTM_DISCOVERY_MAX_FILES) || 500)); }, 'const');
let DISCOVERY_BUDGET_MS; srv.$step(() => { (DISCOVERY_BUDGET_MS = Math.max(1, Number(process.env.CTM_DISCOVERY_BUDGET_MS) || 750)); }, 'const');
const DISCOVERY_CURSOR_SETTING = 'conversation_discovery_cursor';

function _readDiscoveryWalkCursor() {
  const raw = db.getSetting(DISCOVERY_CURSOR_SETTING, '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.projectEntry === 'string' && typeof parsed.afterFile === 'string') return parsed;
  } catch { /* expected: a corrupt/foreign cursor value falls back to null (restart the lap from the top) rather than throwing */ }
  return null;
}

async function _ensureConversationDiscovery({
  now, budgetMs = 0, forceRebuild = false, shouldYieldToUrgent, shouldYieldToPending, shouldCancel, maxFilesPerPass, // test seam
}) {
  // One-time backfill: force full rescan to populate model_provider for existing sessions.
  if (!db.getSetting('conversation_model_backfill_done', false)) {
    await db.setSetting('conversation_import_last_scan_at', 0);
    await db.setSetting('conversation_model_backfill_done', true);
    console.log('[auto-import] One-time model backfill: forcing full rescan');
  }
  const lastScanAt = db.getSetting('conversation_import_last_scan_at', 0);
  const ttl = _conversationDiscoveryTtlMs();
  const cur = _sharedDiscovery;
  // Cache the ~360ms scan ONLY on the coop slice path (budgetMs>0), where it is re-driven every few
  // hundred ms and a few seconds of staleness is fine. The legacy/manual/test path (budgetMs<=0)
  // drains everything in one call and must see a fresh scan each time — never reuse the cache there.
  const reusable = cur
    && budgetMs > 0
    && !forceRebuild
    && cur.lastScanAtAtBuild === lastScanAt           // watermark advanced ⇒ requalify
    && (now() - cur.builtAt) < ttl                    // within freshness window
    && (cur.firstImport.length > 0 || cur.refresh.length > 0); // still work left in this generation
  if (reusable) return cur;

  // Rebuild: ONE bounded page of the corpus (≤ DISCOVERY_MAX_FILES_PER_PASS files, ≤
  // DISCOVERY_BUDGET_MS of per-file stat/SQL work), resumed from the persisted walk cursor.
  // forceRebuild (the one-time model backfill, or an explicit caller request) restarts the lap
  // from the top — it does NOT mean "unbounded": a huge corpus still pages, it just pages from
  // file #0 again instead of wherever a prior lap left off.
  const scanStart = now();
  const walkCursor = forceRebuild ? null : _readDiscoveryWalkCursor();
  const filesPerPass = resolveDiscoveryPageSize(maxFilesPerPass, DISCOVERY_MAX_FILES_PER_PASS);
  const allFiles = await getAllSessionFilesAsync({ maxFiles: filesPerPass, cursor: walkCursor, codexRolloutMetadataBatch: isMainThread ? undefined : localCodexRolloutMetadataBatch /* db-owner worker only */ });
  // The candidate loop's own wall-clock ceiling only applies on the coop-slice production path
  // (budgetMs > 0, re-driven every few hundred ms so a per-page stop-and-resume is cheap). The
  // legacy/manual/test path (budgetMs <= 0) is documented above and in runIncrementalConversationImport
  // as "0/absent = no time cap" -- honor that for the candidate stat loop too, or a page of
  // `filesPerPass` fsp.stat calls that runs merely slow (host load, network FS) trips
  // DISCOVERY_BUDGET_MS anyway, marks the page incomplete without processing it, and forces extra
  // outer passes over the identical page (runaway pass count) even though the caller asked for an
  // unbounded drain.
  const candidateBudgetMs = budgetMs > 0 ? DISCOVERY_BUDGET_MS : 0;
  const candidates = await _conversationImportCandidates(allFiles, lastScanAt, {
    now, budgetMs: candidateBudgetMs, shouldYieldToUrgent, shouldYieldToPending, shouldCancel,
  });
  const processedCount = candidates.processedCount ?? allFiles.length;
  const pageTruncated = !!allFiles.truncated;
  // Lap-complete = the file walk reached the true end of the corpus (appending memda/codex/
  // desktop) AND the candidate loop got through every file this page handed it. Only then is it
  // safe to advance conversation_import_last_scan_at — advancing it after a partial page would
  // make files further down the walk look "already scanned as of now" the NEXT time we reach
  // them, silently narrowing changedColdFile's window.
  const lapComplete = !pageTruncated && !candidates.incomplete;
  let nextWalkCursor;
  if (!candidates.incomplete) {
    // The candidate loop consumed every file this page returned — advance to wherever the file
    // walk itself left off (null once the walk truncated=false, i.e. the lap is done).
    nextWalkCursor = pageTruncated ? allFiles.cursor : null;
  } else if (processedCount > 0) {
    // The candidate loop stopped partway through THIS page (budget/yield/cancel) — resume right
    // after the last file it actually considered. The untouched suffix of this page is never
    // dropped: it is exactly what the new cursor points at.
    const lastConsidered = allFiles[processedCount - 1];
    nextWalkCursor = { projectEntry: lastConsidered.projectEntry, afterFile: discoveryCursorKey(lastConsidered) };
  } else {
    // No progress at all (e.g. cancelled before file #0) — cursor does not move.
    nextWalkCursor = walkCursor;
  }
  try {
    await db.setSetting(DISCOVERY_CURSOR_SETTING, nextWalkCursor ? JSON.stringify(nextWalkCursor) : '');
  } catch (e) {
    // HANDLE: a cursor that fails to persist just means the next pass restarts this lap from the
    // top (safe — re-scans, never skips) rather than crashing discovery.
    console.warn(`[auto-import] failed to persist discovery cursor: ${e.message}`);
  }

  const snapshot = await buildDiscoverySnapshot({ // lap advance + per-generation instrumentation
    db, cur, walkCursor, now, scanStart, pageTruncated, lapComplete, candidates, lastScanAt,
    normalizeProvider: normalizeTranscriptProvider, allFilesLength: allFiles.length,
  });
  const { firstImport, refresh } = _partitionImportLanes(candidates);
  _sharedDiscovery = { ...snapshot, firstImport, refresh };
  return _sharedDiscovery;
}

// Import a single candidate (lifts the original per-file loop body). Updates ctx counters and
// returns 'cooled' (recently-failed file skipped, NOT counted toward scanned/limits) or 'done'
// (processed: imported, no-op, or failed). The failure cooldown keeps a poison file from being
// retried every tick and rolls a reserved slot to the next candidate instead of blocking.
async function _drainImportOne(cand, ctx) {
  const { filePath, projectPath, projectEntry, sessionId: candidateSessionId, error, reason, priority, staleBytes } = cand;
  if (_importFailureCooldown && filePath && _importFailureCooldown.shouldSkip(filePath)) return 'cooled';
  const itemStart = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  let processed = false;
  try {
    if (error) throw error;
    ctx.scanned++;
    processed = true;
    const imported = await importSessionFile(filePath, projectPath, projectEntry, {
      cooperative: true,
      transcriptMaxBytes: _backgroundTranscriptImportMaxBytes(),
      // fold this file's committed-byte advance into the run-scoped accumulator.
      importProgress: ctx.importProgress,
      shouldYieldToUrgent: ctx.shouldYieldToUrgent,
      shouldYieldToPending: ctx.shouldYieldToPending,
    });
    if (reason === 'cache_behind') _noteCacheBehindImportResult(candidateSessionId, !!imported, staleBytes);
    if (imported) {
      ctx.imported++;
      // Record WHICH sources advanced: the caller pushes conversation-updated for them.
      // The delta/targeted routes notify per-import, but during a backlog grind (post-restart
      // sweep) everything lands here — without a push, a Conv tab whose catch-up ladder
      // already exhausted stays stale until reload.
      if (candidateSessionId) ctx.importedSources.push(candidateSessionId);
    }
    if (String(filePath || '').endsWith('.jsonl.bak')) {
      try {
        const livePath = filePath.slice(0, -4);
        await transcriptSource.statTranscriptOrThrow(claudeDesktopSessions.sourcePathForStat(livePath));
      } catch {
        // an archived or pinned live file is not missing; only a file the resolver cannot find makes the .bak an orphan.
        const bakView = await transcriptSource.statTranscript(filePath);
        const st = bakView.exists ? bakView : null;
        _markTranscriptSourceStatus(filePath, st, ORPHAN_BAK_STATUS, {
          agentSessionId: candidateSessionId,
          provider: normalizeTranscriptProvider('', filePath),
          offset: st ? Number(st.size || 0) : 0,
          lastError: 'orphan .jsonl.bak processed once',
        });
      }
    }
    // A clean run (no throw) clears any prior failure strike for this file.
    _markImportSuccess(filePath);
    // Stamp the debounce clock (whether or not a row was written) so a hot session's rapid small
    // appends coalesce instead of re-importing the whole conversation every tick.
    if (candidateSessionId) _lastConversationImportAt.set(candidateSessionId, Date.now());
  } catch (e) {
    ctx.failed++;
    console.error(`[auto-import] Failed to import ${filePath.split('/').pop()}: ${e.message}`);
    const _cd = _markImportFailure(filePath);
    if (_cd && _cd.cooling && _cd.strikes === 1) {
      console.warn(`[auto-import] cooling down ${filePath.split('/').pop()} after import failure (cooldown=${_cd.cooldownMs}ms)`);
    }
  } finally {
    if (processed) {
      const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
      const durationMs = Math.max(0, now - itemStart);
      const attribution = _candidateAttribution({
        filePath,
        sessionId: candidateSessionId,
        reason,
        priority,
        staleBytes,
        durationMs,
      });
      ctx.lastCandidate = attribution;
      if (!ctx.slowestCandidate || durationMs > Number(ctx.slowestCandidate.durationMs || 0)) {
        ctx.slowestCandidate = attribution;
      }
      const slowCandidateMs = Math.max(1000, Number(process.env.CTM_CONVERSATION_IMPORT_SLOW_CANDIDATE_MS || ctx.budgetMs || 0));
      if (durationMs >= slowCandidateMs) {
        console.warn(
          `[auto-import] slow candidate file=${attribution.file} sid=${attribution.sessionId || ''} ` +
          `reason=${attribution.reason || ''} priority=${attribution.priority} ` +
          `staleBytes=${attribution.staleBytes || 0} durationMs=${durationMs}`
        );
      }
    }
  }
  return 'done';
}

// Drain the two lanes with reserved capacity for the first-import lane. `reserveFirst` is a FLOOR,
// not a cap: when the first-import lane is empty the refresh lane gets the whole budget, and vice
// versa. Lanes are consumed in place; when both fully drain (no limit hit) the generation's
// scanStart is committed to conversation_import_last_scan_at (original "advance on complete drain").
async function _drainImportLanes({
  disc, budgetMs, deadline, now, maxImportedPerRun, maxProcessedPerRun, reserveFirst,
  importProgress, shouldYieldToUrgent, shouldYieldToPending,
}) {
  const ctx = {
    imported: 0,
    scanned: 0,
    failed: 0,
    // run-scoped committed-byte accumulator (shared with the debt drain). Each file this
    // lane processes folds its (committedAfter - committedBefore) into `importProgress.bytes` via
    // `_ingestTranscriptStoreForParsedFile`, so a slice that only skips an oversized Codex line
    // (imports 0 rows) still reports byte progress to the cooperative scheduler's breaker.
    importProgress,
    firstServed: 0,
    refreshServed: 0,
    hitLimit: false,
    hitLimitLabel: '',
    importedSources: [],
    lastCandidate: null,
    slowestCandidate: null,
    budgetMs,
    now,
    shouldYieldToUrgent,
    shouldYieldToPending,
  };
  const firstQuota = Math.min(reserveFirst, maxImportedPerRun);
  for (;;) {
    // Pick a lane FIRST so an exhausted backlog breaks cleanly (no false hitLimit). Reserve the
    // first `firstQuota` processed slots for the first-import lane; refresh fills the remainder;
    // either lane absorbs the other's slack when one is empty.
    let lane;
    if (ctx.firstServed < firstQuota && disc.firstImport.length) lane = 'first';
    else if (disc.refresh.length) lane = 'refresh';
    else if (disc.firstImport.length) lane = 'first';
    else break; // both lanes fully drained

    // Work remains — enforce the per-slice limits (these mark hitLimit ⇒ hasMore).
    if (ctx.imported >= maxImportedPerRun) { ctx.hitLimit = true; ctx.hitLimitLabel = `${maxImportedPerRun} imports`; break; }
    if (ctx.scanned >= maxProcessedPerRun) { ctx.hitLimit = true; ctx.hitLimitLabel = `${maxProcessedPerRun} files`; break; }
    if (now() >= deadline) { ctx.hitLimit = true; ctx.hitLimitLabel = `${budgetMs}ms budget`; break; }
    if (shouldYieldToPending?.() || shouldYieldToUrgent?.()) {
      ctx.hitLimit = true;
      ctx.hitLimitLabel = 'pending interactive request';
      break;
    }

    const queue = lane === 'first' ? disc.firstImport : disc.refresh;
    const res = await _drainImportOne(queue.shift(), ctx);
    if (res === 'cooled') continue; // skipped without counting — try the next candidate
    if (lane === 'first') ctx.firstServed++; else ctx.refreshServed++;
    // Yield: importSessionFile ends in a synchronous SQLite upsert — don't stack several per turn.
    await new Promise((resolve) => setImmediate(resolve));
  }

  // disc.lapComplete gates this on the file WALK having reached the true end of the
  // corpus, not just this generation's (now possibly partial-page) candidate list draining —
  // see the comment at its assignment in _ensureConversationDiscovery. Without this gate, a
  // paginated discovery pass would advance the watermark after draining page 1 of N, making
  // pages 2..N look "already scanned as of now" the next time the walk reaches them.
  // commitDiscoveryWatermark writes the LAP's first-page scanStart, not disc.scanStart.
  if (!ctx.hitLimit && disc.firstImport.length === 0 && disc.refresh.length === 0 && !disc.advanced
      && disc.lapComplete === true) {
    await commitDiscoveryWatermark(db, disc);
    disc.advanced = true;
  }
  return ctx;
}

let CONVERSATION_SOURCE_DEBT_ENABLED; srv.$step(() => { (CONVERSATION_SOURCE_DEBT_ENABLED = process.env.CTM_CONVERSATION_SOURCE_DEBT !== '0'); }, 'const');
let CONVERSATION_SOURCE_AUDIT_ENABLED; srv.$step(() => { (CONVERSATION_SOURCE_AUDIT_ENABLED = process.env.CTM_CONVERSATION_SOURCE_AUDIT !== '0'); }, 'const');
let CONVERSATION_SOURCE_AUDIT_BATCH; srv.$step(() => { (CONVERSATION_SOURCE_AUDIT_BATCH = Math.max(1, Math.min(250,
  Number(process.env.CTM_CONVERSATION_SOURCE_AUDIT_BATCH || 25)))); }, 'const');
let CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS; srv.$step(() => { (CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS = Math.max(1000,
  Number(process.env.CTM_CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS || 60_000))); }, 'const');
let CONVERSATION_SOURCE_PERMANENT_STALE_MS; srv.$step(() => { (CONVERSATION_SOURCE_PERMANENT_STALE_MS = Math.max(
  CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS * 2,
  Number(process.env.CTM_CONVERSATION_SOURCE_PERMANENT_STALE_MS || 0),
)); }, 'const');
let _lastConversationDiscoveryAuditAt = 0;
let _lastConversationSourceAuditAt = 0;
let _conversationSourceAuditPending = false;
// true while the last discovery left work (lap incomplete / candidates left / slice limit hit), so the next slice continues the paged walk instead of waiting the 60 s audit interval; the interval only spaces whole laps.
let _conversationDiscoveryPending = false;
const _conversationSourceStaleTripwireAt = new Map();

// _conversationSourceCaughtUp
// used to require EVERY member row (including an `archive`-role `.bak`/superseded-generation file
// left behind by a provider log rotation — see lib/transcript-store.js:1535
// `filePath.endsWith('.bak') ? 'archive' : 'active'` and api-prompts.js's own
// `role: importPath.endsWith('.bak') ? 'archive' : 'active'` assignment) to be byte-complete
// before a source's debt could clear. An archive member is never a live ingest target — nothing
// ever advances its byte_cursor again — so a byte-complete primary (`active`) member was held
// hostage by a stale secondary forever. Scope the byte-completeness check to ingest-relevant
// members only (member_role != 'archive'); `store`/`snapshot` roles (cursor/opencode DB
// snapshots, claude-desktop cache) remain included since those ARE the live ingest target for
// their provider, not an archival leftover.
let CAUGHTUP_INGEST_MEMBERS_ONLY; srv.$step(() => { (CAUGHTUP_INGEST_MEMBERS_ONLY = process.env.CTM_CAUGHTUP_INGEST_MEMBERS_ONLY !== '0'); }, 'const');

// byte-complete + row-reconciled short-circuit in the debt drain.
let DRAIN_BYTECOMPLETE_SHORTCIRCUIT_ENABLED; srv.$step(() => { (DRAIN_BYTECOMPLETE_SHORTCIRCUIT_ENABLED = process.env.CTM_DRAIN_BYTECOMPLETE_SHORTCIRCUIT !== '0'); }, 'const');

// helper: _conversationSourceCaughtUp and getSessionRowSourceCursorState both compare
// STORED bookkeeping (conversation_source_members.byte_cursor/observed_size, the row-cursor
// registry's cached oracle) — neither one looks at the filesystem. A member whose on-disk file
// vanishes or is replaced (e.g. an unavailable/corrupted source that had already reached
// byte-completeness the LAST time anything observed it) still reads as "byte-complete" from stored
// state alone. Skipping the real import in that case would wrongly hide a failure the caller is
// specifically expecting to see this cycle (regression: tests/conversation-import-failure-cooldown
// .test.js — a healthy source is later replaced with a broken symlink and re-marked; the drain must
// still surface that as a failure, not silently declare it "done"). This does ONE bounded
// fs.statSync per ingest-relevant member — orders of magnitude cheaper than the row-backfill scan
// + parse the short-circuit exists to avoid — to confirm the file still exists and is still the
// size last recorded, before trusting the cached byte-complete verdict.
function _drainSourceFilesStillMatchObservedState(sourceId) {
  const members = conversationSourceRegistry.listConversationSourceMembers(db.getDb(), sourceId);
  for (const member of members) {
    if (CAUGHTUP_INGEST_MEMBERS_ONLY && member.role === 'archive') continue;
    const locator = String(member.locator || '').trim();
    if (!locator) continue;
    let stat = null;
    try { stat = fs.statSync(locator); } catch { return false; }
    if (Number(stat.size || 0) !== Number(member.observedSize || 0)) return false;
  }
  return true;
}

// converge-or-retire the `upgrade-memda-checkpoint` debt population.
let MEMDA_CHECKPOINT_CONVERGE_ENABLED; srv.$step(() => { (MEMDA_CHECKPOINT_CONVERGE_ENABLED = process.env.CTM_MEMDA_CHECKPOINT_CONVERGE !== '0'); }, 'const');
let MEMDA_CHECKPOINT_MAX_ATTEMPTS; srv.$step(() => { (MEMDA_CHECKPOINT_MAX_ATTEMPTS = Math.max(1, Number(process.env.CTM_MEMDA_CHECKPOINT_MAX_ATTEMPTS || 3))); }, 'const');
const _memdaCheckpointUnrecoverableWarned = new Set();
const _conversationDeltaInvalidWarned = new Set();
let _legacyConversationDeltaDebtRepairRan = false;

function _quarantineInvalidConversationDelta(sourceId, error) {
  const id = String(sourceId || '').trim();
  if (!id) return 0;
  const detail = String(error?.message || error || 'invalid conversation delta').slice(0, 400);
  const changed = conversationSourceRegistry.quarantineConversationSourceDebt(
    db.getDb(), id, `conversation-delta-invalid: ${detail}`,
  );
  if (!_conversationDeltaInvalidWarned.has(id)) {
    _conversationDeltaInvalidWarned.add(id);
    if (_conversationDeltaInvalidWarned.size > 4096) _conversationDeltaInvalidWarned.clear();
    console.warn(`[conversation-import] quarantined deterministic delta source=${id} error=${detail}`);
  }
  return changed;
}

// helper: importConversationSources's per-member `observeConversationSourceMember` call
// (invoked on every drain attempt, for every provider — see the top of its per-agent loop below)
// unconditionally re-marks conversation_source_debt.reason to `registry-debt:${reason}`, where
// `reason` is itself `registry-debt:${debt.reason}` as passed by this same drain loop — so a row
// seeded as bare 'upgrade-memda-checkpoint' by the v15 migration reads back with an ADDITIONAL
// 'registry-debt:' prefix stacked on after every cycle it survives ('registry-debt:...:
// upgrade-memda-checkpoint'). Match on a trailing ':upgrade-memda-checkpoint' (or the bare string)
// regardless of how many prefixes have accumulated, so the converge-or-quarantine gate keeps
// tracking the row on cycle 2+ instead of silently falling back to the generic infinite-retry path
// after one drain attempt.
const MEMDA_CHECKPOINT_DEBT_REASON_RE = /(?:^|:)upgrade-memda-checkpoint$/;
function _isMemdaCheckpointDebtReason(reason) {
  return MEMDA_CHECKPOINT_DEBT_REASON_RE.test(String(reason || ''));
}

// helper: re-check the SAME structural-validity predicate the v15 migration used to seed an
// `upgrade-memda-checkpoint` debt row (v15-incremental-import-control-plane.js `_checkpointValid`)
// — do NOT drift from it with a second, looser "converged" definition. This is a single fresh read
// of the continuation column, scoped to the one member this debt row names;
// it is NOT the hot per-tick ingest path — it only runs for rows already on this specific,
// bounded (~164-row) reason, at most `limit` (default 4) per drain call, so it does not reintroduce
// the "re-parse a multi-MB checkpoint every tick" cost eliminated from the commit
// path itself.
function _memdaDebtCheckpointConverged(sourceId, memberId) {
  const row = db.getDb().prepare(`
    SELECT s.provider AS provider, s.continuation_json AS continuationJson,
           COALESCE(m.byte_cursor, -1) AS byteCursor
      FROM conversation_sources s
      LEFT JOIN conversation_source_members m
        ON m.source_id = s.source_id AND m.member_id = ?
     WHERE s.source_id = ?
  `).get(String(memberId || ''), String(sourceId || ''));
  if (!row) return false;
  return _memdaCheckpointStructurallyValid(
    { provider: row.provider, continuation_json: row.continuationJson },
    { byte_cursor: row.byteCursor },
  );
}

function _conversationSourceCaughtUp(sourceId) {
  const source = conversationSourceRegistry.getConversationSource(db.getDb(), sourceId);
  if (!source || source.state !== 'active') return false;
  const allMembers = conversationSourceRegistry.listConversationSourceMembers(db.getDb(), sourceId);
  if (!allMembers.length) return false;
  const members = CAUGHTUP_INGEST_MEMBERS_ONLY
    ? allMembers.filter((member) => member.role !== 'archive')
    : allMembers;
  if (!members.length) return false;
  if (members.some((member) => Number(member.byteCursor || 0) < Number(member.observedSize || 0))) {
    return false;
  }
  if (source.provider === 'memda') {
    let continuation = null;
    try { continuation = JSON.parse(source.continuation || ''); } catch { /* expected: malformed/empty continuation JSON leaves continuation null, and the !continuation check below treats that the same as 'not caught up' — the safe, conservative branch */ }
    if (!continuation || continuation.cleanupPending === true
        || continuation.rebuildProjection === true) return false;
  }
  return true;
}

async function _drainConversationSourceDebt(options = {}) {
  if (!CONVERSATION_SOURCE_DEBT_ENABLED) return { claimed: 0, imported: 0, failed: 0, hasMore: false };
  if (!_legacyConversationDeltaDebtRepairRan) {
    const repaired = conversationSourceRegistry.repairLegacyConversationDeltaDebt(db.getDb());
    _legacyConversationDeltaDebtRepairRan = true;
    if (repaired > 0) console.warn(`[conversation-import] requeued legacy delta debt count=${repaired}`);
  }
  const limit = Math.max(1, Math.min(20, Number(options.limit || 4)));
  const rows = conversationSourceRegistry.listConversationSourceDebt(db.getDb(), { limit });
  let imported = 0;
  let failed = 0;
  const sourceIds = [];
  const updatedSessions = [];
  for (const debt of rows) {
    if (options.shouldYieldToPending?.() || options.shouldYieldToUrgent?.()) break;
    sourceIds.push(debt.sourceId);
    updatedSessions.push(debt.canonicalSessionId);
    const now = Date.now();
    const debtAgeMs = Math.max(0, Number(debt.debtAgeMs)
      || (now - Number(debt.firstObservedAtMs || now)));
    if (debt.provider === 'memda' && !MEMDA_DELTA_PROJECTION_ENABLED) {
      conversationSourceRegistry.markConversationSourceDebt(db.getDb(), debt.sourceId, {
        memberId: debt.memberId,
        reason: 'memda-delta-projection-disabled',
        priority: debt.priority,
        notBeforeMs: now + CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS,
      });
      continue;
    }
    // a stray/re-marked debt
    // row for a source that is ALREADY byte-complete (_conversationSourceCaughtUp)
    // AND already row-reconciled (getSessionRowSourceCursorState(...).fresh — true once
    // ingest-time cursor coupling has caught the row-backfill cursor up to
    // MAX(transcript_events.id)) has nothing left to do. Clear it directly instead of paying a
    // full importConversationSources → catchUpTranscriptFiles pass (a small no-op slice
    // from a past incident) just to re-derive the same "nothing changed" verdict.
    if (DRAIN_BYTECOMPLETE_SHORTCIRCUIT_ENABLED
        && _conversationSourceCaughtUp(debt.sourceId)
        && db.getSessionRowSourceCursorState(debt.canonicalSessionId)?.fresh === true
        && _drainSourceFilesStillMatchObservedState(debt.sourceId)) {
      conversationSourceRegistry.clearConversationSourceDebt(db.getDb(), debt.sourceId);
      _conversationSourceStaleTripwireAt.delete(debt.sourceId);
      _deferredBackgroundIngestWarned.delete(debt.sourceId);
      continue;
    }
    // Idle-mtime, NOT debt.priority: an actively-growing live session is enrolled at priority=0
    // same as any freshly-touched source, so a priority-based proxy would wrongly exempt it from
    // deferral. File-idle-recency correctly distinguishes "cold giant backlog" (defer) from
    // "actively being written right now" (never defer — see _backgroundTranscriptIdleMs above).
    const idleMs = Math.max(0, now - Number(debt.observedMtimeMs || 0));
    const activeDebtSource = debt.observedMtimeMs > 0 && idleMs < _backgroundTranscriptIdleMs();
    const remainingBacklogBytes = Math.max(0, Number(debt.observedSize || 0) - Number(debt.committedBytes || 0));
    // Hard ceiling first (ignores active/idle entirely — see _backgroundTranscriptHardDeferBytes);
    // only fall back to the softer idle-mtime rule below the ceiling.
    const hardCeilingHit = giantSessionLifecycle.shouldHardDeferBackgroundIngest({
      remainingBytes: remainingBacklogBytes,
      thresholdBytes: _backgroundTranscriptHardDeferBytes(),
    });
    // Idle-aware giant drain (Problem C): a hard-ceiling hit no longer means "never touch in
    // the background" — if the source is cold (activeDebtSource false, same file-idle-recency
    // signal as the soft rule below) AND nothing pending/urgent is waiting right now, let it fall
    // through to the SAME bounded/windowed import below (capped at maxBytesPerFile, re-queued for
    // the next tick — identical shape to the below-ceiling path). If either yield hook fires, or the
    // source is actively being written, the hard defer applies exactly as before.
    const yieldHit = !!(options.shouldYieldToPending?.() || options.shouldYieldToUrgent?.());
    const idleGiantDrainHit = hardCeilingHit && CONVERSATION_IMPORT_IDLE_GIANT_DRAIN && !activeDebtSource && !yieldHit;
    const idleDeferHit = !hardCeilingHit && giantSessionLifecycle.shouldDeferBackgroundIngest({
      remainingBytes: remainingBacklogBytes,
      active: activeDebtSource,
      thresholdBytes: _backgroundTranscriptMaxBacklogBytes(),
    });
    const idleSoftDrainHit = idleDeferHit && CONVERSATION_IMPORT_IDLE_GIANT_DRAIN && !activeDebtSource && !yieldHit;
    // Active-slice drain: mirrors the idle escapes but keys off activeDebtSource=true.
    const activeSliceHit = (hardCeilingHit || idleDeferHit) && CONVERSATION_IMPORT_ACTIVE_SLICE_ENABLED && activeDebtSource && !yieldHit;
    if ((hardCeilingHit && !idleGiantDrainHit && !activeSliceHit) || (idleDeferHit && !idleSoftDrainHit && !activeSliceHit)) {
      const rule = hardCeilingHit ? 'hard-ceiling' : 'idle';
      const deferReason = hardCeilingHit ? 'deferred-hard-backlog-ceiling' : 'deferred-large-cold-backlog';
      if (_shouldLogDeferredBackground(debt.sourceId, now)) {
        console.log(
          `[conversation-import] deferring large backlog source=${debt.sourceId} rule=${rule} `
          + `remaining=${Math.round(remainingBacklogBytes / (1024 * 1024))}MB (open the session to ingest)`
        );
      }
      conversationSourceRegistry.markConversationSourceDebt(db.getDb(), debt.sourceId, {
        memberId: debt.memberId, reason: deferReason, priority: debt.priority,
        notBeforeMs: now + CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS,
      });
      conversationSourceRegistry.recordConversationSourceDeferral(db.getDb(), debt.sourceId, deferReason); // durable, unlike `reason`
      continue;
    }
    if (idleGiantDrainHit || idleSoftDrainHit || activeSliceHit) {
      // Clear any stale "deferred" warning so the NEXT time this source hits the ceiling again
      // (e.g. load resumes before it fully drains) the defer log re-fires instead of staying
      // silent forever.
      _deferredBackgroundIngestWarned.delete(debt.sourceId);
    }
    const lastTripwireAt = Number(_conversationSourceStaleTripwireAt.get(debt.sourceId) || 0);
    if (debtAgeMs >= CONVERSATION_SOURCE_PERMANENT_STALE_MS
        && now - lastTripwireAt >= CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS) {
      _conversationSourceStaleTripwireAt.set(debt.sourceId, now);
      console.warn(JSON.stringify({
        event: 'conversation-import-debt-age',
        source_id: debt.sourceId,
        provider: debt.provider,
        member_id: debt.memberId,
        debt_age_ms: debtAgeMs,
        remark_count: Number(debt.remarkCount || 0),
        defer_count: Number(debt.deferCount || 0),
        observed_bytes: Number(debt.observedSize || 0),
        committed_bytes: Number(debt.committedBytes || 0),
        lag_bytes: Math.max(0, Number(debt.observedSize || 0) - Number(debt.committedBytes || 0)),
        attempts: Number(debt.attempts || 0),
        last_error: String(debt.lastError || ''),
        reason: debt.reason,
      }));
    }
    try {
      const result = await importConversationSources({
        sourceIds: [debt.canonicalSessionId],
        maxSources: 1,
        cursorOnly: debt.provider !== 'memda',
        reason: `registry-debt:${debt.reason}`,
        priority: debt.priority <= 1 ? 'high' : 'low',
        maxBytesPerFile: options.maxBytesPerFile || _backgroundTranscriptImportMaxBytes(),
        importProgress: options.importProgress,
        shouldYieldToPending: options.shouldYieldToPending,
        shouldYieldToUrgent: options.shouldYieldToUrgent,
        queueWaitMs: debtAgeMs,
      });
      imported += Number(result.imported || 0);
      if (result.skipped === 'missing-file') {
        // Permanent for THIS attempt, not the source: drop the row (no short-cycle retry); a later
        // debt mark (file restored) re-inserts it fresh.
        // Only this delete is claim-guarded: a mark landing during the import (file restored) must survive. The other
        // clears follow _conversationSourceCaughtUp, and the Memda checkpoint path legitimately re-marks the row mid-import.
        conversationSourceRegistry.clearConversationSourceDebt(db.getDb(), debt.sourceId, { notAfterMs: debt.updatedAtMs });
        continue;
      }
      const resultFailures = Number(result.failed || 0) + Number(result.missing || 0);
      if (resultFailures > 0) {
        failed += resultFailures;
        // Import exceptions schedule their own durable retry. Missing identities/files do not
        // throw, so convert them into the same exponential backoff instead of hot-looping the
        // debt row as a 250ms continuation.
        if (Number(result.failed || 0) === 0) {
          const detail = result.results?.find((entry) => entry?.reason || entry?.error);
          conversationSourceRegistry.failConversationSourceDebt(
            db.getDb(),
            debt.sourceId,
            new Error(String(detail?.error || detail?.reason || 'conversation source unavailable')),
            { delayMs: Math.min(60_000, 1000 * (2 ** Math.min(Number(debt.attempts || 0), 6))) },
          );
        }
        continue;
      }
      // a row stuck on 'upgrade-memda-checkpoint' with nothing left to read this tick
      // (!result.hasMore — the import above already made its one attempt at a clean rebuild via
      // the normal memda delta commit path) gets a bounded converge-or-retire decision instead of
      // the generic re-mark-forever loop. Gated on !result.hasMore so a genuinely multi-cycle,
      // still-progressing memda import (hasMore true) is left on the normal fast-continuation
      // path below and never artificially backed off.
      if (MEMDA_CHECKPOINT_CONVERGE_ENABLED && debt.provider === 'memda'
          && _isMemdaCheckpointDebtReason(debt.reason) && !result.hasMore) {
        if (_conversationSourceCaughtUp(debt.sourceId)
            && _memdaDebtCheckpointConverged(debt.sourceId, debt.memberId)) {
          conversationSourceRegistry.clearConversationSourceDebt(db.getDb(), debt.sourceId);
          _conversationSourceStaleTripwireAt.delete(debt.sourceId);
          _deferredBackgroundIngestWarned.delete(debt.sourceId);
        } else {
          const attemptsAfter = Math.max(0, Number(debt.attempts || 0)) + 1;
          if (attemptsAfter >= MEMDA_CHECKPOINT_MAX_ATTEMPTS) {
            conversationSourceRegistry.quarantineConversationSourceDebt(
              db.getDb(), debt.sourceId, 'checkpoint-unrecoverable',
            );
            if (!_memdaCheckpointUnrecoverableWarned.has(debt.sourceId)) {
              _memdaCheckpointUnrecoverableWarned.add(debt.sourceId);
              if (_memdaCheckpointUnrecoverableWarned.size > 4096) _memdaCheckpointUnrecoverableWarned.clear();
              console.warn(`[conversation-import] checkpoint-unrecoverable source=${debt.sourceId}`);
            }
          } else {
            conversationSourceRegistry.failConversationSourceDebt(
              db.getDb(),
              debt.sourceId,
              new Error('memda checkpoint still invalid after rebuild attempt'),
              { delayMs: Math.min(60_000, 1000 * (2 ** Math.min(attemptsAfter, 6))) },
            );
          }
        }
      } else if (_conversationSourceCaughtUp(debt.sourceId)) {
        conversationSourceRegistry.clearConversationSourceDebt(db.getDb(), debt.sourceId);
        _conversationSourceStaleTripwireAt.delete(debt.sourceId);
        _deferredBackgroundIngestWarned.delete(debt.sourceId);
      } else {
        conversationSourceRegistry.markConversationSourceDebt(db.getDb(), debt.sourceId, {
          memberId: debt.memberId,
          reason: result.hasMore ? 'continuation' : debt.reason,
          priority: debt.priority,
          observedHwm: (() => { try { return JSON.parse(debt.observedHwm || '{}'); } catch { return {}; } })(),
          notBeforeMs: Date.now() + (result.hasMore ? 0 : 250),
        });
      }
    } catch (error) {
      failed += 1;
      if (error?.code === 'CTM_CONVERSATION_DELTA_INVALID') {
        _quarantineInvalidConversationDelta(debt.sourceId, error);
      } else {
        const attempts = Math.max(0, Number(debt.attempts || 0));
        conversationSourceRegistry.failConversationSourceDebt(db.getDb(), debt.sourceId, error, {
          delayMs: Math.min(60_000, 1000 * (2 ** Math.min(attempts, 6))),
        });
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return {
    claimed: sourceIds.length,
    imported,
    failed,
    sourceIds,
    updatedSessions,
    hasMore: conversationSourceRegistry.listConversationSourceDebt(db.getDb(), { limit: 1 }).length > 0,
  };
}

async function runConversationSourceAudit(options = {}) {
  if (!CONVERSATION_SOURCE_AUDIT_ENABLED) return { enabled: false, statted: 0, changed: 0, hasMore: false };
  const auditKey = 'source-members';
  const startedAt = Date.now();
  const state = conversationSourceRegistry.getConversationImportAuditState(db.getDb(), auditKey) || {};
  const limit = Math.max(1, Math.min(250, Number(options.limit || CONVERSATION_SOURCE_AUDIT_BATCH)));
  const members = conversationSourceRegistry.listConversationSourceMembersForAudit(db.getDb(), {
    cursor: state.cursor || '',
    limit,
  });
  let changed = 0;
  let statted = 0;
  for (const member of members) {
    if (options.shouldYieldToPending?.() || options.shouldYieldToUrgent?.()) break;
    const stat = await fsp.stat(member.locator).catch(() => null);
    statted += 1;
    if (stat && stat.isFile()
        && (Number(stat.size || 0) !== Number(member.observedSize || 0)
          || Number(stat.mtimeMs || 0) !== Number(member.observedMtimeMs || 0))) {
      conversationSourceRegistry.observeConversationSourceMember(db.getDb(), member.sourceId, {
        memberId: member.memberId,
        locator: member.locator,
        role: member.role,
        observedSize: Number(stat.size || 0),
        observedMtimeMs: Number(stat.mtimeMs || 0),
        reason: 'source-audit-change',
        priority: 4,
      });
      changed += 1;
    }
  }
  const fullyConsumed = statted === members.length;
  const cycleDone = fullyConsumed && members.length < limit;
  const cursor = cycleDone ? '' : (fullyConsumed
    ? String(members.at(-1)?.auditCursor || state.cursor || '')
    : String(state.cursor || ''));
  const filesStatted = (state.cursor ? Number(state.filesStatted || 0) : 0) + statted;
  const saved = conversationSourceRegistry.saveConversationImportAuditState(db.getDb(), {
    auditKey,
    cursor,
    cycleStartedAtMs: cycleDone ? 0 : Number(state.cycleStartedAtMs || startedAt),
    completedAtMs: cycleDone ? Date.now() : Number(state.completedAtMs || 0),
    filesStatted,
    lastDurationMs: Date.now() - startedAt,
  });
  console.log(JSON.stringify({
    event: 'conversation-source-audit',
    files_statted: statted,
    changed,
    duration_ms: Date.now() - startedAt,
    cursor: saved?.cursor || '',
    cycle_complete: cycleDone,
  }));
  return { enabled: true, statted, changed, hasMore: !cycleDone, cursor: saved?.cursor || '' };
}

async function runIncrementalConversationImport(opts = {}) {
  const _now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  // Wall-clock slice budget (coop slices). 0/absent = no time cap (legacy behavior).
  const budgetMs = Math.max(0, Number(opts.budgetMs ?? process.env.CTM_CONVERSATION_IMPORT_BUDGET_MS ?? 0));
  // Smaller cap (4) under a slice budget (coop re-wakes on hasMore, so small slices drain just as
  // fast); legacy (no budget) keeps the original default of 12.
  const maxImportedPerRun = Math.max(1, Number(process.env.CTM_CONVERSATION_IMPORT_MAX_PER_RUN || (budgetMs > 0 ? 4 : 12)));
  const maxProcessedPerRun = Math.max(1, Number(process.env.CTM_CONVERSATION_IMPORT_MAX_PROCESSED_PER_RUN || maxImportedPerRun));
  // Reserved first-import slots per slice — the fairness floor. Default 2; 0 = legacy single-queue.
  const reserveFirst = Math.max(0, Math.min(maxImportedPerRun, Number(process.env.CTM_CONVERSATION_IMPORT_RESERVE_FIRST ?? 2)));
  const retryAfterMsRaw = Number(process.env.CTM_CONVERSATION_IMPORT_RETRY_AFTER_MS || CONVERSATION_IMPORT_RETRY_AFTER_MS);
  const retryAfterMs = Number.isFinite(retryAfterMsRaw) && retryAfterMsRaw >= 1000
    ? retryAfterMsRaw
    : CONVERSATION_IMPORT_RETRY_AFTER_MS;
  // run-scoped committed-byte accumulator. Every file the run processes adds its
  // (committedAfter - committedBefore) here; the value is surfaced as `progressBytes` on the
  // result so the cooperative scheduler counts a cursor-advancing slice (e.g. an oversized Codex
  // line skip that imports 0 rows) as progress. Callers may pass their own accumulator to fold
  // several run calls together, but the default is a fresh one per run.
  const importProgress = opts.importProgress && typeof opts.importProgress === 'object'
    ? opts.importProgress
    : { bytes: 0 };

  try {
    conversationSourceRegistry.resumeEnabledConversationSources(db.getDb());
    const persistedScanAt = Number(db.getSetting('conversation_import_last_scan_at', 0)) || 0;
    const forcedDiscovery = !!opts.forceRebuild || persistedScanAt <= 0;
    const auditDue = !!opts.forceRebuild
      || _conversationSourceAuditPending
      || _lastConversationSourceAuditAt === 0
      || (_now() - _lastConversationSourceAuditAt) >= CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS;
    let audit = { enabled: CONVERSATION_SOURCE_AUDIT_ENABLED, skipped: 'interval', statted: 0, changed: 0, hasMore: false };
    if (auditDue) {
      audit = await runConversationSourceAudit({
        limit: CONVERSATION_SOURCE_AUDIT_BATCH,
        shouldYieldToUrgent: opts.shouldYieldToUrgent,
        shouldYieldToPending: opts.shouldYieldToPending,
      });
      _lastConversationSourceAuditAt = _now();
      _conversationSourceAuditPending = audit.hasMore === true;
    }
    const debt = forcedDiscovery
      ? {
        claimed: 0, imported: 0, failed: 0, sourceIds: [], updatedSessions: [],
        hasMore: conversationSourceRegistry.listConversationSourceDebt(db.getDb(), { limit: 1 }).length > 0,
        deferredForFirstImport: true,
      }
      : await _drainConversationSourceDebt({
        limit: maxProcessedPerRun,
        maxBytesPerFile: _backgroundTranscriptImportMaxBytes(),
        importProgress,
        shouldYieldToUrgent: opts.shouldYieldToUrgent,
        shouldYieldToPending: opts.shouldYieldToPending,
      });
    const discoveryDue = forcedDiscovery
      || _conversationDiscoveryPending
      || _lastConversationDiscoveryAuditAt === 0
      || (_now() - _lastConversationDiscoveryAuditAt) >= CONVERSATION_DISCOVERY_AUDIT_INTERVAL_MS;
    if (!discoveryDue || (debt.hasMore && !forcedDiscovery)) {
      const backlog = conversationSourceRegistry.getConversationSourceDebtBacklog(db.getDb());
      return {
        imported: debt.imported,
        scanned: debt.claimed,
        total: debt.claimed,
        failed: debt.failed,
        progressBytes: importProgress.bytes,
        hasMore: debt.hasMore || audit.hasMore,
        remaining: debt.hasMore || audit.hasMore,
        remainingCount: backlog.count,
        remainingBytes: backlog.lagBytes,
        backlog,
        sourceIds: debt.updatedSessions,
        importedSources: debt.updatedSessions,
        debt,
        audit,
        retry_after_ms: debt.hasMore || audit.hasMore ? retryAfterMs : undefined,
      };
    }
    _lastConversationDiscoveryAuditAt = _now();
    const disc = await _ensureConversationDiscovery({
      now: _now, budgetMs, forceRebuild: !!opts.forceRebuild,
      shouldYieldToUrgent: opts.shouldYieldToUrgent,
      shouldYieldToPending: opts.shouldYieldToPending,
      shouldCancel: opts.shouldCancel,
      maxFilesPerPass: opts.maxFilesPerPass, // test seam; no production caller sets this.
    });
    // Rebase the budget deadline to AFTER discovery: on a cache hit discovery is ~free and the full
    // budget goes to imports; on a rebuild a cold ~360ms scan no longer zeroes out the import slice.
    const loopStart = _now();
    const deadline = budgetMs > 0 ? loopStart + budgetMs : Infinity;
    const drain = await _drainImportLanes({
      disc, budgetMs, deadline, now: _now, maxImportedPerRun, maxProcessedPerRun, reserveFirst,
      importProgress,
      shouldYieldToUrgent: opts.shouldYieldToUrgent,
      shouldYieldToPending: opts.shouldYieldToPending,
    });

    if (drain.imported > 0 || drain.failed > 0) {
      const suffix = drain.hitLimit ? `, paused after ${drain.hitLimitLabel}` : '';
      console.log(`[auto-import] Imported ${drain.imported}, failed ${drain.failed} (scanned ${drain.scanned}/${disc.total}${suffix}) lanes=first:${drain.firstServed}/refresh:${drain.refreshServed}`);
    }
    const remainingCandidates = disc.firstImport.length + disc.refresh.length;
    // the discovery-originated terms of `hasMore` below, remembered so the next slice re-enters discovery (see discoveryDue) instead of idling out the 60 s audit interval with a paged walk unfinished. Mirrors _conversationSourceAuditPending.
    _conversationDiscoveryPending = drain.hitLimit || remainingCandidates > 0 || disc.lapComplete === false;
    const backlog = conversationSourceRegistry.getConversationSourceDebtBacklog(db.getDb());
    // `!disc.lapComplete` keeps the retry loop alive across a huge corpus even when THIS page
    // produced zero candidates (e.g. a long unchanged stretch) — otherwise the walk cursor
    // would stall mid-lap until some other trigger re-invoked discovery.
    const hasMore = drain.hitLimit || remainingCandidates > 0 || backlog.count > 0 || audit.hasMore
      || disc.lapComplete === false;
    return {
      imported: debt.imported + drain.imported,
      scanned: debt.claimed + drain.scanned,
      total: disc.total,
      candidates: remainingCandidates,
      failed: debt.failed + drain.failed,
      // committed bytes this run advanced, across the debt drain and both import lanes.
      progressBytes: importProgress.bytes,
      remaining: hasMore,
      remainingCount: backlog.count,
      remainingBytes: backlog.lagBytes,
      backlog,
      hasMore,
      importedSources: [...new Set([...(debt.updatedSessions || []), ...drain.importedSources])],
      sourceIds: [...new Set([...(debt.updatedSessions || []), ...drain.importedSources])],
      debt,
      audit,
      limitReason: drain.hitLimit ? drain.hitLimitLabel : undefined,
      lastImportReason: drain.lastCandidate?.reason,
      lastImportPriority: drain.lastCandidate?.priority,
      lastImportStaleBytes: drain.lastCandidate?.staleBytes,
      lastCandidate: drain.lastCandidate,
      slowestCandidate: drain.slowestCandidate,
      attribution: drain.slowestCandidate || drain.lastCandidate,
      retry_after_ms: hasMore ? retryAfterMs : undefined,
      discoveryGeneration: disc.discoveryGeneration ? { ...disc.discoveryGeneration, lapStartScanAt: disc.lapStartScanAt } : undefined,
    };
  } catch (e) {
    console.error('[auto-import] Top-level error:', e.message);
    return { imported: 0, scanned: 0, total: 0, failed: 0, error: e.message, hasMore: false };
  }
}
// @a4-epilogue-begin
srv.$provide({
  get importSessionFile() { return importSessionFile; },
  get handleImportConversations() { return handleImportConversations; },
  get _ensureConversationDiscovery() { return _ensureConversationDiscovery; },
  get CONVERSATION_SOURCE_DEBT_ENABLED() { return CONVERSATION_SOURCE_DEBT_ENABLED; },
  get _quarantineInvalidConversationDelta() { return _quarantineInvalidConversationDelta; },
  get _memdaDebtCheckpointConverged() { return _memdaDebtCheckpointConverged; },
  get _conversationSourceCaughtUp() { return _conversationSourceCaughtUp; },
  get _drainConversationSourceDebt() { return _drainConversationSourceDebt; },
  get runConversationSourceAudit() { return runConversationSourceAudit; },
  get runIncrementalConversationImport() { return runIncrementalConversationImport; },
}, 'fffcffffff');
}; // @a4-epilogue-end
