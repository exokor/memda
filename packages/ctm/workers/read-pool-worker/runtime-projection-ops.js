'use strict';

// Runtime projections, ownership and history-transition reads.
// The worker supplies its live read handles, transfer helpers and cancellation callbacks.
// This module owns no database connection, worker state or additional cache.

async function runRuntimeProjectionOp(op, payload, task, {
  CANONICAL_AGENT_EVENTS_LIMIT,
  _assertTaskLive,
  _findRuntimeInputEnvelopeProjection,
  _framedJsonBuffer,
  _hasTable,
  _launchMetadataProjection,
  _promptSubmissionDiagnosticsProjection,
  _readonlyDb,
  _readonlyRoutedDb,
  _runtimeInputEnvelopeProjection,
  _runtimeReadAdapter,
  _sessionOwnershipProjection,
  _taskError,
  _transferJson,
  createStreamingByteBound,
}) {
  switch (op) {

    case 'latestContextTruthBatch': {
      // Batch equivalent of db.js's latestRuntimeEventOfTypes + runtime-context-truth's
      // latestContextTruth — ONE query (window function, top-1 per session per event group)
      // instead of up to 2 synchronous main-thread SELECTs PER CHANGED SESSION PER HEARTBEAT
      // TICK. Reuses latestContextTruth's pure shaping logic via a tiny in-memory db shim so the
      // result is byte-identical to the synchronous per-session path.
      const ids = Array.isArray(payload.ids) ? [...new Set(payload.ids.filter(Boolean))] : [];
      if (ids.length === 0) return _transferJson({ results: {} });
      const roDb = _readonlyRoutedDb(payload.dbPath);
      if (!_hasTable(roDb, 'ctm_runtime_events')) return _transferJson({ results: {} });
      const ph = ids.map(() => '?').join(',');
      const rows = roDb.prepare(`
        SELECT * FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY ctm_session_id, (CASE WHEN event_type IN ('context_token_usage','token_usage') THEN 'token' ELSE 'compact' END)
            ORDER BY id DESC
          ) AS rn
          FROM ctm_runtime_events
          WHERE ctm_session_id IN (${ph})
            AND event_type IN ('context_token_usage','token_usage','context_compacted','compact_boundary')
        ) WHERE rn = 1
      `).all(...ids);
      const bySession = new Map(); // id -> { token: parsedEvent|null, compact: parsedEvent|null }
      const parseEvent = require("../../lib/runtime-events-read").parseRuntimeEvent;
      for (const row of rows) {
        const entry = bySession.get(row.ctm_session_id) || { token: null, compact: null };
        if (row.event_type === 'context_token_usage' || row.event_type === 'token_usage') entry.token = parseEvent(row);
        else entry.compact = parseEvent(row);
        bySession.set(row.ctm_session_id, entry);
      }
      const { latestContextTruth } = require("../../lib/runtime-context-truth");
      const results = {};
      for (const id of ids) {
        const entry = bySession.get(id);
        if (!entry) { results[id] = null; continue; }
        const dbShim = {
          latestRuntimeEventOfTypes(sessionId, eventTypes) {
            const wantsToken = eventTypes.some((t) => t === 'context_token_usage' || t === 'token_usage');
            return wantsToken ? entry.token : entry.compact;
          },
        };
        try { results[id] = latestContextTruth(dbShim, id) || null; }
        catch { results[id] = null; }
      }
      return _transferJson({ results });
    }

    case 'readRuntimeProjection': {
      const db = _readonlyRoutedDb(payload.dbPath);
      const adapter = _runtimeReadAdapter(db);
      const sessionId = String(payload.sessionId || '').trim();
      const turnId = String(payload.turnId || '').trim();
      let projection = null;
      if (payload.kind === 'registry') {
        projection = require("../../lib/runtime-registry").latestRegistryProjection(adapter, sessionId, { turnId });
      } else if (payload.kind === 'context') {
        projection = require("../../lib/runtime-context-truth").latestContextTruth(adapter, sessionId, { turnId });
      } else if (payload.kind === 'lineage') {
        projection = require("../../lib/runtime-lineage").lineageProjectionForSession(adapter, sessionId, {
          limit: payload.limit,
        });
      } else if (payload.kind === 'approvals') {
        projection = adapter.listRuntimeApprovals(sessionId, {
          status: payload.status,
          limit: payload.limit,
        });
      } else {
        throw _taskError(task, `Unsupported runtime projection: ${payload.kind}`, 'CTM_READ_POOL_BAD_PROJECTION');
      }
      return _transferJson({ projection });
    }

    case 'readRuntimeInputEnvelope': {
      const db = _readonlyRoutedDb(payload.dbPath);
      return _transferJson({ envelope: _runtimeInputEnvelopeProjection(db, payload.inputId) });
    }

    // The Codex descendant walk
    // for one lead thread. Runs off the main thread so no DB statement touches the main loop; the
    // read model's queryCodexDescendants honours the routed handle's __routeForTable.
    case 'nativeSubagentCodexDescendants': {
      const db = _readonlyRoutedDb(payload.dbPath);
      const rows = require("../../lib/native-subagent-tree").queryCodexDescendants(
        db,
        String(payload.rootThreadId || ''),
        { cutoffIso: payload.cutoffIso || undefined },
      );
      return _transferJson({ rows });
    }

    case 'readNativeSubagentReview': {
      const result = await require("../../lib/native-subagent-review-worker").readNativeSubagentReviewInWorker(
        payload,
        {
          task,
          assertTaskLive: _assertTaskLive,
          readonlyRoutedDb: _readonlyRoutedDb,
          measureOutputBytes: (page) => _framedJsonBuffer(page, { losslessStrings: true }).byteLength,
        },
      );
      return _transferJson(result, true, { losslessStrings: true });
    }

    case 'findRuntimeInputEnvelope': {
      const db = _readonlyRoutedDb(payload.dbPath);
      return _transferJson({ envelope: _findRuntimeInputEnvelopeProjection(db, payload) });
    }

    case 'readPromptSubmissionDiagnostics': {
      const db = _readonlyRoutedDb(payload.dbPath);
      return _transferJson(_promptSubmissionDiagnosticsProjection(db, payload));
    }

    case 'readLaunchMetadata': {
      return _transferJson(_launchMetadataProjection(_readonlyRoutedDb(payload.dbPath), payload));
    }

    case 'readSessionOwnership': {
      return _transferJson({
        ownership: _sessionOwnershipProjection(_readonlyRoutedDb(payload.dbPath), payload.sessionId),
      });
    }
  }
  throw new Error(`Unsupported runtime-projection operation: ${op}`);
}

