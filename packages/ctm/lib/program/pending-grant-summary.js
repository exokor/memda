'use strict';

// The in-memory
// summary of ONE session's PENDING grants — the box's own answer to "does this EM have a grant the
// owner has not answered yet?".
//
// THE SHAPE. ONE map, built ONCE at boot and never by a reader, and kept in step by the committed
// grant WRITES themselves. It is the same trick lib/program/owner-questions.js#openSummary plays for
// open questions (there the map is materialized lazily and spliced by open/close; here the build is
// forced at boot and every transition splices).
//
// WHERE THE ONE SELECT RUNS (and why it is not a request-zone violation). Every reader here sits on a
// broadcast/hot path: the WS status overlay (`lib/session-status-runtime.js#ownerQuestionOverlay`,
// wired at server/init/07.js#pendingGrantCount) and the session-list payload row
// (server/parts/44-session-payload.js#_pendingGrantsSpread) are both built INSIDE
// `runInRequestZone({method:'WS', pathname:'/ws/message'})` (server/init/08.js), and every HTTP route
// is a request zone too (lib/main-db-census.js) — where a synchronous main-DB read is REFUSED
// (`throw` mode) and recorded as a `WS /ws/message … program_grants` violation (`budget` mode).
//
// So the map is built OFF the request path, ONCE: `warm()`/`refresh()` run through the injected
// `deps.outsideRequestZone` runner (production: lib/main-db-census.js#runOutsideRequestZone), and
// lib/api/programs/parts/03-register.js#warmPendingGrantSummary calls `refresh()` once at boot (the
// boot path, server/init/14.js — boot is not a request zone). From then on NO reader issues the
// SELECT: readers only hold a Map, and a committed write splices the changed row into or out of it in
// memory (`track`, reached through `wrapStore` — the one store seam every committed grant write passes
// through). A rebuild only ever runs through the outside-request-zone runner, so it can never be
// refilled on a request thread. (Not a read-pool hop either: the readers are synchronous broadcast
// builders and the map is a bounded pending-row projection.)
//
// THE RULE . `summary(id)` lists only rows whose `requested_by` is exactly that session id, still
// `pending`, and not yet expired, oldest first. Expiry is judged AT READ TIME (`pendingWindowExpired`
// plus the row's own `expires_at`), so a spliced-in row that ages out of its window disappears with no
// write and no SQL. A lane never REQUESTS a grant — its id is never any row's `requested_by` — so a
// lane row always spreads nothing. Nothing here throws: a missing table and an unreadable one
// both answer [], and a row with no grants spreads nothing, so its payload row stays byte-identical to
// the earlier one.
//
// Pure and DI-only (the injected `db`/`now` are the whole world), so a unit test drives a real temp
// handle — or a counting fake — with no server, no port, no timer and no wall clock.

/**
 * The SAME rule as the store's
 * own `pendingDeadlineMs` — a pending row's own 24 h window (`pending_until`, or `created_at` + 24 h for
 * a legacy row) lives in the leaf ./grant-clocks, so the card surface and the store judge it identically.
 */
const { pendingWindowExpired } = require('./grant-clocks');

/** One row per PENDING grant, oldest first. */
// `SELECT *`: pending_until is ensured lazily by the store (v66 ENSURE_ONLY_GRANT_COLUMNS), so naming it
// would blind the summary on a not-yet-reconciled table; a missing column reads as a legacy row .
const PENDING_GRANTS_SQL = "SELECT * FROM program_grants WHERE state = 'pending' ORDER BY created_at ASC, id ASC";

