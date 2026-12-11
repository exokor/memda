'use strict';

// The HOME-side
// HTTP surface of the memory read-through — `POST /api/memda/mcp/population-read`.
//
// WHO CALLS IT. Only the LOCAL CTM, on behalf of a member that has already been authenticated and
// pinned by CTM. The gate is therefore the EXACT pair every local Memda sync route uses (see
// http/sync-api.js): a provably on-box request (`isLoopbackRequest`) plus the LOCAL
// `MEMDA_API_TOKEN` bearer — NOT an Origin/CORS check, and never a peer credential. A request that
// arrived through a tunnel/proxy fails the loopback test even with a valid token, and a host with
// no token configured answers 503 rather than acting unauthenticated.
//
// BOUNDED BY CONSTRUCTION. 64 KiB request body, 2 MiB serialized result, one dispatch, no retry and
// no automatic replay: a caller abort or an oversize body/result is final. The route is local-only
// and read-only — it can never write, and the dispatcher it calls refuses every operation outside
// the frozen allowlist before touching memory.

const { strFlag } = require('../lib/env-flags');
const { requireBearer } = require('./auth');
const { isLoopbackRequest, proxyRefusalNotice } = require('@memda/shared/request-provenance');
const { hasInternalCallerProof } = require('@memda/shared/internal-caller-proof');
const { readBody } = require('./api-utils');
const { dispatchPopulationRead, statusForCode } = require('../memory/population-storage-reads');
// The home's OWN position, stamped onto every successful read response so the member can
// report `home_position_last_seen`. Null when this brain has no identity/position to name.
const { homePosition } = require('../lib/population-readthrough');

const ROUTE_PATH = '/api/memda/mcp/population-read';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;

function _string(value, max = 200) {
  if (typeof value === 'string') return value.slice(0, max);
  return value == null ? '' : String(value).slice(0, max);
}

function _flag(name, fallback, env) {
  const source = env || null;
  const raw = source ? source[name] : strFlag(name, fallback);
  if (raw == null || raw === '') return fallback;
  return String(raw);
}

function _bearerToken(req) {
  const header = _string(req?.headers?.authorization, 1200);
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

function _send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function _refuse(res, status, code, extra = {}) {
  _send(res, status, { ok: false, code: String(code), ...extra });
}

/** On-box socket, the local Memda bearer AND the internal-caller proof (a proxy that relays the bearer for a
 * remote caller never adds the proof; packages/shared/request-provenance.js). Nothing request-derived is trusted. */
function authorizePopulationRead(req, env) {
  if (!isLoopbackRequest(req)) return { ok: false, status: 403, code: 'loopback_required' };
  const token = _flag('MEMDA_API_TOKEN', '', env).trim();
  if (!token) return { ok: false, status: 503, code: 'memda_token_unconfigured' };
  if (requireBearer(req, token)) {
    return hasInternalCallerProof(req, token) ? { ok: true } : { ok: false, status: 403, code: 'internal_caller_proof_required' };
  }
  return { ok: false, status: _bearerToken(req) ? 403 : 401, code: _bearerToken(req) ? 'memda_token_invalid' : 'memda_token_required' };
}

async function _readRequestJson(req) {
  try {
    const body = await readBody(req, { maxBytes: MAX_BODY_BYTES });
    return { ok: true, body: body && typeof body === 'object' && !Array.isArray(body) ? body : null };
  } catch (err) {
    if (String((err && err.code) || '') === 'BODY_TOO_LARGE') return { ok: false, status: 413, code: 'population_read_request_too_large' };
    return { ok: false, status: 400, code: 'population_read_request_invalid' };
  }
}

/**
 * The handler. It always settles the response itself (never throws to the caller), so the route
 * registration in http/mcp-api.js stays a two-line forward.
 */
async function _handle(req, res, url, deps) {
  const env = deps.env || process.env;
  if (_string(url?.pathname, 200) !== ROUTE_PATH) return false;
  if (_string(req?.method, 10).toUpperCase() !== 'POST') { _refuse(res, 405, 'method_not_allowed'); return true; }
  const auth = authorizePopulationRead(req, env);
  if (!auth.ok) {
    // The loopback refusal keeps its status and `{ ok:false, code }` shape and
    // gains `hint`/`message` only when this machine can name the cause (a local proxy, or an
    // invalid browser Origin). The verdict object is unchanged.
    const notice = auth.code === 'loopback_required' ? proxyRefusalNotice(req) : null;
    _refuse(res, auth.status, auth.code, notice || {});
    return true;
  }
  let settled = false;
  const finish = (status, body) => {
    if (settled) return;
    settled = true;
    _send(res, status, body);
  };
  // A caller that goes away is never answered and never replayed.
  req.on('aborted', () => { settled = true; });
  req.on('close', () => { if (!req.complete) settled = true; });
  const read = await _readRequestJson(req);
  if (settled) return true;
  if (!read.ok) { finish(read.status, { ok: false, code: read.code }); return true; }
  if (!read.body) { finish(400, { ok: false, code: 'population_read_request_invalid' }); return true; }
  const outcome = await dispatchPopulationRead(read.body, deps.dispatch || {});
  if (settled) return true;
  if (!outcome.ok) {
    const extra = {};
    for (const field of ['field', 'tool', 'method', 'operation', 'error']) if (outcome[field] !== undefined) extra[field] = outcome[field];
    finish(outcome.status || statusForCode(outcome.code), { ok: false, code: outcome.code, ...extra });
    return true;
  }
  const response = { ok: true, operation: outcome.operation, result: outcome.result, assignmentDigest: outcome.assignmentDigest || null, servedBy: 'home', home_position: homePosition() };
  const serialized = JSON.stringify(response);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_RESULT_BYTES) {
    finish(413, { ok: false, code: 'population_read_result_too_large' });
    return true;
  }
  finish(200, response);
  return true;
}

// Never rejects: a mis-composed dependency answers a typed refusal instead of an unhandled
// rejection inside the route dispatcher.
async function handlePopulationReadApi(req, res, url, deps = {}) {
  try {
    return await _handle(req, res, url, deps);
  } catch (err) {
    try { _refuse(res, 503, 'population_read_home_unavailable', { error: String((err && err.message) || err || '') }); } catch { /* expected: a response already sent or a dead socket — nothing left to say */ }
    return true;
  }
}

module.exports = {
  ROUTE_PATH,
  MAX_BODY_BYTES,
  MAX_RESULT_BYTES,
  authorizePopulationRead,
  handlePopulationReadApi,
};
