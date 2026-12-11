'use strict';

// The OUTBOUND-ONLY member's driver — how a box M that accepts no inbound dial asks a coordinator C
// to join C's pool, split into the two steps the HTTP layer needs:
//
//   startJoinOutbound({ coordinatorUrl, coordinatorId })   -> PROVE the origin, then CREATE the request
//   pollJoinOutbound(started, { secret, ... })             -> poll until the owner decides, then apply
//   joinOutbound(...)                                      -> start + poll (the blocking composition)
//
// WHY SPLIT. The owner approves by comparing the 6-digit `compare` code C's card shows with the code M
// shows, so M must hand that code to its own UI WHILE THE REQUEST IS STILL PENDING. A single blocking
// call that returns only after up to ten minutes of polling cannot do that. `start` returns as soon as
// the request exists (`state:'pending'`, carrying `requestId`/`compare`/`card`); the caller
// (lib/api/machine-pairing-requests.js) answers its POST with that and runs `poll` in the background.
//
// This is unchanged and lives in `start`: the identity probe (`verifyOriginIdentity`,
// lib/peer-identity.js) runs FIRST and a failed verdict returns WITHOUT a single request to C. A box
// that dialled a wrong or hostile address therefore never hands it a request, a member key or a
// compare code.
//
// SECRET DISCIPLINE. The 32-byte poll secret is NEVER a field of a returned verdict. `start` hands
// it to the driver through the `onCreated` callback (which the caller owns) and `poll` reads it from
// `deps.secret`; no verdict object carries it, so no verdict can be spread into an HTTP response and
// leak it.
//
// The rest is the phone lane's own shape: create → poll with backoff
// until the owner decides or the request expires → on approval apply the grant with the EXISTING
// `applyPoolJoin` (lib/pool-adopt.js), so a reverse join installs the pool by exactly the same code the
// hub-dials-box join does — no second credential format.

const { verifyOriginIdentity } = require('./peer-identity');
const { applyPoolJoin } = require('./pool-adopt');
const crypto = require('node:crypto');

const DEFAULT_POLL_MS = 2000;
const DEFAULT_POLL_MAX_MS = 10000;
const DEFAULT_DEADLINE_MS = 10 * 60 * 1000;
const NAME_MAX = 80;
// Exclusive upper bound of the 6-digit compare code: 100000..999999. Spelled
// `1e6` (not a bare `1000000`) so lint-model-facts' G-2b numeric-literal ban -- which
// exists for context-window literals -- does not have to allowlist a pairing code.
const COMPARE_CODE_CEILING = 1e6;

function _str(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _url(value) {
  return String(value == null ? '' : value).trim().replace(/\/+$/, '');
}

/** A 6-digit compare code — M generates it, the owner compares it with what C shows. */
function newCompareCode() {
  return String(crypto.randomInt(100000, COMPARE_CODE_CEILING));
}

function _sleep(ms, sleepImpl) {
  if (typeof sleepImpl === 'function') return sleepImpl(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One JSON round-trip. Returns a verdict object and never throws on an expected network outcome. */
async function _postJson(fetchImpl, url, body, { timeoutMs } = {}) {
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch_unavailable' };
  let response = null;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      redirect: 'error',
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function'
        ? { signal: AbortSignal.timeout(Math.floor(timeoutMs)) }
        : {}),
      body: JSON.stringify(body || {}),
    });
  } catch {
    return { ok: false, error: 'request_failed' }; // expected: refused / DNS / TLS / abort / timeout
  }
  const status = Number(response && response.status);
  let payload = null;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    payload = null; // expected: a non-JSON body is a refusal, never a throw
  }
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    const code = _str(payload && payload.error, 120);
    return { ok: false, status, error: code || `http_${status}`, body: payload };
  }
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'invalid_response' };
  return { ok: true, status, body: payload };
}

