// @a4-section server/api-prompts/part-05 -- moved verbatim from ../../api-prompts.js (V lines 4191-5158) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
const __dirname = srv.$dirname;
let _backgroundTranscriptImportMaxBytes, _conversationImportSliceBudgetMs, _getPublishedSetting,
  _getPublishedSettingsByPrefix, _importCodexSessionFile, _importMemdaSessionFile, _nonDenseRowStore,
  _quarantineInvalidConversationDelta, _readRequestControl, _screenAccessVerdictCache, agentSessionKernel,
  catchUpTranscriptFiles, classifySqliteError, commitProviderSnapshot, conversationReader,
  conversationSourceRegistry, db, fsp, importSessionFile, isMainThread, jsonResponse, metadataPatchFromMessages,
  normalizeTranscriptProvider, os, parseSessionFile, path, promptRouteError, readBody, reportRouteError,
  routeError, settingsWrite, sourceCursorMatches, transcriptSource, withSqliteBusyRetry;
srv.$mirrors({
  _backgroundTranscriptImportMaxBytes: (v) => { _backgroundTranscriptImportMaxBytes = v; },
  _conversationImportSliceBudgetMs: (v) => { _conversationImportSliceBudgetMs = v; },
  _getPublishedSetting: (v) => { _getPublishedSetting = v; },
  _getPublishedSettingsByPrefix: (v) => { _getPublishedSettingsByPrefix = v; },
  _importCodexSessionFile: (v) => { _importCodexSessionFile = v; },
  _importMemdaSessionFile: (v) => { _importMemdaSessionFile = v; },
  _nonDenseRowStore: (v) => { _nonDenseRowStore = v; },
  _quarantineInvalidConversationDelta: (v) => { _quarantineInvalidConversationDelta = v; },
  _readRequestControl: (v) => { _readRequestControl = v; },
  _screenAccessVerdictCache: (v) => { _screenAccessVerdictCache = v; },
  agentSessionKernel: (v) => { agentSessionKernel = v; },
  catchUpTranscriptFiles: (v) => { catchUpTranscriptFiles = v; },
  classifySqliteError: (v) => { classifySqliteError = v; },
  commitProviderSnapshot: (v) => { commitProviderSnapshot = v; },
  conversationReader: (v) => { conversationReader = v; },
  conversationSourceRegistry: (v) => { conversationSourceRegistry = v; }, db: (v) => { db = v; },
  fsp: (v) => { fsp = v; }, importSessionFile: (v) => { importSessionFile = v; },
  isMainThread: (v) => { isMainThread = v; }, jsonResponse: (v) => { jsonResponse = v; },
  metadataPatchFromMessages: (v) => { metadataPatchFromMessages = v; },
  normalizeTranscriptProvider: (v) => { normalizeTranscriptProvider = v; }, os: (v) => { os = v; },
  parseSessionFile: (v) => { parseSessionFile = v; }, path: (v) => { path = v; },
  promptRouteError: (v) => { promptRouteError = v; }, readBody: (v) => { readBody = v; },
  reportRouteError: (v) => { reportRouteError = v; }, routeError: (v) => { routeError = v; },
  settingsWrite: (v) => { settingsWrite = v; }, sourceCursorMatches: (v) => { sourceCursorMatches = v; },
  transcriptSource: (v) => { transcriptSource = v; }, withSqliteBusyRetry: (v) => { withSqliteBusyRetry = v; },
});
// @a4-prelude-end

