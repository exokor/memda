'use strict';
const S = require('../state');
const pparser = require('./01-parser');
const parseJson = require('./02-parse-json');
const scopedRow = require('./03-scoped-row');



/**
 * The published Recent catalog's session rows: the shared projection, then the REAPED one-off pass
 * (A closed attempt's Recent row keeps
 * the same `parentService` stamp the live pass writes), then the annotate pass that carries `program`
 * and `group`.
 *
 * `{db: conn}` keeps db.js out of the worker: every stamp — the group store's member index, the
 * one-off ledger, the program membership map — resolves from THIS read-only handle instead, and a
 * handle that cannot answer (a missing table, a pre-feature snapshot) simply leaves that field off.
 *
 * Its own function, not inlined in _runOp: that dispatcher is already far past its own-line budget
 * (../../tools/file-size-lint.js), and this pass must not grow it.
 */
function _recentCatalogSessions(rowsForCatalog, payload, conn) {
  const mapped = require('../../../lib/recent-catalog-query').mapRecentSessionRows(rowsForCatalog, {
    hostname: payload.hostname,
    liveSessionIds: new Set(payload.liveSessionIds || []),
    machineTags: payload.machineTags,
  });
  require('../../../lib/oneoff/payload').oneoffReapedParentFor(mapped, { db: conn });
  return require('../../../lib/program/payload-program').annotateProgramRows(mapped, { db: conn });
}


/**
 * Opportunity A: the recent-sessions rebuild query (~700ms), run off the main event loop on this
 * worker's read-only connection (same logic as db.getAllSessionsData(), shared
 * lib/all-sessions-query). Returns plain rows.
 *
 * A payload carrying
 * `afterRowid` (a number, 0 included) asks for ONE keyset page instead of the whole catalog, so the
 * reply never has to carry every session; the owner mapping is read only for the first page
 * (afterRowid === 0) and later pages return []. Without `afterRowid` it is today's whole-catalog read.
 *
 * Its own function, not inlined in _runOp: that dispatcher is already far past its own-line budget
 * (../../tools/file-size-lint.js), and the paged branch must not grow it.
 */
function _allSessionsCatalogReply(payload, task = null) {
  const {
    queryAllSessionsDataWithinBudget,
    queryAllSessionsPage,
    queryProviderChildAgentOwnerMappings,
  } = require('../../../lib/all-sessions-query');
  const conn = parseJson._readonlyRoutedDb(payload.dbPath);
  if (typeof payload.afterRowid === 'number') {
    const page = queryAllSessionsPage(conn, {
      afterRowid: payload.afterRowid,
      pageRows: payload.pageRows,
      pageBytes: payload.pageBytes,
    });
    S.observeRecentCatalogBacking(page.rows, { sourceExists: S.sourceExists });
    return {
      rows: page.rows,
      providerChildMappings: payload.afterRowid === 0
        ? queryProviderChildAgentOwnerMappings(conn)
        : [],
      nextAfterRowid: page.nextAfterRowid,
      hasMore: page.hasMore,
      pageBytes: page.pageBytes,
    };
  }
  // Unpaged fallback reads the whole catalog: stream it under min(declared, working-set budget).
  const rows = queryAllSessionsDataWithinBudget(conn, { op: task?.op, declaredBytes: task?.maxOutputBytes, createBound: S.createStreamingByteBound });
  S.observeRecentCatalogBacking(rows, { sourceExists: S.sourceExists });
  return {
    rows,
    providerChildMappings: queryProviderChildAgentOwnerMappings(conn),
  };
}