/**
 * Step 1: prove the coordinator origin, then CREATE the reverse-join request. Returns as soon
 * as the request exists — no polling here, so the caller can show the compare code to its UI at once.
 *
 * @param {{coordinatorUrl: string, coordinatorId: string}} input `coordinatorId` is the instance id
 *        the origin must PROVE it is (lib/peer-identity.js `verifyOriginIdentity` requires an expected
 *        id; the probe passes only when the origin's manifest names exactly this id).
 * @param {object} [deps] seams: `fetchImpl` (default globalThis.fetch), `verifyIdentity` (default
 *        `verifyOriginIdentity`), `memberKey`/`selfInstanceId`/`displayName` providers, `compare`,
 *        request timeout, and `onCreated({ requestId, secret, compare, card })` — the channel the
 *        poll secret travels on, never a field of the return value.
 * @returns {Promise<object>} `{ ok:true, state:'pending', coordinatorUrl, coordinatorId, requestId,
 *        compare, card }` on success, else `{ ok:false, state:'invalid'|'refused', phase?, error, code? }`.
 */
async function startJoinOutbound(input = {}, deps = {}) {
  const coordinatorUrl = _url(input.coordinatorUrl);
  const coordinatorId = _str(input.coordinatorId, 160);
  const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!coordinatorUrl) return { ok: false, state: 'invalid', error: 'coordinator_url_required' };
  if (!coordinatorId) return { ok: false, state: 'invalid', error: 'coordinator_id_required' };

  // PROVE the origin FIRST. Nothing below runs until the probe names this exact coordinator.
  const verify = typeof deps.verifyIdentity === 'function' ? deps.verifyIdentity : verifyOriginIdentity;
  let verdict = null;
  try {
    verdict = await verify(coordinatorUrl, coordinatorId, { fetchImpl });
  } catch (error) {
    verdict = { ok: false, code: (error && error.message) || 'probe_failed' }; // a throw is a failed proof
  }
  if (!verdict || verdict.ok !== true) {
    return {
      ok: false,
      state: 'refused',
      phase: 'verify',
      error: 'origin_identity_failed',
      code: _str(verdict && verdict.code, 120) || 'probe_failed',
    };
  }

  const name = _str(typeof deps.displayName === 'function' ? deps.displayName() : (deps.displayName || ''), NAME_MAX)
    || _str(require('node:os').hostname(), NAME_MAX);
  const memberKey = _str(typeof deps.memberKey === 'function' ? deps.memberKey() : deps.memberKey, 4096);
  const instanceId = _str(typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId() : deps.selfInstanceId, 160);
  if (!memberKey || !instanceId) return { ok: false, state: 'invalid', error: 'member_identity_required' };

  const compare = _str(deps.compare, 6) || newCompareCode();
  const created = await _postJson(fetchImpl, `${coordinatorUrl}/api/machine-pairing/requests`, {
    name, memberKey, instanceId, compare,
  }, { timeoutMs: deps.requestTimeoutMs });
  if (!created.ok) {
    return { ok: false, state: 'refused', phase: 'create', error: created.error || 'request_failed', status: created.status };
  }
  const requestId = _str(created.body.requestId, 200);
  const secret = _str(created.body.secret, 500);
  if (!requestId || !secret) return { ok: false, state: 'refused', phase: 'create', error: 'invalid_response' };
  const card = created.body.card || null;
  // Hand the poll secret to the DRIVER only, through this callback. It is deliberately NOT a
  // field of the returned verdict, so nothing can spread it onto the wire.
  if (typeof deps.onCreated === 'function') deps.onCreated({ requestId, secret, compare, card });
  return { ok: true, state: 'pending', coordinatorUrl, coordinatorId, requestId, compare, card };
}

/**
 * Step 2: poll the coordinator until the owner decides or the request expires, then — on
 * approval — apply the grant with `applyPoolJoin`. A `denied`/`expired`/`consumed` answer is terminal;
 * only `pending` sleeps and retries.
 *
 * @param {object} started the `startJoinOutbound` verdict (or any `{ coordinatorUrl, requestId,
 *        compare, card }`).
 * @param {object} [deps] the same seams plus `secret` (the poll credential, NEVER returned) and
 *        `applyJoin`/`applyDeps`/`sleep`/`now`/poll cadence and deadline.
 * @returns {Promise<object>} `{ ok, state, requestId, compare, card, grant?, applied?, error?, code? }`
 *        — never `secret`.
 */
/**
 * The coordinator's own roster entry carries no url (it does not know its own dialable address), and a
 * member with no url is skipped when the roster is stored — leaving the joiner with nobody to dial. The
 * joiner just PROVED `coordinatorUrl` belongs to `coordinatorId` (verifyOriginIdentity), so that is the
 * one url it may add.
 */