async function importConversationSources(opts = {}) {
  const requested = Array.isArray(opts.sourceIds) ? opts.sourceIds : [opts.sourceId || opts.sessionId];
  const sourceIds = [...new Set(requested.map(v => String(v || '').trim()).filter(Boolean))];
  const maxSources = Math.max(1, Math.min(20, Number(opts.maxSources) || sourceIds.length || 1));
  const cursorOnly = opts.cursorOnly !== false;
  const reason = String(opts.reason || 'targeted').trim() || 'targeted';
  const priority = String(opts.priority || '').trim() || '';
  const lane = String(opts.lane || '').trim() || (priority === 'low' ? 'background-targeted' : priority ? 'interactive-targeted' : 'targeted');
  const repairNonDense = /(?:non-?dense|row-repair)/i.test(reason);
  // Background (non-'high') ingest gets a tight default wall-clock slice budget so a cold giant
  // file yields the db-owner worker instead of running a 9-23s slice at the same priority as
  // saveImage/queue reads; targeted/high-priority interactive catch-up keeps existing (larger/
  // uncapped) behavior. Explicit caller-supplied budgets always win.
  const importSliceBudgetMs = _conversationImportSliceBudgetMs(priority);
  const results = [];
  const seenAgents = new Set();
  let scanned = 0;
  let imported = 0;
  let failed = 0;
  let missing = 0;
  let permanent = 0;
  let yieldedToUrgent = false;
  let yieldedToPending = false;

  sourceLoop:
  for (const sourceId of sourceIds.slice(0, maxSources)) {
    if (opts.shouldYieldToUrgent?.()) { yieldedToUrgent = true; break; }
    let identity = null;
    try { identity = db.getSessionIdentity(sourceId); } catch { /* expected: identity lookup failure leaves identity null; the durable transcript cursor fallback below can still recover import ownership */ }
    let rows = Array.isArray(identity?.agents) ? identity.agents : [];
    // Older installs and interrupted domain-split upgrades can retain the
    // authoritative transcript_files cursor after the corresponding
    // agent_sessions identity row has been pruned or never copied. The cursor
    // already carries the provider-native id, CTM owner, provider, and absolute
    // locator required by the importer, so use it as a recovery source instead
    // of leaving the conversation permanently stale. This is deliberately
    // targeted (at most 20 requested sources) and never scans transcript files.
    if (rows.length === 0) {
      let cursorRows = [];
      try {
        cursorRows = db.getDb().prepare(
          `SELECT agent_session_id, ctm_session_id, provider, jsonl_path,
                  size AS file_size, mtime_ms
             FROM transcript_files
            WHERE agent_session_id = ? OR ctm_session_id = ?
            ORDER BY updated_at DESC, jsonl_path DESC
            LIMIT 20`,
        ).all(sourceId, sourceId);
      } catch { /* expected: pre-cursor schemas continue to report no-agent-session below */ }
      const requestedIsAgent = cursorRows.some((row) => (
        String(row?.agent_session_id || '').trim() === sourceId
      ));
      rows = cursorRows
        .filter((row) => requestedIsAgent
          ? String(row?.agent_session_id || '').trim() === sourceId
          : String(row?.ctm_session_id || '').trim() === sourceId)
        .map((row) => ({
          ...row,
          project_path: identity?.ctm?.project_path || path.dirname(String(row.jsonl_path || '')),
          modified_at: Number(row.mtime_ms || 0) > 0
            ? new Date(Number(row.mtime_ms)).toISOString()
            : '',
        }));
      if (rows.length > 0 && !identity) {
        identity = {
          requested_id: sourceId,
          requested_is_agent: requestedIsAgent,
          ctm_session_id: String(rows[0].ctm_session_id || sourceId),
          agents: rows,
          ctm: null,
        };
      }
    }
    if (identity?.requested_is_agent) {
      rows = rows.filter(r => r && r.agent_session_id === sourceId);
    }
    if (rows.length === 0) {
      missing++;
      results.push({ sourceId, imported: false, reason: 'no-agent-session' });
      continue;
    }
    // CTM-owner lookups can include a provider-neutral placeholder row alongside
    // the actual provider transcript row. The placeholder is identity metadata,
    // not a failed import source. Keep pathless rows only when the identity has no
    // importable transcript at all so genuinely incomplete identities still
    // surface as no-jsonl-path.
    const importableRows = rows.filter((row) => String(row?.jsonl_path || '').trim());
    if (importableRows.length > 0) rows = importableRows;

    for (const row of rows) {
      const agentId = String(row?.agent_session_id || '').trim();
      if (!agentId || seenAgents.has(agentId)) continue;
      seenAgents.add(agentId);

      const configuredPath = String(row?.jsonl_path || '').trim();
      if (!configuredPath) {
        missing++;
        results.push({ sourceId, agentId, imported: false, reason: 'no-jsonl-path' });
        continue;
      }

      let importPath = configuredPath;
      try {
        if (!(await transcriptSource.statTranscript(importPath)).exists && (await transcriptSource.statTranscript(`${configuredPath}.bak`)).exists) {
          importPath = `${configuredPath}.bak`;
        }
        if (!(await transcriptSource.statTranscript(importPath)).exists) {
          permanent++;
          results.push({ sourceId, agentId, imported: false, reason: 'missing-file', permanent: true });
          continue;
        }
      } catch (e) {
        const fault = conversationSourceRegistry.classifyPermanentFault(e);
        if (fault === 'missing-file') {
          permanent++;
          results.push({ sourceId, agentId, imported: false, reason: fault, permanent: true });
          continue;
        }
        failed++;
        results.push({ sourceId, agentId, imported: false, error: e.message });
        continue;
      }

      const projectPath = row.project_path || identity?.ctm?.project_path || path.dirname(configuredPath);
      const projectEntry = path.basename(path.dirname(importPath.replace(/\.bak$/, '')));
      try {
        scanned++;
        const provider = normalizeTranscriptProvider(row.provider || identity?.ctm?.provider || projectEntry || '', importPath);
        const ownerId = String(row.ctm_session_id || identity?.ctm_session_id || identity?.ctm?.id || sourceId || agentId || '').trim();
        const registrySourceId = provider === 'memda'
          ? `memda:${ownerId || agentId}`
          : `${provider}:${agentId}`;
        let observed = null;
        if (db.getConversationSource(registrySourceId)) {
          try {
            observed = await transcriptSource.statTranscriptOrThrow(importPath);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
          conversationSourceRegistry.observeConversationSourceMember(db.getDb(), registrySourceId, {
            memberId: provider === 'memda' ? 'ctm-jsonl' : path.basename(importPath),
            locator: importPath,
            role: importPath.endsWith('.bak') ? 'archive' : 'active',
            observedSize: Number(observed?.size || 0),
            observedMtimeMs: Number(observed?.mtimeMs || 0),
            reason,
            priority: priority === 'high' ? 0 : priority === 'low' ? 7 : 3,
          });
        }
        const isJsonlSource = importPath.endsWith('.jsonl') || importPath.endsWith('.jsonl.bak');
        if (cursorOnly && isJsonlSource) {
          const claimStartedAt = Date.now();
          const catchup = catchUpTranscriptFiles(db.getDb(), { coreDb: db.getDomainDb('core'), // agent_sessions is CORE post-flip
            sessionId: ownerId || agentId,
            filePaths: [importPath],
            providerByAgentId: { [agentId]: provider },
            // A user-visible catch-up intentionally redrives bounded slices
            // immediately. The zero-yield background cooldown would otherwise
            // mistake cursor progress across already-durable rows for a stall
            // and stop a giant existing-user transcript after 2-3 chunks.
            ingestCooldown: priority === 'high' ? false : undefined,
            maxBytesPerFile: Math.max(256 * 1024, Number(opts.maxBytesPerFile || opts.transcriptMaxBytes || _backgroundTranscriptImportMaxBytes())),
            transcriptRowsBackfillLimit: opts.transcriptRowsBackfillLimit,
            catchUpBudgetMs: opts.catchUpBudgetMs ?? importSliceBudgetMs,
            ingestBudgetMs: opts.ingestBudgetMs,
            ingestMaxChunkBytes: opts.ingestMaxChunkBytes,
            maxFilesPerRun: opts.maxFilesPerRun,
            shouldYieldToUrgent: opts.shouldYieldToUrgent,
            shouldYieldToPending: opts.shouldYieldToPending,
          });
          const changed = Number(catchup.inserted || 0) > 0
            || Number(catchup.sessionRowsBackfilled || 0) > 0
            || Number(catchup.bytesRead || 0) > 0;
          const fileResult = Array.isArray(catchup.fileResults) ? catchup.fileResults[0] : null;
          const metrics = fileResult?.metrics || catchup.metrics || {};
          // Committed-byte progress for this file (committedAfter - committedBefore).
          // An oversized-line skip advances `offset` past the skipped line while inserting 0 rows
          // so this is the signal that keeps the cooperative scheduler from soft-quarantining a
          // job that is genuinely moving bytes.
          if (opts.importProgress && fileResult) {
            opts.importProgress.bytes += Math.max(0,
              Number(fileResult.offset || 0) - Number(fileResult.committedBytesBefore || 0));
          }
          if (provider === 'codex' && !row.model_provider && fileResult) {
            const parsed = parseSessionFile(importPath, projectPath, projectEntry);
            await _importCodexSessionFile(parsed, importPath, { transcriptIngest: fileResult });
          }
          if (changed || catchup.partial) {
            console.log(JSON.stringify({
              event: 'conversation-import-complete',
              source_id: registrySourceId,
              provider,
              adapter_kind: provider === 'claude' ? 'compound-log' : 'append-log',
              generation: Number(db.getConversationSource(registrySourceId)?.generation || 0),
              member_id: path.basename(importPath),
              identity_result: metrics.fullScanReason || 'cursor-resume',
              observed_bytes: Number(fileResult?.fileSize || observed?.size || 0),
              committed_bytes_before: Number(fileResult?.committedBytesBefore || 0),
              committed_bytes_after: Number(fileResult?.offset || 0),
              lag_bytes: Math.max(0,
                Number(fileResult?.fileSize || observed?.size || 0) - Number(fileResult?.offset || 0)),
              bytes_read: Number(metrics.sourceBytesRead || catchup.bytesRead || 0),
              prefix_bytes_read: Number(metrics.prefixBytesRead || 0),
              guard_bytes_read: Number(metrics.guardBytesRead || 0),
              filesystem_calls: Number(metrics.fsReadCalls || 0),
              records_parsed: Number(metrics.recordsParsed || catchup.parsed || 0),
              mutations_attempted: Number(metrics.rowsCommitted || catchup.sessionRowsBackfilled || 0),
              rows_committed: Number(metrics.rowsCommitted || catchup.sessionRowsBackfilled || 0),
              sql_statements: Number(metrics.sqlStatements || 0),
              queue_wait_ms: Math.max(0, Number(opts.queueWaitMs || 0)),
              stat_ms: Number(metrics.statMs || 0),
              read_ms: Number(metrics.readMs || 0),
              parse_ms: Number(metrics.parseMs || 0),
              db_wait_ms: Number.isFinite(Number(metrics.dbWaitMs)) ? Number(metrics.dbWaitMs) : null,
              transaction_hold_ms: Number(metrics.maxTransactionHoldMs || 0),
              publish_ms: null,
              total_ms: Math.max(Number(metrics.totalMs || 0), Date.now() - claimStartedAt),
              continuation: !!catchup.partial,
              full_scan_reason: String(metrics.fullScanReason || ''),
            }));
          }
          if (changed) imported++;
          results.push({
            sourceId,
            registrySourceId,
            agentId,
            imported: changed,
            cursorOnly: true,
            file: path.basename(importPath),
            inserted: catchup.inserted || 0,
            sessionRowsBackfilled: catchup.sessionRowsBackfilled || 0,
            parsed: catchup.parsed || 0,
            bytesRead: catchup.bytesRead || 0,
            committedBytesBefore: Number(fileResult?.committedBytesBefore || 0),
            committedBytesAfter: Number(fileResult?.offset || 0),
            bytesAdvanced: Math.max(0,
              Number(fileResult?.offset || 0) - Number(fileResult?.committedBytesBefore || 0)),
            lagBytes: Math.max(0,
              Number(fileResult?.fileSize || observed?.size || 0) - Number(fileResult?.offset || 0)),
            failed: catchup.failed || 0,
            partial: catchup.partial === true,
          });
        } else {
          const memdaDetail = provider === 'memda'
            ? await _importMemdaSessionFile({
              sessionId: ownerId,
              logicalSessionKey: agentId,
              cwd: projectPath,
              project: projectPath,
              modelProvider: row.model_provider || identity?.ctm?.model_provider || '',
              modelId: row.model_id || identity?.ctm?.model_id || '',
              hostname: row.hostname || '',
            }, importPath, {
              cooperative: true,
              transcriptMaxBytes: Math.max(256 * 1024, Number(opts.maxBytesPerFile || _backgroundTranscriptImportMaxBytes())),
              returnDetails: true,
              queueWaitMs: opts.queueWaitMs,
              commitBudgetMs: opts.commitBudgetMs,
              commitChunkRows: opts.commitChunkRows,
              // Only the session-open high-priority lane gets a tail-first
              // admission attempt alongside the ordinary head-forward step — background/low
              // priority imports stay head-forward-only, unchanged.
              sessionOpenTailWindow: priority === 'high',
            })
            : null;
          const importedDetail = memdaDetail || await importSessionFile(importPath, projectPath, projectEntry, {
              cooperative: true,
              transcriptMaxBytes: _backgroundTranscriptImportMaxBytes(),
              repairNonDense,
              queueWaitMs: opts.queueWaitMs,
              catchUpBudgetMs: opts.catchUpBudgetMs ?? importSliceBudgetMs,
            });
          const ok = memdaDetail ? memdaDetail.changed === true : !!importedDetail;
          if (ok) imported++;
          let convergenceSignal;
          if (repairNonDense && ok) {
            const repaired = _nonDenseRowStore(agentId || ownerId);
            if (repaired && repaired.dense) {
              convergenceSignal = `[convergence] sid=${sourceId} rebuilt dense rows=${repaired.rowCount}`;
              console.log(convergenceSignal);
            }
          }
          results.push({
            sourceId,
            agentId,
            imported: !!ok,
            cursorOnly: false,
            file: path.basename(importPath),
            partial: !!memdaDetail?.partial,
            bytesRead: Number(memdaDetail?.bytesRead || 0),
            rowsInserted: Number(memdaDetail?.rowsInserted || 0),
            rowsUpdated: Number(memdaDetail?.rowsUpdated || 0),
            // Observability for the session-open tail-first admission attempt —
            // null unless sessionOpenTailWindow was set (priority:'high') above.
            tailWindow: memdaDetail?.tailWindow || null,
            ...(convergenceSignal ? { convergenceSignal } : {}),
          });
        }
        if (opts.shouldYieldToPending?.()) {
          yieldedToPending = true;
          break sourceLoop;
        }
      } catch (e) {
        failed++;
        try {
          const provider = normalizeTranscriptProvider(row.provider || identity?.ctm?.provider || projectEntry || '', importPath);
          const registrySourceId = `${provider}:${agentId}`;
          if (db.getConversationSource(registrySourceId)) {
            if (e?.code === 'CTM_CONVERSATION_DELTA_INVALID') {
              _quarantineInvalidConversationDelta(registrySourceId, e);
            } else {
              conversationSourceRegistry.failConversationSourceDebt(db.getDb(), registrySourceId, e);
            }
          }
        } catch { /* expected: this is best-effort bookkeeping for the failure already caught above (failed++ and results.push(...error...) run regardless); a registry-write failure here must not mask the original import error */ }
        results.push({ sourceId, agentId, imported: false, error: e.message });
      }
    }
  }

  // A missing transcript file is a permanent fault for this seed: when it is the
  // only thing that stopped the import, report the request as complete.
  const allPermanent = permanent > 0 && imported === 0 && failed === 0 && missing === 0
    && results.every((result) => result?.permanent === true);
  return {
    imported, scanned, failed, missing, permanent, sourceIds: sourceIds.slice(0, maxSources),
    reason, priority, lane, results, yieldedToUrgent, yieldedToPending,
    ...(allPermanent ? { completed: true, skipped: 'missing-file' } : {}),
    hasMore: yieldedToUrgent || yieldedToPending || results.some((result) => result?.partial === true),
  };
}

// --- Cursor conversation import ----------------------------------------------
// Cursor stores conversations as a content-addressed blob graph in its own SQLite
// store (~/.cursor/chats/<ws>/<agent>/store.db), NOT a JSONL append log. Reconstructing
// it is expensive (blob-graph BFS + per-blob JSON.parse), so — exactly like the JSONL
// importer — import once into canonical rows and let the normal cache read path
// serve it, instead of reconstructing on every UI poll (the old design; see the
// _orderedBlobRefs CPU-profile finding). Signature-gated (store size:mtime) so an unchanged
// store is skipped; the store path is resolved once per session and cached on a CONFIDENT
// (agentId) match. Runs on the db-owner worker (off the main event loop) like the JSONL import.
const CURSOR_IMPORT_PARSER_VERSION = 1; // bump to force a full cursor re-import on shape change
const _cursorResolvedStorePaths = new Map(); // ctm_session_id → resolved store.db path (confident match only)

function _committedSourceHwm(source) {
  try { return JSON.parse(source?.committedHwm || '{}'); } catch { return {}; }
}

async function runCursorConversationImport({ cursorHome, offset = 0, limit = Number.POSITIVE_INFINITY } = {}) {
  let imported = 0;
  let scanned = 0;
  let skipped = 0;
  let failed = 0;
  let total = 0;
  let cursorStore;
  try {
    cursorStore = require('./lib/cursor-conversation-store');
  } catch (e) {
    return { imported, scanned, skipped, failed, total, error: `cursor store unavailable: ${e.message}` };
  }
  try {
    const normalizedOffset = Math.max(0, Number(offset) || 0);
    const normalizedLimit = Number.isFinite(Number(limit)) ? Math.max(1, Number(limit) || 1) : Number.POSITIVE_INFINITY;
    const allSessions = db.getDomainDb('core').prepare( // ctm_sessions is core
      "SELECT id, cwd, project_path, created_at, updated_at FROM ctm_sessions WHERE provider = 'cursor' ORDER BY id"
    ).all();
    total = allSessions.length;
    const sessions = allSessions.slice(normalizedOffset, normalizedOffset + normalizedLimit);
    for (const s of sessions) {
      try {
        scanned += 1;
        const ctmId = String(s.id);
        const cwd = String(s.cwd || s.project_path || '').trim();
        const agentRows = db.getDomainDb('core').prepare( // agent_sessions is core
          "SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id IS NOT NULL AND agent_session_id != ''"
        ).all(ctmId);
        const agentSessionIds = agentRows.map((r) => String(r.agent_session_id)).filter(Boolean);
        const sourceId = `cursor:${ctmId}`;
        const durableSource = db.getConversationSource(sourceId);
        const knownEventKeys = new Set((durableSource
          ? db.listConversationSourceManifest(sourceId, durableSource.generation)
          : [])
          .filter((row) => !Number(row.tombstone || 0))
          .map((row) => String(row.sourceEventKey || ''))
          .filter(Boolean));

        // Resolve the store. If we already have a confident path, gate on its cheap signature
        // BEFORE the expensive reconstruct; skip when unchanged since the last import.
        let storeDbPath = _cursorResolvedStorePaths.get(ctmId) || '';
        if (!storeDbPath) {
          storeDbPath = String(db.listConversationSourceMembers(sourceId)?.find((member) => member.role === 'store')?.locator || '');
        }
        if (storeDbPath) {
          const sig = cursorStore.statSignature(storeDbPath);
          if (sourceCursorMatches(db, sourceId, 'cursor', sig, _committedSourceHwm(durableSource).fingerprint)) { skipped += 1; continue; }
        }

        let store = null;
        if (storeDbPath) {
          try { store = cursorStore.loadCursorStore(storeDbPath, { knownEventKeys }); } catch { store = null; }
        }
        if (!store) {
          // No cached path (or its load failed): resolve via match. loadCursorStore is itself
          // size:mtime-cached, so the enumeration is cheap for idle stores.
          store = cursorStore.loadCursorConversationForSession({
            cwd, createdAt: s.created_at, updatedAt: s.updated_at, agentSessionIds, cursorHome,
          });
          if (store && store.storeDbPath) {
            storeDbPath = store.storeDbPath;
            // Persist the resolved path ONLY on a confident (agentId) match — cwd+time alone is
            // a heuristic that could pin the wrong store.
            if (store.agentId && agentSessionIds.includes(store.agentId)) {
              _cursorResolvedStorePaths.set(ctmId, storeDbPath);
            }
          }
        }
        if (!store || (!store.messages?.length && !store.snapshotEventKeys?.length)) continue;

        const sig = storeDbPath ? cursorStore.statSignature(storeDbPath) : '';
        if (sourceCursorMatches(db, sourceId, 'cursor', sig, _committedSourceHwm(durableSource).fingerprint)) { skipped += 1; continue; }

        const sourceMessages = Array.isArray(store.messages) ? store.messages : [];
        await commitProviderSnapshot(db, {
          sourceId,
          provider: 'cursor',
          adapterKind: 'database-snapshot',
          canonicalSessionId: ctmId,
          logicalSessionKey: store.agentId || ctmId,
          lineageGroup: sourceId,
          parserVersion: CURSOR_IMPORT_PARSER_VERSION,
          messages: sourceMessages,
          snapshotEventKeys: store.snapshotEventKeys,
          observedHwm: { fingerprint: sig || '' },
          snapshotComplete: true,
          replaceUnownedProjection: true,
          deletionProof: 'complete-snapshot',
          memberId: 'store',
          locator: storeDbPath,
          memberProgress: [{
            memberId: 'store', locator: storeDbPath, role: 'store', fingerprint: sig || '',
            committedHwm: { fingerprint: sig || '' },
          }],
          reason: 'cursor-database-snapshot',
        });
        const projectedMessages = db.getSessionMessagesArray(ctmId);
        const fields = cursorStore.cursorStoreToConversationFields({ ...store, messages: projectedMessages });
        const { messages: _projected, ...metadataFields } = fields;
        await db.projectSessionMetadata({
          session_id: ctmId,
          ...metadataFields,
          title: '',
          git_branch: '',
          file_size: 0, // cursor has no single jsonl footprint; freshness is gated by `sig`
          session_created_at: fields.session_created_at || s.created_at || '',
          hostname: '',
          import_parser_version: CURSOR_IMPORT_PARSER_VERSION,
          rename_name: '',
          ...metadataPatchFromMessages(projectedMessages, {
            provider: metadataFields.model_provider,
            modelId: metadataFields.model_id,
          }),
        });
        imported += 1;
        await new Promise((resolve) => setImmediate(resolve));
      } catch (e) {
        failed += 1;
        console.error(`[cursor-import] ${String(s.id).slice(0, 8)}: ${e.message}`);
      }
    }
    if (imported || failed) {
      console.log(`[cursor-import] imported ${imported}, skipped ${skipped}, failed ${failed} (scanned ${scanned}/${total})`);
    }
    const nextOffset = normalizedOffset + sessions.length;
    return { imported, scanned, skipped, failed, total, nextOffset, hasMore: nextOffset < total };
  } catch (e) {
    console.error('[cursor-import] Top-level error:', e.message);
    return { imported, scanned, skipped, failed, total, error: e.message };
  }
}

const OPENCODE_IMPORT_PARSER_VERSION = 1; // bump to force a full opencode re-import on shape change
// Resolve which OpenCode session (ses_…) belongs to a CTM session. OpenCode never surfaces its id
// to CTM, so: (1) prefer an already-pinned agent_sessions link (confident exact id), else (2) match
// opencode.db `session.directory` to the CTM cwd, nearest time_created ≥ created_at, and PIN that id
// into agent_sessions so every later import is an exact-id read. Mirrors cursor's cwd+time fallback.
function _resolveOpencodeSessionId(opencodeStore, dbPath, cwd, createdAt, agentSessionIds) {
  for (const id of agentSessionIds) {
    if (String(id || '').startsWith('ses_')) return { sessionId: id, pinned: true };
  }
  const candidates = opencodeStore.listOpencodeSessionsForCwd(dbPath, cwd);
  if (!candidates.length) return null;
  const targetMs = Date.parse(createdAt) || 0;
  let best = candidates[0]; // newest-first; default to most recent
  if (targetMs) {
    const atOrAfter = candidates
      .filter(c => Number(c.time_created) >= targetMs - 60000)
      .sort((a, b) => Number(a.time_created) - Number(b.time_created));
    if (atOrAfter.length) best = atOrAfter[0];
  }
  return { sessionId: String(best.id), pinned: false };
}

// Eagerly pin the OpenCode session id (ses_…) for ONE CTM session, synchronously, at restore/resume
// time. The full conversation sweep (runOpencodeConversationImport) runs async and may not have pinned
// the id yet when a tab is restored — without a pinned ses_ row, restart-restore has nothing to resume
// (orderedAgentRows requires a non-empty agent_session_id) and would relaunch the fresh `opencode` splash.
// This factors out the importer's resolve+pin step (no message import) so the agent_sessions link exists
// before selectRestoreAgentSession runs. Best-effort: any failure (db missing/locked) falls through and
// resume degrades to `opencode --continue`. Returns { sessionId, pinned } or null when nothing resolves.
function ensureOpencodeSessionPinned(ctmSessionId, { opencodeHome } = {}) {
  const ctmId = String(ctmSessionId || '').trim();
  if (!ctmId) return null;
  let opencodeStore;
  try {
    opencodeStore = require('./lib/opencode-conversation-store');
  } catch {
    return null;
  }
  try {
    // ctm_sessions + agent_sessions are core tables — flip-aware handle (post-flip: core.db).
    const coreDb = db.getDomainDb('core');
    const s = coreDb.prepare(
      "SELECT cwd, project_path, created_at FROM ctm_sessions WHERE id = ? AND provider = 'opencode'"
    ).get(ctmId);
    if (!s) return null;
    const cwd = String(s.cwd || s.project_path || '').trim();
    if (!cwd) return null;
    const agentRows = coreDb.prepare(
      "SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id IS NOT NULL AND agent_session_id != ''"
    ).all(ctmId);
    const agentSessionIds = agentRows.map(r => String(r.agent_session_id)).filter(Boolean);

    const dbPath = opencodeStore.OPENCODE_DB_PATH(opencodeHome);
    const resolved = _resolveOpencodeSessionId(opencodeStore, dbPath, cwd, s.created_at, agentSessionIds);
    if (!resolved) return null;
    if (resolved.pinned) return resolved; // a ses_… is already linked; nothing to do
    try {
      const store = opencodeStore.loadOpencodeSession(dbPath, resolved.sessionId);
      void db.upsertAgentSessionIdentity(resolved.sessionId, {
        ctmSessionId: ctmId,
        provider: 'opencode',
        projectPath: (store && store.directory) || cwd,
        model: (store && store.model_id) || '',
      }).catch(() => {});
    } catch { /* link is best-effort; cwd+time still resolves on the next pass */ }
    return resolved;
  } catch {
    return null;
  }
}

// Import OpenCode conversations into canonical rows. OpenCode keeps every session in one
// SQLite DB (~/.local/share/opencode/opencode.db) rather than per-session JSONL, so — like cursor —
// it uses this dedicated DB-reader path, not the file-stat importer. Runs on the db-owner worker.
async function runOpencodeConversationImport({
  opencodeHome,
  offset = 0,
  limit = Number.POSITIVE_INFINITY,
  deferAgentWebEvents = !isMainThread,
} = {}) {
  let imported = 0, scanned = 0, skipped = 0, failed = 0, total = 0;
  const agentWebEvents = [];
  let opencodeStore;
  try {
    opencodeStore = require('./lib/opencode-conversation-store');
  } catch (e) {
    return { imported, scanned, skipped, failed, total, agentWebEvents, error: `opencode store unavailable: ${e.message}` };
  }
  const dbPath = opencodeStore.OPENCODE_DB_PATH(opencodeHome);
  const dbSig = opencodeStore.statSignature(dbPath);
  const normalizedOffset = Math.max(0, Number(offset) || 0);
  const normalizedLimit = Number.isFinite(Number(limit)) ? Math.max(1, Number(limit) || 1) : Number.POSITIVE_INFINITY;
  try {
    const allSessions = db.getDomainDb('core').prepare( // ctm_sessions is core
      "SELECT id, cwd, project_path, created_at, updated_at FROM ctm_sessions WHERE provider = 'opencode' ORDER BY id"
    ).all();
    total = allSessions.length;
    const sessions = allSessions.slice(normalizedOffset, normalizedOffset + normalizedLimit);
    for (const s of sessions) {
      try {
        scanned += 1;
        const ctmId = String(s.id);
        const cwd = String(s.cwd || s.project_path || '').trim();
        if (!cwd) continue;
        const agentRows = db.getDomainDb('core').prepare( // agent_sessions is core
          "SELECT agent_session_id FROM agent_sessions WHERE ctm_session_id = ? AND agent_session_id IS NOT NULL AND agent_session_id != ''"
        ).all(ctmId);
        const agentSessionIds = agentRows.map(r => String(r.agent_session_id)).filter(Boolean);

        const resolved = _resolveOpencodeSessionId(opencodeStore, dbPath, cwd, s.created_at, agentSessionIds);
        if (!resolved) continue;
        const ocId = resolved.sessionId;
        const sourceId = `opencode:${ocId}`;
        const durableSource = db.getConversationSource(sourceId);
        // Cheap per-session signature gate — skip when this session is unchanged since last import.
        const sig = opencodeStore.sessionSignature(dbPath, ocId);
        if (sourceCursorMatches(db, sourceId, 'opencode', sig, _committedSourceHwm(durableSource).fingerprint)) { skipped += 1; continue; }

        const store = opencodeStore.loadOpencodeSession(dbPath, ocId);
        if (!store || !Array.isArray(store.messages) || store.messages.length === 0) continue;
        const fields = opencodeStore.opencodeSessionToConversationFields(store);
        const { messages: sourceMessages, ...metadataFields } = fields;
        if (fields.user_msg_count === 0) continue;

        // Pin the resolved id so future imports are confident exact-id reads (user-selected capture).
        if (!resolved.pinned) {
          try {
            await db.upsertAgentSessionIdentity(ocId, {
              ctmSessionId: ctmId, provider: 'opencode', projectPath: store.directory || cwd,
              model: store.model_id || '', firstMessage: fields.first_message || '',
            });
          } catch { /* link is best-effort; cwd+time still resolves next pass */ }
        }

        await commitProviderSnapshot(db, {
          sourceId,
          provider: 'opencode',
          adapterKind: 'database-snapshot',
          canonicalSessionId: ctmId,
          logicalSessionKey: ocId,
          lineageGroup: sourceId,
          parserVersion: OPENCODE_IMPORT_PARSER_VERSION,
          messages: sourceMessages,
          observedHwm: { fingerprint: sig || '', providerSessionId: ocId },
          snapshotComplete: true,
          replaceUnownedProjection: true,
          deletionProof: 'complete-snapshot',
          memberId: 'database',
          locator: dbPath,
          memberProgress: [{
            memberId: 'database', locator: dbPath, role: 'store', fingerprint: dbSig || '',
            committedHwm: { sessionFingerprint: sig || '' },
          }],
          reason: 'opencode-database-snapshot',
        });
        const nativeEvents = agentSessionKernel.canonicalizeProviderRecords(
          'opencode',
          Array.isArray(store.nativeEvents) ? store.nativeEvents : [],
          { sessionId: ctmId, providerSessionId: ocId },
        );
        if (!deferAgentWebEvents) {
          for (const event of nativeEvents) {
            agentSessionKernel.recordCanonicalEvent(db, ctmId, event, {
              adapter: 'opencode',
              agentSessionId: ocId,
            });
          }
        } else if (nativeEvents.length) {
          agentWebEvents.push({
            ctmSessionId: ctmId,
            agentSessionId: ocId,
            adapter: 'opencode',
            events: nativeEvents,
          });
        }
        await db.projectSessionMetadata({
          session_id: ctmId,
          ...metadataFields,
          title: store.title || '',
          git_branch: '',
          file_size: 0, // opencode has no single jsonl footprint; freshness is gated by `sig`
          session_created_at: fields.session_created_at || s.created_at || '',
          hostname: '',
          import_parser_version: OPENCODE_IMPORT_PARSER_VERSION,
          rename_name: '',
          ...metadataPatchFromMessages(sourceMessages, {
            provider: metadataFields.model_provider,
            modelId: metadataFields.model_id,
          }),
        });
        imported += 1;
        await new Promise((resolve) => setImmediate(resolve));
      } catch (e) {
        failed += 1;
        console.error(`[opencode-import] ${String(s.id).slice(0, 8)}: ${e.message}`);
      }
    }
    if (imported || failed) {
      console.log(`[opencode-import] imported ${imported}, skipped ${skipped}, failed ${failed} (scanned ${scanned}/${total})`);
    }
    const nextOffset = normalizedOffset + sessions.length;
    const hasMore = nextOffset < total;
    return { imported, scanned, skipped, failed, total, nextOffset, hasMore, agentWebEvents };
  } catch (e) {
    console.error('[opencode-import] Top-level error:', e.message);
    return { imported, scanned, skipped, failed, total, agentWebEvents, error: e.message };
  }
}

async function handleGetConversation(req, res, url) {
  const sessionId = url.pathname.split('/').pop();
  if (!conversationReader) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ deferred: true, retry: true }));
    return;
  }
  try {
    const payload = await conversationReader(sessionId);
    if (payload === null) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
      res.end(JSON.stringify({ deferred: true, retry: true }));
      return;
    }
    if (!Buffer.isBuffer(payload) || payload.length === 0) return jsonResponse(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(payload);
  } catch (error) {
    routeError(res, 'GET /api/conversations/:id', error);
  }
}

