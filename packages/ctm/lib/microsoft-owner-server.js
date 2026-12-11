'use strict';

const ownerConfigApi = require('./microsoft-owner-config');
const { createMicrosoftOwnerRuntime } = require('./microsoft-owner-runtime');
const ownerPolicy = require('./owner-policy');
const { resolveOwnerAction, getOwnerActionRule } = require('./owner-action-manifest');

function failureFor(error) {
  const code = typeof error?.code === 'string' && /^owner_[a-z0-9_]{1,64}$/u.test(error.code)
    ? error.code
    : 'owner_auth_unavailable';
  let status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status : 0;
  if (!status) {
    if (code === 'owner_auth_unavailable') status = 503;
    else if (code.startsWith('owner_session_') || code === 'owner_auth_required') status = 401;
    else if (code.endsWith('_denied') || code.endsWith('_required') || code.endsWith('_invalid')) status = 403;
    else status = 503;
  }
  return { status, code, retryable: status >= 500 };
}

async function resolveOwnerRequestContext(runtime, req, url, legacyAuthenticate) {
  const owner = runtime ? await runtime.authenticateRequest(req, url) : null;
  return owner || legacyAuthenticate(req, url);
}

function isLocalOrVerifiedOwnerRequest(req, { isLocalhost } = {}) {
  if (typeof isLocalhost === 'function') {
    try { if (isLocalhost(req)) return true; }
    catch { return false; /* expected: failed transport inspection cannot grant a local-human capability */ }
  }
  const auth = req?.ctmAuth;
  if (!ownerPolicy.isVerifiedOwner(auth)) return false;
  let url;
  try { url = new URL(String(req.url || ''), 'http://localhost'); } catch { return false; }
  const actionInput = { method: String(req.method || '').toUpperCase(), pathname: url.pathname };
  const action = resolveOwnerAction(actionInput);
  if (!action || action.ownerAccess !== 'human' || action.localHumanException !== true) return false;
  return ownerPolicy.authorizeOwner(auth, getOwnerActionRule(actionInput), actionInput).ok === true;
}

function validateOwnerWebSocketTicket(ticket, auth, requestOrigin, now = Date.now()) {
  if (!ticket || !ownerPolicy.isVerifiedOwner(auth)
    || ticket.sessionId !== auth.ownerSessionId
    || ticket.generation !== auth.ownerGeneration) {
    return { ok: false, status: 401, code: 'owner_session_invalid' };
  }
  if (!Number.isSafeInteger(now) || now >= ticket.ticketExpiresAt
    || now >= ticket.absoluteExpiresAt || now >= ticket.idleExpiresAt
    || now >= auth.expiresAt || now >= auth.idleExpiresAt) {
    return { ok: false, status: 401, code: 'owner_session_invalid' };
  }
  if (typeof requestOrigin !== 'string' || !requestOrigin || requestOrigin !== ticket.origin) {
    return { ok: false, status: 403, code: 'owner_origin_not_allowed' };
  }
  return { ok: true, auth };
}

function purgeOwnerTickets(records, sessionIds) {
  const ids = sessionIds === null ? null
    : new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds]).map(String).filter(Boolean));
  let purged = 0;
  for (const [ticket, record] of records) {
    if (record?.owner && (!ids || ids.has(String(record.owner.sessionId || '')))) {
      records.delete(ticket);
      purged += 1;
    }
  }
  return purged;
}

