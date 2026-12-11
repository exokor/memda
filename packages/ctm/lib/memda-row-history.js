'use strict';

// Landing-throughput shard ("move-only", "Shard module
// seam"): the Memda row-history cluster moves out of server.js VERBATIM into this module
// behind the same configure(deps) seam as lib/api/session-attach.js and
// lib/terminal-attach-geometry.js, lib/memda-history-serve.js,
// lib/codex-rollout-history.js, lib/terminal-input-prepared.js, lib/idle-notify.js
// lib/session-park.js, lib/terminal-draft-operation.js and
// lib/conversation-freshness-diagnostics.js. It registers NO route and NO socket handler:
// server.js keeps the call sites as memdaRowHistory.<name>(...) and this configure() seam.
// Bodies are identical to the server.js declarations except for the `_deps.` prefix on every
// identifier that used to resolve to a server.js top-level binding, proven by
// `node tools/move-only-check.js`. Three inline `require('./lib/...')` calls are rebased to this
// module's own `require('./...')` (precedent: one move-only DIFF per rebased require -- the
// remainder is proven by re-running against a copy with
// `sed "s#require('\./#require('./lib/#g"` applied).
//
// The module deliberately lives at lib/memda-row-history.js and NOT under lib/ws/: these are the
// durable per-message row store readers/shaper, not ws-router handlers.
//
// Injected deps, per function:
//   _memdaRowHistoryForCtmId: CTM_SESSION_ROWS_ENABLED, _fetchSessionMessagesArrayOffThread, _fetchMemdaHistoryMetaOffThread, _handleMemdaProjectionReadResult, _loadMemdaHistoryOffThread, _noteMemdaHistoryReadMiss, _offthreadRead, _resolveMemdaHistorySource, _scheduleMemdaSessionRowsCatchUp, _memdaHistoryMigrationRuntime, _memdaHistoryWindowBreaker, _memdaSessionRowsFreshness, catchUpKind, classifyReadPoolMiss, dbModule, errorSink, isRenderableMemdaHistoryWindow, recordSessionDiagnostic, rowCursorRegistry, memdaConversationCacheFreshness
//   _memdaHistoryForReview: (none)
//   _appendMemdaUserRowAtSubmit: _notifyConversationUpdated, _runCtmDbWorkerOp, memdaTranscript
//   _memdaProgressTranscriptPart: redactSecrets
//
// Mutable module state: _memdaHistoryMigrationRuntime is a server.js
// `let` reassigned during boot, so it is injected as a GETTER -- never a copy. No moved body
// ASSIGNS a server.js top-level binding, so this seam carries no get/set pair. Every other dep is
// a by-value reference (all declared before the seam's configure() call). Calls between the moved
// functions stay direct (no `_deps.`): _appendMemdaUserRowAtSubmit calls _memdaHistoryForReview.

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