function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** One field from a row that may be camelCase (a write's args) or snake_case (a raw SQL row). */
function fieldOf(row, camel, snake) {
  const source = row && typeof row === 'object' ? row : {};
  return source[camel] === undefined ? source[snake] : source[camel];
}

/**
 * A row's `target` object: the stored `target_json` parsed, or `{}` when it is blank, not JSON, or
 * JSON that is not an object (a card renders "no target" rather than a parse fault).
 */
function targetOf(raw) {
  const source = text(raw);
  if (!source) return {};
  try {
    const parsed = JSON.parse(source);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    /* expected: a `target_json` written by an older or foreign writer may not be JSON at all */
    return {};
  }
}

/** `expires_at` in ms, or NaN when it is blank/unparseable — which is NOT "expired" (see below). */
function expiresAtMs(value) {
  const at = Date.parse(text(value));
  return Number.isFinite(at) ? at : NaN;
}

/**
 * The in-memory pending-grant summary. See the header for the contract.
 * @param {object} deps
 * @param {object|Function} deps.db a READ handle, or a getter returning one (the shape
 *   lib/program/grants.js itself takes)
 * @param {Function} [deps.now] () => ms; the expiry clock (defaults to Date.now)
 * @returns {{summary: (sessionId: string) => Array, count: (sessionId: string) => number,
 *   warm: () => void, track: (change: object) => void, wrapStore: (mutate: Function) => Function,
 *   invalidate: () => void, refresh: () => void}}
 */
function createPendingGrantSummary(deps = {}) {
  function nowValue() {
    const value = typeof deps.now === 'function' ? deps.now() : Date.now();
    const at = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(at) ? at : Date.now();
  }

  /** The ONE read the map is built from. Never throws; see the dispositions below. */
  function readRows() {
    let db = null;
    try {
      db = typeof deps.db === 'function' ? deps.db() : deps.db;
    } catch {
      /* expected: no core handle yet (a caller configured before the db opened) — nothing pending */
      return [];
    }
    if (!db || typeof db.prepare !== 'function') return [];
    try {
      return db.prepare(PENDING_GRANTS_SQL).all() || [];
    } catch (error) {
      if (/no such table/i.test(text(error && error.message))) {
        /* expected: no program_grants table yet (a database that never ran a program) — nothing pending */
        return [];
      }
      // REPORT: an unreadable table answers "nothing pending" for this build rather than throwing the
      // caller away; the build happens once, so one bad read costs the one map (see warm()).
      console.error('[pending-grant-summary] pending grants read failed:', (error && error.message) || error);
      return [];
    }
  }

  // ONE map serves every reader (the payload row field and the status overlay's count) AND carries the
  // write-path splices, so neither a reader nor a writer ever queries after the boot build.
  let summaries = null;

  // The row, carrying the pending clock as well (`pending_until`/`created_at`) so expiry can be
  // judged at READ time. Only the five fields are ever handed to a caller (see summary()).
  function project(raw) {
    return {
      id: text(fieldOf(raw, 'id')),
      requested_by: text(fieldOf(raw, 'requestedBy', 'requested_by')).trim(),
      action: text(fieldOf(raw, 'action')),
      target: targetOf(fieldOf(raw, 'targetJson', 'target_json')),
      expires_at: text(fieldOf(raw, 'expiresAt', 'expires_at')),
      created_at: text(fieldOf(raw, 'createdAt', 'created_at')),
      pending_until: fieldOf(raw, 'pendingUntil', 'pending_until') === undefined ? null : fieldOf(raw, 'pendingUntil', 'pending_until'),
    };
  }

  /** The SQL order: `created_at ASC, id ASC` (both TEXT — ISO strings sort chronologically). */
  function byOldest(a, b) {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  }

  // THE build — the ONE statement this module issues, and it runs exactly once per instance (warm()).
  function buildMap() {
    summaries = new Map();
    for (const raw of readRows()) {
      const row = project(raw);
      if (!row.id || !row.requested_by) continue;
      const list = summaries.get(row.requested_by) || [];
      list.push(row);
      summaries.set(row.requested_by, list);
    }
    for (const list of summaries.values()) list.sort(byOldest);
    return summaries;
  }

  // The map. Built once (warm(), at boot) — a reader here NEVER issues the SELECT; the defensive
  // `if (!summaries)` covers a caller that never called warm() (a unit test), never a request path.
  function summaryMap() {
    if (!summaries) buildMap();
    return summaries;
  }

  /**
   * Boot (lib/api/programs/parts/03-register.js#configure, via server/init/14.js): build the map ONCE,
   * through the injected outside-request-zone runner — never inside a request zone. Idempotent: a
   * second call is a Map lookup (the build only runs while `summaries` is unset).
   */
  function warm() {
    if (summaries) return;
    const run = typeof deps.outsideRequestZone === 'function' ? deps.outsideRequestZone : (fn) => fn();
    run(() => summaryMap());
  }

  /** A committed PENDING row, spliced in oldest-first (matching what a rebuild would have produced). */
  function spliceIn(row) {
    const map = summaries; // read the field directly: a WRITE must never trigger the SELECT
    if (!map || !row.id || !row.requested_by) return;
    const list = (map.get(row.requested_by) || []).filter((existing) => existing.id !== row.id);
    list.push(row);
    list.sort(byOldest);
    map.set(row.requested_by, list);
  }

  /** A committed row that has LEFT the pending state: dropped from whichever session holds it. */
  function spliceOut(id) {
    const map = summaries;
    const key = text(id);
    if (!map || !key) return;
    for (const [sessionKey, list] of map) {
      const next = list.filter((row) => row.id !== key);
      if (next.length === list.length) continue;
      if (next.length) map.set(sessionKey, next);
      else map.delete(sessionKey);
      return;
    }
  }

  /** is this pending row still live at `at`? Both clocks are judged here, at read time. */
  function isLive(row, at) {
    if (pendingWindowExpired(row, at)) return false;
    const expiresAt = expiresAtMs(row.expires_at);
    // An UNPARSEABLE expiry is not treated as expired — the owner can still see a grant whose clock
    // could not be read, which is the safe direction for a "waiting on you" surface.
    return !(Number.isFinite(expiresAt) && expiresAt <= at);
  }

  function liveRows(sessionId) {
    const list = summaryMap().get(text(sessionId).trim());
    if (!list) return [];
    const at = nowValue();
    return list.filter((row) => isLive(row, at));
  }

  /** this session's pending grants, oldest first — never a query after the boot build. */
  function summary(sessionId) {
    return liveRows(sessionId).map((row) => ({
      id: row.id,
      action: row.action,
      target: row.target,
      expires_at: row.expires_at,
      created_at: row.created_at,
    }));
  }

  function count(sessionId) {
    return liveRows(sessionId).length;
  }

  /**
   * A committed grant write, applied to the map IN MEMORY — never a SELECT. It is reached through
   * `wrapStore` below, which is what the caller (lib/api/programs/parts/03-register.js#configure)
   * hands the grants store, so it receives the op, its args and the store's own result.
   *
   *   programGrantCreate (state pending)  → ADD the row the write just inserted
   *   programGrantSetState Consume → DROP the row (approved denied revoked expired * consumed); a setState that STAYS pending is the
   *                                         re-attestation of a row already in the map and touches no
   *                                         projected field, so it is a no-op.
   *
   * When the map was never warmed (a caller that configured but never booted) this does nothing and
   * the next build — which is still off the request path — reads the committed row from SQL.
   */
  function track(change) {
    if (!change || typeof change !== 'object') return;
    const op = change.op;
    const args = change.args && typeof change.args === 'object' ? change.args : {};
    const result = change.result && typeof change.result === 'object' ? change.result : {};
    if (op === 'programGrantCreate') {
      const state = args.state === undefined || args.state === null ? 'pending' : String(args.state);
      if (state !== 'pending') return;
      const id = result.id === undefined || result.id === null ? args.id : result.id;
      spliceIn(project({
        id,
        requestedBy: args.requestedBy,
        action: args.action,
        targetJson: args.targetJson,
        expiresAt: args.expiresAt,
        createdAt: args.createdAt,
        pendingUntil: args.pendingUntil,
      }));
      return;
    }
    if (op === 'programGrantSetState' || op === 'programGrantConsume') {
      if (op === 'programGrantSetState' && String(args.state) === 'pending') return; // re-attestation
      spliceOut(args.id);
    }
  }

  /**
   * THE store seam: wrap a grants `mutate` so EVERY committed grant write splices the
   * map in memory before its result is handed back. lib/program/grants.js:785 funnels
   * programGrantCreate / programGrantSetState / programGrantConsume through whatever `store` its caller
   * provides, so wiring this in covers every transition; the result is passed through untouched, and a
   * rejection propagates exactly as before (the map is then simply untouched — `track` never ran).
   *
   * @param {Function} mutate the owner mutation (lib/api/programs/parts/03-register.js#programMutate)
   * @returns {Function} the same shape, with the in-memory splice on the way back
   */
  function wrapStore(mutate) {
    return async (op, args) => {
      const result = await mutate(op, args);
      track({ op, args, result });
      return result;
    };
  }

  /**
   * LEGACY / REPAIR ONLY: drop the map so the NEXT build re-reads from SQL. It exists for a caller
   * that mutated `program_grants` behind this module's back (tests/program-grants-renewal.test.js).
   * NO PRODUCTION PATH CALLS IT — the boot build (`warm`) plus the write-path splices (`track`) are
   * what keep the map correct, and a call from a request handler would put the SELECT back on the
   * request thread, which is the exact violation this module was changed to remove.
   */
  function invalidate() {
    summaries = null;
  }

  /**
   * Rebuild the map NOW through the injected `deps.outsideRequestZone` runner (production:
   * lib/main-db-census.js#runOutsideRequestZone). Every rebuild that runs SQL goes through here — the
   * boot warm (lib/api/programs/parts/03-register.js#warmPendingGrantSummary) and any explicit
   * refresh — so the status overlay's count on `/ws/message op=all` never runs PENDING_GRANTS_SQL
   * inside a request zone. This is cache maintenance a write STARTS, never data that write's own
   * response depends on.
   */
  function refresh() {
    summaries = null;
    const run = typeof deps.outsideRequestZone === 'function' ? deps.outsideRequestZone : (fn) => fn();
    run(() => summaryMap());
  }

  return { summary, count, warm, track, wrapStore, invalidate, refresh };
}

module.exports = { createPendingGrantSummary, PENDING_GRANTS_SQL, targetOf };
