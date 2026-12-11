'use strict';

// The
// phone's ONE owner-routing choke point.
//
// The phone holds a device token for ONE anchor.
// Every phone session command therefore arrives at the anchor, which today runs it against its OWN
// sessions Map: for a session a BOX owns the id is not there, and all ten session-scoped handlers
// answer a false `session_not_found` / "no longer exists on the Mac". Reads
// already forward (lib/api/sessions.js serveMirrorOrLocal), so the phone lists and renders every box
// session but cannot act on one.
//
// This module is the anchor half of the fix, and it is deliberately NOT a per-verb proxy:
//
//   One choke point: the anchor authorizes the phone's device scopes, step-up and `enabled`
//       FIRST (lib/api/remote-sessions.js's `authorizeRemoteEnvelope`), then hands the SAME,
//       already-authorized envelope to the box that owns the session.
//   The owner runs it: the box receives it on its own `POST /api/remote/messages` and runs its
//       normal pipeline (dedup, receipts, handler, submission row) in its existing per-peer
//       namespace (lib/remote-command-context.js:42-52). The forwarded envelope keeps only
//       id/type/version/created_at/body — the box binds its own account/instance/device ids
//       (bindTrustedEnvelope).
//   Idempotent, at most once: the phone's message id travels UNCHANGED, the anchor never mints
//       an id and never retries a forward, and the box's coordinator dedups per (namespace, id) —
//       exactly the Stripe-key rule.
//   One ownership resolver: `getMirrorSessionMachine` decides, and only it. A LOCAL id (or an id
//       no registered machine claims) returns null here, so the caller's local pipeline runs
//       byte-identically to today.
//   Honest failure: a box that is gone, restarting or has no peer credential is a 503 naming the
//       machine (`machine_unreachable` / `machine_restarting` / the proxy's own credential code) —
//       NEVER `session_not_found`, which is reserved for an id neither the Map nor the catalog knows.
//       A box 401 is the coordinator's OWN peer credential being refused (RFC 9110: a 401
//       challenges the requesting agent's credentials), so it maps to the same retryable 503 rather
//       than being relayed as the phone's sign-in failing.
//   Status follows the command: the phone's `GET /api/remote/submissions?session_id=<box id>` is
//       forwarded the same way, and the box answers from the peer namespace it recorded the command
//       in — so the phone sees real accepted → sent → durable progress for a box session.
//   One hop, one request per phone action: no fan-out, no box-to-box traffic, no polling of a box
//       the phone is not looking at. A request without `session_id` stays anchor-local.
//
// Both entry points return null when the request is NOT the caller's to route (a local/unknown id, a
// type outside PHONE_OWNER_ROUTED_TYPES, or a read with no session id); the caller then runs its
// existing local path untouched.
//
// Dependency note: the catalog and the HTTP proxy are required LAZILY (lib/remote-machine-catalog.js
// is a dependency SINK — its header explains why a lexical require of its peers would close a cycle),
// and both are injectable through `deps.catalog` / `deps.proxy` for tests.

const { PHONE_OWNER_ROUTED_TYPES } = require('./remote-relay-protocol');
// The SAME stamp the runtime applies locally, so a phone command forwarded to a
// BOX that runs older code (and relays an unstamped answer) is stamped here, on the anchor. Local/id
// answers never reach this module; the root prompt flow is not on this path. Required from the
// SMALL stamp module (not lib/remote-command-runtime.js) so this route does not pull the runtime's whole
// reach into its test-reach hub count.
const { stampRemoteOutcome } = require('./remote-outcome-stamp');

const MESSAGES_PATHNAME = '/api/remote/messages';
const SUBMISSIONS_PATHNAME = '/api/remote/submissions';
// The proxy's own POST /api/remote/messages bound (lib/api/remote-sessions.js readMobileJsonBody) —
// the envelope is small and this module must never build one larger than the box accepts.
const UNREACHABLE = 'machine_unreachable';

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** The session a phone envelope acts on — the same four keys the dispatcher itself reads. */
function sessionIdFromBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  return _string(b.session_id || b.sessionId || b.id, 200);
}

function _catalog(deps) {
  if (deps && deps.catalog) return deps.catalog;
  return require('./remote-machine-catalog');
}

