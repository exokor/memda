'use strict';

const crypto = require('node:crypto');

// Public routes are intentionally limited to external ingress. Telemetry admin
// routes are public only at this outer gate; api-memda enforces
// MEMDA_TELEMETRY_SECRET before returning any data. Feedback upload is public
// ingest; api-memda validates, rate-limits, and deduplicates submitted reports.
// Telemetry register is public ingest too: an install calls it BEFORE it holds any
// credential (that is what it mints), so a local-or-bearer gate refused every remote
// install with 401 and no install ever got a token. http/telemetry-api.js validates
// the install id and rate-limits it (per IP per hour, plus a global per-day cap).
const PUBLIC_ROUTES = new Set([
  '/api/memda/health',
  '/api/memda/webhook',
  '/api/memda/feedback/submit',
  '/api/memda/telemetry/register',
  '/api/memda/telemetry/ingest',
  '/api/memda/telemetry/summary',
  '/api/memda/telemetry/storage',
  '/api/memda/telemetry/cleanup',
  '/api/memda/telemetry/events',
  '/api/memda/telemetry/feedback',
]);

const { ctmPort: resolveCtmPort } = require('../lib/ctm-endpoint');
const pluginHost = require('@memda/shared/plugin-host');
// Request provenance comes from the VENDORED standalone copy of the
// canonical shared module (byte-identical sibling) — the standalone product
// never imports the CTM checkout.
const { inspectRequestOrigin, isLoopbackRequest, proxyRefusalNotice } = require('@memda/shared/request-provenance');

// The plugin agent-host route for this request, ignoring the method for an OPTIONS
// preflight (a preflight is never itself registered). Same trailing-slash normalization as
// `pluginHost.matchHttpRoute`, so `/x/` and `/x` resolve to the one route.
function pluginAgentRoute(req) {
  const method = String(req?.method || 'GET').toUpperCase();
  const pathname = String(req?.url || '').split('?')[0];
  if (method === 'OPTIONS') {
    const norm = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
    return pluginHost.listHttpRoutes('agent').find((r) => r.mountPath === norm) || null;
  }
  return pluginHost.matchHttpRoute('agent', method, pathname);
}

// A `public-cors` agent route reflects exactly the origins its plugin declared (data), never a
// widening of the private routes' local set.
function pluginCorsOrigin(req) {
  const origin = req?.headers?.origin;
  if (!origin) return '';
  const route = pluginAgentRoute(req);
  return route && route.cors && route.cors.origins.includes(origin) ? origin : '';
}

function getAllowedOrigin(req) {
  const ctmPort = process.env.CTM_PORT || resolveCtmPort();
  const origin = req?.headers?.origin;
  // A registered plugin agent-host route with a public-cors policy reflects its own
  // declared origins (data), and sits ahead of the CTM_ORIGIN override, which must never be able
  // to break a published public route. Core names no origin here: the plugin does.
  const pluginOrigin = pluginCorsOrigin(req);
  if (pluginOrigin) return pluginOrigin;
  if (process.env.CTM_ORIGIN) return process.env.CTM_ORIGIN;
  const allowed = new Set([
    `http://127.0.0.1:${ctmPort}`,
    `http://localhost:${ctmPort}`,
  ]);
  return allowed.has(origin) ? origin : `http://127.0.0.1:${ctmPort}`;
}

// Anonymous-local privilege is the full provenance predicate — loopback
// peer, no proxy/tunnel forwarding marker, a local (or absent) Origin and
// document reference, and a loopback (or absent) Host — never the socket
// address alone, which a managed tunnel also satisfies.
function isLocalRequest(req) {
  return isLoopbackRequest(req);
}

// Constant-time bearer comparison: compare the sha256 digests of the expected
// and presented headers, so the comparison runs in time independent of where the first differing
// byte is, and a length mismatch can never throw (`crypto.timingSafeEqual` throws on unequal
// buffer lengths; the two digests are always 32 bytes). A non-string header (e.g. an array from a
// duplicated `Authorization` header) is never a match.
function bearerTokenMatches(header, token) {
  if (typeof header !== 'string') return false;
  const expected = crypto.createHash('sha256').update(`Bearer ${token}`, 'utf8').digest();
  const actual = crypto.createHash('sha256').update(header, 'utf8').digest();
  return crypto.timingSafeEqual(expected, actual);
}

function requireBearer(req, token) {
  return !!token && bearerTokenMatches(req?.headers?.authorization, token);
}

// OSS telemetry endpoint (telemetry.memda.sh): a Memda build posts to the SAME
// hosted ingest app under the renamed `/api/memda/telemetry/*` (and
// `/api/memda/feedback/submit`) path family. The alias fold lives in
// http/telemetry-api.js and api-memda.js applies it before dispatch — but
// server.js runs this gate FIRST, so a renamed, non-loopback, token-less request
// was refused here (the alias answered 401, the canonical path 200).
// Fold the alias before consulting the literal set so both families reach the
// same public decision; everything outside those two families is unchanged.
// (telemetry-api.js does not require auth.js, so this is not a cycle.)
const { canonicalIngestPath } = require('./telemetry-api');

function isPublicRoute(pathname, method) {
  if (PUBLIC_ROUTES.has(canonicalIngestPath(pathname))) return true;
  // A plugin's `public-cors` agent route is public by construction — the plugin opted
  // in, and core then reflects only the origins that same plugin declared.
  const route = pluginAgentRoute({ method, url: pathname });
  return !!route && route.access === 'public-cors';
}

// The ONE 403 shape for a present-but-invalid Origin: no auth, no DB, no log,
// and never the raw header value back to the caller.
//
// The status and the check are untouched; the body gains
// `hint`/`message` (and the Origin value CLASS, never the raw header) only when
// a local proxy or the invalid Origin itself explains the refusal. Every other
// refusal is byte-identical to before.
function writeOriginNotAllowed(res, req) {
  const notice = proxyRefusalNotice(req);
  const body = JSON.stringify(notice ? { error: 'origin_not_allowed', ...notice } : { error: 'origin_not_allowed' });
  res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// Listener-boundary guard: packages/agent/server.js calls this FIRST, before dispatch,
// wrappers, URL parsing, CORS/OPTIONS, auth or any public-route short circuit.
function rejectInvalidOriginRequest(req, res) {
  if (inspectRequestOrigin(req).state !== 'invalid') return false;
  writeOriginNotAllowed(res, req);
  return true;
}

function isAuthorizedRequest(req, pathname, token) {
  // A direct caller gets the same refusal as the listener: a present-but-invalid
  // Origin is never authorized, not even for a public route.
  if (inspectRequestOrigin(req).state === 'invalid') return false;
  if (isPublicRoute(pathname, req?.method)) return true;
  return isLocalRequest(req) || requireBearer(req, token);
}

module.exports = {
  PUBLIC_ROUTES,
  getAllowedOrigin,
  isAuthorizedRequest,
  isLocalRequest,
  isPublicRoute,
  rejectInvalidOriginRequest,
  requireBearer,
};
