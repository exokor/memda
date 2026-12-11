'use strict';

const path = require('node:path');

const { registerApiRoutes, ROUTE_DECLINED } = require('../api-router');
// The cold `lastPrompt` fallback must pick the owner's prompt, not a session-origin row.
const { isOwnerPrompt } = require('../../public/js/core/message-origin');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

async function handleDiagnosticProgress(req, res, url) {
  const diagnosticPort = String(_deps.serverConfig.DEV_CTM_PORT || '');
  if (_deps.serverConfig.CTM_TEST_DIAGNOSTICS !== '1'
    || !diagnosticPort
    || diagnosticPort === '3456'
    || diagnosticPort === '3457') {
    return _deps.sendJsonResponse(res, 404, { ok: false, error: 'not found' });
  }
  if (req.method === 'POST') {
    try {
      const body = await _deps.readJsonRequestBody(req, { limitBytes: 16 * 1024 });
      const sessionId = String(body?.sessionId || '');
      const agentSessionId = String(body?.agentSessionId || '');
      const filePath = path.resolve(String(body?.filePath || ''));
      const dataRoot = await _deps.realpath(path.resolve(String(_deps.serverConfig.CTM_DATA_DIR || '')));
      const realFilePath = await _deps.realpath(filePath);
      if (!sessionId || !agentSessionId || !_deps.getSession(sessionId)
        || !realFilePath.startsWith(`${dataRoot}${path.sep}`)) {
        return _deps.sendJsonResponse(res, 400, { ok: false, error: 'invalid diagnostic stream' });
      }
      _deps.getSessionStream()?.linkSession(sessionId, agentSessionId, realFilePath);
      return _deps.sendJsonResponse(res, 200, { ok: true, linked: true });
    } catch (error) {
      return _deps.sendJsonResponse(res, 400, { ok: false, error: error.message });
    }
  }
  const sessionId = String(url.searchParams.get('sessionId') || '');
  if (!sessionId) {
    return _deps.sendJsonResponse(res, 400, { ok: false, error: 'sessionId is required' });
  }
  const stream = _deps.getSessionStream();
  if (req.method === 'DELETE') {
    return _deps.sendJsonResponse(res, 200, {
      ok: true,
      cleared: stream?.clearReadProgress(sessionId) === true,
    });
  }
  stream?.requestDiagnosticRead(sessionId).catch((error) => {
    _deps.warn(`[session-stream-diagnostic] read failed for ${sessionId.slice(0, 8)}: ${error.message}`);
  });
  return _deps.sendJsonResponse(res, 200, {
    ok: true,
    progress: stream?.getReadProgress(sessionId) || null,
  });
}

function handleStreamStatus(req, res) {
  void req;
  const capture = _deps.getSessionCapture();
  const stream = _deps.getSessionStream();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({
    sessions: capture ? capture.getAllStatuses() : stream ? stream.getAllStatuses() : [],
  }));
}

async function handleSessionDiagnostics(req, res, url, params) {
  void req;
  void url;
  const sessionId = decodeURIComponent(params['1'] || '');
  let durableDiagnostics = [];
  try {
    const result = await _deps.runReadPoolOp('readSessionDiagnostics', {
      dbPath: _deps.dbModule.getDbPath(),
      sessionId,
      limit: 120,
    }, { timeoutMs: 5000, telemetryReason: 'session-diagnostics' });
    durableDiagnostics = Array.isArray(result?.diagnostics) ? result.diagnostics : [];
  } catch (error) {
    void error;
    // Live diagnostics still come from the in-memory ring. Durable history can
    // converge on the next request without escaping to the primary DB handle.
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({
    sessionId,
    diagnostics: _deps.sessionDiagnostics.get(sessionId),
    durableDiagnostics,
    geometry: _deps.sessionGeometryDiagnosticSnapshot(_deps.getSession(sessionId)),
  }));
}

