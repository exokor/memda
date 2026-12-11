'use strict';
const S = require('../state');
const programLane = require('./02-program-lane');
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_COOLDOWN_MS = 15000;



function resolveApiBaseUrl(env = process.env) {
  const explicit = env.CTM_SESSION_MEMORY_API_BASE_URL || env.CTM_API_BASE_URL || env.CTM_BASE_URL;
  if (explicit) return explicit.replace(/\/+$/, '');
  if (env.MEMDA_CTM_API === '0') return '';
  return `http://127.0.0.1:${env.CTM_PORT || env.DEV_CTM_PORT || '3456'}`;
}

function apiDisabled(env = process.env) {
  return env.MEMDA_CTM_API_DISABLED === '1' || env.CTM_SESSION_MEMORY_API === '0';
}

function directFallbackAllowed(env = process.env, options = {}) {
  return options.readOnlyFallback === true
    || options.allowDirectFallback === true
    || env.MEMDA_CTM_DIRECT_READ_FALLBACK === '1';
}

async function getHealth(options = {}) {
  return apiFirst({
    path: '/api/ctm/session-memory/health',
    fallback: () => S.ctmSessionContext.getCtmDbHealth(programLane.directOptions(options)),
    options: { ...options, readOnlyFallback: true },
  });
}

async function searchSessions(args = {}, options = {}) {
  const params = new URLSearchParams();
  if (args.query !== undefined) params.set('q', String(args.query || ''));
  if (args.limit !== undefined) params.set('limit', String(args.limit));
  // `scope=pool` lets CTM
  // fan the search out to every dialable member and merge by RRF; omitted, CTM's own default applies.
  if (args.scope !== undefined) params.set('scope', String(args.scope));
  // The caller's OWN CTM session id rides the URL so the route can answer that session's artifact
  // ledger (`own_session_artifacts`) beside the message hits. It is CTM-local state and never a
  // fan-out argument, so it is trimmed here and omitted when empty, the same normalisation the route
  // applies to the value it reads back.
  const callerSessionId = String(args.caller_session_id || '').trim();
  if (callerSessionId) params.set('caller_session_id', callerSessionId);
  return apiFirst({
    path: `/api/ctm/session-memory/search?${params.toString()}`,
    fallback: () => S.ctmSessionContext.searchCtmSessions({ ...args, ...programLane.directOptions(options) }),
    options: { ...options, preferApi: args.prefer_api !== false && options.preferApi !== false, readOnlyFallback: true },
  });
}

async function getSessionContext(args = {}, options = {}) {
  const params = new URLSearchParams();
  for (const id of programLane.normalizeIds(args.session_ids || args.ids)) params.append('session_id', id);
  if (args.session_id || args.source_id) params.append('session_id', args.session_id || args.source_id);
  // `ref` is any identity
  // string the search box's parser understands (`…#session=<id>`, `review=<id>`, or a bare id) and
  // CTM merges it into the read's session ids. It rides ALONGSIDE session_id, never as one.
  if (args.ref) params.set('ref', String(args.ref));
  for (const [key, value] of Object.entries({
    limit: args.limit,
    cursor: args.cursor,
    direction: args.direction,
    turn_limit: args.turn_limit,
    byte_limit: args.byte_limit,
    deadline_ms: args.deadline_ms,
    projection: args.projection,
    payload_byte_limit: args.payload_byte_limit,
    format: args.format,
  })) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  if (args.include_raw) params.set('include_raw', '1');
  if (args.dedupe === false) params.set('no_dedupe', '1');

  return apiFirst({
    path: `/api/ctm/session-memory/context?${params.toString()}`,
    fallback: () => S.ctmSessionContext.getCtmSessionContext({ ...args, ...programLane.directOptions(options) }),
    options: { ...options, preferApi: args.prefer_api !== false && options.preferApi !== false, readOnlyFallback: true },
  });
}

