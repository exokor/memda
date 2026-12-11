'use strict';

// Landing-throughput shard ("move-only", "Shard
// module seam"): the nine Memda history-serving functions move out of server.js
// VERBATIM into this module behind the same configure(deps) seam as
// lib/api/session-messages.js, lib/api/session-attach.js and
// lib/terminal-attach-geometry.js. It registers NO route and NO socket
// handler: lib/ws/memda-control.js (wsMemdaControlApi) and lib/ws/state-sync.js
// (wsStateSyncApi) keep their tables and now receive this module's exports, the two
// session-create configure() closures (identity/transcript) likewise, and server.js
// keeps no wrapper -- the only surviving reference there is the by-value
// memdaHistoryServe.handleMemdaHistoryRequest handed to wsMemdaControlApi. Bodies
// are identical to server.js's declarations except for the `_deps.` prefix on every
// identifier that used to resolve to a server.js top-level binding,
// proven by `node tools/move-only-check.js`. Seven inline `require('./lib/...')` calls
// are rebased to this module's own sibling paths and one
// `require('./public/js/...')` to `../public/js/...` (precedent: injecting
// server.js's `require` is a loader-value transfer the public runtime closure guard
// refuses) -- the one deviation from a pure move-only diff.
//
// The module deliberately lives at lib/memda-history-serve.js and NOT under lib/ws/:
// this is not a router handler (two of the functions take the socket as their first
// parameter, the other seven are payload/lifecycle helpers), and lib/ws/*.js is the
// ws-router handler directory whose contract (tests/ws-router-parity) allows socket
// access only through ctx.
//
// The episode/cursor lifecycles SPLIT across this seam on purpose: the bodies that
// OWN the state stay in server.js -- `_memdaHistoryCatchUpEpisodes`,
// `_memdaHistoryCursorExpiredDiagnosticAt`, `_resetMemdaHistoryCatchUpEpisode`,
// `_sweepMemdaHistoryCatchUpEpisodes` and the two `_scheduleMemda*` schedulers --
// and are injected here by reference, so the maps keep one identity.
//
// Injected deps, per function:
//   _memdaHistoryForSessionUi: _capToolCallsForDisplay, normalizeMemdaDisplayContent
//   _memdaHistoryKeyRange: (none)
//   _memdaHistoryPayload: CTM_CONV_ORDER_AUTHORITY_ENABLED, _publicTimelineIdentity,
//     _resolveSessionTimelineIdentity, _resolveMemdaHistorySource,
//     _memdaHistoryCorrelationFields, _memdaPromptEntriesForSessionUi, publicHistoryMessage
//   _noteMemdaHistoryCatchUp: _scheduleMemdaSessionRowsCatchUp,
//     _memdaHistoryCatchUpEpisodes, recordSessionDiagnostic
//   _noteMemdaHistoryCursorExpired: _memdaHistoryCursorExpiredDiagnosticAt,
//     recordSessionDiagnostic
//   _sendMemdaHistoryReply: ADMISSION_RESULTS, CTM_WS_SOLICITED_REPLY_INTERACTIVE_ENABLED,
//     _WS_ADMISSION_COUNTER_KEY, _wsSend, _wsSolicitedReplyCounters, errorSink,
//     recordSessionDiagnostic
//   _sendMemdaHistoryErrorFrame: ADMISSION_RESULTS, _memdaHistoryCorrelationFields
//   _sendMemdaSessionHistory: MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES, _perfTracker,
//     _resetMemdaHistoryCatchUpEpisode, _resolveMemdaHistorySourceOffThread,
//     _scheduleMemdaProjectionRepair, _scheduleMemdaSessionRowsCatchUp,
//     _memdaHistoryCorrelationFields, _memdaHistoryForReview,
//     _memdaOpenTurnActivityForNewestPage, _memdaPromptEntriesForSessionUi,
//     _memdaRowHistoryForCtmId, _memdaSessionRowsFreshness, createHistoryLaneBudget,
//     recordSessionDiagnostic, sessions
//   handleMemdaHistoryRequest: _hydrateRuntimeGoalProjectionForSocket,
//     _sendRuntimeWorkStateToSocket, _subscribeStateSyncClient,
//     _memdaHistoryCorrelationFields, isMemdaLikeSession, recordSessionDiagnostic,
//     sessionEvents, sessions, subscribeMemdaHistoryRequestClient
//
// No moved body assigns server.js state, so nothing is injected as a
// getter: every dep is a by-value reference. The two per-session Maps, the
// admission counters and the sessions map are mutated in place, never rebound.

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

