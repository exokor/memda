'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — the /api/memda/coding* route family:
// boundaries/rewind (snapshot-service), commands, steer/stop (coding-run-
// controller), durable-goal control, turn-result, turn (SSE + JSON, foreground
// contract), the queued-coding POST, progress SSE (coding-orchestrator),
// sessions/:id/transcript (+append)/replay (workspace-replay), interactive
// questions (answer/reject/list), and sessions/:id/export + sessions/import
// (session-sharing). These routes were physically scattered across three
// non-adjacent ranges in handleMemdaApi (boundaries/rewind came first,
// commands..questions came ~1400 lines later, export/import came ~500 lines
// after that, interleaved with unrelated slack/workspace/plugins/config/
// shadow/training/provider domains) — this file consolidates them into one
// handler dispatched from the FIRST of those positions in api-memda.js; the
// other two positions are deleted outright (the routes now live here).
//
// Deps threaded as parameters, same pattern as http/knowledge-api.js and
// http/tasks-api.js — no circular require back onto api-memda.js.
// `_runCodingTurnDetached` and `getAllowedOrigin` stay in api-memda.js
// (single-use-but-threaded, matching gws-api.js's `setupReturnUrl`
// precedent) since api-memda.js still exports `_runCodingTurnDetached` for
// tests. `_questionRegistry` (a `QuestionManager` singleton) and its import
// move here verbatim since nothing outside these routes referenced it.
// All relative `require('./coding/...')`, `require('./tools/...')`, and
// `require('./coding-orchestrator')` calls are rewritten to `../` — this
// file lives one directory deeper than api-memda.js.
const { jsonResponse, readBody, BODY_LIMIT_LARGE } = require('./api-utils');
const { getAllowedOrigin } = require('./auth');
const { createCodingTurnSse } = require('../lib/coding-turn-sse');
const { createSseSender } = require('../lib/sse-sender');
const { QuestionManager } = require('../tools/question-manager');

const _questionRegistry = new QuestionManager(null);

async function acknowledgeTurnLedgerRead(writeBrain, sessionId, turnId, seq) {
  if (typeof writeBrain !== 'function' || !(Number(seq) > 0)) return;
  try {
    await writeBrain('acknowledgeTurnLedgerOutboxThrough', [sessionId, turnId, Number(seq), 'transport']);
  } catch (error) {
    console.warn('[turn-ledger] failed to acknowledge served transport cursor:', error?.message || error);
  }
}

function responseUnavailable(req, res) {
  return !res || res.destroyed || res.writableEnded || res.headersSent
    || req?.aborted || (req?.destroyed && req?.complete === false)
    || Boolean(res.socket?.destroyed);
}

function sendTurnLedgerResponse(req, res, data, writeBrain, sessionId, turnId, seq) {
  if (responseUnavailable(req, res)) return false;
  if (typeof res.once !== 'function' || typeof res.removeListener !== 'function') {
    jsonResponse(res, { data });
    return false;
  }

  let responseFinished = false;
  let writeReturned = false;
  let vetoed = false;
  let acknowledged = false;
  const removeListeners = () => {
    res.removeListener('finish', onFinish);
    res.removeListener('close', onClose);
    res.removeListener('error', onError);
    req?.removeListener?.('aborted', onAbort);
  };
  const acknowledgeAfterFinish = () => {
    if (vetoed || acknowledged || !responseFinished || !writeReturned) return;
    acknowledged = true;
    removeListeners();
    void acknowledgeTurnLedgerRead(writeBrain, sessionId, turnId, seq);
  };
  const onFinish = () => {
    responseFinished = true;
    acknowledgeAfterFinish();
  };
  const onClose = () => {
    if (responseFinished) return;
    vetoed = true;
    removeListeners();
  };
  const onError = () => {
    if (responseFinished) return;
    vetoed = true;
    removeListeners();
  };
  const onAbort = () => {
    if (responseFinished) return;
    vetoed = true;
    removeListeners();
  };

  res.once('finish', onFinish);
  res.once('close', onClose);
  res.once('error', onError);
  req?.once?.('aborted', onAbort);
  try {
    jsonResponse(res, { data });
    writeReturned = true;
    acknowledgeAfterFinish();
    return true;
  } catch (error) {
    vetoed = true;
    removeListeners();
    throw error;
  }
}

