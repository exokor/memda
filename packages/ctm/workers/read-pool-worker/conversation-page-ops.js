'use strict';

// Conversation page projection, export and history rendering.
// The worker supplies its live read handles, transfer helpers and cancellation callbacks.
// This module owns no database connection, worker state or additional cache.

async function runConversationProjectionOp(op, payload, task, {
  _assertTaskLive,
  _readSessionImageRefs,
  _readonlyDb,
  _readonlyDomainDb,
  _readonlyRoutedDb,
  _transferBuffer,
  _transferJson,
  historyReaderContext,
}) {
  switch (op) {

    case 'loadCursorConversation': {
      // Phase 3: run the cursor blob-graph enumeration + reconstruction OFF the main event
      // loop (the cold cache-miss path; steady state is served from session_message_rows).
      // Worker-safe: cursor-conversation-store uses only better-sqlite3 (readonly) + fs/path.
      const cs = require("../../lib/cursor-conversation-store");
      const store = cs.loadCursorConversationForSession(payload.options || {});
      if (!store || !Array.isArray(store.messages)) return _transferJson({ store: null });
      return _transferJson({
        store: {
          messages: store.messages,
          agentId: store.agentId || '',
          name: store.name || '',
          workspacePath: store.workspacePath || '',
          lastUsedModel: store.lastUsedModel || '',
          createdAtMs: store.createdAtMs || 0,
          storeDbPath: store.storeDbPath || '',
        },
      });
    }

    case 'computeUserPromptIndex': {
      // Run the Queue Builder prompt-index compute (indexed SELECT of user rows + sort +
      // exclusions + sha1-per-prompt summary) off the main event loop. Measured at 3–20ms
      // even on a 2315-prompt / 1.5MB session — a bounded indexed read, NOT the ~460ms the
      // old note claimed (that conflated read-pool queue wait with compute). Classified LIGHT
      // in read-pool-client so it never queues behind the heavy parses. Same logic as the
      // main-thread fallback (shared module). Inputs resolved on main.
      const { computeUserPromptIndex } = require("../../lib/session-prompt-index");
      const roDb = _readonlyDb(payload.dbPath);
      // resolveInputs: resolve the 3 inputs (sourceIds/exclusions/codex-source) HERE on the
      // read-pool thread instead of on main — that cold per-session resolution is the
      // apiSessionPrompts restore-storm freeze. Echo the resolved sourceIds back so main can
      // run its post-compute stream-tail merge without re-resolving. When the flag is off,
      // main still passes the inputs (legacy path) — same shared compute either way.
      // NB: this op returns a plain OBJECT (structured-cloned to main), NOT the __transfer byte
      // protocol the sibling buildSessionMessages* ops use. That is deliberate and measured: those
      // ops ship bytes STRAIGHT to the HTTP client (no main-thread parse), whereas this result is
      // CONSUMED on main (stream-tail merge + cache). For a main-consumed result, structured-clone
      // deserialize (v8.deserialize) is ~1.5-1.7x FASTER on the loop than JSON.parse of transferred
      // bytes (benchmarked: 300 prompts 0.070ms vs 0.112ms; 3115 prompts 0.658ms vs 1.116ms), and
      // the payload is already preview-sized after the source-side truncation. Byte transfer here
      // would be a net main-thread regression, so we keep the structured clone.
      if (payload.resolveInputs) {
        const { resolvePromptIndexInputs } = require("../../lib/prompt-index-inputs");
        // resolvePromptIndexInputs reads agent_sessions (CORE) — use a flip-aware routed handle so
        // it hits core.db post-flip (roDb above stays base for the firehose session_message_rows read).
        const inputs = resolvePromptIndexInputs(_readonlyRoutedDb(payload.dbPath), payload.sessionId);
        const result = computeUserPromptIndex(roDb, {
          sourceIds: inputs.sourceIds || [],
          exclusionRows: inputs.exclusionRows || [],
          filterCodexSynthetic: inputs.filterCodexSynthetic === true,
        });
        result._resolvedSourceIds = inputs.sourceIds || [];
        result._resolvedExclusionRows = inputs.exclusionRows || [];
        result._resolvedFilterCodexSynthetic = inputs.filterCodexSynthetic === true;
        return _transferJson(result);
      }
      return _transferJson(computeUserPromptIndex(roDb, {
        sourceIds: payload.sourceIds || [],
        exclusionRows: payload.exclusionRows || [],
        filterCodexSynthetic: payload.filterCodexSynthetic === true,
      }));
    }

    case 'projectSessionMessagesPage': {
      // Off-thread the apiSessionMessages PROJECTION (stream-tail merge + exclusions + image-refs)
      // over an already-fetched page — the last ~1.8-2.0s main-loop block on large conversations.
      // Pure module, the SAME code as the on-main fallback (parity by construction). All inputs
      // (the stream-event snapshot, exclusion rows, codex flag, image manifests) are resolved on
      // the main thread and passed in. LIGHT — bounded ≤page projection, latency-sensitive.
      const proj = require("../../lib/session-messages-projection");
      let imageManifests = payload.imageManifests || null;
      if (!imageManifests && payload.sessionId && payload.sessionImagesDir) {
        imageManifests = await _readSessionImageRefs(payload.sessionImagesDir, payload.sessionId, payload.imageOwnerInstanceId || '');
      }
      return _transferJson(proj.projectSessionMessagesPage({
        baseMessages: payload.baseMessages || [],
        streamEvents: payload.streamEvents || [],
        skipStreamTail: payload.skipStreamTail === true,
        exclusionRows: payload.exclusionRows || [],
        filterCodexSynthetic: payload.filterCodexSynthetic === true,
        imageManifests,
        allowEmptyBase: payload.allowEmptyBase !== false,
      }));
    }

    case 'buildSessionExportResponse': {
      const smp = require("../../lib/session-messages-page");
      const projection = require("../../lib/session-messages-projection");
      const exporter = require("../../lib/message-export");
      const d = _readonlyDb(payload.dbPath);
      const messages = payload.rowSourceId
        ? smp.getMessagesArray(d, { sessionId: payload.rowSourceId })
        : [];
      if (!Array.isArray(messages) || messages.length === 0) return { empty: true };
      const visible = projection.applyExclusions(messages, {
        exclusionRows: payload.exclusionRows || [],
        filterCodexSynthetic: payload.filterCodexSynthetic === true,
      });
      const format = exporter.resolveFormat(payload.format);
      if (!format) {
        const error = new Error('invalid export format');
        error.code = 'CTM_EXPORT_FORMAT_INVALID';
        throw error;
      }
      const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
      let body;
      if (format.ext === 'md') body = exporter.toMarkdown(visible, meta);
      else if (format.ext === 'json') body = exporter.toJson(visible, meta);
      else body = exporter.toHtml(visible, meta);
      return _transferBuffer(Buffer.from(body, 'utf8'));
    }
  }
  throw new Error(`Unsupported conversation-page operation: ${op}`);
}

