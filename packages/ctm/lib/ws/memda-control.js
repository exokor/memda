'use strict';

// The Memda
// message/history/permission/model-preference cluster out of server.js's
// monolithic `_wsMessageHandler` switch;
// mirrors the other extracted WS handler groups — see the comment on
// lib/ws/state-sync.js for the exact convention. Owns: 'memda-message',
// 'memda-history-request', 'memda-history-reproject',
// 'memda-history-repair-metrics', 'memda-cancel',
// 'memda-permission-response', 'model-change'.
//
// 'memda-history-request', 'memda-cancel', 'memda-permission-response' are
// one-line delegates to a top-level server.js function taking (socket, msg)
// — same dispatch-only pattern as lib/ws/lifecycle.js's 'kill'. The rest are
// verbatim-moved case bodies: every top-level server.js dependency threaded
// through configure() by its original name, `sessions.get(x)` ->
// `ctx.getSession(x)`, every socket reference rewritten to `ctx.ws` inline.

const { registerWsHandlers } = require('../ws-router');

let _deps = null;

function configure({
  handleMemdaMessage,
  handleMemdaHistoryRequest,
  recordSessionDiagnostic,
  _scheduleMemdaProjectionRepair,
  _sendMemdaHistoryReply,
  memdaHistoryRepairMetrics,
  handleMemdaCancel,
  handleMemdaPermissionResponse,
  _persistMemdaSessionModelPreference,
} = {}) {
  _deps = {
    handleMemdaMessage,
    handleMemdaHistoryRequest,
    recordSessionDiagnostic,
    _scheduleMemdaProjectionRepair,
    _sendMemdaHistoryReply,
    memdaHistoryRepairMetrics,
    handleMemdaCancel,
    handleMemdaPermissionResponse,
    _persistMemdaSessionModelPreference,
  };
}

async function handleMemdaMessageDispatch(ctx, msg) {
  try {
    return await _deps.handleMemdaMessage(ctx.ws, msg);
  } catch (error) {
    error.ctmRequestMessage = msg;
    throw error;
  }
}

function handleMemdaHistoryReproject(ctx, msg) {
  const repairRequestId = Math.max(0, Number(msg.requestId) || 0);
  if (!repairRequestId) {
    _deps.recordSessionDiagnostic(String(msg.id || ''), 'memda-history-reproject-invalid', {
      reason: 'missing_request_id',
    });
    return;
  }
  _deps._scheduleMemdaProjectionRepair(
    msg.id,
    'memda-history-client-reproject',
    {
      force: true,
      onResult: (result) => {
        if (ctx.ws.readyState !== 1) return;
        _deps._sendMemdaHistoryReply(ctx.ws, JSON.stringify({
          type: 'memda-history-reproject-result',
          id: String(msg.id || ''),
          requestId: repairRequestId,
          ...result,
        }), String(msg.id || ''));
      },
    },
  );
}

function handleMemdaHistoryRepairMetrics(ctx, msg) {
  _deps.memdaHistoryRepairMetrics.record(msg.counters);
}

async function handleModelChange(ctx, msg) {
  // Memda sessions: persist the model preference. Every other session type is refused below.
  if (!msg.id) return;
  const session = ctx.getSession(msg.id);
  if (!session) return;
  const hasModelField = Object.prototype.hasOwnProperty.call(msg, 'model_id')
    || Object.prototype.hasOwnProperty.call(msg, 'model');
  if (session.type === 'memda' && hasModelField) {
    // The picker waits on an explicit verdict for THIS request (client_request_id), so a
    // failed save never leaves the UI showing a model the server did not accept.
    const result = (ok, error) => {
      if (ctx.ws.readyState !== 1) return;
      ctx.send(JSON.stringify({
        type: 'model-change-result',
        id: msg.id,
        client_request_id: msg.client_request_id || null,
        ok,
        ...(ok ? {} : { error }),
      }));
    };
    try {
      await _deps._persistMemdaSessionModelPreference(session, {
        ...msg,
        source: msg.source || 'user',
        pinned: msg.pinned !== false,
      });
      result(true);
    } catch (e) {
      if (ctx.ws.readyState === 1) {
        ctx.send(JSON.stringify({
          type: 'toast',
          level: 'error',
          message: `Could not save Memda model preference: ${e.message}`,
        }));
      }
      result(false, e.message);
    }
    return;
  }
  if (session.type === 'memda') return; // a Memda message with no model field is still a no-op
  // Claude / Codex / shell tabs: CTM no longer types /model into the PTY or records a "takes effect
  // next session" preference (both removed). A real lead switch is a request the server confirms from the CLI's own next turn.
  if (ctx.ws.readyState === 1) {
    ctx.send(JSON.stringify({
      type: 'toast',
      level: 'error',
      message: 'Changing a Claude or Codex model now restarts the tab in place: use POST /api/sessions/:id/lead-model.',
    }));
  }
}

function register() {
  registerWsHandlers('memda-control', {
    'memda-message': async (ctx, msg) => handleMemdaMessageDispatch(ctx, msg),
    'memda-history-request': async (ctx, msg) => _deps.handleMemdaHistoryRequest(ctx.ws, msg),
    'memda-history-reproject': async (ctx, msg) => handleMemdaHistoryReproject(ctx, msg),
    'memda-history-repair-metrics': async (ctx, msg) => handleMemdaHistoryRepairMetrics(ctx, msg),
    'memda-cancel': async (ctx, msg) => _deps.handleMemdaCancel(ctx.ws, msg),
    'memda-permission-response': async (ctx, msg) => _deps.handleMemdaPermissionResponse(ctx.ws, msg),
    'model-change': async (ctx, msg) => handleModelChange(ctx, msg),
  });
}

module.exports = { configure, register, handleModelChange };