function handleSessionEvents(req, res, url, params) {
  void req;
  const sessionId = params['1'];
  const limit = parseInt(url.searchParams.get('limit') || '50', 10);
  const stream = _deps.getSessionStream();
  if (!stream) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Session stream not initialized' }));
  }
  let agentId = sessionId;
  const ctmSession = _deps.getSession(sessionId);
  if (ctmSession && ctmSession._claudeSessionId) agentId = ctmSession._claudeSessionId;
  const capture = _deps.getSessionCapture();
  const events = capture
    ? capture.getRecentEvents(agentId, limit)
    : stream.getRecentEvents(agentId, limit);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify(events));
}

async function handleSessionSummary(req, res, url, params) {
  void req;
  const sessionId = params['1'];
  const turns = parseInt(url.searchParams.get('turns') || '3', 10);
  const stream = _deps.getSessionStream();
  if (!stream) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Session stream not initialized' }));
  }
  const identity = _deps.resolveSessionTimelineIdentity(sessionId);
  let summary = _deps.hotSummaryForSession(sessionId, turns, identity);
  if (!summary) {
    try {
      const sourceIds = identity.conversationSourceIds?.length
        ? identity.conversationSourceIds
        : [sessionId];
      let dbRow = null;
      for (const sourceId of sourceIds) {
        const candidate = await _deps.fetchSessionConversationMetaOffThread(sourceId);
        if (candidate && (candidate.first_message || candidate.messages_len || candidate.last_user_content)) {
          dbRow = candidate;
          break;
        }
      }
      if (dbRow && (dbRow.first_message || dbRow.messages_len || dbRow.last_user_content)) {
        let lastPrompt = null;
        if (dbRow.messages_len) {
          const recent = await _deps.fetchSessionSummaryPageOffThread(dbRow.ctm_session_id, { limit: 64 });
          const msgs = recent?.messages;
          for (let i = Array.isArray(msgs) ? msgs.length - 1 : -1; i >= 0; i--) {
            const message = msgs[i];
            if (!message || message.role !== 'user' || !isOwnerPrompt({ role: 'user', text: message.text || '' })) continue;
            const cleaned = stream._cleanUserText(message.text || '');
            if (cleaned) {
              lastPrompt = cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
              break;
            }
          }
        }
        if (!lastPrompt && dbRow.last_user_content) {
          lastPrompt = stream._cleanUserText(dbRow.last_user_content) || lastPrompt;
        }
        if (!lastPrompt && dbRow.first_message) {
          lastPrompt = stream._cleanUserText(dbRow.first_message) || null;
        }
        summary = {
          sessionId,
          status: 'unknown',
          summary: null,
          lastPrompt,
          turnCount: 0,
          lastActivity: 0,
        };
      }
    } catch (error) {
      void error;
      // The hot projection remains authoritative. A cold fallback failure is
      // reported as the same not-tracked outcome as the legacy route.
    }
  }
  if (!summary) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Session not tracked' }));
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({
    ...summary,
    timelineIdentity: _deps.publicTimelineIdentity(identity),
  }));
}

async function handleSessionRead(req, res, url) {
  const match = /^\/api\/sessions\/([^/]+)\/(diagnostics|stream|summary)$/.exec(url.pathname);
  if (!match) return ROUTE_DECLINED;
  const params = { 1: match[1] };
  if (match[2] === 'diagnostics') return handleSessionDiagnostics(req, res, url, params);
  if (match[2] === 'stream') return handleSessionEvents(req, res, url, params);
  return handleSessionSummary(req, res, url, params);
}

function register() {
  registerApiRoutes('session-stream', [
    ...['GET', 'POST', 'DELETE'].map((method) => ({
      method,
      path: '/api/diagnostics/test/session-stream-progress',
      handler: handleDiagnosticProgress,
    })),
    { method: 'GET', path: '/api/stream/status', handler: handleStreamStatus },
    {
      method: 'GET',
      prefix: '/api/sessions/',
      handler: handleSessionRead,
    },
  ]);
}

module.exports = {
  configure,
  handleDiagnosticProgress,
  handleStreamStatus,
  handleSessionDiagnostics,
  handleSessionEvents,
  handleSessionSummary,
  handleSessionRead,
  register,
};
