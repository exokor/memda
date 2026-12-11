'use strict';

// The phone-access orchestrator's three
// routes, registered through lib/api-router.js like every other lib/api/*.js cluster.
//
//   GET  /api/phone-access/plan          -> the plan (anchor, machines, pendingRequests)
//   POST /api/phone-access/approve       -> 200 {ok, results} | 400 | 404 | 409
//   POST /api/phone-access/reject        -> 200 {ok} | 400 | 404
//   GET  /api/phone-access/anchor-facts  -> {instanceId, name, publicUrls, pairable}
//
// AUTH: lib/auth-rules.js carries the four rows — admin, loopbackOnly, step-up 'never'. They are
// deliberately NOT peerControl: a phone, a relay, a reach principal or the shared pool bearer must
// never be able to trigger an approval, and the owner's own loopback (or the SSH forward that
// is loopback on the target) is the only place this surface exists.
//
// The module is written to be self-wiring: everything it needs is resolved LAZILY on the request
// path (`_resolve()`), so it can be loaded at boot without a configure() call from server.js —
// server.js is frozen for this change. Tests inject stubs through configure().

const { registerApiRoutes } = require('../api-router');
// This machine's name comes from the ONE
// policy (machine-self), never `os.hostname()`.
const { machineOwnerName, THIS } = require('../machine-owner-label');
const phoneAccess = require('../phone-access');
// The plan's `attention` decision. A
// PURE leaf (requires only lib/owner-route.js, which requires nothing), so this adds no load-order edge.
const { attentionFor } = require('../phone-access-attention');

const MAX_BODY_BYTES = 64 * 1024;

let _deps = null;
let _registered = false;

/** Tests only: replace the lazily-resolved real deps with stubs. */
function configure(deps = {}) {
  _deps = deps && typeof deps === 'object' ? { ...deps } : {};
}

/**
 * The real deps, resolved lazily (each require is cached by Node after the first read):
 *   listMachines  lib/machine-registry.js — the same registry lib/api/machines.js renders, read
 *                 through the same db module the `machines` cluster is configured with
 *                 (`require('../../db')`; the lib/api/reach.js precedent);
 *   selfIdentity  lib/instance-identity-access.js — the ONE identity accessor (the same module
 *                 lib/api/machine-pool.js:98 reads its own id from);
 *   selfPort      lib/server-config.js's PORT (CTM_PORT), the port this process itself listens on.
 */
function _resolve() {
  const configured = _deps || {};
  return {
    listMachines: configured.listMachines || (() => {
      // eslint-disable-next-line global-require
      const registry = require('../machine-registry');
      // The server's own db module (packages/ctm/db.js), which owns `listMachineRows` — the
      // one handle lib/machine-registry.js needs. Exactly lib/api/reach.js's precedent
      // (`_peerDialUrls`, "the production boot passes no deps here"): server.js is frozen for this
      // change, so this cluster resolves the same handle the `machines` cluster is configured with.
      // eslint-disable-next-line global-require
      const db = require('../../db');
      return registry.listMachines({ db });
    }),
    selfIdentity: configured.selfIdentity || (() => {
      // eslint-disable-next-line global-require
      const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
      const instanceId = (identity && identity.instanceId) || '';
      // The phone sees this machine's machine-self label, never `os.hostname()`.
      return { instanceId, displayName: machineOwnerName(instanceId, { fallback: THIS }) };
    }),
    selfPort: configured.selfPort || (() => {
      // eslint-disable-next-line global-require
      return require('../server-config').PORT;
    }),
    httpRequest: configured.httpRequest || null,
    now: configured.now || (() => Date.now()),
    logger: configured.logger || console,
    publicUrls: configured.publicUrls || (() => {
      // eslint-disable-next-line global-require
      return require('../public-urls').publicUrls();
    }),
    // The relay's probe lives in the relay plugin; core asks every registered probe and
    // keeps only whether one is pairable (the one field this route reads).
    probeMemdaHealth: configured.probeMemdaHealth || (async () => {
      // eslint-disable-next-line global-require
      return { pairable: await require('../connection-health').registeredProbePairable() };
    }),
    // The DEGRADED-READ seam. A
    // `phone-pairing` frame the holder pushed (lib/phone-pairing-hub.js, fed by
    // lib/remote-machine-link-sinks.js) is consulted BEFORE the pull budget, so a member with a fresh
    // push is answered without a `peerCall`. The store is a process singleton, resolved lazily.
    freshAnswer: configured.freshAnswer || ((instanceId) => {
      // eslint-disable-next-line global-require
      return require('../phone-pairing-hub').getPairingHubStore().freshAnswer(instanceId);
    }),
    // The hub's OWN owner-presence view. Read lazily (never forces the presence runtime's
    // module graph at load) and returned as a THUNK so a runtime that is not wired — or a `view()` that
    // throws — fails toward alerting inside lib/phone-access-attention.js. `null` means presence
    // is off (CTM_OWNER_PRESENCE=0) or unwired: attentionFor then returns today's alert-everywhere answer.
    presenceView: configured.presenceView || (() => {
      // eslint-disable-next-line global-require
      const runtime = require('../owner-presence-runtime');
      return runtime.enabled() ? runtime.view() : null;
    }),
  };
}

