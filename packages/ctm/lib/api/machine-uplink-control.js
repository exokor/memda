'use strict';

// The owner's
// drop / relink control for a member's outbound pool uplink.
//
//   POST /api/machine-self/uplink
//     { action: 'drop', holdMs? }   close the member's live outbound pool links NOW (the uplink dial
//                                   loop AND every mesh peer dial loop) and hold re-dialling off for
//                                   holdMs (default 30 s, max 10 min)
//     { action: 'relink' }          end the hold at once; the next tick (or an immediate one) dials
//   -> 200 { ok: true, suspendedUntil: number|null, linked: boolean }
//
// WHY IT EXISTS. Cutting an ssh -L forward to test "cut the link, member relinks" left the link
// stayed live: the member dials the coordinator's LAN address directly, so booting out a forward changes
// nothing. This is the supported, local, reversible way to drop and relink a member's uplink — for a
// test or for an owner who wants to.
//
// OWNER-ONLY. The gate is the local loopback owner OR an owner principal (lib/auth-rate-limit.js
// `isOwnerPrincipal`) — the SAME shape lib/api/machine-pairing-requests.js `_requireOwner` uses. Any
// other caller is refused 403 `owner_only`. The route has NO explicit auth-rules row: like the other
// unruled post-wall routes, lib/auth-rules.js `classifyRule(null)` leaves it loopback-only, so the auth
// wall refuses a remote caller BEFORE the handler and this gate is the second, reviewer-visible layer.
// (An explicit row + auth-matrix.json entry would document that fallback; the census that wants them
// tests/auth-matrix-complete.test.js, is quarantined.)
//
// SAFE BY CONSTRUCTION. The action never touches a listener and never reaches the coordinator — it only
// stops the member's OWN outbound loops and holds their re-dial. `holdMs` is bounded in TWO places (here
// and inside lib/pool-uplink.js `suspend`), so no caller can wedge a member off the pool indefinitely.
// Idempotent: a second `drop` just moves the window, a `relink` with nothing suspended is a no-op.
//
// A route module of its own (not a handler in lib/api/machine-pool/parts/01-refuse-non.js) because that
// file sits on the 1,500-line cap; the route entry there is one line.
//
// LEAF-ish: lib/auth-rate-limit.js at load; lib/pool-uplink.js, lib/pool-uplink-boot.js and
// lib/peer-sign.js are required lazily, so a harness that injects `{ send, readJson, uplink, mesh }`
// loads none of them.

const { isOwnerPrincipal } = require('../auth-rate-limit');

const DEFAULT_HOLD_MS = 30_000;
const MAX_HOLD_MS = 600_000;

/** The fallback responder, used when the route entry does not pass the machine-pool `_send`. */
function _send(res, status, payload) {
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** The fallback JSON body reader (an unsigned harness); production passes the peer-control reader. */
function _readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}

/**
 * The owner-only gate — the same shape lib/api/machine-pairing-requests.js `_requireOwner` uses: a
 * request on this box's own loopback is the local owner, and an owner principal (a paired device, the
 * owner session, or an owner-enrolled peer machine) is admitted too. Returns true (and answers 403
 * `owner_only`) for anyone else.
 *
 * @returns {boolean} true when the caller may act
 */
function _requireOwner(req, res, send) {
  const auth = req && req.ctmAuth;
  const localOwner = !!(auth && auth.authenticated === true && auth.isLoopback === true && auth.source === 'loopback');
  if (!localOwner && !isOwnerPrincipal(auth)) {
    send(res, 403, { ok: false, code: 'owner_only', error: 'owner_only' });
    return false;
  }
  return true;
}

/** Bound one `holdMs` to `[0, MAX_HOLD_MS]`; a missing/unparsable value is the DEFAULT. */
function _clampHold(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_HOLD_MS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_HOLD_MS;
  return Math.max(0, Math.min(value, MAX_HOLD_MS));
}

/** The uplink module — the process singleton unless a test injects one. */
function _uplink(deps) {
  return deps.uplink || require('../pool-uplink');
}