// Every framed
// transfer below passes the running op's declared output bound as `{ maxBytes, op }`, so
// `_framedJsonBuffer` refuses an over-cap reply WHILE it is built instead of after (05-pump.js
// keeps its post-hoc check as a backstop). `task` is null for a direct/test call, which the framer
// reads as "no bound"; the four `parseOnMain=false` raw-buffer forwards keep their own argument
// list, since nothing is framed on that path. Inlined per call site, not hoisted into a local,
// because this dispatcher is already past its own-line budget (../../tools/file-size-lint.js).
async function _runOp(op, payload = {}, task = null) {
  if (payload && typeof payload.dbPath === 'string' && payload.dbPath) S._manifestDbPath = payload.dbPath;
  parseJson._recycleReadonlyDbIfNeeded();
  scopedRow._assertTaskLive(task);
  if (!S.getReadPoolOp(op)) throw S.getUndeclaredReadPoolOpError(op);
  switch (op) {
    case 'ping': {
      // Test hook: an optional bounded delay lets tests hold a worker busy to
      // exercise pool concurrency/admission control deterministically.
      const sleepMs = Math.min(5000, Math.max(0, Number(payload.sleepMs) || 0));
      let remaining = sleepMs;
      while (remaining > 0) {
        const slice = Math.min(10, remaining);
        await new Promise((r) => setTimeout(r, slice));
        remaining -= slice;
        scopedRow._assertTaskLive(task);
      }
      // Test hook (read-pool-fault-isolation.test.js): a delay with NO internal
      // liveness check, unlike sleepMs above. Most real ops (readSessionOwnership,
      // getSessionIdentitiesCompact, ...) never call _assertTaskLive mid-flight — they
      // just take real wall-clock time and let the pump()-level assert at completion be
      // the only liveness check. rawSleepMs reproduces that shape deterministically so a
      // test can park a deadline in the middle of it.
      // Both hooks below are inert unless CTM_READPOOL_TEST_HOOKS=1. Unlike the FIX
      // flags (which default ON in source per project rule), these are test affordances,
      // so they default OFF: `triggerUncaughtFault` deliberately kills the worker, and
      // that switch must not be reachable on a production instance even though `ping`
      // has no production caller today.
      const _testHooks = S.readPoolEnvironment.CTM_READPOOL_TEST_HOOKS === '1';
      // Default OFF, like _testHooks above -- an allocation this size is a test
      // affordance, never something a production caller may ask for.
      const _testOps = S.boolFlag('CTM_READ_POOL_TEST_OPS', false);
      const rawSleepMs = _testHooks ? Math.min(5000, Math.max(0, Number(payload.rawSleepMs) || 0)) : 0;
      if (rawSleepMs > 0) await new Promise((r) => setTimeout(r, rawSleepMs));
      // Test hook: throw OUTSIDE the awaited task chain entirely — a genuinely
      // uncaught exception, not a rejection _runOp's caller could ever catch — to
      // exercise the process-level backstop below independently of the task-chain fix.
      if (_testHooks && payload.triggerUncaughtFault) {
        setImmediate(() => { throw new Error('test: forced uncaughtException'); });
        await new Promise(() => {}); // this task never resolves; the fault kills the worker instead.
      }
      // An op that allocates and RETAINS `allocMb` MB until it returns, so
      // the heap-delta attribution has a real allocation to attribute (a declared op's own output
      // caps top out well under 50 MB, and a transferred response is neutered before the delta is
      // read). Inert unless CTM_READ_POOL_TEST_OPS=1 -- production must not be able to allocate
      // on demand through `ping`. Retained in a bounded ring (4 buffers) so a long-lived test
      // process cannot grow without limit.
      const allocMb = _testOps ? Math.min(256, Math.max(0, Number(payload.allocMb) || 0)) : 0;
      if (allocMb > 0) {
        const held = Buffer.alloc(allocMb * 1024 * 1024, 1);
        S._perfTestHoldings.push(held);
        if (S._perfTestHoldings.length > 4) S._perfTestHoldings.shift();
      }
      return { pong: true, ts: Number(payload.ts) || 0 };
    }

    case 'statTranscripts': {
      const { statTranscripts } = require('../../../lib/transcript-read-ops');
      return parseJson._transferJson(await statTranscripts(payload, parseJson._readonlyRoutedDb(payload.dbPath), () => scopedRow._assertTaskLive(task)), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'statFiles': {
      // Batch fs.stat off the main thread. apiSessionMessages and the scan jobs
      // sum per-file sizes with synchronous statSync loops on the hot path.
      const paths = Array.isArray(payload.paths) ? payload.paths : [];
      let totalSize = 0;
      const stats = [];
      const cancelCadence = S.createCancelCadence(() => scopedRow._assertTaskLive(task));
      // Deterministic test-only synchronous traversal. Unlike ping.sleepMs this never
      // yields to the worker message loop, so the bulk-process SharedArrayBuffer path
      // is the only way a running task can observe cancellation.
      const testSyncTraversalSteps = S.readPoolEnvironment.CTM_READPOOL_TEST_HOOKS === '1'
        ? Math.min(50_000_000, Math.max(0, Number(payload.testSyncTraversalSteps) || 0))
        : 0;
      if (testSyncTraversalSteps > 0) {
        if (payload.testSyncTraversalStartedPath) {
          S.fs.writeFileSync(payload.testSyncTraversalStartedPath, 'started');
        }
        for (let step = 0; step < testSyncTraversalSteps; step += 1) {
          cancelCadence.observe(1);
        }
        if (payload.testSyncTraversalCompletedPath) {
          S.fs.writeFileSync(payload.testSyncTraversalCompletedPath, 'completed');
        }
      }
      for (let index = 0; index < paths.length; index += 1) {
        const p = paths[index];
        cancelCadence.observe(Buffer.byteLength(String(p || ''), 'utf8'));
        try {
          const st = S.fs.statSync(p);
          totalSize += st.size;
          // birthtimeMs: session-relink filters candidates on creation time (additive —
          // existing consumers only read exists/size/mtimeMs). isDirectory: cwd checks (additive).
          stats.push({ path: p, exists: true, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs || 0, isDirectory: st.isDirectory() });
        } catch {
          stats.push({ path: p, exists: false, size: 0, mtimeMs: 0, birthtimeMs: 0, isDirectory: false });
        }
      }
      return parseJson._transferJson({ stats, totalSize }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'seedRowCursorRegistry': {
      return parseJson._transferJson(parseJson._rowCursorSeedResult(payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'seedScopedRowCursorRegistry': {
      return parseJson._transferJson(scopedRow._scopedRowCursorSeedResult(payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'codexFullTokenScan': {
      const {
        computeSessionTokenUsage,
      } = require('../../../lib/session-token-usage');
      const summary = computeSessionTokenUsage({
        provider: 'codex',
        jsonlPath: payload.jsonlPath,
        model: payload.model || '',
        stat: payload.stat || undefined,
        factsWindow: payload.factsWindow || 0,
        pricingRows: Array.isArray(payload.pricingRows) ? payload.pricingRows : null,
        codexFullScan: true,
        codexThreadId: payload.codexThreadId || null,
      });
      return parseJson._transferJson({ summary }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'computeSessionTokenUsage': {
      // Cold-seed the token summary off the main loop (a cold session's compute is a
      // full-file open+read, and many sessions can request this at once on main). Also used
      // for the bounded incremental append-scan when it exceeds CTM_TOKEN_SCAN_MAIN_MAX. Ships
      // back the internal cache entry ({size, mtimeMs, offset, acc, summary}) so the main
      // thread's `primeCache` can resume incremental scans from this worker's offset instead of
      // rescanning from 0 next time.
      return parseJson._transferJson(require('../../../lib/usage-read-pool-operations').computeSessionTokenUsage(payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'readUsageObservations':
    case 'readUsageAccounting':
    case 'readUsageReporting':
      return parseJson._transferJson(require('../../../lib/usage-read-pool-operations').runUsageReadOperation(
        op, payload, parseJson._readonlyTelemetryDb(payload.dbPath)), true, { maxBytes: task?.maxOutputBytes, op: task?.op });

    // The three ledger read operations. Their bodies live in the pure read
    // module (lib/usage-ledger/read.js#runLedgerReadOperation), so this frozen worker file carries
    // only the transport -- the already-open flip-aware routed readonly CORE handle, plus the
    // readonly usage.db sibling for the two operations that read rows. The source CATALOG needs no
    // ledger at all, so its payload never opens one; a missing ledger stays a normal cold state.
    case 'readUsageLedgerSession':
      return parseJson._transferJson(require('../../../lib/usage-ledger/read').runLedgerReadOperation(op, payload, {
        coreDb: parseJson._readonlyRoutedDb(payload.dbPath), ledgerDb: parseJson._readonlyUsageLedgerDb(payload.dbPath),
        legacyDb: parseJson._readonlyTelemetryDb(payload.dbPath),
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });

    case 'readUsageLedgerPrompt':
    case 'readUsageLedgerCalls':
      return parseJson._transferJson(require('../../../lib/usage-ledger/read').runLedgerReadOperation(op, payload, {
        coreDb: parseJson._readonlyRoutedDb(payload.dbPath), ledgerDb: parseJson._readonlyUsageLedgerDb(payload.dbPath),
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });

    case 'readUsageLedgerSources': {
      return parseJson._transferJson(require('../../../lib/usage-ledger/read').runLedgerReadOperation(op, payload, {
        coreDb: parseJson._readonlyRoutedDb(payload.dbPath), ledgerDb: null,
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case "latestContextTruthBatch":
    case "readRuntimeProjection":
    case "readRuntimeInputEnvelope":
    case "nativeSubagentCodexDescendants":
    case "readNativeSubagentReview":
    case "findRuntimeInputEnvelope":
    case "readPromptSubmissionDiagnostics":
    case "readLaunchMetadata":
    case "readSessionOwnership":
      return S.runRuntimeProjectionOp(op, payload, task, {
        CANONICAL_AGENT_EVENTS_LIMIT: S.CANONICAL_AGENT_EVENTS_LIMIT,
        _assertTaskLive: scopedRow._assertTaskLive,
        _findRuntimeInputEnvelopeProjection: parseJson._findRuntimeInputEnvelopeProjection,
        _framedJsonBuffer: parseJson._framedJsonBuffer,
        _hasTable: S._hasTable,
        _launchMetadataProjection: parseJson._launchMetadataProjection,
        _promptSubmissionDiagnosticsProjection: parseJson._promptSubmissionDiagnosticsProjection,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _runtimeInputEnvelopeProjection: parseJson._runtimeInputEnvelopeProjection,
        _runtimeReadAdapter: parseJson._runtimeReadAdapter,
        _sessionOwnershipProjection: parseJson._sessionOwnershipProjection,
        _taskError: scopedRow._taskError,
        _transferJson: parseJson._transferJson,
        createStreamingByteBound: S.createStreamingByteBound,
      });
    case "findCodexThreadForSession":
    case "readHistoryTransitionSnapshot":
    case "verifyHistoryTransitionFork":
    case "readCanonicalAgentEvents":
      return S.runRuntimeHistoryOp(op, payload, task, {
        CANONICAL_AGENT_EVENTS_LIMIT: S.CANONICAL_AGENT_EVENTS_LIMIT,
        _assertTaskLive: scopedRow._assertTaskLive,
        _findRuntimeInputEnvelopeProjection: parseJson._findRuntimeInputEnvelopeProjection,
        _framedJsonBuffer: parseJson._framedJsonBuffer,
        _hasTable: S._hasTable,
        _launchMetadataProjection: parseJson._launchMetadataProjection,
        _promptSubmissionDiagnosticsProjection: parseJson._promptSubmissionDiagnosticsProjection,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _runtimeInputEnvelopeProjection: parseJson._runtimeInputEnvelopeProjection,
        _runtimeReadAdapter: parseJson._runtimeReadAdapter,
        _sessionOwnershipProjection: parseJson._sessionOwnershipProjection,
        _taskError: scopedRow._taskError,
        _transferJson: parseJson._transferJson,
        createStreamingByteBound: S.createStreamingByteBound,
      });

    case 'getHostedRuntimeStorageContext': {
      const db = parseJson._readonlyRoutedDb(payload.dbPath);
      const hostedRead = require('../../../lib/hosted-sync-read');
      const { listStateClasses } = require('@memda/shared/state-classes');
      return parseJson._transferJson({
        workspaceBindings: hostedRead.readHostedWorkspaceBindings(db, payload.instanceId),
        syncSchema: hostedRead.readHostedSyncSchemaStatus(db, {
          identity: payload.identity,
          stateClasses: listStateClasses(),
        }),
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    // Split out of getHostedRuntimeStorageContext (see server.js
    // _refreshConversationProjectionDiagSnapshot): this is multi-second batch-shaped
    // SQL over the full session_message_rows/manifest tables, not a cheap status read.
    case 'readConversationProjectionDiagnostics': {
      const db = parseJson._readonlyDb(payload.dbPath);
      return parseJson._transferJson(
        require('../../../lib/conversation-projection-diagnostics').readConversationProjectionDiagnostics(db)
      , true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case "readMemdaProjectionManifestHealth":
      return S.runRuntimeHistoryOp(op, payload, task, {
        CANONICAL_AGENT_EVENTS_LIMIT: S.CANONICAL_AGENT_EVENTS_LIMIT,
        _assertTaskLive: scopedRow._assertTaskLive,
        _findRuntimeInputEnvelopeProjection: parseJson._findRuntimeInputEnvelopeProjection,
        _framedJsonBuffer: parseJson._framedJsonBuffer,
        _hasTable: S._hasTable,
        _launchMetadataProjection: parseJson._launchMetadataProjection,
        _promptSubmissionDiagnosticsProjection: parseJson._promptSubmissionDiagnosticsProjection,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _runtimeInputEnvelopeProjection: parseJson._runtimeInputEnvelopeProjection,
        _runtimeReadAdapter: parseJson._runtimeReadAdapter,
        _sessionOwnershipProjection: parseJson._sessionOwnershipProjection,
        _taskError: scopedRow._taskError,
        _transferJson: parseJson._transferJson,
        createStreamingByteBound: S.createStreamingByteBound,
      });
    case 'readRemoteSecuritySummary': {
      const connected = new Set((Array.isArray(payload.connectedDeviceIds)
        ? payload.connectedDeviceIds : []).map(String).filter(Boolean));
      const nowMs = Number(payload.nowMs) || Date.now();
      const rows = parseJson._readonlyDb(payload.dbPath).prepare(
        'SELECT id, revoked_at, expires_at FROM ctm_device_tokens'
      ).all();
      const summary = {
        authorizedDeviceCount: 0,
        connectedDeviceCount: 0,
        revokedDeviceCount: 0,
        expiredDeviceCount: 0,
      };
      for (const row of rows) {
        if (row.revoked_at) {
          summary.revokedDeviceCount++;
        } else if (row.expires_at && Number(row.expires_at) <= nowMs) {
          summary.expiredDeviceCount++;
        } else {
          summary.authorizedDeviceCount++;
          if (connected.has(String(row.id || ''))) summary.connectedDeviceCount++;
        }
      }
      return parseJson._transferJson(summary, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }
    case 'listRemoteSubmissions': {
      // GET /api/remote/submissions runs inside the request zone, where a
      // synchronous main-DB read is forbidden — the endpoint used to answer
      // "Main DB all is forbidden in request zone" for every call, so the phone
      // submission lifecycle was undebuggable from the API. Bounded (≤200 rows,
      // named columns) and routed so a domain-flipped table resolves correctly.
      const store = require('../../../lib/remote-relay-store');
      return parseJson._transferJson(store.listRemoteSubmissionsReadonly(
        parseJson._readonlyRoutedDb(payload.dbPath),
        payload.options || {},
      ), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }
    case 'getRemoteIdempotentResult': {
      // POST /api/remote/messages looks the envelope id up before dispatch; that read
      // used to run synchronously on the main handle inside the request zone and
      // failed every phone action in throw mode. Single keyed row, domain-routed.
      const store = require('../../../lib/remote-relay-store');
      return parseJson._transferJson(store.getIdempotentResult(
        parseJson._readonlyRoutedDb(payload.dbPath),
        payload.messageId,
      ), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }
    case 'getRemoteCommandReceipt': return parseJson._transferJson(require('../../../lib/remote-command-store').getRemoteCommandReceipt(parseJson._readonlyRoutedDb(payload.dbPath), { namespaceHash: payload.namespaceHash, commandId: payload.commandId }), true, { losslessStrings: true, maxBytes: task?.maxOutputBytes, op: task?.op });
    case 'getAcceptedRootJobMetadata': case 'getLatestRootJobDeliveryReceipt': case 'getAcceptedRootJobText': return S.rootJobReadWorker.dispatchRootJobRead(op, parseJson._readonlyRoutedDb(payload.dbPath), payload, parseJson._transferJson, parseJson._transferBuffer);
    case 'hasLegacyRemoteCommandPresence': return parseJson._transferJson(S.remoteCommandQueries.hasLegacyRemoteCommandPresence(parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    case 'getRemoteCommandPublicIdentity': return parseJson._transferJson(S.remoteCommandQueries.getRemoteCommandPublicIdentity(parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { losslessStrings: true, maxBytes: task?.maxOutputBytes, op: task?.op });
    case 'listScopedRemoteSubmissions': return parseJson._transferJson(S.remoteCommandQueries.listScopedRemoteSubmissions(parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { losslessStrings: true, maxBytes: task?.maxOutputBytes, op: task?.op });
    case 'readMobileAuthStore': {
      const authStore = require('../../../lib/mobile-auth-store');
      return {
        value: authStore.readMobileAuthStore(
          parseJson._readonlyDb(payload.dbPath),
          payload.method,
          payload.args,
        ),
      };
    }

    case 'readOwnerAuthStore': {
      const authority = require('../../../lib/owner-auth-authority');
      return require('../../../lib/owner-auth-store').readOwnerAuthStore(
        await parseJson._readonlyOwnerCoreDb(authority.ownerAuthBaseDbPath(payload)),
        payload.method,
        payload.args,
      );
    }

    case 'resolveAgentModels': {
      const results = require('../../../lib/coding-agent-models-read-op').resolveAgentModelsRead(payload);
      return parseJson._transferJson({ results }, false);
    }

    case 'parseSessionFiles': {
      // Phase 2b consumer: read + parse a session's JSONL file set into the
      // combined, chronologically-sorted message list the Conversation tab
      // renders. The heavy fs.readFileSync + JSON.parse (up to 10MB) runs here,
      // not on the main event loop. Returns the exact shape parseSessionFiles()
      // returns on the main thread — parity is by construction (same function).
      const files = Array.isArray(payload.files) ? payload.files : [];
      if (payload.truncate !== undefined) {
        const truncate = payload.truncate;
        if (!truncate || typeof truncate !== 'object' || Array.isArray(truncate)
          || typeof truncate.cutFrom !== 'boolean') {
          throw Object.assign(new TypeError('Invalid transcript truncation preparation'), { code: 'CTM_TRUNCATE_PREPARATION_INVALID' });
        }
        const { prepareTranscriptTruncatePlan } = require('../../../lib/transcript-truncate-plan');
        return parseJson._transferJson(await prepareTranscriptTruncatePlan({
          db: parseJson._readonlyRoutedDb(payload.dbPath),
          files,
          sessionId: truncate.sessionId,
          targetMsgIndex: truncate.targetMsgIndex,
          stableKey: truncate.stableKey,
          cutFrom: truncate.cutFrom,
        }, () => scopedRow._assertTaskLive(task)), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      return parseJson._transferJson(pparser._parser().parseSessionFiles(files, payload.options || {}), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'resolveSessionFiles': {
      const { resolveSessionFiles } = require('../../../lib/session-file-resolver');
      return parseJson._transferJson(await resolveSessionFiles({
        db: parseJson._readonlyRoutedDb(payload.dbPath),
        sessionId: payload.sessionId,
        projectEntry: payload.projectEntry,
        homeDir: payload.homeDir,
        memdaSessionsDir: payload.memdaSessionsDir,
        memdaProjectEntry: payload.memdaProjectEntry,
        knownPaths: payload.knownPaths,
        sessionHint: payload.sessionHint,
        // The pool is the only caller of this case, so resolve Codex rollouts from the
        // prebuilt index (built on demand in this worker) instead of a full readdirSync walk.
        codexIndexOnly: true,
        resolveCodexLink: payload.resolveCodexLink === true,
        liveCtmSessionIds: Array.isArray(payload.liveCtmSessionIds) ? payload.liveCtmSessionIds : [],
        restoreTask: payload.restoreTask,
        restoreAgentType: payload.restoreAgentType,
        claudeConfigDir: payload.claudeConfigDir,
        restoreBakCandidates: payload.restoreBakCandidates,
        listClaudeProjectDirectoryNames: payload.listClaudeProjectDirectoryNames,
        assertLive: () => scopedRow._assertTaskLive(task),
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'resolveHeartbeatTokenPaths': {
      const { resolveHeartbeatTokenPaths } = require('../../../lib/session-file-resolver');
      return parseJson._transferJson(await resolveHeartbeatTokenPaths({
        db: parseJson._readonlyRoutedDb(payload.dbPath),
        sessions: payload.sessions,
        codexIndexOnly: true, // Same pool-side index path as resolveSessionFiles
        homeDir: payload.homeDir,
        memdaSessionsDir: payload.memdaSessionsDir,
        memdaProjectEntry: payload.memdaProjectEntry,
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'getAllSessionsData': {
      return parseJson._transferJson(_allSessionsCatalogReply(payload, task), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'loadCodingJournalOutcomes': {
      const {
        CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS,
        loadCodingJournalOutcomes,
      } = require('../../../lib/session-analysis-memory');
      const requested = [...new Set((payload.sessionIds || []).map(String).filter(Boolean))];
      const outcomes = loadCodingJournalOutcomes(requested, { db: parseJson._readonlyDb(payload.dbPath) });
      return parseJson._transferJson({
        ok: true,
        rows: [...outcomes.values()],
        requestedCount: requested.length,
        truncated: requested.length > CODING_JOURNAL_OUTCOME_MAX_SESSION_IDS,
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'buildSessionAnalysisCandidates': {
      const { buildSessionAnalysisCandidates } = require('../../../lib/session-analysis-candidates');
      const analysisDb = parseJson._readonlyRoutedDb(payload.dbPath);
      const result = await buildSessionAnalysisCandidates({
        generation: payload.generation,
        now: payload.now,
        idleAfterMs: payload.idleAfterMs,
        maxAgeMs: payload.maxAgeMs,
        maxCandidates: payload.maxCandidates,
        activeSessionIds: [...new Set((payload.activeSessionIds || []).map(String).filter(Boolean))],
        analysisDb,
        brainDbPath: payload.brainDbPath,
        desktopSnapshotPath: payload.desktopSnapshotPath,
        desktopProviderDisabled: payload.desktopProviderDisabled === true,
        inventoryArtifactDir: payload.inventoryArtifactDir,
        includeInventory: payload.includeInventory !== false,
        shadow: payload.shadow === true,
        assertLive: () => scopedRow._assertTaskLive(task),
      });
      scopedRow._assertTaskLive(task);
      return parseJson._transferJson(result, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'scanRecentSessions': {
      const { scanRecentSessions } = require('../../../lib/recent-session-scan');
      return parseJson._transferJson(scanRecentSessions({
        homeDir: payload.homeDir,
        limit: payload.limit,
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'buildRecentCatalogVariants': {
      const { buildRecentSessionCatalogVariantBundle } = require('../../../lib/recent-session-catalog-response');
      const input = { ...payload };
      if (payload.dbPath) {
        const conn = parseJson._readonlyRoutedDb(payload.dbPath);
        const rowsForCatalog = require('../../../lib/all-sessions-query').queryAllSessionsDataWithinBudget(conn, { op, createBound: S.createStreamingByteBound });
        S.observeRecentCatalogBacking(rowsForCatalog, { sourceExists: S.sourceExists });
        input.sessions = _recentCatalogSessions(rowsForCatalog, payload, conn);
        const rows = conn.prepare("SELECT key, value FROM settings WHERE key IN ('ui_pinned_sessions', 'last_active_project')").all();
        for (const row of rows) {
          let value = null;
          try { value = JSON.parse(row.value); } catch {}
          if (row.key === 'ui_pinned_sessions' && Array.isArray(value)) input.pinnedIds = value;
          if (row.key === 'last_active_project') input.lastActiveProject = value || null;
        }
      }
      return parseJson._transferBuffer(buildRecentSessionCatalogVariantBundle(input));
    }

    case 'readControlSnapshot': {
      const conn = parseJson._readonlyRoutedDb(payload.dbPath);
      const settings = {};
      if (S._hasTable(conn, 'settings')) {
        for (const row of conn.prepare('SELECT key, value FROM settings').all()) {
          try { settings[row.key] = JSON.parse(row.value); } catch { settings[row.key] = row.value; }
        }
      }
      const permissionRules = S._hasTable(conn, 'permission_rules')
        ? conn.prepare('SELECT * FROM permission_rules ORDER BY tool_name, pattern').all()
        : [];
      const permRules = S._hasTable(conn, 'perm_rules')
        ? conn.prepare('SELECT * FROM perm_rules ORDER BY project, rule').all()
        : [];
      return parseJson._transferJson({ settings, permissionRules, permRules }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'readSessionMessageExclusions': {
      const ids = [...new Set((Array.isArray(payload.ids) ? payload.ids : [])
        .map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 64);
      if (ids.length === 0) return parseJson._transferJson({ rows: [] }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const conn = parseJson._readonlyDb(payload.dbPath);
      // session_message_exclusions is retired (v23 drops it) — guard the read so an
      // already-migrated DB (table absent) never throws "no such table" here.
      if (!S._hasTable(conn, 'session_message_exclusions')) return parseJson._transferJson({ rows: [] }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const placeholders = ids.map(() => '?').join(',');
      const rows = conn.prepare(
        `SELECT ctm_session_id, role, text_hash, timestamp
           FROM session_message_exclusions
          WHERE ctm_session_id IN (${placeholders})`
      ).all(...ids);
      return parseJson._transferJson({ rows: rows.slice(0, 256) }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    // Off-main and bounded startup_tasks scan for the
    // 'persist-agent-session-id' scheduler job. startup_tasks is a core-domain table
    // (see lib/db-domains.js) in the core SQLite file — _readonlyRoutedDb routes
    // both the PRAGMA table_info probe and the SELECT to the correct (possibly flipped)
    // handle. Only the columns the job actually reads are projected, and legacy
    // agent_project_dir/claude_project_dir columns are included only when present so this
    // never throws "no such column" against a schema that never had them (see db.js's
    // "startup_tasks no longer gets provider identity columns" comment).
    case 'startupTasksScan': {
      const d = parseJson._readonlyRoutedDb(payload.dbPath);
      if (!S._hasTable(d, 'startup_tasks')) {
        return parseJson._transferJson({ rows: [], cols: [] }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      const cols = d.prepare('PRAGMA table_info(startup_tasks)').all().map((c) => c.name);
      const colSet = new Set(cols);
      const WANTED_COLUMNS = ['ctm_session_id', 'cmd', 'type', 'args', 'cwd', 'agent_project_dir', 'claude_project_dir'];
      const projection = WANTED_COLUMNS.filter((name) => colSet.has(name));
      if (projection.length === 0) return parseJson._transferJson({ rows: [], cols }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const limit = Math.max(1, Math.min(Number(payload.limit) || 200, 200));
      const rows = d.prepare(
        `SELECT ${projection.join(', ')} FROM startup_tasks
          WHERE (cmd LIKE '%claude%' OR cmd LIKE '%codex%' OR cmd LIKE '%gemini%')
          LIMIT ?`
      ).all(limit);
      return parseJson._transferJson({ rows, cols }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'readSessionDiagnostics': {
      const d = parseJson._readonlyRoutedDb(payload.dbPath);
      if (!S._hasTable(d, 'session_diagnostics')) return parseJson._transferJson({ diagnostics: [] }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const sessionId = String(payload.sessionId || '').trim();
      if (!sessionId) return parseJson._transferJson({ diagnostics: [] }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const limit = Math.max(1, Math.min(Number(payload.limit) || 120, 500));
      const rows = d.prepare(`
        SELECT id, session_id, event, details_json, created_at
          FROM session_diagnostics
         WHERE session_id = ?
         ORDER BY id DESC
         LIMIT ?
      `).all(sessionId, limit).reverse();
      const diagnostics = rows.map((row) => {
        let details = {};
        try { details = JSON.parse(row.details_json || '{}') || {}; } catch {}
        return {
          id: row.id,
          session_id: row.session_id,
          event: row.event,
          created_at: row.created_at,
          ...details,
        };
      });
      return parseJson._transferJson({ diagnostics }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    // Backs GET /api/diagnostics/session-diagnostics --
    // optional sessionId/event/hours filters over session_diagnostics, off the main thread.
    // `truncated` tells the caller a stricter filter (narrower hours, an event name, a
    // specific session) would surface rows this response's `limit` cut off.
    case 'listSessionDiagnostics': {
      const d = parseJson._readonlyRoutedDb(payload.dbPath);
      if (!S._hasTable(d, 'session_diagnostics')) return parseJson._transferJson({ rows: [], truncated: false }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const sessionId = payload.sessionId != null ? String(payload.sessionId).trim() : '';
      const event = payload.event != null ? String(payload.event).trim() : '';
      const hours = Math.max(1, Math.min(Number(payload.hours) || 24, 168));
      const limit = Math.max(1, Math.min(Number(payload.limit) || 200, 500));
      // session_diagnostics.created_at is stamped by SQLite's datetime('now') -- 'YYYY-MM-DD HH:MM:SS'
      // (space separator, no zone suffix). A toISOString() cutoff ('...T...Z') sorts AFTER every
      // same-day row of that format, silently dropping the cutoff day; compare in the table's own format.
      const sinceSql = new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
      const clauses = ['created_at >= ?'];
      const params = [sinceSql];
      if (sessionId) { clauses.push('session_id = ?'); params.push(sessionId); }
      if (event) { clauses.push('event = ?'); params.push(event); }
      const fetchLimit = limit + 1;
      const rows = d.prepare(`
        SELECT id, session_id, event, details_json, created_at
          FROM session_diagnostics
         WHERE ${clauses.join(' AND ')}
         ORDER BY id DESC
         LIMIT ?
      `).all(...params, fetchLimit);
      const truncated = rows.length > limit;
      const out = rows.slice(0, limit).reverse().map((row) => {
        let rowPayload = {};
        try { rowPayload = JSON.parse(row.details_json || '{}') || {}; } catch { /* expected: a malformed details_json row is presented with an empty payload, not a thrown request */ }
        return { at: row.created_at, session_id: row.session_id, event: row.event, payload: rowPayload };
      });
      return parseJson._transferJson({ rows: out, truncated }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'readResumeReadyHistory': {
      const d = parseJson._readonlyRoutedDb(payload.dbPath);
      if (!S._hasTable(d, 'session_diagnostics')) return parseJson._transferJson({ history: [] }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const agentType = String(payload.agentType || '').trim().toLowerCase();
      const limit = Math.max(1, Math.min(Number(payload.limit) || 50, 50));
      const since = String(payload.since || '').trim() || new Date(Date.now() - 14 * 86400_000).toISOString();
      const rows = agentType
        ? d.prepare(`
            SELECT details_json, created_at
              FROM session_diagnostics
             WHERE event = 'resume-ready'
               AND created_at >= ?
               AND json_valid(details_json)
               AND LOWER(COALESCE(
                 json_extract(details_json, '$.agentType'),
                 json_extract(details_json, '$.agent_type'),
                 ''
               )) = ?
             ORDER BY id DESC
             LIMIT ?
          `).all(since, agentType, limit)
        : d.prepare(`
            SELECT details_json, created_at
              FROM session_diagnostics
             WHERE event = 'resume-ready' AND created_at >= ?
             ORDER BY id DESC
             LIMIT ?
          `).all(since, limit);
      const history = [];
      for (const row of rows) {
        let details;
        try { details = JSON.parse(row.details_json || '{}') || {}; } catch { continue; }
        const rowAgentType = String(details.agentType || details.agent_type || '').trim().toLowerCase();
        if (agentType && rowAgentType !== agentType) continue;
        const durationMs = Math.max(0, Number(details.durationMs || details.duration_ms) || 0);
        const fileSize = Math.max(0, Number(details.fileSize || details.file_size) || 0);
        if (!durationMs) continue;
        history.push({ agentType: rowAgentType, durationMs, fileSize, at: row.created_at });
        if (history.length >= limit) break;
      }
      return parseJson._transferJson({ history }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'serializeHeartbeatDelta': {
      const rows = Array.isArray(payload.rows) ? payload.rows.slice(0, 256) : [];
      return parseJson._transferBuffer(Buffer.from(JSON.stringify(payload.metadataOnly
        ? { type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: Number(payload.now) || 0, serverNow: Number(payload.now) || 0 }
        : { type: 'session-activity', sessions: rows, serverNow: Number(payload.now) || 0 }), 'utf8'));
    }

    case 'loadBroadcastPayloadRows': {
      // A live session-list broadcast must never wait on the primary SQLite handle. Read the
      // small cache-warm inputs on this worker's readonly connection and let the main thread
      // publish them into its in-memory session caches after the broadcast has already proceeded.
      const { queryBroadcastPayloadRows } = require('../../../lib/broadcast-payload-query');
      return parseJson._transferJson(queryBroadcastPayloadRows(parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'searchSessionFtsCorpus': {
      // Keystroke search used to execute both message and transcript FTS scans synchronously on
      // main. Keep the existing bounded result sets, but run the SQLite work on a readonly worker.
      const { querySessionSearchFtsCorpus } = require('../../../lib/session-search-query');
      // Charge the op's declared byte bound PER projected conversation row as the
      // corpus accumulates, instead of materializing the full (un-projected) result and
      // only checking its serialized size once _pump() finishes — see readCanonicalAgentEvents
      // above for the same pattern.
      const bound = S.createStreamingByteBound('searchSessionFtsCorpus', task?.maxOutputBytes);
      // Mixed-domain corpus: message/transcript FTS on the base (firehose) handle,
      // session_analyses_fts on telemetry, canonical conversation rows on core.
      return parseJson._transferJson(querySessionSearchFtsCorpus(parseJson._readonlyDb(payload.dbPath), {
        ...payload,
        coreDb: parseJson._readonlyDomainDb(payload.dbPath, 'core'),
        telemetryDb: parseJson._readonlyDomainDb(payload.dbPath, 'telemetry'),
        byteBound: bound,
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'listSessionRowMetadata': {
      // /api/conversations list. With countsFromRows:true this runs the O(all-rows)
      // GROUP BY over session_message_rows (see lib/canonical-conversations-query.js) —
      // a CPU profile of the live primary attributed 55s to it on the main loop. Run it
      // here on the worker's read-only connection so the accurate-count page never
      // freezes typing. Same SQL as db.listSessionRowMetadata (shared lib → parity).
      const { queryCanonicalSessionConversations } = require('../../../lib/canonical-conversations-query');
      const { dbPath, ...opts } = payload || {};
      // agent_sessions/ctm_sessions are CORE; the message-count aggregate is FIREHOSE.
      const base = parseJson._readonlyDb(dbPath);
      const core = parseJson._readonlyDomainDb(dbPath, 'core') || base;
      return parseJson._transferJson({
        rows: queryCanonicalSessionConversations(core, { ...opts, firehoseDb: base }),
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'searchSessionConversations': {
      const { queryCanonicalSessionConversations } = require('../../../lib/canonical-conversations-query');
      const { dbPath, ...opts } = payload || {};
      return parseJson._transferJson({
        // countsFromRows:false — pure CORE relation, no firehose aggregate needed.
        rows: queryCanonicalSessionConversations(
          parseJson._readonlyDomainDb(dbPath, 'core') || parseJson._readonlyDb(dbPath),
          { ...opts, countsFromRows: false },
        ),
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'listPrompts': {
      const { queryPrompts } = require('../../../lib/prompts-query');
      const { dbPath, ...opts } = payload || {};
      return parseJson._transferJson({ rows: queryPrompts(parseJson._readonlyRoutedDb(dbPath), opts) }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'requestControlRead': {
      if (payload.action === 'autocomplete') {
        const { queryPromptAutocomplete } = require('../../../lib/prompt-autocomplete-query');
        return parseJson._transferJson({
          rows: queryPromptAutocomplete(
            parseJson._readonlyRoutedDb(payload.dbPath),
            payload.input?.query,
            payload.input?.limit,
          ),
        }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      if (payload.action === 'skillAutocomplete') {
        const { querySkillAutocomplete } = require('../../../lib/skill-autocomplete-query');
        return parseJson._transferJson({
          rows: querySkillAutocomplete(parseJson._readonlyRoutedDb(payload.dbPath), payload.input),
        }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      if (payload.action === 'skillResolveIntent') {
        const resolver = require('../../../lib/skill-intent-resolver');
        return parseJson._transferJson({
          result: resolver.resolveSkillIntent(payload.input || {}),
        }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      const { queryRequestControl } = require('../../../lib/request-control-query');
      const result = queryRequestControl(
        parseJson._readonlyRoutedDb(payload.dbPath),
        payload.action,
        payload.input,
      );
      if (payload.action === 'desktopForks' && Array.isArray(result.rows)) {
        result.rows = result.rows.filter((row) => row.jsonlPath && S.transcriptSource.statTranscriptSync(row.jsonlPath).exists);
      }
      return parseJson._transferJson(result, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'ghostReaperCandidates': {
      const { queryGhostReaperCandidates } = require('../../../lib/ghost-reaper-query');
      return parseJson._transferJson(queryGhostReaperCandidates(
        parseJson._readonlyRoutedDb(payload.dbPath),
        payload.input || {},
      ), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'buildResumeContext': {
      const { buildResumeContext } = require('../../../lib/resume-from-store');
      return parseJson._transferJson(buildResumeContext(parseJson._readonlyDb(payload.dbPath), {
        ctmSessionId: payload.ctmSessionId,
        budgetTokens: payload.budgetTokens,
        maxOutputBytes: payload.maxOutputBytes,
        coreDb: parseJson._readonlyRoutedDb(payload.dbPath),
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'resolveResumeRung': {
      const { resolveRungWithHandles } = require('../../../lib/resume-rung-probes');
      return parseJson._transferJson(await resolveRungWithHandles({
        ctmSessionId: payload.ctmSessionId,
        agentSessionId: payload.agentSessionId,
        provider: payload.provider,
        jsonlPath: payload.jsonlPath,
      }, {
        baseDb: parseJson._readonlyDb(payload.dbPath),
        coreDb: parseJson._readonlyRoutedDb(payload.dbPath),
        trashRoot: payload.trashRoot,
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'listPromptExecutions': {
      // Move the /api/prompt-executions list query OFF the main event loop. It is
      // `SELECT * FROM prompt_executions ... LIMIT ?` where LIMIT can be up to 10000
      // and each row carries large message_text — a CPU profile of the live primary
      // showed a single .all() blocking ~3.9s on the request path. Same SQL as the
      // main-thread handler (shared lib → parity by construction); the heavy read
      // runs here on this worker's read-only connection.
      const { queryPromptExecutions } = require('../../../lib/prompt-executions-query');
      return parseJson._transferJson({ executions: queryPromptExecutions(parseJson._readonlyRoutedDb(payload.dbPath), payload) }, false);
    }

    case 'listPromptExecutionPairs': {
      const { queryPromptExecutionPairs } = require('../../../lib/prompt-executions-query');
      return parseJson._transferJson(queryPromptExecutionPairs(parseJson._readonlyRoutedDb(payload.dbPath), payload), false);
    }

    case 'listPromptExecutionSessions': {
      const { queryPromptExecutionSessions } = require('../../../lib/prompt-executions-query');
      return parseJson._transferJson(queryPromptExecutionSessions(parseJson._readonlyRoutedDb(payload.dbPath), payload), false);
    }

    case 'promptExecutionStats': {
      const { queryPromptExecutionStats } = require('../../../lib/prompt-execution-stats-query');
      return { stats: queryPromptExecutionStats(parseJson._readonlyRoutedDb(payload.dbPath)) };
    }

    case 'promptDomainStats': {
      const { queryPromptDomainStats } = require('../../../lib/prompt-stats-query');
      return parseJson._transferJson({ stats: queryPromptDomainStats(parseJson._readonlyRoutedDb(payload.dbPath)) }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'promptHarvestStats': {
      const { queryPromptHarvestStats } = require('../../../lib/prompt-stats-query');
      return parseJson._transferJson({ stats: queryPromptHarvestStats(parseJson._readonlyRoutedDb(payload.dbPath)) }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case "loadCursorConversation":
    case "computeUserPromptIndex":
    case "projectSessionMessagesPage":
    case "buildSessionExportResponse":
      return S.runConversationProjectionOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _readSessionImageRefs: parseJson._readSessionImageRefs,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyDomainDb: parseJson._readonlyDomainDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        historyReaderContext: S.historyReaderContext,
      });
    case "buildConversationPageV4":
      return S.runConversationPageOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _readSessionImageRefs: parseJson._readSessionImageRefs,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyDomainDb: parseJson._readonlyDomainDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        historyReaderContext: S.historyReaderContext,
      });
    case 'buildSessionMessagesPageResponseFromRows': {
      // Canonical Conversation page in one worker pass: bounded row read + projection +
      // serialization. Only final HTTP bytes return, so main never decodes the page object
      // and posts the same messages to a second worker operation.
      const conversationV2 = require('../../../lib/conversation-page-v2');
      const d = parseJson._readonlyDb(payload.dbPath);
      let imageManifests = payload.imageManifests || null;
      if (!imageManifests && payload.sessionId && payload.sessionImagesDir) {
        imageManifests = await parseJson._readSessionImageRefs(payload.sessionImagesDir, payload.sessionId, payload.imageOwnerInstanceId || '');
      }
      if (Number(payload.contractVersion) === 3) {
        const startedAt = performance.now();
        const timing = {};
        // The optional third argument is THIS worker's private bootstrap identity, captured once
        // from `workerData` at module init -- never a request field, so a forged payload boot cannot
        // stand in for it.
        const response = require('../../../lib/conversation-page-v3').buildConversationPageV3(d, {
          sessionId: payload.sessionId,
          rowSourceId: payload.rowSourceId,
          mode: payload.mode,
          direction: payload.direction,
          cursor: payload.cursor,
          limit: payload.limit,
          maxSourceRows: payload.maxSourceRows,
          maxBytes: payload.maxBytes,
          exclusionRows: payload.exclusionRows || [],
          filterCodexSynthetic: payload.filterCodexSyntheticBase === true,
          compactConversation: payload.compactConversation === true,
          syncing: payload.syncing === true,
          imageManifests,
          timing,
        }, S.historyReaderContext);
        const serializeStartedAt = performance.now();
        const body = Buffer.from(JSON.stringify(response), 'utf8');
        const serializeMs = Math.max(0, performance.now() - serializeStartedAt);
        const workerMs = Math.max(0, performance.now() - startedAt);
        const records = Array.isArray(response?.records) ? response.records : [];
        const missingRowUuidCount = records.filter(record => (
          !record?.syntheticKind && !String(record?.historyRowUuid || '').trim()
        )).length;
        const summaryKeys = records
          .filter(record => record?.syntheticKind === 'compaction-summary')
          .map(record => String(record.recordKey || ''));
        const proofValid = Number(response?.page?.proofVersion) === 1
          && Number(response?.page?.coveredSourceRowCount || 0)
            + Number(response?.page?.excludedSourceRowCount || 0)
            + Number(response?.page?.residualSourceRowCount || 0)
            === Number(response?.page?.sourceRowCount || 0);
        const metadata = {
          contractVersion: 3,
          status: response?.result?.status || 'error',
          reason: response?.result?.reason || '',
          rangeMetrics: {
            sessionId: payload.rowSourceId || payload.sessionId,
            status: response?.result?.status || 'error',
            contentEpoch: response?.timeline?.contentEpoch,
            rangeEpoch: response?.timeline?.rangeEpoch,
            sourceRowCount: response?.page?.sourceRowCount,
            visibleRecordCount: response?.page?.visibleRecordCount,
            bytes: body.length,
            latencyMs: workerMs,
            workerMs,
            queryMs: Math.max(0, Number(timing.queryMs) || 0),
            renderMs: Math.max(0, Number(timing.renderMs) || 0) + serializeMs,
            proofValid,
            proofCause: proofValid ? '' : (response?.result?.reason || 'equation'),
            missingRowUuidCount,
            summarySpanCollisionCount: summaryKeys.length - new Set(summaryKeys).size,
            snapshotHwmMismatchCount: response?.rowHwm?.indexSpace === 'global-item-id'
              ? (Number(response?.rowHwm?.maxMessageIndex ?? -1)
                  >= Number(response?.rowHwm?.durableRowCount || 0) - 1 ? 0 : 1)
              : (Number(response?.rowHwm?.durableRowCount || 0)
                  === Number(response?.rowHwm?.maxMessageIndex ?? -1) + 1 ? 0 : 1),
            lowerBound: response?.page?.lowerBound || null,
            upperBound: response?.page?.upperBound || null,
            gapCount: Array.isArray(response?.page?.gaps) ? response.page.gaps.length : 0,
            gaps: Array.isArray(response?.page?.gaps) ? response.page.gaps : [],
          },
        };
        // Only the observation fields the response actually OWNS are copied, so a legacy response
        // keeps today's exact four-key metadata (never an own `undefined`). The serialized body
        // above already carries the same own fields.
        if (Object.hasOwn(response, 'historyViewProof')) metadata.historyViewProof = response.historyViewProof;
        if (Object.hasOwn(response, 'resumeHistoryViewProof')) metadata.resumeHistoryViewProof = response.resumeHistoryViewProof;
        if (Object.hasOwn(response, 'historyViewProofError')) metadata.historyViewProofError = response.historyViewProofError;
        if (Object.hasOwn(response, 'resumeHistoryViewProofError')) metadata.resumeHistoryViewProofError = response.resumeHistoryViewProofError;
        return parseJson._transferBuffer(body, metadata);
      }
      // The optional third argument is THIS worker module's own bootstrap identity, captured once
      // from `workerData` at module init -- never a request field, so a forged payload boot cannot
      // stand in for it.
      const out = conversationV2.runWorkerOp(d, { ...payload, imageManifests }, S.historyReaderContext);
      if (out?.empty) return out;
      return parseJson._transferBuffer(out.body, out.metadata);
    }

    case "getMemdaHistoryWindow":
    case "readConversationImportDiagnostics":
      return S.runConversationPageOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _readSessionImageRefs: parseJson._readSessionImageRefs,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyDomainDb: parseJson._readonlyDomainDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        historyReaderContext: S.historyReaderContext,
      });
    case "renderRolloutHistory":
    case "renderRolloutHistoryWindow":
    case "readTranscriptHistoryWindow":
      return S.runHistoryRenderOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _readSessionImageRefs: parseJson._readSessionImageRefs,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyDomainDb: parseJson._readonlyDomainDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        historyReaderContext: S.historyReaderContext,
      });

    case "parseJsonlTail":
    case "loadAgentSessionsCompact":
    case "parseSessionMetaBatch":
    case "getSessionIdentitiesCompact":
    case "findSessionTextMentions":
      return S.runTranscriptReadOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _hasTable: S._hasTable,
        _isTaskCancelled: scopedRow._isTaskCancelled,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        _usesConversationV2: parseJson._usesConversationV2,
        transcriptSource: S.transcriptSource,
      });

    case 'appVersionSignature': {
      // App-version-watch stat+hash off the main loop. ~40 fs.statSync every 15s + (on any
      // signature change) SHA-256 over server.js (~2MB) + index.html + all public js/css can block
      // the loop for long stretches (mostly off-CPU page faults). Hashes are only computed
      // when the stat signature moved vs payload.prevStatSig. Main keeps the cache/compare/
      // broadcast logic; same shared lib as the main-thread fallback → identical values.
      const { computeAppVersionSignature } = require('../../../lib/app-version-signature');
      return parseJson._transferJson(computeAppVersionSignature(payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'staticAssetEpoch': {
      const { computeStaticTreeIdentity } = require('../../../lib/boot-static-assets');
      return parseJson._transferJson({
        identity: await computeStaticTreeIdentity(payload.root),
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case "restoreInterruptionTail":
    case "parseTranscriptDelta":
    case "loadTranscriptMessagesBounded":
    case "loadMemdaCtmHistory":
    case "readMemdaPendingPermissions":
    case "extractMemdaRuntimeDiagnostics":
    case "loadMemdaTurnContext":
      return S.runTranscriptReadOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _hasTable: S._hasTable,
        _isTaskCancelled: scopedRow._isTaskCancelled,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        _usesConversationV2: parseJson._usesConversationV2,
        transcriptSource: S.transcriptSource,
      });
    case "getSessionMessagesPage":
    case "getSessionMessagesHwm":
    case "getSessionMessageFullContent":
    case "getSessionMessagesArray":
    case "readRuntimeThreadHistory":
    case "getSessionMessagesRecent":
    case "getSessionTimelineSummary":
    case "getCanonicalConversationResponse":
    case "getSessionRowMetadata":
      return S.runTranscriptHistoryOp(op, payload, task, {
        _assertTaskLive: scopedRow._assertTaskLive,
        _hasTable: S._hasTable,
        _isTaskCancelled: scopedRow._isTaskCancelled,
        _readonlyDb: parseJson._readonlyDb,
        _readonlyRoutedDb: parseJson._readonlyRoutedDb,
        _transferBuffer: parseJson._transferBuffer,
        _transferJson: parseJson._transferJson,
        _usesConversationV2: parseJson._usesConversationV2,
        transcriptSource: S.transcriptSource,
      });

    // The title-candidate read, off the main event loop — the query and the row
    // shape live in lib/session-title/candidates.js. Two kinds ('first' / 'drift'), LIMIT 40 (the
    // over-fetch that leaves a full batch after runTitlePass's CTM-internal filter).
    case 'titleCandidates':
      return parseJson._transferJson(require('../../../lib/session-title/candidates').readTitleCandidates(
        parseJson._readonlyRoutedDb(payload.dbPath),
        { nowMs: payload.nowMs, now: payload.now, limit: payload.limit, sessionIds: payload.sessionIds },
      ), true, { maxBytes: task?.maxOutputBytes, op: task?.op });

    case 'backfillAgentTitles': return parseJson._transferJson(S.readAgentTitleBackfillPage(parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op }); // <=64 KiB tail per row

    case 'sessionSearchStatus': {
      const conn = parseJson._readonlyRoutedDb(payload.dbPath);
      let runtimeAvailable = false;
      let embeddingError = null;
      let model = String(payload.model || '');
      try {
        const embeddings = require('@memda/agent/embeddings');
        runtimeAvailable = embeddings.initReadOnly({
          getDb: () => conn,
          getKv: () => null,
          setKv: () => {},
          listModelProviders: () => [],
          getModelProviderWithKey: () => null,
        }) && embeddings.isAvailable();
        model = embeddings.getEmbeddingModel() || model;
      } catch (error) {
        embeddingError = String(error?.message || error);
      }
      const { querySessionSearchStatus } = require('../../../lib/search-status-query');
      return parseJson._transferJson({
        ...querySessionSearchStatus(conn, model),
        runtimeAvailable,
        embeddingError,
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'searchSessionVectors': {
      const conn = parseJson._readonlyRoutedDb(payload.dbPath);
      const query = String(payload.query || '').trim();
      if (!query) return parseJson._transferJson({ rows: [], runtimeAvailable: false, model: null, embeddedSessions: 0 }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      const embeddings = require('@memda/agent/embeddings');
      const adapter = {
        getDb: () => conn,
        getKv: () => null,
        setKv: () => {},
        listModelProviders: () => [],
        getModelProviderWithKey: () => null,
      };
      const runtimeAvailable = embeddings.initReadOnly(adapter) && embeddings.isAvailable();
      const model = embeddings.getEmbeddingModel();
      const { querySessionSearchStatus } = require('../../../lib/search-status-query');
      const status = querySessionSearchStatus(conn, model);
      if (!runtimeAvailable || !model || status.embeddedSessions <= 0) {
        return parseJson._transferJson({ rows: [], runtimeAvailable, model, embeddedSessions: status.embeddedSessions }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      const queryEmbedding = await embeddings.computeEmbedding(query);
      scopedRow._assertTaskLive(task);
      if (!queryEmbedding) {
        return parseJson._transferJson({
          rows: [], runtimeAvailable, model, embeddedSessions: status.embeddedSessions,
          error: 'embedding provider returned no query vector',
        }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      const rows = embeddings.searchSimilarEntities(
        queryEmbedding,
        Math.max(1, Math.min(100, Number(payload.limit) || 50)),
        'session_analysis',
      );
      return parseJson._transferJson({ rows, runtimeAvailable, model, embeddedSessions: status.embeddedSessions }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'sessionIntegrityDetect': {
      // Run session-integrity's READ-ONLY detection (the full-corpus mismatch scan +
      // relink audit) OFF the db-owner worker. On a cold cloud-synced checkout this scan is
      // slow; run on the single serial db-owner worker it MONOPOLIZES it, starving
      // interactive writes onto the main thread where they stall on that I/O — a
      // steady-state freeze. detectMismatches and auditRelink are both
      // read-only, so they run safely on this worker's read-only connection. Only the
      // rare recovery WRITES stay on the db-owner worker (applied by main when issues
      // exist). Mirrors the read-only portions of session-integrity.runIntegrityCheck.
      const roDb = parseJson._readonlyRoutedDb(payload.dbPath);
      const integ = require('../../../session-integrity');
      const { getAllSessionFiles } = require('../../../session-utils');
      const issues = integ.detectMismatches(roDb, getAllSessionFiles, await require('../../../lib/session-integrity-desktop-inventory').prepareDesktopInventory(payload));
      let crossLinks = [];
      let relinkAudit = { tabs: [], summary: {} };
      try {
        const { auditRelink } = require('../../../lib/relink-audit');
        const audit = auditRelink({ db: roDb });
        const crossLinkTabs = (audit.tabs || []).filter((t) => t.verdict === 'cross_linked');
        relinkAudit = { tabs: crossLinkTabs, summary: audit.summary || {} };
        crossLinks = crossLinkTabs
          .map((t) => ({
            ctm_session_id: t.ctm_session_id,
            label: t.label,
            startup_target: t.startup_agent_id,
            reason: t.details?.reason || 'cross_linked',
            suggested_fix: t.details?.suggested_fix || null,
          }));
      } catch (e) {
        // Relink audit is best-effort; detection issues are still returned.
      }
      return parseJson._transferJson({ issues, crossLinks, relinkAudit }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'auditRelink': {
      // Run the relink audit (full agent_sessions scan + a
      // per-agent cold-JSONL header/first-message read) OFF the main event loop. It runs
      // synchronously at the TOP of restore (repairSafeRelinkSwaps) where, on a cold cloud-synced
      // checkout, the N×M fs reads froze the loop for seconds. auditRelink is fully read-only,
      // so it runs on this worker's read-only connection; rare repair writes are separately
      // bounded on the DB-owner worker. Returns the full audit.
      const { auditRelink } = require('../../../lib/relink-audit');
      return parseJson._transferJson(auditRelink({ db: parseJson._readonlyRoutedDb(payload.dbPath) }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'readScrollbackArchive': {
      // Read bounded archive blocks off the main loop; legacy conversion streams rather than
      // materializing a whole gzip shard. The store enforces maxOutputBytes before retaining
      // rows, and cancellation reaches conversion and reads. Metadata probes skip row loading
      // when the derived index is valid. Transfer only the admitted result to the parent.
      const archive = pparser._scrollbackArchive();
      if (payload.metadataOnly === true) {
        const bounds = await archive.bounds(payload.sessionId, { metadataOnly: true });
        return parseJson._transferJson({ rows: [], firstRow: null, lastRow: null, complete: true,
          gaps: [], archiveBounds: bounds, metadataOnly: true }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      }
      const assertLive = () => { scopedRow._assertTaskLive(task); return false; };
      const [result, bounds] = await Promise.all([
        archive.read(payload.sessionId, {
          fromRow: payload.fromRow,
          count: payload.count,
          maxBytes: task?.maxOutputBytes,
          maxReadBytes: payload.maxReadBytes,
          maxRecordBytes: payload.maxRecordBytes,
          chunkBytes: payload.chunkBytes,
          shouldCancel: assertLive,
        }),
        archive.bounds(payload.sessionId, { metadataOnly: true }),
      ]);
      return parseJson._transferJson({
        rows: result.rows,
        firstRow: result.firstRow,
        lastRow: result.lastRow,
        complete: result.complete,
        gaps: result.gaps,
        archiveBounds: bounds,
        bytesRead: result.bytesRead,
        bytesReturned: result.bytesReturned,
        metadataOnly: false,
      }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'ctmSessionMemorySearch':
    case 'ctmSessionMemoryContext':
    case 'ctmSessionMemoryHealth':
    case 'ctmSessionMemoryContextPack': {
      // Run the Memda session-memory reads OFF the main event loop. These power the
      // /api/ctm/session-memory/* endpoint that Memda MCP routing (memda_context_hint /
      // lookup_context / context_pack / search_sessions) calls from EVERY active agent
      // session. The work is brutal on the main thread: searchCtmSessions runs an FTS scan
      // PLUS a `content LIKE '%q%'` scan over message rows. A single search can
      // block the CTM main loop for seconds. Same shared memda module as the
      // main-thread fallback → result parity by construction; the worker's read-only WAL
      // connection makes it side-effect-free (better-sqlite3 readonly + fs only).
      const ctx = require('@memda/agent/memory/ctm-session-context');
      const args = (payload && payload.args) || {};
      const conn = parseJson._readonlyRoutedDb(payload.dbPath); // ROUTED: ctm_sessions is domain core (core.db after the flip); base-only gave title/cwd ""
      if (op === 'ctmSessionMemorySearch') return parseJson._transferJson(ctx.searchCtmSessions({ ...args, db: conn }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      if (op === 'ctmSessionMemoryContext') return parseJson._transferJson(ctx.getCtmSessionContext({ ...args, db: conn }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      if (op === 'ctmSessionMemoryHealth') return parseJson._transferJson(ctx.getCtmDbHealth({ ...args, db: conn }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      return parseJson._transferJson(ctx.buildContextPack({ ...args, db: conn }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    // Conversation change feed + prompt-origin provenance reads (see conversation-read-operations.js).
    case 'ctmConversationChanges':
    case 'ctmConversationItems':
    case 'resolvePromptOriginAuthorities':
    case 'resolveSourceBoundAuthority':
      return require('../../conversation-read-operations').runConversationReadOperation(op, payload, {
        readonlyDb: parseJson._readonlyDb, readonlyRoutedDb: parseJson._readonlyRoutedDb, transferJson: parseJson._transferJson,
      });

    // resume-path scrollback-snapshot-store.js read -- readFile+JSON.parse of a
    // (possibly multi-MB) snapshot file off the main thread. Deliberately re-implements the
    // store's own readAsync body rather than requiring the store itself (the store owns a
    // stateful per-instance dir/write-seq and is meant to be a single main-thread singleton;
    // this worker only ever reads an explicit path the caller already resolved via pathFor()).
    case 'readScrollbackSnapshotRecord': {
      const filePath = String(payload.filePath || '');
      if (!filePath) return { record: null };
      try {
        const raw = S.fs.readFileSync(filePath, 'utf8');
        const rec = JSON.parse(raw);
        if (!rec || typeof rec.data !== 'string') return { record: null };
        return parseJson._transferJson({ record: rec }, true, { maxBytes: task?.maxOutputBytes, op: task?.op });
      } catch {
        return { record: null };
      }
    }

    case 'readRuntimeTasks': {
      const { runSessionRuntimeReadPoolOperation } = require('../../../lib/session-runtime/read-pool-operations');
      return parseJson._transferJson(runSessionRuntimeReadPoolOperation(op, parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    case 'readSessionRuntimeAuthorityReadiness': {
      const { runSessionRuntimeReadPoolOperation } = require('../../../lib/session-runtime/read-pool-operations');
      return parseJson._transferJson(runSessionRuntimeReadPoolOperation(op, parseJson._readonlyRoutedDb(payload.dbPath), payload), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    // Off-thread memda-permission-reconcile reads; raw rows, no db.js decoration (see
    // lib/memda-permission-reconcile-query.js).
    case 'memdaPermissionReconcileRead': {
      return parseJson._transferJson(S.runMemdaPermissionReconcileRead(payload, { readonlyDb: parseJson._readonlyDb, readonlyDomainDb: parseJson._readonlyDomainDb }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    }

    // Session-list broadcast fan-out, off-main.
    case 'serializeSessionListPayload':
      return parseJson._transferBuffer(require('../../../lib/session-list-delta').encodeResult(
        require('../../../lib/session-list-delta').buildListPayloads(payload.envelope || payload, payload.base || null)));

    case 'drain':
      return { ok: true, ...scopedRow._status() };

    case 'codexRolloutMetadataBatch': // bounded async prefix; see lib/codex-rollout-metadata-batch-op.js
      return parseJson._transferJson(await require('../../../lib/codex-rollout-metadata-batch-op').runCodexRolloutMetadataBatchAsync(payload, task, S.createCancelCadence, scopedRow._assertTaskLive), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    case 'sessionMetadataBatch': // see lib/session-metadata-read.js
      return parseJson._transferJson(await require('../../../lib/session-metadata-read').readSessionMetadataBatch({
        db: parseJson._readonlyRoutedDb(payload.dbPath),
        liveIds: payload.liveIds,
        coldOffset: payload.coldOffset,
        coldLimit: payload.coldLimit,
        homeDir: payload.homeDir,
        assertLive: scopedRow._assertTaskLive.bind(null, task),
      }), true, { maxBytes: task?.maxOutputBytes, op: task?.op });
    default: // ops added after this file's size freeze live in lib/read-pool-extension-ops.js (it throws for unknown ops)
      return require('../../../lib/read-pool-extension-ops').runExtensionOp(op, payload, { readonlyRoutedDb: parseJson._readonlyRoutedDb, readonlyTelemetryDb: parseJson._readonlyTelemetryDb, transferJson: parseJson._transferJson });
  }
}
exports._runOp = _runOp;