function _send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

function _readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(null); // expected: a malformed body is the caller's 400
      }
    });
    req.on('error', () => resolve(null));
  });
}

/** The `GET /api/phone-access/plan` route. */
async function handlePlan(req, res) {
  void req;
  const deps = _resolve();
  phoneAccess.configure(deps);
  try {
    const plan = await phoneAccess.buildPlan();
    // Decide HERE whether this hub alerts for a newly seen request. The token carries no
    // request state — the client raises the toast, once per request, only when raise is not false. The
    // presence view the client never sees is the hub's own (the plan is computed on the hub). A
    // throwing presence read is caught inside attentionFor and raises.
    plan.attention = attentionFor({
      presenceView: deps.presenceView,
      selfInstanceId: (deps.selfIdentity() || {}).instanceId,
    });
    return _send(res, 200, plan);
  } catch (error) {
    deps.logger.warn(`[phone-access] plan failed: ${(error && error.message) || error}`);
    return _send(res, 500, { ok: false, code: 'plan_failed' });
  }
}

/** The `POST /api/phone-access/approve` route. */
async function handleApprove(req, res) {
  const deps = _resolve();
  phoneAccess.configure(deps);
  const body = await _readJsonBody(req);
  if (!body || typeof body !== 'object') return _send(res, 400, { ok: false, code: 'invalid_json' });
  try {
    const outcome = await phoneAccess.approve({
      requestId: body.requestId,
      instanceId: body.instanceId,
      include: body.include,
      scope: body.scope,
    });
    if (outcome.ok) return _send(res, 200, { ok: true, results: outcome.results });
    return _send(res, outcome.status || 400, { ok: false, code: outcome.code });
  } catch (error) {
    deps.logger.warn(`[phone-access] approve failed: ${(error && error.message) || error}`);
    return _send(res, 500, { ok: false, code: 'approve_failed' });
  }
}

/** The `POST /api/phone-access/reject` route — the box's own /reject, over its forward channel. */
async function handleReject(req, res) {
  const deps = _resolve();
  phoneAccess.configure(deps);
  const body = await _readJsonBody(req);
  if (!body || typeof body !== 'object') return _send(res, 400, { ok: false, code: 'invalid_json' });
  try {
    const outcome = await phoneAccess.reject({
      requestId: body.requestId,
      instanceId: body.instanceId,
    });
    if (outcome.ok) return _send(res, 200, { ok: true });
    return _send(res, outcome.status || 400, { ok: false, code: outcome.code });
  } catch (error) {
    deps.logger.warn(`[phone-access] reject failed: ${(error && error.message) || error}`);
    return _send(res, 500, { ok: false, code: 'reject_failed' });
  }
}

/**
 * The `GET /api/phone-access/anchor-facts` route — every machine answers this one.
 *
 * The computation is NOT written here any more. It is `phoneAccess.selfAnchorFacts()`, the
 * one function the `phone_access.pending` op also answers with, so a machine's advertised facts cannot
 * drift between the loopback route a dashboard reads and the signed peer call another dashboard reads.
 */
async function handleAnchorFacts(req, res) {
  void req;
  const deps = _resolve();
  phoneAccess.configure(deps);
  return _send(res, 200, await phoneAccess.selfAnchorFacts(deps));
}

function register() {
  if (_registered) return; // idempotent: the boot load and a test both call this
  _registered = true;
  registerApiRoutes('phone-access', [
    { method: 'GET', path: '/api/phone-access/plan', handler: (req, res) => handlePlan(req, res) },
    { method: 'POST', path: '/api/phone-access/approve', handler: (req, res) => handleApprove(req, res) },
    { method: 'POST', path: '/api/phone-access/reject', handler: (req, res) => handleReject(req, res) },
    { method: 'GET', path: '/api/phone-access/anchor-facts', handler: (req, res) => handleAnchorFacts(req, res) },
  ]);
}

module.exports = { configure, register, handlePlan, handleApprove, handleReject, handleAnchorFacts };
