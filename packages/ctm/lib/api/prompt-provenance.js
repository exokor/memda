'use strict';

// The provenance read
// surface for agents and debuggers.
//
//   GET /api/prompt-provenance/:sessionId?limit=50
//     -> { ok: true, rows: [{ provenance_id, delivered_at_ms, delivery_path, local_actor, local_source,
//                             claimed_actor, claimed_source, surface_kind, surface_machine_id,
//                             attestation, label }] }
//
// Newest first, one bounded page. It is a READ-ONLY surface: it never writes and never acknowledges a
// delivery. The claimed_* columns are RECORDED provenance only — no authority consumer may key
// off them until the owner rules; this route only shows them to a caller already inside the
// authenticated API phase. The read runs through the core owner handle (the provenance table's domain);
// a deployment may inject an owner-door predicate via configure({ authorize }) to narrow the surface.
//
// A brand-new route has no legacy handleApi branch, so tests-integration/api-router-parity.test.js has
// nothing to delete. `register()` is safe UNCONFIGURED (no deps are touched at registration time).

const { registerApiRoutes } = require('../api-router');
const { readProvenanceRows } = require('../prompt-origin-stamp');

const SESSION_ID_RE = /^[A-Za-z0-9._:@/+\-]{1,160}$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
// The wire shape is a stable allowlist, never SELECT *: the table may grow columns without widening it.
const ROUTE_COLUMNS = Object.freeze([
  'provenance_id', 'delivered_at_ms', 'delivery_path', 'local_actor', 'local_source',
  'claimed_actor', 'claimed_source', 'surface_kind', 'surface_machine_id', 'attestation', 'label',
]);

let configured = null;

function coreDb() {
  const dbModule = require('../../db');
  if (dbModule && typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return dbModule.getDb();
}

function defaults() {
  return {
    readProvenanceRows: ({ sessionId, limit }) => readProvenanceRows(coreDb(), { sessionId, limit }),
    // Default: whatever the API auth gate already applied for this phase. A deployment may narrow it.
    authorize: null,
  };
}

function configure(overrides = {}) { configured = { ...defaults(), ...overrides }; }
function dependencies() { return configured || (configured = defaults()); }

function send(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function parseLimit(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_LIMIT;
  if (!/^\d+$/.test(String(raw))) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LIMIT) return null;
  return n;
}

function project(row) {
  const out = {};
  for (const column of ROUTE_COLUMNS) out[column] = row?.[column] ?? null;
  return out;
}

async function handler(req, res, url, params = {}) {
  const raw = params.sessionId ?? params[1];
  let sessionId = '';
  try { sessionId = decodeURIComponent(String(raw ?? '')); }
  catch { sessionId = ''; /* REPORT: malformed percent-encoding is a bad request, never a crash */ }
  if (!SESSION_ID_RE.test(sessionId)) return send(res, 400, { ok: false, error: 'session_id_invalid' });
  const limit = parseLimit(url?.searchParams?.get?.('limit'));
  if (limit === null) return send(res, 400, { ok: false, error: 'limit_invalid' });
  const d = dependencies();
  if (typeof d.authorize === 'function') {
    let allowed = false;
    try { allowed = d.authorize(req) === true; }
    catch { allowed = false; /* REPORT: a throwing predicate denies, never admits */ }
    if (!allowed) return send(res, 403, { ok: false, error: 'forbidden' });
  }
  let rows;
  try { rows = await d.readProvenanceRows({ sessionId, limit }); }
  catch { return send(res, 500, { ok: false, error: 'read_failed' }); }
  const bounded = Array.isArray(rows) ? rows.slice(0, limit) : [];
  return send(res, 200, { ok: true, rows: bounded.map(project) });
}

function register() {
  registerApiRoutes('prompt-provenance', [
    { phase: 'api', method: 'GET', regex: /^\/api\/prompt-provenance\/([^/]+)$/, handler },
  ]);
}

module.exports = { configure, register, handler, ROUTE_COLUMNS, DEFAULT_LIMIT, MAX_LIMIT };