// --- Templates ---
async function handleListTemplates(req, res) {
  const { rows } = await _readRequestControl('templates');
  jsonResponse(res, 200, rows);
}

async function handleCreateTemplate(req, res) {
  try {
    const data = await readBody(req);
    const id = await db.createTemplate(data);
    jsonResponse(res, 201, { id, ok: true });
  } catch (e) { promptRouteError(res, e, { status: 400 }); }
}

async function handleGetTemplate(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  const { template: t } = await _readRequestControl('template', { id });
  if (!t) return jsonResponse(res, 404, { error: 'Not found' });
  jsonResponse(res, 200, t);
}

async function handleDeleteTemplate(req, res, url) {
  const id = parseInt(url.pathname.split('/').pop());
  await db.deleteTemplate(id);
  jsonResponse(res, 200, { ok: true });
}

// --- Settings ---
async function handleGetSettings(req, res, url) {
  const key = url.searchParams.get('key');
  const prefix = url.searchParams.get('prefix');
  try {
    const settings = (() => {
      if (key) return { key, value: _getPublishedSetting(key) };
      if (prefix) {
        const rows = _getPublishedSettingsByPrefix(prefix);
        const result = {};
        for (const r of rows) result[r.key] = r.value;
        return result;
      }
      const allKeys = ['db_path', 'images_dir', 'backup_dir', 'default_context_type', 'editor_theme', 'auto_version'];
      const result = {};
      for (const k of allKeys) result[k] = _getPublishedSetting(k);
      return result;
    })();
    jsonResponse(res, 200, settings);
  } catch (e) {
    if (classifySqliteError(e) === 'sqlite_busy') {
      return routeError(res, 'GET /api/settings', e, {
        status: 200,
        payload: key ? { key, value: null, busy: true, degraded: true } : { busy: true, degraded: true },
      });
    }
    routeError(res, 'GET /api/settings', e);
  }
}