/** The shipped link mesh for this process (or the injected one), or null when there is none. */
function _mesh(deps) {
  if (deps.mesh !== undefined) return deps.mesh;
  try {
    return require('../pool-uplink-boot').currentPoolLinkMesh();
  } catch {
    return null; // expected: no boot wiring in a bare harness — the uplink alone is the whole drop
  }
}

/** A status read that never throws. */
function _statusOf(uplink) {
  try {
    return uplink.status() || null;
  } catch {
    return null; // expected: an unreadable uplink is no status, never a throw on the control path
  }
}

/** Does the uplink hold a live coordinator link right now (the dialer's own `connected` row)? */
function _linked(status) {
  const rows = status && Array.isArray(status.dialer) ? status.dialer : [];
  return rows.some((row) => row && row.state === 'connected');
}

/** Is there an uplink to control? A box whose plan names no coordinator is not a member. */
function _hasUplink(status) {
  return !!(status && status.armed === true && status.hasCoordinator === true);
}

/**
 * `POST /api/machine-self/uplink`. See the module header for the contract.
 *
 * @param {object} req
 * @param {object} res
 * @param {object} [deps]  `{ send, readJson, uplink, mesh }` — production passes `send`/`readJson` from
 *                         the machine-pool part; a test injects any of the four.
 */
async function handleUplinkPost(req, res, deps = {}) {
  const send = typeof deps.send === 'function' ? deps.send : _send;
  if (!_requireOwner(req, res, send)) return undefined;
  const readJson = typeof deps.readJson === 'function' ? deps.readJson : _readJson;
  let body = null;
  try {
    body = await readJson(req);
  } catch (error) {
    const failure = require('../peer-sign').peerBodyReadFailure(error);
    return send(res, failure.status, { ok: false, code: failure.error, error: failure.error });
  }
  const action = String((body && body.action) || '').trim();
  if (action !== 'drop' && action !== 'relink' && action !== 'only') {
    return send(res, 400, { ok: false, code: 'bad_action', error: 'bad_action' });
  }
  const uplink = _uplink(deps);
  if (!_hasUplink(_statusOf(uplink))) {
    return send(res, 409, { ok: false, code: 'no_uplink', error: 'no_uplink' });
  }
  if (action === 'only') {
    // Diagnostic (live mode-2 test): dial ONLY these candidate kinds (e.g. ["relay","alias"] skips the LAN
    // address); an empty or missing list clears the filter. In memory: a restart clears it too.
    let onlyKinds = null;
    try {
      onlyKinds = uplink.setOnlyKinds(body && body.kinds);
    } catch {
      // expected: a filter fault is reported by the status read below, never a throw on the route
    }
    const view = _statusOf(uplink);
    return send(res, 200, { ok: true, onlyKinds, linked: _linked(view) });
  }
  const mesh = _mesh(deps);
  if (action === 'drop') {
    const holdMs = _clampHold(body && body.holdMs);
    try {
      uplink.suspend(holdMs);
    } catch {
      // expected: a suspend fault is reported by the status read below, never a throw on the route
    }
    if (mesh && typeof mesh.suspend === 'function') {
      try {
        mesh.suspend(holdMs);
      } catch { /* expected: a mesh fault never blocks the uplink drop */ }
    }
  } else {
    try {
      uplink.resume();
    } catch {
      // expected: a resume fault is reported by the status read below, never a throw on the route
    }
    if (mesh && typeof mesh.resume === 'function') {
      try {
        mesh.resume();
      } catch { /* expected: a mesh fault never blocks the uplink relink */ }
    }
  }
  const after = _statusOf(uplink);
  const suspendedUntil = after && after.suspended === true && Number(after.suspendedUntil) > 0
    ? Number(after.suspendedUntil)
    : null;
  return send(res, 200, { ok: true, suspendedUntil, linked: _linked(after) });
}

module.exports = {
  handleUplinkPost,
  DEFAULT_HOLD_MS,
  MAX_HOLD_MS,
  _requireOwner,
  _clampHold,
};
