'use strict';

// The credential-group routes.
//
//   Peer routes (auth rows identical in shape to /api/pool/config: `peerControl: true`):
//     GET  /api/pool/credentials        -> 200 { instanceId, items, localEnvelopes, rewraps }
//     PUT  /api/pool/credentials        -> 200 { applied, refused } | 400 invalid_body | 413 body_too_large
//   Owner routes:
//     GET  /api/pool/credentials/status -> 200 { groups, machineOnly }
//     PUT  /api/pool/credentials/share  body { group, shared }  -> 200 { ok, group, shared }
//     POST /api/pool/credentials/forget -> 200 { ok, removed } (the hub tells a leaving member)
//
// A NON-PARTICIPANT instance answers EVERY verb with 409 { ok:false, code:'pool_dev_instance' },
// exactly as lib/api/pool-config.js does. NO route body ever carries a bundle/plaintext:
// only item keys, revs, labels (emails / provider names) and named codes cross an HTTP boundary — the
// canary assertion in tests/pool-credentials.test.js reads every one of these bodies to prove it.
//
// Like lib/api/pool-config.js this is NEW surface (no legacy handleApi branch to delete). Auth is
// evaluated by the rule layer from lib/auth-rules (rows in init/03.js); a route with no row is 403
// `auth_rule_missing`, so the rows and this registration land together.
//
// The pool instance is INJECTED (server/init/09.js hands it in), never built here.

const { registerApiRoutes } = require('../api-router');

// Up to a batch of envelopes — generous headroom over a 16 KiB-per-item cap and small enough that a
// peer cannot stream an unbounded body into memory.
const MAX_BODY_BYTES = 256 * 1024;

const { sendConditionalJson } = require('./conditional-json');

let _deps = null;

function configure({ credentials = null, readJsonRequestBody = null, sendJsonResponse = null, machineOnly = null, ownAccounts = null } = {}) {
  _deps = { credentials, readJsonRequestBody, sendJsonResponse, machineOnly, ownAccounts };
  return _deps.credentials;
}

// The configured credentials object (null before configure) — for the wiring and for tests.
function credentials() {
  return _deps ? _deps.credentials : null;
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return undefined;
}

// A NON-PARTICIPANT instance (a CTM dev instance built from a primary snapshot) never serves or
// accepts credential groups. `=== false` so a missing field reads as a participant, never refused.
function _isNonParticipant(instance) {
  return Boolean(instance) && instance.participant === false;
}

async function _readBody(req) {
  if (!_deps || typeof _deps.readJsonRequestBody !== 'function') {
    const error = new Error('no body reader');
    error.code = 'reader_unavailable';
    throw error;
  }
  return _deps.readJsonRequestBody(req, { limitBytes: MAX_BODY_BYTES });
}

// ---- peer routes ---------------------------------------------------------------------------------

async function handleGet(req, res) {
  const instance = credentials();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  if (!instance || typeof instance.snapshot !== 'function') {
    return _send(res, 200, { instanceId: null, items: [], localEnvelopes: [], rewraps: [] });
  }
  let snap;
  try {
    snap = instance.snapshot();
  } catch {
    snap = null; // expected: an unreadable store answers "no items yet", never a thrown handler
  }
  if (!snap) return _send(res, 200, { instanceId: null, items: [], localEnvelopes: [], rewraps: [] });
  // Low-connectivity shape: a strong ETag + bodiless 304 for the hub's sweep.
  return sendConditionalJson(req, res, 200, snap);
}

async function handlePut(req, res) {
  const instance = credentials();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  if (!instance || typeof instance.applyIncoming !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_credentials_unavailable' });
  }
  let body = null;
  try {
    body = await _readBody(req);
  } catch (error) {
    if (String(error && error.message) === 'request_body_too_large') {
      return _send(res, 413, { ok: false, code: 'body_too_large' });
    }
    return _send(res, 400, { ok: false, code: 'invalid_body' }); // expected: unparseable JSON is a client error
  }
  const envelopes = body && Array.isArray(body.envelopes) ? body.envelopes : null;
  if (!envelopes) return _send(res, 400, { ok: false, code: 'invalid_body' });
  // The body may also carry the hub's `rewrapRequests` (which this machine, as a holder, may
  // answer with `rewraps` in the result).
  const result = await instance.applyIncoming({ envelopes, rewrapRequests: Array.isArray(body.rewrapRequests) ? body.rewrapRequests : [] });
  return _send(res, 200, result);
}

