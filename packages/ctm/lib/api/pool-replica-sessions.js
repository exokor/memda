'use strict';

// The coordinator's
// SESSION PAGE read over a box-DB replica.
//
//   GET /api/pool/replica-sessions/:box_uuid/:session_id?offset=&limit=
//     -> { ok, found, session_id, box_uuid, box_name, as_of_ms, as_of, offset, limit, total, count,
//          items, messages, sessions, searched }
//
// TWO FORMS, ONE REGEX. The explicit-box form names the box. The ID-ONLY form — chosen over a
// `?session_id=` query form because the path regex is then unchanged, so the auth row and the
// registration line stay byte-for-byte what they were — writes the `_` sentinel for the box:
//
//   GET /api/pool/replica-sessions/_/:session_id?offset=&limit=
//
// and the box is resolved from the replicas by session id (`findReplicaSession`), because the
// coordinator-side caller of `memda_get_session` does not know which box ran the session. An unknown
// session is a clean `found:false` page, like every other miss here.
//
// WHAT IT IS. The agent's `memda_get_session` fallback: a session that is not on this machine and not
// on the hub is read from the coordinator's read-only replica of the box it ran on, so an OFFLINE box
// is still readable. The heavy SQLite read runs on the worker (lib/box-replica-sessions.js
// `readLiveReplicaSessionPage`); this module is the thin route.
//
// OWNER/MACHINE READ, like `/api/pool/status`: a peer-control principal is refused 403 `owner_only`
// by the SAME helper (`_refuseNonOwner`, lib/api/machine-pool/parts/01-refuse-non.js) — the refusal is
// here rather than in the rule, the reviewer-visible pattern the status row uses.
//
// THE FLAG. `MEMDA_BOX_DB_REPLICA !== '0'` (read through lib/env-flags.js via lib/box-identity.js, the
// same parser every reader uses). With the flag off the route answers 404
// `box_replica_disabled`, i.e. as if it were never registered.
//
// NOT REGISTERED HERE. server/init/13.js sits on the 1,500-line cap, so the registration line is
// folded onto its `S.hubBridge = require('../../lib/hub-bridge')` line (reported, not written here).
// The auth row likewise folds onto lib/auth-rules/init/02.js. A brand-new route has no legacy
// handleApi branch, so tests-integration/api-router-parity.test.js has nothing to delete.
//
// The deps are resolved at CALL time (never at registration), so the module is safe UNCONFIGURED; a
// test injects `{ page, refuseNonOwner, replicaEnabled }` and loads neither the worker nor the pool graph.
//
// THE CORE-HANDLE GETTER IS INJECTED ONCE. `register({ getDb })` installs it into
// lib/box-replica-sessions.js (`setCoreDbGetter`), so BOTH this route's page read and the FLEET leg
// (lib/fleet-session-lists.js) see the same handle without either module requiring the db module —
// that import edge pulls db.js's whole forward closure into every test that loads a replica reader
// and counts against the test-reach hub ratchet (`tools/test-reach-lint.js`).

const { registerApiRoutes } = require('../api-router');

const ROUTE_RE = /^\/api\/pool\/replica-sessions\/([^/]+)\/([^/]+)$/;

let configured = null;

function defaults() {
  return {
    page: (args) => require('../box-replica-sessions').readLiveReplicaSessionPage(args),
    refuseNonOwner: (req, res) => require('./machine-pool/parts/01-refuse-non')._refuseNonOwner(req, res),
    replicaEnabled: () => require('../box-identity').boxDbReplicaEnabled(),
  };
}

function configure(overrides = {}) { configured = { ...defaults(), ...overrides }; }
function dependencies() { return configured || (configured = defaults()); }

function send(res, status, payload) {
  if (res && typeof res.setHeader === 'function' && res.headersSent !== true) {
    try {
      res.setHeader('Cache-Control', 'no-store');
    } catch {
      /* expected: a non-Node response double has no header bag — the payload is unaffected */
    }
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function _param(params, index, name) {
  if (!params) return '';
  const raw = params[index] !== undefined ? params[index] : params[name];
  try {
    return decodeURIComponent(String(raw == null ? '' : raw)).trim();
  } catch {
    return String(raw == null ? '' : raw).trim(); // expected: a malformed escape is read literally
  }
}

async function handler(req, res, url, params) {
  const d = dependencies();
  if (d.refuseNonOwner(req, res)) return undefined;
  const enabled = typeof d.replicaEnabled === 'function' ? d.replicaEnabled() : d.replicaEnabled !== false;
  if (!enabled) return send(res, 404, { ok: false, code: 'box_replica_disabled', error: 'box_replica_disabled' });
  const boxSegment = _param(params, 1, 'box_uuid');
  const sessionId = _param(params, 2, 'session_id');
  if (!boxSegment || !sessionId) return send(res, 400, { ok: false, code: 'missing_params', error: 'missing_params' });
  // `_` is the ID-ONLY sentinel: the caller does not know the box, so the lib resolves it from the
  // replicas by session id (`findReplicaSession`) — an unknown session is a clean `found:false` page.
  const boxUuid = boxSegment === '_' ? '' : boxSegment;
  const query = url && url.searchParams ? url.searchParams : new URLSearchParams();
  let page;
  try {
    page = await d.page({
      boxUuid, sessionId, offset: query.get('offset'), limit: query.get('limit'),
    });
  } catch {
    return send(res, 500, { ok: false, code: 'replica_read_failed', error: 'replica_read_failed' });
  }
  return send(res, 200, page && typeof page === 'object' ? page : { ok: true, found: false, items: [], messages: [] });
}

function register(opts = {}) {
  // Install the shared getter (also read by the fleet replica leg) — idempotent, and read at call
  // time, so a `register()` that runs after the first handler call still takes effect.
  require('../box-replica-sessions').setCoreDbGetter(typeof opts.getDb === 'function' ? opts.getDb : null);
  registerApiRoutes('pool-replica-sessions', [
    { phase: 'api', method: 'GET', regex: ROUTE_RE, handler },
  ]);
}

module.exports = { configure, register, handler, ROUTE_RE };
