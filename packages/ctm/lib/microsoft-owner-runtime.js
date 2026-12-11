'use strict';

const crypto = require('node:crypto');
const ownerPolicy = require('./owner-policy');
const { resolveOwnerAction, getOwnerActionRule, listOwnerActions } = require('./owner-action-manifest');
const { authorizeOwnerBrowserRequest } = require('./owner-request-integrity');
const { createOwnerAdmission } = require('./owner-admission');
const { createOwnerPublicAuthAdmission } = require('./owner-public-auth-admission');
const { createOwnerSessionSockets } = require('./owner-session-sockets');
const ownerConfigApi = require('./microsoft-owner-config');
const { createMicrosoftOidcAdapter } = require('./microsoft-oidc');

const OWNER_COOKIE = '__Host-ctm_owner';
const TRANSACTION_COOKIE = '__Host-ctm_owner_tx';
const DEVICE_COOKIE = 'ctm_token';
const OWNER_STATUS_PATH = '/api/auth/owner/status';
const OWNER_START_PATH = '/api/auth/microsoft/start';
const OWNER_CALLBACK_PATH = '/api/auth/microsoft/callback';
const OWNER_SESSION_PATH = '/api/auth/owner/session';
const OWNER_ACTIVITY_PATH = '/api/auth/owner/activity';
const OWNER_LOGOUT_PATH = '/api/auth/microsoft/logout';
const ENROLLMENT_PATH = '/api/setup/microsoft-owner/enrollment';
const CANDIDATES_PATH = '/api/setup/microsoft-owner/candidates';
const BINDING_PATH = '/api/setup/microsoft-owner/bind';
const BINDING_DELETE_PATH = '/api/setup/microsoft-owner/binding';
const NO_STORE = Object.freeze({
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
});
const OWNER_COOKIE_MAX_BYTES = 2048;
const COOKIE_HEADER_MAX_BYTES = 8192;

function ownerError(code, status = 503) {
  const error = new Error(code);
  error.code = code;
  error.status = status;
  return error;
}

function safeErrorCode(error, fallback = 'owner_auth_unavailable') {
  const code = typeof error?.code === 'string' ? error.code : '';
  const knownStoreCodes = {
    owner_oidc_invalid_response: 'owner_transaction_invalid',
    owner_oidc_unavailable: 'owner_auth_unavailable',
    CTM_OWNER_GENERATION_CONFLICT: 'owner_generation_conflict',
    CTM_OWNER_CANDIDATE_INVALID: 'owner_candidate_invalid',
    CTM_OWNER_ENROLLMENT_INVALID: 'owner_enrollment_invalid',
    CTM_OWNER_INVALID_INPUT: 'owner_invalid_request',
    CTM_OWNER_INVALID_TTL: 'owner_invalid_request',
    CTM_OWNER_INVALID_RETURN_PATH: 'owner_return_path_invalid',
    CTM_OWNER_TRANSACTION_INVALID: 'owner_transaction_invalid',
    CTM_OWNER_IDENTITY_MISMATCH: 'owner_wrong_account',
    CTM_OWNER_LOGIN_NOT_BOUND: 'owner_wrong_account',
  };
  if (knownStoreCodes[code]) return knownStoreCodes[code];
  if (/^CTM_OWNER_[A-Z_]+$/u.test(code)) return fallback;
  if (/^owner_(?:auth|session|transaction|enrollment|candidate|generation|identity)_[a-z_]+$/u.test(code)) return code;
  if (/^owner_(?:invalid_request|return_path_invalid|binding_invalid|action_denied|scope_required|wrong_account)$/u.test(code)) return code;
  return fallback;
}

function errorStatus(code) {
  if (code === 'owner_session_invalid' || code === 'owner_session_revoked'
    || code === 'owner_auth_required') return 401;
  if (code === 'owner_action_denied' || code === 'owner_scope_required'
    || code === 'owner_origin_not_allowed' || code === 'owner_csrf_invalid'
    || code === 'owner_host_not_allowed') return 403;
  if (code === 'owner_generation_conflict') return 409;
  if (code === 'owner_candidate_invalid' || code === 'owner_enrollment_invalid'
    || code === 'owner_transaction_invalid' || code === 'owner_invalid_request'
    || code === 'owner_return_path_invalid') return 400;
  if (code === 'owner_wrong_account') return 403;
  return 503;
}

function singleParam(searchParams, name) {
  const values = searchParams.getAll(name);
  return values.length === 1 ? values[0] : null;
}

function parseOwnerCookie(req) {
  const header = req?.headers?.cookie;
  if (header === undefined) return { present: false, token: null };
  if (typeof header !== 'string' || Buffer.byteLength(header, 'utf8') > COOKIE_HEADER_MAX_BYTES) {
    return { present: /(?:^|;\s*)__Host-ctm_owner\s*=/.test(String(header || '')), invalid: true };
  }
  const found = [];
  for (const item of header.split(';')) {
    const pair = item.trim();
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    if (name === OWNER_COOKIE) found.push(pair.slice(separator + 1).trim());
  }
  if (!found.length) return { present: false, token: null };
  if (found.length !== 1 || !found[0]
    || Buffer.byteLength(found[0], 'utf8') > OWNER_COOKIE_MAX_BYTES
    || !/^[A-Za-z0-9_-]+$/u.test(found[0])) return { present: true, invalid: true };
  return { present: true, token: found[0] };
}

function hasConflictingCredential(req, url) {
  const authorization = req?.headers?.authorization;
  const bearer = typeof authorization === 'string'
    ? /^\s*Bearer\s+\S+/iu.test(authorization)
    : Array.isArray(authorization) && authorization.some((value) => /^\s*Bearer\s+\S+/iu.test(String(value)));
  // Legacy desktop image/download URLs append an empty token after the device
  // cookie is cleared. An empty value is not a credential; any nonempty value,
  // including one hidden behind a duplicate empty parameter, remains a conflict.
  return bearer || !!url?.searchParams?.getAll('token').some((value) => value !== '');
}

function fixedHttpsOrigin(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password
    || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin === 'null') return null;
  return parsed.origin;
}

function browserNavigation(req) {
  return req?.method === 'GET'
    && req.headers?.['sec-fetch-mode'] === 'navigate'
    && req.headers?.['sec-fetch-dest'] === 'document';
}

