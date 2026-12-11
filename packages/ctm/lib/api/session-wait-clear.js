'use strict';

// An audited owner/EM-only route to clear a stale wait on one session:
//
//   POST /api/sessions/:id/wait-clear   body { reason: string, 3..500 chars }
//
// WHY this exists. A session can stay latched in a SERVER-SIDE approval wait
// (`session._waitingForInput` + `_waitingForInputReason === 'approval'`) with no
// approval card on screen. While it is latched, every automated delivery is refused
// `session_waiting_for_approval` (server/parts/14-record-runtime.js's submit admission)
// and it blocks `/api/instance/update-gate` (fleet restarts). The root cause is fixed
// elsewhere (the wait-state owner); THIS is the operator escape hatch, so un-sticking
// one session never needs a CTM restart.
//
// AUTH. Owner/admin, and nothing new: the route has no rule row of its own, so
// lib/auth-rules.js's POST `/^\/api\/sessions\//` catch-all row classifies it exactly
// like the most similar existing owner-only session mutations -- `POST /api/sessions/repoint`
// (an exact row) and the `POST /api/sessions/:id/(park|wake|revive|pin)` row beside the
// catch-all: scope `admin`, mutation=true, stepUp='remote'. In the auth census's vocabulary
// (lib/security/auth-matrix.json) that is the `admin` class with `origin-check`
// CSRF: a non-loopback caller needs the admin scope, a loopback caller
// (the owner's own shell) is auto-admin by the wall's existing loopback rule. The census
// entry is group `session-wait-clear`.
//
// NO NEW CLEARING LOGIC. The one clearer is `waitState._clearWaitCard(sessionId, session,
// 'operator-wait-clear', prevOwner)` -- the same clearer reconcile uses -- plus the
// idle-notify reset `completeRestore._clearServerWaitingForInput` performs, and that second
// step only runs when the card clear left `idleNotifyState.notified/reason` set: the delivery
// refusal reads `session._waitingForInputReason || idleNotifyState.reason`, so a stale
// idle-notify row would keep refusing deliveries after the card itself was cleared.
//
// A live PARKED HOOK APPROVAL is not ours to clear: `S._hookApprovalPark.has(id)` means a
// real pending request owns this session's wait and must be resolved through its own path
// (the park's resolve door), so the route refuses with 409 `hook_park_owns` rather than
// silently dropping a request a human still has to answer.
//
// Every dependency is injected through configure() by the boot wiring (the route module is
// a server-layer consumer): lib/** may not reach server/** (lint/dependency-rules.json), and
// `register()` is also called UNCONFIGURED by tools/generate-route-golden.js and
// bin/gen-auth-matrix.js, so it must never touch deps.

const { registerApiRoutes } = require('../api-router');
// The same requester reader /api/restart/ctm uses (lib/restart-ledger.js): the explicit
// `X-CTM-Restart-Requester` header restart-ctm.sh sets, else the UI clientId/sessionId, else
// `source: 'unknown'` -- never a silent default that looks like real attribution.
const { requesterFromRequest } = require('../restart-ledger');

const ROUTE_PATTERN = /^\/api\/sessions\/([^/]+)\/wait-clear$/;
const BODY_LIMIT_BYTES = 64 * 1024;
const REASON_MIN_LEN = 3;
const REASON_MAX_LEN = 500;
// The clearReason the one clearer records: `_clearWaitCard` fans it into
// `_recordWaitCleared(session, 'reconcile-clear:operator-wait-clear')`, the approval-attention
// publish and a 'status-running' session diagnostic, so an operator clear is distinguishable
// from every automatic clear reason in those rings.
const CLEAR_REASON = 'operator-wait-clear';

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
  return module.exports;
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
  return true;
}

// The one operator-visible line per clear. `log` is injected by the boot wiring (a console.log-shaped
// function) so a host can route it; the neighbouring lib/api/dev-fault.js logs through console
// directly, so the default keeps the module working when nothing is injected.
function _log(line) {
  const log = _deps && typeof _deps.log === 'function' ? _deps.log : console.log;
  log(line);
}

function _readBody(req) {
  if (!_deps || typeof _deps.readJsonRequestBody !== 'function') {
    const missing = new Error('readJsonRequestBody is not configured');
    missing.code = 'service_unavailable';
    throw missing;
  }
  return _deps.readJsonRequestBody(req, { limitBytes: BODY_LIMIT_BYTES });
}