// Memda chat history from CTM's durable per-message store (session_message_rows), keyed on the
// CANONICAL ctmSessionId (one id; no agentSessionId/ctmSessionId split that drifts). Returns the
// review-shaped messages when rows are present and fresh vs the live JSONL (a cheap file-size
// metadata check on the same canonical id; no provider JSONL body parse). Projection admission
// controls branch mode only: stale/invalid manifests still return complete row pages for audit-mode
// rendering. This is the post-blob-retirement display source of truth.
async function _memdaRowHistoryForCtmId(source, {
  offset = 0,
  limit = 0,
  before = '',
  afterCursor = '',
  around = '',
  after = '',
  projectionEpoch = 0,
  orderingEpoch = 0,
  allowStale = false,
  budget = null,
  budgetRung = 'window',
} = {}) {
  if (!_deps.CTM_SESSION_ROWS_ENABLED || !source?.ctmSessionId) return { __miss: 'meta_unavailable' };
  try {
    const id = source.ctmSessionId;
    const rowFreshness = _deps._memdaSessionRowsFreshness(source);
    _deps._memdaHistoryMigrationRuntime?.raisePriority(id, 0);
    let selectedWindow = null;
    if (limit > 0) {
      const windowTimeoutMs = budget ? budget.timeoutFor(budgetRung) : 8_000;
      if (windowTimeoutMs <= 0) return { __miss: 'budget_exhausted' };
      selectedWindow = await _deps._offthreadRead({
        breaker: _deps._memdaHistoryWindowBreaker,
        op: 'getMemdaHistoryWindow',
        timeoutMs: windowTimeoutMs,
        requestClass: 'interactive',
        strictTimeout: true,
        payload: {
          dbPath: _deps.dbModule.getDbPath(),
          sessionId: id,
          offset,
          limit,
          before,
          afterCursor,
          around,
          after,
          projectionEpoch,
          orderingEpoch,
          // This is an authority grant, not a display preference: only the exact source-cursor
          // proof may let the rich structured projection supersede the canonical text view.
          preferRichProjection: rowFreshness.fresh,
          telemetryReason: 'memda-history-window',
        },
        onSuccess: (result) => result,
        onFail: (error) => {
          const reason = _deps.classifyReadPoolMiss(error);
          _deps._noteMemdaHistoryReadMiss(error);
          _deps.errorSink.report('memda-history:window-read', error, { sessionId: id, reason });
          return { __miss: reason };
        },
      });
      if (selectedWindow?.__miss) return selectedWindow;
      // Active, partial-v2, AND active structured-projection pages are self-proving through the
      // cutover ledger and exact v2 cursor. They bypass legacy row/file freshness, which is no
      // longer an authority after activation, but a measured source-cursor lag still keeps the
      // page in catch-up lifecycle. 'structured-projection' (memda-history-source-selection.js)
      // is granted ONLY when the cutover is 'active' and the exact v2 cursor already proved
      // coverage (options.preferRichProjection === true), so it is exactly as self-proving as a
      // plain 'v2' window -- it was falling through to the legacy gates below,
      // which compare a row-store byte count against the growing jsonl and false-positive
      // 'freshness_gate' during any running turn.
      if (selectedWindow?.sourceAuthority === 'v2'
          || selectedWindow?.sourceAuthority === 'v2-partial'
          || selectedWindow?.sourceAuthority === 'structured-projection') {
        // A v2 window still importing (kind 'partial') is a real miss and
        // falls to the stale lane exactly as before. A merely LAGGING v2 window (kind 'lag')
        // is not a miss -- it is complete-to-its-cursor history that carries its own
        // catch-up lifecycle markers so the caller can serve it from THIS read, without a
        // second stale-lane read, an unconditional catch-up import, or a degraded diagnostic.
        // catchUpKind returns 'none' for 'structured-projection' (it only classifies 'v2'/
        // 'v2-partial'), so it is always served as a normal settled page here -- correct, since
        // the rich projection is only granted when rows are already proven fresh.
        const kind = _deps.catchUpKind(selectedWindow, rowFreshness);
        if (kind === 'partial' && !allowStale) return { __miss: 'freshness_gate' };
        if (kind === 'lag') {
          selectedWindow.catchingUp = true;
          selectedWindow.lag = {
            bytes: rowFreshness.lagBytes,
            seconds: rowFreshness.lagSeconds,
            state: 'rows_behind_cursor',
          };
        }
        // A structured-projection window is where the inline repair manifest / forced
        // structural rebuild lives (_handleMemdaProjectionReadResult) -- the legacy path below
        // used to call it for every serve; preserve that here since this window no longer
        // reaches the legacy path at all. A plain v2 window never called it and still doesn't.
        if (selectedWindow?.sourceAuthority === 'structured-projection') {
          await _deps._handleMemdaProjectionReadResult(id, selectedWindow);
        }
        // memda-history-source-selection.js: a proven-empty v2 window vs a non-empty transcript is the wedge this change fixes.
        if (require('./env-flags').boolFlag('CTM_MEMDA_SOURCE_AUTHORITY', true)) { const emptyMiss = await require('./memda-history-source-selection').detectMemdaProjectionEmptyMiss(selectedWindow, source, _deps._resolveMemdaHistorySource, _deps._scheduleMemdaSessionRowsCatchUp, _deps.recordSessionDiagnostic, allowStale ? _deps._loadMemdaHistoryOffThread : null); if (emptyMiss) return emptyMiss; }
        // This early v2/structured-projection branch's own non-renderable label --
        // NOT the legacy meta_unavailable sites below, which stay untouched.
        return _deps.isRenderableMemdaHistoryWindow(selectedWindow)
          ? selectedWindow : { __miss: 'window_unrenderable' };
      }
    }
    // This legacy row/file-size freshness gate only runs for a session
    // whose v2 cutover is NOT active (sourceAuthority 'legacy' or no v2 authority at all) --
    // that is import-incomplete, not lag, and is unaffected by catch-up kinds. Once
    // cutover is active, the v2 cursor (or structured-projection's cursor-proven coverage,
    // above) is the sole authority; this file_size-vs-jsonlSize comparison is stale evidence
    // that would false-positive 'freshness_gate' while the jsonl keeps growing mid-turn.
    const cursor = _deps.rowCursorRegistry.get(source.agentSessionId || source.chatSessionId || id)
      || _deps.rowCursorRegistry.get(id);
    if (!allowStale && (!cursor || !rowFreshness.fresh)) return { __miss: 'freshness_gate' };
    const fileStat = cursor
      ? { size: Math.max(0, Number(cursor.jsonlSize || 0)), mtimeMs: Number(cursor.jsonlMtimeMs || 0) }
      : null;
    const metaTimeoutMs = budget ? budget.timeoutFor('meta') : 2_500;
    const meta = await _deps._fetchMemdaHistoryMetaOffThread(id, metaTimeoutMs);
    if (meta?.__miss) return meta;
    if (!meta) return { __miss: 'meta_unavailable' };
    if (!allowStale && !_deps.memdaConversationCacheFreshness(meta, source, fileStat).fresh) {
      return { __miss: 'freshness_gate' };
    }
    if (limit > 0) {
      await _deps._handleMemdaProjectionReadResult(id, selectedWindow);
      return _deps.isRenderableMemdaHistoryWindow(selectedWindow)
        ? selectedWindow : { __miss: 'meta_unavailable' };
    }
    // Legacy callers still request a full array. Probe projection truth through the same
    // off-thread reader before serving it so this path participates in read repair without
    // unconditionally spending a repair-budget slot for healthy sessions.
    const projectionProbe = await _deps._offthreadRead({
      breaker: _deps._memdaHistoryWindowBreaker,
      op: 'getMemdaHistoryWindow',
      timeoutMs: budget ? Math.max(250, budget.timeoutFor(budgetRung)) : 2500,
      requestClass: 'interactive',
      strictTimeout: true,
      payload: {
        dbPath: _deps.dbModule.getDbPath(),
        sessionId: id,
        offset: 0,
        limit: 1,
        telemetryReason: 'memda-history-full-array-projection-probe',
      },
      onSuccess: (result) => result,
      onFail: (error) => {
        const reason = _deps.classifyReadPoolMiss(error);
        _deps.errorSink.report('memda-history:full-array-projection-probe', error, {
          sessionId: id,
          reason,
        });
        return { __miss: reason };
      },
    });
    if (!projectionProbe?.__miss) await _deps._handleMemdaProjectionReadResult(id, projectionProbe);
    const rows = await _deps._fetchSessionMessagesArrayOffThread(id, {
      allowMainFallback: false,
      reason: 'memda-row-history',
      // This is the Memda resume/attach path -- a live-connected
      // viewer is waiting on this exact array. Background readers of the same helper
      // (standup summary's cursor-local-store/direct-conversation/cache-detailed
      // reasons) intentionally do not pass this.
      requestClass: 'interactive',
    });
    return Array.isArray(rows) && rows.length > 0 ? rows : { __miss: 'meta_unavailable' };
  } catch (error) {
    _deps._noteMemdaHistoryReadMiss(error);
    return { __miss: _deps.classifyReadPoolMiss(error) };
  }
}