function requestHasPinnedHost(req, origin) {
  const supplied = req?.headers?.host;
  if (typeof supplied !== 'string' || !supplied || supplied !== supplied.trim()
    || /[\s,\\/?#@]/u.test(supplied)) return false;
  try { return new URL(`https://${supplied}`).origin === origin; } catch { return false; }
}

function cookieValue(req, name, maximumBytes = COOKIE_HEADER_MAX_BYTES) {
  const header = req?.headers?.cookie;
  if (typeof header !== 'string' || Buffer.byteLength(header, 'utf8') > maximumBytes) return null;
  const values = [];
  for (const item of header.split(';')) {
    const pair = item.trim();
    const separator = pair.indexOf('=');
    if (separator <= 0 || pair.slice(0, separator).trim() !== name) continue;
    values.push(pair.slice(separator + 1).trim());
  }
  return values.length === 1 && values[0] ? values[0] : null;
}

function sanitizeLabel(value) {
  const label = String(value || 'Microsoft owner').replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return label.slice(0, 120) || 'Microsoft owner';
}

function createMicrosoftOwnerRuntime(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const readStore = deps.readStore;
  const mutateStore = deps.mutateStore;
  if (typeof readStore !== 'function' || typeof mutateStore !== 'function') {
    throw new TypeError('Microsoft owner runtime requires readStore and mutateStore callbacks');
  }

  const secretByAuth = new WeakMap();
  const socketFailures = new WeakMap();
  const initializationRetryCooldownMs = Number.isSafeInteger(deps.initializationRetryCooldownMs)
    && deps.initializationRetryCooldownMs > 0 ? deps.initializationRetryCooldownMs : 5_000;
  let config = null;
  let oidcPromise = null;
  let initialization = null;
  let initializationSucceeded = false;
  let initializationFailureAt = null;
  let authorityTransition = false;
  let authorityTransitionGeneration = 0;
  let disposed = false;
  let state = {
    configured: false,
    ready: true,
    bound: false,
    reason: 'owner_auth_unconfigured',
    instanceId: '',
    origin: '',
    originMatchesPinned: false,
  };
  try {
    state.configured = typeof deps.isConfigured === 'function' ? !!deps.isConfigured() : false;
    state.ready = !state.configured;
    state.reason = state.configured ? 'owner_auth_unavailable' : 'owner_auth_unconfigured';
  } catch {
    state.configured = true;
    state.ready = false;
    state.reason = 'owner_auth_unavailable';
  }

  const sockets = createOwnerSessionSockets({
    now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    checkIntervalMs: deps.socketCheckIntervalMs,
  });
  const publicAuthAdmission = deps.publicAuthAdmission || createOwnerPublicAuthAdmission({
    now,
    clientKey: deps.publicAuthClientKey,
  });

  function safeReport(operation, error) {
    const code = safeErrorCode(error);
    try { deps.audit?.({ event: 'microsoft_owner_error', operation, code }); }
    catch { /* expected: secondary audit failure must not replace the sanitized auth result */ }
    try { deps.errorSink?.report?.(`microsoft-owner-${operation}`, new Error(code), { code }); }
    catch { /* expected: error sink is advisory; store/provider errors stay sanitized */ }
  }

  function auditLifecycle(operation, outcome, details = {}) {
    const event = { event: 'microsoft_owner_lifecycle', operation, outcome };
    if (Number.isSafeInteger(details.generation) && details.generation >= 0) event.generation = details.generation;
    if (typeof details.sessionId === 'string' && details.sessionId) {
      event.sessionHash = crypto.createHash('sha256').update(details.sessionId).digest('hex').slice(0, 16);
    }
    if (typeof details.code === 'string' && /^owner_[a-z0-9_]{1,64}$/u.test(details.code)) event.code = details.code;
    try { deps.audit?.(event); }
    catch { /* expected: lifecycle audit is advisory and cannot grant or deny authority */ }
  }

  function sendJson(res, status, payload, headers = {}) {
    const body = payload && typeof payload === 'object' && typeof payload.error === 'string'
      ? {
        ...payload,
        code: typeof payload.code === 'string' && payload.code ? payload.code : payload.error,
        retryable: payload.retryable === undefined ? status >= 500 : payload.retryable,
      }
      : payload;
    const merged = { ...NO_STORE, 'Content-Type': 'application/json; charset=utf-8', ...headers };
    if (typeof deps.sendJsonResponse === 'function') {
      deps.sendJsonResponse(res, status, body, merged);
      return;
    }
    res.writeHead(status, merged);
    res.end(JSON.stringify(body));
  }

  function endEmpty(res, status, headers = {}) {
    res.writeHead(status, { ...NO_STORE, ...headers });
    res.end();
  }

  function writeFailure(res, error, fallback = 'owner_auth_unavailable') {
    const code = safeErrorCode(error, fallback);
    const status = error?.status || errorStatus(code);
    const retryable = status >= 500;
    sendJson(res, status, { error: code, retryable }, {
      ...NO_STORE,
      ...(retryable ? { 'Retry-After': '2' } : {}),
    });
  }

  async function storeRead(method, args = []) {
    try {
      return await readStore(method, args);
    } catch (error) {
      safeReport(`read-${method}`, error);
      throw ownerError('owner_auth_unavailable');
    }
  }

  async function storeMutation(action, args = []) {
    try {
      return await mutateStore(action, args);
    } catch (error) {
      safeReport(`mutation-${action}`, error);
      const code = safeErrorCode(error);
      throw ownerError(code, errorStatus(code));
    }
  }

  function internalStatus() {
    return { ...state };
  }

  function publicStatus() {
    return {
      enabled: state.configured,
      loginAvailable: state.configured && state.ready && !authorityTransition && state.bound,
      state: !state.configured ? 'unconfigured'
        : !state.ready || authorityTransition ? 'unavailable'
          : state.bound ? 'bound' : 'unbound',
    };
  }

  function setBound(binding) {
    state.bound = binding?.active === true;
    if (state.ready) state.reason = state.bound ? 'owner_auth_ready' : 'owner_auth_unbound';
  }

  async function cleanupArtifacts() {
    if (disposed) return { ok: true, skipped: true };
    if (initializationFailureAt !== null && !initializationCooldownActive()) await initialize();
    if (authorityTransition || !state.configured || !state.ready || !config) {
      return { ok: true, skipped: true };
    }
    try {
      const result = await storeMutation('cleanupOwnerArtifacts', [{ now: Number(now()), limit: 256 }]);
      return { ok: true, ...(result && typeof result === 'object' ? result : {}) };
    } catch (error) {
      return { ok: false, code: safeErrorCode(error) };
    }
  }

  function initializationCooldownActive() {
    if (initializationFailureAt === null) return false;
    let current;
    try { current = Number(now()); }
    catch { return true; }
    return !Number.isFinite(current) || current - initializationFailureAt < initializationRetryCooldownMs;
  }

  async function initialize() {
    if (disposed) return internalStatus();
    if (initialization) return initialization;
    if (initializationSucceeded) return internalStatus();
    if (initializationCooldownActive()) return internalStatus();

    const transition = beginAuthorityTransition();
    if (transition === null) return internalStatus();
    const attempt = (async () => {
      let succeeded = false;
      try {
        const flags = typeof deps.loadSettings === 'function'
          ? await deps.loadSettings({ canonicalOrigin: '', instanceId: '' })
          : ownerConfigApi.readMicrosoftOwnerSettings(undefined, { canonicalOrigin: '', instanceId: '' });
        const hasClientSetup = !!String(flags?.clientId || '').trim() || !!String(flags?.clientSecretFile || '').trim();
        if (!hasClientSetup) {
          config = null;
          oidcPromise = null;
          state = { configured: false, ready: true, bound: false, reason: 'owner_auth_unconfigured', instanceId: '', origin: '', originMatchesPinned: false };
          succeeded = true;
          return internalStatus();
        }
        config = null;
        oidcPromise = null;
        state = { configured: true, ready: false, bound: false, reason: 'owner_auth_unavailable', instanceId: '', origin: '', originMatchesPinned: false };
        if (!String(flags?.clientId || '').trim() || !String(flags?.clientSecretFile || '').trim()) return internalStatus();

        const pinnedOriginRaw = typeof deps.resolveCanonicalOrigin === 'function'
          ? await deps.resolveCanonicalOrigin()
          : '';
        const pinnedOrigin = fixedHttpsOrigin(pinnedOriginRaw);
        const instanceId = typeof deps.getDurableInstanceId === 'function'
          ? String(await deps.getDurableInstanceId() || '').trim()
          : '';
        if (!pinnedOrigin || !instanceId) return internalStatus();
        state.instanceId = instanceId;
        state.origin = pinnedOrigin;
        state.originMatchesPinned = true;
        const settings = { ...flags, canonicalOrigin: pinnedOrigin, instanceId };

        const loaded = typeof deps.loadOwnerConfig === 'function'
          ? await deps.loadOwnerConfig(settings)
          : await ownerConfigApi.loadMicrosoftOwnerConfig(settings);
        if (!loaded?.ok || !loaded.config) {
          state.reason = loaded?.code === 'owner_auth_unconfigured' ? 'owner_auth_unconfigured' : 'owner_auth_unavailable';
          state.configured = loaded?.code !== 'owner_auth_unconfigured';
          state.ready = !state.configured;
          succeeded = !state.configured;
          return internalStatus();
        }
        if (loaded.config.canonicalOrigin !== pinnedOrigin || loaded.config.instanceId !== instanceId) {
          safeReport('initialize', ownerError('owner_auth_unavailable'));
          return internalStatus();
        }

        // Only the explicit, non-enumerable fingerprint and safe dimensions cross into storage.
        const safeConfig = {
          fingerprint: loaded.config.fingerprint,
          issuer: loaded.config.issuer,
          tenantId: loaded.config.tenantId,
          clientId: loaded.config.clientId,
          instanceId,
          origin: pinnedOrigin,
          sessionAbsoluteMs: loaded.config.sessionAbsoluteMs,
          sessionIdleMs: loaded.config.sessionIdleMs,
          now: Number(now()),
        };
        const reconciled = await storeMutation('reconcileOwnerConfig', [safeConfig]);
        config = loaded.config;
        const revoked = Array.isArray(reconciled?.revokedSessionIds) ? reconciled.revokedSessionIds : [];
        if (revoked.length) {
          purgeAndCloseAll();
          auditLifecycle('revoke', 'success', { generation: reconciled?.binding?.generation });
        }
        setBound(reconciled?.binding);
        state.ready = true;
        state.reason = state.bound ? 'owner_auth_ready' : 'owner_auth_unbound';
        succeeded = true;
        return internalStatus();
      } catch (error) {
        safeReport('initialize', error);
        state = {
          ...state,
          ready: false,
          reason: 'owner_auth_unavailable',
          bound: false,
        };
        return internalStatus();
      } finally {
        initializationSucceeded = succeeded;
        if (succeeded) {
          initializationFailureAt = null;
        } else {
          try {
            const failedAt = Number(now());
            initializationFailureAt = Number.isFinite(failedAt) ? failedAt : 0;
          } catch { initializationFailureAt = 0; }
        }
        endAuthorityTransition(transition);
      }
    })();
    initialization = attempt;
    attempt.then(
      () => { if (initialization === attempt) initialization = null; },
      () => { if (initialization === attempt) initialization = null; },
    );
    return attempt;
  }

  async function retryInitializationIfDue() {
    if (initializationFailureAt === null || initializationCooldownActive()) return internalStatus();
    return initialize();
  }

  async function getOidcAdapter() {
    if (!oidcPromise) {
      if (!config) throw ownerError('owner_auth_unavailable');
      const create = deps.createOidcAdapter || createMicrosoftOidcAdapter;
      // Keep the original private config object: its clientSecret is non-enumerable.
      oidcPromise = Promise.resolve().then(() => create(config, {
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        now,
        ...(deps.loadOidcClient ? { loadClient: deps.loadOidcClient } : {}),
      })).catch((error) => {
        oidcPromise = null;
        safeReport('oidc-discovery', error);
        throw ownerError('owner_auth_unavailable');
      });
    }
    return oidcPromise;
  }

  async function resolveToken(token) {
    if (!state.configured || !state.ready || authorityTransition || !config) {
      return { ok: false, code: 'owner_auth_unavailable', status: 503 };
    }
    const result = await storeRead('resolveOwnerSession', [{
      token,
      origin: config.canonicalOrigin,
      instanceId: config.instanceId,
      now: Number(now()),
    }]);
    return result && typeof result === 'object' ? result : { ok: false, code: 'owner_auth_unavailable', status: 503 };
  }

  function failedAuth(code, status = 401) {
    return {
      authenticated: false,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      scopes: new Set(),
      stepUpFresh: false,
      failureCode: code,
      failureStatus: status,
    };
  }

  function contextFromSession(token, session) {
    if (!session?.ok || typeof session.sessionId !== 'string'
      || !Number.isSafeInteger(session.generation)
      || !Number.isSafeInteger(session.expiresAt)
      || !Number.isSafeInteger(session.idleExpiresAt)) return failedAuth('owner_session_invalid', 401);
    const label = sanitizeLabel(session.displayLabel);
    const auth = {
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: session.sessionId,
      ownerGeneration: session.generation,
      expiresAt: session.expiresAt,
      idleExpiresAt: session.idleExpiresAt,
      ownerExpiresAt: session.expiresAt,
      ownerIdleExpiresAt: session.idleExpiresAt,
      instanceId: session.instanceId || config?.instanceId || '',
      origin: session.origin || config?.canonicalOrigin || '',
      displayLabel: label,
      tokenLabel: label,
      deviceId: `owner:${session.sessionId}`,
      scopes: new Set(Array.from(new Set(listOwnerActions()
        .filter((action) => action.ownerAccess === 'human')
        .map((action) => action.scope))).sort()),
      stepUpFresh: false,
      transport: 'https',
      hardExpiresAt: session.expiresAt,
    };
    secretByAuth.set(auth, {
      token,
      csrfToken: session.csrfToken,
      sessionId: session.sessionId,
      generation: session.generation,
    });
    return auth;
  }

  async function authenticateToken(token) {
    let resolved;
    try { resolved = await resolveToken(token); }
    catch { return failedAuth('owner_auth_unavailable', 503); }
    if (!resolved?.ok) {
      const unavailable = resolved?.status === 503 || resolved?.code === 'owner_auth_unavailable';
      return failedAuth(unavailable ? 'owner_auth_unavailable' : 'owner_session_invalid', unavailable ? 503 : 401);
    }
    return contextFromSession(token, resolved);
  }

  async function authenticateRequest(req, url) {
    const parsed = parseOwnerCookie(req);
    if (!parsed.present) return null;
    if (parsed.invalid || hasConflictingCredential(req, url)) return failedAuth('owner_session_invalid', 401);
    return authenticateToken(parsed.token);
  }

  async function revalidateAuth(auth) {
    const privateValues = auth && secretByAuth.get(auth);
    if (!privateValues) throw ownerError('owner_session_invalid', 401);
    const fresh = await authenticateToken(privateValues.token);
    if (!fresh.authenticated || fresh.ownerSessionId !== auth.ownerSessionId
      || fresh.ownerGeneration !== auth.ownerGeneration) throw ownerError('owner_session_invalid', 401);
    return fresh;
  }

  function requestIntegrity(req, auth, websocket = false) {
    const privateValues = auth && secretByAuth.get(auth);
    return authorizeOwnerBrowserRequest(req, {
      canonicalOrigin: config?.canonicalOrigin,
      csrfToken: privateValues?.csrfToken,
      websocket,
    });
  }

  function sameOriginLogoutRecoveryAllowed(req) {
    if (!config || req?.headers?.origin !== config.canonicalOrigin) return false;
    return authorizeOwnerBrowserRequest({
      method: 'GET',
      headers: req?.headers || Object.create(null),
    }, { canonicalOrigin: config.canonicalOrigin }).ok;
  }

  function authorizeHttp(auth, req, url) {
    if (!auth?.authenticated) {
      if (String(req?.method || '').toUpperCase() === 'POST'
        && url?.pathname === OWNER_LOGOUT_PATH && auth?.failureStatus !== 503) {
        return { ok: true, idempotentLogout: true };
      }
      return { ok: false, status: auth?.failureStatus || 401, code: auth?.failureCode || 'owner_auth_required' };
    }
    if (!ownerPolicy.isVerifiedOwner(auth)) return { ok: false, status: 401, code: 'owner_auth_required' };
    const action = { method: String(req?.method || '').toUpperCase(), pathname: url?.pathname };
    const rule = getOwnerActionRule(action);
    const decision = ownerPolicy.authorizeOwner(auth, rule, action);
    if (!decision.ok) return decision;
    const integrity = requestIntegrity(req, auth);
    return integrity.ok ? { ok: true, rule, action } : integrity;
  }

  function authorizeWs(auth, req, type) {
    const action = { wsType: type };
    const rule = getOwnerActionRule(action);
    const decision = ownerPolicy.authorizeOwner(auth, rule, action);
    if (!decision.ok) return decision;
    if (req?.ownerHandshakeVerified === true) return { ok: true, rule, action };
    const integrity = requestIntegrity(req, auth, true);
    return integrity.ok ? { ok: true, rule, action } : integrity;
  }

  const admission = createOwnerAdmission({
    now,
    validate: revalidateAuth,
  });

  function beginAuthorityTransition() {
    if (authorityTransition || disposed) return null;
    authorityTransition = true;
    authorityTransitionGeneration += 1;
    admission.fenceAll();
    return authorityTransitionGeneration;
  }

  function endAuthorityTransition(transition) {
    if (transition === authorityTransitionGeneration) authorityTransition = false;
  }

  function failClosedAuthorityTransition(transition) {
    if (transition !== authorityTransitionGeneration) return;
    state.ready = false;
    state.bound = false;
    state.reason = 'owner_auth_unavailable';
    // Keep authorityTransition asserted until process restart or trusted recovery.
  }

  function purgeAndClose(sessionIds) {
    const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === 'string' && id)));
    if (ids.length) {
      try { deps.purgeOwnerTickets?.(ids); }
      catch { /* expected: socket revocation and the committed store state still deny authority */ }
      sockets.closeSessions(ids, 'owner_session_revoked');
    }
  }

  function purgeAndCloseAll() {
    try { deps.purgeOwnerTickets?.(null); }
    catch { /* expected: durable revocation and the socket controller still deny authority */ }
    sockets.closeAll('owner_session_revoked');
  }

  async function runAction(auth, actionInput, dispatch) {
    if (disposed || authorityTransition || !state.configured || !state.ready || !config) {
      throw ownerError('owner_auth_unavailable');
    }
    const action = resolveOwnerAction(actionInput);
    const authorized = action && (action.kind === 'http'
      ? ownerPolicy.authorizeOwner(auth, getOwnerActionRule(actionInput), actionInput)
      : ownerPolicy.authorizeOwner(auth, getOwnerActionRule(actionInput), actionInput));
    if (!authorized?.ok) throw ownerError(authorized?.code || 'owner_action_denied', authorized?.status || 403);
    return admission.run(auth, action, (fresh) => dispatch(fresh, action));
  }

  async function ensureLocal(req, res) {
    let local = false;
    try { local = typeof deps.isLocalhost === 'function' && !!deps.isLocalhost(req); }
    catch { /* expected: false below denies access when transport locality cannot be verified */ }
    if (local) return true;
    sendJson(res, 403, { error: 'localhost_required' }, NO_STORE);
    return false;
  }

  async function readBody(req) {
    if (typeof deps.readJsonRequestBody !== 'function') throw ownerError('owner_auth_unavailable');
    try {
      const body = await deps.readJsonRequestBody(req);
      return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    } catch {
      throw ownerError('owner_invalid_request', 400);
    }
  }

  function ownerSessionFailure(res, auth) {
    const status = auth?.failureStatus || 401;
    sendJson(res, status, { error: auth?.failureCode || 'owner_auth_required' }, NO_STORE);
  }

  async function handleOwnerApi(req, res, url) {
    if (authorityTransition) {
      sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
      return true;
    }
    const method = String(req.method || '').toUpperCase();
    if (method === 'GET' && url.pathname === OWNER_SESSION_PATH) {
      const auth = req.ctmAuth || await authenticateRequest(req, url);
      if (!ownerPolicy.isVerifiedOwner(auth)) return ownerSessionFailure(res, auth);
      const privateValues = secretByAuth.get(auth);
      sendJson(res, 200, {
        sessionId: auth.ownerSessionId,
        csrfToken: privateValues?.csrfToken || '',
        expiresAt: auth.expiresAt,
        idleExpiresAt: auth.idleExpiresAt,
        instanceId: auth.instanceId,
        displayLabel: auth.displayLabel,
      }, NO_STORE);
      return true;
    }

    if (method === 'POST' && url.pathname === OWNER_ACTIVITY_PATH) {
      const auth = req.ctmAuth || await authenticateRequest(req, url);
      if (!ownerPolicy.isVerifiedOwner(auth)) return ownerSessionFailure(res, auth);
      const integrity = requestIntegrity(req, auth);
      if (!integrity.ok) {
        sendJson(res, integrity.status || 403, { error: integrity.code || 'owner_csrf_invalid' }, NO_STORE);
        return true;
      }
      let result;
      try {
        result = await storeMutation('recordOwnerActivity', [{
          sessionId: auth.ownerSessionId,
          generation: auth.ownerGeneration,
          now: Number(now()),
        }]);
      } catch (error) {
        auditLifecycle('activity', 'failure', {
          sessionId: auth.ownerSessionId,
          generation: auth.ownerGeneration,
          code: safeErrorCode(error),
        });
        throw error;
      }
      if (!result?.ok) {
        auditLifecycle('activity', 'failure', {
          sessionId: auth.ownerSessionId,
          generation: auth.ownerGeneration,
          code: 'owner_session_invalid',
        });
        sendJson(res, result?.code === 'expired' ? 401 : 503, { error: 'owner_session_invalid' }, NO_STORE);
        return true;
      }
      auth.idleExpiresAt = result.idleExpiresAt;
      auth.ownerIdleExpiresAt = result.idleExpiresAt;
      auditLifecycle('activity', 'success', {
        sessionId: auth.ownerSessionId,
        generation: result.generation ?? auth.ownerGeneration,
      });
      endEmpty(res, 204);
      return true;
    }

    if (method === 'POST' && url.pathname === OWNER_LOGOUT_PATH) {
      const auth = req.ctmAuth || await authenticateRequest(req, url);
      if (!ownerPolicy.isVerifiedOwner(auth)) {
        if (auth?.failureStatus === 503) {
          sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
        } else {
          if (!sameOriginLogoutRecoveryAllowed(req)) {
            sendJson(res, 403, { error: 'owner_origin_not_allowed' }, NO_STORE);
            return true;
          }
          endEmpty(res, 204, { 'Set-Cookie': `${OWNER_COOKIE}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
        }
        return true;
      }
      const integrity = requestIntegrity(req, auth);
      if (!integrity.ok) {
        sendJson(res, integrity.status || 403, { error: integrity.code || 'owner_csrf_invalid' }, NO_STORE);
        return true;
      }
      const body = await readBody(req);
      if (body.allSessions !== undefined && typeof body.allSessions !== 'boolean') {
        sendJson(res, 400, { error: 'owner_logout_invalid' }, NO_STORE);
        return true;
      }
      const allSessions = body.allSessions === true;
      let result;
      const transition = allSessions ? beginAuthorityTransition() : null;
      if (allSessions && transition === null) {
        sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
        return true;
      }
      try {
        if (allSessions) {
          result = await storeMutation('revokeOwnerSessions', [{ allSessions: true, now: Number(now()) }]);
        } else {
          result = await admission.closeSession(auth.ownerSessionId, (sessionId) =>
            storeMutation('revokeOwnerSessions', [{ sessionId, now: Number(now()) }]));
        }
      } catch (error) {
        if (allSessions) {
          purgeAndCloseAll();
          failClosedAuthorityTransition(transition);
        } else {
          purgeAndClose([auth.ownerSessionId]);
        }
        auditLifecycle('revoke', 'failure', {
          generation: auth.ownerGeneration,
          sessionId: allSessions ? undefined : auth.ownerSessionId,
          code: safeErrorCode(error),
        });
        sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
        return true;
      }
      const revokedSessionIds = Array.isArray(result?.revokedSessionIds)
        ? result.revokedSessionIds : [auth.ownerSessionId];
      if (allSessions) {
        purgeAndCloseAll();
        endAuthorityTransition(transition);
      } else {
        purgeAndClose(revokedSessionIds);
      }
      auditLifecycle('revoke', 'success', {
        generation: auth.ownerGeneration,
        sessionId: allSessions ? undefined : auth.ownerSessionId,
      });
      endEmpty(res, 204, { 'Set-Cookie': `${OWNER_COOKIE}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
      return true;
    }

    if (url.pathname === ENROLLMENT_PATH && method === 'POST') {
      if (!await ensureLocal(req, res)) return true;
      if (!state.configured || !state.ready || !config) {
        sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
        return true;
      }
      const body = await readBody(req);
      const expectedGeneration = body.expectedGeneration;
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
        sendJson(res, 400, { error: 'owner_generation_required' }, NO_STORE);
        return true;
      }
      const enrollment = await storeMutation('openOwnerEnrollment', [{ expectedGeneration, now: Number(now()) }]);
      const startUrl = new URL(OWNER_START_PATH, config.canonicalOrigin);
      startUrl.searchParams.set('enrollmentId', enrollment.id);
      sendJson(res, 201, { enrollmentId: enrollment.id, expiresAt: enrollment.expiresAt, startUrl: startUrl.href }, NO_STORE);
      return true;
    }

    if (url.pathname === CANDIDATES_PATH && method === 'GET') {
      if (!await ensureLocal(req, res)) return true;
      const candidates = await storeRead('listOwnerCandidates', [{ now: Number(now()), limit: 20 }]);
      const binding = await storeRead('getOwnerBinding', []);
      const safeCandidates = (Array.isArray(candidates) ? candidates : []).map((candidate) => ({
        candidateId: candidate.candidateId,
        enrollmentId: candidate.enrollmentId,
        displayLabel: sanitizeLabel(candidate.displayLabel),
        identityFingerprint: crypto.createHash('sha256').update(String(candidate.subject || '')).digest('hex'),
        verifiedAt: candidate.verifiedAt,
        expiresAt: candidate.expiresAt,
      }));
      sendJson(res, 200, {
        binding: {
          generation: Number.isSafeInteger(binding?.generation) ? binding.generation : null,
          active: binding?.active === true,
        },
        candidates: safeCandidates,
      }, NO_STORE);
      return true;
    }

    if (url.pathname === BINDING_PATH && method === 'POST') {
      if (!await ensureLocal(req, res)) return true;
      const body = await readBody(req);
      const expectedGeneration = body.expectedGeneration;
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0
        || typeof body.enrollmentId !== 'string' || typeof body.candidateId !== 'string') {
        sendJson(res, 400, { error: 'owner_binding_invalid' }, NO_STORE);
        return true;
      }
      const transition = beginAuthorityTransition();
      if (transition === null) {
        sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
        return true;
      }
      let keepClosed = false;
      try {
        const result = await storeMutation('bindOwnerCandidate', [{
          expectedGeneration,
          enrollmentId: body.enrollmentId,
          candidateId: body.candidateId,
          now: Number(now()),
        }]);
        setBound(result?.binding);
        purgeAndCloseAll();
        auditLifecycle('bind', 'success', { generation: result?.binding?.generation });
        sendJson(res, 200, { bound: true, generation: result?.binding?.generation }, NO_STORE);
      } catch (error) {
        const code = safeErrorCode(error, 'owner_binding_invalid');
        auditLifecycle('bind', 'failure', { code });
        if (!['owner_binding_invalid', 'owner_generation_conflict', 'owner_candidate_invalid', 'owner_enrollment_invalid', 'owner_invalid_request'].includes(code)) {
          keepClosed = true;
          purgeAndCloseAll();
          failClosedAuthorityTransition(transition);
        }
        writeFailure(res, error, 'owner_binding_invalid');
      } finally {
        if (!keepClosed) endAuthorityTransition(transition);
      }
      return true;
    }

    if (url.pathname === BINDING_DELETE_PATH && method === 'DELETE') {
      if (!await ensureLocal(req, res)) return true;
      const body = await readBody(req);
      const expectedGeneration = body.expectedGeneration;
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
        sendJson(res, 400, { error: 'owner_generation_required' }, NO_STORE);
        return true;
      }
      const transition = beginAuthorityTransition();
      if (transition === null) {
        sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
        return true;
      }
      let keepClosed = false;
      try {
        const result = await storeMutation('unbindOwner', [{ expectedGeneration, now: Number(now()) }]);
        setBound(result?.binding);
        purgeAndCloseAll();
        auditLifecycle('unbind', 'success', { generation: result?.binding?.generation });
        sendJson(res, 200, { bound: false, generation: result?.binding?.generation }, NO_STORE);
      } catch (error) {
        const code = safeErrorCode(error, 'owner_binding_invalid');
        auditLifecycle('unbind', 'failure', { code });
        if (!['owner_binding_invalid', 'owner_generation_conflict', 'owner_invalid_request'].includes(code)) {
          keepClosed = true;
          purgeAndCloseAll();
          failClosedAuthorityTransition(transition);
        }
        writeFailure(res, error, 'owner_binding_invalid');
      } finally {
        if (!keepClosed) endAuthorityTransition(transition);
      }
      return true;
    }

    return false;
  }

  async function closeKnownSessions(ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    try {
      await admission.closeAll(ids, (sessionIds) => Promise.all(sessionIds.map((sessionId) =>
        storeMutation('revokeOwnerSessions', [{ sessionId, now: Number(now()) }]))));
    } catch {
      purgeAndClose(ids);
    }
  }

  function setCookieHeaders(...cookies) {
    return cookies.filter(Boolean);
  }

  function ownerCookie(token, expiresAt) {
    const remaining = Math.max(0, Math.floor((expiresAt - Number(now())) / 1000));
    return `${OWNER_COOKIE}=${token}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${remaining}`;
  }

  function clearTransactionCookie() {
    return `${TRANSACTION_COOKIE}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  function clearDeviceCookie() {
    return `${DEVICE_COOKIE}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  function publicHostCheck(req, url, { allowProviderRedirect = false } = {}) {
    void url;
    const canonicalOrigin = config?.canonicalOrigin || state.origin;
    if (!canonicalOrigin) return { ok: false, status: 503, code: 'owner_auth_unavailable' };
    // Setup may start this cross-site top-level navigation from localhost. The
    // transaction cookie plus one-time state bind the callback; only the pinned
    // canonical Host and a browser document navigation are accepted here.
    if (!allowProviderRedirect && req?.method !== 'GET') return { ok: false, status: 403, code: 'owner_navigation_required' };
    return requestHasPinnedHost(req, canonicalOrigin)
      ? { ok: true }
      : { ok: false, status: 403, code: 'owner_host_not_allowed' };
  }

  async function start(req, res, url) {
    if (!browserNavigation(req)) {
      sendJson(res, 403, { error: 'owner_navigation_required' }, NO_STORE);
      return true;
    }
    if (initializationFailureAt !== null && !initializationCooldownActive()) await initialize();
    const hostCheck = publicHostCheck(req, url);
    if (!hostCheck.ok) {
      sendJson(res, hostCheck.status || 403, { error: hostCheck.code || 'owner_host_not_allowed' }, NO_STORE);
      return true;
    }
    if (!state.configured || !state.ready || authorityTransition || !config) {
      sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
      return true;
    }
    const returnValues = url.searchParams.getAll('return_to');
    const legacyReturnValues = url.searchParams.getAll('returnTo');
    if (returnValues.length > 1 || legacyReturnValues.length > 1) {
      sendJson(res, 400, { error: 'owner_return_path_invalid' }, NO_STORE);
      return true;
    }
    const returnPath = returnValues.length ? returnValues[0] : '/';
    if ((returnPath !== '/' && returnPath !== '/setup.html')
      || (legacyReturnValues.length === 1 && legacyReturnValues[0] !== returnPath)) {
      sendJson(res, 400, { error: 'owner_return_path_invalid' }, NO_STORE);
      return true;
    }
    const surfaces = url.searchParams.getAll('surface');
    if (surfaces.length > 1 || (surfaces.length === 1 && surfaces[0] !== 'desktop')) {
      sendJson(res, 400, { error: 'owner_surface_invalid' }, NO_STORE);
      return true;
    }
    if (url.searchParams.has('token')) {
      sendJson(res, 400, { error: 'owner_session_invalid' }, NO_STORE);
      return true;
    }
    const enrollmentValues = url.searchParams.getAll('enrollmentId');
    if (enrollmentValues.length > 1) {
      sendJson(res, 400, { error: 'owner_enrollment_invalid' }, NO_STORE);
      return true;
    }
    const enrollmentId = enrollmentValues[0] || undefined;
    if (enrollmentId && !/^[A-Za-z0-9_-]{1,128}$/u.test(enrollmentId)) {
      sendJson(res, 400, { error: 'owner_enrollment_invalid' }, NO_STORE);
      return true;
    }
    const admissionDecision = publicAuthAdmission.check(req);
    if (!admissionDecision.ok) {
      sendJson(res, admissionDecision.status || 503, {
        error: admissionDecision.code || 'owner_auth_unavailable',
      }, {
        ...NO_STORE,
        'Referrer-Policy': 'no-referrer',
        'Retry-After': String(admissionDecision.retryAfterSeconds || 2),
      });
      return true;
    }
    let transaction = null;
    let stateValue = '';
    let browserCookie = '';
    try {
      await cleanupArtifacts();
      if (disposed || authorityTransition || !state.ready || !config) throw ownerError('owner_auth_unavailable');
      const oidc = await getOidcAdapter();
      if (disposed || authorityTransition || !state.ready || !config) throw ownerError('owner_auth_unavailable');
      stateValue = crypto.randomBytes(32).toString('base64url');
      const nonce = crypto.randomBytes(32).toString('base64url');
      browserCookie = crypto.randomBytes(32).toString('base64url');
      const verifier = crypto.randomBytes(48).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const authorizationUrl = oidc.authorizationUrl({ state: stateValue, nonce, codeChallenge: challenge });
      if (typeof authorizationUrl !== 'string' || !authorizationUrl.startsWith('https://')) throw ownerError('owner_auth_unavailable');
      const maxAge = Math.max(1, Math.floor(config.transactionTtlMs / 1000));
      transaction = await storeMutation('createOidcTransaction', [{
        state: stateValue,
        nonce,
        codeVerifier: verifier,
        browserCookie,
        returnPath,
        surface: 'desktop',
        enrollmentId,
        ttlMs: config.transactionTtlMs,
        now: Number(now()),
      }]);
      res.writeHead(303, {
        Location: authorizationUrl,
        ...NO_STORE,
        'Set-Cookie': `${TRANSACTION_COOKIE}=${browserCookie}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`,
      });
      res.end();
    } catch (error) {
      if (transaction?.id) {
        try {
          const claimed = await storeMutation('claimOidcTransaction', [{ state: stateValue, browserCookie, now: Number(now()) }]);
          await storeMutation('finishOidcTransaction', [{ id: claimed.id, status: 'failed', now: Number(now()) }]);
        } catch (finishError) { safeReport('finish-start-transaction', finishError); }
      }
      safeReport('start', error);
      sendJson(res, 503, { error: 'owner_auth_unavailable' }, NO_STORE);
    }
    return true;
  }

  async function callback(req, res, url) {
    const txCookie = cookieValue(req, TRANSACTION_COOKIE);
    const stateValues = url.searchParams.getAll('state');
    const codes = url.searchParams.getAll('code');
    const providerErrors = url.searchParams.getAll('error');
    let claimed = null;
    let handledError = null;
    try {
      const hasCode = codes.length === 1 && providerErrors.length === 0;
      const hasProviderError = codes.length === 0 && providerErrors.length === 1;
      if (!browserNavigation(req) || !publicHostCheck(req, url, { allowProviderRedirect: true }).ok
        || !txCookie || stateValues.length !== 1 || (!hasCode && !hasProviderError)) {
        throw ownerError('owner_transaction_invalid', 400);
      }
      if (!state.configured || !state.ready || authorityTransition || !config) throw ownerError('owner_auth_unavailable');
      claimed = await storeMutation('claimOidcTransaction', [{
        state: stateValues[0],
        browserCookie: txCookie,
        now: Number(now()),
      }]);
      if (disposed || authorityTransition || !state.ready || !config) throw ownerError('owner_auth_unavailable');
      if (providerErrors.length) throw ownerError('owner_auth_cancelled', 400);
      if (!codes[0]) throw ownerError('owner_transaction_invalid', 400);
      const oidc = await getOidcAdapter();
      const callbackUrl = new URL(config.redirectUri);
      for (const [name, values] of url.searchParams.entries()) {
        callbackUrl.searchParams.append(name, values);
      }
      const identity = await oidc.redeemCallback({
        callbackUrl: callbackUrl.href,
        state: stateValues[0],
        nonce: claimed.nonce,
        codeVerifier: claimed.codeVerifier,
      });
      if (disposed || authorityTransition || !state.ready || !config) throw ownerError('owner_auth_unavailable');
      const completed = await storeMutation('completeOwnerLogin', [{
        transactionId: claimed.id,
        identity,
        now: Number(now()),
      }]);
      if (completed?.kind === 'candidate') {
        const enrollmentId = claimed.enrollmentId;
        if (!enrollmentId) throw ownerError('owner_enrollment_invalid', 400);
        const location = `/owner-pending.html?candidate=${encodeURIComponent(completed.candidateId)}&enrollment=${encodeURIComponent(enrollmentId)}`;
        res.writeHead(303, { Location: location, ...NO_STORE, 'Set-Cookie': clearTransactionCookie() });
        res.end();
        return true;
      }
      if (completed?.kind !== 'owner' || !completed.session?.sessionId || !completed.token) {
        throw ownerError('owner_session_invalid', 401);
      }
      const cookies = setCookieHeaders(
        ownerCookie(completed.token, completed.session.expiresAt),
        clearDeviceCookie(),
        clearTransactionCookie(),
      );
      auditLifecycle('issuance', 'success', {
        sessionId: completed.session.sessionId,
        generation: completed.session.generation,
      });
      res.writeHead(303, { Location: claimed.returnPath, ...NO_STORE, 'Set-Cookie': cookies });
      res.end();
    } catch (error) {
      handledError = error;
      if (claimed?.id) {
        try {
          await storeMutation('finishOidcTransaction', [{ id: claimed.id, status: 'failed', now: Number(now()) }]);
        } catch (finishError) {
          safeReport('finish-transaction', finishError);
        }
      }
      safeReport('callback', error);
      const code = safeErrorCode(error, 'owner_auth_unavailable');
      auditLifecycle('issuance', 'failure', { code });
      const returnPath = claimed?.returnPath === '/setup.html' ? '/setup.html' : '/';
      redirectToOwnerLogin(res, returnPath, code, { 'Set-Cookie': clearTransactionCookie() });
    }
    void handledError;
    return true;
  }

  async function handlePublic(req, res, url) {
    const method = String(req?.method || '').toUpperCase();
    if (method === 'GET' && url.pathname === OWNER_STATUS_PATH) {
      if (initializationFailureAt !== null && !initializationCooldownActive()) await retryInitializationIfDue();
      const canonicalOrigin = config?.canonicalOrigin || state.origin;
      let localRequest = false;
      try { localRequest = typeof deps.isLocalhost === 'function' && !!deps.isLocalhost(req); }
      catch { localRequest = false; /* expected: failed transport inspection cannot bypass the pinned Host check */ }
      if (state.configured && !localRequest && (!canonicalOrigin || !requestHasPinnedHost(req, canonicalOrigin))) {
        sendJson(res, canonicalOrigin ? 403 : 503, {
          error: canonicalOrigin ? 'owner_host_not_allowed' : 'owner_auth_unavailable',
        }, NO_STORE);
        return true;
      }
      const authority = state.configured && (!state.ready || authorityTransition) ? 503 : 200;
      const payload = publicStatus();
      if (authority !== 200) payload.error = 'owner_auth_unavailable';
      sendJson(res, authority, payload, NO_STORE);
      return true;
    }
    if (method === 'GET' && url.pathname === OWNER_START_PATH) return start(req, res, url);
    if (method === 'GET' && url.pathname === OWNER_CALLBACK_PATH) return callback(req, res, url);
    return false;
  }

  async function guardDesktopEntry(req, res, url) {
    if (!['/', '/index.html', '/setup.html'].includes(url?.pathname) || !state.configured) return false;
    const ownerAuth = await authenticateRequest(req, url);
    if (ownerAuth) {
      if (!ownerAuth.authenticated) {
        return redirectToOwnerLogin(res, url.pathname, ownerAuth.failureCode || 'owner_session_invalid');
      }
      const integrity = requestIntegrity(req, ownerAuth);
      if (!integrity.ok) {
        return redirectToOwnerLogin(res, url.pathname, integrity.code || 'owner_host_not_allowed');
      }
      return false;
    }
    let legacy;
    try { legacy = await deps.legacyAuthenticate?.(req, url); }
    catch { legacy = null; /* expected: failed legacy auth cannot exempt a configured remote page from owner sign-in */ }
    if (legacy?.isLoopback || legacy?.authenticated) return false;
    return redirectToOwnerLogin(res, url.pathname);
  }

  function redirectToOwnerLogin(res, pathname, reason = '', extraHeaders = {}) {
    const returnPath = pathname === '/setup.html' ? '/setup.html' : '/';
    const location = config?.canonicalOrigin
      ? new URL('/owner-login.html', config.canonicalOrigin)
      : null;
    if (location) {
      location.searchParams.set('return_to', returnPath);
      if (reason) location.searchParams.set('code', reason);
    }
    const relative = `/owner-login.html?return_to=${encodeURIComponent(returnPath)}`
      + (reason ? `&code=${encodeURIComponent(reason)}` : '');
    res.writeHead(303, { Location: location?.href || relative, ...NO_STORE, ...extraHeaders });
    res.end();
    return true;
  }

  async function handleApi(req, res, url) {
    try { return await handleOwnerApi(req, res, url); }
    catch (error) {
      writeFailure(res, error);
      return true;
    }
  }

  async function attachSocket(ws, auth) {
    const privateValues = auth && secretByAuth.get(auth);
    if (!privateValues || !ownerPolicy.isVerifiedOwner(auth)) return false;
    if (disposed || authorityTransition || !state.configured || !state.ready || !config) {
      socketFailures.set(ws, { status: 503, code: 'owner_auth_unavailable' });
      return false;
    }
    let revalidationFailure = { status: 401, code: 'owner_session_invalid' };
    try {
      const attached = await admission.run(auth, { id: 'owner:socket-attach' }, (fresh) => {
        const freshPrivateValues = secretByAuth.get(fresh);
        return sockets.attach(ws, fresh, { revalidate: async () => {
          const current = await authenticateToken(freshPrivateValues?.token || privateValues.token);
          if (!current.authenticated) {
            revalidationFailure = {
              status: current.failureStatus || 401,
              code: current.failureCode || 'owner_session_invalid',
            };
            throw ownerError(revalidationFailure.code, revalidationFailure.status);
          }
          return current;
        } });
      });
      if (!attached) {
        socketFailures.set(ws, revalidationFailure);
        return false;
      }
      socketFailures.delete(ws);
      return true;
    } catch (error) {
      const code = safeErrorCode(error);
      socketFailures.set(ws, { status: error?.status || errorStatus(code), code });
      try { sockets.detach(ws); }
      catch { /* expected: socket attach failed closed; controller cleanup is best-effort */ }
      try { deps.purgeOwnerTickets?.([auth.ownerSessionId]); }
      catch { /* expected: failed attachment has no ticket authority to restore */ }
      return false;
    }
  }

  function socketFailure(ws) {
    return socketFailures.get(ws) || { status: 401, code: 'owner_session_invalid' };
  }

  function revalidateSocket(ws) {
    return sockets.revalidate(ws);
  }

  function dispose() {
    disposed = true;
    authorityTransition = true;
    sockets.dispose();
    admission.dispose();
    publicAuthAdmission.dispose();
    try { deps.purgeOwnerTickets?.(null); }
    catch { /* expected: runtime shutdown still closes owned sockets and denies future auth */ }
    oidcPromise = null;
    config = null;
  }

  return {
    initialize,
    cleanupArtifacts,
    status: internalStatus,
    publicStatus,
    authenticateRequest,
    authorizeHttp,
    authorizeWs,
    verifyBrowserRequest: (req, auth, options = {}) => requestIntegrity(req, auth, options.websocket === true),
    handlePublic,
    handleApi,
    guardDesktopEntry,
    runAction,
    attachSocket,
    socketFailure,
    revalidateSocket,
    closeOwnerSessions: (ids) => { purgeAndClose(ids); return closeKnownSessions(ids); },
    dispose,
    constants: Object.freeze({
      OWNER_COOKIE,
      TRANSACTION_COOKIE,
      OWNER_STATUS_PATH,
      OWNER_START_PATH,
      OWNER_CALLBACK_PATH,
      OWNER_SESSION_PATH,
      OWNER_ACTIVITY_PATH,
      OWNER_LOGOUT_PATH,
      ENROLLMENT_PATH,
      CANDIDATES_PATH,
      BINDING_PATH,
      BINDING_DELETE_PATH,
    }),
  };
}

module.exports = { createMicrosoftOwnerRuntime };
