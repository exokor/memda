const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
// The listener-boundary gzip counters, exposed below as `httpCompression`.
const httpCompression = require('../../lib/http-response-compression');
const handleMemda = require('./04-handle-memda');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const notifyConversation = require('./09-notify-conversation');
const checkpointWal = require('./10-checkpoint-wal');
const scheduleRecent = require('./17-schedule-recent');
const broadcastAnalysis = require('./25-broadcast-analysis');
const imageDelivery = require('./36-image-delivery');
const refreshSession = require('./47-refresh-session');
// The phone socket ledger, exposed below as `phoneSockets`.
const phoneSocketLedger = require('../../lib/phone-socket-ledger');
const crypto = require('crypto');
const RENDER_CHURN_WINDOW_MS = 15000;
const RENDER_CHURN_FLASH_THRESHOLD = 3;
const _LISTENER_START_STEP = 'listener-start';



async function apiDiagnosticsSessionDiagnostics(req, res, url) {
    const sessionParam = url.searchParams.get('session');
    const eventParam = url.searchParams.get('event');
    const traceParam = url.searchParams.get('trace_id');
    const hoursParam = url.searchParams.get('hours');
    const limitParam = url.searchParams.get('limit');
    const hours = hoursParam == null ? 24 : Number(hoursParam);
    if (hoursParam != null && (!Number.isFinite(hours) || hours < 1 || hours > 168)) {
      return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'hours must be a number between 1 and 168' });
    }
    const limit = limitParam == null ? 200 : Number(limitParam);
    if (limitParam != null && (!Number.isFinite(limit) || limit < 1 || limit > 500)) {
      return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'limit must be a number between 1 and 500' });
    }
    const causalTrace = traceParam ? S.diagnosticsApi.causalTraceDiagnosticPayload(traceParam) : null;
    if (causalTrace && !causalTrace.ok) return handleMemda.sendJsonResponse(res, 400, causalTrace);
    try {
      const result = await runCtm._runReadPoolOp('listSessionDiagnostics', {
        dbPath: S.dbModule.getDbPath(),
        sessionId: sessionParam || undefined,
        event: eventParam || undefined,
        hours,
        limit,
      }, { timeoutMs: 5000, telemetryReason: 'session-diagnostics-read' });
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        rows: Array.isArray(result?.rows) ? result.rows : [],
        truncated: !!result?.truncated,
        // Additive, report-only outcome counters for the evidence lane (see _evidenceLaneStats).
        evidenceLane: S._diagBatcher.stats(),
        ...(causalTrace ? { causalTrace } : {}),
      });
    } catch (error) {
      return handleMemda.sendJsonResponse(res, 500, { ok: false, error: error.message });
    }
  }

async function apiDiagnosticsClientHealthRecent(req, res, url) {
    return handleMemda.sendJsonResponse(res, 200, {
      ok: true,
      schemaVersion: 1,
      serverBootId: S._serverBootId,
      incidents: S._recentClientHealthIncidents.slice(-100),
      lifecycleEvents: S._recentClientHealthLifecycleEvents.list(),
    });
  }

async function apiDiagnosticsResumeMetrics(req, res, url) {
    const sinceMs = Math.min(
      7 * 24 * 60 * 60 * 1000,
      Math.max(60_000, Number(url.searchParams.get('sinceMs')) || 24 * 60 * 60 * 1000),
    );
    // Latency gate. There is no durable, cross-session, async read path for
    // session_diagnostics today — the only existing off-main-thread read op
    // (readSessionDiagnostics, ~server.js:19021-19042) is scoped to a single
    // sessionId, and adding a new cross-session read-pool op would mean touching
    // workers/read-pool-worker.js + lib/read-pool-op-registry.js, outside this
    // task's file scope. So this reads the in-memory `_resumePromptLatencyRing`
    // (bounded, last RESUME_PROMPT_LATENCY_RING_LIMIT entries; fed by the
    // recordDiagnostic hook below on every 'resume-transition' -> awaiting_user)
    // instead of a synchronous session_diagnostics table scan — never a main-thread
    // DB read, at the cost of the window being since-last-restart rather than
    // truly durable across restarts.
    const promptLatency = S.summarizePromptLatency(S._resumePromptLatencyRing, { windowMs: sinceMs });
    return handleMemda.sendJsonResponse(res, 200, {
      ok: true,
      ...S._resumeClientMetricRollup.summary({ sinceMs }),
      promptLatency,
      apiSessionPromptsLoad: S._apiSessionPromptsLoadHistogram.summary(),
      resumeSpanTelemetryEnabled: S.RESUME_SPAN_TELEMETRY,
      // adoption{attempted, adopted, revived,
      // p95ReattachMs} -- since-boot in-memory, same trade-off as promptLatency above.
      adoption: S._hostAdoptionMetricsSummary(),
      // The readiness
      // ledger own in-memory state -- trivial to surface, no new store.
      hostHealth: S.hostHealth.snapshot(),
    });
  }

async function apiDiagnosticsTestBlockMain(req, res, url) {
    const diagnosticPort = String(S.serverConfig.DEV_CTM_PORT || '');
    if (S.serverConfig.CTM_TEST_DIAGNOSTICS !== '1'
      || !diagnosticPort
      || diagnosticPort === '3456'
      || diagnosticPort === '3457') {
      return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'not found' });
    }
    const durationMs = Math.max(1, Math.min(10_000, Number(url.searchParams.get('ms')) || 5_000));
    const startedAt = S.performance.now();
    while (S.performance.now() - startedAt < durationMs) { /* isolated diagnostic instance only */ }
    return handleMemda.sendJsonResponse(res, 200, { ok: true, durationMs });
  }

async function apiDiagnosticsTestCodexBurst(req, res, url) {
    const diagnosticPort = String(S.serverConfig.DEV_CTM_PORT || '');
    if (S.serverConfig.CTM_TEST_DIAGNOSTICS !== '1'
      || !diagnosticPort
      || diagnosticPort === '3456'
      || diagnosticPort === '3457') {
      return handleMemda.sendJsonResponse(res, 404, { ok: false, error: 'not found' });
    }
    try {
      const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 3 * 1024 * 1024 });
      const chunks = Array.isArray(body?.chunks)
        ? body.chunks.map(chunk => String(chunk || '')).filter(Boolean)
        : [String(body?.burst || '')].filter(Boolean);
      const diagnostic = S.runIsolatedWp5OutputDiagnostic(chunks);
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        ...diagnostic,
      });
    } catch (error) {
      return handleMemda.sendJsonResponse(res, 400, { ok: false, error: error.message });
    }
  }