async function runConversationPageOp(op, payload, task, {
  _assertTaskLive,
  _readSessionImageRefs,
  _readonlyDb,
  _readonlyDomainDb,
  _readonlyRoutedDb,
  _transferBuffer,
  _transferJson,
  historyReaderContext,
}) {
  switch (op) {

    case 'buildConversationPageV4': { const imageManifests = (payload.sessionImagesDir && payload.imageSessionId) ? await _readSessionImageRefs(payload.sessionImagesDir, payload.imageSessionId, payload.imageOwnerInstanceId || '') : null; const out = require("../../lib/conversation-page-v4").runWorkerOp(_readonlyDb(payload.dbPath), { ...payload, imageManifests }, historyReaderContext); if (out.error) return out; return _transferBuffer(out.body, out.metadata); }

    case 'getMemdaHistoryWindow': {
      // Memda clients request a bounded newest page but also need a compact all-user prompt
      // index for navigation. Build both on the readonly worker without materializing the full
      // message object array in the main isolate.
      // The concrete producer owns the ONE snapshot around the content read and
      // the optional namespace read. The bootstrap identity is this worker module's OWN immutable
      // `historyReaderContext` (captured once from workerData) — never a request payload field.
      const { getMemdaHistoryPage } = require("../../lib/session-messages-page");
      return _transferJson(getMemdaHistoryPage(_readonlyDb(payload.dbPath), payload, historyReaderContext));
    }

    case 'readConversationImportDiagnostics': {
      const { readConversationImportDiagnostics } = require("../../lib/conversation-import-diagnostics");
      const baseDb = _readonlyDb(payload.dbPath);
      return _transferJson(readConversationImportDiagnostics(baseDb, {
        coreDb: _readonlyDomainDb(payload.dbPath, 'core') || baseDb,
        sourceId: payload.sourceId,
        limit: payload.limit,
      }));
    }
  }
  throw new Error(`Unsupported conversation-page operation: ${op}`);
}