async function getConversationChanges({ afterEventId = 0, afterDeleteId = 0, limit = 200, byteLimit, timeoutMs = 10000 } = {}, options = {}) {
  const params = new URLSearchParams({ after_event_id: String(afterEventId), after_delete_id: String(afterDeleteId), limit: String(limit) });
  if (byteLimit !== undefined && byteLimit !== null) params.set('byte_limit', String(byteLimit));
  return apiFirst({
    path: `/api/ctm/conversation/changes?${params.toString()}`,
    fallback: S._feedUnavailable,
    options: { ...options, timeoutMs: options.timeoutMs ?? timeoutMs, passDeferred: true },
  });
}

async function getConversationItems({ afterKey = '', limit = 200, byteLimit, timeoutMs = 10000 } = {}, options = {}) {
  const params = new URLSearchParams({ after_key: String(afterKey), limit: String(limit) });
  if (byteLimit !== undefined && byteLimit !== null) params.set('byte_limit', String(byteLimit));
  return apiFirst({
    path: `/api/ctm/conversation/items?${params.toString()}`,
    fallback: S._feedUnavailable,
    options: { ...options, timeoutMs: options.timeoutMs ?? timeoutMs, passDeferred: true },
  });
}

// The injection
// ledger's read client. Same authenticated transport as every sibling above (resolveApiBaseUrl +
// apiDisabled + the shared cooldown + programLane.requestJson), but a DIFFERENT result contract: CTM
// answers these reads with a structured non-2xx body (`{ error: 'injection_not_found' }` and friends),
// and the judge must see that code instead of a transport failure — so the two functions below read the
// parsed error body rather than falling back. They never throw for a 404/409: a refusal is a value.
async function apiRequestRaw({ path, method = 'GET', body, options = {} }) {
  const env = options.env || process.env;
  if (apiDisabled(env)) return { ok: false, skipped: true, reason: 'api_disabled' };
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) return { ok: false, skipped: true, reason: 'api_base_url_missing' };
  const now = Date.now();
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (cooldownMs > 0 && S.apiFailureUntil > now) {
    return { ok: false, skipped: true, reason: 'api_cooldown', base_url: baseUrl };
  }
  try {
    const result = await programLane.requestJson(`${baseUrl}${path}`, {
      method,
      body,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      token: env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN,
    });
    S.apiFailureUntil = 0;
    S.lastApiFailure = null;
    return { ok: true, body: result, base_url: baseUrl };
  } catch (err) {
    // A structured non-2xx (requestJson attaches `.status`/`.body`) is a RESULT, not a transport
    // failure: only a real transport error starts the cooldown.
    if (!err || (err.status === undefined && err.body === undefined)) {
      S.lastApiFailure = err && err.message;
      S.apiFailureUntil = Date.now() + cooldownMs;
      return { ok: false, reason: 'api_request_failed', error: err && err.message, base_url: baseUrl };
    }
    return { ok: false, status: err.status, body: err.body, reason: 'ctm_api_http_error', base_url: baseUrl };
  }
}

function apiTransportOf(result, attempted = true) {
  return { attempted, ok: result.ok === true, base_url: result.base_url };
}

async function listInjections({ sinceMs = 0, cursor = null, limit = 100, timeoutMs = 10000 } = {}, options = {}) {
  const params = new URLSearchParams({ since_ms: String(sinceMs), limit: String(limit) });
  if (cursor !== null && cursor !== undefined && cursor !== '') params.set('cursor', String(cursor));
  const result = await apiRequestRaw({
    path: `/api/agent-memory/injections?${params.toString()}`,
    options: { ...options, timeoutMs: options.timeoutMs ?? timeoutMs },
  });
  if (result.ok === true) {
    return {
      rows: Array.isArray(result.body?.rows) ? result.body.rows : [],
      next_cursor: result.body && result.body.next_cursor !== undefined ? result.body.next_cursor : null,
      api_transport: apiTransportOf(result),
    };
  }
  // CTM's typed unavailability rides through so the judge's `readFailureDetail` can name the
  // cause in the scheduler's last_error. ONLY these two fields, each bounded to 64 chars, and only
  // when the body actually carries them (never emitted as `undefined`, and never any other field).
  const detail = {};
  for (const key of ['reason', 'db_file']) {
    const value = result.body && result.body[key];
    if (typeof value === 'string' && value) detail[key] = value.slice(0, 64);
  }
  return {
    rows: [],
    next_cursor: null,
    error: (result.body && (result.body.error || result.body.reason)) || result.reason || 'ctm_api_unavailable',
    ...detail,
    api_transport: apiTransportOf(result, result.skipped !== true),
  };
}