function _memdaHistoryForReview(history) {
  // Shared lib shaper: the targeted memda importer (api-prompts) writes rows
  // through the SAME projection, so the render store has a single schema.
  return require('./memda-ctm-history').memdaHistoryForReview(history);
}

// Append ONE review-shaped user row to session_message_rows, under the
// canonical ctm id, at Memda prompt SUBMIT time — before the turn runs. Without this the
// durable row store has no trace of the current turn (and, after a restart, no trace of the
// session at all) until the turn-close sync (_syncMemdaDurableRowsAfterTurn) or a cold
// rebuild runs, so a client that (re)attaches mid-turn sees nothing even after the turn
// finishes. Projects the just-appended user JSONL record through the SAME
// _memdaHistoryForReview shaper every other rows-writer uses, so identity (message_uuid) and
// shape match a later full re-projection and the two writes dedupe cleanly. The DB-owner
// worker is the only commit path; failure records freshness debt and the turn-close sync heals it.
function _appendMemdaUserRowAtSubmit(session, userAppend) {
  if (!session || !session.id || !userAppend || !userAppend.record) return;
  const record = userAppend.record;
  const historyItem = {
    role: 'user',
    content: _deps.memdaTranscript.extractText(record.message && record.message.content),
    timestamp: record.timestamp || 0,
    uuid: record.uuid || undefined,
    parentUuid: record.parentUuid != null ? record.parentUuid : undefined,
  };
  if (record.branchEdit === true || record.forkedFromMessageId || record.branchId) {
    historyItem.metadata = {
      branchEdit: record.branchEdit === true,
      forkedFromMessageId: String(record.forkedFromMessageId || ''),
      branchId: String(record.branchId || ''),
    };
  }
  if (record.attachments) historyItem.attachments = record.attachments;
  let reviewRows;
  try {
    reviewRows = _memdaHistoryForReview([historyItem]);
  } catch (e) {
    console.error('[memda-session] user-row projection error:', e.message);
    return;
  }
  if (!Array.isArray(reviewRows) || reviewRows.length === 0) return;
  const sessionId = session.id;
  const row = reviewRows[0];
  const appendEvidence = {
    locator: String(userAppend.filePath || ''),
    byteStart: Math.max(0, Number(userAppend.offset || 0)),
    byteEnd: Math.max(0, Number(userAppend.offset || 0) + Number(userAppend.bytes || 0)),
    uuid: String(userAppend.uuid || record.uuid || ''),
  };
  const afterAppend = (res) => {
    if (res && res.ok && !res.skipped) {
      _deps._notifyConversationUpdated(sessionId, { reason: 'memda-user-submit', inserted: 1 });
    }
  };
  _deps._runCtmDbWorkerOp('appendMemdaUserRow', {
    sessionId,
    logicalSessionKey: session.chatSessionId || session.agentSessionId || sessionId,
    row,
    appendEvidence,
  }, { priority: 'urgent', timeoutMs: 15 * 1000 })
    .then(afterAppend)
    .catch((err) => {
      // Worker unavailability creates durable catch-up debt; never activate a main-thread writer.
      if (err && err.code !== 'CTM_DB_OWNER_WORKER_DEGRADED') {
        console.error('[memda-session] off-thread user-row append failed:', err.message);
      }
    });
}