function createMicrosoftOwnerServer(deps = {}) {
  const envFlags = deps.envFlags || require('./env-flags');
  const dbModule = deps.dbModule;
  const runReadPoolOp = deps.runReadPoolOp;
  const runDbOwnerOp = deps.runDbOwnerOp;
  const instanceIdentityAccess = deps.instanceIdentityAccess;
  const errorSink = deps.errorSink;
  if (!dbModule || typeof runReadPoolOp !== 'function' || typeof runDbOwnerOp !== 'function'
    || !instanceIdentityAccess) {
    throw new TypeError('Microsoft owner server requires existing DB worker and identity seams');
  }

  const runtime = createMicrosoftOwnerRuntime({
    isConfigured: () => !!envFlags.strFlag('CTM_MICROSOFT_CLIENT_ID', '')
      || !!envFlags.strFlag('CTM_MICROSOFT_CLIENT_SECRET_FILE', ''),
    loadSettings: ({ canonicalOrigin, instanceId }) => ownerConfigApi.readMicrosoftOwnerSettings(
      envFlags,
      { canonicalOrigin, instanceId },
    ),
    resolveCanonicalOrigin: () => envFlags.strFlag('CTM_CANONICAL_PUBLIC_ORIGIN', ''),
    getDurableInstanceId: () => instanceIdentityAccess.getInstanceIdentity({ required: true }).instanceId,
    readStore: async (method, args) => {
      const baseDbPath = dbModule.getDbPath();
      const result = await runReadPoolOp('readOwnerAuthStore', {
        dbPath: baseDbPath,
        baseDbPath,
        method,
        args,
      }, { timeoutMs: 5000 });
      return result?.value;
    },
    mutateStore: (action, args) => runDbOwnerOp('runOwnerAuthMutation', { action, args }, {
      priority: 'high',
      timeoutMs: 15000,
    }),
    legacyAuthenticate: deps.legacyAuthenticate,
    isLocalhost: deps.isLocalhost,
    now: deps.now || Date.now,
    readJsonRequestBody: deps.readJsonRequestBody,
    sendJsonResponse: deps.sendJsonResponse,
    errorSink,
    publicAuthClientKey: deps.publicAuthClientKey || ((req) => req?.socket?.remoteAddress || ''),
    audit: deps.audit,
    purgeOwnerTickets: deps.purgeOwnerTickets,
  });

  function sendHttpFailure(res, value) {
    const failure = value && Number.isInteger(value.status) && typeof value.code === 'string'
      ? { status: value.status, code: value.code, retryable: value.status >= 500 }
      : failureFor(value);
    // Egress: an owner 403 that a local proxy or an invalid browser Origin explains
    // carries the refusal notice (`hint`, the Origin value class, and a one-line message) through to
    // the wire. Nothing is added when the decision has none, so an unhinted failure body keeps
    // exactly the previous bytes. `lib/owner-request-integrity.js` is the producer.
    const notice = typeof value?.hint === 'string' && value.hint
      ? {
        hint: value.hint,
        ...(typeof value.origin === 'string' && value.origin ? { origin: value.origin } : {}),
        ...(typeof value.message === 'string' && value.message ? { message: value.message } : {}),
      }
      : null;
    const headers = {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    };
    // A rate-limit decision carries its own wait as `retryAfterMs`; surface it in BOTH places a client
    // may read it — `Retry-After` in delay-seconds (RFC 9110 section 10.2.3) and `retryAfterMs` in the JSON
    // body (the shape `public/js/core/grant-failure-text.js` reads). A decision with no hint adds
    // neither, so every other owner refusal body is byte-identical to before.
    const retryAfterMs = Number.isFinite(value?.retryAfterMs) ? Math.max(0, Number(value.retryAfterMs)) : 0;
    if (failure.retryable) headers['Retry-After'] = '2';
    else if (retryAfterMs > 0) headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    res.writeHead(failure.status, headers);
    res.end(JSON.stringify({
      error: failure.code,
      code: failure.code,
      retryable: failure.retryable,
      ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
      ...(notice || {}),
    }));
  }

  async function authorizeHttpRequest(req, res, url, auth, remoteIp) {
    const ownerDecision = runtime.authorizeHttp(auth, req, url);
    if (ownerDecision.idempotentLogout) return true;
    const rule = ownerDecision.rule || { scope: 'read', mutation: false };
    if (!auth.authenticated || !ownerDecision.ok) {
      const decision = {
        status: ownerDecision.status || auth.failureStatus || 403,
        code: ownerDecision.code || auth.failureCode || 'owner_action_denied',
        // Egress: the integrity refusal's notice rides with the decision so
        // `sendHttpFailure` can put it on the wire; absent on every other refusal.
        ...(typeof ownerDecision.hint === 'string' && ownerDecision.hint
          ? {
            hint: ownerDecision.hint,
            ...(typeof ownerDecision.origin === 'string' && ownerDecision.origin ? { origin: ownerDecision.origin } : {}),
            ...(typeof ownerDecision.message === 'string' && ownerDecision.message ? { message: ownerDecision.message } : {}),
          }
          : {}),
      };
      if (deps.shouldRecordIpAuthFailure?.(auth, decision)) deps.authRateLimiter?.recordAuthFailure(remoteIp);
      deps.auditAuthDecision?.({
        req,
        auth,
        rule,
        decision,
        route: `${req.method} ${url.pathname}`,
        action: 'owner_http_auth',
      });
      sendHttpFailure(res, decision);
      return false;
    }

    if (!auth.isLoopback) {
      const locked = deps.authRateLimiter?.isIpLocked(remoteIp) || { ok: true };
      if (!locked.ok) deps.authRateLimiter?.recordAuthSuccess(remoteIp);
    }
    const rateDecision = deps.rateLimitDecision?.(auth, rule, url.pathname) || { ok: true };
    if (!rateDecision.ok) {
      deps.auditAuthDecision?.({
        req,
        auth,
        rule,
        decision: rateDecision,
        route: `${req.method} ${url.pathname}`,
        action: 'owner_http_rate_limit',
      });
      sendHttpFailure(res, rateDecision);
      return false;
    }
    if (!auth.isLoopback) deps.authRateLimiter?.recordAuthSuccess(remoteIp);
    return true;
  }

  function isLocalOrVerifiedOwner(req) {
    return isLocalOrVerifiedOwnerRequest(req, { isLocalhost: deps.isLocalhost });
  }

  async function dispatchAuthorizedHttpHandler(req, res, url, dispatch) {
    const auth = req?.ctmAuth;
    if (auth?.principal?.kind !== 'owner') return dispatch();
    if (!auth.authenticated && runtime.authorizeHttp(auth, req, url).idempotentLogout) return dispatch();
    try {
      return await runtime.runAction(auth, {
        method: String(req.method || '').toUpperCase(), pathname: url.pathname,
      }, (fresh) => {
        req.ctmAuth = fresh;
        return dispatch();
      });
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('owner_')) {
        sendHttpFailure(res, error);
        return true;
      }
      throw error;
    }
  }

  function sendWsFailure(ws, error) {
    const failure = failureFor(error);
    const closeCode = failure.retryable ? 4009 : 4001;
    try {
      if (ws?.readyState === 1 && typeof ws.send === 'function') {
        deps.wsSend?.(ws, {
          type: 'auth-error',
          error: failure.code,
          code: failure.code,
          retryable: failure.retryable,
        });
      }
    } catch { /* expected: socket may already be closed or its send guard may reject the frame */ }
    try { ws?.close?.(closeCode, failure.code); }
    catch { /* expected: transport is already torn down; no authority state is restored */ }
  }

  const api = require('./api/microsoft-owner');
  api.configure({ runtime });
  api.register();
  return {
    runtime,
    authorizeHttpRequest,
    dispatchAuthorizedHttpHandler,
    sendHttpFailure,
    sendWsFailure,
    isLocalOrVerifiedOwner,
    validateOwnerWebSocketTicket,
    notifyListenerReady: (notify) => {
      notify.ready('CTM listener ready');
      void runtime.initialize();
    },
  };
}

module.exports = {
  createMicrosoftOwnerServer,
  failureFor,
  isLocalOrVerifiedOwnerRequest,
  validateOwnerWebSocketTicket,
  purgeOwnerTickets,
  resolveOwnerRequestContext,
};