function _memdaHistoryForSessionUi(history, baseIndex = 0) {
  const offset = Number.isFinite(Number(baseIndex)) ? Number(baseIndex) : 0;
  return (Array.isArray(history) ? history : []).map((m, index) => {
    const role = m.role;
    const content = m.content || m.text || '';
    const projected = {
      role,
      content: role === 'assistant' ? _deps.normalizeMemdaDisplayContent(content) : content,
      model: m.model_id || m.model || '',
      model_id: m.model_id || m.model || '',
      latency_ms: m.latency_ms || m.latencyMs || 0,
      timestamp: m.timestamp || m.created_at || m.createdAt || 0,
      created_at: m.created_at || m.timestamp || m.createdAt || 0,
      toolCalls: _deps._capToolCallsForDisplay(m.toolCalls),
      codingSummary: m.codingSummary || undefined,
      metadata: m.metadata || undefined,
      runtimeDiagnostic: m.runtimeDiagnostic || undefined,
      liveActivity: !!m.liveActivity,
      agentLabel: m.agentLabel || undefined,
      attachments: m.attachments || undefined,
      // Append-only tree edges for the session view's flag-gated branch projection.
      // displayParentUuid bridges the intervening tool_call/tool_result records so the
      // client tree's edges land assistant->user (computed server-side in readMemdaCtmHistory).
      uuid: m.uuid || undefined,
      historyRowUuid: m.historyRowUuid || m.uuid || undefined,
      parentUuid: m.parentUuid != null ? m.parentUuid : undefined,
      historyIndex: Number.isFinite(Number(m.historyIndex)) ? Number(m.historyIndex) : offset + index,
      messageIndex: Number.isFinite(Number(m.messageIndex)) ? Number(m.messageIndex) : offset + index,
      orderKey: m.orderKey || m.order_key || undefined, kind: m.kind || undefined, provenance: m.provenance || undefined, turnId: m.turnId != null ? String(m.turnId) : undefined,
    };
    if (m.displayParentUuid !== undefined) projected.displayParentUuid = m.displayParentUuid;
    return projected;
  });
}

function _memdaHistoryKeyRange(messages) {
  let first = null;
  let last = null;
  for (const message of Array.isArray(messages) ? messages : []) {
    const key = message && (message.orderKey != null ? message.orderKey : message.order_key);
    if (typeof key !== 'string' || key === '') continue;
    if (first === null || key < first) first = key;
    if (last === null || key > last) last = key;
  }
  return first === null ? null : { first, last };
}

function _memdaHistoryPayload(sessionOrId, history, options = {}, extra = {}) {
  const source = _deps._resolveMemdaHistorySource(sessionOrId);
  const id = source?.ctmSessionId || (typeof sessionOrId === 'object' ? sessionOrId?.id : sessionOrId);
  const windowStart = Number.isFinite(extra.windowStart) ? Number(extra.windowStart) : 0;
  const messages = _memdaHistoryForSessionUi(history, windowStart).map(_deps.publicHistoryMessage);
  const promptEntries = Array.isArray(extra.promptEntries)
    ? extra.promptEntries
    : _deps._memdaPromptEntriesForSessionUi(history, windowStart);
  const turnFields = require('./memda-turn-projection').memdaTurnResponseFields(messages, {
    scope: extra.mode || options.mode ? 'page' : 'full',
  });
  const historyIntegrity = require('../public/js/memda-history-integrity')
    .buildMemdaHistoryState(messages, {
      headUuid: extra.headUuid || '',
      hasOlder: extra.hasMore === true,
      projectionValid: extra.projection?.valid === true,
    });
  const correlation = _deps._memdaHistoryCorrelationFields({
    ...options,
    mode: extra.mode || options.mode,
  });
  const payload = {
    contractVersion: 2,
    type: 'memda-history',
    id,
    messages,
    promptEntries,
    promptCount: Number.isFinite(extra.promptCount) ? Number(extra.promptCount) : promptEntries.length,
    integrity: {
      schemaVersion: 1,
      counts: historyIntegrity.counts,
      activeHeadUuid: historyIntegrity.activeHeadUuid || '',
      diagnosticEventIds: historyIntegrity.diagnosticEvents
        .map((message) => message.uuid || message.id || '')
        .filter(Boolean),
    },
    ...turnFields,
    ...correlation,
    request: {
      mode: correlation.historyMode,
      requestedCursor: correlation.requestedCursor,
      requestedGeneration: correlation.requestedGeneration,
      requestedOrderingGeneration: correlation.requestedOrderingGeneration,
    },
    source: extra.source || options.source || 'memda-history',
    cacheFresh: extra.cacheFresh,
    stale: extra.stale,
    // Windowing metadata (OpenCode-style): the client renders this page and lazy-loads older on
    // scroll-up. `mode` 'replace' (initial/newest) vs 'prepend' (older page). Absent total ⇒ a
    // legacy (non-windowed) serve; the client treats it as the full set.
    total: Number.isFinite(extra.total) ? extra.total : undefined,
    hasMore: extra.hasMore === true ? true : (extra.total != null ? false : undefined),
    offset: Number.isFinite(extra.offset) ? extra.offset : undefined,
    mode: extra.mode || undefined,
    ...require('./session-messages-page').memdaHistoryPageFields(extra),
  };
  const projection = require('./session-messages-projection');
  const coverage = projection.conversationPageCoverage({
    offset: payload.offset,
    has_more: payload.hasMore,
    olderCursor: payload.olderCursor,
    newerCursor: payload.newerCursor,
    projectionEpoch: payload.projection?.epoch,
    orderingEpoch: payload.projection?.orderingEpoch,
    settled: extra.degraded === true ? false : extra.settled,
    partial: extra.partial,
    stale: payload.stale,
    catchingUp: extra.catchingUp === true,
    // A lag-only catch-up page carries its measured lag so
    // conversationPageCoverage can render the catch-up lifecycle from a declared lag instead
    // of a synthesized gap.
    lag: extra.lag || null,
    degraded: extra.degraded,
    degradedReason: extra.degradedReason,
    readiness: extra.readiness,
  }, messages);
  const identity = _deps._publicTimelineIdentity(_deps._resolveSessionTimelineIdentity(id));
  payload.coverage = coverage;
  payload.timelineIdentity = identity;
  Object.assign(payload, projection.conversationLifecycleEnvelope({
    ...payload,
    coverage,
    timelineIdentity: identity,
    catchingUp: extra.catchingUp,
    degraded: extra.degraded,
    degradedReason: extra.degradedReason,
    settled: extra.degraded === true ? false : extra.settled,
    readiness: extra.readiness,
  }));
  // The envelope gains keyRange so the client can render the gap pill
  // from a DECLARED range instead of inferring it. Flag-gated: kill-switch OFF keeps the
  // envelope byte-shape unchanged (no keyRange field at all).
  if (_deps.CTM_CONV_ORDER_AUTHORITY_ENABLED) payload.keyRange = _memdaHistoryKeyRange(messages);
  return payload;
}