// ---- owner routes --------------------------------------------------------------------------------

async function handleStatus(req, res) {
  const instance = credentials();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  // Refresh this machine's machine-only rows (Claude CLI / Codex / GitHub / Slack /
  // iMessage) so the sync status() reports a current read. Best-effort: a probe failure is "no rows".
  if (_deps && _deps.machineOnly && typeof _deps.machineOnly.refresh === 'function') {
    try { await _deps.machineOnly.refresh(); } catch { /* expected: a failing probe refresh leaves the cache as-is */ }
  }
  // Refresh this machine's OWN Google account count (and its per-member counts on the hub)
  // before the sync status derives the words, so an owner read is never a stale count. Best-effort:
  // A failed collect leaves the counter's last value (the `unknown` word before the first read).
  if (_deps && _deps.ownAccounts && typeof _deps.ownAccounts.collect === 'function') {
    try { await _deps.ownAccounts.collect(); } catch { /* expected: a failing count refresh leaves the counter as-is */ }
  }
  if (!instance || typeof instance.status !== 'function') {
    return _send(res, 200, { groups: [], machineOnly: [] });
  }
  let snap;
  try {
    snap = instance.status();
  } catch {
    snap = { groups: [], machineOnly: [] }; // expected: an unreadable store answers "no groups yet"
  }
  return _send(res, 200, snap);
}

// The switch is a v1 register; the owner flips it here. Body { group, shared }.
async function handleShare(req, res) {
  const instance = credentials();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  if (!instance || typeof instance.setShare !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_credentials_unavailable' });
  }
  let body = null;
  try {
    body = await _readBody(req);
  } catch (error) {
    if (String(error && error.message) === 'request_body_too_large') {
      return _send(res, 413, { ok: false, code: 'body_too_large' });
    }
    return _send(res, 400, { ok: false, code: 'invalid_body' });
  }
  const group = body && typeof body.group === 'string' ? body.group : '';
  if (!group || typeof (body && body.shared) !== 'boolean') {
    return _send(res, 400, { ok: false, code: 'invalid_body' });
  }
  try {
    const result = await instance.setShare(group, body.shared === true);
    return _send(res, 200, { ok: true, ...result });
  } catch (error) {
    if ((error && error.code) === 'unknown_group') return _send(res, 404, { ok: false, code: 'unknown_group' });
    return _send(res, 503, { ok: false, code: 'share_failed' });
  }
}

// Drop every pool-provenance credential on THIS machine. The hub calls it on a leaving member
// (lib/api/machine-directory-pairing.js) before rotate; the owner may also call it locally.
async function handleForget(req, res) {
  const instance = credentials();
  if (_isNonParticipant(instance)) return _send(res, 409, { ok: false, code: 'pool_dev_instance' });
  if (!instance || typeof instance.forget !== 'function') {
    return _send(res, 503, { ok: false, code: 'pool_credentials_unavailable' });
  }
  // Drain any body so the socket is not left with unread bytes (best-effort; the body is unused).
  try { await _readBody(req); } catch { /* expected: an unreadable/absent body is fine for a forget */ }
  const result = await instance.forget();
  return _send(res, 200, { ok: true, removed: Number(result && result.removed) || 0 });
}

function register() {
  registerApiRoutes('pool-credentials', [
    { method: 'GET', path: '/api/pool/credentials', handler: (req, res) => handleGet(req, res) },
    { method: 'PUT', path: '/api/pool/credentials', handler: (req, res) => handlePut(req, res) },
    { method: 'GET', path: '/api/pool/credentials/status', handler: (req, res) => handleStatus(req, res) },
    { method: 'PUT', path: '/api/pool/credentials/share', handler: (req, res) => handleShare(req, res) },
    { method: 'POST', path: '/api/pool/credentials/forget', handler: (req, res) => handleForget(req, res) },
  ]);
}

module.exports = { configure, register, credentials, handleGet, handlePut, handleStatus, handleShare, handleForget };
