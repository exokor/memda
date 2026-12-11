'use strict';

// The TWO hub-LOCAL grant-queue routes.
//
//   POST /api/programs/grants/:gid/queue?session=<EM>   body {verb, fingerprint, expires_at, pending_until}
//   POST /api/programs/grants/:gid/queue?session=<EM>   body {cancel:true}
//   GET  /api/programs/grants/queued?session=<EM>
//
// They are served on the HUB and are deliberately NOT in FORWARDED_SESSION_ROUTES: a machine that is
// down cannot answer, so the queue must live where the owner's browser is. The whole rule set (owner
// gate, machine resolution, queue-vs-machine_live, backoff, delivery) lives in the leaf
// `lib/grant-decision-queue.js`; this file is only the wire.
//
// The "owner-gated with ownerAuthOf like
// the pending route" rule: `ownerAuthOf` branch (e) admits the hub browser by its `ctm_owner_device`
// COOKIE, but the row it names is resolved ASYNCHRONOUSLY (`lib/desktop-owner-priming.js`) before the
// SYNC gate runs. A forwarded owner row gets that pre-step for free (`lib/remote-session-forward.js`
// `_serveLocal`); these two rows are served DIRECTLY on the hub and never forwarded, so they must run
// the SAME off-thread primer themselves — exactly as the `/api/owner-questions` row does in
// `init/01.js`. The primer only ATTACHES `req.ctmOwnerDevice`; the sync gate still decides, so a
// request with no credential is refused exactly as before.
//
// ZERO HEAVY REQUIRES (test-reach-lint hubFilesOver25Pct). This leaf is `require`d by
// `lib/api/programs/init/01.js`, so every module it pulled in — eagerly or lazily — was an import edge
// into the programs family, and the reach ratchet counts a literal `require()` at ANY depth
// (tools/test-impact-graph.js). Everything this file needs at runtime (ownerAuthOf,
// ownerSessionRequired, primeOwnerDeviceRow, coreHandle, activeQueue, writeJson) is INJECTED at boot
// through `setGrantQueueRouteDeps` (server/init/03.js, which requires the real modules), and tests
// inject fakes. The only require left is the family's own shared state object, which requires nothing.
//
// A MISSING DEP FAILS CLOSED: no owner gate → 403 `owner_session_required`; no queue → 503
// `store_unavailable`; no primer → the row is served unprimed and the sync gate then refuses exactly as
// it did before priming existed. Nothing here can widen a route.

const S = require('./state');

// lib/program/owner-auth.js:53 — the SAME code the shared gate names. The injected value wins; this
// literal only keeps the 403 body byte-identical if a boot forgets to wire the gate.
const OWNER_SESSION_REQUIRED_FALLBACK = 'owner_session_required';

/**
 * The boot-published deps for the two hub-LOCAL rows. A module holder, not `S._deps`, because
 * `lib/api/programs`'s `configure()` REBUILDS `S._deps` wholesale in a LATER server/init file (see
 * server/init/03.js's own note), so a field written at build time would be dropped — the same reason
 * `lib/grant-decision-queue.js` keeps its own `setActiveQueue` holder.
 */
let _routeDeps = null;

/** Publish the hub-local route deps (`null` clears them; a partial object keeps the gaps closed). */
function setGrantQueueRouteDeps(deps) {
  _routeDeps = deps && typeof deps === 'object' ? deps : null;
  return _routeDeps;
}

/** The injected deps. Every reader below treats a missing field as fail-closed. */
function _rd() {
  return _routeDeps || {};
}