function _noteMemdaHistoryCatchUp(source, lag, turnOpen) {
  const id = source?.ctmSessionId;
  if (!id) return;
  const now = Date.now();
  let episode = _deps._memdaHistoryCatchUpEpisodes.get(id);
  if (!episode) {
    episode = { firstSeenMs: now, lastRecordedAt: 0, lastStallLoggedAt: 0, lastTouchedMs: now };
    _deps._memdaHistoryCatchUpEpisodes.set(id, episode);
  }
  episode.lastTouchedMs = now;
  if (now - episode.lastRecordedAt >= 30_000) {
    episode.lastRecordedAt = now;
    _deps.recordSessionDiagnostic(id, 'memda-history-catchup', {
      lagBytes: Number(lag?.bytes) || 0,
      lagSeconds: Number(lag?.seconds) || 0,
      turnOpen: !!turnOpen,
      firstSeenMs: episode.firstSeenMs,
    });
  }
  if (turnOpen) return;
  _deps._scheduleMemdaSessionRowsCatchUp(source, 'memda-history-catchup');
  if (now - episode.firstSeenMs >= 60_000 && now - episode.lastStallLoggedAt >= 300_000) {
    episode.lastStallLoggedAt = now;
    console.error(`[memda-history] catch-up stalled session=${String(id).slice(0, 8)} `
      + `lagBytes=${Number(lag?.bytes) || 0} lagSeconds=${Number(lag?.seconds) || 0} `
      + `sinceMs=${now - episode.firstSeenMs}`);
    _deps._scheduleMemdaSessionRowsCatchUp(source, 'memda-history-catchup-stalled');
  }
}

function _noteMemdaHistoryCursorExpired(sessionId, details) {
  if (!sessionId) return;
  const now = Date.now();
  const lastAt = _deps._memdaHistoryCursorExpiredDiagnosticAt.get(sessionId) || 0;
  if (now - lastAt < 30_000) return;
  _deps._memdaHistoryCursorExpiredDiagnosticAt.set(sessionId, now);
  _deps.recordSessionDiagnostic(sessionId, 'memda-history-cursor-expired', details);
}

function _sendMemdaHistoryReply(ws, payload, sessionId = '') {
  const id = String(sessionId || payload?.id || '').trim();
  const result = _deps._wsSend(ws, payload, _deps.CTM_WS_SOLICITED_REPLY_INTERACTIVE_ENABLED ? {
    class: 'interactive',
    channel: 'memda-history',
    sessionId: id,
  } : { channel: 'memda-history', sessionId: id });
  const counterKey = _deps._WS_ADMISSION_COUNTER_KEY[result];
  if (counterKey) _deps._wsSolicitedReplyCounters[counterKey] += 1;
  if (result !== _deps.ADMISSION_RESULTS.SENT && id) {
    _deps.recordSessionDiagnostic(id, 'memda-history-reply-dropped', {
      result,
      channel: 'memda-history',
    });
    _deps.errorSink.report('memda-history:reply-dropped', Object.assign(new Error(result), {
      code: 'CTM_MEMDA_HISTORY_REPLY_DROPPED',
    }), { sessionId: id, result });
  }
  return result;
}

function _sendMemdaHistoryErrorFrame(ws, sessionId, options = {}, error = null) {
  if (!ws || ws.readyState !== 1) return _deps.ADMISSION_RESULTS.DROPPED_BACKPRESSURE;
  const id = String(sessionId || '').trim();
  const code = String(error?.code || error?.message || 'memda_history_failed');
  const correlation = _deps._memdaHistoryCorrelationFields(options);
  return _sendMemdaHistoryReply(ws, JSON.stringify({
    type: 'memda-history',
    id,
    messages: [],
    ...correlation,
    mode: correlation.historyMode,
    request: {
      mode: correlation.historyMode,
      requestedCursor: correlation.requestedCursor,
      requestedGeneration: correlation.requestedGeneration,
      requestedOrderingGeneration: correlation.requestedOrderingGeneration,
    },
    source: options.source || 'memda-history',
    error: code,
    degraded: true,
    degradedReason: 'internal_error',
    projection: {
      valid: true,
      revalidating: true,
      status: 'missing',
      error: '',
      staleReason: 'no_verdict',
      epoch: 0,
    },
  }), id);
}