function _memdaProgressTranscriptPart(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'thinking') {
    return {
      partType: 'thinking',
      data: { turn: event.turn || null, text: typeof event.text === 'string' ? event.text : '' },
    };
  }
  // text_delta/reasoning_delta are durably written by Memda's embedded stream
  // processor. This mirror must not add a second writer for those event types.
  if (event.type === 'model_selected') {
    return {
      partType: 'model',
      data: {
        model: event.model || event.model_id || '',
        provider: event.provider || '',
      },
    };
  }
  if (event.type === 'tool_call') {
    // The stream processor re-emits raw events whose call fields live under
    // event.data — reading only the top level wrote one EMPTY tool_call twin
    // per narration/thinking part (junk "tool" rows on reload).
    const call = event.data && typeof event.data === 'object' ? event.data : {};
    const id = event.id || event.tool_call_id || event.toolCallId
      || call.id || call.tool_call_id || call.toolCallId || '';
    const name = event.name || event.tool || call.name || call.tool || '';
    const input = event.input || event.arguments || call.input || call.args || null;
    const summary = event.summary || call.summary || '';
    if (!id && !name && input == null && !summary) return null;
    return {
      partType: 'tool_call',
      data: { id, name, input, summary },
    };
  }
  if (event.type === 'tool_result') {
    const call = event.data && typeof event.data === 'object' ? event.data : {};
    return {
      partType: 'tool_result',
      data: {
        id: event.id || event.tool_call_id || event.toolCallId
          || call.id || call.tool_call_id || call.toolCallId || '',
        name: event.name || event.tool || call.name || call.tool || '',
        result: event.result || event.output || call.result || call.output || '',
        summary: event.summary || call.summary || '',
        error: event.error || call.error || null,
      },
    };
  }
  if (event.type === 'skill_loaded' || event.type === 'skill_load_failed') {
    return {
      partType: event.type,
      data: {
        skill: event.skill || event.input?.skill_name || '',
        input: event.input || event.args || null,
        summary: event.summary || '',
        source: event.source || '',
        prefix: event.prefix || '',
        agentType: event.agentType || event.agent_type || '',
        error: event.error || '',
      },
    };
  }
  if (event.type === 'coding_summary') {
    const activity = event.activity && typeof event.activity === 'object'
      ? {
          toolCount: Number(event.activity.toolCount || 0),
          sources: Array.isArray(event.activity.sources)
            ? event.activity.sources.slice(0, 12).map((source) => ({
                tool: String(source && source.tool || ''),
                detail: String(source && source.detail || ''),
              })).filter((source) => source.tool || source.detail)
            : [],
        }
      : null;
    // Deterministic actionable summary (status · changed files · preview URLs
    // and read-only activity/source evidence).
    // Persisted so the pinned summary card survives a reload — attached to the
    // turn's assistant message during history assembly (memda-ctm-history.js).
    return {
      partType: 'coding_summary',
      data: {
        status: event.status || '',
        reason: event.reason || '',
        verified: !!event.verified,
        cwd: event.cwd || '',
        changedFiles: Array.isArray(event.changedFiles) ? event.changedFiles : [],
        previewUrls: Array.isArray(event.previewUrls) ? event.previewUrls : [],
        activity,
      },
    };
  }
  if (event.type === 'retry') {
    const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
    return {
      partType: 'status',
      data: {
        type: 'retry',
        status: 'retrying',
        message: event.message || '',
        step: event.step,
        channel: detail.channel || event.channel || '',
        attempt: Number(detail.attempt || event.attempt || 0),
        stepMax: Number(detail.stepMax || 0),
        runRetries: Number(detail.runRetries || 0),
        runMax: Number(detail.runMax || 0),
        delayMs: Number(detail.delayMs || 0),
        deadlineMs: Number(detail.deadlineMs || 0),
      },
    };
  }
  if (event.type === 'slow_provider') {
    const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
    return {
      partType: 'status',
      data: {
        type: 'slow_provider',
        status: 'waiting',
        message: event.message || '',
        provider: event.provider || '',
        model: event.model || '',
        kind: detail.kind || '',
        elapsedMs: Number(detail.elapsedMs || 0),
        thresholdMs: Number(detail.thresholdMs || 0),
        timeoutMs: Number(detail.timeoutMs || 0),
      },
    };
  }
  if (event.type === 'provider_attempt_error') {
    return {
      partType: 'provider_attempt_error',
      data: {
        attempt: Number(event.attempt || 0),
        message: event.message || event.error || 'Provider attempt failed',
        rawError: event.rawError || '',
        providerError: event.providerError || null,
        messageId: event.messageId || '',
        threadId: event.threadId || '',
        turnId: event.turnId || '',
      },
    };
  }
  if (event.type === 'cancelled') return { partType: 'cancelled', data: {} };
  // The codex
  // CLI-fallback lane (packages/agent/agent-runners/codex.js) now streams its own progress
  // during the run instead of staying silent until exit — without a mapping here
  // those events were broadcast live (see emitMemdaProgress's unconditional
  // broadcastToSession above) but never durably written, so a reload lost them.
  // Reuse the SAME tool_call/tool_result partTypes the 'tool_call'/'tool_result'
  // branches above already render, rather than inventing a parallel card shape.
  if (event.type === 'cli_fallback_tool') {
    const toolCall = event.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
    const id = String(toolCall.toolCallId || toolCall.id || '');
    const name = String(toolCall.name || 'cli.tool');
    if (toolCall.status === 'in_progress') {
      return { partType: 'tool_call', data: { id, name, input: toolCall.input || null, summary: `Running ${name}` } };
    }
    const failed = toolCall.status === 'failed';
    // Security follow-up: raw CLI tool output can echo back
    // credentials (a captured header, a token the tool was passed) — scrub
    // before this reaches the durable transcript, same as the failureDetail
    // sink already does on the memda side.
    const output = _deps.redactSecrets(toolCall.result && typeof toolCall.result === 'object' ? String(toolCall.result.output || '') : '');
    return {
      partType: 'tool_result',
      data: {
        id,
        name,
        result: output,
        summary: `${failed ? 'Failed' : 'Completed'} ${name}`,
        error: failed ? output : null,
      },
    };
  }
  // A "Reconnecting..." notice is a transient CLI-transport retry, not a failure
  // (see the codex `exec --json` contract note in agent-runners/codex.js) — surface
  // it via the same 'status' partType the existing 'retry'/'slow_provider' branches
  // above already use. Security follow-up: the notice text is raw CLI error
  // output (which can embed a credential verbatim) — scrub before slicing/persisting.
  if (event.type === 'cli_fallback_notice') {
    return {
      partType: 'status',
      data: {
        type: 'cli_fallback_notice',
        status: 'waiting',
        message: _deps.redactSecrets(String(event.message || '')).slice(0, 500),
        phase: event.phase || '',
      },
    };
  }
  // The CLI-fallback lane's final agent_message, narrated as it arrives. This is
  // NOT the durable answer-writing path (the coding turn's normal completion
  // machinery still writes the turn's actual assistant message/coding_summary) —
  // it is a live narration marker so the UI stops looking silent for the whole
  // run, matching what the in-process (text_delta) lane already provides.
  // Security follow-up: scrub before slicing/persisting, same reasoning as above.
  if (event.type === 'cli_fallback_message') {
    return {
      partType: 'status',
      data: {
        type: 'cli_fallback_message',
        status: 'done',
        message: _deps.redactSecrets(String(event.text || '')).slice(0, 2000),
        phase: event.phase || '',
      },
    };
  }
  return null;
}
module.exports = {
  configure,
  _memdaRowHistoryForCtmId,
  _memdaHistoryForReview,
  _appendMemdaUserRowAtSubmit,
  _memdaProgressTranscriptPart,
};