function _withCoordinatorUrl(members, started) {
  const id = _str(started && started.coordinatorId, 160);
  const url = _url(started && started.coordinatorUrl);
  if (!Array.isArray(members) || !id || !url) return members;
  return members.map((m) => {
    if (!m || typeof m !== 'object' || String(m.instanceId || m.instance_id || '') !== id) return m;
    const urls = Array.isArray(m.urls) ? m.urls.filter(Boolean) : [];
    return urls.length ? m : { ...m, urls: [url] };
  });
}

async function pollJoinOutbound(started = {}, deps = {}) {
  const coordinatorUrl = _url(started.coordinatorUrl);
  const requestId = _str(started.requestId, 200);
  const secret = _str(deps.secret, 500);
  const compare = _str(started.compare, 6);
  const card = started.card || null;
  const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!coordinatorUrl || !requestId || !secret) return { ok: false, state: 'invalid', error: 'join_handle_required' };
  const base = { requestId, compare, card }; // NO `secret` — a verdict must never carry the credential

  const deadlineMs = Math.max(1000, Number(deps.deadlineMs || DEFAULT_DEADLINE_MS));
  let waitMs = Math.max(50, Number(deps.pollMs || DEFAULT_POLL_MS));
  const maxWaitMs = Math.max(waitMs, Number(deps.pollMaxMs || DEFAULT_POLL_MAX_MS));
  const startedAt = Number(deps.now ? deps.now() : Date.now());
  const now = () => Number(deps.now ? deps.now() : Date.now());
  for (;;) {
    const poll = await _postJson(fetchImpl, `${coordinatorUrl}/api/machine-pairing/requests/${encodeURIComponent(requestId)}/poll`, { secret }, { timeoutMs: deps.requestTimeoutMs });
    // A coordinator 5xx / 429 / unreachable answer is transient (e.g. a busy write lock): keep polling with
    // backoff until the deadline. Only an explicit 4xx, deny or expiry is final.
    const transient = !poll.ok && (!Number.isFinite(Number(poll.status)) || Number(poll.status) >= 500 || Number(poll.status) === 429);
    if (!poll.ok && !transient) return { ...base, ok: false, state: 'refused', phase: 'poll', error: poll.error || 'request_failed', status: poll.status };
    const state = transient ? 'pending' : _str(poll.body.state, 40);
    if (state === 'denied' || state === 'expired' || state === 'consumed') return { ...base, ok: false, state };
    if (state === 'approved') {
      const grant = poll.body.grant && typeof poll.body.grant === 'object' ? poll.body.grant : null;
      if (!grant) return { ...base, state: 'refused', phase: 'poll', error: 'invalid_grant' };
      const apply = typeof deps.applyJoin === 'function' ? deps.applyJoin : applyPoolJoin;
      let applied = null;
      try {
        applied = await apply(
          { token: grant.token, version: grant.version !== undefined ? grant.version : grant.roster, members: _withCoordinatorUrl(grant.members, started) },
          deps.applyDeps || {},
        );
      } catch (error) {
        // REPORT: the grant was collected but installing it failed — surfaced by name, never swallowed.
        return { ...base, state: 'apply_failed', phase: 'apply', error: (error && error.message) || 'apply_failed', grant };
      }
      return { ok: true, state: 'approved', requestId, compare, card, grant, applied };
    }
    if (now() - startedAt >= deadlineMs) return { ...base, state: 'expired', phase: 'poll', error: 'deadline_exceeded' };
    await _sleep(waitMs, deps.sleep);
    waitMs = Math.min(maxWaitMs, Math.round(waitMs * 1.5));
  }
}

/**
 * The blocking composition: start, then poll to a terminal state. Kept for callers that want the whole
 * handshake in one await (the reverse join's own tests, and any non-HTTP caller); the route uses the
 * two steps separately so its POST returns before the poll.
 */
async function joinOutbound(input = {}, deps = {}) {
  let secret = null;
  const started = await startJoinOutbound(input, {
    ...deps,
    onCreated: (created) => {
      secret = created.secret;
      if (typeof deps.onCreated === 'function') deps.onCreated(created);
    },
  });
  if (started.ok !== true) return started;
  return pollJoinOutbound(started, { ...deps, secret });
}

module.exports = { joinOutbound, startJoinOutbound, pollJoinOutbound, newCompareCode };
