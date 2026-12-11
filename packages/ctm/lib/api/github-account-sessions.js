'use strict';

// The two CTM session-selector routes.
//
//   GET  /api/sessions/github-account?agent_session_id=<provider-or-ctm-id>
//   POST /api/sessions/:id/github-account      body {accountId, expectedRevision}
//
// The GET is the trusted, token-free binding read the Memda MCP layer calls; the POST records the
// owner's desired selector for the NEXT spawn. Neither route carries a token, a profile path, a
// machine override or a git config: the DI service (lib/github-session-context.js) owns all of it.
//
// The factory performs NO global registration and NO I/O of its own; `register()` is an explicit
// call. The outer admin/CSRF/remote-step-up gate and the mirror-session forwarder belong to the
// next change and are injected here (`forwardSession`), never reached from this module
// directly.

const { registerApiRoutes } = require('../api-router');
const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
const { ERROR_MESSAGES } = require('@memda/shared/github-account-selection');
// ONE canonical account-id definition, shared with the service this route writes through: the
// wire format is validated here so a malformed id is a 400 before any service call.
const { isCanonicalAccountId } = require('../github-session-context');

const GET_PATH = '/api/sessions/github-account';
const POST_ROUTE_RE = /^\/api\/sessions\/([^/]+)\/github-account$/;
const MAX_AGENT_SESSION_ID_LENGTH = 160;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// The HTTP mapping from the structured codes ("Error response {error:{code,message},
// machineId,revision}"). Kept local on purpose: a status map is not worth a cross-project import.
const GITHUB_SESSION_STATUS = Object.freeze({
  invalid_argument: 400,
  account_required: 409,
  account_unknown: 404,
  account_disabled: 409,
  account_machine_mismatch: 409,
  account_mismatch: 409,
  revision_conflict: 409,
  github_config_conflict: 409,
  environment_override: 409,
  reconnect_required: 403,
  repo_forbidden: 403,
  scope_required: 403,
  context_unavailable: 503,
  credential_unavailable: 503,
  network_unavailable: 503,
  cli_missing: 503,
  cli_unqualified: 503,
  presentation_unavailable: 503,
});

const FALLBACK_STATUS = 503;
const UNAUTHENTICATED = Object.freeze({
  error: { code: 'caller_unauthenticated', message: 'Authentication required.' },
});

function statusFor(code) {
  return Object.prototype.hasOwnProperty.call(GITHUB_SESSION_STATUS, code)
    ? GITHUB_SESSION_STATUS[code]
    : FALLBACK_STATUS;
}

/** The public, fixed error envelope: a known code + FIXED message, plus machineId/revision only. */
function errorEnvelope(code, error) {
  const known = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code);
  const resolved = known ? code : 'context_unavailable';
  const body = { error: { code: resolved, message: ERROR_MESSAGES[resolved] } };
  if (error && typeof error.machineId === 'string' && error.machineId !== '') body.machineId = error.machineId;
  if (error && Number.isInteger(error.revision)) body.revision = error.revision;
  return { status: statusFor(resolved), body };
}

function bearerOf(req) {
  const header = req && req.headers ? req.headers.authorization : '';
  return String(header || '').replace(/^Bearer\s+/i, '');
}

function validateAgentSessionId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > MAX_AGENT_SESSION_ID_LENGTH || CONTROL_RE.test(value)) return null;
  return value;
}

function validateSessionId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > MAX_AGENT_SESSION_ID_LENGTH || CONTROL_RE.test(value)) return null;
  return value;
}

/**
 * The captured POST path segment arrives RAW: api-router's `paramsFromMatch` copies the regex groups
 * verbatim and `url.pathname` keeps its percent-escapes, so the id is decoded exactly ONCE here --
 * before the mirror forward and before the shape check. A malformed escape (`%zz`, a truncated
 * `%E0%A4%A`), a control character or an over-long id is `invalid_argument`, never a lookup.
 */
function decodeSessionId(raw) {
  if (typeof raw !== 'string') return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return validateSessionId(decoded);
}

