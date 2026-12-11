'use strict';

// The `by: 'title'` mode of `memda_search_sessions`.
//
// Why it exists. The tool searches conversation MESSAGE text (CTM
// `GET /api/ctm/session-memory/search`, through memory/session-pool.js), so an EM told "just do a
// string search by name" found nothing for a session whose TITLE matched, and a session on another
// machine read as "not found". CTM already owns the title-weighted search that fans out to every
// reachable machine — `GET /api/sessions/search?scope=fleet&q=&limit=` (lib/api/sessions.js
// `fleetRouted` -> lib/fleet-session-lists.js `searchFleet`) — and no agent tool called it. This is
// that route, verbatim: the CTM sidebar's own ranking, per-machine leg statuses included.
//
// The whole mode lives here: mcp-server.js is under a file-size ratchet and keeps only the dispatch
// line, exactly like memory/session-pool.js beside it.

// The ONE base-URL resolution (memory/ctm-context-client.js:12-17) — never a second hand-rolled
// client, so CTM_PORT/DEV_CTM_PORT/CTM_API_BASE_URL can never drift between two readers.
const { resolveApiBaseUrl } = require('./ctm-context-client');
// lib/env-flags.js is the ONE place a CTM_*/MEMDA_* flag is read (lint:flag-read).
const { strFlag } = require('../lib/env-flags');
// The ONE pure label policy, so a
// `machineName` this route prints is the owner-facing label — never the instance id CTM stamped.
const { baseOwnerName, looksLikeMachineId, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

// CTM bounds the fleet fan-out per member (FLEET_LIST_MEMBER_DEADLINE_MS = 2 s), so the whole route
// answers in a few seconds; this is the client-side ceiling only.
const TITLE_SEARCH_TIMEOUT_MS = 8000;
// The dispatch clamps `limit` to 10..50 before it gets here (mcp-server.js clampLimit); these are
// the same bounds, restated so the module is honest when it is called directly.
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

const NO_PROGRAM = null;

/** The tool's `limit`, clamped to the route's own 1..100 window (10..50 is what the tool offers). */
function boundedLimit(value, fallback = DEFAULT_LIMIT) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), MAX_LIMIT);
}

/**
 * The CTM bearer token, from the same env family memory/ctm-context-client.js `_ctmToken` reads.
 * Resolved through lib/env-flags.js, not a raw `process.env.CTM_*` read (lint:flag-read).
 */
function ctmToken() {
  return strFlag('CTM_TOKEN', '') || strFlag('MEMDA_CTM_TOKEN', '') || strFlag('CTM_API_TOKEN', '') || '';
}

/**
 * `GET /api/sessions/search?scope=fleet&q=<query>&limit=<limit>` — CTM's fleet title search.
 *
 * Resolves the route's own JSON body verbatim (the route's envelope is `{ results, total, machines,
 * partial, ...search detail }`; see lib/fleet-session-lists.js `searchFleet`). NEVER throws: an
 * unreachable or older CTM is the named `{ ok: false, reason, detail? }` a caller can print, exactly
 * like the `safeCtm*` readers beside the pool search.
 */