// A `catchingUp` verdict can arrive with no `lag` object -- every other reader already
// tolerates that (`lag?.bytes` above, `_noteMemdaHistoryCatchUp(source, rowHistory.lag, …)`).
// Reading it unguarded threw "Cannot read properties of undefined (reading 'bytes')", and the
// caller's catch turned that into a DEGRADED empty page (messages: []) that destroyed the very
// `historyRowUuid` markers the client's outbox reconcile needs. The guard is written INLINE below,
// on the one line it replaces, on purpose: tests/memda-history-catchup-contract.test.js runs this
// function alone in a vm (helpers/source-slice.js `extractFunctionSource`), so any new module-level
// name it called would not resolve there. Report 0/0 instead.
async function _sendMemdaSessionHistory(ws, session, options = {}) {
  if (!ws || ws.readyState !== 1 || !session) return false;
  const budget = _deps.createHistoryLaneBudget(options.deadlineMs);
  const source = await _deps._resolveMemdaHistorySourceOffThread(session);
  if (!source) {
    const correlation = _deps._memdaHistoryCorrelationFields(options);
    _sendMemdaHistoryReply(ws, JSON.stringify({
      type: 'memda-history',
      id: typeof session === 'object' ? session.id : session,
      messages: [],
      ...correlation,
      request: {
        mode: correlation.historyMode,
        requestedCursor: correlation.requestedCursor,
        requestedGeneration: correlation.requestedGeneration,
        requestedOrderingGeneration: correlation.requestedOrderingGeneration,
      },
      source: options.source || 'memda-history',
      error: 'not_memda_session',
      degraded: true,
      degradedReason: 'not_memda_session',
      projection: {
        valid: true,
        revalidating: true,
        status: 'missing',
        error: '',
        staleReason: 'no_verdict',
        epoch: 0,
      },
    }), typeof session === 'object' ? session.id : session);
    return false;
  }

  // OpenCode-style windowing: the client requests a small newest page (offset 0, limit ~60) and
  // lazy-loads older pages (offset bumps, mode 'prepend') on scroll-up. Serializing just the page
  // — not the whole ~23MB history — is what removes the main-loop JSON.stringify block measured in
  // the /ctm-dev E2E. Missing or oversized limits are clamped to the bounded server page.
  const offset = Math.max(0, Number(options.offset) || 0);
  const historyParentAdoptionEnabled = process.env.MEMDA_HISTORY_REPAIR !== '0';
  const beforeRaw = String(options.before || '').trim();
  // Preserve an over-limit value as invalid while bounding what crosses the
  // read-pool boundary; decodeMemdaHistoryCursor rejects anything over 2048.
  const before = beforeRaw.length > 2048 ? beforeRaw.slice(0, 2049) : beforeRaw;
  const afterCursorRaw = historyParentAdoptionEnabled ? String(options.afterCursor || '').trim() : '';
  const afterCursor = afterCursorRaw.length > 2048 ? afterCursorRaw.slice(0, 2049) : afterCursorRaw;
  const around = historyParentAdoptionEnabled ? String(options.around || '').trim().slice(0, 200) : '';
  const afterRaw = String(options.historyWatermark || options.after || '').trim();
  const after = afterRaw.length > 200 ? afterRaw.slice(0, 200) : afterRaw;
  const projectionEpoch = Math.max(0, Number(options.projectionEpoch) || 0);
  // Thread orderingEpoch end-to-end (ledger row 3): additive-only, same clamp as
  // projectionEpoch, so getMemdaHistoryDelta can fence an ordering-epoch change without
  // refusing on a plain projection-epoch bump.
  const orderingEpoch = Math.max(0, Number(options.orderingEpoch) || 0);
  const requestedLimit = Number.isFinite(Number(options.limit)) ? Number(options.limit) : 0;
  const limit = Math.min(_deps.MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES,
    requestedLimit > 0 ? requestedLimit : _deps.MEMDA_HISTORY_SERIALIZE_MAX_MESSAGES);
  const requestedMode = options.mode === 'prepend'
    ? 'prepend'
    : (options.mode === 'around' && around
      ? 'around'
      : (options.mode === 'newer' && afterCursor
        ? 'newer'
        : (options.mode === 'append' && after && projectionEpoch > 0 ? 'append' : 'replace')));
  const projectionLag = _deps._memdaSessionRowsFreshness(source);
  const sendHistory = (history, src, extra = {}) => {
    if (ws.readyState !== 1) return;
    const payloadExtra = { ...extra };
    const prewindowed = payloadExtra.prewindowed === true;
    delete payloadExtra.prewindowed;
    const suppliedPromptEntries = payloadExtra.promptEntries;
    delete payloadExtra.promptEntries;
    const suppliedPromptCount = payloadExtra.promptCount;
    delete payloadExtra.promptCount;
    const responseMode = payloadExtra.responseMode || requestedMode;
    delete payloadExtra.responseMode;
    const promptEntries = Array.isArray(suppliedPromptEntries)
      ? suppliedPromptEntries
      : _deps._memdaPromptEntriesForSessionUi(history);
    let win;
    if (prewindowed) {
      win = {
        window: Array.isArray(history) ? history : [],
        total: Math.max(0, Number(payloadExtra.total) || 0),
        hasMore: payloadExtra.hasMore === true,
        offset: Math.max(0, Number(payloadExtra.offset) || 0),
        start: Math.max(0, Number(payloadExtra.windowStart) || 0),
      };
    } else {
      const pageHelpers = require('./session-messages-page');
      const { buildProjectionManifest, MEMDA_HISTORY_PROJECTOR_VERSION } = require('./memda-history-projection');
      const sourceRows = Array.isArray(history) ? history : [];
      const sourceManifest = buildProjectionManifest(_deps._memdaHistoryForReview(sourceRows));
      payloadExtra.projection = {
        valid: sourceManifest.valid,
        revalidating: false,
        status: 'source',
        version: MEMDA_HISTORY_PROJECTOR_VERSION,
        epoch: 0,
        rowCount: sourceManifest.rowCount,
        identityDigest: sourceManifest.identityDigest,
        error: sourceManifest.error || '',
        staleReason: '',
      };
      if (sourceManifest.valid === false) {
        _deps._scheduleMemdaProjectionRepair(source.ctmSessionId, 'memda-history-source-structural');
      }
      // Invalid topology is still paginated: the projection metadata forces the
      // client into audit mode, while the cursor lets a large damaged transcript
      // reveal every event without one unbounded main-loop serialization.
      const sourceWindow = pageHelpers.getMemdaSourceHistoryWindow(sourceRows, {
        sessionId: source.ctmSessionId,
        offset,
        limit,
        before,
        afterCursor,
        around,
      });
      win = {
        window: sourceWindow.messages,
        total: sourceWindow.total,
        hasMore: sourceWindow.hasMore,
        offset: sourceWindow.offset,
        start: sourceWindow.windowStart,
      };
      Object.assign(payloadExtra, pageHelpers.memdaHistoryPageFields(sourceWindow));
    }
    const openActivity = _deps._memdaOpenTurnActivityForNewestPage(
      typeof session === 'object' && session ? session : _deps.sessions.get(String(session || '')),
      source,
      { mode: responseMode, offset: win.offset, before, around, hasMoreNewer: payloadExtra.hasMoreNewer },
    );
    if (openActivity) win = { ...win, window: [...win.window, openActivity] };
    let serializedChars = 0;
    const serialized = _deps._perfTracker.runSyncProbed('memdaWsHistory:serialize', () => {
      const json = JSON.stringify(_memdaHistoryPayload(session, win.window, options, {
          source: options.source || src,
          cacheFresh: payloadExtra.cacheFresh !== undefined
            ? payloadExtra.cacheFresh
            : payloadExtra.settled === true,
          total: win.total,
          hasMore: win.hasMore,
          offset: win.offset,
          windowStart: win.start,
          promptEntries,
          promptCount: Number.isFinite(Number(suppliedPromptCount))
            ? Number(suppliedPromptCount)
            : promptEntries.length,
          mode: responseMode,
          historyParentAdoptionEnabled,
          // One-release compatibility for clients predating the terminology fix.
          historyRepairEnabled: historyParentAdoptionEnabled,
          projectionLagBytes: Math.max(0, Number(projectionLag.lagBytes || 0)),
          projectionLagSeconds: Math.max(0, Number(projectionLag.lagSeconds || 0)),
          ...payloadExtra,
        }));
      serializedChars = json.length;
      return json;
    }, { context: () => ({
      msgs: Array.isArray(win.window) ? win.window.length : 0,
      total: win.total,
      src,
      serializedChars,
    }) });
    return _sendMemdaHistoryReply(ws, serialized, source.ctmSessionId);
  };

  // (1) Durable row store under the canonical ctm id — fresh ⇒ serve without touching the JSONL.
  // degradedReason is honesty about what actually happened during THIS
  // read, not a precomputed guess seeded from options.noCache — a client
  // passing noCache:true (auto-retry does exactly this) is asking to
  // skip the fresh row-store lane below, not asserting that the read is
  // degraded. Only a real miss (rowHistory.__miss / stale.__miss) sets this now.
  let degradedReason = '';
  if (options.noCache !== true) {
    // The byte-identical retry that used to sit here (a second, identical
    // off-thread read whenever the first came back watermarkStale) is deleted:
    // getMemdaHistoryDelta resolves the anchor before ever refusing, so a repeat read with the
    // SAME inputs could only ever reproduce the SAME reply. It never healed anything; it only
    // doubled read cost and hid the true cause behind a generic degraded page.
    const rowHistory = await _deps._memdaRowHistoryForCtmId(source, {
      offset,
      limit,
      before,
      afterCursor: requestedMode === 'newer' ? afterCursor : '',
      around: requestedMode === 'around' ? around : '',
      after: requestedMode === 'append' ? after : '',
      projectionEpoch,
      orderingEpoch: requestedMode === 'append' ? orderingEpoch : 0,
      budget,
    });
    if (rowHistory?.__miss) degradedReason = rowHistory.__miss;
    if (limit > 0 && rowHistory && Array.isArray(rowHistory.messages)) {
      // A cursor/watermark expiry is a THIRD lane, distinct from both catching-up
      // and complete -- it must not enter the catch-up lifecycle (no _noteMemdaHistoryCatchUp,
      // no _resetMemdaHistoryCatchUpEpisode: an expiry says nothing about lag) and must not
      // report settled:true (nothing was actually served).
      const expired = rowHistory.cursorStale === true || rowHistory.error === 'cursor_expired';
      // rowHistory.catchingUp === true means catchUpKind classified this v2
      // window as 'lag' -- renderable, complete-to-its-cursor history that is not a miss. It
      // gets the SAME extras as a complete page except for the catch-up lifecycle markers
      // below; a fresh (non-catching-up) page closes out any open lag episode for the session.
      const catchingUp = !expired && rowHistory.catchingUp === true;
      if (expired) {
        _noteMemdaHistoryCursorExpired(source.ctmSessionId, {
          expiredReason: rowHistory.expiredReason,
          requestedEpoch: projectionEpoch,
          servedEpoch: rowHistory.projection?.epoch,
        });
      } else if (catchingUp) {
        // Review fix: the production call site (handleMemdaHistoryRequest) passes a bare
        // session id STRING here, not the session object -- this function already branches on
        // `typeof session === 'object'` above for exactly that reason. Resolve the LIVE session
        // from the session map so turnOpen reflects reality instead of always reading undefined
        // off a string.
        const liveSession = typeof session === 'object' && session
          ? session
          : _deps.sessions.get(String(session || ''));
        _noteMemdaHistoryCatchUp(source, rowHistory.lag, !!liveSession?.abortController);
      } else {
        _deps._resetMemdaHistoryCatchUpEpisode(source.ctmSessionId);
      }
      sendHistory(rowHistory.messages, 'memda-session-rows', {
        prewindowed: true,
        total: rowHistory.total,
        hasMore: rowHistory.hasMore,
        offset: rowHistory.offset,
        windowStart: rowHistory.windowStart,
        promptEntries: rowHistory.promptEntries,
        promptCount: rowHistory.promptCount,
        olderCursor: rowHistory.olderCursor,
        newerCursor: rowHistory.newerCursor,
        hasMoreNewer: rowHistory.hasMoreNewer === true,
        windowEnd: rowHistory.windowEnd,
        firstMessageIndex: rowHistory.firstMessageIndex,
        lastMessageIndex: rowHistory.lastMessageIndex,
        // getMemdaHistoryDelta's watermark-miss reply (append/newer mode) sets
        // watermarkStale/error:'watermark_stale' — a DIFFERENT field than the cursor-miss
        // cursorStale/error:'cursor_stale' the client's stale-recovery branches already key off
        // (handleHistoryPrepend, and handleHistoryAppend). Fold it into the same signal
        // the client understands instead of silently shipping an empty "loaded" page.
        cursorStale: expired || require('./session-messages-page').memdaReplyCursorStale(rowHistory),
        expiredReason: rowHistory.expiredReason || undefined,
        resume: rowHistory.resume || undefined,
        epochAdvanced: rowHistory.epochAdvanced === true || undefined,
        newerRemaining: Math.max(0, Number(rowHistory.newerRemaining) || 0),
        projection: rowHistory.projection,
        // Honest fallback marker — set when the served store's cutover is not
        // 'active' (getSelectedMemdaHistoryWindow), null/undefined otherwise.
        importProgress: rowHistory.importProgress || undefined,
        error: rowHistory.error || undefined,
        // Forward ONLY the producer's own conditional observation properties.
        ...(Object.hasOwn(rowHistory, 'historyViewProof') ? { historyViewProof: rowHistory.historyViewProof } : {}),
        ...(Object.hasOwn(rowHistory, 'historyViewProofError') ? { historyViewProofError: rowHistory.historyViewProofError } : {}),
        ...(Object.hasOwn(rowHistory, 'resumeHistoryViewProof') ? { resumeHistoryViewProof: rowHistory.resumeHistoryViewProof } : {}),
        ...(Object.hasOwn(rowHistory, 'resumeHistoryViewProofError') ? { resumeHistoryViewProofError: rowHistory.resumeHistoryViewProofError } : {}),
        responseMode: rowHistory.mode === 'append' ? 'append' : requestedMode,
        promptMode: rowHistory.mode === 'append' ? 'append' : requestedMode,
        ...(expired
          ? {
            settled: false,
            cacheFresh: false,
            stale: false,
            catchingUp: false,
            degraded: false,
            readiness: { reason: 'cursor_expired' },
          }
          : catchingUp
            ? {
              settled: false,
              cacheFresh: false,
              stale: true,
              catchingUp: true,
              degraded: false,
              readiness: { reason: 'rows_behind' },
              lag: { bytes: Math.max(0, Number(rowHistory?.lag?.bytes) || 0), seconds: Math.max(0, Number(rowHistory?.lag?.seconds) || 0) },
            }
            : {
              settled: true,
              readiness: { reason: 'complete' },
            }),
      });
      return true;
    }
    if (Array.isArray(rowHistory) && rowHistory.length > 0) {
      sendHistory(rowHistory, 'memda-session-rows', {
        settled: true,
        readiness: { reason: 'complete' },
      });
      return true;
    }
  }

  // (2) Stale/missing rows: render the last committed page and schedule the
  // uniform incremental source importer. A request path never parses an
  // enrolled append log or writes a reconstructed snapshot.
  try {
    _deps._scheduleMemdaSessionRowsCatchUp(source, 'memda-history-attach');
    const stale = await _deps._memdaRowHistoryForCtmId(source, {
      offset,
      limit,
      before,
      afterCursor: requestedMode === 'newer' ? afterCursor : '',
      around: requestedMode === 'around' ? around : '',
      after: requestedMode === 'append' ? after : '',
      projectionEpoch,
      orderingEpoch: requestedMode === 'append' ? orderingEpoch : 0,
      allowStale: true,
      budget,
      budgetRung: 'stale',
    });
    if (stale?.__miss) degradedReason = stale.__miss; if (stale?.__miss === 'projection_empty' && Array.isArray(stale.fallbackRows) && stale.fallbackRows.length > 0) { sendHistory(stale.fallbackRows, 'memda-session-rows-syncing', { cacheFresh: false, settled: false, stale: true, catchingUp: true, degraded: true, degradedReason: 'projection_empty', readiness: { reason: 'rows_behind' } }); return true; } // an empty v2 projection over a non-empty transcript serves the raw fold instead of the source_unavailable page below
    if (limit > 0 && stale && Array.isArray(stale.messages)) {
      // An honest label for a miss with no classified cause, not a
      // borrowed 'freshness_gate' — that reason belongs to the freshness
      // predicates in _memdaRowHistoryForCtmId, which set degradedReason
      // themselves (via __miss) when they actually fire.
      const reason = degradedReason || 'unknown_miss';
      // The stale lane can ALSO serve an expired cursor/watermark
      // (allowStale:true does not bypass its own refusal reasons) -- a zero-row expiry here
      // is exactly as much "not a lag frame" as it is in the fresh lane, so it must not
      // be stamped catchingUp:true, and must carry expiredReason/resume.
      const staleExpired = stale.cursorStale === true || stale.error === 'cursor_expired';
      sendHistory(stale.messages, 'memda-session-rows-syncing', {
        prewindowed: true,
        total: stale.total,
        hasMore: stale.hasMore,
        offset: stale.offset,
        windowStart: stale.windowStart,
        promptEntries: stale.promptEntries,
        promptCount: stale.promptCount,
        olderCursor: stale.olderCursor,
        newerCursor: stale.newerCursor,
        hasMoreNewer: stale.hasMoreNewer === true,
        firstMessageIndex: stale.firstMessageIndex,
        lastMessageIndex: stale.lastMessageIndex,
        windowEnd: stale.windowEnd,
        // Same watermarkStale->cursorStale fold as the fresh-row reply above.
        cursorStale: staleExpired || require('./session-messages-page').memdaReplyCursorStale(stale),
        expiredReason: stale.expiredReason || undefined,
        resume: stale.resume || undefined,
        projection: stale.projection,
        importProgress: stale.importProgress || undefined,
        error: stale.error || undefined,
        // The same four OWN observation properties, forwarded from this lane's
        // own page object. An unobserved page adds nothing here (no absent identity is minted).
        ...(Object.hasOwn(stale, 'historyViewProof') ? { historyViewProof: stale.historyViewProof } : {}),
        ...(Object.hasOwn(stale, 'historyViewProofError') ? { historyViewProofError: stale.historyViewProofError } : {}),
        ...(Object.hasOwn(stale, 'resumeHistoryViewProof') ? { resumeHistoryViewProof: stale.resumeHistoryViewProof } : {}),
        ...(Object.hasOwn(stale, 'resumeHistoryViewProofError') ? { resumeHistoryViewProofError: stale.resumeHistoryViewProofError } : {}),
        cacheFresh: false,
        settled: false,
        // The source is being revalidated, but these committed rows are still
        // a usable durable snapshot. Reserve source_unavailable for the branch
        // below where no rows can be served at all.
        readiness: { reason: staleExpired ? 'cursor_expired' : 'rows_behind' },
        stale: true,
        catchingUp: !staleExpired,
        // degradedReason is honesty, not a feature — a stale/degraded page
        // always carries the reason it's degraded so the client renders the gap pill
        // from the declared range instead of guessing. Never flag-gated (the flag that
        // used to gate this, CTM_MEMDA_HISTORY_DEGRADED_HONESTY, is retired).
        // An expiry is a THIRD lane, not a fault — the stale
        // lane must ship the same degraded:false/no-degradedReason contract the fresh
        // lane already does, or the live degraded-rate metric this change is gated on
        // goes blind to every expiry that lands on this lane.
        degraded: !staleExpired,
        ...(staleExpired ? {} : { degradedReason: reason }),
        responseMode: requestedMode,
      });
      if (staleExpired) {
        _noteMemdaHistoryCursorExpired(source.ctmSessionId, {
          expiredReason: stale.expiredReason,
          requestedEpoch: projectionEpoch,
          servedEpoch: stale.projection?.epoch,
        });
      } else {
        _deps.recordSessionDiagnostic(source.ctmSessionId, 'memda-history-degraded', { reason });
      }
      return true;
    }
    const reason = stale?.__miss || degradedReason || budget.reason() || 'meta_unavailable';
    sendHistory(Array.isArray(stale) ? stale : [], 'memda-session-rows-syncing', {
      cacheFresh: false,
      settled: false,
      readiness: { reason: 'source_unavailable' },
      stale: true,
      catchingUp: true,
      // See the matching comment on the rows_behind branch above — always on.
      degraded: true,
      degradedReason: reason,
      responseMode: 'replace',
    });
    _deps.recordSessionDiagnostic(source.ctmSessionId, 'memda-history-degraded', { reason });
    return true;
  } catch (e) {
    console.error('[memda-history] rehydrate error:', e.message);
    _sendMemdaHistoryErrorFrame(ws, source.ctmSessionId, options, e);
    return false;
  }
}

