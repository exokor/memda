'use strict';

// The
// pool-config routes.
//
//   GET /api/pool/config  (owner read + peerControl read)  -> 200 { instanceId, isHub, registers }
//   PUT /api/pool/config  (peerControl, hub -> member)     -> 200 { applied: [key], refused: [{ key, code }] }
//                                                          |  400 { ok:false, code:'invalid_body' }
//                                                          |  413 { ok:false, code:'body_too_large' }
//
// A NON-PARTICIPANT instance answers BOTH verbs with 409 { ok:false, code:'pool_dev_instance' }.
//
// Unlike the lib/api/*.js extraction slices, this is NEW
// surface: the handler bodies live here, so there is no legacy handleApi branch to delete and
// tests-integration/api-router-parity.test.js's no-dual-dispatch rule is satisfied by construction.
// Auth is NOT evaluated here: lib/auth-rules carries the rows (read/false/never and respond/true/remote,
// both `peerControl: true`), and a route with no rule is 403 `auth_rule_missing` by design, so the rows
// and this registration land together.
//
// ONE HOP: the PUT applies each incoming register locally (lib/pool-config.js applyIncoming) and
// NEVER fans out. Only the hub's own sweep dials.
//
// The pool instance is INJECTED, not built here: server/init/09.js creates it (it holds the db, the
// machine catalog, the adapters and the forward helper) and hands it to `configure`.

const { registerApiRoutes } = require('../api-router');
const { machineRouted } = require('../remote-machine-proxy');
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');

// The two override handlers run a store write on the MAIN thread, whose CTM write lock is a 0 ms
// fail-fast (db/parts/03-write-lock.js `CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS` default). When the db-owner
// worker holds the core.db write lock for one of its own steps (a checkpoint `pragma`, routine under
// load), that write is refused BEFORE it runs — `setOverride`/`clearOverride` surface the raw
// SQLITE_WRITE_LOCK_BUSY, which `_sendOverrideError` can only read as 503 `override_apply_failed`. The
// owner's PUT/DELETE then fails for a lock that is about to be free. Both operations are replay-safe
// (a lock-acquisition failure precedes the write, and setting an override to a value / clearing it are
// idempotent), so retry the transient refusal, exactly as lib/api/session-groups.js does; whatever
// still fails after the retries falls through to `_sendOverrideError` unchanged.
const OVERRIDE_WRITE_RETRY = Object.freeze({ retries: 4, backoffMs: 50 });

// Generous for up to 16 register rows plus headroom, and small enough that a peer cannot stream an
// unbounded body into memory (64 KiB).
const MAX_BODY_BYTES = 64 * 1024;

// The per-machine OVERRIDE route. The path parameter is the pool key itself, which
// contains dots (`memda.model_default.chat`) — captured raw here and decoded with decodeURIComponent.
const OVERRIDE_RE = /^\/api\/pool\/config\/([^/]+)\/override$/;

// The PROXIED_ROUTES keys these two handlers are machine-routed under. The templated `:key`
// spelling is the one lib/remote-machine-proxy.js lists, and `machineRouted` compares it verbatim.
const OVERRIDE_PUT_ROUTE = 'PUT /api/pool/config/:key/override';
const OVERRIDE_DELETE_ROUTE = 'DELETE /api/pool/config/:key/override';

const { sendPoolConfigSnapshot } = require('../pool-config-snapshot-response');

let _deps = null;

function configure({ pool = null, readJsonRequestBody = null, sendJsonResponse = null } = {}) {
  _deps = { pool, readJsonRequestBody, sendJsonResponse };
  return _deps.pool;
}

// The configured pool object (null before configure) — for the wiring and for tests.
function pool() {
  return _deps ? _deps.pool : null;
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return undefined;
}

function _snapshot() {
  const instance = pool();
  if (!instance || typeof instance.snapshot !== 'function') return null;
  try {
    return instance.snapshot();
  } catch {
    return null; // expected: an unreadable store answers "no registers yet", never a thrown handler
  }
}

// A NON-PARTICIPANT instance
// (a CTM dev instance built from a primary snapshot) never serves or accepts pool registers — both
// verbs answer 409 `pool_dev_instance`. `=== false` (never a bare falsy test) so an object that does
// not carry the field is treated as a participant, never silently refused. The hub's existing failed
// read then records `error:http_409` and adopts nothing (lib/pool-config.js _sweepMember).
function _isNonParticipant(instance) {
  return Boolean(instance) && instance.participant === false;
}