async function requestFleetSearch({ query, limit, env = process.env, timeoutMs = TITLE_SEARCH_TIMEOUT_MS } = {}) {
  const baseUrl = resolveApiBaseUrl(env);
  if (!baseUrl) return { ok: false, reason: 'ctm_api_unavailable' };
  const params = new URLSearchParams({
    scope: 'fleet',
    q: String(query == null ? '' : query),
    limit: String(boundedLimit(limit)),
  });
  // AbortSignal.timeout owns the deadline: no timer handle of ours to clear or register.
  try {
    const headers = { Accept: 'application/json' };
    const token = ctmToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`${baseUrl}/api/sessions/search?${params.toString()}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, reason: `ctm_api_http_${response.status}` };
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      /* expected: a non-JSON body is not a search result; report it as a malformed answer */
      return { ok: false, reason: 'ctm_api_bad_json' };
    }
  } catch (err) {
    // REPORT: an unreachable CTM (or a timeout abort) is a named result, never a thrown failure --
    // the tool must still answer with its `{ok, by, results, searched}` envelope.
    return { ok: false, reason: 'ctm_api_unreachable', detail: String((err && err.message) || err) };
  }
}

/**
 * The display title of one hit.
 * Prefer the resolver's own view (`titleView.text`)
 * when the producer sent one; the legacy fields stay as the fallback for an older CTM.
 */
function titleOf(row) {
  return String(row.titleView?.text || row.title || row.displayTitle || row.aiTitle || row.ai_title || '');
}

/** The id a hit is adopted by (`memda_program_adopt`'s `ctm_session_id`). */
function idOf(row) {
  return String(row.id || row.sessionId || row.session_id || row.ctm_session_id || '');
}

/**
 * A row's machine. CTM stamps a FANNED-IN box row with `machine`/`machineName`
 * (lib/fleet-session-lists.js `dedupeFleetRows`); a LOCAL row is the machine's own row and carries
 * neither, so it answers the SELF machine — the first entry of the route's `machines` census.
 */
function machineIdOf(row, machines) {
  const id = String(row.machine || row.machine_id || '');
  if (id) return id;
  return String((machines[0] || {}).machine_id || '');
}

/**
 * The name fields CTM may spell for one machine, in preference order. A value that is
 * itself an id is skipped, so an id-shaped `machine_name` can never leak through as the label.
 */
function namedMachine(source) {
  const row = source && typeof source === 'object' ? source : {};
  for (const key of ['ownerLabel', 'machineName', 'machine_name', 'displayName', 'display_name', 'baseDisplayName', 'name']) {
    const name = String(row[key] == null ? '' : row[key]).trim();
    if (name && !looksLikeMachineId(name)) return name;
  }
  return '';
}

/**
 * The owner-facing label of ONE machine — the name CTM sent, else the
 * shared ladder over `id` (a `ctm-<host>-<port>` id reads as its host) — never the id itself. `''`
 * only when there is no row and no id to name.
 *
 * This names a machine the caller holds only an id for (a REFERENCE), so a name the ladder
 * cannot derive reads "another machine" (ANOTHER) — "Unnamed machine" (UNNAMED) is the word a ROW
 * listed on the Machines page carries.
 */
function machineLabelOf(source, id) {
  const named = namedMachine(source);
  if (named) return named;
  const wanted = String(id || '').trim();
  return wanted ? _referenceName(wanted) : '';
}

/** The ladder over an id alone — a row-less reference never reads the UNNAMED row word. */
function _referenceName(id) {
  const named = baseOwnerName({ instanceId: id });
  return named === UNNAMED ? ANOTHER : named;
}

function machineNameOf(row, machines) {
  const id = String(row.machine || row.machine_id || '');
  const entry = id ? machines.find((m) => String(m.machine_id || '') === id) : null;
  const owner = entry || machines[0] || null;
  // The row's own label, then the census row's label, then the shared ladder over whichever id we
  // hold — a named census row is never dropped in favour of a bare id.
  const named = namedMachine(row) || namedMachine(owner);
  if (named) return named;
  const wanted = id || String((owner || {}).machine_id || (owner || {}).instanceId || '');
  return wanted ? _referenceName(wanted) : '';
}

/** `{id, label, role, home}` for a program member, `null` for everyone else. */
function programOf(row) {
  const program = row.program;
  if (!program || typeof program !== 'object' || Array.isArray(program)) return NO_PROGRAM;
  const out = { id: program.id, label: program.label, role: program.role };
  // `home` is the machine that owns the program (the claim stamp); absent is not the same as
  // empty, so the key is omitted rather than nulled when the row does not carry one.
  if (program.home !== undefined && program.home !== null && program.home !== '') out.home = program.home;
  return out;
}

/**
 * The route's body -> the tool's `by:'title'` answer:
 *
 *   { ok, by: 'title', results: [{id, title, machine, machineName, status, program}],
 *     searched: [{machine, machineName, status}] }
 *
 * `searched` is the route's per-machine leg census (`machines`), renamed to the row field names, so
 * a caller can see which machines answered and which timed out (`partial`). A failed request
 * (`{ok:false, reason}`) answers the empty envelope plus its `reason`.
 */
function mapFleetSearchResponse(body, { reason = '' } = {}) {
  const payload = body && typeof body === 'object' ? body : {};
  const rows = Array.isArray(payload.results) ? payload.results : [];
  const machines = Array.isArray(payload.machines) ? payload.machines : [];
  const failed = payload.ok === false || Boolean(reason);
  const searched = machines.map((entry) => ({
    // The census leg's `machine` is the id, a machine-readable key — the label rides
    // `machineName` beside it.
    machine: String((entry || {}).machine_id || ''), /* machine-id-ok: the leg census key is the machine id */
    machineName: machineLabelOf(entry, (entry || {}).machine_id),
    status: String((entry || {}).status || ''),
  }));
  const results = failed ? [] : rows.map((row) => ({
    id: idOf(row),
    title: titleOf(row),
    machine: machineIdOf(row, machines), /* machine-id-ok: the row's machine id is the join key; the label rides `machineName` */
    machineName: machineNameOf(row, machines),
    status: row.status === undefined || row.status === null ? null : String(row.status),
    program: programOf(row),
  }));
  return {
    ok: !failed,
    by: 'title',
    results,
    searched,
    ...(failed ? { reason: String(payload.reason || reason || 'ctm_api_unavailable') } : {}),
  };
}

/**
 * `memda_search_sessions({ by: 'title' })` — search session TITLES on every machine in the pool.
 *
 * `request` is the transport, looked up on THIS module object at call time so a test can stub it
 * (the same seam memory/session-pool.js uses for the hub bridge).
 */
async function searchSessionsByTitle({ query, limit, env, request } = {}) {
  const bounded = boundedLimit(limit);
  const transport = typeof request === 'function' ? request : api.requestFleetSearch;
  const body = await transport({ query, limit: bounded, env });
  return mapFleetSearchResponse(body, { reason: body && body.ok === false ? String(body.reason || 'ctm_api_unavailable') : '' });
}

const api = {
  TITLE_SEARCH_TIMEOUT_MS,
  requestFleetSearch,
  mapFleetSearchResponse,
  searchSessionsByTitle,
  // Exported for the unit test's own assertions; not part of the tool surface.
  programOf,
};

module.exports = api;