function sendTurnLedgerReadError(req, res, error) {
  if (responseUnavailable(req, res)) return;
  try {
    jsonResponse(res, { error: error.message }, 503);
  } catch (writeError) {
    console.warn('[turn-ledger] failed to write read error response:', writeError?.name || 'Error', writeError?.code || '');
  }
}

function handleCodingApi(req, res, url, deps) {
  const {
    brain,
    crypto,
    ensureBrainInit,
    foregroundContractModule,
    _runCodingTurnDetached,
    readBrain,
    routeHandlers,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/coding/boundaries?session_id=… — persisted snapshot
  // boundaries (newest first) for the rewind UI.
  if (p === '/api/memda/coding/boundaries' && m === 'GET') {
    Promise.resolve().then(async () => {
      const sessionId = String(url.searchParams.get('session_id') || '').slice(0, 200);
      if (!sessionId) return jsonResponse(res, { ok: false, error: 'session_id required' }, 400);
      const { listSessionBoundaries } = require('../coding/snapshot-service');
      return jsonResponse(res, { ok: true, boundaries: await listSessionBoundaries(sessionId, { brain }) });
    }).catch(e => jsonResponse(res, { ok: false, error: e.message }, 500));
    return true;
  }

  // POST /api/memda/coding/rewind — restore the worktree to a snapshot
  // boundary. Restores tracked snapshot content; never deletes files the
  // snapshot system has not seen.
  if (p === '/api/memda/coding/rewind' && m === 'POST') {
    return readBody(req, { maxBytes: 16 * 1024 }).then(async body => {
      try {
        const sessionId = String(body.session_id || body.sessionId || '').slice(0, 200);
        const boundaryId = String(body.boundary_id || body.boundaryId || '').slice(0, 200);
        const mode = String(body.mode || 'files');
        if (!sessionId || !boundaryId) {
          return jsonResponse(res, { ok: false, error: 'session_id and boundary_id required' }, 400);
        }
        if (!['files', 'both'].includes(mode)) {
          return jsonResponse(res, { ok: false, error: 'mode must be files or both' }, 400);
        }
        const { revertSessionBoundary } = require('../coding/snapshot-service');
        const result = await revertSessionBoundary({ sessionId, boundaryId, brain });
        const event = {
          type: 'turn.reverted',
          sessionId,
          boundaryId,
          mode,
          restoredFiles: result.restoredFiles || [],
          actor: String(body.actor || 'user').slice(0, 100),
          timestamp: new Date().toISOString(),
        };
        try {
          const { WorkspaceReplay } = require('../coding/workspace-replay');
          await new WorkspaceReplay().appendPart(sessionId, 'runtime_event', event, {
            cwd: result.cwd || '',
          });
        } catch (persistError) {
          console.warn('[coding-rewind] restored files but could not persist audit event:', persistError.message);
        }
        return jsonResponse(res, { ok: true, ...result, mode, event });
      } catch (e) {
        return jsonResponse(res, { ok: false, error: e.message }, 400);
      }
    }), true;
  }

  // GET /api/memda/coding/commands — single source of truth for the composer.
  if (p === '/api/memda/coding/commands' && m === 'GET') {
    const { listCodingCommands } = require('../coding/command-registry');
    jsonResponse(res, { data: listCodingCommands() });
    return true;
  }

  // POST /api/memda/coding/steer — enqueue a user steering message for a live coding run.
  // POST /api/memda/coding/stop — cancel an in-flight coding run.
  //
  // Coding turns run detached, so closing the SSE request deliberately does NOT
  // cancel them (a dropped socket must not kill a long turn). That left no
  // cancellation path at all: CTM's Stop closed its stream and told the user
  // "Nothing is running now" while the run kept working — a cancelled run kept
  // working and overlapped the next prompt.
  // Stop is now an explicit request keyed by codingRunId, not a side effect of
  // the transport.
  if (p === '/api/memda/coding/stop' && m === 'POST') {
    readBody(req).then(async body => {
      const codingRunId = body.codingRunId || body.coding_run_id || '';
      if (!String(codingRunId).trim()) {
        return jsonResponse(res, { error: 'codingRunId is required' }, 400);
      }
      const { CodingRunController } = require('../coding/coding-run-controller');
      const controller = new CodingRunController();
      const result = controller.stop(codingRunId, body.reason || 'user_stop');
      // A run that already finished is reported as not-running rather than as a
      // failure: the caller asked for it to be stopped, and it is not running.
      jsonResponse(res, result, 200);
    }).catch(err => jsonResponse(res, { error: err.message || String(err) }, 500));
    return true;
  }

  if (p === '/api/memda/coding/steer' && m === 'POST') {
    readBody(req).then(async body => {
      const codingRunId = body.codingRunId || body.coding_run_id || body.runSessionId || body.run_session_id || body.agentSessionId || body.agent_session_id;
      const text = body.text || body.message || body.prompt || '';
      if (!codingRunId) return jsonResponse(res, { error: 'codingRunId is required' }, 400);
      if (!String(text).trim()) return jsonResponse(res, { error: 'text is required' }, 400);
      const { CodingRunController } = require('../coding/coding-run-controller');
      const controller = new CodingRunController();
      const durableSessionId = body.ctmSessionId || body.ctm_session_id || body.sessionId || body.session_id || '';
      const result = process.env.MEMDA_DURABLE_GOALS !== '0' && durableSessionId
        ? await controller.steerDurable(durableSessionId, text, {
          source: body.source || 'user',
          clientMessageId: body.clientMessageId || body.client_message_id || '',
          requestId: body.requestId || body.request_id || '',
          idempotencyKey: body.idempotencyKey || body.idempotency_key || '',
          codingIntent: body.codingIntent,
          intent: body.intent,
          mode: body.mode,
        })
        : controller.steer(codingRunId, text, {
        source: body.source || 'user',
        clientMessageId: body.clientMessageId || body.client_message_id || '',
        });
      if (!result.ok) return jsonResponse(res, { error: result.error || 'run is not active', data: result }, 409);
      jsonResponse(res, { data: result });
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  const durableGoalControl = p.match(/^\/api\/memda\/coding\/goals\/([^/]+)\/(pause|resume|cancel|recover)$/);
  if (durableGoalControl && m === 'POST') {
    readBody(req).then(async body => {
      const sessionId = body.ctmSessionId || body.ctm_session_id || body.sessionId || body.session_id || '';
      if (!sessionId) return jsonResponse(res, { error: 'ctmSessionId is required' }, 400);
      const { CodingRunController } = require('../coding/coding-run-controller');
      const result = await new CodingRunController().controlDurableGoal(
        sessionId, decodeURIComponent(durableGoalControl[1]), durableGoalControl[2], body,
      );
      jsonResponse(res, { data: result });
    }).catch((error) => jsonResponse(res, { error: error.message, code: error.code || 'GOAL_CONTROL_ERROR' }, error.status || 409));
    return true;
  }

  // Canonical coding-turn snapshot/cursor reads.
  const turnLedgerMatch = p.match(/^\/api\/memda\/coding\/turns\/([^/]+)(\/events)?$/);
  if (turnLedgerMatch && m === 'GET') {
    const sessionId = String(params.get('session_id') || params.get('sessionId') || '').slice(0, 200);
    if (!sessionId) {
      jsonResponse(res, { error: 'session_id is required' }, 400);
      return true;
    }
    let turnId = '';
    try { turnId = decodeURIComponent(turnLedgerMatch[1]).slice(0, 240); } catch {
      jsonResponse(res, { error: 'turn id is malformed' }, 400);
      return true;
    }
    if (!brain) {
      jsonResponse(res, { error: 'turn ledger unavailable' }, 503);
      return true;
    }
    if (turnLedgerMatch[2]) {
      if (typeof brain.listTurnLedgerEvents !== 'function') {
        jsonResponse(res, { error: 'turn ledger unavailable' }, 503);
        return true;
      }
      const afterHeader = req.headers?.['last-event-id'];
      const afterSeq = Math.max(0, Number(params.get('after') ?? afterHeader) || 0);
      const limit = Math.min(Math.max(Number(params.get('limit')) || 100, 1), 1000);
      if (typeof readBrain !== 'function') {
        const data = brain.listTurnLedgerEvents(sessionId, turnId, { afterSeq, limit });
        sendTurnLedgerResponse(req, res, data, writeBrain, sessionId, turnId, data.nextSeq);
        return true;
      }
      Promise.resolve(readBrain('listTurnLedgerEvents', [sessionId, turnId, { afterSeq, limit }]))
        .then(data => sendTurnLedgerResponse(req, res, data, writeBrain, sessionId, turnId, data.nextSeq))
        .catch((error) => sendTurnLedgerReadError(req, res, error));
      return true;
    }
    if (typeof brain.getTurnLedgerSnapshot !== 'function') {
      jsonResponse(res, { error: 'turn ledger unavailable' }, 503);
      return true;
    }
    if (typeof readBrain !== 'function') {
      const snapshot = brain.getTurnLedgerSnapshot(sessionId, turnId);
      if (!snapshot) jsonResponse(res, { error: 'unknown turn' }, 404);
      else sendTurnLedgerResponse(req, res, snapshot, writeBrain, sessionId, turnId, snapshot.lastSeq);
      return true;
    }
    Promise.resolve(readBrain('getTurnLedgerSnapshot', [sessionId, turnId])).then(snapshot => {
      if (!snapshot) {
        if (!responseUnavailable(req, res)) jsonResponse(res, { error: 'unknown turn' }, 404);
      }
      else sendTurnLedgerResponse(req, res, snapshot, writeBrain, sessionId, turnId, snapshot.lastSeq);
    }).catch((error) => sendTurnLedgerReadError(req, res, error));
    return true;
  }

  const codingTurnResultMatch = p.match(/^\/api\/memda\/coding\/turn-result\/([^/]+)$/);
  if (codingTurnResultMatch && m === 'GET') {
    const apiToken = typeof routeHandlers.apiToken === 'string' ? routeHandlers.apiToken : '';
    if (!apiToken) {
      jsonResponse(res, { error: 'turn result authentication unavailable' }, 503);
      return true;
    }
    if (req.headers?.authorization !== `Bearer ${apiToken}`) {
      jsonResponse(res, { error: 'Unauthorized' }, 401);
      return true;
    }
    const turnResults = require('../coding/turn-result-store');
    if (!turnResults.isTurnResultStoreAvailable()) {
      jsonResponse(res, { error: 'turn result store unavailable' }, 503);
      return true;
    }
    let codingRunId = '';
    try { codingRunId = decodeURIComponent(codingTurnResultMatch[1]); } catch { /* expected: decodeURIComponent of the coding run id path segment — URIError on malformed percent-encoding; codingRunId stays '' and the store lookup below answers not-found */ }
    turnResults.getSerializedTurnResult(codingRunId).then((serialized) => {
      if (!serialized) {
        jsonResponse(res, { error: 'unknown run' }, 404);
        return;
      }
      const body = `{"data":${serialized}}`;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    }).catch(() => jsonResponse(res, { error: 'turn result unavailable' }, 503));
    return true;
  }

  if (p === '/api/memda/coding/turn' && m === 'POST') {
    const wantsStream = params.get('stream') === '1' || (req.headers.accept || '').includes('text/event-stream');
    const sendFallbackStreamEvent = wantsStream ? createSseSender(res) : null;
    // Coding messages can carry pasted image attachments (base64) — accept the
    // same 16MB cap as /api/memda/chat, not the 1MB text default (a >1MB image
    // otherwise fails with "Body too large (>1MB)").
    readBody(req, { maxBytes: BODY_LIMIT_LARGE }).then(async body => {
      const abortController = new AbortController();
      let turnStream = null;
      const sendJsonError = (err, status = 500) => {
        if (res.writableEnded || res.destroyed) return;
        jsonResponse(res, { error: err.message || String(err), code: err.code || 'MEMDA_CODING_TURN_ERROR' }, status);
      };
      const sendStreamEvent = wantsStream
        ? (event) => turnStream?.writeEvent(event)
        : () => {};
      try {
        if (!body.message && !body.request && !body.prompt) {
          if (wantsStream) {
            res.writeHead(400, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'Connection': 'keep-alive',
            });
            turnStream = createCodingTurnSse(res);
            sendStreamEvent({ type: 'error', error: 'message is required', code: 'BAD_REQUEST' });
            turnStream.close();
            if (!turnStream.isDead()) res.end();
          } else {
            sendJsonError(new Error('message is required'), 400);
          }
          return;
        }
        if (wantsStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          });
          turnStream = createCodingTurnSse(res);
        }
        const { CodingRunController } = require('../coding/coding-run-controller');
        const controller = new CodingRunController();
        const result = await _runCodingTurnDetached(
          foregroundContractModule.getForegroundContract(),
          controller,
          body,
          {
          signal: abortController.signal,
          onEvent: sendStreamEvent,
          },
        );
        if (wantsStream) {
          const storedResult = await require('../coding/turn-result-store')
            .storeTurnResult(result.codingRunId, result);
          const { buildSlimTurnResult } = require('../coding/coding-run-controller');
          const doneWritten = sendStreamEvent({
            type: 'done',
            reply: result.reply,
            data: process.env.MEMDA_CODING_DONE_SLIM !== '0' ? buildSlimTurnResult(result) : result,
            ...(storedResult.stored ? {
              resultRef: { codingRunId: result.codingRunId, resultBytes: storedResult.resultBytes },
            } : {}),
          });
          if (!doneWritten) {
            try {
              require('../telemetry').trackError(
                'coding-turn-sse-done-write',
                new Error('Coding turn done event write failed'),
                { codingRunId: result.codingRunId || '' },
              );
            } catch (_e) { /* expected: telemetry itself must never throw into the write path */ }
          }
          turnStream?.close();
          if (!turnStream?.isDead()) res.end();
        } else {
          if (!res.writableEnded && !res.destroyed) jsonResponse(res, { data: result });
        }
      } catch (err) {
        const isUserCancelled = err?.code === 'MEMDA_CANCELLED'
          || err?.message === 'Cancelled'
          || (err?.name === 'AbortError' && abortController.signal.aborted);
        if (wantsStream) {
          if (!res.headersSent) {
            res.writeHead(isUserCancelled ? 499 : 500, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'Connection': 'keep-alive',
            });
          }
          sendStreamEvent({
            type: isUserCancelled ? 'cancelled' : 'error',
            error: isUserCancelled ? 'Cancelled' : (err.message || String(err)),
            code: isUserCancelled ? 'MEMDA_CANCELLED' : (err.code || 'MEMDA_CODING_TURN_ERROR'),
          });
          turnStream?.close();
          if (!turnStream?.isDead()) {
            try { res.end(); } catch { /* expected: res.end after the stream error event — throws when the client socket already closed; the turn stream is closed and nothing more is written */ }
          }
        } else {
          sendJsonError(err, isUserCancelled ? 499 : 500);
        }
      } finally {
        turnStream?.close();
      }
    }).catch(e => {
      if (res.writableEnded || res.destroyed) return;
      if (wantsStream && res.headersSent) {
        sendFallbackStreamEvent({ type: 'error', error: e.message });
        try { res.end(); } catch { /* expected: res.end after the fallback stream error event — throws when the client socket already closed; nothing more is written */ }
      } else {
        jsonResponse(res, { error: e.message }, 400);
      }
    });
    return true;
  }

  // POST /api/memda/coding (the exact path that queued a
  // coding task as a `tasks` row) is DELETED — it was the last writer of the task
  // ledger, dropped by migration 97. Every /api/memda/coding/* subroute below is
  // live and untouched; the exact path now falls through to the router's 404.

  // GET /api/memda/coding/progress/:sessionId — SSE stream of coding progress
  // Real-time progress streaming for coding tasks.
  // Inspired by OpenCode's streaming events (text-delta, tool-call-start, etc.).
  if (m === 'GET' && p.startsWith('/api/memda/coding/progress/')) {
    const sessionId = p.split('/').pop();
    if (!sessionId) {
      jsonResponse(res, { error: 'sessionId is required' }, 400);
      return true;
    }

    // SSE headers
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': getAllowedOrigin(req),
    });

    const sendProgressEvent = createSseSender(res, { chunking: false });

    // Send initial connection event
    sendProgressEvent({ type: 'connected', sessionId });

    // Subscribe to progress events for this session
    let codingOrchestrator;
    try {
      codingOrchestrator = require('../coding-orchestrator');
    } catch (e) {
      sendProgressEvent({ type: 'error', message: 'Coding orchestrator not available' });
      sendProgressEvent.end();
      return true;
    }

    const emitter = codingOrchestrator.getProgressEmitter();
    const handler = (evt) => {
      if (evt.sessionId !== sessionId) return;
      sendProgressEvent(evt);
      // Close stream when task is done or errored
      if (evt.phase === 'done' || evt.phase === 'error') {
        try {
          sendProgressEvent({ type: 'close' });
          sendProgressEvent.end();
        } catch { /* expected: SSE close/end on the progress stream — throws when the client already disconnected; the emitter listener is removed on the next line regardless */ }
        emitter.off('progress', handler);
      }
    };

    emitter.on('progress', handler);

    // Clean up on client disconnect
    req.on('close', () => {
      emitter.off('progress', handler);
    });

    // Keep-alive ping every 30s
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 30000);

    req.on('close', () => clearInterval(keepAlive));

    return true;
  }

  // GET /api/memda/coding/sessions/:id/transcript?offset=&sequence=&limit=
  // Replay durable Memda JSONL records for reconnecting clients without fs.watch.
  const transcriptRangeMatch = p.match(/^\/api\/memda\/coding\/sessions\/([^/]+)\/transcript$/);
  if (transcriptRangeMatch && m === 'GET') {
    (async () => { try {
      const { WorkspaceReplay } = require('../coding/workspace-replay');
      const replay = new WorkspaceReplay();
      const range = await replay.replayRange(decodeURIComponent(transcriptRangeMatch[1]), {
        offset: params.get('offset') || 0,
        sequence: params.get('sequence') || 0,
        limitBytes: params.get('limit') || params.get('limitBytes') || undefined,
      });
      return jsonResponse(res, { ok: true, ...range }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    } })();
    return true;
  }

  // POST /api/memda/coding/sessions/:id/transcript/append
  // Direct append signal for CTM/ACP clients that already have structured parts.
  const transcriptAppendMatch = p.match(/^\/api\/memda\/coding\/sessions\/([^/]+)\/transcript\/append$/);
  if (transcriptAppendMatch && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const { WorkspaceReplay } = require('../coding/workspace-replay');
        const replay = new WorkspaceReplay();
        const sessionId = decodeURIComponent(transcriptAppendMatch[1]);
        const result = await (body.record
          ? replay.appendRecord(sessionId, body.record)
          : replay.appendPart(sessionId, body.partType || 'event', body.data || {}, {
            cwd: body.cwd || '',
            chatSessionId: body.chatSessionId || '',
            parentUuid: body.parentUuid || null,
          }));
        jsonResponse(res, { ok: true, ...result });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // GET /api/memda/coding/sessions/:id/replay — rebuild message/part state from JSONL.
  const replayStateMatch = p.match(/^\/api\/memda\/coding\/sessions\/([^/]+)\/replay$/);
  if (replayStateMatch && m === 'GET') {
    (async () => { try {
      const { WorkspaceReplay } = require('../coding/workspace-replay');
      const replay = new WorkspaceReplay();
      const state = await replay.rebuildState(decodeURIComponent(replayStateMatch[1]), {
        cwd: params.get('cwd') || '',
      });
      return jsonResponse(res, { ok: true, ...state }), true;
    } catch (e) {
      return jsonResponse(res, { error: e.message }, 500), true;
    } })();
    return true;
  }

  // POST /api/memda/coding/question/:sessionId/answer — answer an interactive question
  // Inspired by OpenCode Question.reply() (packages/opencode/src/question/index.ts)
  if (m === 'POST' && p.match(/^\/api\/memda\/coding\/question\/[^/]+\/answer$/)) {
    const parts = p.split('/');
    const questionId = parts[parts.length - 2]; // the segment before /answer
    readBody(req).then(body => {
      try {
        if (!body.answers || !Array.isArray(body.answers)) {
          jsonResponse(res, { error: 'answers array is required' }, 400);
          return;
        }
        // Access the global question manager registry
        // Each active coding session creates its own QuestionManager,
        // but we expose a singleton registry for the API to answer questions.
        const answered = _questionRegistry.answer(questionId, body.answers);
        if (!answered) {
          jsonResponse(res, { error: 'Question not found or already answered' }, 404);
          return;
        }
        jsonResponse(res, { ok: true, questionId });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 500));
    return true;
  }

  // POST /api/memda/coding/question/:questionId/reject — dismiss an interactive question
  if (m === 'POST' && p.match(/^\/api\/memda\/coding\/question\/[^/]+\/reject$/)) {
    const parts = p.split('/');
    const questionId = parts[parts.length - 2];
    try {
      const rejected = _questionRegistry.reject(questionId);
      if (!rejected) {
        jsonResponse(res, { error: 'Question not found or already handled' }, 404);
      } else {
        jsonResponse(res, { ok: true, questionId });
      }
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/coding/questions — list pending questions
  if (p === '/api/memda/coding/questions' && m === 'GET') {
    try {
      const sessionId = params.get('sessionId') || undefined;
      const questions = _questionRegistry.list(sessionId);
      jsonResponse(res, { data: questions });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/coding/sessions/:id/export — export a coding session as JSON
  // Inspired by OpenCode's SessionShare service (packages/opencode/src/share/session.ts)
  if (m === 'GET' && p.match(/^\/api\/memda\/coding\/sessions\/[^/]+\/export$/)) {
    const sessionId = p.split('/')[5]; // /api/memda/coding/sessions/:id/export
    const token = params.get('token');
    try {
      const { exportSession, verifyShareToken } = require('../tools/session-sharing');
      // Always require a valid share token
      if (!token || !verifyShareToken(sessionId, token, brain)) {
        return jsonResponse(res, { error: 'Invalid or missing share token' }, 401), true;
      }
      const exported = exportSession(sessionId, brain);
      return jsonResponse(res, { data: exported }), true;
    } catch (err) {
      return jsonResponse(res, { error: err.message }, 500), true;
    }
  }

  // POST /api/memda/coding/sessions/import — import a coding session from JSON
  if (p === '/api/memda/coding/sessions/import' && m === 'POST') {
    readBody(req).then(body => {
      try {
        // Validate the import body before processing
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          jsonResponse(res, { error: 'Invalid body: expected JSON object' }, 400);
          return;
        }
        if (!body.version || !body.sessionId) {
          jsonResponse(res, { error: 'Missing required fields: version, sessionId' }, 400);
          return;
        }
        if (body.events && body.events.length > 10000) {
          jsonResponse(res, { error: 'Too many events (max 10000)' }, 400);
          return;
        }
        const { importSession } = require('../tools/session-sharing');
        const result = importSession(body, brain);
        jsonResponse(res, { data: result });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  return false;
}

module.exports = { handleCodingApi };