/**
 * The
 * coordinator mints an ORIGIN STAMP from the phone's own device-token auth and rides it on the
 * forwarded envelope's `body.originStamp`. The box that owns the session honours it against the
 * forwarding machine-principal link and records a `phone-forward` provenance row — the phone
 * is the one owner door that is not a ws socket, so this is the only place its surface is named.
 *
 * The phone's fresh auth is the already-resolved request context (`deps.req.ctmAuth`, set by
 * lib/remote-command-runtime.js's freshHttpContext) — never a body field. No req auth (a local/tool
 * caller, or a caller that is not the phone) mints nothing and the forwarded bytes are unchanged.
 */
function _phoneOriginStamp(deps, envelope) {
  const auth = deps && deps.req && deps.req.ctmAuth;
  if (!auth || typeof auth !== 'object') return null;
  let selfInstanceId = _string(deps && deps.selfInstanceId, 160);
  if (!selfInstanceId) {
    try { selfInstanceId = _string(require('./instance-identity-access').getCachedInstanceId(), 160); }
    catch { selfInstanceId = ''; /* REPORT: no machine identity -> no stamp, the forward is unchanged */ }
  }
  if (!selfInstanceId) return null;
  let stamp;
  try { stamp = require('./prompt-origin-stamp').mintPhoneForwardStamp({ auth, selfInstanceId }); }
  catch { return null; /* REPORT: a mint fault mints nothing -- never a guessed owner stamp */ }
  if (!stamp) return null;
  // The coordinator is the ORIGIN here, so it SIGNS. The three bound values are read
  // from the envelope the box will receive, so the box's own delivery values can be checked against
  // them: the session id, the sha256 of the phone's text and the phone's message id. A refusal (flag
  // off / no key) returns the stamp itself, so the forwarded bytes are exactly today's.
  let textSha256 = '';
  try {
    const text = envelope && envelope.body && typeof envelope.body.text === 'string' ? envelope.body.text : '';
    textSha256 = require('@memda/shared/agent-memory-source').sourceTextSha256(text);
  } catch {
    textSha256 = ''; // REPORT: an unhashable body binds an empty hash -- the chain then records, never blocks
  }
  try {
    return require('./prompt-origin-sign').signOriginStamp(stamp, {
      targetSessionId: sessionIdFromBody(envelope && envelope.body),
      textSha256,
      submissionId: _string(envelope && envelope.id, 200),
    }, { dataDir: _phoneStampDataDir(deps) });
  } catch {
    return stamp; /* REPORT: a sign fault returns the unsigned stamp -- the forward is unchanged */
  }
}

/** The data dir the coordinator signs with: the caller's `deps.dataDir`, else CTM's own data dir. */
function _phoneStampDataDir(deps) {
  const injected = _string(deps && deps.dataDir, 500);
  if (injected) return injected;
  try { return String(require('./data-dir').getDataDir() || ''); }
  catch { return ''; /* REPORT: no resolvable data dir -> no signature (never a throw on the phone path) */ }
}

/**
 * Step 2: the catalog's refusal, in the phone's wire shape — the box's own refusal body, with
 * `error` naming the code and the snake_case `machine_name` the phone renders.
 */
function _refusalPayload(body) {
  const refusal = body && typeof body === 'object' ? body : {};
  return { ...refusal, error: refusal.code || UNREACHABLE, machine_name: refusal.machineName || '' };
}

/**
 * A forward that never produced a box answer. `retryable: true` is the honest
 * flag — nothing was executed anywhere, so the phone may safely retry the SAME message id.
 */
function _unreachablePayload(code, machineName, detail) {
  const reason = _string(code, 80) || UNREACHABLE;
  return {
    ok: false,
    error: reason,
    code: reason,
    retryable: true,
    machine_name: machineName || '',
    ...(detail ? { detail: _string(detail, 300) } : {}),
  };
}

/**
 * WHO owns this session, and can the box be reached? Pure apart from the injected catalog.
 *
 * @param {string} sessionId
 * @param {object} [deps]  `{ catalog, proxy, ... }` — the catalog's own test seam plus this module's
 * @returns {null
 *         | { machine: object, machineName: string, proxy: object }
 *         | { refusal: { status: number, body: object } }}  null ⇔ not a box-owned id
 */