async function runHistoryRenderOp(op, payload, task, {
  _assertTaskLive,
  _readSessionImageRefs,
  _readonlyDb,
  _readonlyDomainDb,
  _readonlyRoutedDb,
  _transferBuffer,
  _transferJson,
  historyReaderContext,
}) {
  switch (op) {

    case 'renderRolloutHistory': {
      // The adaptive tail window preserves the newer bounded-fetch optimization while keeping
      // every SQLite read, render pass, and line-cap operation off the main event loop.
      const { renderRolloutHistoryTail } = require("../../lib/rollout-history-render");
      // Worker-measured render time — excludes read-pool
      // queueing/IPC, so it reflects the actual SQLite-read + render-pass cost threaded back
      // to the `codex-rollout-history-composed` diagnostic. Telemetry-only: this field is
      // additive on the worker→main IPC result and is never forwarded to any client payload.
      const _wp0RenderStart = Date.now();
      const _wp0Rendered = renderRolloutHistoryTail({
        db: _readonlyDb(payload.dbPath),
        rowSourceId: payload.rowSourceId,
        agentType: payload.agentType,
        cols: payload.cols,
        cliVersion: payload.cliVersion || '',
        lineCap: payload.historyLineCap,
        historyRenderFidelity: payload.historyRenderFidelity !== false,
        seedMsgs: payload.seedMsgs,
        minSeedMessages: payload.minSeedMessages,
        maxMessages: payload.messageLimit,
        // True store depth, threaded from the main
        // process's rowBase.count — see lib/rollout-history-render.js for how it grounds
        // the elided-messages marker instead of the render-window's own page total.
        rowBaseCount: payload.rowBaseCount,
      });
      return _transferJson({ ..._wp0Rendered, workerRenderMs: Date.now() - _wp0RenderStart });
    }

    case 'renderRolloutHistoryWindow': {
      const { renderRolloutHistoryTail } = require("../../lib/rollout-history-render");
      const _windowRenderStart = Date.now();
      const _windowRendered = renderRolloutHistoryTail({
        db: _readonlyDb(payload.dbPath),
        rowSourceId: payload.rowSourceId,
        agentType: payload.agentType,
        cols: payload.cols,
        cliVersion: payload.cliVersion || '',
        lineCap: payload.historyLineCap,
        historyRenderFidelity: payload.historyRenderFidelity !== false,
        seedMsgs: payload.seedMsgs,
        minSeedMessages: payload.minSeedMessages,
        maxMessages: payload.messageLimit,
        rowBaseCount: payload.rowBaseCount,
        fromMessageOffset: payload.fromMessageOffset,
      });
      return _transferJson({ ..._windowRendered, workerRenderMs: Date.now() - _windowRenderStart });
    }
    case 'readTranscriptHistoryWindow': {
      const { getTranscriptHistoryWindow } = require("../../lib/transcript-history-window");
      const result = getTranscriptHistoryWindow(_readonlyRoutedDb(payload.dbPath), { sessionId: payload.sessionId, provider: payload.provider,
        direction: payload.direction, cursor: payload.cursor,
        anchorItemId: payload.anchorItemId, anchorFragmentOffset: payload.anchorFragmentOffset,
        ...(payload.seekRatio !== undefined ? { seekRatio: payload.seekRatio } : {}),
        maxRows: payload.maxRows, maxBytes: payload.maxBytes, cols: payload.cols,
        cursorSecret: payload.cursorSecret,
        tzOffsetMinutes: payload.tzOffsetMinutes,
        cliVersion: payload.cliVersion,
        shouldCancel: () => { _assertTaskLive(task); return false; },
      });
      return _transferJson(result);
    }
  }
  throw new Error(`Unsupported conversation-page operation: ${op}`);
}

module.exports = { runConversationProjectionOp, runConversationPageOp, runHistoryRenderOp };
