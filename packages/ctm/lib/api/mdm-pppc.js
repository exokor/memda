'use strict';

// The "profile for your IT
// admin" download — the ONE route that hands a human the raw `.mobileconfig` the coordinator would
// otherwise push to NanoMDM itself.
//
//   GET /api/mdm/pppc/profile?machine=<id>&fingerprint=<fp>
//     200  Content-Type: application/x-apple-aspen-config
//          Content-Disposition: attachment; filename="memda-privacy-<slug>.mobileconfig"
// body = the builder's XML
//     409  { error: 'identity_unstable' | 'identity_invalid' | 'no_grantable_rows' }  (the builder's own error)
//     404  { error: 'ask_not_found' }  when no permission ask matches that machine + fingerprint
//
// IT WORKS WITH NO MDM CONFIG: it reads only the hub's merged owner-ask view and the
// builder — no NanoMDM URL, no API key, no state file. The download IS the manual fallback for a team
// whose IT admin runs their own MDM.
//
// AUTH: an OWNER route, deliberately NOT loopbackOnly — the hub UI downloads it from a
// browser that may be on another machine, so loopback would break the one flow it exists for. The auth
// RULE row (lib/auth-rules/init/02.js) only names the transport class; the handler enforces the owner
// gate itself through `ownerAuthOf` (the ONE owner predicate), the same shape the owner-ask decide
// route uses. A non-owner (a peer bearer, a phone, an unauthenticated caller) gets 403 owner_required.
//
// Same configure()/register() shape as every lib/api/*.js leaf; register() is IDEMPOTENT because the
// router throws on a duplicate exact registration and tools/generate-route-golden.js calls register()
// on every module.

const { registerApiRoutes } = require('../api-router');
const { ownerAuthOf } = require('../program/owner-auth');
const { buildPppcProfile, machineSlug } = require('@memda/shared/macos-pppc-profile');

let _deps = null;
let _registered = false;

/**
 * @param {{ readMergedAsks?: () => {asks?: object[]}|null,
 *           pushNow?: (machine: string, fingerprint: string) => Promise<{ok: boolean, state: string}> }} deps
 *   `readMergedAsks` is the hub's merged owner-ask view reader (`S.ownerAskHub.merged()`); a lazy getter is
 *   fine — the handler reads it per request so a hub that publishes its view later still serves. `pushNow`
 *   is the sync job's forced re-enqueue (`S.mdmPppcSync.pushNow`), read per request for the same reason.
 */
function configure({ readMergedAsks = null, pushNow = null } = {}) {
  _deps = { readMergedAsks, pushNow };
}

function _text(value, max) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

function _json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** A bounded JSON body reader (the shape lib/owner-asks.js / lib/feedback-api.js use). Never throws out
 *  of the handler: a too-large body rejects 413, malformed JSON 400. */
