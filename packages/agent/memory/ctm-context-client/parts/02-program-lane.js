'use strict';
const S = require('../state');
const crypto = require('node:crypto');
// Keep requestJson here: its abort timer retains this part's ownership-registry locator.
// Pure error/registry helpers and the report body builder have independent responsibilities.
const { _wrapCtmDelegateError, expandWorkerRegistry } = require('../../ctm-request-json');
const programReport = require('../../program-report-request')(programPost);
const WORKER_REGISTRY_PAGE_SIZE = 5000;
const WORKER_REGISTRY_MAX_PAGES = 400;
const WORKER_WAIT_CALL_CEILING_MS = 240000;
const ADMISSION_TTL_MS = 5000;
const GITHUB_BINDING_TIMEOUT_MS = 6000;
const GITHUB_BINDING_MAX_TIMEOUT_MS = 30000;
const ASK_WAIT_CALL_CEILING_MS = 240000;



// Extra request headers, merged in after the two fixed ones. One caller uses
// this — the owner-grant tools, whose caller identity CTM reads from the `X-CTM-Session-Id` header
// (lib/api/programs.js#callerSessionIdOf) rather than from a route or body field the caller sets.
async function requestJson(url, { method, body, timeoutMs, token, headers: extraHeaders }) {
  const controller = new AbortController();
  // Our OWN timer fired is the one thing
  // the abort signal cannot tell apart from a caller abort, so record it here and name the timeout
  // below. The value is never written to a caught error's `.message`.
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (token) headers.Authorization = `Bearer ${token}`;

    const response = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : {};
    if (!response.ok) {
      const err = new Error(`ctm_api_http_${response.status}:${json?.reason || json?.error || response.statusText}`);
      // Keep the parsed
      // error body around so a caller that needs the CTM error `code`/`detail` verbatim
      // (e.g. the delegated-worker MCP tools) doesn't have to re-derive it from this
      // message string. Existing callers only ever read `.message`, so this is additive.
      err.status = response.status;
      err.body = json;
      throw err;
    }
    return json;
  } catch (err) {
    // Only OUR timer produces a named timeout; every other rejection (a caller abort, a
    // connection refusal, a JSON parse error) is rethrown untouched. `cause` keeps the raw
    // AbortError (a DOMException) reachable without ever writing to it.
    if (timedOut) {
      throw Object.assign(
        new Error(`ctm_timeout: CTM did not answer within ${timeoutMs} ms`, { cause: err }),
        { code: 'ctm_timeout', timeoutMs },
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// The four delegated-worker CTM calls behind
// memda_delegate_implementation / memda_worker_status / memda_resume_worker. These are
// plain requestJson calls against CTM's HTTP API using the SAME base-URL/token resolution
// as every other call in this file -- never a second hand-rolled client, and (per the
// brief) no apiFirst() direct-DB fallback, because there is no local equivalent of
// "delegate a worker" or "read a worker's live status" to fall back to.
function _ctmToken(env) {
  return env.CTM_TOKEN || env.MEMDA_CTM_TOKEN || env.CTM_API_TOKEN;
}

async function _ctmDelegateCall(path, { method = 'GET', body, timeoutMs, env = process.env, headers } = {}) {
  const baseUrl = S.resolveApiBaseUrl(env);
  if (!baseUrl) {
    const err = new Error('ctm_api_unavailable: CTM base URL not resolvable');
    err.code = 'ctm_api_unavailable';
    throw err;
  }
  try {
    return await requestJson(`${baseUrl}${path}`, {
      method,
      body,
      timeoutMs,
      token: _ctmToken(env),
      headers,
    });
  } catch (err) {
    throw _wrapCtmDelegateError(err);
  }
}

// GET /api/models/providers + GET /api/models/registry (existing CTM routes -- CTM
// proxies every /api/models* path straight through to Memda's own model_providers/
// model_registry tables via lib/api/memda-bridge.js's `prefix: '/api/models'` handler; see
// packages/agent/http/model-admin.js for the handlers and packages/agent/brain/models.js's
// listModelProviders() for the real row shapes). The handler in mcp-server.js
// (buildWorkerRoutesResult) joins them into memda_list_worker_routes' output -- providers
// alone carry no model info. The default worker route is no longer read from here: it is
// the routed `default:<agent>` row of delegate_model_prefs, read from the brain directly.
// The registry call below asks for
// `?projection=worker`: the full registry projection resolves model_facts
// per row and, at the live ~4,800-row scale, the brain read pool's 1 MiB
// `modelAdminRequest` result cap rejects it outright -- the worker listing
// only needs lean id/provider_id/model_id/display_name/enabled rows anyway.
//
// The worker projection's own row
// shape changed from a flat five-field array to a grouped `by_provider`
// map (`{ "<provider_id>": ["<model_id>" | ["<model_id>", "<display_name>"], ...] }`)
// -- the flat shape grew close to the 1 MiB cap, almost
// entirely redundant since `id === "${provider_id}:${model_id}"` for every
// row and `display_name === model_id` for most. `expandWorkerRegistry`
// in ../../ctm-request-json.js reconstructs the flat row shape this
// function has always returned, so mcp-server.js and the worker-route
// resolver need no change.
async function fetchWorkerRegistry({ timeoutMs, env }) {
  const byProvider = {};
  const seenTokens = new Set();
  let token = '';
  for (let pages = 1; pages <= WORKER_REGISTRY_MAX_PAGES; pages += 1) {
    const query = `projection=worker&page_size=${WORKER_REGISTRY_PAGE_SIZE}${token ? `&page_token=${encodeURIComponent(token)}` : ''}`;
    const page = await _ctmDelegateCall(`/api/models/registry?${query}`, { timeoutMs, env });
    const fail = (message) => Object.assign(new Error(`ctm_registry_invalid: ${message}`), { code: 'ctm_registry_invalid' });
    if (!page || typeof page.by_provider !== 'object' || page.by_provider === null || Array.isArray(page.by_provider)) throw fail('page has no by_provider object');
    if (typeof page.next_page_token !== 'string') throw fail('page has no next_page_token string');
    if (page.catalog_unavailable === true) throw fail('registry catalog is unavailable');
    for (const [providerId, entries] of Object.entries(page.by_provider)) {
      if (!Array.isArray(entries)) throw fail(`by_provider.${providerId} is not an array`);
      byProvider[providerId] = (byProvider[providerId] || []).concat(entries);
    }
    if (!page.next_page_token) return { projection: 'worker', by_provider: byProvider };
    if (seenTokens.has(page.next_page_token)) throw fail('page token repeated');
    seenTokens.add(page.next_page_token);
    token = page.next_page_token;
  }
  throw Object.assign(new Error(`ctm_registry_invalid: more than ${WORKER_REGISTRY_MAX_PAGES} pages`), { code: 'ctm_registry_invalid' });
}

async function listWorkerRoutes(options = {}) {
  const env = options.env || process.env;
  const timeoutMs = options.timeoutMs ?? 5000;
  const [providersResult, registryResult] = await Promise.all([
    _ctmDelegateCall('/api/models/providers', { timeoutMs, env }),
    fetchWorkerRegistry({ timeoutMs, env }),
  ]);
  return {
    providers: Array.isArray(providersResult && providersResult.providers) ? providersResult.providers : [],
    registryModels: expandWorkerRegistry(registryResult),
  };
}

// This
// machine's own origin-reachability verdicts, read over loopback with the same bearer as the route
// listing. Best-effort: any failure (refused, 403, timeout, non-JSON) answers null, never throws --
// an unknown verdict is "no gate", exactly like a missing identityCtx. `_ctmDelegateCall` throws on
// every non-2xx/transport failure and returns whatever the endpoint body parsed to, so ONLY a
// well-formed `{ ok: true, routes: [...] }` is returned; anything else (an error body, a partial
// shape) answers null.
async function modelAvailability(options = {}) {
  const env = options.env || process.env;
  const timeoutMs = options.timeoutMs ?? 5000;
  try {
    const body = await _ctmDelegateCall('/api/models/availability', { timeoutMs, env });
    return body && body.ok === true && Array.isArray(body.routes) ? body : null;
  } catch { return null; } // expected: availability is advisory; the health gate degrades to "unknown"
}

// POST /api/sessions/delegate. `body` is the exact request body shape sessions.js's
// handleDelegateSession reads (brief_path, cwd, route, model, agent,
// parent_agent_session_id, allowed_tools, max_turns, title) -- the caller (mcp-server.js)
// builds it; this is a thin authenticated POST, no reshaping.
async function delegateWorker(body = {}, options = {}) {
  const env = options.env || process.env;
  return _ctmDelegateCall('/api/sessions/delegate', {
    method: 'POST',
    body,
    timeoutMs: options.timeoutMs ?? 30000,
    env,
  });
}

function _watchQueryParam(watch) {
  const mode = typeof watch === 'string' ? watch.trim() : '';
  if (!S.WATCH_MODES[mode] || mode === 'on') return '';
  return `watch=${encodeURIComponent(mode)}`;
}

async function _splitCtmWait({ pathBuilder, waitMs, timeoutMs, env }) {
  const totalMs = Math.max(1000, Math.min(540000, Number.isInteger(waitMs) ? waitMs : 240000));
  let waitedMs = 0;
  let result = null;
  while (waitedMs < totalMs) {
    const callWaitMs = Math.min(WORKER_WAIT_CALL_CEILING_MS, totalMs - waitedMs);
    result = await _ctmDelegateCall(pathBuilder(callWaitMs), {
      // The HTTP leash always covers the full call window + 10 s headroom; an explicit
      // timeoutMs can only lengthen it, never truncate a sanctioned wait (the pre-split
      // behavior was waitMs + 10000, ignoring any shorter caller timeout).
      timeoutMs: Math.max(Number(timeoutMs) || 0, callWaitMs + 10000),
      env,
    });
    if (!result || typeof result !== 'object') return result;
    if (result.woke_on !== 'timeout') {
      if (Number.isInteger(result.waited_ms)) result.waited_ms += waitedMs;
      return result;
    }
    waitedMs += callWaitMs;
    result.waited_ms = waitedMs;
  }
  return result;
}

// GET /api/sessions/:id/worker-status. `?include_report=1` (added alongside this
// change in packages/ctm/lib/api/sessions.js) appends report_text capped at
// 64 KB when the report is present. leadAgentSessionId rides the same call as
// the lead_agent_session_id query param so the single-worker wait also wakes on that lead's
// human input; a wait above the per-call ceiling is served as consecutive calls.
// `watch=on|silent|off` rides the wait as well (CTM's own default is 'on', so
// the parameter is omitted for it and an unchanged request stays byte-identical).
/** GET /api/workers/:id/outcome-facts -- the CTM-only delegate facts (5 s timeout). */
function fetchWorkerOutcomeFacts(ctmSessionId, options = {}) {
  return _ctmDelegateCall(`/api/workers/${encodeURIComponent(String(ctmSessionId || ''))}/outcome-facts`, {
    timeoutMs: options.timeoutMs ?? 5000,
    env: options.env,
  });
}

async function workerStatus(ctmSessionId, options = {}) {
  const env = options.env || process.env;
  const id = encodeURIComponent(String(ctmSessionId || ''));
  const includeReport = options.includeReport !== false;
  const waitMs = Number.isInteger(options.waitMs) ? options.waitMs : null;
  const leadParam = options.leadAgentSessionId ? `lead_agent_session_id=${encodeURIComponent(String(options.leadAgentSessionId))}` : '';
  const watchParam = _watchQueryParam(options.watch);
  if (waitMs && waitMs > WORKER_WAIT_CALL_CEILING_MS) {
    return _splitCtmWait({
      pathBuilder: (callWaitMs) => `/api/sessions/${id}/worker-status?${[includeReport ? 'include_report=1' : '', `wait_ms=${callWaitMs}`, leadParam, watchParam].filter(Boolean).join('&')}`,
      waitMs,
      timeoutMs: options.timeoutMs,
      env,
    });
  }
  const query = [includeReport ? 'include_report=1' : '', waitMs ? `wait_ms=${waitMs}` : '', leadParam, watchParam].filter(Boolean).join('&');
  return _ctmDelegateCall(`/api/sessions/${id}/worker-status${query ? `?${query}` : ''}`, {
    timeoutMs: waitMs ? waitMs + 10000 : (options.timeoutMs ?? 30000),
    env,
  });
}

// GET /api/sessions/workers/wait -- block until ANY of
// the lead's workers (CTM resolves the lead from leadAgentSessionId) reaches a terminal
// state or a new generation, until a human submits input to the lead's session, or until
// waitMs elapses. An unresolvable scope -- no identity at all, or one CTM cannot resolve to
// a session -- is a first-class result, never a throw: CTM answers 400 wait_scope_unresolved
// and the parsed body is relayed verbatim (resumeWorker's pattern -- a structured body
// is a result, a transport error is a real exception). `watch` is the rule
// cell's mode on the same request; it rides every split call, and 'on' is omitted (CTM's
// default), so a wait that never read a cell keeps its exact URL. Every whole-set call
// carries `include_report=1`: the wait reads the delivered worker's report, so CTM's
// existing wait path consumes it and the next wait does not re-deliver it.
async function waitForWorkers({ leadAgentSessionId, waitMs, timeoutMs, route, watch, env = process.env } = {}) {
  const lead = String(leadAgentSessionId || '');
  const routeParam = typeof route === 'string' && route ? `route=${encodeURIComponent(route)}` : '';
  const watchParam = _watchQueryParam(watch);
  try {
    return await _splitCtmWait({
      pathBuilder: (callWaitMs) => {
        const leadParam = lead ? `lead_agent_session_id=${encodeURIComponent(lead)}` : '';
        return `/api/sessions/workers/wait?${['include_report=1', leadParam, routeParam, `wait_ms=${callWaitMs}`, watchParam].filter(Boolean).join('&')}`;
      },
      waitMs,
      timeoutMs,
      env,
    });
  } catch (err) {
    if (err && err.body && typeof err.body === 'object') return err.body;
    throw err; // RETHROW: a transport failure is not a wait result.
  }
} // { at, pending } | { at, value } | { at, error }

async function delegateAdmission(options = {}) {
  const env = options.env || process.env;
  const at = (options.now || Date.now)();
  const cached = S.admissionCache;
  if (cached && (cached.pending || at - cached.at < ADMISSION_TTL_MS)) {
    if (cached.pending) return cached.pending;
    if (cached.error) throw cached.error;
    return cached.value;
  }
  const entry = { at, pending: null };
  entry.pending = _ctmDelegateCall('/api/sessions/delegate/admission', {
    timeoutMs: options.timeoutMs ?? 5000,
    env,
  }).then(
    (value) => { if (S.admissionCache === entry) S.admissionCache = { at, value }; return value; },
    (error) => { if (S.admissionCache === entry) S.admissionCache = { at, error }; throw error; },
  );
  S.admissionCache = entry;
  return entry.pending;
}

// GET /api/sessions/delegate/parent?agent_session_id= (CTM's own parent resolver, read-only).
// Turns whatever the lead
// identifies itself by (a provider thread id or a CTM session id) into the lead's CTM session
// id -- { parent_ctm_session_id, parent_resolution: 'live'|'owner'|'unresolved' } -- the key
// its session delegate-model preference is stored under.
async function delegateParent(agentSessionId, options = {}) {
  const env = options.env || process.env;
  return _ctmDelegateCall(`/api/sessions/delegate/parent?agent_session_id=${encodeURIComponent(String(agentSessionId || ''))}`, {
    timeoutMs: options.timeoutMs ?? 5000,
    env,
  });
}

// GET /api/agent-memory/scope?agent_session_id= — the LIVE scope of one caller, read-only.
//
// This is the ONE authority for "which session/repository may this caller read and write?" and it is
// asked on EVERY memory tool call -- never cached here, and never answered from the brain directly:
// a locally-derived scope would be a second authority whose view could drift from CTM's session map
// (resumes, generation changes, adopted sessions), and "the historical session that wrote this row"
// is exactly the identity we must not fall back to.
//
// The caller identity is passed as `agent_session_id` and CTM resolves it against its own live map
// (a provider thread id or a CTM session id); root-only policy -- a delegated worker being refused
// rather than silently served its lead's memory -- is CTM's decision, not ours. A typed non-2xx
// refusal (`{ok:false, reason}`) is relayed verbatim by `_relayOrThrow`; only transport failure
// throws.
async function agentMemoryScope(agentSessionId, options = {}) {
  const env = options.env || process.env;
  // Forward the
  // OPTIONAL source binding verbatim to the trusted scope endpoint. Memda never interprets it — no
  // local authority inference, no hashing, no guessing — and the pair must be supplied together or
  // not at all, exactly like the endpoint's own rule. The unbound request is byte-for-byte what it
  // always was.
  const query = `agent_session_id=${encodeURIComponent(String(agentSessionId || ''))}${_sourceBindingQuery(options)}`;
  return _ctmDelegateCall(`/api/agent-memory/scope?${query}`, {
    timeoutMs: options.timeoutMs ?? 1000,
    env,
  });
}

// The optional source-binding query suffix. Both options ABSENT (null/undefined — a caller that never
// mentioned the field) yields '' (unchanged request). A PRESENT-BUT-EMPTY value is NOT absent: it is a
// supplied-but-malformed field, so it is relayed and refused by CTM's own validator rather than being
// silently dropped into the old unbound request. A half-supplied pair is refused here (no request) —
// Memda still never interprets the VALUES, only their presence.
function _sourceBindingQuery(options = {}) {
  const hasKey = options.sourceKey !== null && options.sourceKey !== undefined;
  const hasRevision = options.sourceRevision !== null && options.sourceRevision !== undefined;
  if (!hasKey && !hasRevision) return '';
  if (hasKey !== hasRevision) {
    const error = new Error('sourceKey and sourceRevision must be supplied together');
    error.code = 'agent_memory_source_binding_incomplete';
    throw error;
  }
  return `&source_key=${encodeURIComponent(String(options.sourceKey))}`
    + `&source_revision=${encodeURIComponent(String(options.sourceRevision))}`;
}

function _githubBindingTimeout(timeoutMs) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return GITHUB_BINDING_TIMEOUT_MS;
  return Math.min(Math.trunc(timeoutMs), GITHUB_BINDING_MAX_TIMEOUT_MS);
}

async function getGithubSessionBinding({ agentSessionId, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const id = typeof agentSessionId === 'string' ? agentSessionId.trim() : '';
  // Fail BEFORE the fetch: a missing identity is never turned into a lookup of some default session.
  if (!id) {
    const error = new Error('caller_unresolved: no caller identity');
    error.code = 'caller_unresolved';
    throw error;
  }
  try {
    return await _ctmDelegateCall(`/api/sessions/github-account?agent_session_id=${encodeURIComponent(id)}`, {
      timeoutMs: _githubBindingTimeout(timeoutMs),
      env,
    });
  } catch (err) {
    // A parsed CTM refusal body is a result (the tool layer owns the fixed classification); anything
    // else (unreachable CTM, abort, timeout) rethrows so the caller degrades to a context failure
    // rather than inventing a binding.
    if (err && err.body && typeof err.body === 'object') return err.body;
    throw err;
  }
}

// POST /api/sessions/:id/worker-resume starts a new generation on the same provider
// transcript with a fresh route token. A transport error carries the caller-stable id so a
// retry can reuse the same receipt key instead of launching a duplicate generation.
async function resumeWorker(ctmSessionId, message, options = {}) {
  const env = options.env || process.env;
  const id = encodeURIComponent(String(ctmSessionId || ''));
  const clientMessageId = options.clientMessageId || `mcp-${crypto.randomUUID()}`;
  try {
    return await _ctmDelegateCall(`/api/sessions/${id}/worker-resume`, {
      method: 'POST',
      body: { text: String(message || ''), clientMessageId, ...(options.workerProfile === undefined ? {} : { worker_profile: options.workerProfile }), ...(options.extraLeases === undefined ? {} : { extra_leases: options.extraLeases }), ...(options.parentAgentSessionId === undefined ? {} : { parent_agent_session_id: options.parentAgentSessionId }), ...(options.callerToolUseId === undefined ? {} : { caller_tool_use_id: options.callerToolUseId }), ...(options.callerLead === undefined ? {} : { caller_lead: options.callerLead }), ...(options.externalLeadState === undefined ? {} : { external_lead_state: options.externalLeadState }), ...(Array.isArray(options.ownedPaths) ? { owned_paths: options.ownedPaths } : {}) }, // The replacement owned-file list; sent only when the caller passed an array.
      timeoutMs: options.timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    // A structured blocked/conflict/too-large body (400/409/413) is a first-class result,
    // not a transport failure -- relay it verbatim. Anything without a parsed
    // body (network error, timeout, ctm_api_unavailable) is a real exception: rethrow.
    if (err && err.body && typeof err.body === 'object') return err.body;
    const code = err && typeof err.code === 'string' ? err.code : 'worker_resume_transport_failed';
    const retryError = new Error(`Worker resume transport failed (${code}); retry with client_message_id=${clientMessageId}`);
    retryError.code = code;
    retryError.clientMessageId = clientMessageId;
    throw retryError;
  }
}

// POST /api/sessions/:id/worker-stop (the stop verb): the lead ends a worker it owns. A structured
// 4xx body (403 not owned / nesting, 404, 400) is a first-class result; transport errors throw.
async function stopWorker(ctmSessionId, { mode = 'after_turn', reason = '', graceMs = 120000, parentAgentSessionId, timeoutMs = 30000, env = process.env } = {}) {
  const id = encodeURIComponent(String(ctmSessionId || ''));
  try {
    return await _ctmDelegateCall(`/api/sessions/${id}/worker-stop`, {
      method: 'POST',
      body: { mode, reason, grace_ms: graceMs, parent_agent_session_id: parentAgentSessionId },
      timeoutMs,
      env,
    });
  } catch (err) {
    if (err && err.body && typeof err.body === 'object') return err.body;
    const code = err && typeof err.code === 'string' ? err.code : 'worker_stop_transport_failed';
    const transportError = new Error(`Worker stop transport failed (${code})`);
    transportError.code = code;
    throw transportError;
  }
}

// The landing
// queue's two CTM calls. Same authenticated helper as every other worker/delegate call
// (`_ctmDelegateCall`) -- never a second hand-rolled client, and (like the delegated-worker calls)
// no apiFirst() direct-DB fallback: there is no local equivalent of "what is in this repo's queue"
// to fall back to.
//
// The status route answers 200 with the read model, or a non-2xx `{ ok:false, error }` body (404
// repo_unknown, 502 landing_probe_failed). A structured non-2xx body is a FIRST-CLASS result,
// relayed verbatim (the pattern resumeWorker/stopWorker already use); only a transport failure
// (unreachable CTM, abort, timeout) throws.
function _landingQuery({ repo, session, cached }) {
  const params = new URLSearchParams();
  if (typeof repo === 'string' && repo) params.set('repo', repo);
  if (typeof session === 'string' && session) params.set('session', session);
  if (cached === true) params.set('cached', '1');
  const query = params.toString();
  return query ? `?${query}` : '';
}

// `cached: true` asks CTM for the session's view as its last sweep left it (no CLI child); it needs
// `session` and answers `{ ok, cached:true, repo, forSession }`.
async function landingStatus({ repo, session, cached, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  try {
    return await _ctmDelegateCall(`/api/landing/status${_landingQuery({ repo, session, cached })}`, {
      timeoutMs: timeoutMs ?? 6000,
      env,
    });
  } catch (err) {
    if (err && err.body && typeof err.body === 'object') return err.body; // structured refusal is a result
    throw err; // RETHROW: a transport failure is not a status answer.
  }
}

// POST /api/landing/submit { session, priority?, reason? }: the CLI's own `land submit --json`
// payload on 200, or a typed refusal body on 409 (the caller's branch is not landable) / 400
// (usage). Both are relayed verbatim; only a transport failure throws.
// `priority` and `reason` are optional passthroughs -- CTM hands them to the CLI's
// `--priority` / `--reason`, which is the one validator. Only a non-empty string is sent, so a call
// without them still posts exactly `{session}` (byte-for-byte the pre-change body).
// `worktree`: the directory the submit must run in (another worktree of the caller session's own
// repository). CTM is the one validator (it resolves the path and answers 400 `worktree_invalid` /
// `worktree_foreign_repo`), so here it is only forwarded when it is a non-empty string.
async function landingSubmit({ session, priority, reason, branch, worktree, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = {};
  if (typeof session === 'string' && session) body.session = session;
  if (typeof priority === 'string' && priority) body.priority = priority;
  if (typeof reason === 'string' && reason) body.reason = reason;
  if (typeof branch === 'string' && branch) body.branch = branch; // memda_landing_submit `branch` -> land submit --branch
  if (typeof worktree === 'string' && worktree) body.worktree = worktree; // memda_landing_submit `worktree` -> the directory land submit runs in
  try {
    return await _ctmDelegateCall('/api/landing/submit', {
      method: 'POST',
      body,
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    if (err && err.body && typeof err.body === 'object') return err.body; // structured refusal is a result
    throw err; // RETHROW: a transport failure is not a submit answer.
  }
}

// POST /api/landing/owner-merge { session, quote, branch?, landEnv? }: the
// owner-directed direct merge. CTM is the ONE authority -- it attests the quote against its own
// transcript and ledger and answers a typed refusal (403 `quote_not_found`/`not_human`/
// `programmatic_match`/`merge_verb_missing`/`branch_not_named`, 503 `evidence_unavailable`) or the
// CLI's own payload. Every one of those is a first-class result and is relayed verbatim; only a
// transport failure throws.
async function landingOwnerMerge({ session, quote, branch, landEnv, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = {};
  if (typeof session === 'string' && session) body.session = session;
  if (typeof quote === 'string') body.quote = quote; // verbatim: CTM matches it against the owner's words
  if (typeof branch === 'string' && branch) body.branch = branch;
  // The caller's `LAND_*` allowlist for the
  // merge child (the EM's `LAND_MERGE_PIN_CHECK=0` never reached the CTM-spawned child on
  // 2026-11-15). Forwarded as `landEnv`; CTM is its one validator and refuses any other key or
  // value with 400 `land_env_invalid`, naming it.
  if (landEnv && typeof landEnv === 'object' && !Array.isArray(landEnv)) body.landEnv = landEnv;
  try {
    return await _ctmDelegateCall('/api/landing/owner-merge', {
      method: 'POST',
      body,
      timeoutMs: timeoutMs ?? 120000, // the merge itself: the CLI may make a merge commit before it answers
      env,
    });
  } catch (err) {
    if (err && err.body && typeof err.body === 'object') return err.body; // structured refusal is a result
    throw err; // RETHROW: a transport failure is not a merge answer.
  }
}

// The owner-grant calls.
// Four CTM routes behind the SAME authenticated helper as every other worker/landing call
// (`_ctmDelegateCall`) — never a second hand-rolled client, and no apiFirst() direct-DB fallback:
// the grant store is CTM's, and a local copy of "is this allowed?" would be a second authority.
//
// THE CALLER IDENTITY IS THE PROXY'S. CTM identifies the caller of every grant route from the
// `X-CTM-Session-Id` header (lib/api/programs.js#callerSessionIdOf) — the same identity
// `memda_delegate_implementation` sends as `parent_agent_session_id` — so it is passed here as a
// header and is NEVER a tool argument a caller could set to someone else's session.
function _grantHeaders(callerSessionId) {
  const id = typeof callerSessionId === 'string' ? callerSessionId.trim() : '';
  return id ? { 'X-CTM-Session-Id': id } : {};
}

// A non-2xx body CTM produced (a typed refusal: 400 not_grantable / 403 owner_auth_required / 404
// grant_not_found / 409 already spent) is a FIRST-CLASS result and is relayed verbatim — the
// pattern the landing and worker calls use. Only a transport failure throws.
function _relayOrThrow(err, what) {
  if (err && err.body && typeof err.body === 'object') return err.body;
  // Never write to the caught value's
  // `.message` — a DOMException's is a getter-only prototype accessor, so the old
  // `Object.assign(err, {message})` threw a TypeError that hid the real transport failure. Wrap a
  // NEW error with `cause`, and copy the fields callers branch on.
  const wrapped = new Error(`${what}: ${(err && err.message) || 'unknown'}`, { cause: err });
  if (err && err.code !== undefined) wrapped.code = err.code;
  if (err && err.status !== undefined) wrapped.status = err.status;
  if (err && err.timeoutMs !== undefined) wrapped.timeoutMs = err.timeoutMs;
  throw wrapped; // RETHROW
}

// POST /api/programs/:id/grants — the EM asks; CTM decides whether the owner words in `quote`
// already attest it (the response carries `state: 'pending'|'active'` and, when pending, `reason`).
async function programGrantRequest({ callerSessionId, programId, granteeSessionId, action, target, quote, ttlMs, maxUses, standing, label, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { grantee_session_id: granteeSessionId, action, target };
  if (typeof quote === 'string' && quote) body.quote = quote;
  if (ttlMs !== undefined) body.ttl_ms = ttlMs;
  if (maxUses !== undefined) body.max_uses = maxUses;
  // A STANDING grant (program-wide, remote + ref, no sha) is
  // forwarded ONLY for a standing request. lib/program-grant-tools.js normalizes its tool argument to
  // a boolean (`args.standing === true`), so "defined" cannot distinguish absent from false here —
  // and CTM's route reads `data.standing === true` (lib/api/programs.js), which makes `false` and
  // absent the SAME request. Keeping the key off the wire for a one-shot grant is what keeps every
  // non-standing caller byte-identical (tests-integration/mcp-contract.test pins that exact body).
  if (standing === true) body.standing = true;
  // The step label the EM showed the owner; off the wire when absent (pinned body).
  if (typeof label === 'string' && label) body.label = label;
  try {
    return await _ctmDelegateCall(`/api/programs/${encodeURIComponent(String(programId || ''))}/grants`, {
      method: 'POST',
      body,
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_grant_request failed');
  }
}

// GET /api/programs/grants/:gid/check?action&target — the lane asks CTM "is this allowed?" for the
// exact action + target. CTM answers from the row; a check by any session but the grantee is
// `not_grantee`. `target` is JSON-encoded in the query, exactly as the route parses it.
async function programGrantCheck({ callerSessionId, grantId, action, target, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const params = new URLSearchParams();
  if (action !== undefined && action !== null && action !== '') params.set('action', String(action));
  if (target !== undefined && target !== null) params.set('target', JSON.stringify(target));
  const query = params.toString();
  try {
    return await _ctmDelegateCall(`/api/programs/grants/${encodeURIComponent(String(grantId || ''))}/check${query ? `?${query}` : ''}`, {
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_grant_check failed');
  }
}

// POST /api/programs/grants/:gid/consume — the lane reports the outcome and spends one use.
async function programGrantConsume({ callerSessionId, grantId, result, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  try {
    return await _ctmDelegateCall(`/api/programs/grants/${encodeURIComponent(String(grantId || ''))}/consume`, {
      method: 'POST',
      body: result === undefined ? {} : { result },
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_grant_consume failed');
  }
}

// POST /api/programs/grants/:gid/revoke — withdraw a grant (the owner's card, or the EM on the
// owner's words).
async function programGrantRevoke({ callerSessionId, grantId, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  try {
    return await _ctmDelegateCall(`/api/programs/grants/${encodeURIComponent(String(grantId || ''))}/revoke`, {
      method: 'POST',
      body: { reason: reason === undefined ? '' : reason },
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_grant_revoke failed');
  }
}

// The four session
// ask/reply calls behind the SAME authenticated helper as every other worker/landing/grant call
// (`_ctmDelegateCall`) — never a second hand-rolled client, and no apiFirst() direct-DB fallback: the
// ask rows are CTM's, and a local copy would be a second authority on "did that session answer?".
//
// THE CALLER IDENTITY IS THE PROXY'S. CTM identifies the caller of every ask route from the
// `X-CTM-Session-Id` header (lib/api/session-asks.js#callerSessionIdOf) — the same identity
// `memda_delegate_implementation` sends as `parent_agent_session_id` — so it is passed here as a
// header and is NEVER a tool argument a caller could set to someone else's session (on the reply and
// wait rows that identity decides `not_ask_target` / `not_ask_owner`).
//
// A non-2xx body CTM produced (a typed refusal: 400 question_too_long/answer_too_long/invalid_request
// /caller_unresolved, 403 caller_is_worker/not_ask_target/not_ask_owner, 404 ask_not_found/not_found,
// 409 ask_self/ask_settled/ask_target_remote/target_ambiguous, 429 too_many_open_asks) is relayed
// verbatim by `_relayOrThrow` — only a transport failure throws.

// POST /api/session-asks — one session asks another. CTM resolves `to` (URL / id / exact title).
async function sessionAskCreate({ callerSessionId, to, question, machine, expiresInMin, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { to, question };
  // A target on another machine; CTM routes the ask over the program peer transport.
  if (typeof machine === 'string' && machine.trim()) body.machine = machine.trim();
  if (expiresInMin !== undefined) body.expires_in_min = expiresInMin;
  try {
    return await _ctmDelegateCall('/api/session-asks', {
      method: 'POST',
      body,
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'session_ask failed');
  }
}

// POST /api/session-asks/:id/reply — only the ask's target may answer it.
async function sessionAskReply({ callerSessionId, askId, answer, state, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = {};
  if (answer !== undefined) body.answer = answer;
  if (state !== undefined) body.state = state;
  // "I could not understand
  // this ask" travels as `reason` — CTM accepts only 'not_understood', and only with state 'declined'
  // (anything else is 400 invalid_request). Omitted entirely when the caller gave none.
  if (reason !== undefined) body.reason = reason;
  try {
    return await _ctmDelegateCall(`/api/session-asks/${encodeURIComponent(String(askId || ''))}/reply`, {
      method: 'POST',
      body,
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'session_reply failed');
  }
}

// GET /api/session-asks?direction&open_only&limit — the caller's own asks, in or out.
async function sessionAskList({ callerSessionId, direction, openOnly, limit, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const params = new URLSearchParams();
  if (direction !== undefined && direction !== null && direction !== '') params.set('direction', String(direction));
  if (openOnly === true) params.set('open_only', '1');
  if (limit !== undefined && limit !== null && limit !== '') params.set('limit', String(limit));
  const query = params.toString();
  try {
    return await _ctmDelegateCall(`/api/session-asks${query ? `?${query}` : ''}`, {
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'session_asks failed');
  }
}

// GET /api/session-asks/:id/wait — long-poll the ask the caller sent, in ≤240 s slices, up to
// CTM's cap (600 s). Only the asking session may wait on its own ask (`not_ask_owner` otherwise).
async function sessionAskWait({ callerSessionId, askId, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const totalMs = Math.max(0, Math.min(600000, Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : 600000));
  const path = `/api/session-asks/${encodeURIComponent(String(askId || ''))}/wait`;
  let waited = 0;
  let result = null;
  do {
    const callWaitMs = Math.min(ASK_WAIT_CALL_CEILING_MS, Math.max(0, totalMs - waited));
    try {
      result = await _ctmDelegateCall(`${path}?timeout_ms=${callWaitMs}`, {
        headers: _grantHeaders(callerSessionId),
        // The HTTP leash always covers the slice + 10 s headroom, exactly as _splitCtmWait does.
        timeoutMs: callWaitMs + 10000,
        env,
      });
    } catch (err) {
      return _relayOrThrow(err, 'session_ask_wait failed');
    }
    waited += callWaitMs;
    if (!result || typeof result !== 'object') return result;
    if (result.state !== 'queued' && result.state !== 'delivered') return result;
  } while (waited < totalMs);
  return result;
}

// The ten program calls behind the
// SAME authenticated helper as every other worker/landing/grant call (`_ctmDelegateCall`) — never a
// second hand-rolled client, and no apiFirst() direct-DB fallback: the program store is CTM's.
//
// THE CALLER IDENTITY IS THE PROXY'S, exactly as for the grant calls (`_grantHeaders`): CTM's
// lib/api/programs.js#callerSessionIdOf reads the `X-CTM-Session-Id` header, and an explicit
// `session` tool argument is deliberately NOT honoured (on `program_start`/`program_adopt` it decides
// who becomes the EM / who joins a program, so a caller-supplied value would be a way to act as
// another session).
async function programPost(pathName, body, callerSessionId, timeoutMs, env, what) {
  try {
    return await _ctmDelegateCall(pathName, {
      method: 'POST',
      body: body === undefined ? {} : body,
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, what);
  }
}

async function programGet(pathName, callerSessionId, timeoutMs, env, what) {
  try {
    return await _ctmDelegateCall(pathName, {
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, what);
  }
}

// POST /api/programs — the caller becomes the EM (program_start).
async function programStart({ callerSessionId, title, goalMd, repos, maxLanes, dailyUsd, harnesses, machines, protectedPaths, adoptSessionIds, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { title };
  if (goalMd !== undefined) body.goal_md = goalMd;
  if (repos !== undefined) body.repos = repos;
  if (maxLanes !== undefined) body.max_lanes = maxLanes;
  if (dailyUsd !== undefined) body.daily_usd = dailyUsd;
  if (harnesses !== undefined) body.harnesses = harnesses;
  if (machines !== undefined) body.machines = machines;
  if (protectedPaths !== undefined) body.protected_paths = protectedPaths;
  if (adoptSessionIds !== undefined) body.adopt_session_ids = adoptSessionIds;
  return programPost('/api/programs', body, callerSessionId, timeoutMs, env, 'program_start failed');
}

// GET /api/programs/mine/board (caller's program) or GET /api/programs/:id/board (program_board).
// `compact:true`
// asks CTM for one line per lane (the lanes that need the EM stay in full) — a query flag on the SAME
// read, never a second route, and appended ONLY for `true` so a caller that never mentioned the field
// sends the byte-identical pre-change request.
async function programBoard({ callerSessionId, programId, compact, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const id = typeof programId === 'string' ? programId.trim() : '';
  const base = id ? `/api/programs/${encodeURIComponent(id)}/board` : '/api/programs/mine/board';
  const pathName = compact === true ? `${base}?compact=1` : base;
  return programGet(pathName, callerSessionId, timeoutMs, env, 'program_board failed');
}

// GET /api/usage-limit/episodes (READ ONLY).
// The provider usage-limit episodes THIS box knows about, each with the CTM sessions sitting on it. The
// route carries no caller door (no `not_em`/identity check — CTM's lib/api/usage-limit.js#_handleList
// just returns `{ episodes: service.list() }`), so this is a bare authenticated read on the same
// transport as every other CTM call: no caller header, no side effect, no second hand-rolled client, and
// (per the file's rule) no apiFirst() direct-DB fallback, because the episode store is CTM's.
async function usageLimitEpisodes({ timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return _ctmDelegateCall('/api/usage-limit/episodes', { method: 'GET', timeoutMs: timeoutMs ?? 30000, env });
}

// POST /api/programs/:id/lanes (program_lane_create — EM only):
// `over_suggestion_said` rides the body only when the caller supplied it, so a create that never
// mentions it posts exactly the pre-change body — and CTM refuses `lane_cap_reached` at the suggestion.
// `adopt` ({ worktree } or { branch }) rides the body the same way — one call hands
// a half-done item to the lane, and CTM owns the five refusals.
async function programLaneCreate({ callerSessionId, programId, slug, title, laneClass, whySession, scopeMd, sourceMd, repoRoot, harness, machine, modelTier, reviewPolicy, overrideReason, overSuggestionSaid, doneCriteria, adopt, model, ownerSaid, needs, scopePaths, workType, transformCmd, judgementKinds, recipeRef, followsUp, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = {
    slug, title, lane_class: laneClass, why_session: whySession, scope_md: scopeMd, source_md: sourceMd, repo_root: repoRoot,
  };
  if (harness !== undefined) body.harness = harness;
  if (machine !== undefined) body.machine = machine;
  if (modelTier !== undefined) body.model_tier = modelTier;
  // The caller's
  // `review_policy` rides the body only when supplied, so an ordinary create posts today's body.
  if (reviewPolicy !== undefined) body.review_policy = reviewPolicy;
  if (overrideReason !== undefined) body.override_reason = overrideReason;
  if (overSuggestionSaid !== undefined) body.over_suggestion_said = overSuggestionSaid;
  // The definition of done agreed at handoff — ≤ 8 short checkable lines, each ≤ 200 chars,
  // which CTM renders into the lane's brief as C1..Cn and reads back on the board. Rides the body ONLY
  // when the caller supplied it, so a create that names no criteria posts byte-for-byte the pre-change
  // request; CTM owns the bounds and refuses `invalid_request` with `field:'done_criteria'`.
  if (doneCriteria !== undefined) body.done_criteria = doneCriteria;
  // The one-call handover — the EM names work it has already started ({ worktree } or { branch }) and the
  // lane CONTINUES it. Rides the body ONLY when the caller supplied it, so a create that names no
  // workspace posts byte-for-byte the pre-change request; CTM owns every refusal (adopt_invalid |
  // adopt_not_a_worktree | adopt_is_repo_root | adopt_owned_by_lane | adopt_branch_unknown) and the
  // whole adopt behaviour.
  if (adopt !== undefined) body.adopt = adopt;
  // The per-lane OWNER
  // request — `model` with the owner's own words (`owner_said`) and the declared `needs`. Each rides the
  // body ONLY when the caller supplied it, so a create that names no model posts byte-for-byte the
  // pre-change request; CTM owns every refusal (owner_said_required | needs_invalid | invalid_model) and
  // records the choice on THIS lane (source:'stated'), never on `staffing_defaults`.
  if (model !== undefined) body.model = model;
  if (ownerSaid !== undefined) body.owner_said = ownerSaid;
  if (needs !== undefined) body.needs = needs;
  // The repo-relative paths this lane will write, forwarded so the economy
  // rule's Q2 can read the declared scope. Rides the body ONLY when it is a NON-EMPTY array — a create
  // that names no scope (or an empty one) posts exactly the pre-change body, and CTM's own Q2 then
  // refuses an economy lead with `economy_not_allowed`/`scope_paths_required`.
  if (Array.isArray(scopePaths) && scopePaths.length) body.scope_paths = scopePaths;
  // The declared
  // `work_type` — and, for `transform`, the `transform_cmd` that reproduces the change. Each
  // rides the body ONLY when the caller supplied it, so a create that names neither posts exactly the
  // pre-change body; CTM owns every refusal (`invalid_request`, field work_type | scope_paths |
  // transform_cmd) and the whole level decision.
  if (workType !== undefined) body.work_type = workType;
  if (transformCmd !== undefined) body.transform_cmd = transformCmd;
  // The declared nature fields, posted only when the caller supplied them; CTM validates and records them.
  if (judgementKinds !== undefined) body.judgement_kinds = judgementKinds;
  if (recipeRef !== undefined) body.recipe_ref = recipeRef;
  if (followsUp !== undefined) body.follows_up = followsUp; // the follow-up this lane takes on
  // A caller that
  // omits `program_id` posts the literal `mine`, never an empty segment (`/api/programs//lanes`), which
  // CTM's route regex `/api/programs/([^/]+)/lanes` refuses as a 404. `mine` is the caller's own EM
  // program when it has one, else the sanctioned lane_create door (CTM promotes a non-member in place).
  return programPost(`/api/programs/${encodeURIComponent(String(programId || 'mine'))}/lanes`, body, callerSessionId, timeoutMs, env, 'program_lane_create failed');
}

// POST /api/programs/lead-policy/cell-moves — the routing fold's ONE batched call per fold. Each
// move is the fold's raw row ({ key, pairKey, cell, from, to, counts: {n, bad, upper95, lower95,
// breakeven} }); CTM fans it out to the EM of every program whose ledger holds a row for the (pair_key,
// cell). The caller is this process's own routing job, so this is a bare authenticated write on the
// SAME transport as every other CTM call (`_ctmDelegateCall` -> resolveApiBaseUrl + the runtime
// bearer) — no caller-session header (CTM's route proves the runtime bearer in its own handler), and no
// direct-DB fallback: the program store is CTM's. A rejection is RELAYED, never swallowed here — the
// caller (memory/routing-rules.js#recordCellMoves) counts it and the fold still finishes.
async function postLeadPolicyCellMoves(moves, options = {}) {
  const env = options.env || process.env;
  const list = Array.isArray(moves) ? moves : [];
  try {
    return await _ctmDelegateCall('/api/programs/lead-policy/cell-moves', {
      method: 'POST', body: { moves: list }, timeoutMs: options.timeoutMs ?? 30000, env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'lead_policy_cell_moves failed');
  }
}

// PUT /api/programs/staffing (program_staffing_set — the owner's own words in `said`).
async function programStaffingSet({ callerSessionId, role, harness, model, effort, route, said, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { role, harness, model };
  if (effort !== undefined) body.effort = effort;
  if (route !== undefined) body.route = route;
  if (said !== undefined) body.said = said;
  try {
    return await _ctmDelegateCall('/api/programs/staffing', {
      method: 'PUT', body, headers: _grantHeaders(callerSessionId), timeoutMs: timeoutMs ?? 30000, env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_staffing_set failed');
  }
}

// POST /api/programs/lanes/:ticket/message (program_lane_message — EM → TL).
// The message's TYPE rides the same body. Forwarded only when the caller supplied it, so a message with
// no kind posts exactly the pre-change body (`{text}`) and CTM defaults the stored kind to `info`; CTM
// owns the refusal for an unknown value (invalid_request, field `kind`).
async function programLaneMessage({ callerSessionId, ticketId, text, kind, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { text };
  if (kind !== undefined) body.kind = kind;
  return programPost(`/api/programs/lanes/${encodeURIComponent(String(ticketId || ''))}/message`, body, callerSessionId, timeoutMs, env, 'program_lane_message failed');
}

// POST /api/programs/mine/lane-answer (program_lane_answer — EM → TL). The program is the
// CALLER'S OWN — the question ids name
// it — so no program id and no ticket ride the path; the caller identity rides the same
// X-CTM-Session-Id header the lane-message proxy injects. Every field is forwarded only when the
// caller supplies it, so the wire shape of, say, a bare `{answer}` call is unchanged. CTM's own
// refusals (not_em | question_not_open | question_not_in_program) are relayed verbatim by programPost.
async function programLaneAnswer({ callerSessionId, questionIds, answer, overridesDefault, decidedBy, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { question_ids: questionIds, answer };
  if (overridesDefault !== undefined) body.overrides_default = overridesDefault;
  if (decidedBy !== undefined) body.decided_by = decidedBy;
  return programPost('/api/programs/mine/lane-answer', body, callerSessionId, timeoutMs, env, 'program_lane_answer failed');
}

// POST /api/programs/mine/lane-approval (program_lane_approval — EM only). The approval id names
// the caller's own program, like lane-answer above.
async function programLaneApproval({ callerSessionId, ticketId, approvalId, decision, note, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { ticket_id: ticketId, approval_id: approvalId, decision };
  if (note !== undefined) body.note = note;
  return programPost('/api/programs/mine/lane-approval', body, callerSessionId, timeoutMs, env, 'program_lane_approval failed');
}

// POST /api/programs/mine/lane-denial (program_lane_denial — EM only). The denial id names the
// caller's own program, like lane-answer
// and lane-approval above; `note` rides the body only when the caller supplies it, so a bare
// `{ticket_id, denial_id, decision}` call posts exactly that. CTM decides everything else — whether the
// refusal is still open, whether it belongs to THIS lane, whether the caller is the program's EM, and
// whether the decision is the one the refusal's kind allows — and relays its refusals (invalid_request |
// lane_unknown | not_em | denial_not_open | denial_not_in_lane | relaunch_not_applicable |
// owner_question_failed) verbatim through programPost.
async function programLaneDenial({ callerSessionId, ticketId, denialId, decision, note, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { ticket_id: ticketId, denial_id: denialId, decision };
  if (note !== undefined) body.note = note;
  return programPost('/api/programs/mine/lane-denial', body, callerSessionId, timeoutMs, env, 'program_lane_denial failed');
}

// POST /api/programs/mine/lane-hub-access (program_lane_hub_access — EM only). The ticket
// names the caller's own program, like lane-approval above; `quote` is the OWNER's own words from this
// session, and CTM decides only when they name the serving machine (or the ask's #ref) — the EM's own
// say-so is refused `owner_words_required`. `ttl_sec` rides the body only when the caller supplies it
// (CTM defaults it to 3600 and caps it at 28800), so a bare `{ticket_id, decision, quote}` call posts
// exactly that. CTM's refusals (not_em | no_hub_ask | owner_words_required | invalid_decision) and a
// queued 202 are relayed verbatim by programPost.
async function programLaneHubAccess({ callerSessionId, ticketId, decision, quote, machine, ttlSec, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { ticket_id: ticketId, decision, quote };
  // The optional serving machine (id or display name) rides the body only when supplied, so a
  // bare `{ticket_id, decision, quote}` call posts exactly that and CTM picks the lane's newest ask.
  if (machine !== undefined) body.machine = machine;
  if (ttlSec !== undefined) body.ttl_sec = ttlSec;
  return programPost('/api/programs/mine/lane-hub-access', body, callerSessionId, timeoutMs, env, 'program_lane_hub_access failed');
}

// POST /api/programs/mine/lane-key.
// The ticket names the caller's own program, like lane-answer and lane-approval above; the EM's answer
// to a lane blocked on a dialog IS a keystroke, so `key` is one of CTM's closed set and `dialog_id`
// fences the write on the dialog the EM actually read (CTM re-reads the lane before sending anything).
// `note` rides the body only when the caller supplies it, so a bare `{ticket_id, dialog_id, key}` call
// posts exactly that. CTM's own refusals (invalid_request, lane_not_found, not_em_of_program,
// write_unavailable/read_unavailable, lane_not_live/no_dialog/dialog_changed/key_budget_spent) are
// relayed verbatim by programPost.
async function programLaneKey({ callerSessionId, ticketId, dialogId, key, note, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { ticket_id: ticketId, dialog_id: dialogId, key };
  if (note !== undefined) body.note = note;
  return programPost('/api/programs/mine/lane-key', body, callerSessionId, timeoutMs, env, 'program_lane_key failed');
}

// POST /api/programs/mine/followups (program_followup — EM only). ONE door, three actions, on the
// CALLER's own program — the body
// names no program id, so no program id and no ticket ride the path; the caller identity rides the same
// X-CTM-Session-Id header the lane-answer proxy injects. Every field is forwarded only when the caller
// supplied it, so the wire shape of, say, a bare `{action:'list'}` call is exactly that. CTM's own
// refusals (not_em | invalid_request | followup_unknown | followup_not_open |
// owner_dismiss_via_question) are relayed verbatim by programPost.
async function programFollowup({ callerSessionId, action, kind, text, needsOwner, ticketId, followupId, state, successorTicketId, note, ownerWords, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { action };
  if (kind !== undefined) body.kind = kind;
  if (text !== undefined) body.text = text;
  if (needsOwner !== undefined) body.needs_owner = needsOwner;
  if (ticketId !== undefined) body.ticket_id = ticketId;
  if (followupId !== undefined) body.followup_id = followupId;
  if (state !== undefined) body.state = state;
  if (successorTicketId !== undefined) body.successor_ticket_id = successorTicketId;
  if (note !== undefined) body.note = note;
  if (ownerWords !== undefined) body.owner_words = ownerWords;
  return programPost('/api/programs/mine/followups', body, callerSessionId, timeoutMs, env, 'program_followup failed');
}

// POST /api/programs/lanes/:ticket/end (program_lane_end — EM only): the end closes the
// lane's session by parking it (the transcript is resumable through program_lane_resume), unless
// `keep_session:true` says the EM will message that lane again within the hour. `keep_session` rides the
// body ONLY when it is a boolean, so a caller that never mentioned the field posts exactly
// `{outcome, reason}` — byte-for-byte the pre-change request.
//
// `accept_unverified_reason` is the EM's own words for why it accepts a `completed` lane
// whose derived evidence record holds nothing checkable — CTM refuses that end `completed_unverified`
// without it. It rides the body ONLY when it was defined, so a caller that never mentioned the field
// posts byte-for-byte the pre-change request; the local gate on CTM's side reads `''`/whitespace as "no
// reason given".
async function programLaneEnd({ callerSessionId, ticketId, outcome, reason, keepSession, acceptUnverifiedReason, dropCause, nextStep, nextStepWaiver, unlandedAck, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { outcome, reason };
  if (typeof keepSession === 'boolean') body.keep_session = keepSession;
  if (acceptUnverifiedReason !== undefined) body.accept_unverified_reason = acceptUnverifiedReason;
  // `drop_cause` is
  // WHY a lane was dropped (the closed set CTM validates, in program-ops.js) — forwarded verbatim, only
  // when the caller supplied it, so an end that never mentioned it posts the pre-change body.
  if (dropCause !== undefined) body.drop_cause = dropCause;
  // A design lane's next step or its waiver, forwarded only when given.
  if (nextStep !== undefined) body.next_step = nextStep;
  if (nextStepWaiver !== undefined) body.next_step_waiver = nextStepWaiver;
  // The unlanded-work ack,
  // forwarded only when given, so an end that never names it posts the pre-change body.
  if (unlandedAck !== undefined) body.unlanded_ack = unlandedAck;
  return programPost(`/api/programs/lanes/${encodeURIComponent(String(ticketId || ''))}/end`, body, callerSessionId, timeoutMs, env, 'program_lane_end failed');
}

// POST /api/programs/lanes/:ticket/resume (
// program_lane_resume — EM only). An EMPTY body is still the normal call: CTM reads the lane's liveness
// itself and wakes a parked session, so the EM never pre-checks. `message` is the one optional field —
// CTM delivers it to the lane through the same `lane.message` door memda_program_lane_message uses,
// and answers with that delivery's verdict. Answers CTM's own
// {ok, ticket_id, state, liveness, delivery?}; every refusal (403 not_em, 404 lane_unknown, 409
// lane_ended/lane_remote/resume_unavailable, 503 resume_failed) is CTM's body, relayed verbatim by
// `programPost`.
async function programLaneResume({ callerSessionId, ticketId, overSuggestionSaid, message, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = {};
  if (overSuggestionSaid !== undefined) body.over_suggestion_said = overSuggestionSaid;
  if (message !== undefined) body.message = message;
  return programPost(`/api/programs/lanes/${encodeURIComponent(String(ticketId || ''))}/resume`, body, callerSessionId, timeoutMs, env, 'program_lane_resume failed');
}

// PUT /api/programs/:id/lane-suggestion (the program's EM, or the owner).
// `max_lanes: null` means CLEAR this program's value (the CTM setting, else 16, answers again), so it
// is sent explicitly; the `said` is the owner's own words and CTM refuses a value without them.
//
// With no `programId` the tool means "my own program". CTM's route is keyed by program id and has no
// `mine` alias, so the caller's own program is resolved through the board read it already trusts
// (GET /api/programs/mine/board -> program.id) rather than by inventing a second route here.
async function programLaneSuggestion({ callerSessionId, programId, maxLanes, said, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  let id = typeof programId === 'string' ? programId.trim() : '';
  if (!id) {
    const board = await programBoard({ callerSessionId, timeoutMs }, options);
    id = String((board && board.program && board.program.id) || '').trim();
    if (!id) return _relayOrThrow(new Error('this session is not in a program'), 'program_lane_suggestion failed');
  }
  const body = { max_lanes: maxLanes === undefined ? null : maxLanes, said };
  try {
    return await _ctmDelegateCall(`/api/programs/${encodeURIComponent(id)}/lane-suggestion`, {
      method: 'PUT', body, headers: _grantHeaders(callerSessionId), timeoutMs: timeoutMs ?? 30000, env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_lane_suggestion failed');
  }
}

// POST /api/programs/mine/end (
// program_end — EM only). The program is the CALLER'S OWN: CTM resolves it from the caller's
// program_members row through the same X-CTM-Session-Id header every other program door sends, so no
// program id is named here. Every refusal (400 invalid_request, 403 not_em, 404 not_member,
// 409 lanes_open) is CTM's own body, relayed verbatim by `programPost`.
async function programEnd({ callerSessionId, outcome, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost('/api/programs/mine/end', { outcome, reason }, callerSessionId, timeoutMs, env, 'program_end failed');
}

// POST /api/programs/lanes/:ticket/model (program_lane_model — EM only, and the change is
// applied at the lane's NEXT report boundary, never mid-turn: the answer is always
// `{scheduled_at_next_boundary:true}`).
async function programLaneModel({ callerSessionId, ticketId, tier, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost(`/api/programs/lanes/${encodeURIComponent(String(ticketId || ''))}/model`, { tier, reason }, callerSessionId, timeoutMs, env, 'program_lane_model failed');
}

// POST /api/programs/:id/rulings (program_ruling_add — the owner's words verbatim).
// The body also carries
// `context`, the filer's OWN words saying what the owner was answering. CTM refuses a ruling without it
// (400 ruling_context_required), and `said_in_session` is deliberately NOT sent: CTM stamps the speaker
// from the bearer.
async function programRulingAdd({ callerSessionId, programId, scope, textVerbatim, context, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost(`/api/programs/${encodeURIComponent(String(programId || ''))}/rulings`, { scope, text_verbatim: textVerbatim, context }, callerSessionId, timeoutMs, env, 'program_ruling_add failed');
}

// POST /api/programs/:id/trial (memda_program_trial — EM only, the four actions of the two-arm
// lane trial). One route for start/status/resume/end; every field rides the body only when the
// caller supplied it, so `status` (and a `resume`/`end` naming no option) posts exactly what it meant.
// CTM owns every refusal (trial_disabled, trial_exists, ruling_not_active, ruling_does_not_name_reviewer,
// owner_said_not_verified, trial_not_paused, invalid_request, not_em) and relays it verbatim.
async function programTrial({ callerSessionId, programId, action, title, armBModel, reviewerModel, reviewerRoute, basisRulingId, allocation, targetPerArm, ownerSaid, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { action };
  if (title !== undefined) body.title = title;
  if (armBModel !== undefined) body.arm_b_model = armBModel;
  if (reviewerModel !== undefined) body.reviewer_model = reviewerModel;
  if (reviewerRoute !== undefined) body.reviewer_route = reviewerRoute;
  if (basisRulingId !== undefined) body.basis_ruling_id = basisRulingId;
  if (allocation !== undefined) body.allocation = allocation;
  if (targetPerArm !== undefined) body.target_per_arm = targetPerArm;
  if (ownerSaid !== undefined) body.owner_said = ownerSaid;
  return programPost(`/api/programs/${encodeURIComponent(String(programId || ''))}/trial`, body, callerSessionId, timeoutMs, env, 'program_trial failed');
}

// POST /api/lane-trials/checkpoint (memda_checkpoint_review — any session; CTM decides by the
// caller's enrollment).
// The arm-B lane lead's checkpoint door; every field rides the body only when the caller supplied it.
async function checkpointReview({ callerSessionId, kind, planMd, note, ledgerPath, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { kind };
  if (planMd !== undefined) body.plan_md = planMd;
  if (note !== undefined) body.note = note;
  // `kind:'final'`'s
  // optional lead-ledger path; sent only when the caller supplied it, so every other body is unchanged.
  if (ledgerPath !== undefined) body.ledger_path = ledgerPath;
  return programPost('/api/lane-trials/checkpoint', body, callerSessionId, timeoutMs, env, 'checkpoint_review failed');
}

// POST /api/programs/rulings/:id/revoke (program_ruling_revoke).
async function programRulingRevoke({ callerSessionId, rulingId, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost(`/api/programs/rulings/${encodeURIComponent(String(rulingId || ''))}/revoke`, { reason }, callerSessionId, timeoutMs, env, 'program_ruling_revoke failed');
}

// POST /api/programs/:id/adopt (program_adopt — EM only, an existing session joins as a TL).
async function programAdopt({ callerSessionId, programId, ctmSessionId, laneSlug, laneClass, scopeMd, ticketId, reason, expectedCtmSessionId, continueLocally, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost(`/api/programs/${encodeURIComponent(String(programId || ''))}/adopt`, {
    ctm_session_id: ctmSessionId, lane_slug: laneSlug, lane_class: laneClass, scope_md: scopeMd,
    // The REBIND mode — the lane is
    // named by `ticket_id` and moved to `ctm_session_id`. Each field is sent only when the caller set
    // it, so an ordinary adopt's body stays byte-identical to before.
    ...(ticketId !== undefined ? { ticket_id: ticketId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(expectedCtmSessionId !== undefined ? { expected_ctm_session_id: expectedCtmSessionId } : {}),
    // The owner's "start the same session here" choice; sent only when true.
    ...(continueLocally === true ? { continue_locally: true } : {}),
  }, callerSessionId, timeoutMs, env, 'program_adopt failed');
}

// POST /api/programs/lanes/:ticket/handin — a TL hands its lane in to the program batch.
async function programHandin({ callerSessionId, ticketId, branch, precheck, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { branch };
  if (precheck !== undefined) body.precheck = precheck;
  return programPost(`/api/programs/lanes/${encodeURIComponent(String(ticketId || ''))}/handin`, body, callerSessionId, timeoutMs, env, 'program_handin failed');
}

// POST /api/programs/:id/batch/close (program_batch_close — EM only).
async function programBatchClose({ callerSessionId, programId, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost(`/api/programs/${encodeURIComponent(String(programId || ''))}/batch/close`, { reason }, callerSessionId, timeoutMs, env, 'program_batch_close failed');
}

// GET /api/programs/:id/batch (program_batch_status — the program's newest batch).
async function programBatchStatus({ callerSessionId, programId, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programGet(`/api/programs/${encodeURIComponent(String(programId || ''))}/batch`, callerSessionId, timeoutMs, env, 'program_batch_status failed');
}

// The /sa watch list's two
// calls, on the SAME program family (`programPost`/`programGet` -> `_ctmDelegateCall` +
// `_grantHeaders`), so the caller identity is the proxy's exactly as for every other program door and
// CTM resolves the EM's own program from its membership row. A watch is NOT membership: CTM writes no
// program_members row, and the refusals (`not_em`, `owner_words_missing`, `target_not_found`,
// `already_watched`, `watch_self`, `watch_is_lane`, `not_watched`) are relayed verbatim.
async function programWatch({ callerSessionId, session, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return programPost('/api/programs/mine/watches', { session }, callerSessionId, timeoutMs, env, 'program_watch failed');
}

async function programUnwatch({ callerSessionId, session, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const id = encodeURIComponent(String(session || ''));
  try {
    return await _ctmDelegateCall(`/api/programs/mine/watches/${id}`, {
      method: 'DELETE',
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_unwatch failed');
  }
}

// The program publication-hold read/write behind the SAME authenticated helper as every
// other program door (`_ctmDelegateCall` -> resolveApiBaseUrl + the runtime bearer) and the SAME caller
// header (`_grantHeaders` -> `X-CTM-Session-Id`, read by CTM's lib/api/programs.js#callerSessionIdOf) —
// never a second hand-rolled client, and no apiFirst() direct-DB fallback: the hold row is CTM's, and a
// local copy would be a second authority on "is this program held?".
//
// THE CALLER IDENTITY IS THE PROXY'S, never a tool argument. CTM's write route also reads the caller
// from the body's `session` field (the tool layer fills it from the injected caller session id, exactly
// as it fills the header), so a hold is always recorded against the EM that actually called; the read
// route is identity-scoped the same way. A non-2xx typed refusal (403 not_em, 404 program_not_found,
// 400 invalid_request) is a FIRST-CLASS result relayed verbatim by `_relayOrThrow`; only a transport
// failure throws.
async function programPublicationHoldGet({ callerSessionId, programId, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const id = encodeURIComponent(String(programId || ''));
  try {
    return await _ctmDelegateCall(`/api/programs/${id}/publication-hold`, {
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_publication_hold failed');
  }
}

async function programPublicationHoldSet({ callerSessionId, programId, held, reason, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const id = encodeURIComponent(String(programId || ''));
  // The route body is exactly {session, held, reason}; `reason` rides only when the caller supplied a
  // string, so a release that names none posts `{session, held}`.
  const body = { session: callerSessionId, held: held === true };
  if (typeof reason === 'string') body.reason = reason;
  try {
    return await _ctmDelegateCall(`/api/programs/${id}/publication-hold`, {
      method: 'POST',
      body,
      headers: _grantHeaders(callerSessionId),
      timeoutMs: timeoutMs ?? 30000,
      env,
    });
  } catch (err) {
    return _relayOrThrow(err, 'program_publication_hold failed');
  }
}

// The three owner-question calls, on the SAME authenticated helper as every other
// program/grant call (`_ctmDelegateCall` -> resolveApiBaseUrl + the runtime bearer) and the SAME
// caller header as the grant and program doors (`_grantHeaders` -> `X-CTM-Session-Id`, read by CTM's
// lib/api/programs.js#callerSessionIdOf) — never a second hand-rolled client, and no apiFirst()
// direct-DB fallback: the owner_questions rows are CTM's, and a local copy would be a second
// authority on "did the owner answer?".
//
// THE CALLER IDENTITY IS THE PROXY'S, never a tool argument: it is the asking session that owns the
// row, that may withdraw it, and whose open rows are listed.
//
// ERROR SHAPE: unlike the grant/program/landing calls, these three do NOT relay a typed refusal body
// as a result. `_ctmDelegateCall` already normalizes a non-2xx CTM body through
// `_wrapCtmDelegateError` into an Error whose message is exactly `<code>: <detail>` (a 422
// `owner_words_unverified`, 403 `not_asker`, 404 `not_found`, 409 `not_open`), which is the tool error
// text the caller must see — a close that silently returned a refusal body would read as "closed".

// POST /api/owner-questions { question, how_to_answer? } — the caller records one question. CTM
// answers 201 { question, reused } or 400 invalid_request { field }.
async function ownerQuestionOpen({ callerSessionId, ask, question, howToAnswer, options, timeoutMs } = {}, options2 = {}) {
  const env = options2.env || process.env;
  const body = { question: String(question === undefined || question === null ? '' : question) };
  // Off the wire when absent, so a call that never mentioned the answer form posts exactly
  // `{ ask, question }` (the program tools' byte-identical-body rule).
  if (typeof ask === 'string' && ask) body.ask = ask;
  if (typeof howToAnswer === 'string' && howToAnswer) body.how_to_answer = howToAnswer;
  // The option labels (0..4) ride the same open; absent stays off the wire.
  if (Array.isArray(options) && options.length) body.options = options;
  return _ctmDelegateCall('/api/owner-questions', {
    method: 'POST',
    body,
    headers: _grantHeaders(callerSessionId),
    timeoutMs: timeoutMs ?? 30000,
    env,
  });
}

// POST /api/owner-questions/:id/close { state, owner_words?, reason? } — CTM is the one authority on
// `answered` needs the owner's own words found in an owner-typed row at or after asked_at_ms
// (else 422 owner_words_unverified), `withdrawn` needs the asking session and a 10-300 char reason.
async function ownerQuestionClose({ callerSessionId, questionId, state, ownerWords, reason, noOwnerAction, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const body = { state };
  if (typeof ownerWords === 'string' && ownerWords) body.owner_words = ownerWords;
  if (typeof reason === 'string' && reason) body.reason = reason;
  // "nobody needs to act". Off the wire when absent (a call that never mentioned it posts
  // exactly the object it always did) — CTM owns the rule that the flag is withdrawn-only.
  if (noOwnerAction === true) body.no_owner_action = true;
  return _ctmDelegateCall(`/api/owner-questions/${encodeURIComponent(String(questionId || ''))}/close`, {
    method: 'POST',
    body,
    headers: _grantHeaders(callerSessionId),
    timeoutMs: timeoutMs ?? 30000,
    env,
  });
}

// GET /api/owner-questions/mine — the caller's own open questions plus the grants it is waiting on
// ({ questions: Row[], pending_grants: [{ id, action, target, requested_at }] }). Read-only.
async function ownerQuestionsMine({ callerSessionId, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  return _ctmDelegateCall('/api/owner-questions/mine', {
    headers: _grantHeaders(callerSessionId),
    timeoutMs: timeoutMs ?? 30000,
    env,
  });
}

// GET /api/owner-asks/status?ref=&machine=&waitMs= — where does an owner ask stand, and has the owner
// seen it? The route is a read of the ask ledger that forwards to the OWNING machine over the
// peer-control leg, so `waitMs` (0..600000, clamped by CTM) can hold the read open until the decision
// lands. Read-only and identity-free: the SAME authenticated `_ctmDelegateCall` transport every
// other CTM call here uses. A structured non-2xx CTM body (`ask_not_found`, `ref_ambiguous`,
// `machine_unreachable`, `owner_asks_unavailable`) is wrapped by `_wrapCtmDelegateError`, which carries
// CTM's code verbatim on `err.code` (and the body, with `candidates`/`lastKnown`, on `err.body`).
async function ownerAskStatus({ ref, machine, waitMs, timeoutMs } = {}, options = {}) {
  const env = options.env || process.env;
  const params = new URLSearchParams();
  params.set('ref', String(ref === undefined || ref === null ? '' : ref));
  if (typeof machine === 'string' && machine) params.set('machine', machine);
  params.set('waitMs', String(Math.max(0, Math.trunc(Number(waitMs) || 0))));
  return _ctmDelegateCall(`/api/owner-asks/status?${params.toString()}`, {
    timeoutMs: timeoutMs ?? 30000,
    env,
  });
}

function annotateFallback(result, apiTransport) {
  return {
    ...(result || {}),
    api_transport: apiTransport,
  };
}

function directOptions(options = {}) {
  const out = {};
  if (options.db) out.db = options.db;
  if (options.dbPath) out.dbPath = options.dbPath;
  if (options.env) out.env = options.env;
  return out;
}

function normalizeIds(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : String(value).split(',');
  return raw.map((item) => String(item || '').trim()).filter(Boolean);
}

function resetApiState() {
  S.admissionCache = null;
  S.apiFailureUntil = 0;
  S.lastApiFailure = null;
}
exports.requestJson = requestJson;
exports._ctmToken = _ctmToken;
exports._wrapCtmDelegateError = _wrapCtmDelegateError;
exports._ctmDelegateCall = _ctmDelegateCall;
exports.expandWorkerRegistry = expandWorkerRegistry;
exports.fetchWorkerRegistry = fetchWorkerRegistry;
exports.listWorkerRoutes = listWorkerRoutes;
exports.modelAvailability = modelAvailability;
exports.delegateWorker = delegateWorker;
exports._watchQueryParam = _watchQueryParam;
exports._splitCtmWait = _splitCtmWait;
exports.fetchWorkerOutcomeFacts = fetchWorkerOutcomeFacts;
exports.workerStatus = workerStatus;
exports.waitForWorkers = waitForWorkers;
exports.delegateAdmission = delegateAdmission;
exports.delegateParent = delegateParent;
exports.agentMemoryScope = agentMemoryScope;
exports._githubBindingTimeout = _githubBindingTimeout;
exports.getGithubSessionBinding = getGithubSessionBinding;
exports.resumeWorker = resumeWorker;
exports.stopWorker = stopWorker;
exports._landingQuery = _landingQuery;
exports.landingStatus = landingStatus;
exports.landingSubmit = landingSubmit;
exports.landingOwnerMerge = landingOwnerMerge;
exports._grantHeaders = _grantHeaders;
exports._relayOrThrow = _relayOrThrow;
exports.programGrantRequest = programGrantRequest;
exports.programGrantCheck = programGrantCheck;
exports.programGrantConsume = programGrantConsume;
exports.programGrantRevoke = programGrantRevoke;
exports.sessionAskCreate = sessionAskCreate;
exports.sessionAskReply = sessionAskReply;
exports.sessionAskList = sessionAskList;
exports.sessionAskWait = sessionAskWait;
exports.programPost = programPost;
exports.programGet = programGet;
exports.programStart = programStart;
exports.programBoard = programBoard;
// The read-only usage-limit episode list, beside the board read it is joined with.
exports.usageLimitEpisodes = usageLimitEpisodes;
exports.programLaneCreate = programLaneCreate;
// The routing fold's batched cell-move post (memory/routing-rules.js#defaultCellMoveNotifier).
exports.postLeadPolicyCellMoves = postLeadPolicyCellMoves;
exports.programStaffingSet = programStaffingSet;
exports.programReport = programReport;
exports.programLaneMessage = programLaneMessage;
exports.programLaneAnswer = programLaneAnswer;
exports.programLaneApproval = programLaneApproval;
// The EM's refusal-answer door.
exports.programLaneDenial = programLaneDenial;
exports.programFollowup = programFollowup;
// The EM's hub-access door — decides a lane's hub ask on the owner's own words.
exports.programLaneHubAccess = programLaneHubAccess;
// The EM's key door — the keystroke that answers a lane blocked on a dialog.
exports.programLaneKey = programLaneKey;
exports.programLaneEnd = programLaneEnd;
exports.programLaneResume = programLaneResume;
// The per-program lane SUGGESTION door.
exports.programLaneSuggestion = programLaneSuggestion;
exports.programEnd = programEnd;
exports.programLaneModel = programLaneModel;
// The two-arm lane trial's one door.
exports.programTrial = programTrial;
// The arm-B lane lead's checkpoint door — init/01.js wires checkpointReview.
exports.checkpointReview = checkpointReview;
exports.programRulingAdd = programRulingAdd;
exports.programRulingRevoke = programRulingRevoke;
exports.programAdopt = programAdopt;
exports.programHandin = programHandin;
exports.programBatchClose = programBatchClose;
exports.programBatchStatus = programBatchStatus;
exports.programWatch = programWatch;
exports.programUnwatch = programUnwatch;
// The program publication-hold read/write.
exports.programPublicationHoldGet = programPublicationHoldGet;
exports.programPublicationHoldSet = programPublicationHoldSet;
exports.ownerQuestionOpen = ownerQuestionOpen;
exports.ownerQuestionClose = ownerQuestionClose;
exports.ownerQuestionsMine = ownerQuestionsMine;
exports.ownerAskStatus = ownerAskStatus;
exports.annotateFallback = annotateFallback;
exports.directOptions = directOptions;
exports.normalizeIds = normalizeIds;
exports.resetApiState = resetApiState;