async function apiDiagnosticsWriteLock(req, res, url) {
    // Combined write-lock contention stats: main thread (0ms fail-fast) + db-owner
    // worker (5s wait). ?reset=1 snapshots-then-resets both, for windowed sampling.
    try {
      const reset = url.searchParams.get('reset') === '1';
      const main = reset ? S.dbModule.resetWriteLockStats() : S.dbModule.getWriteLockStats();
      let worker = null;
      try {
        worker = await runCtm._runCtmDbWorkerOp('getWriteLockStats', { reset }, { timeoutMs: 5000 });
      } catch (e) {
        worker = { unavailable: true, reason: (e && e.code) || (e && e.message) || 'worker_unavailable' };
      }
      // Opportunity D: append-vs-full-rewrite ratio for session-message extraction. The
      // import runs on the worker, so its counters are the authoritative ones; main
      // covers any direct main-thread replaceSessionMessages calls.
      let extraction = { main: S.dbModule.getMessageExtractionStats ? S.dbModule.getMessageExtractionStats() : null, worker: null };
      try {
        extraction.worker = await runCtm._runCtmDbWorkerOp('getMessageExtractionStats', { reset }, { timeoutMs: 5000 });
      } catch (e) {
        extraction.worker = { unavailable: true, reason: (e && e.code) || (e && e.message) || 'worker_unavailable' };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), main, worker, extraction }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsVersion(req, res, url) {
    try {
      const info = await S._runtimeVersion.ready.catch(() => S._runtimeVersion.get());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...info, generatedAt: Date.now(), devInstance: S.serverConfig.CTM_DEV_INSTANCE === '1' }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message, ...S._runtimeVersion.get() }));
    }
    return;
  }