function createGithubSessionApi(deps = {}) {
  const service = deps.service;
  const sendJsonResponse = typeof deps.sendJsonResponse === 'function' ? deps.sendJsonResponse : null;
  const readJsonRequestBody = typeof deps.readJsonRequestBody === 'function' ? deps.readJsonRequestBody : null;
  const runtimeEnv = deps.runtimeEnv && typeof deps.runtimeEnv === 'object' ? deps.runtimeEnv : process.env;
  const forwardSession = typeof deps.forwardSession === 'function' ? deps.forwardSession : null;

  function send(res, status, body) {
    // Per-machine session state is never cacheable -- and that must hold on BOTH writers, so the
    // header is set on the response BEFORE an injected shared writer takes over (mirrors
    // lib/api/access-status.js).
    if (res && typeof res.setHeader === 'function' && res.headersSent !== true) {
      try {
        res.setHeader('Cache-Control', 'no-store');
      } catch {
        /* expected: a non-Node response double has no header bag -- the payload is unaffected */
      }
    }
    if (sendJsonResponse) {
      sendJsonResponse(res, status, body);
      return true;
    }
    if (!res || typeof res.writeHead !== 'function') return false;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return true;
  }

  function sendGithubError(res, error) {
    const code = error && typeof error.code === 'string' ? error.code : '';
    const envelope = errorEnvelope(code, error);
    return send(res, envelope.status, envelope.body);
  }

  function requireRuntimeBearer(req, res) {
    // An EMPTY expected token never authenticates: an installation without a runtime token has no
    // callers it can trust. Loopback gets no free pass here (the read+runtime rule).
    const expected = resolveRuntimeGoalToken(runtimeEnv);
    const bearer = bearerOf(req);
    if (!expected || !bearer || !equalToken(bearer, expected)) {
      send(res, 401, UNAUTHENTICATED);
      return false;
    }
    return true;
  }

  async function handleGet(req, res, url) {
    if (!url || url.pathname !== GET_PATH) return false;
    if (!requireRuntimeBearer(req, res)) return true;
    const agentSessionId = validateAgentSessionId(url.searchParams.get('agent_session_id'));
    if (!agentSessionId) return sendGithubError(res, { code: 'invalid_argument' });
    if (!service || typeof service.resolveBinding !== 'function') {
      return sendGithubError(res, { code: 'context_unavailable' });
    }
    try {
      const binding = await service.resolveBinding({ agentSessionId });
      return send(res, 200, {
        ctmSessionId: binding.ctmSessionId,
        machineId: binding.machineId,
        accountId: binding.accountId,
        source: binding.source,
        revision: binding.revision,
      });
    } catch (error) {
      // The caught message is NEVER echoed: only a known fixed code (or the fixed fallback).
      return sendGithubError(res, error);
    }
  }

  async function handlePost(req, res, url, params) {
    const pathname = url && typeof url.pathname === 'string' ? url.pathname : '';
    const match = POST_ROUTE_RE.exec(pathname);
    if (!match) return false;
    const encodedId = typeof params === 'object' && params && params['1'] ? params['1'] : match[1];
    const sessionId = decodeSessionId(encodedId);
    if (!sessionId) return sendGithubError(res, { code: 'invalid_argument' });
    // The mirror-session forwarder runs BEFORE the local read: a forwarded request's body must
    // still be unread here. It is handed the DECODED id (the same value the local path would use).
    if (forwardSession) {
      const forwarded = await forwardSession(req, res, url, sessionId);
      if (forwarded) return true;
    }
    if (!readJsonRequestBody) return sendGithubError(res, { code: 'context_unavailable' });
    let body;
    try {
      body = await readJsonRequestBody(req, res);
    } catch {
      return sendGithubError(res, { code: 'invalid_argument' });
    }
    if (body === null || body === undefined) return true; // the reader already answered
    if (typeof body !== 'object' || Array.isArray(body)) return sendGithubError(res, { code: 'invalid_argument' });
    const keys = Object.keys(body);
    if (keys.length !== 2 || !keys.includes('accountId') || !keys.includes('expectedRevision')) {
      return sendGithubError(res, { code: 'invalid_argument' });
    }
    if (!isCanonicalAccountId(body.accountId)) return sendGithubError(res, { code: 'invalid_argument' });
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
      return sendGithubError(res, { code: 'invalid_argument' });
    }
    if (!service || typeof service.setSessionAccount !== 'function') {
      return sendGithubError(res, { code: 'context_unavailable' });
    }
    try {
      const result = await service.setSessionAccount({
        sessionId,
        accountId: body.accountId,
        expectedRevision: body.expectedRevision,
      });
      return send(res, 200, result);
    } catch (error) {
      return sendGithubError(res, error);
    }
  }

  function register() {
    registerApiRoutes('github-account-sessions', [
      { method: 'GET', path: GET_PATH, handler: (req, res, url) => handleGet(req, res, url) },
      { method: 'POST', regex: POST_ROUTE_RE, handler: (req, res, url, params) => handlePost(req, res, url, params) },
    ]);
  }

  return { handleGet, handlePost, register };
}

/**
 * The INVENTORY registration. `tools/generate-route-golden.js` requires every `lib/api/*.js` module and
 * calls its module-level `register()`, so a module that only exports a factory is invisible to the
 * route golden (and to the capability census that reads it). This publishes the SAME two descriptors
 * the factory serves, built with no dependencies at all: it performs no I/O, reads no credential and
 * authenticates nothing, and a request to the unconfigured default answers the fixed
 * `context_unavailable` (503). Production still registers exactly ONE configured factory
 * (lib/github-session-wiring.js) and never calls this entry.
 */
function register() {
  return createGithubSessionApi({}).register();
}

module.exports = {
  createGithubSessionApi,
  register,
  GET_PATH,
  POST_ROUTE_RE,
  GITHUB_SESSION_STATUS,
};
