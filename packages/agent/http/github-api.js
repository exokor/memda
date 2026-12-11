'use strict';

// The nine machine-owned GitHub account + login-flow HTTP routes.
//
//   handleGithubApi(req, res, url, deps) -> boolean   (false = not one of these routes)
//
// Mounted from api-memda.js's routeMemdaApi wrapper (NOT the frozen handleMemdaApi body) next to
// the other sibling handlers, and reached on the DESTINATION machine through CTM's peer leg.
//
// The rules every route obeys:
//   * `GET` is a plain metadata/discovery read: no child process, no credential lookup, no API.
//   * every POST validates its EXACT body (unknown keys and wrong types are 400), takes an
//     `expectedRevision` that must be a nonnegative integer (zero is valid), and names opaque
//     server-minted ids only -- never a path, a command, an env var or a token.
//   * every response is `no-store`, and every error is the fixed public envelope
//     `{ error: { code, message }, machineId, revision }` rebuilt from the SHARED error vocabulary,
//     so no raw child error, path or token can ride out.

const {
  githubError,
  redactGithubError,
  GITHUB_ERROR_CODES,
} = require('@memda/shared/github-account-selection');

// The ONE place that answers "are the typed GitHub MCP tools REGISTERED?".
// The lazy registry read happens per request, never at import (see github/capabilities.js).
const {
  getGithubMcpAvailability,
  projectGithubAccountList,
} = require('../github/capabilities');

const PREFIX = '/api/memda/github';
// The two sanctioned profile-id shapes (mirrors the account store's own validator).
const PROFILE_ID_RE = /^(?:ghp_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const BINDING_SCOPES = Object.freeze(['machine', 'project']);

// The HTTP mapping: 400 malformed, 403 authority/resource, 404 unknown,
// 409 revision/identity/selection/machine, 503 CLI/credential/transport unavailable.
const STATUS_BY_CODE = Object.freeze({
  invalid_argument: 400,
  // Selection, machine and configuration mismatches are STATE conflicts, not authority failures:
  // the caller is allowed to ask, and the answer is "reload / pick the right machine".
  account_required: 409,
  account_disabled: 409,
  account_machine_mismatch: 409,
  environment_override: 409,
  github_config_conflict: 409,
  revision_conflict: 409,
  account_mismatch: 409,
  login_expired: 409,
  login_interrupted: 409,
  presentation_unavailable: 409,
  reconnect_required: 409,
  // Resource/scope: the caller may not touch this repository with this account.
  repo_forbidden: 403,
  scope_required: 403,
  account_unknown: 404,
  cli_missing: 503,
  cli_unqualified: 503,
  credential_unavailable: 503,
  network_unavailable: 503,
  context_unavailable: 503,
});

function statusForCode(code) {
  return STATUS_BY_CODE[code] || 500;
}

/**
 * The publishable code for a caught error. A structured error this feature RAISED keeps its fixed
 * code (`revision_conflict`, `account_mismatch`, `account_unknown`, ...); anything else — a raw fs
 * or child error whose message may carry a private path — is rebuilt from the shared allowlist.
 * Raw `error.message` is NEVER projected, even for a known code.
 */
function publicCode(error, fallback) {
  if (error && error.name === 'GithubError'
    && typeof error.code === 'string' && GITHUB_ERROR_CODES.includes(error.code)) {
    return error.code;
  }
  return redactGithubError(error, fallback).code;
}

function sendJson(res, status, payload) {
  if (res.headersSent) return true;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store, max-age=0',
  });
  res.end(body);
  return true;
}