async function handleGet(req, res) {
  const instance = pool();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  const snap = _snapshot();
  if (!snap) {
    // Reachable only before boot wiring completes; the owner refreshes and gets the real snapshot.
    return _send(res, 200, { instanceId: null, isHub: false, registers: [] });
  }
  // Low-connectivity: a strong ETag
  // (sha256 of the body, 16 hex) and a bodiless 304 for a caller that already holds these exact bytes —
  // the hub's 15 s member sweep (lib/pool-config.js) asks with If-None-Match. The tag is
  // computed over the body minus `members[].readAt` (lib/pool-config-snapshot-response.js).
  return sendPoolConfigSnapshot(req, res, snap);
}

async function handlePut(req, res) {
  const instance = pool();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  if (!instance || typeof instance.applyIncoming !== 'function') {
    // Reachable only before boot wiring completes; the hub treats it as unservable and retries.
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  let body = null;
  try {
    body = await _deps.readJsonRequestBody(req, { limitBytes: MAX_BODY_BYTES });
  } catch (error) {
    if (String(error && error.message) === 'request_body_too_large') {
      return _send(res, 413, { ok: false, code: 'body_too_large' });
    }
    return _send(res, 400, { ok: false, code: 'invalid_body' }); // expected: unparseable JSON is a client error
  }
  const registers = body && Array.isArray(body.registers) ? body.registers : null;
  if (!registers) return _send(res, 400, { ok: false, code: 'invalid_body' });
  const result = await instance.applyIncoming(registers);
  return _send(res, 200, result);
}

// The two failure codes `setOverride`/`clearOverride` throw, mapped to their HTTP status.
// Anything else is an unexpected store failure and reads as 503 `override_apply_failed`.
function _sendOverrideError(res, error) {
  const code = error && error.code;
  if (code === 'unknown_key') return _send(res, 404, { ok: false, code: 'unknown_key' });
  if (code === 'override_refused') {
    return _send(res, 422, { ok: false, code: 'override_refused', upstream_code: error.upstreamCode });
  }
  return _send(res, 503, { ok: false, code: 'override_apply_failed' });
}

function _overrideKey(params) {
  return decodeURIComponent(String((params && params['1']) || ''));
}

// PUT /api/pool/config/:key/override  body { value }  -> 200 Register
async function handleOverridePut(req, res, url, params) {
  const instance = pool();
  if (!instance || typeof instance.setOverride !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  let body = null;
  try {
    body = await _deps.readJsonRequestBody(req, { limitBytes: MAX_BODY_BYTES });
  } catch (error) {
    if (String(error && error.message) === 'request_body_too_large') {
      return _send(res, 413, { ok: false, code: 'body_too_large' });
    }
    return _send(res, 400, { ok: false, code: 'invalid_body' }); // expected: unparseable JSON is a client error
  }
  // `value: null` is a real body (clear the role); a body with no OWN `value` is malformed.
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'value')) {
    return _send(res, 400, { ok: false, code: 'invalid_body' });
  }
  try {
    const register = await retryOnWriteLockBusy(
      () => instance.setOverride(_overrideKey(params), body.value),
      OVERRIDE_WRITE_RETRY,
    );
    return _send(res, 200, register);
  } catch (error) {
    return _sendOverrideError(res, error);
  }
}

// DELETE /api/pool/config/:key/override  -> 200 Register
async function handleOverrideDelete(req, res, url, params) {
  const instance = pool();
  if (!instance || typeof instance.clearOverride !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_config_unavailable' });
  }
  try {
    const register = await retryOnWriteLockBusy(
      () => instance.clearOverride(_overrideKey(params)),
      OVERRIDE_WRITE_RETRY,
    );
    return _send(res, 200, register);
  } catch (error) {
    return _sendOverrideError(res, error);
  }
}

function register() {
  registerApiRoutes('pool-config', [
    { method: 'GET', path: '/api/pool/config', handler: (req, res) => handleGet(req, res) },
    { method: 'PUT', path: '/api/pool/config', handler: (req, res) => handlePut(req, res) },
    // The OVERRIDE pair is MACHINE-routed — the hub page sets a member's override
    // with `?machine=<instanceId>` and the request is forwarded to that member over the peer-bearer
    // leg (lib/remote-machine-proxy.js PROXIED_ROUTES spells these exact keys). A request naming no
    // machine, or naming this instance, runs the local handler byte for byte, which is why each
    // wrapper still passes the router's `params` through (the key is a regex capture).
    {
      method: 'PUT',
      regex: OVERRIDE_RE,
      handler: machineRouted(OVERRIDE_PUT_ROUTE, (req, res, url, params) => handleOverridePut(req, res, url, params)),
    },
    {
      method: 'DELETE',
      regex: OVERRIDE_RE,
      handler: machineRouted(OVERRIDE_DELETE_ROUTE, (req, res, url, params) => handleOverrideDelete(req, res, url, params)),
    },
  ]);
}

module.exports = { configure, register, pool, handleGet, handlePut, handleOverridePut, handleOverrideDelete };