async function getInjectionTurn({ receiptId, timeoutMs = 10000 } = {}, options = {}) {
  const result = await apiRequestRaw({
    path: `/api/agent-memory/injections/${encodeURIComponent(String(receiptId == null ? '' : receiptId))}/turn`,
    options: { ...options, timeoutMs: options.timeoutMs ?? timeoutMs },
  });
  if (result.ok === true) return result.body;
  // 404/409 are the documented business answers; any other status is reported the same way, never thrown.
  const body = result.body || {};
  // The same two bounded fields as `listInjections`, and only when the body carries them, so a
  // refusal body without them still deep-equals `{ error }` for existing callers.
  const detail = {};
  for (const key of ['reason', 'db_file']) {
    const value = body[key];
    if (typeof value === 'string' && value) detail[key] = value.slice(0, 64);
  }
  return { error: body.error || body.reason || result.reason || (result.status ? `ctm_api_http_${result.status}` : 'ctm_api_unavailable'), ...detail };
}

async function ackConversationChanges({ eventId, deleteId, timeoutMs = 10000 } = {}, options = {}) {
  return apiFirst({
    path: '/api/ctm/conversation/changes/ack',
    method: 'POST',
    body: { event_id: eventId, delete_id: deleteId },
    fallback: S._feedUnavailable,
    options: { ...options, timeoutMs: options.timeoutMs ?? timeoutMs, passDeferred: true },
  });
}

async function getRemoteAccessStatus(args = {}, options = {}) {
  return apiFirst({
    path: '/api/setup/network',
    fallback: () => ({
      ok: false,
      source: 'ctm-api',
      authority: 'ctm',
      reason: 'ctm_api_required',
      remote_access: null,
    }),
    options: {
      ...options,
      preferApi: args.prefer_api !== false && options.preferApi !== false,
      timeoutMs: options.timeoutMs ?? 6000,
    },
  });
}

async function getActiveCodingSessionIds(args = {}, options = {}) {
  const result = await apiFirst({
    path: '/api/sessions/standup',
    fallback: () => ({
      ok: false,
      source: 'ctm-api',
      authority: 'ctm',
      reason: 'ctm_api_required_for_active_sessions',
    }),
    options: {
      ...options,
      preferApi: args.prefer_api !== false && options.preferApi !== false,
      timeoutMs: options.timeoutMs ?? 2500,
    },
  });
  if (result?.ok === false || !Array.isArray(result?.sessions)) {
    return {
      ok: false,
      reason: result?.reason || result?.api_transport?.reason || 'active_sessions_unavailable',
      api_transport: result?.api_transport,
    };
  }
  const sessionIds = new Set();
  for (const session of result.sessions) {
    const active = session?.runtimeActive === true
      || session?.runtime_active === true
      || session?.terminalLive === true
      || session?.terminal_live === true
      || session?.activeCtmSession === true
      || session?.active_ctm_session === true;
    if (!active) continue;
    for (const value of [session.agentSessionId, session.agent_session_id, session.sessionId, session.session_id, session.id]) {
      if (value) sessionIds.add(String(value));
    }
  }
  return { ok: true, sessionIds, api_transport: result.api_transport };
}

async function buildContextPack(args = {}, options = {}) {
  return apiFirst({
    path: '/api/ctm/session-memory/context-pack',
    method: 'POST',
    body: {
      task: args.task || '',
      query: args.query || '',
      session_ids: args.session_ids || args.ids,
      limit: args.limit,
      token_budget: args.token_budget,
      include_raw: Boolean(args.include_raw),
      payload_byte_limit: args.payload_byte_limit,
      mode: args.mode || 'auto',
      memory_summaries: args.memory_summaries || [],
    },
    fallback: () => S.ctmSessionContext.buildContextPack({ ...args, ...programLane.directOptions(options) }),
    options: { ...options, preferApi: args.prefer_api !== false && options.preferApi !== false, readOnlyFallback: true },
  });
}