// The requester as ONE bounded log/diagnostic field. The parsed object itself is deliberately
// not recorded: a diagnostic ring row is read by humans and shipped in bug reports, and the raw
// header (a user/pid/tty triple) is the part that identifies the caller.
function _requesterLabel(req) {
  const parsed = requesterFromRequest(req);
  const label = String(parsed.raw || parsed.clientId || parsed.sessionId || parsed.source || '').trim();
  return label.slice(0, 200) || 'unknown';
}

async function handleSessionWaitClear(req, res, sessionId) {
  if (!_deps || typeof _deps.getSession !== 'function') return _send(res, 503, { error: 'service_unavailable' });

  let body;
  try {
    body = await _readBody(req);
  } catch (error) {
    if (error && error.code === 'service_unavailable') return _send(res, 503, { error: 'service_unavailable' });
    // readJsonRequestBody signals an oversized body with an Error whose MESSAGE is the literal
    // 'request_body_too_large' (same contract lib/api/session-cleanup.js reads); anything else is
    // an unparseable body. An untrusted error.message is never reflected to the client.
    if (error && error.message === 'request_body_too_large') return _send(res, 413, { error: 'request_body_too_large' });
    return _send(res, 400, { error: 'invalid_json' });
  }

  const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < REASON_MIN_LEN || reason.length > REASON_MAX_LEN) {
    return _send(res, 400, {
      error: 'reason_required',
      message: `reason must be a string of ${REASON_MIN_LEN}..${REASON_MAX_LEN} characters`,
    });
  }

  const session = _deps.getSession(sessionId);
  if (!session) return _send(res, 404, { error: 'session_not_found' });

  // A blocking wait, decided by the SAME two predicates the delivery refusal and the restart
  // guard use: `_isServerWaitingForInput` (session latch OR an idle-notify row) then
  // `_standupIsBlockingWaitingReason` on the reason that refusal would read first.
  const waiting = !!_deps.isServerWaitingForInput(sessionId, session);
  const prevReason = String((typeof _deps.waitingReasonForSession === 'function' ? _deps.waitingReasonForSession(sessionId, session) : '') || '');
  if (!waiting || !_deps.isBlockingWaitingReason(prevReason)) return _send(res, 409, { error: 'not_waiting' });

  const park = _deps.hookApprovalPark;
  if (park && typeof park.has === 'function' && park.has(sessionId)) return _send(res, 409, { error: 'hook_park_owns' });

  const fingerprint = typeof _deps.waitStateGet === 'function' ? (_deps.waitStateGet(sessionId, session) || null) : null;
  const prevOwner = String((fingerprint && fingerprint.owner) || '');
  const raisedAt = Number(session._waitingForInputAt) || Number((fingerprint && fingerprint.raisedAt) || 0) || 0;
  // Elapsed, not absolute: how long the wait had been latched when the operator cleared it.
  const waitingSinceMs = raisedAt > 0 ? Math.max(0, Date.now() - raisedAt) : 0;
  const requester = _requesterLabel(req);

  _deps.clearWaitCard(sessionId, session, CLEAR_REASON, prevOwner);

  // Only when the card clear left idle-notify state behind -- see the header: the delivery
  // refusal reads `session._waitingForInputReason || idleNotifyState.reason`, so this is the
  // second half of "the session is no longer waiting", done exactly as
  // completeRestore._clearServerWaitingForInput does it (which is also what clears
  // _waitingForInputMessage/_waitingForInputLiveConfirmed on the session).
  const idleState = _deps.idleNotifyState && typeof _deps.idleNotifyState.get === 'function'
    ? _deps.idleNotifyState.get(sessionId)
    : null;
  if (idleState && (idleState.notified || idleState.reason)) {
    _deps.clearServerWaitingForInput(sessionId, session, idleState);
  }

  if (typeof _deps.recordSessionDiagnostic === 'function') {
    _deps.recordSessionDiagnostic(sessionId, 'wait-clear-operator', { reason, requester, prevReason, prevOwner, waitingSinceMs });
  }
  _log(`[wait-clear] session=${String(sessionId).slice(0, 8)} reason=${JSON.stringify(reason)} requester=${JSON.stringify(requester)}`);

  return _send(res, 200, { ok: true, cleared: true, prevReason, prevOwner });
}

function routeDescriptors() {
  return [
    {
      method: 'POST',
      regex: ROUTE_PATTERN,
      handler: (req, res, url, params) => handleSessionWaitClear(req, res, decodeURIComponent(params['1'])),
    },
  ];
}

function register() {
  registerApiRoutes('session-wait-clear', routeDescriptors());
  return module.exports;
}

module.exports = { configure, register, routes: routeDescriptors, handleSessionWaitClear, ROUTE_PATTERN, CLEAR_REASON };