function ownerFor(sessionId, deps = {}) {
  const id = _string(sessionId, 200);
  if (!id) return null;
  const catalog = _catalog(deps);
  if (!catalog || typeof catalog.getMirrorSessionMachine !== 'function') return null;
  let mirror = null;
  try {
    // fail-open: a catalog fault is "this id is not mine to route", never a refusal — the
    // caller's local pipeline still answers (lib/remote-machine-catalog.js:839 fails open the same
    // way for the local-session lookup).
    mirror = catalog.getMirrorSessionMachine(id, deps);
  } catch {
    return null;
  }
  if (!mirror) return null;
  let target = null;
  try {
    target = typeof catalog.resolveForwardTarget === 'function'
      ? catalog.resolveForwardTarget(mirror, deps)
      : null;
  } catch {
    return null;
  }
  if (!target || target.ok !== true) {
    const status = Number(target && target.status) || 503;
    const body = (target && target.body) || {
      ok: false, code: UNREACHABLE, error: UNREACHABLE,
      machine: _string(mirror.machineInstanceId, 160), machineName: _string(mirror.machineName, 200),
    };
    return { refusal: { status, body } };
  }
  return {
    machine: target.machine,
    machineName: _string(target.machineName, 200),
    proxy: target.proxy,
  };
}

/** Steps 3-5: forward ONE request to the owner and map its answer onto the phone's wire shape. */
async function _forward(owner, { pathname, search, method, payload, purpose }, deps) {
  let result = null;
  try {
    result = await owner.proxy.forwardMachineHttp({
      machine: owner.machine,
      pathname,
      search,
      method,
      ...(payload === undefined ? {} : { body: payload }),
      // Name the read in the hub log, so a forwarded submissions read is observable.
      ...(purpose ? { purpose } : {}),
      deps,
    });
  } catch (error) {
    // A throwing proxy is the transport failing, not the box refusing: the same 503, with the
    // fault's own name as the detail.
    return { status: 503, payload: _unreachablePayload(UNREACHABLE, owner.machineName, _string(error && (error.code || error.name), 80)) };
  }
  if (!result || result.ok !== true) {
    // The proxy's OWN code crosses (`machine_unreachable`, `machine_restarting`, or its
    // credential code from lib/remote-machine-create.js) — never a silent session_not_found.
    return {
      status: 503,
      payload: _unreachablePayload((result && result.code) || UNREACHABLE, owner.machineName, result && result.error),
    };
  }
  let body = null;
  try {
    body = JSON.parse(String(result.text == null ? '' : result.text));
  } catch {
    body = null; // handled below: a non-JSON answer is a failed forward, not a box refusal to relay
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 503, payload: _unreachablePayload(UNREACHABLE, owner.machineName, 'invalid_box_answer') };
  }
  // A box 401 is the COORDINATOR's own peer credential being refused, not the phone's — RFC 9110
  // makes a 401 a challenge to the requesting agent's credentials. Relaying it verbatim would
  // make the phone run its own sign-in recovery and park the message as needs_attention although
  // nothing was executed. A 401 at the box happens before its pipeline runs (no
  // receipt, no execution), so map it to the same retryable 503 the phone already retries by message id.
  if (Number(result.status) === 401) {
    return {
      status: 503,
      payload: _unreachablePayload(UNREACHABLE, owner.machineName, 'peer_auth_refused:' + _string(body.code || body.error || 'unauthorized', 60)),
    };
  }
  // Every other box status + payload comes back VERBATIM (an old box's 403 insufficient_scope is relayed
  // as what it is), tagged so the client — and the probe — can tell a box answer from a local one.
  // A box on current code stamps its own answer and it is passed through
  // BYTE-IDENTICAL; an older box (or a box whose answer simply lacks the field) is stamped here with the
  // runtime's own function, so the phone can always settle the row without guessing.
  const answer = typeof body.outcome === 'string' ? body : stampRemoteOutcome(body);
  return {
    status: Number(result.status) || 502,
    payload: { ...answer, machine_name: owner.machineName, forwarded: true },
  };
}