/** The one responder. `S._deps.sendJsonResponse` (the family's own seam) wins, then the boot's. */
function _respond(res, status, payload) {
  const deps = S._deps || {};
  if (typeof deps.sendJsonResponse === 'function') return deps.sendJsonResponse(res, status, payload);
  const writeJson = _rd().writeJson;
  if (typeof writeJson === 'function') return writeJson(res, status, payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  return res.end(JSON.stringify(payload));
}

/** The `code` a refusal names; the injected literal wins, the shared default keeps the body identical. */
function _ownerSessionRequired() {
  const code = _rd().ownerSessionRequired;
  return typeof code === 'string' && code ? code : OWNER_SESSION_REQUIRED_FALLBACK;
}

/**
 * The off-thread desktop-credential pre-step these two hub-LOCAL rows must run before the sync
 * `ownerAuthOf` gate (see the header). It NEVER decides and never throws: `primeOwnerDeviceRow` already
 * reports a guard refusal / programmer error, and the gate then refuses exactly as it did before
 * priming existed, so a resolver fault can never break — or widen — the route. An UNWIRED primer is a
 * no-op: the sync gate below still decides.
 */
async function _primeOwnerDevice(req) {
  const rd = _rd();
  if (typeof rd.primeOwnerDeviceRow !== 'function') return;
  try {
    const deps = S._deps || {};
    await rd.primeOwnerDeviceRow(req, {
      db: typeof rd.coreHandle === 'function' ? rd.coreHandle(deps.dbModule) : null,
      dbModule: deps.dbModule,
    });
  } catch (error) {
    /* REPORT: the primer recorded the fault; the sync gate below refuses as it did before priming */
    void error;
  }
}

/** The owner gate these hub-local rows share with the pending/card/decide rows. */
function _ownerOk(req) {
  const gate = _rd().ownerAuthOf;
  // Fail closed: an unwired gate refuses the row rather than serving a stranger.
  if (typeof gate !== 'function') return false;
  try {
    return gate(req).ok === true;
  } catch {
    /* expected: an unreadable owner context refuses the route rather than serving a stranger */
    return false;
  }
}

/**
 * The process's grant-decision queue. The programs `S._deps` field is the caller/test seam (a
 * caller that injects one through `configure()`); otherwise the boot's `activeQueue` reader — its own
 * module holder, published by `server/init/03.js` — is asked. An unwired holder is `null`, and both
 * routes then answer 503 `store_unavailable`.
 */
function _queue() {
  const deps = S._deps || {};
  if (deps.grantDecisionQueue && typeof deps.grantDecisionQueue.queue === 'function') return deps.grantDecisionQueue;
  const holder = _rd().activeQueue;
  const queue = typeof holder === 'function' ? holder() : null;
  return queue && typeof queue.queue === 'function' ? queue : null;
}

/** The owner's body, read through the same seam the other program POST doors use. */
async function _readBody(req) {
  const deps = S._deps || {};
  if (typeof deps.readJsonRequestBody !== 'function') return {};
  try {
    const data = await deps.readJsonRequestBody(req);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    /* expected: an unreadable body is treated as empty — the queue answers its own 400 */
    return {};
  }
}

/** Queue or cancel one owner decision for a machine that is down. */
async function handlePostGrantQueue(req, res, url, grantId) {
  const queue = _queue();
  if (!queue) return _respond(res, 503, { ok: false, code: 'store_unavailable' });
  await _primeOwnerDevice(req);
  const data = await _readBody(req);
  const session = String((url && url.searchParams && url.searchParams.get('session')) || '').trim();
  const result = data.cancel === true
    ? queue.cancel(req, { gid: grantId, session })
    : queue.queue(req, {
      gid: grantId, verb: data.verb, session, fingerprint: data.fingerprint,
      expires_at: data.expires_at, pending_until: data.pending_until,
    });
  return _respond(res, result.status, result.payload);
}

/** What this EM session has queued/settled on this hub, with its owning machine's health. */
async function handleGetGrantQueue(req, res, url) {
  const queue = _queue();
  if (!queue) return _respond(res, 503, { ok: false, code: 'store_unavailable' });
  // The queued read is owner-gated "like the pending route" — the primer first, then the sync gate.
  await _primeOwnerDevice(req);
  if (!_ownerOk(req)) return _respond(res, 403, { ok: false, code: _ownerSessionRequired() });
  const session = String((url && url.searchParams && url.searchParams.get('session')) || '').trim();
  const view = queue.view(session, { req });
  return _respond(res, 200, { ok: true, ...view });
}

module.exports = { handlePostGrantQueue, handleGetGrantQueue, setGrantQueueRouteDeps };