function handleMemdaHistoryRequest(ws, msg = {}) {
  const id = String(msg.id || '').trim();
  const correlation = _deps._memdaHistoryCorrelationFields(msg);
  if (!id) {
    if (ws?.readyState === 1) {
      _sendMemdaHistoryReply(ws, JSON.stringify({
        type: 'memda-history',
        id,
        messages: [],
        ...correlation,
        request: {
          mode: correlation.historyMode,
          requestedCursor: correlation.requestedCursor,
          requestedGeneration: correlation.requestedGeneration,
          requestedOrderingGeneration: correlation.requestedOrderingGeneration,
        },
        error: 'missing_session_id',
        degraded: true,
        degradedReason: 'internal_error',
      }), id);
    }
    return;
  }
  const hasOwn = (field) => Object.prototype.hasOwnProperty.call(msg, field);
  // Controller incarnation: the marker is OPTIONAL (a markerless request stays accepted --
  // unfenced compatibility with old/qualifying callers), but an explicitly supplied malformed
  // one -- own undefined/null/zero/fraction/non-canonical text -- is a contract fault that keeps its own null
  // sentinel, whatever contract version the caller declares. It is never newly REQUIRED.
  if (hasOwn('historyControllerInstanceId')
      && correlation.historyControllerInstanceId === null) {
    const error = Object.assign(new Error('invalid_history_contract'), {
      code: 'invalid_history_contract',
    });
    _sendMemdaHistoryErrorFrame(ws, id, msg, error);
    return;
  }
  if (correlation.historyContractVersion >= 3
      && ((!hasOwn('historyRequestId')
        || !hasOwn('historyCycleId')
        || !hasOwn('historyMode')
        || !hasOwn('historyCursor')
        || !hasOwn('requestedGeneration')
        || !hasOwn('requestedOrderingGeneration'))
        || !correlation.historyRequestId
        || !correlation.historyCycleId
        || !['replace', 'prepend', 'append', 'newer', 'around'].includes(correlation.historyMode))) {
    const error = Object.assign(new Error('invalid_history_contract'), {
      code: 'invalid_history_contract',
    });
    _sendMemdaHistoryErrorFrame(ws, id, msg, error);
    return;
  }

  const session = _deps.sessions.get(id);
  const isMemdaLike = !!session && _deps.isMemdaLikeSession(session);
  // Subscribe the ws as a client of ANY existing memda-like session —
  // INCLUDING one still `_restoreDeferred` after a restart (see subscribeMemdaHistoryRequestClient
  // for why). work-state/`session:attached` stay gated on !_restoreDeferred below since they
  // read state that isn't populated yet for a deferred session.
  // No PTY/terminal to attach a worker to or reset a reconnect ladder for.
  if (session && isMemdaLike && _deps._subscribeStateSyncClient(ws, id, 'memda-history-request', { skipWorkerAttach: true })) {
    _deps.subscribeMemdaHistoryRequestClient(session, ws);
  }
  if (session && !session._restoreDeferred && session.type === 'memda') {
    try { _deps._sendRuntimeWorkStateToSocket(ws, id, 'history'); } catch {}
    _deps._hydrateRuntimeGoalProjectionForSocket(ws, id, 'history-goal-hydrated');
    _deps.sessionEvents.emit('session:attached', { id, clientCount: session.clients.length, memda: true, historyOnly: true });
  } else if (session?._restoreDeferred && isMemdaLike) {
    _deps.recordSessionDiagnostic(id, 'memda-history-request-deferred', {
      source: msg.reason || msg.source || 'memda-history-request',
      clients: Array.isArray(session.clients) ? session.clients.length : 0,
    });
  }

  // Controller incarnation: forwarded ONLY when the caller supplied it own, and then VERBATIM
  // (a valid number and the explicit null sentinel both survive; never truthiness, never a
  // default of 0). The absence case carries no key at all -- an old internal caller stays
  // unfenced compatibility rather than being given a fabricated identity.
  const historyControllerMarker = hasOwn('historyControllerInstanceId')
    ? { historyControllerInstanceId: msg.historyControllerInstanceId }
    : {};
  _sendMemdaSessionHistory(ws, session?.id || id, {
    ...historyControllerMarker,
    limit: msg.limit,
    offset: msg.offset,
    before: msg.before,
    afterCursor: msg.afterCursor,
    around: msg.around,
    mode: msg.mode,
    historyWatermark: msg.historyWatermark,
    projectionEpoch: msg.projectionEpoch,
    orderingEpoch: msg.orderingEpoch,
    noCache: msg.noCache === true,
    deadlineMs: msg.deadlineMs,
    historyRequestId: msg.historyRequestId || null,
    historyContractVersion: msg.historyContractVersion,
    historyCycleId: msg.historyCycleId,
    historyMode: msg.historyMode || msg.mode,
    historyCursor: msg.historyCursor,
    requestedGeneration: msg.requestedGeneration,
    requestedOrderingGeneration: msg.requestedOrderingGeneration,
    source: msg.reason || msg.source || 'memda-history-request',
  }).catch((error) => _sendMemdaHistoryErrorFrame(ws, id, {
    ...historyControllerMarker,
    historyRequestId: msg.historyRequestId || null,
    historyContractVersion: msg.historyContractVersion,
    historyCycleId: msg.historyCycleId,
    historyMode: msg.historyMode || msg.mode,
    historyCursor: msg.historyCursor,
    requestedGeneration: msg.requestedGeneration,
    requestedOrderingGeneration: msg.requestedOrderingGeneration,
    source: msg.reason || msg.source || 'memda-history-request',
    mode: msg.mode,
    before: msg.before,
    afterCursor: msg.afterCursor,
    around: msg.around,
    historyWatermark: msg.historyWatermark,
    projectionEpoch: msg.projectionEpoch,
    orderingEpoch: msg.orderingEpoch,
  }, error));
}

module.exports = {
  configure,
  _memdaHistoryForSessionUi,
  _memdaHistoryKeyRange,
  _memdaHistoryPayload,
  _noteMemdaHistoryCatchUp,
  _noteMemdaHistoryCursorExpired,
  _sendMemdaHistoryReply,
  _sendMemdaHistoryErrorFrame,
  _sendMemdaSessionHistory,
  handleMemdaHistoryRequest,
};