/**
 * One-hop guard (lib/remote-machine-proxy.js:407-420): a request that already arrived from another
 * pool member carries X-CTM-Forwarded-By and is NEVER forwarded again — it runs on this machine's own
 * pipeline. Without this, two machines whose catalogs each name the OTHER as owner would bounce one
 * phone command between them (A→B→A). `deps.req` is the inbound HTTP request; no request ⇒ no hop.
 */
function _alreadyForwarded(deps) {
  const req = deps && deps.req;
  if (!req) return false;
  return require('./remote-machine-create').forwardedByOf(req) !== '';
}

/** Forward one authorized phone command to the session's owner.
 *
 * @param {object} message  the anchor-normalized envelope (id, type, version, created_at, body, …)
 * @returns {Promise<null | { status: number, payload: object }>}  null ⇒ the caller runs its own pipeline
 */
async function routePhoneMessage(message, deps = {}) {
  const envelope = message && typeof message === 'object' ? message : {};
  if (!PHONE_OWNER_ROUTED_TYPES.has(_string(envelope.type, 100))) return null;
  if (_alreadyForwarded(deps)) return null;
  const owner = ownerFor(sessionIdFromBody(envelope.body), deps);
  if (!owner) return null;
  if (owner.refusal) return { status: owner.refusal.status, payload: _refusalPayload(owner.refusal.body) };
  // Ride the phone's origin stamp inside `body` (bindTrustedEnvelope keeps only
  // id/type/version/created_at/body, and normalizeEnvelope drops every other top-level key).
  const originStamp = _phoneOriginStamp(deps, envelope);
  const forwarded = {
    id: envelope.id,
    type: envelope.type,
    version: envelope.version,
    created_at: envelope.created_at,
    body: originStamp && envelope.body && typeof envelope.body === 'object'
      ? { ...envelope.body, originStamp }
      : envelope.body,
  };
  return _forward(owner, {
    pathname: MESSAGES_PATHNAME,
    search: '',
    method: 'POST',
    payload: JSON.stringify({ message: forwarded }),
  }, deps);
}

/**
 * Forward a session-scoped submissions read to the same owner. No session id
 * (or a local/unknown one) ⇒ null and the anchor's own read runs.
 *
 * @returns {Promise<null | { status: number, payload: object }>}
 */
async function routeSubmissionsRead(url, deps = {}) {
  const params = url && url.searchParams;
  if (!params || typeof params.get !== 'function') return null;
  const sessionId = _string(params.get('session_id') || params.get('sessionId') || '', 200);
  if (!sessionId) return null;
  if (_alreadyForwarded(deps)) return null;
  const owner = ownerFor(sessionId, deps);
  if (!owner) return null;
  if (owner.refusal) return { status: owner.refusal.status, payload: _refusalPayload(owner.refusal.body) };
  return _forward(owner, {
    pathname: SUBMISSIONS_PATHNAME,
    // The phone's own query travels unchanged (limit / since_ms) — the box filters it by the peer
    // namespace it recorded the command in, so it can only ever answer with the rows this anchor sent.
    search: String(url.search == null ? '' : url.search),
    method: 'GET',
    // A stable purpose label, so the hub's forward log names THIS read.
    purpose: 'session-forward:remote-submissions',
  }, deps);
}

/**
 * Does this process know the id as a mirror (a box-owned session it lists but does not own)?
 * `getMirrorSessionMachine` is the one ownership resolver: it already returns null for a local id and
 * for an id no enabled machine claims, so a non-null answer is exactly "known mirror". Used by the
 * /api/remote/submissions route to answer an honest `owner_unknown` instead of falling through to a
 * hub-local read that holds no row for the box's command (a false "absent" → resend).
 *
 * @returns {boolean}
 */
function isKnownMirrorSession(sessionId, deps = {}) {
  const id = _string(sessionId, 200);
  if (!id) return false;
  const catalog = _catalog(deps);
  if (!catalog || typeof catalog.getMirrorSessionMachine !== 'function') return false;
  try {
    // A catalog fault is "not known here" — never a refusal — so the caller keeps its local read.
    return catalog.getMirrorSessionMachine(id, deps) != null;
  } catch {
    return false;
  }
}

module.exports = {
  ownerFor,
  isKnownMirrorSession,
  routePhoneMessage,
  routeSubmissionsRead,
};