async function backfillMessageIndex(args = {}, options = {}) {
  const dryRun = Boolean(args.dry_run);
  return apiFirst({
    path: '/api/ctm/session-memory/message-index/backfill',
    method: 'POST',
    body: {
      limit: args.limit,
      chunk_size: args.chunk_size || args.chunkSize,
      dry_run: dryRun,
    },
    fallback: () => {
      if (dryRun) {
        return S.ctmSessionContext.backfillCtmSessionMessages({
          ...programLane.directOptions(options),
          limit: args.limit,
          dry_run: true,
        });
      }
      return {
        ok: false,
        source: 'ctm-api',
        authority: 'ctm',
        reason: 'ctm_api_required_for_writes',
        dry_run: false,
      };
    },
    options: { ...options, preferApi: args.prefer_api !== false && options.preferApi !== false },
  });
}

async function apiFirst({ path, method = 'GET', body, fallback, options = {} }) {
  const env = options.env || process.env;
  const preferApi = options.preferApi !== false;
  const fallbackResult = (apiTransport) => {
    if (directFallbackAllowed(env, options)) return programLane.annotateFallback(fallback(), apiTransport);
    return {
      ok: false,
      source: 'ctm-api',
      authority: 'ctm',
      reason: 'ctm_api_required',
      api_transport: apiTransport,
    };
  };

  if (!preferApi || apiDisabled(env)) {
    return fallbackResult({
      attempted: false,
      skipped: true,
      reason: apiDisabled(env) ? 'api_disabled' : 'api_not_preferred',
    });
  }

  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) {
    return fallbackResult({
      attempted: false,
      skipped: true,
      reason: 'api_base_url_missing',
    });
  }

  const now = Date.now();
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (cooldownMs > 0 && S.apiFailureUntil > now) {
    return fallbackResult({
      attempted: false,
      skipped: true,
      reason: 'api_cooldown',
      last_error: S.lastApiFailure,
    });
  }

  try {
    const result = await programLane.requestJson(`${baseUrl}${path}`, {
      method,
      body,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      token: env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN,
    });
    S.apiFailureUntil = 0;
    S.lastApiFailure = null;
    const normalized = result?.deferred === true
      ? {
        ...result,
        ok: false,
        retry: true,
        reason: result.reason || 'ctm_session_context_deferred',
      }
      : result;
    return {
      ...normalized,
      api_transport: {
        attempted: true,
        ok: true,
        base_url: baseUrl,
      },
    };
  } catch (err) {
    // The conversation feed must tell "CTM deferred this read" from "CTM unreachable":
    // a 503 { deferred: true } is a healthy CTM shedding load, so it neither starts the
    // transport cooldown nor reads as a transport failure.
    if (options.passDeferred === true && err.status === 503 && err.body && err.body.deferred === true) {
      return {
        ok: false,
        retry: true,
        deferred: true,
        reason: err.body.reason || 'ctm_session_context_deferred',
        api_transport: { attempted: true, ok: true, base_url: baseUrl, deferred: true },
      };
    }
    S.lastApiFailure = err.message;
    S.apiFailureUntil = Date.now() + cooldownMs;
    return fallbackResult({
      attempted: true,
      ok: false,
      base_url: baseUrl,
      reason: 'api_request_failed',
      error: err.message,
    });
  }
}
exports.resolveApiBaseUrl = resolveApiBaseUrl;
exports.apiDisabled = apiDisabled;
exports.directFallbackAllowed = directFallbackAllowed;
exports.getHealth = getHealth;
exports.searchSessions = searchSessions;
exports.getSessionContext = getSessionContext;
exports.getConversationChanges = getConversationChanges;
exports.getConversationItems = getConversationItems;
// The injection ledger reads (see apiRequestRaw above).
exports.listInjections = listInjections;
exports.getInjectionTurn = getInjectionTurn;
exports.apiRequestRaw = apiRequestRaw;
exports.ackConversationChanges = ackConversationChanges;
exports.getRemoteAccessStatus = getRemoteAccessStatus;
exports.getActiveCodingSessionIds = getActiveCodingSessionIds;
exports.buildContextPack = buildContextPack;
exports.backfillMessageIndex = backfillMessageIndex;
exports.apiFirst = apiFirst;