/** The ONE public error envelope. `code`/`message` come from the shared fixed vocabulary. */
function sendError(res, code, machineId = null, revision = null) {
  const error = githubError(GITHUB_ERROR_CODES.includes(code) ? code : 'invalid_argument');
  return sendJson(res, statusForCode(error.code), {
    error: { code: error.code, message: error.message },
    machineId: typeof machineId === 'string' && machineId !== '' ? machineId : null,
    revision: Number.isInteger(revision) ? revision : null,
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(object, allowed) {
  return Object.keys(object).every((key) => allowed.includes(key));
}

function isOpaqueRef(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isNonnegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Read + parse the JSON body. A malformed or non-object body is the caller's 400, never a throw. */
function readJsonBody(req) {
  const { readBody } = require('./api-utils');
  return readBody(req).then((body) => (isPlainObject(body) ? body : null), () => null);
}

/**
 * The machine identity of one request: the `machine` QUERY wins, and the `x-ctm-machine` HEADER is
 * the ONE fallback. A url-like with no usable `searchParams` (a hand-rolled test double, a malformed
 * URL) is NOT a request failure: it contributes no query value and the header decides, exactly as
 * when the query is absent — so the caller's public error envelope and the machine metadata API are
 * untouched. The caught value never travels: its message can carry the raw URL, query included.
 */
function machineParam(req, url) {
  const headers = (req && req.headers) || {};
  const fromHeader = String(headers['x-ctm-machine'] || headers['X-CTM-Machine'] || '');
  let fromQuery = '';
  try {
    fromQuery = url && url.searchParams ? String(url.searchParams.get('machine') || '') : '';
  } catch {
    // Explicitly fall back to the existing header source: no raw error, no invented machine.
    return fromHeader;
  }
  return fromQuery || fromHeader;
}

/** The runtime factory. Tests inject `deps.getRuntime`; production resolves the lazy singleton. */
function runtimeFactory(deps) {
  if (typeof deps.getRuntime === 'function') return deps.getRuntime;
  return (options) => require('../github/auth-runtime').getGithubAuthRuntime({
    ...options,
    // The EXISTING ownership seam: the connection truth is written by the brain owner, never by a
    // second DB writer in this feature.
    writeConnection: typeof deps.writeBrain === 'function'
      ? (kind, payload) => deps.writeBrain('reportConnection', [kind, payload])
      : null,
  });
}

async function withRuntime(deps, req, res, url, run) {
  const machineId = machineParam(req, url) || null;
  let runtime;
  try {
    runtime = await runtimeFactory(deps)({ machineId });
  } catch (error) {
    // A missing or mismatched machine identity is a CONTEXT failure, not an empty account list.
    sendError(res, publicCode(error, 'context_unavailable'), machineId, null);
    return true;
  }
  try {
    await run(runtime, machineId);
  } catch (error) {
    sendError(res, publicCode(error, 'network_unavailable'), machineId, null);
  }
  return true;
}

/**
 * Validate one POST body against its EXACT key set.
 *
 * @returns {{ok: true, value: object} | {ok: false}}
 */
function validateBody(body, allowedKeys, check) {
  if (!isPlainObject(body) || !hasOnlyKeys(body, allowedKeys)) return { ok: false };
  const value = check(body);
  return value === false ? { ok: false } : { ok: true, value };
}

function expectedRevisionOf(body) {
  return isNonnegativeInteger(body.expectedRevision) ? body.expectedRevision : false;
}

/** Wrap the standard POST shape: parse the body, resolve the runtime, validate, run. */
function handlePost(req, res, url, deps, allowedKeys, check, run) {
  readJsonBody(req).then((body) => withRuntime(deps, req, res, url, async (runtime, machineId) => {
    const parsed = validateBody(body, allowedKeys, check);
    if (!parsed.ok || parsed.value.expectedRevision === false) {
      sendError(res, 'invalid_argument', machineId, null);
      return;
    }
    await run(runtime, parsed.value, machineId);
  })).catch(() => sendError(res, 'invalid_argument', machineParam(req, url) || null, null));
  return true;
}

function handleGithubApi(req, res, url, deps = {}) {
  const p = url && url.pathname;
  const m = req && req.method;
  if (typeof p !== 'string' || !p.startsWith(PREFIX)) return false;

  // -- GET /api/memda/github/accounts --------------------------------------------------------
  if (p === `${PREFIX}/accounts` && m === 'GET') {
    withRuntime(deps, req, res, url, async (runtime, machineId) => {
      const list = await runtime.controller.listAccounts();
      // The store's list object is SHARED (the tool family and the scheduler read the same shape);
      // the projection rebuilds an explicit public subset rather than mutating it, so
      // `status.mcp` can carry the truthful registration fact without touching anything else.
      // api / cli / mcp stay three INDEPENDENT facts: a registered MCP family never implies the
      // API is reachable, and never implies this machine's native CLI is qualified.
      const projected = projectGithubAccountList(list, { mcpAvailability: getGithubMcpAvailability() });
      sendJson(res, 200, { ...projected, machineId: (projected && projected.machineId) || machineId });
    });
    return true;
  }

  // -- GET /api/memda/github/flows/:id -------------------------------------------------------
  let match = /^\/api\/memda\/github\/flows\/([^/]+)$/.exec(p);
  if (match && m === 'GET') {
    const flowId = decodeURIComponent(match[1]);
    withRuntime(deps, req, res, url, async (runtime, machineId) => {
      const flow = runtime.controller.getFlow({ flowId });
      if (!flow) {
        sendError(res, 'account_unknown', machineId, null);
        return;
      }
      if (!flow.terminal && flow.presentationAvailable !== true) {
        // The live buffer is gone (or was never opened): report it rather than rebuilding prompt
        // text from durable flow metadata, which never carries the prompt.
        sendError(res, 'presentation_unavailable', machineId, null);
        return;
      }
      sendJson(res, 200, flow);
    });
    return true;
  }

  // -- POST /api/memda/github/accounts/adopt -------------------------------------------------
  if (p === `${PREFIX}/accounts/adopt` && m === 'POST') {
    return handlePost(req, res, url, deps, ['nativeProfileId', 'login', 'expectedRevision'], (value) => {
      if (typeof value.nativeProfileId !== 'string' || !PROFILE_ID_RE.test(value.nativeProfileId)) return false;
      if (typeof value.login !== 'string' || value.login.length > 39 || !LOGIN_RE.test(value.login)) return false;
      return {
        nativeProfileId: value.nativeProfileId,
        login: value.login,
        expectedRevision: expectedRevisionOf(value),
      };
    }, async (runtime, value, machineId) => {
      const account = await runtime.controller.adoptAccount(value);
      sendJson(res, 200, { account, machineId: account.machineId || machineId });
    });
  }

  // -- POST /api/memda/github/accounts/connect -----------------------------------------------
  if (p === `${PREFIX}/accounts/connect` && m === 'POST') {
    return handlePost(req, res, url, deps, ['expectedAccountId', 'expectedRevision'], (value) => {
      if (value.expectedAccountId != null) return false; // Connect always mints a NEW private profile
      return { expectedAccountId: null, expectedRevision: expectedRevisionOf(value) };
    }, async (runtime, value) => {
      sendJson(res, 200, await runtime.controller.startConnect(value));
    });
  }

  // -- POST /api/memda/github/flows/:id/cancel ----------------------------------------------
  match = /^\/api\/memda\/github\/flows\/([^/]+)\/cancel$/.exec(p);
  if (match && m === 'POST') {
    const flowId = decodeURIComponent(match[1]);
    return handlePost(req, res, url, deps, ['expectedRevision'],
      (value) => ({ expectedRevision: expectedRevisionOf(value) }),
      async (runtime, value, machineId) => {
        const flow = await runtime.controller.cancelFlow({
          flowId,
          expectedRevision: value.expectedRevision,
        });
        if (!flow) {
          sendError(res, 'account_unknown', machineId, null);
          return;
        }
        sendJson(res, 200, flow);
      });
  }

  // -- POST /api/memda/github/accounts/:id/reconnect -----------------------------------------
  match = /^\/api\/memda\/github\/accounts\/([^/]+)\/reconnect$/.exec(p);
  if (match && m === 'POST') {
    const accountId = decodeURIComponent(match[1]);
    if (!isOpaqueRef(accountId)) return sendError(res, 'invalid_argument', machineParam(req, url) || null, null);
    return handlePost(req, res, url, deps, ['expectedRevision'],
      (value) => ({ expectedRevision: expectedRevisionOf(value) }),
      async (runtime, value) => {
        sendJson(res, 200, await runtime.controller.startConnect({
          expectedAccountId: accountId,
          expectedRevision: value.expectedRevision,
        }));
      });
  }

  // -- POST /api/memda/github/accounts/:id/check --------------------------------------------
  match = /^\/api\/memda\/github\/accounts\/([^/]+)\/check$/.exec(p);
  if (match && m === 'POST') {
    const accountId = decodeURIComponent(match[1]);
    if (!isOpaqueRef(accountId)) return sendError(res, 'invalid_argument', machineParam(req, url) || null, null);
    return handlePost(req, res, url, deps, ['expectedRevision'],
      (value) => ({ expectedRevision: expectedRevisionOf(value) }),
      async (runtime, value) => {
        sendJson(res, 200, await runtime.controller.checkAccount({
          accountId,
          expectedRevision: value.expectedRevision,
        }));
      });
  }

  // -- POST /api/memda/github/accounts/:id/disconnect ---------------------------------------
  match = /^\/api\/memda\/github\/accounts\/([^/]+)\/disconnect$/.exec(p);
  if (match && m === 'POST') {
    const accountId = decodeURIComponent(match[1]);
    if (!isOpaqueRef(accountId)) return sendError(res, 'invalid_argument', machineParam(req, url) || null, null);
    return handlePost(req, res, url, deps, ['expectedRevision'],
      (value) => ({ expectedRevision: expectedRevisionOf(value) }),
      async (runtime, value, machineId) => {
        const list = await runtime.controller.disconnectAccount({
          accountId,
          expectedRevision: value.expectedRevision,
        });
        sendJson(res, 200, { ...list, machineId: list.machineId || machineId });
      });
  }

  // -- POST /api/memda/github/bindings -------------------------------------------------------
  if (p === `${PREFIX}/bindings` && m === 'POST') {
    return handlePost(req, res, url, deps, ['scope', 'scopeKey', 'accountId', 'expectedRevision'], (value) => {
      if (!BINDING_SCOPES.includes(value.scope)) return false;
      if (!isOpaqueRef(value.accountId)) return false;
      if (value.scope === 'project') {
        // A project key is a git REMOTE (normalized by the store), never a local path: a caller
        // path, a `~`, a backslash or a NUL is malformed input, refused before it reaches the store.
        if (typeof value.scopeKey !== 'string' || value.scopeKey === '') return false;
        if (/^[/~]/.test(value.scopeKey) || /[\\\u0000]/.test(value.scopeKey)) return false;
      }
      if (value.scope === 'machine' && value.scopeKey != null) return false;
      return {
        scope: value.scope,
        scopeKey: value.scopeKey == null ? null : value.scopeKey,
        accountId: value.accountId,
        expectedRevision: expectedRevisionOf(value),
      };
    }, async (runtime, value, machineId) => {
      const list = await runtime.controller.setBinding(value);
      sendJson(res, 200, { ...list, machineId: list.machineId || machineId });
    });
  }

  return false;
}

module.exports = {
  handleGithubApi,
  sendError,
  sendJson,
  statusForCode,
  isOpaqueRef,
  isNonnegativeInteger,
  PREFIX,
};
