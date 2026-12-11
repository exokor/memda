'use strict';

// "what actually served each Memda role". Every role completion already writes a
// `model_usage_ledger` row carrying `metadata.role` and `metadata.pinSource`
// ('explicit' | 'task' | 'role' | 'default'); many background calls can run
// with pinSource 'default' (the hard-coded anthropic/Haiku fallback at
// llm/model-roles.js:161-166) and nothing surfaces it. This route exposes the observed
// (role, pinSource, provider_type, model_id) groups so the fallback is visible on CTM's
// AI Providers -> Defaults. Read-only; the SQL mirrors the intended query.
//
// GET /api/models/role-serving?days=N -> 200 { days, roles: [{ role, pinSource, provider_type,
// model_id, calls, last_at, avg_input_tokens, cost_usd }], refused: [{ role, refused_24h }] }
// ordered by calls desc. days is an integer in [1, 30] (default 7); anything else -> 400
// { error: 'days_out_of_range' }.
//
// Each group also carries its mean
// input-side tokens per call (uncached + cache read + cache write) and its total dollars, and a
// second read lists the roles that were refused in the last 24 h. Display only: the route blocks
// nothing.
//
// Folded onto the frozen dispatcher line in http/model-admin.js (that file's
// `handleModelAdminApi` is line-frozen in lint/file-size.config.json), required lazily from there.
const { jsonResponse } = require('./model-admin-shared');

const DEFAULT_DAYS = 7;
const MIN_DAYS = 1;
const MAX_DAYS = 30;

// days is an integer in [1, 30] or the default 7 (no `days` param); anything else is refused by
// the handler with 400. Number('') is 0 and Number('abc') is NaN, so both fall outside the range.
function parseRoleServingDays(raw) {
  if (raw == null) return DEFAULT_DAYS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= MIN_DAYS && n <= MAX_DAYS ? n : null;
}

// The roles that were refused in the last 24 h. A refused call is a ledger row with
// status = 'refused'; its metadata carries the role (llm/model-roles.js writes one per unset-role
// attempt). A refused row whose metadata carries no role is skipped (json_extract -> NULL), so the
// list never grows a nameless group. This read is display only — nothing here blocks or reroutes a
// call.
function readRefusedRoles(brainApi, sinceIso) {
  return brainApi.getDb().prepare(
    "SELECT json_extract(metadata,'$.role') AS role, COUNT(*) AS refused_24h"
    + " FROM model_usage_ledger WHERE status = 'refused' AND occurred_at > ?"
    + " AND json_extract(metadata,'$.role') IS NOT NULL GROUP BY 1"
  ).all(sinceIso);
}

// One grouped read of the ledger by (role, pinSource, provider_type, model_id) over the window.
// role/pinSource come out of the row's JSON metadata; a row with no role is skipped. Rows are
// ordered by calls desc, exactly the SQL below. It adds the mean input-side tokens per call
// (uncached + cache read + cache write) and the summed dollars over the same window, plus the
// separate 24 h refused read. The mean ignores any row that carries no input-side tokens at all
// (NULLIF(...,0)), so a group of only zero-token rows — the refused calls — reads null instead of 0
// and never drags a sibling's mean down in the client's relative overhead rule. `calls` still counts
// every row.
function readRoleServing(brainApi, days) {
  const sinceIso = new Date(Date.now() - days * 86400000).toISOString();
  const roles = brainApi.getDb().prepare(
    "SELECT json_extract(metadata,'$.role') AS role, json_extract(metadata,'$.pinSource') AS pinSource,"
    + ' provider_type, model_id, COUNT(*) AS calls, MAX(occurred_at) AS last_at,'
    + ' AVG(NULLIF(COALESCE(input_tokens,0) + COALESCE(cached_input_tokens,0) + COALESCE(cache_write_input_tokens,0), 0)) AS avg_input_tokens,'
    + ' SUM(COALESCE(cost_usd,0)) AS cost_usd'
    + " FROM model_usage_ledger WHERE occurred_at > ? AND json_extract(metadata,'$.role') IS NOT NULL"
    + ' GROUP BY 1,2,3,4 ORDER BY calls DESC'
  ).all(sinceIso);
  const since24h = new Date(Date.now() - 86400000).toISOString();
  return { roles, refused: readRefusedRoles(brainApi, since24h) };
}

function handleModelRoleServingGet(req, res, brainApi, url) {
  if (!brainApi) return jsonResponse(res, 500, { error: 'Memda brain not available' });
  const days = parseRoleServingDays(url && url.searchParams ? url.searchParams.get('days') : null);
  if (days == null) return jsonResponse(res, 400, { error: 'days_out_of_range' });
  try {
    const read = readRoleServing(brainApi, days);
    return jsonResponse(res, 200, { days, roles: read.roles, refused: read.refused });
  } catch (e) {
    return jsonResponse(res, 500, { error: e.message });
  }
}

module.exports = { handleModelRoleServingGet, parseRoleServingDays, readRoleServing };