function _readJsonBody(req, limitBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        const error = new Error('request_body_too_large');
        error.statusCode = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const error = new Error('invalid_json_body'); /* expected: a non-JSON body is a client error */
        error.statusCode = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/**
 * The profile the asks for one (machine, fingerprint) describe — the UNION of their row ids
 * exactly as the sync job builds it, so a human's download and the automatic push carry the same bytes.
 */
function buildProfileFor({ machine, fingerprint, asks }) {
  const matched = (Array.isArray(asks) ? asks : []).filter((ask) => (
    ask && ask.kind === 'permission'
    && _text(ask.machine, 160) === machine
    && _text(ask.ref && ask.ref.fingerprint, 200) === fingerprint
  ));
  if (matched.length === 0) return { status: 404, error: 'ask_not_found' };
  const ref = matched[0].ref || {};
  // The producer already decided whether a profile can target this identity.
  // An ask that is NOT `eligible` gets the 409 the card shows, with the producer's own reason —
  // `not_grantable` is the producer's name for the builder's `no_grantable_rows`.
  const pppc = _text(ref.pppc, 40);
  if (pppc && pppc !== 'eligible') return { status: 409, error: pppc === 'not_grantable' ? 'no_grantable_rows' : pppc };
  const seen = new Set();
  const rowIds = [];
  for (const ask of matched) {
    const rowId = _text(ask.ref && ask.ref.rowId, 120);
    if (rowId && !seen.has(rowId)) { seen.add(rowId); rowIds.push(rowId); }
  }
  let slug = '';
  try {
    slug = machineSlug(machine);
  } catch {
    return { status: 409, error: 'identity_invalid' }; /* expected: a machine id with no slug characters cannot be targeted */
  }
  let built = null;
  try {
    built = buildPppcProfile({
      identity: {
        kind: ref.identityKind,
        clientId: ref.clientId,
        path: ref.identityPath,
        tier: ref.tier === undefined ? null : ref.tier,
        designatedRequirement: ref.designatedRequirement,
      },
      rowIds,
      machineSlug: slug,
    });
  } catch {
    return { status: 409, error: 'identity_invalid' }; /* expected: the builder throws only on a bad machineSlug, already checked above */
  }
  if (!built || built.ok !== true) return { status: 409, error: _text(built && built.error, 40) || 'identity_unstable' };
  return { status: 200, slug, xml: built.xml, sha256: built.sha256 };
}

async function handleProfile(req, res, url) {
  const auth = ownerAuthOf(req);
  if (!auth || auth.ok !== true) {
    return _json(res, 403, { ok: false, error: 'owner_required', code: _text(auth && auth.code, 80) || 'owner_session_required' });
  }
  const machine = _text(url && url.searchParams ? url.searchParams.get('machine') : '', 160);
  const fingerprint = _text(url && url.searchParams ? url.searchParams.get('fingerprint') : '', 200);
  if (!machine || !fingerprint) return _json(res, 400, { ok: false, error: 'machine_and_fingerprint_required' });

  let view = null;
  try {
    view = _deps && typeof _deps.readMergedAsks === 'function' ? _deps.readMergedAsks() : null;
  } catch {
    view = null; // HANDLE: an unreadable hub view serves no profile (404 below), never a 500
  }
  const result = buildProfileFor({ machine, fingerprint, asks: view && view.asks });
  if (result.status !== 200) return _json(res, result.status, { ok: false, error: result.error });

  res.writeHead(200, {
    'Content-Type': 'application/x-apple-aspen-config',
    'Content-Disposition': `attachment; filename="memda-privacy-${result.slug}.mobileconfig"`,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(result.xml),
  });
  res.end(result.xml);
}

/**
 * The owner's "Grant automatically" push.
 *
 *   POST /api/mdm/pppc/push  body {machine, fingerprint}
 *     200  { ok: true,  state: 'sent' }
 *     400  { ok: false, state: 'bad_request' }   machine/fingerprint missing, or a malformed body
 *     404  { ok: false, state: 'no_ask' }        no permission ask matches that machine + fingerprint
 *                                                 (a NON-eligible identity lands here too: the sync only
 *                                                 ever groups `ref.pppc === 'eligible'`, so the card is the
 *                                                 only place `identity_unstable` is ever answered)
 *     409  { ok: false, state }                  unconfigured | managed_elsewhere | no_udid |
 *                                                 enqueue_failed | read_failed
 *     413  { ok: false, error: 'request_body_too_large' }
 *     503  { ok: false, error: 'mdm_unavailable' }  the hub has no sync job wired
 *
 * Owner-gated EXACTLY like the GET (the same `ownerAuthOf` predicate, never loopbackOnly): the hub UI on
 * another machine must be able to push. The route only FORWARDS the sync job's verdict — all profile
 * building and NanoMDM contact stay in lib/mdm-pppc-sync.js.
 */
async function handlePush(req, res) {
  const auth = ownerAuthOf(req);
  if (!auth || auth.ok !== true) {
    return _json(res, 403, { ok: false, error: 'owner_required', code: _text(auth && auth.code, 80) || 'owner_session_required' });
  }
  let body = null;
  try {
    body = await _readJsonBody(req, 16 * 1024);
  } catch (error) {
    const tooLarge = error && error.message === 'request_body_too_large';
    return _json(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request_body_too_large' : 'invalid_json_body' });
  }
  const machine = _text(body && body.machine, 160);
  const fingerprint = _text(body && body.fingerprint, 200);
  if (!machine || !fingerprint) return _json(res, 400, { ok: false, state: 'bad_request', error: 'machine_and_fingerprint_required' });
  if (!_deps || typeof _deps.pushNow !== 'function') return _json(res, 503, { ok: false, error: 'mdm_unavailable' });

  let result = null;
  try {
    result = await _deps.pushNow(machine, fingerprint);
  } catch {
    result = { ok: false, state: 'enqueue_failed' }; // HANDLE: a thrown push is reported to the caller, never a 500
  }
  const state = _text(result && result.state, 40) || 'enqueue_failed';
  if (result && result.ok === true && state === 'sent') return _json(res, 200, { ok: true, state: 'sent' });
  if (state === 'bad_request') return _json(res, 400, { ok: false, state });
  if (state === 'no_ask') return _json(res, 404, { ok: false, state });
  return _json(res, 409, { ok: false, state });
}

/** Idempotent: the router throws on a duplicate exact registration. */
function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('mdm-pppc', [
    { method: 'GET', path: '/api/mdm/pppc/profile', handler: (req, res, url) => handleProfile(req, res, url) },
    { method: 'POST', path: '/api/mdm/pppc/push', handler: (req, res) => handlePush(req, res) },
  ]);
}

function _resetForTests() {
  _registered = false;
  _deps = null;
}

module.exports = { configure, register, buildProfileFor, handlePush, _resetForTests };