async function apiDiagnosticsDbOwner(req, res, url) {
    // The db-owner worker's queue is strictly serial, so one never-settling op
    // freezes every durable write while the thread looks idle from outside (a
    // past wedge). Live view of the circuit breaker + the worker's current
    // head op, refreshed via an out-of-band status ping that bypasses the wedged
    // request queue — safe to hit even mid-incident.
    try {
      const client = pdbOwner._getCtmDbWorkerClient();
      const worker = client ? await client.refreshStatus(750) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        generatedAt: Date.now(),
        enabled: S.CTM_DB_OWNER_WORKER_ENABLED,
        available: !!client,
        worker,
        coopJobs: S._coopScheduler ? S._coopScheduler.statusReport() : [],
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsConversationFreshness(req, res, url) {
    try {
      const id = String(url.searchParams.get('id') || url.searchParams.get('session') || '').trim();
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing id' }));
        return;
      }
      const payload = S.conversationFreshnessDiagnostics._conversationFreshnessDiagnostics(id);
      try {
        payload.convergence.worker = await runCtm._runCtmDbWorkerOp(
          'getConversationImportConvergenceStats',
          { sessionId: id },
          { timeoutMs: 5000, bestEffort: true },
        );
      } catch (e) {
        payload.convergence.worker = { unavailable: true, reason: (e && e.code) || (e && e.message) || 'worker_unavailable' };
      }
      payload.protocol = require('../../lib/conversation-read-protocol').conversationProtocolDiagnostics();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

async function apiDiagnosticsConversationImport(req, res, url) {
    const sourceId = String(url.searchParams.get('id') || url.searchParams.get('session') || '').trim();
    const payload = await notifyConversation._readConversationImportDiagnosticsOffThread(sourceId);
    payload.freshnessDebt = pdbOwner._conversationFreshnessDebtSnapshot();
    payload.publication = {
      state: S._conversationUpdateOutboxState,
      ...S._conversationUpdateOutboxHysteresis.snapshot(),
    };
    res.writeHead(payload.unavailable ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
    return;
  }

async function apiCtmCoopJobsStatus(req, res, url) {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        enabled: !!S._coopScheduler,
        jobs: S._coopScheduler ? S._coopScheduler.statusReport() : [],
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiCtmSessionRowsStatus(req, res, url) {
    // Legacy row-index migration completeness. Read-only.
    try {
      const status = S.dbModule.getSessionRowsStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, enabled: S.CTM_SESSION_ROWS_ENABLED, ...status }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiCtmRetireLegacyStores(req, res, url) {
    // De-dup cleanup: drop the fully-retired legacy message stores (session_messages + FTS). Only
    // succeeds when migration is complete; safe (data lives in session_message_rows). Off-thread.
    try {
      const result = await runCtm._runCtmDbWorkerOp('retireLegacyStores', {}, { timeoutMs: 30000, priority: 'low' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiCtmVacuum(req, res, url) {
    // Reclaim disk after retirement (shrinks the file). EXCLUSIVE + heavy (minutes on a large DB;
    // serializes DB access while it runs) — operator-triggered maintenance only. Off-thread.
    try {
      const result = await runCtm._runCtmDbWorkerOp('runVacuum', {}, { timeoutMs: 15 * 60 * 1000, priority: 'low' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsDbCensus(req, res, url) {
    // Move 1: ranked census of every MAIN-THREAD DB op since boot — the complete list of
    // synchronous DB callers (by cumulative + max ms, with a stack for the slow ones), so a
    // single cold boot enumerates the whole backlog instead of surfacing one freeze at a
    // time. Empty unless armed on a /ctm-dev staging instance (CTM_DB_CENSUS=1). Never the primary.
    try {
      let census = null;
      try { census = require('../../lib/main-db-census'); } catch { /* optional */ }
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 100));
      const payload = census && census.isEnabled()
        ? census.getCensus({ limit })
        : { enabled: false, hint: 'Staging-only: run a /ctm-dev instance with CTM_DB_CENSUS=1. Never runs on the primary.' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        generatedAt: Date.now(),
        ...payload,
        requestGuard: census?.getRequestGuard?.() || S._mainDbCensus.getRequestGuard(),
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsMainDbTop(req, res, url) {
    try {
      const limit = Math.max(1, Math.min(256, Number(url.searchParams.get('limit')) || 100));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        generatedAt: Date.now(),
        ...S._mainDbCensus.getTripwireTop({ limit }),
        recent: S._mainDbCensus.getRecentOps({ limit: Math.min(limit, 32) }),
        requestGuard: S._mainDbCensus.getRequestGuard(),
        controlSnapshot: S._controlSnapshot.status(),
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsUploads(req, res, url) {
    try {
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('timelineLimit')) || 50));
      const metrics = S._uploadMetrics.getStatus();
      const canary = S._imageUploadCanary.status();
      const canaryFailing = canary.state === 'failing';
      const degraded = !!metrics.degraded || canaryFailing;
      const degradedReasons = [
        ...(Array.isArray(metrics.degradedReasons) ? metrics.degradedReasons : []),
        ...(canaryFailing ? ['synthetic-canary'] : []),
      ];
      // The upload
      // canary's synthetic session must never leak into operator-facing draft-age/timeline
      // surfaces as if it were real user traffic.
      const rawAgeSummary = S.imageDeliveryReconciler ? S.imageDeliveryReconciler.getAgeSummary() : null;
      // Severity tier for the UI banner -- see lib/upload-diagnostics.js for the
      // exact precedence (real failures > upload-p95 latency > known load-pressure deferral).
      const severity = S.computeUploadSeverity({ canaryFailing, failureCount: metrics.failureCount, degraded, degradedReasons });
      // Upload-degraded episode:
      // One degraded run = one stable
      // episode id, which the UI keys a dismissal on. The metrics episode still wins; it is 0 when
      // the upload metrics themselves are healthy (the canary-only case). The fallback is the
      // canary's outage start (failingSinceMs, set once per outage by lib/image-upload-canary.js),
      // so each outage gets its own id and the key stays stable for the whole outage. 0 only if a
      // failing canary reports no start, which yields episodeKey '' rather than a constant shared
      // by every outage.
      const episodeId = metrics.episodeId > 0 ? metrics.episodeId : (canaryFailing && Number(canary.failingSinceMs) > 0 ? Number(canary.failingSinceMs) : 0);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        generatedAt: Date.now(),
        ...metrics,
        degraded,
        degradedReasons,
        severity,
        episodeId,
        episodeKey: S.uploadEpisodeKey({ episodeId, severity }),
        // The host-stall fact, separate from the latency SLI -- N uploads succeeded
        // after being delayed by a descheduled main loop (severity info, never above it).
        hostStall: {
          samples: metrics.hostStallSamples,
          maxMs: metrics.hostStallMaxMs,
          signal: metrics.hostStallSignal,
        },
        // Expose the media-store's write-behind status verbatim (backlog, lag, lastError,
        // deferredCount, escalated, ...) so a stuck drain is diagnosable instead of silent.
        writeBehind: S._mediaStore ? S._mediaStore.getStatus() : null,
        // main-process threadpool state (report-only; feeds tpOldestMs attribution).
        threadpool: (() => {
          const tp = S._mainThreadpoolMonitor.snapshot();
          return { state: tp.state, oldestPendingMs: tp.oldestPendingMs, requestsPerMin: tp.requestsPerMin };
        })(),
        canary,
        // stage-timeline SLI + age alarms +
        // journalLagMs alert, extending this probe beyond the store-only upload metrics above.
        journalLagAlarm: S._journalLagAlarm.getStatus(),
        imageDraftAges: rawAgeSummary ? S.filterCanaryFromAgeSummary(rawAgeSummary) : null,
        imageTimelineRecent: S.markSyntheticTimeline(S._attachmentTimeline.getRecent(limit)),
        imageTimelineStatus: S._attachmentTimeline.getStatus(),
        // Canary v2 (delivery-path probe) -- last completed cycle's store/delivery verdicts.
        imageDeliveryCanary: S._imageDeliveryCanary.getStatus(),
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

// The ONE live test-held writer gate, or null. A `{ gated: true }` arm creates it and hands it to
// the worker (workers/db-owner-worker/parts/02-run-op.js:112-125, which waits on it with durationMs
// as the safety cap); `{ release: true }` releases it. Test-only, dev-only, and per-process: the
// render harness boots one dev server per spec file. The two render specs need a hold that ends on
// THEIR release instead of on the op's 10 s bulk deadline.
let _dbOwnerTestGate = null;

function _releaseDbOwnerTestGate() {
  const gate = _dbOwnerTestGate;
  if (!gate) return false;
  // Clear the module slot BEFORE notifying: a second release (or an arm racing this one) must see
  // "nothing live" rather than double-notify a gate whose op already committed.
  _dbOwnerTestGate = null;
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  return true;
}

async function apiDiagnosticsTestDbOwnerWedge(req, res, url) {
    if (!S.serverConfig.DEV_CTM_PORT || process.env.CTM_TEST_DB_OWNER_WEDGE !== '1') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    try {
      const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 16 * 1024 });
      if (body.release === true) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ released: _releaseDbOwnerTestGate() }));
        return;
      }
      const durationMs = Math.max(1, Math.min(30_000, Number(body.durationMs) || 30_000));
      // `gated: true` = a test-held hold: it ends when the test releases it, not on a timer, and
      // `durationMs` is only the cap on how long it may stay wedged if the test dies first. One
      // live gate at a time -- arming a second releases the first, so a test that re-arms without
      // releasing can never leave two holds and an ambiguous release.
      const gated = body.gated === true;
      let gate = null;
      if (gated) {
        _releaseDbOwnerTestGate();
        gate = new Int32Array(new SharedArrayBuffer(4));
        _dbOwnerTestGate = gate;
      }
      void runCtm._runCtmDbWorkerOp(
        'testHoldWriteLock',
        gated ? { durationMs, gate } : { durationMs },
        {
          priority: 'low',
          requestClass: 'bulk',
          timeoutMs: durationMs + 5_000,
        },
      ).catch(error => console.warn('[db-owner-test-wedge] failed:', error.message))
        .finally(() => {
          // The op has settled (released, capped, or failed): drop OUR gate so a later release
          // reports `released: false` instead of notifying a gate nobody is waiting on.
          // /* expected: bookkeeping only; a newer hold keeps its own slot (identity check) */
          if (gate && _dbOwnerTestGate === gate) _dbOwnerTestGate = null;
        });
      res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(gated ? { accepted: true, durationMs, gated: true } : { accepted: true, durationMs }));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

async function apiDiagnosticsMainDbBudget(req, res, url) {
    try {
      const reset = url.searchParams.get('reset') === '1';
      const payload = typeof S.dbModule.getMainDbBudget === 'function'
        ? S.dbModule.getMainDbBudget({ reset })
        : { enabled: false, reason: 'db-budget-unavailable' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), ...payload }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsFsCensus(req, res, url) {
    // Companion to db-census: ranked SYNCHRONOUS fs/child_process syscalls by call site — names
    // the blocking I/O that a CPU profile shows only as "idle" (the post-DB-fix boot freeze
    // floor). Empty unless armed on a /ctm-dev staging instance (CTM_FS_CENSUS=1). Never the primary.
    try {
      let census = null;
      try { census = require('../../lib/sync-io-census'); } catch { /* optional */ }
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 60));
      const payload = census && census.isEnabled()
        ? census.getCensus({ limit })
        : { enabled: false, hint: 'Staging-only: run a /ctm-dev instance with CTM_FS_CENSUS=1. Never runs on the primary.' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), ...payload }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsEventLoop(req, res, url) {
    // Phase 5: continuous main-loop budget. Rolling-window blocked-ms attributed by op
    // (the lag detector feeds every block here), with the unknown share + suspected-sleep
    // bucket so a regression surfaces immediately instead of after a user reports lag.
    // ?reset=1 snapshots-then-resets for windowed sampling.
    try {
      const reset = url.searchParams.get('reset') === '1';
      const stats = S._perfTracker.getEventLoopStats({ reset });
      const readPool = S._ctmReadPool && typeof S._ctmReadPool.getStatus === 'function'
        ? S._ctmReadPool.getStatus()
        : null;
      const worktreeWorker = S._ctmWorktreeWorker?.getStatus?.() || null;
      const fileResolverWorker = S._ctmFileResolverWorker?.getStatus?.() || null;
      const dbOwner = S._ctmDbWorker?.getStatus?.() || null;
      const activeHandles = typeof process._getActiveHandles === 'function'
        ? process._getActiveHandles().reduce((out, handle) => {
            const type = handle?.constructor?.name || 'unknown';
            out[type] = (out[type] || 0) + 1;
            return out;
          }, {})
        : {};
      // per-link inbound session-frame counters, read from
      // lib/remote-machine-link's own `listLinks()` (the same lazy require the hub wiring uses —
      // server/init/08.js:51). `sessionFrames` = every `sessions`/`sessions-delta` frame the link
      // received; `emptyDeltaFrames` = the subset that changed nothing. Read-only and additive:
      // null when the module is absent or `listLinks()` threw, so the key is OMITTED (never a bare
      // null) and the response still succeeds. Bounded to 64 links so a pathological link table
      // cannot bloat the body. Kept inline like `catalogWatch` so the function extracts cleanly.
      const peerSessionFrames = (() => {
        try {
          const links = require('../../lib/remote-machine-link').listLinks();
          if (!Array.isArray(links)) return null;
          return links.slice(0, 64).map((l) => ({
            machineId: l && l.machineInstanceId ? String(l.machineInstanceId) : '',
            kind: l && l.kind ? String(l.kind) : '',
            sessionFrames: Number(l && l.sessionFrames) || 0,
            emptyDeltaFrames: Number(l && l.emptyDeltaFrames) || 0,
          }));
        } catch {
          /* expected: the link module is absent or listLinks() threw — omit the key rather than fail
             a diagnostics response whose other sections have nothing to do with peer links. */
          return null;
        }
      })();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        generatedAt: Date.now(),
        ...stats,
        incidents: S._eventLoopIncidents.list().slice(-100),
        workers: { readPool, worktreeWorker, fileResolverWorker, dbOwner },
        // The directory-watch
        // client's live/opened/closed/errors + child pid, so N is observable without a restart.
        // Read-only; a tree or process without the module reports null rather than failing.
        watchClient: (() => {
          try {
            return S._watchWorkerClient.getDefaultWatchClient().stats();
          } catch {
            /* expected: the watch client module is absent or its stats() threw — this endpoint
               reports null rather than failing a diagnostics call whose other sections are
               unrelated to the watch child. */
            return null;
          }
        })(),
        activeHandles,
        wsAdmission: {
          ...S._wsAdmissionCounters,
          byClass: JSON.parse(JSON.stringify(S._wsAdmissionByClass)),
          memdaBySession: Object.fromEntries(S._memdaAdmissionBySession),
          solicitedReplies: { ...S._wsSolicitedReplyCounters },
        },
        // Outbound bytes per class and the top 16 types by bytes, always on.
        // `sinceMs` is the age of the counters (process start); they reset on restart only.
        wsOutbound: wsOutbound._wsOutboundDiagnostics(S._wsOutbound),
        // The standup incremental cache's served-shape counters — how
        // often a phone's `since` produced unchanged / delta / full, and the `since` misses split
        // by whether the ring was full (probably evicted) or not (this boot never served it).
        // `typeof`-guarded like other cross-part reads (e.g. 33-fire-resume.js): a context that has
        // not wired the cache (a test sandbox, or a tree predating it) reports null, not a 500.
        standupIncremental: typeof S._standupIncrementalCache === 'undefined' || !S._standupIncrementalCache
          ? null
          : S._standupIncrementalCache.stats(),
        // The phone socket ledger — lifetime counts by trigger ×
        // transport plus the newest 20 entries. `transport` is CTM's OWN derivation from the
        // socket's ingress provenance; the phone's value in the frame is advisory and never used.
        phoneSockets: { counts: phoneSocketLedger.counts(), recent: phoneSocketLedger.recent(20) },
        // The hub catalog watch's fetch/skip/watch counters -- what the sweep asked
        // the boxes for and what it skipped because their session stream was already current. Read
        // lazily and defensively: the module is newer than this endpoint, so a tree (or a process) that
        // predates it reports `null` rather than failing the whole diagnostics endpoint.
        catalogWatch: (() => {
          try {
            return require('../../lib/remote-machine-catalog-watch').counters();
          } catch {
            /* expected: the module is absent (no lib/remote-machine-catalog-watch.js yet) or its
               counters() threw -- this endpoint reports null rather than failing a diagnostics call
               whose other sections have nothing to do with the catalog. */
            return null;
          }
        })(),
        // listener-boundary gzip counters — {compressed, passthrough, bytesIn, bytesOut,
        // errors}. `bytesOut/bytesIn` is the coding ratio.
        httpCompression: httpCompression.compressionStats(),
        historyReadMisses: { ...S._memdaHistoryReadMissCounters },
        // per-link session-frame counters, read above. Omitted entirely when
        // the link table cannot be read, so no context ever sees a bare `peerSessionFrames: null`.
        ...(peerSessionFrames ? { peerSessionFrames } : {}),
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsRestoreAdmission(req, res, url) {
    try {
      const decision = S._restoreAdmission.canAdmitTierB();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), decision, ...S._restoreAdmission.snapshot() }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsMainWatchdog(req, res, url) {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), ...S._mainWatchdogSnapshot(), intervals: S._perfTracker.listNamedIntervals() /* {name,ms,owner} registry */ }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsWatcher(req, res, url) {
    // Multi-root JSONL watcher state: which directories are under fs.watch (claude project
    // dirs + codex day dirs + memda transcripts dir) and how many files are indexed. Lets ops
    // verify provider-root coverage without log spelunking.
    try {
      const watchedDirs = S._jsonlWatcher ? S._jsonlWatcher.watchedDirsSnapshot() : [];
      const roots = S._jsonlWatcher && typeof S._jsonlWatcher.rootHealthSnapshot === 'function'
        ? S._jsonlWatcher.rootHealthSnapshot()
        : [];
      const knownFiles = S._jsonlWatcher ? S._jsonlWatcher.getKnownFiles().size : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, watchedDirs, knownFiles, roots }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiDiagnosticsRenderChurn(req, res, url) {
    // Per-session reconcile/reflow rate over the rolling window. A reconcile count at or
    // above the flash threshold is the server-side signature of the client "flashing"
    // loop (the client breaks the loop + reflow-heals; this is the independent view).
    try {
      const now = Date.now();
      const cutoff = now - RENDER_CHURN_WINDOW_MS;
      const inWindow = (list) => (list || []).reduce((n, t) => n + (t >= cutoff ? 1 : 0), 0);
      const out = [];
      for (const [id, session] of S.sessions) {
        const churn = session && session._renderChurn;
        if (!churn) continue;
        const reconciles = inWindow(churn.reconciles);
        const reflows = inWindow(churn.reflows);
        if (!reconciles && !reflows) continue;
        out.push({
          id,
          title: session.title || session.label || '',
          reconciles,
          reflows,
          flashing: reconciles >= RENDER_CHURN_FLASH_THRESHOLD,
        });
      }
      out.sort((a, b) => b.reconciles - a.reconciles);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, generatedAt: now, windowMs: RENDER_CHURN_WINDOW_MS,
        flashThreshold: RENDER_CHURN_FLASH_THRESHOLD, sessions: out,
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

// The two counts that separate a DECLARED
// viewer from an IMPLIED one, for /api/diagnostics/session-viewers' session rows.
//   declaredShown = open sockets whose `declaredShownIds` names this id -- exactly what
//                   `sessionIsDeclaredShown` / `_sessionLifecycleView.isActiveTab` (park
//                   protection) reads.
//   impliedOnly   = open sockets that are only an implied viewer: `viewing` has the id,
//                   `declaredShownIds` does not (a keystroke / keyframe-req / terminal-bootstrap
//                   for a session the socket never declared).
function _openViewerSockets() {
  return [...((S.wss && S.wss.clients) || [])].filter(ws => ws && ws.readyState === 1);
}

/** Both counts for one session id, as the two integers the row carries. */
function _viewerCounts(id) {
  let declaredShown = 0;
  let impliedOnly = 0;
  for (const ws of _openViewerSockets()) {
    if (ws.declaredShownIds instanceof Set && ws.declaredShownIds.has(id)) declaredShown += 1;
    else if (ws.viewing instanceof Set && ws.viewing.has(id)) impliedOnly += 1;
  }
  return { declaredShown, impliedOnly };
}

async function apiDiagnosticsSessionViewers(req, res, url) {
    // Width-arbitration view: which clients are viewing each session, their dims,
    // the elected primary (drives the PTY + raw stream), and which viewers are
    // "secondary" (a different width → must be served reflowed snapshots so the
    // raw width-specific stream can't corrupt their scrollback). Only sessions
    // with 2+ distinct viewer widths are interesting (the multi-client case).
    try {
      const now = Date.now();
      const out = [];
      for (const [id, session] of S.sessions) {
        if (!session || !Array.isArray(session.clients)) continue;
        const arb = S._viewerArbitration(session, id);
        const subscribers = session.clients.filter(ws => (
          ws && ws.readyState === 1 && pdbOwner.isSubscribed(ws, id)
        ));
        const runtimeProjection = S.sessionRuntime.registry.projection(id);
        const runtimeViewers = (runtimeProjection?.viewers || []).filter(viewer => viewer.connected);
        const runtimeGeometry = S.sessionGeometryAuthority.publicProjection(id);
        const runtimeBaseline = null;
        const legacyViewerKeys = subscribers.map(ws => (
          `${String(ws.clientId || '')}@${Number(ws.socketGeneration || 0)}`
        )).sort();
        const runtimeViewerKeys = runtimeViewers.map(viewer => viewer.viewerKey).sort();
        if (arb.viewerCount < 1 && subscribers.length < 1) continue;
        const widths = new Set(arb.viewers.map(v => v.cols + 'x' + v.rows));
        const primary = arb.primaryWs ? { cols: arb.primaryCols, rows: arb.primaryRows } : null;
        const secondaries = arb.secondaries.map(s => ({ cols: s.cols, rows: s.rows }));
        const runtimePrimary = runtimeGeometry.viewers
          .find(viewer => viewer.role === 'primary')?.dimensions || null;
        const runtimeSecondaries = runtimeGeometry.viewers
          .filter(viewer => viewer.role !== 'primary')
          .map(viewer => viewer.dimensions);
        const gridKey = grid => grid
          ? `${Math.max(0, Number(grid.cols) || 0)}x${Math.max(0, Number(grid.rows) || 0)}`
          : '';
        out.push({
          id,
          title: session.title || session.label || '',
          subscriberCount: subscribers.length,
          runtimeSubscriberCount: runtimeViewers.length,
          ..._viewerCounts(id), // declaredShown + impliedOnly (see the helper above)
          attachmentMatch: JSON.stringify(legacyViewerKeys) === JSON.stringify(runtimeViewerKeys),
          viewerCount: arb.viewerCount,
          distinctGrids: widths.size,
          ptyCols: session._ptyCols || 0,
          ptyRows: session._ptyRows || 0,
          primary,
          secondaries,
          runtimeGeometryOwner: runtimeGeometry.geometryOwner,
          runtimeViewers: runtimeGeometry.viewers,
          runtimePaint: runtimeViewers.map(viewer => ({
            role: viewer.role,
            visibility: viewer.visibility,
            activationEpoch: Number(viewer.activation?.epoch || 0),
            phase: String(viewer.activation?.phase || 'detached'),
            painted: viewer.activation?.painted === true,
          })),
          runtimeProvider: {
            status: String(runtimeProjection?.session?.provider?.status || 'unknown'),
            processGeneration: Number(
              runtimeProjection?.session?.provider?.processGeneration || 0,
            ),
          },
          runtimeInputOwner: runtimeProjection?.session?.inputOwner ? {
            generation: Number(runtimeProjection.session.inputOwner.generation || 0),
          } : null,
          // Transport-only: the raw admission ladder's own decision, no lease/gate layer —
          // see the admission ladder.
          rawInputAdmission: arb.primaryWs
            ? imageDelivery._serverRawTerminalInputDecision(session, arb.primaryWs)
            : null,
          runtimeLifecycle: {
            deferred: session._restoreDeferred === true,
            restoring: session._restoreStarting === true,
            ptyLive: !!session.ptyProcess,
          },
          runtimeBaseline,
          geometryMatch: arb.viewerCount === runtimeGeometry.viewerCount
            && gridKey(primary) === gridKey(runtimePrimary)
            && JSON.stringify(secondaries.map(gridKey).sort())
              === JSON.stringify(runtimeSecondaries.map(gridKey).sort()),
          multiWidth: widths.size > 1,
        });
      }
      out.sort((a, b) => b.distinctGrids - a.distinctGrids || b.viewerCount - a.viewerCount);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        generatedAt: now,
        attachmentAuthority: S.sessionRuntime.attachmentRegistry.status(),
        geometryAuthority: S.sessionGeometryAuthority.status(),
        baselineAuthority: S.sessionBaselineAuthority.status(),
        paintAuthority: S.sessionRuntime.paint.status(),
        inputAuthority: S.sessionInputAuthority.status(), relay: require('../../lib/relay-diagnostics').relayDiagnostics(), // remote-echo relay counters
        sessions: out,
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

async function apiHooksGet(req, res, url) {
    return refreshSession.apiListHooks(req, res);
  }

async function apiHooksPost(req, res, url) {
    return refreshSession.apiCreateHook(req, res);
  }

async function apiOtelStatus(req, res, url) {
    const status = {};
    for (const a of Object.keys(S.AGENT_PRESETS)) {
      const preset = S.getPreset(a);
      try {
        const hs = S.agentHooksInstaller.hookStatus(a, S.PORT);
        status[a] = {
          installed: hs.state === 'installed' || hs.state === 'terminal',
          state: hs.state, missing: hs.missing, extra: hs.extra,
          ...(hs.error ? { error: hs.error } : {}),
          mode: preset?.liveStatusMode || 'hooks', ...S.buildOtelAgentStatus({ agent: a, hookState: hs.state, port: S.PORT, receiptStats: S.telemetryReceiver.getReceiptStats() }),
        };
      }
      catch (e) { status[a] = { error: e.message }; }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ port: S.PORT, agents: status, dismissed: S._controlSnapshot.getSetting('ui_live_status_prompt_dismissed', []) }));
  }

// The setup prompt's "do not ask again" list lives here, one copy for every browser.
async function apiOtelPromptDismiss(req, res, url) {
    const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(obj)); };
    let body;
    try { body = await handleMemda.readJsonRequestBody(req, { limitBytes: 16 * 1024 }); }
    catch (e) { return reply(400, { ok: false, error: e.message }); }
    if (!body || !Array.isArray(body.agents)) return reply(400, { ok: false, error: 'agents must be an array' });
    const ids = body.agents.filter((id) => typeof id === 'string' && Object.prototype.hasOwnProperty.call(S.AGENT_PRESETS, id));
    const current = S._controlSnapshot.getSetting('ui_live_status_prompt_dismissed', []);
    const next = body.dismissed === false
      ? current.filter((id) => !ids.includes(id))
      : [...current, ...ids.filter((id) => !current.includes(id))];
    await S.dbModule.setSetting('ui_live_status_prompt_dismissed', next);
    return reply(200, { ok: true, dismissed: next });
  }

async function apiOtelPlanInstall(req, res, url) {
    const agent = url.searchParams.get('agent');
    try {
      const plan = S.agentHooksInstaller.planInstall(agent, S.PORT);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, plan: wsOutbound.publicAgentHookPlan(plan) }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

async function apiOtelInstall(req, res, url) {
    const agent = url.searchParams.get('agent');
    try {
      const result = S.agentHooksInstaller.install(agent, S.PORT);
      const status = S.agentHooksInstaller.hookStatus(agent, S.PORT); // Verify what was written
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: status.state === 'installed' || status.state === 'terminal', result, status }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

async function apiOtelUninstall(req, res, url) {
    const agent = url.searchParams.get('agent');
    try {
      const result = S.agentHooksInstaller.uninstall(agent, S.PORT);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, result }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

// pool.load() and the machine-self cache load run ONCE at boot, before routes are served.
// Kicked here (module load, ahead of every listener's 'listening' / _runBootSequence, which is a
// frozen function at its line ceiling) rather than inside the boot sequence. Both are a single
// small file read / one-row SELECT; a failure leaves the member pool-less (verify() fails closed
// to 401) which is the same state as "never paired", never a broken boot.
//
// The two OWNER-BACKED caches below — the hub role and the owner-pinned population assignment —
// read through the DB owner's store bridge, which is not ARMED until _prepareDbOwnerAndArm() has
// selected and started the worker. Before that, db-owner-client.js's `!request` branch falls back
// to the raw local handle, so an early read is an unarmed-fallback read — refused, or answered from
// a stale/unknown snapshot — and nothing in the boot re-reads the cache afterwards. They are
// therefore chained on that SAME idempotent boot promise (the listener boot awaits it too, as
// _bootAndArmListener's first step) instead of being read here. Only a failure of the read ITSELF
// keeps the existing log-and-continue policy — an owner-readiness failure is not swallowed, so
// combined readiness rejects.
// The BOOT half of the durable
// machine-id continuity. Once BOTH owner-routed caches have settled, load the alias mirror from the
// store and heal THIS machine's own old ids from its lineage (`proof: 'self'`), which re-keys any
// current-owner pointer that still names an older id of this box. Best-effort: a fault is reported
// (`console.warn`, like the `fail` helper above) and never fails the boot. On a real heal the two
// in-process caches are re-read so the manifest path stops publishing the dead id immediately.
async function _healIdentityContinuity() {
  const warn = (name) => (error) => console.warn(`[identity-continuity] ${name} failed: ${error?.message || error}`);
  try {
    const continuity = require('../../lib/machine-identity-continuity');
    // The repair lives beside the continuity re-exports in lib/machine-successor.js (it drives
    // the row move through that module's own writer).
    const successor = require('../../lib/machine-successor');
    const db = S.dbModule;
    await continuity.refreshAliasMirror({ db });
    // Undo any re-key that wrote a MALFORMED successor (a member key) BEFORE the lineage
    // heal runs and before any pointer decision, so what follows sees only real ids. Best-effort, like
    // the rest of this heal: a fault is reported and never fails the boot.
    const repair = await successor.repairMalformedSuccessors({ db, log: (line) => console.log(line) });
    if (repair && (repair.repaired > 0 || repair.dropped > 0)) {
      console.log(`[identity-continuity] repaired ${repair.repaired} malformed successor row(s), dropped ${repair.dropped} alias(es)`);
      try { await S.hubRoleStore.load(); } catch (error) { warn('hub-role reload')(error); }
      try { await S.populationConfiguration.load(); } catch (error) { warn('population reload')(error); }
    }
    const selfId = S.hubRoleStore.selfInstanceId();
    const healed = await continuity.healSelfFromLineage({ selfId, db });
    const priorIds = (healed && Array.isArray(healed.healed)) ? healed.healed : [];
    if (priorIds.length > 0) {
      console.log(`[identity-continuity] healed ${priorIds.length} prior id(s) -> ${(healed && healed.selfId) || selfId}`);
      try { await S.hubRoleStore.load(); } catch (error) { warn('hub-role reload')(error); }
      try { await S.populationConfiguration.load(); } catch (error) { warn('population reload')(error); }
    }
    // re-own every stored reference that still
    // names a PROVEN prior id (durable aliases, incl. the ones just healed) onto its live id. Detached:
    // never blocks boot; a fault is reported only.
    require('../../lib/machine-id-reown').reownAliasedReferences({ db, log: (line) => console.log(line) })
      .catch(warn('boot re-own'));
  } catch (error) {
    warn('boot heal')(error);
  }
}

function _loadMachinePoolState() {
  const fail = (name) => (error) => console.warn(`[machine-pool] ${name} load failed: ${error?.message || error}`);
  const poolReady = require('../../lib/machine-pool').getMachinePool().load().catch(fail('pool'));
  const machineSelfReady = S.machineSelfStore.load().catch(fail('machine-self'));
  // The ONE owner-arm promise (`_prepareDbOwnerAndArm` is idempotent) both gated reads wait on —
  // normalised, so a non-promise return can never turn this gate into a silent no-op.
  const ownerReady = Promise.resolve(runCtm._prepareDbOwnerAndArm());
  const hubRoleReady = ownerReady.then(() => S.hubRoleStore.load().catch(fail('hub-role')));
  // The owner-pinned population-assignment cache loads here too, with its
  // promise named EXPLICITLY — the assignment must be loaded before any future population runtime
  // starts, and this load wires no fanout: the promise is simply part of the same boot readiness the
  // pool/machine-self/hub-role loads already are.
  const populationReady = ownerReady.then(() => S.populationConfiguration.load().catch(fail('population')));
  // Tready — the
  // moment the two owner-routed caches that gate the session scope have SETTLED — is logged nowhere
  // today, and nothing in the boot re-reads the cache afterwards. Both facts are fixed here, WITHOUT
  // touching the returned promise or its failure semantics: three marks and one readiness kick,
  // attached to the SAME promises this function already returns.
  //
  // The kick runs the sweep's CATALOG LEG only and is deliberately not awaited: the caller
  // gets exactly the `Promise.all` it got before. All three callbacks are best-effort observers — they
  // never reject, so they cannot change this function's own resolution.
  const mark = (milestone, detail) => { if (S.bootReach) S.bootReach.mark(milestone, detail); };
  ownerReady.then(() => mark('owner-armed'), () => {}); // expected: the owner-arm failure is reported by `fail` and the boot path
  hubRoleReady.then(() => mark('hub-role-loaded'), () => {}); // expected: ditto — a failed load is still a settled load
  populationReady.then(() => mark('population-loaded'), () => {});
  Promise.allSettled([hubRoleReady, populationReady]).then(() => {
    let coordinator = false;
    try { coordinator = S.populationRuntime.snapshot().coordinator === true; } catch { coordinator = false; /* expected: an unreadable runtime is not a coordinator */ }
    mark('caches-loaded', `coordinator=${coordinator}`);
    if (S.bootReach) S.bootReach.kick('caches-loaded');
  }, () => { /* expected: allSettled never rejects — belt and braces for an injected thenable */ });
  // The boot heal rides the SAME settled pair as a detached, never-awaited step — it
  // observes the caches and logs, and can never change the `Promise.all` this function returns.
  // The malformed-successor repair renames a POOL member back (lib/machine-pool.js renameMember is a
  // no-op on a not-yet-loaded pool), so the heal also waits for the pool load to settle.
  Promise.allSettled([hubRoleReady, populationReady, poolReady]).then(
    () => _healIdentityContinuity(),
    () => { /* expected: allSettled never rejects — belt and braces for an injected thenable */ },
  );
  return Promise.all([
    poolReady,
    machineSelfReady,
    hubRoleReady,
    populationReady,
  ]);
}
async function _bootAndArmListener() {
  await runCtm._prepareDbOwnerAndArm();

  const result = await S.runGuardedBootSequence([
    { name: 'managed-browser-registry', run: async () => {
      await S.managedBrowserRegistry.ready();
      // Per-profile copy-on-write migration is intentionally background work:
      // CTM remains usable, while Browser Use waits for only the profile it needs.
      S.managedBrowserProfileMigration.startBackground();
    } },
    { name: 'media-store', run: () => checkpointWal._prepareMediaStore() },
    { name: 'analysis-cache-migration', run: () => broadcastAnalysis.migrateAnalysisCacheToDb() },
    { name: _LISTENER_START_STEP, run: async () => { S._listenerCoordinator.start(); } },
  ], {
    degradedListen: process.env.CTM_BOOT_DEGRADED_LISTEN !== '0',
    onStepStart: (name) => { S._bootStage = name; },
    onStepFailure: (name, error) => {
      console.error(`[boot] step "${name}" failed:`, error.message);
      S.errorSink.report(`boot:${name}-failed`, error, { severity: 'error', bypassRateLimit: true });
    },
  });
  if (result.degraded) {
    console.warn(
      `[boot] CTM booted in a degraded state — failed step(s): ${result.failures.map((f) => f.name).join(', ')}. ` +
      'Serving anyway; repairs/background jobs retry independently.'
    );
  }
  // process.exitCode is sticky — don't leave a stale failing exit
  // code hanging over a process that actually went on to serve.
  S.clearStaleExitCodeIfServing(result.completed, _LISTENER_START_STEP, {
    get: () => process.exitCode,
    set: (code) => { process.exitCode = code; },
  });
}

function _closeWebSocketClientsForRestart(reason = 'restart', options = {}) {
  return S.closeWebSocketClients(S.wss, {
    code: 1012,
    reason: reason === 'shutdown' ? 'CTM shutdown' : 'CTM restart',
    graceMs: Number(process.env.CTM_WS_SHUTDOWN_GRACE_MS || 750),
    preCloseDelayMs: options.preCloseDelayMs ?? 0,
  }).catch((e) => {
    try { console.error(`[shutdown] WebSocket close failed during ${reason}:`, e.message); } catch {}
    return { error: e.message };
  });
}

function _stopAcceptingHttpRequests(reason = 'shutdown') {
  return S.stopAcceptingHttpRequests(S._listenerServers, {
    forceAfterMs: Number(process.env.CTM_HTTP_SHUTDOWN_FORCE_MS || 1000),
    timeoutMs: Number(process.env.CTM_HTTP_SHUTDOWN_TIMEOUT_MS || 2000),
    logger: console,
    reason,
  }).catch((e) => {
    try { console.error(`[shutdown] HTTP listener close failed during ${reason}:`, e.message); } catch {}
    return [{ error: e.message }];
  });
}
function _scheduleTranscriptFtsBackfill(delayMs = S._TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS) {
  if (S._transcriptFtsBackfillTimer) return;
  S._transcriptFtsBackfillTimer = setTimeout(async () => {
    S._transcriptFtsBackfillTimer = null;
    if (checkpointWal._isStartupMaintenanceQuiet()) {
      _scheduleTranscriptFtsBackfill(S._TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS);
      return;
    }
    try {
      const result = await runCtm._runCtmDbWorkerOp('backfillTranscriptEventsFtsBatch', {
        afterId: S._transcriptFtsBackfillCursor,
        idSpan: Math.max(10, Math.min(1_000,
          Number(process.env.CTM_TRANSCRIPT_FTS_BACKFILL_ID_SPAN) || 100)),
      }, {
        timeoutMs: Math.max(5_000, Number(process.env.CTM_TRANSCRIPT_FTS_BACKFILL_TIMEOUT_MS) || 30_000),
        bestEffort: true,
        priority: 'low',
      });
      S._transcriptFtsBackfillCursor = Math.max(0, Number(result?.nextId) || 0);
      if (!result?.done) _scheduleTranscriptFtsBackfill(S._TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS);
    } catch (error) {
      console.warn(`[transcript-fts] bounded backfill deferred: ${error.message}`);
      _scheduleTranscriptFtsBackfill(S._TRANSCRIPT_FTS_BACKFILL_INTERVAL_MS);
    }
  }, Math.max(0, Number(delayMs) || 0));
  S._transcriptFtsBackfillTimer.unref?.();
}

// Byte backfill: drains transcript_byte_backfill_ranges (gaps tail-first recovery skipped) in
// bounded 2 MiB slices, focused session first. Restored after a prior change deleted it.
// Called from _runBootSequence
// right after the conversation-import job is registered.
function _registerConversationByteBackfillJob() {
  S._coopScheduler.register({
    name: 'conversation-byte-backfill',
    intervalMs: 2_000,
    startDelayMs: 30_000,
    sliceBudgetMs: 200,
    hardCeilingMs: 1_000,
    startGate: ({ status }) => S._recoverySchedulingPolicy.evaluate({
      jobName: 'conversation-byte-backfill',
      pressure: S._loadPressure.getStatus(),
      status,
      hardGate: scheduleRecent._recoveryHardGate([
        { allowed: !checkpointWal._isDbWorkerDegraded(), reason: 'db-worker-degraded' },
      ]),
    }),
    step: async ({ sliceBudgetMs }) => {
      const r = await runCtm._runCtmDbWorkerCooperativeSlice(S._conversationImportCooperativeCapability, 'drainTranscriptByteBackfill', {
        budgetMs: sliceBudgetMs, maxBytes: 2 * 1024 * 1024, ingestChunkSize: 500,
        prioritizeCtmSessionId: getHeadless._currentConversationRecoveryFocusSessionId(), recordRecoveryProgress: true,
      }, { priority: 'low', bestEffort: true, timeoutMs: 10_000 }) || {};
      // Forward the worker's op timing so the coop watchdog charges this job for the worker
      // SERVICE time it actually consumed, not the queue wait behind other jobs' ops.
      return { hasMore: !!r.hasMore, remaining: Number(r.remaining || 0), items: Number(r.items || 0), ownerTiming: r.__ctmOwnerTiming || null };
    },
  });
}
exports.apiDiagnosticsSessionDiagnostics = apiDiagnosticsSessionDiagnostics;
exports.apiDiagnosticsClientHealthRecent = apiDiagnosticsClientHealthRecent;
exports.apiDiagnosticsResumeMetrics = apiDiagnosticsResumeMetrics;
exports.apiDiagnosticsTestBlockMain = apiDiagnosticsTestBlockMain;
exports.apiDiagnosticsTestCodexBurst = apiDiagnosticsTestCodexBurst;
exports.apiDiagnosticsWriteLock = apiDiagnosticsWriteLock;
exports.apiDiagnosticsVersion = apiDiagnosticsVersion;
exports.apiDiagnosticsDbOwner = apiDiagnosticsDbOwner;
exports.apiDiagnosticsConversationFreshness = apiDiagnosticsConversationFreshness;
exports.apiDiagnosticsConversationImport = apiDiagnosticsConversationImport;
exports.apiCtmCoopJobsStatus = apiCtmCoopJobsStatus;
exports.apiCtmSessionRowsStatus = apiCtmSessionRowsStatus;
exports.apiCtmRetireLegacyStores = apiCtmRetireLegacyStores;
exports.apiCtmVacuum = apiCtmVacuum;
exports.apiDiagnosticsDbCensus = apiDiagnosticsDbCensus;
exports.apiDiagnosticsMainDbTop = apiDiagnosticsMainDbTop;
exports.apiDiagnosticsUploads = apiDiagnosticsUploads;
exports.apiDiagnosticsTestDbOwnerWedge = apiDiagnosticsTestDbOwnerWedge;
exports.apiDiagnosticsMainDbBudget = apiDiagnosticsMainDbBudget;
exports.apiDiagnosticsFsCensus = apiDiagnosticsFsCensus;
exports.apiDiagnosticsEventLoop = apiDiagnosticsEventLoop;
exports.apiDiagnosticsRestoreAdmission = apiDiagnosticsRestoreAdmission;
exports.apiDiagnosticsMainWatchdog = apiDiagnosticsMainWatchdog;
exports.apiDiagnosticsWatcher = apiDiagnosticsWatcher;
exports.apiDiagnosticsRenderChurn = apiDiagnosticsRenderChurn;
exports.apiDiagnosticsSessionViewers = apiDiagnosticsSessionViewers;
exports.apiHooksGet = apiHooksGet;
exports.apiHooksPost = apiHooksPost;
exports.apiOtelStatus = apiOtelStatus;
exports.apiOtelPromptDismiss = apiOtelPromptDismiss;
exports.apiOtelPlanInstall = apiOtelPlanInstall;
exports.apiOtelInstall = apiOtelInstall;
exports.apiOtelUninstall = apiOtelUninstall;
exports._loadMachinePoolState = _loadMachinePoolState;
exports._bootAndArmListener = _bootAndArmListener;
exports._closeWebSocketClientsForRestart = _closeWebSocketClientsForRestart;
exports._stopAcceptingHttpRequests = _stopAcceptingHttpRequests;
exports._scheduleTranscriptFtsBackfill = _scheduleTranscriptFtsBackfill;
exports._registerConversationByteBackfillJob = _registerConversationByteBackfillJob;