async function runRuntimeHistoryOp(op, payload, task, {
  CANONICAL_AGENT_EVENTS_LIMIT,
  _assertTaskLive,
  _findRuntimeInputEnvelopeProjection,
  _framedJsonBuffer,
  _hasTable,
  _launchMetadataProjection,
  _promptSubmissionDiagnosticsProjection,
  _readonlyDb,
  _readonlyRoutedDb,
  _runtimeInputEnvelopeProjection,
  _runtimeReadAdapter,
  _sessionOwnershipProjection,
  _taskError,
  _transferJson,
  createStreamingByteBound,
}) {
  switch (op) {

    case 'findCodexThreadForSession': {
      if (payload.threadId !== undefined || payload.ctmSessionId !== undefined) {
        const { prepareCodexLink } = require("../../lib/codex-link-preparation");
        return _transferJson(await prepareCodexLink(payload, _readonlyRoutedDb(payload.dbPath), () => _assertTaskLive(task)));
      }
      const { findCodexThreadForSession } = require("../../lib/session-history");
      return _transferJson({ thread: findCodexThreadForSession({
        cwd: payload.cwd,
        createdAtMs: payload.createdAtMs,
        homeDir: payload.homeDir,
        lookbackSec: payload.lookbackSec,
        maxDelaySec: payload.maxDelaySec,
        allowAmbiguous: payload.allowAmbiguous === true,
      }) });
    }

    case 'readHistoryTransitionSnapshot': {
      const db = _readonlyRoutedDb(payload.dbPath);
      if (!payload.storageRootReceipt) return _transferJson({ complete: false, reason: 'history_storage_root_unavailable' });
      const sessionId = String(payload.ctmSessionId || '').trim();
      const ownership = _sessionOwnershipProjection(db, sessionId);
      if (!ownership) return _transferJson({ complete: false, reason: 'history_owner_unavailable' });
      const result = require("../../lib/history-transition-read-op").readCodexHistoryTransitionSnapshot({
        db, ctmSessionId: ownership.ctmSessionId,
        sourceThreadId: payload.sourceThreadId,
        processGeneration: payload.processGeneration,
        storageRootReceipt: payload.storageRootReceipt,
        assertLive: () => _assertTaskLive(task),
      });
      return _transferJson(result);
    }

    case 'verifyHistoryTransitionFork': {
      const db = _readonlyRoutedDb(payload.dbPath);
      if (!payload.storageRootReceipt) return _transferJson({ ok: false, reason: 'history_storage_root_unavailable' });
      const result = require("../../lib/history-transition-read-op").verifyCodexTransitionFork({
        db, ...payload, assertLive: () => _assertTaskLive(task),
      });
      return _transferJson(result);
    }

    case 'readCanonicalAgentEvents': {
      const db = _readonlyRoutedDb(payload.dbPath);
      const adapter = _runtimeReadAdapter(db);
      const sessionIds = [...new Set((Array.isArray(payload.sessionIds) ? payload.sessionIds : [])
        .map((value) => String(value || '').trim()).filter(Boolean))].slice(0, 256);
      const eventsBySession = {};
      const truncated = {};
      // Charge the op's declared byte bound PER event as sessions accumulate, instead
      // of building every session's full event list and only checking the total size once this
      // whole loop finishes (the post-hoc check in _pump() below) — the OOM deaths this fixes
      // were measured on exactly this op (16 sessions/call, full event payloads).
      const bound = createStreamingByteBound('readCanonicalAgentEvents', task?.maxOutputBytes);
      const statusTypes = ['input.accepted', 'input.delivered', 'input.confirmed', 'input.failed'];
      const { canonicalizeRuntimeEvent } = require("../../lib/agent-session-kernel");
      for (const sessionId of sessionIds) {
        _assertTaskLive(task);
        // Payload-bearing canonical wrappers are intentionally retired from the
        // minimized runtime-event ledger. Only the four payload-free input status
        // types remain durable. Merge their newest indexed windows, then apply one
        // per-session cap so a status split cannot multiply the hydration bound.
        const rawRows = statusTypes.flatMap((eventType) => adapter.listRuntimeEvents(sessionId, {
          limit: CANONICAL_AGENT_EVENTS_LIMIT + 1,
          eventType,
          newestFirst: true,
        })).sort((left, right) => Number(right.id || 0) - Number(left.id || 0));
        if (rawRows.length > CANONICAL_AGENT_EVENTS_LIMIT) truncated[sessionId] = true;
        const events = [];
        for (const row of rawRows.slice(0, CANONICAL_AGENT_EVENTS_LIMIT)) {
          const event = canonicalizeRuntimeEvent(row);
          if (!event) continue;
          events.push(bound.charge(event));
        }
        events.sort((left, right) => Number(left.seq || 0) - Number(right.seq || 0));
        eventsBySession[sessionId] = events;
      }
      // `truncated` flags sessions where this cache-hydration read is INCOMPLETE (older
      // events beyond the cap were dropped). Callers must not treat eventsBySession as an
      // authoritative full-history read for those sessions.
      return _transferJson({ eventsBySession, truncated });
    }

    case 'readMemdaProjectionManifestHealth': {
      const db = _readonlyDb(payload.dbPath);
      return _transferJson(
        require("../../lib/memda-history-projection").projectionManifestHealth(db, {
          nowMs: payload.nowMs,
        })
      );
    }
  }
  throw new Error(`Unsupported runtime-projection operation: ${op}`);
}

module.exports = { runRuntimeProjectionOp, runRuntimeHistoryOp };