// The implementation lives in lib/api/settings-write.js (semantic ownership after a merge composed
// two independent additions to this file on top of the size ceiling). This wrapper passes the CURRENT
// module values on every call, so `setUiPrefsBroadcaster` — wired by server/init/09.js at startup —
// still takes effect on the next request.
function handlePutSettings(req, res) {
  return settingsWrite.handlePutSettings(req, res, {
    db,
    // The pin-order witness reads the PRIOR value through the in-memory control snapshot — the
    // request-safe path (never the request-guarded main DB handle). `_getPublishedSetting` is the same
    // reader the GET handler above uses; in a production main process it resolves the snapshot, so a PUT
    // answered inside a request zone never trips lib/main-db-census.js.
    readPriorSetting: (key) => _getPublishedSetting(key, null),
    readBody,
    withSqliteBusyRetry,
    jsonResponse,
    broadcastUiPrefs: _broadcastUiPrefs,
    reportRouteError,
    classifySqliteError,
    routeError,
  });
}

// Injected by server.js at startup. Kept as a module-level slot rather than
// a circular require so api-prompts can be unit-tested without server.js.
let _broadcastUiPrefs = null;
function setUiPrefsBroadcaster(fn) { _broadcastUiPrefs = fn; }

// --- Global Hotkey (macOS) ---
// The hotkey runs as a real Developer-ID-signed LSUIElement .app bundle (a peer of
// Coding Task Manager.app / Memda.app), NOT a bare executable. RegisterEventHotKey needs a GUI
// app registered with the window server; a bare launchd executable — even with
// setActivationPolicy(.accessory) — never gets that connection, so it registered but never
// received the keypress. Wrapping it in a .app with an Info.plist (LSUIElement + bundle identity)
// is the fix, and it reuses the exact bundle+signing pipeline the node daemons already use.
const HOTKEY_BUNDLE_NAME = 'CTM Screenshot';            // CFBundleName (Activity Monitor display)
const HOTKEY_BUNDLE_ID = 'com.memda.ctm.hotkey';        // CFBundleIdentifier + codesign identifier
let HOTKEY_BUNDLE_DIR; srv.$step(() => { (HOTKEY_BUNDLE_DIR = path.join(os.homedir(), '.memda', 'bundles', 'CTM-Screenshot.app')); }, 'const');
let HOTKEY_BUNDLE_EXEC; srv.$step(() => { (HOTKEY_BUNDLE_EXEC = path.join(HOTKEY_BUNDLE_DIR, 'Contents', 'MacOS', 'ctm-hotkey')); }, 'const');
let HOTKEY_LEGACY_BINARY; srv.$step(() => { (HOTKEY_LEGACY_BINARY = path.join(os.homedir(), '.local', 'bin', 'ctm-hotkey')); }, 'const'); // pre-bundle build; removed on migrate
const HOTKEY_PLIST_NAME = 'com.ctm.hotkey';
let HOTKEY_PLIST; srv.$step(() => { (HOTKEY_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${HOTKEY_PLIST_NAME}.plist`)); }, 'const');
let HOTKEY_SWIFT_SOURCE; srv.$step(() => { (HOTKEY_SWIFT_SOURCE = path.join(__dirname, 'bin', 'ctm-hotkey.swift')); }, 'const');
// Bump when the BUNDLE LAYOUT or build approach changes (not just the swift) to force a rebuild.
const HOTKEY_BUILD_TAG = 'bundle-v1';
// Records sha256(swift source)+tag of what's installed, so a boot-time ensure rebuilds when CTM
// ships new daemon source OR a new bundle layout. Content hash (not mtime) because npm installs and
// git checkouts don't preserve mtimes — the "new source → rebuild" guarantee must not depend on it.
let HOTKEY_BUILD_MARKER; srv.$step(() => { (HOTKEY_BUILD_MARKER = path.join(os.homedir(), '.memda', 'bundles', '.ctm-hotkey.build')); }, 'const');
let SCREEN_AUTH_BINARY; srv.$step(() => { (SCREEN_AUTH_BINARY = path.join(os.homedir(), '.local', 'bin', 'ctm-screen-auth')); }, 'const');
let SCREEN_AUTH_SWIFT_SOURCE; srv.$step(() => { (SCREEN_AUTH_SWIFT_SOURCE = path.join(__dirname, 'bin', 'ctm-screen-auth.swift')); }, 'const');
const SCREEN_AUTH_SIGN_IDENTIFIER = 'com.memda.ctm';
// Interactive region capture (-i): pops the crosshair so the user drags a region (or hits Space for
// a window, or Escape to cancel). This is what users expect from a screenshot hotkey/button — '-x'
// (full-screen) grabbed everything with no choice. A cancelled selection exits 0 with no file; the
// capture handler treats a missing file as a clean cancel (HTTP 400 "Screenshot cancelled"), so the
// old "-i logs as a failure" concern no longer applies.
const SCREEN_CAPTURE_NODE_SCRIPT = "require('child_process').execFileSync('/usr/sbin/screencapture',['-i',process.argv[1]],{stdio:'inherit'})";
let screenshotCaptureFixture; srv.$step(() => { ({ screenshotCaptureFixture } = require('./lib/env-flags')); }, 'const'); // dev/test capture fixture: DESTRUCTURED — a non-accessor member call on the canonical env-flags object would drop this file's accessor reads (tools/stabilization-flag-accessors.js), orphaning CTM_IMPORT_ACTIVE_SLICE.
const SCREEN_CAPTURE_FIXTURE_SCRIPT = "require('fs').copyFile(process.argv[1],process.argv[2],e=>process.exit(e?1:0))";
const SCREEN_AUTH_NODE_SCRIPT = "const cp=require('child_process');const r=cp.spawnSync(process.argv[1],{encoding:'utf8'});if(r.stdout)process.stdout.write(r.stdout);if(r.stderr)process.stderr.write(r.stderr);process.exit(r.status==null?1:r.status);";
// Like SCREEN_AUTH_NODE_SCRIPT but runs the helper in --preflight mode (report grant, NEVER prompt)
// so we can probe several node identities and pick one already granted without popping dialogs.
const SCREEN_AUTH_PREFLIGHT_SCRIPT = "const cp=require('child_process');const r=cp.spawnSync(process.argv[1],['--preflight'],{encoding:'utf8'});process.stdout.write((r.stdout||'').trim());process.exit(r.status==null?1:r.status);";

// macOS code-signing identity helpers (extracted so tools/ensure-stable-node.js can reuse them
// without pulling in this whole server module). SIGN_KEYCHAIN is re-exposed under the old name
// for the screen-auth gate below.
let HOTKEY_SIGN_KEYCHAIN, developerIdIdentityHashAsync, signCtmBinaryPreferDeveloperIdAsync, signLocalCtmBinaryAsync, devIdSignBundleAsync, localCodeSignIdentifierAsync, localCodeSignTeamIdAsync; srv.$step(() => { ({
  SIGN_KEYCHAIN: HOTKEY_SIGN_KEYCHAIN,
  developerIdIdentityHashAsync,
  signCtmBinaryPreferDeveloperIdAsync,
  signLocalCtmBinaryAsync,
  devIdSignBundleAsync,
  localCodeSignIdentifierAsync,
  localCodeSignTeamIdAsync,
} = require('./lib/codesign-identity')); }, 'const');
let promisify; srv.$step(() => { ({ promisify } = require('node:util')); }, 'const');
let execFileAsync; srv.$step(() => { (execFileAsync = promisify(require('node:child_process').execFile)); }, 'const');

async function _pathExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Sign the hotkey .app so it works for EVERY user, regardless of whether they have a Developer ID:
//   1. Developer ID present → Dev-ID-sign the whole bundle (--deep): stable, branded Team Identifier,
//      exactly like Coding Task Manager.app / Memda.app.
//   2. Else, the stable self-signed local cert (most `npx create-memda` installs already have one).
//   3. Else, AD-HOC sign (`codesign --sign -`): a bare unsigned binary will not even execute on
//      Apple Silicon, so this guarantees the bundle runs. The hotkey needs NO TCC permission, so an
//      ad-hoc signature is fully sufficient for it to register and fire.
async function signHotkeyBundle() {
  const dev = await devIdSignBundleAsync(HOTKEY_BUNDLE_DIR, HOTKEY_BUNDLE_ID);
  if (dev.signed) return dev;
  if (await signLocalCtmBinaryAsync(HOTKEY_BUNDLE_DIR, HOTKEY_BUNDLE_ID)) {
    return { signed: true, identity: 'self-signed' };
  }
  try {
    await execFileAsync(
      'codesign', ['--force', '--deep', '--sign', '-', HOTKEY_BUNDLE_DIR],
      { timeout: 120000 },
    );
    return { signed: true, identity: 'ad-hoc' };
  } catch {
    return { signed: false, identity: null };
  }
}

async function handleHotkeyStatus(req, res) {
  // The facts live in lib/hotkey-health.js. `running` is the daemon's
  // real pid (`launchctl print gui/$UID/com.ctm.hotkey` — a READ-ONLY verb), not a substring of
  // `launchctl list`; `registered` and `unreachable` are read from the log lines written AFTER the
  // last "Starting global hotkey daemon" line. Non-darwin hosts answer `unsupported` and spawn
  // nothing at all (no launchctl, no fs read).
  const hh = require('./lib/hotkey-health');
  const serverPort = _hotkeyCtmPort();
  if (process.platform !== 'darwin') {
    return jsonResponse(res, 200, { supported: false, reason: 'macOS only', health: hh.deriveHotkeyHealth({ platform: process.platform, serverPort }) });
  }
  const [binaryExists, plistExists, sourceExists] = await Promise.all([
    _pathExists(HOTKEY_BUNDLE_EXEC),
    _pathExists(HOTKEY_PLIST),
    _pathExists(HOTKEY_SWIFT_SOURCE),
  ]);
  const [pid, daemonPort, log] = await Promise.all([hh.readHotkeyDaemonPid(), hh.readHotkeyPlistPort(HOTKEY_PLIST), hh.readHotkeyLogTail()]);
  const health = hh.deriveHotkeyHealth({
    platform: 'darwin', binaryExists, plistExists, pid, daemonPort, serverPort,
    logSinceStart: log.text, logMtimeMs: log.mtimeMs, serverStartedAtMs: Date.now() - process.uptime() * 1000,
    permissionVerdict: _screenAccessVerdictCache ? 'granted' : null,
  });
  const running = health.detail.pid != null;
  // Confirm the daemon actually registered the system-wide hotkey (no permission involved —
  // RegisterEventHotKey needs none; this just verifies it bound the combo successfully).
  const registered = running && log.text.includes(hh.HOTKEY_LOG.registered);
  jsonResponse(res, 200, {
    supported: true,
    installed: binaryExists && plistExists,
    running,
    registered,
    // Back-compat alias: the hotkey no longer needs a TCC permission, so "registered" is the
    // meaningful signal. Kept so any older client reading `permissionGranted` still works.
    permissionGranted: registered,
    binaryPath: HOTKEY_BUNDLE_EXEC,
    bundlePath: HOTKEY_BUNDLE_DIR,
    sourceExists,
    health,
  });
}

function _hotkeyCtmPort() {
  return process.env.DEV_CTM_PORT || process.env.CTM_PORT || '3456';
}

// Identifies WHAT is installed: the swift source content + the bundle-layout tag. A change in
// either (new source, or a new bundle build approach) flips this and triggers a rebuild.
async function _hotkeyBuildSignature() {
  const source = await fsp.readFile(HOTKEY_SWIFT_SOURCE);
  const src = require('crypto').createHash('sha256').update(source).digest('hex');
  return `${src}:${HOTKEY_BUILD_TAG}`;
}

// The bundle's Info.plist — what turns the bare swift binary into a real GUI app the window server
// recognizes. LSUIElement=true makes it a menu-bar accessory (no Dock icon); the bundle identity +
// NSPrincipalClass are what let RegisterEventHotKey actually receive the global hotkey. Same shape
// as the node-daemon bundles' Info.plist (create-memda.js writeInfoPlist).
async function _writeHotkeyInfoPlist() {
  const infoPlist = path.join(HOTKEY_BUNDLE_DIR, 'Contents', 'Info.plist');
  await fsp.mkdir(path.dirname(infoPlist), { recursive: true });
  await fsp.writeFile(infoPlist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${HOTKEY_BUNDLE_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${HOTKEY_BUNDLE_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${HOTKEY_BUNDLE_ID}</string>
  <key>CFBundleExecutable</key>
  <string>${path.basename(HOTKEY_BUNDLE_EXEC)}</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>LSUIElement</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>11.0</string>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>`);
}
// @a4-epilogue-begin
srv.$provide({
  get importConversationSources() { return importConversationSources; },
  get runCursorConversationImport() { return runCursorConversationImport; },
  get ensureOpencodeSessionPinned() { return ensureOpencodeSessionPinned; },
  get runOpencodeConversationImport() { return runOpencodeConversationImport; },
  get handleGetConversation() { return handleGetConversation; },
  get handleListTemplates() { return handleListTemplates; },
  get handleCreateTemplate() { return handleCreateTemplate; },
  get handleGetTemplate() { return handleGetTemplate; },
  get handleDeleteTemplate() { return handleDeleteTemplate; },
  get handleGetSettings() { return handleGetSettings; }, get handlePutSettings() { return handlePutSettings; },
  get setUiPrefsBroadcaster() { return setUiPrefsBroadcaster; },
  get HOTKEY_BUNDLE_DIR() { return HOTKEY_BUNDLE_DIR; },
  get HOTKEY_BUNDLE_EXEC() { return HOTKEY_BUNDLE_EXEC; },
  get HOTKEY_LEGACY_BINARY() { return HOTKEY_LEGACY_BINARY; },
  get HOTKEY_PLIST_NAME() { return HOTKEY_PLIST_NAME; }, get HOTKEY_PLIST() { return HOTKEY_PLIST; },
  get HOTKEY_SWIFT_SOURCE() { return HOTKEY_SWIFT_SOURCE; },
  get HOTKEY_BUILD_MARKER() { return HOTKEY_BUILD_MARKER; },
  get SCREEN_AUTH_BINARY() { return SCREEN_AUTH_BINARY; },
  get SCREEN_AUTH_SWIFT_SOURCE() { return SCREEN_AUTH_SWIFT_SOURCE; },
  get SCREEN_AUTH_SIGN_IDENTIFIER() { return SCREEN_AUTH_SIGN_IDENTIFIER; },
  get SCREEN_CAPTURE_NODE_SCRIPT() { return SCREEN_CAPTURE_NODE_SCRIPT; },
  get screenshotCaptureFixture() { return screenshotCaptureFixture; },
  get SCREEN_CAPTURE_FIXTURE_SCRIPT() { return SCREEN_CAPTURE_FIXTURE_SCRIPT; },
  get SCREEN_AUTH_NODE_SCRIPT() { return SCREEN_AUTH_NODE_SCRIPT; },
  get SCREEN_AUTH_PREFLIGHT_SCRIPT() { return SCREEN_AUTH_PREFLIGHT_SCRIPT; },
  get HOTKEY_SIGN_KEYCHAIN() { return HOTKEY_SIGN_KEYCHAIN; },
  get developerIdIdentityHashAsync() { return developerIdIdentityHashAsync; },
  get signCtmBinaryPreferDeveloperIdAsync() { return signCtmBinaryPreferDeveloperIdAsync; },
  get localCodeSignIdentifierAsync() { return localCodeSignIdentifierAsync; },
  get localCodeSignTeamIdAsync() { return localCodeSignTeamIdAsync; },
  get execFileAsync() { return execFileAsync; }, get _pathExists() { return _pathExists; },
  get signHotkeyBundle() { return signHotkeyBundle; }, get handleHotkeyStatus() { return handleHotkeyStatus; },
  get _hotkeyCtmPort() { return _hotkeyCtmPort; },
  get _hotkeyBuildSignature() { return _hotkeyBuildSignature; },
  get _writeHotkeyInfoPlist() { return _writeHotkeyInfoPlist; },
}, 'ffffffffffffcccccccccccccccccccccffffff');
}; // @a4-epilogue-end
