'use strict';

// The PE conversations route SPEC, and its registration into FLEET_LIST_ROUTES map.
//
// Mirrors lib/fleet-session-list-routes.js: the spec is plain data and lib/fleet-session-lists.js
// `fleetRouted` owns every hard rule (fan-out, dedup, envelope, stale-if-error,
// Provenance). This module only says, for `GET /api/conversations`:
//   - `rowsKey: null` — the LOCAL body IS the array today (`listReadResponse`, api-prompts.js:747-756),
//     so the fleet body is the EXCEPTION `{ conversations: merged, machines, partial }` and the
//     non-fleet body is left byte-for-byte alone;
//   - how a row is keyed for dedup;
//   - conversation order (last_message_at desc, then id asc);
//   - Eligibility (`lastGood: true`, unfiltered = no `search`).
//
// Registering is a module-load side effect (`registerFleetConversationRoute()` at the bottom) so
// api-prompts.js only has to `require()` this file before it reads the map.

const { FLEET_LIST_ROUTES } = require('./fleet-session-lists');

const CONVERSATIONS_ROUTE = 'GET /api/conversations';

/** The route's own default limit (`/conversations?limit=100` is what the Prompt Editor pane asks for). */
const DEFAULT_CONVERSATIONS_LIMIT = 100;

/**
 * For this route: the conversation row id. A conversation row carries it as `session_id`
 * (canonical list) or `ctm_session_id`; a row with neither is unkeyed and never merged.
 */
function conversationRowId(row) {
  return String((row && (row.session_id || row.ctm_session_id)) || '');
}

/** `last_message_at` is an ISO string on the canonical query, and may be an epoch number; a value
 *  that parses to neither sorts LAST (never mistaken for "just now"). */
function conversationTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  return Date.parse(String(value == null ? '' : value));
}

/** last_message_at desc (NaN last), then `ctm_session_id || session_id` asc — the merge order
 *  equals single-DB order, and it is total, so the merged list is deterministic across machines. */
function compareConversations(a, b) {
  const ta = conversationTime(a && a.last_message_at);
  const tb = conversationTime(b && b.last_message_at);
  const aMissing = Number.isNaN(ta);
  const bMissing = Number.isNaN(tb);
  if (aMissing !== bMissing) return aMissing ? 1 : -1;
  if (!aMissing && ta !== tb) return tb - ta;
  const ia = String((a && (a.ctm_session_id || a.session_id)) || '');
  const ib = String((b && (b.ctm_session_id || b.session_id)) || '');
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/**
 * GET /api/conversations.
 *
 * `limitOf` is the route's own limit rule — `parseInt(limit || '100', 10)`, defaulting to 100 for a
 * missing/unparseable/non-positive value.
 *
 * `lastGood: true` + `unfiltered` (no `search`) = cache eligibility: an unfiltered
 * conversation list is the same query for every caller, so a down box's last good rows may be
 * re-served as `stale`. A search result is query-keyed and never cached.
 */
const conversationsFleetSpec = {
  rowsKey: null,
  fleetRowsKey: 'conversations',
  rowId: conversationRowId,
  limitOf: (url) => {
    const n = parseInt(url.searchParams.get('limit') || String(DEFAULT_CONVERSATIONS_LIMIT), 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_CONVERSATIONS_LIMIT;
  },
  select: (rows, { limit }) => (Array.isArray(rows) ? rows.slice() : []).sort(compareConversations).slice(0, limit),
  lastGood: true,
  unfiltered: (url) => !url.searchParams.get('search'),
};

/**
 * Fill FLEET_LIST_ROUTES. Idempotent — assigning the same spec object again is a no-op —
 * and called once at module load, so a plain `require()` of this file is enough for the router
 * wiring and for the census gate (tests-integration/fleet-session-lists-census.test.js).
 */
function registerFleetConversationRoute() {
  FLEET_LIST_ROUTES[CONVERSATIONS_ROUTE] = conversationsFleetSpec;
  return FLEET_LIST_ROUTES;
}

registerFleetConversationRoute();

module.exports = {
  CONVERSATIONS_ROUTE,
  DEFAULT_CONVERSATIONS_LIMIT,
  conversationRowId,
  compareConversations,
  conversationsFleetSpec,
  registerFleetConversationRoute,
};
