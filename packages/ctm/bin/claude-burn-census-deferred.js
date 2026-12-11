'use strict';
/** The leads the policy-drift pass has left stuck on a stale compaction
 *  policy — census table P's `deferred`.
 *
 *  The drift relaunch (`lib/lead-policy-drift-relaunch.js`) never relaunches against the gate, and the owner's
 *  5-minute idle floor stands, so a lead the pass cannot reach (a background shell, a foreground tab,
 *  a running turn) can sit on a stale window indefinitely. Nothing is stopped automatically.
 *  This table only makes the deferral VISIBLE, with the protections that caused it, the
 *  applied->expected window pair, and the spend since the first deferral, so the owner can decide.
 *
 *  It lives in its own file because `bin/claude-burn-census.js` is at its 1500-line file-size budget;
 *  the census `require`s it. Injection only, exactly like the drift pass it reads: the caller hands
 *  over the census's own `parseDiagnosticTs` / `pyRound` / `roleLookup` / `numberOrZero` / `maps.a2c`,
 *  so table P keeps ONE timestamp rule, ONE rounding rule and ONE session-identity rule — nothing here
 *  re-implements them, and the definitions cannot drift apart.
 *
 *  READ-ONLY: the only DB handle it touches is the census's existing read-only telemetry.db, and the
 *  only statements it prepares are SELECTs.
 */

/** The four events the drift pass writes (`lib/lead-policy-drift-relaunch.js`). `lead-policy-drift`
 *  carries the applied/expected window pair (`{case, applied_window, expected_window}`),
 *  `lead-policy-relaunch-deferred` carries `{protections}`, `lead-policy-relaunch` carries
 *  `{attempt, started}` — and only `started:true` is a relaunch — and `lead-policy-drift-gave-up`
 *  carries `{attempts}`: a session the pass gave up on is still stuck, so its rows are read here too
 *  (its deferral is what lists it). */
const DEFERRED_EVENTS = Object.freeze([
  'lead-policy-drift',
  'lead-policy-relaunch-deferred',
  'lead-policy-relaunch',
  'lead-policy-drift-gave-up',
]);

/** The visibility floor: a deferral younger than this is ordinary gate churn (a foreground tab, a
 *  turn in flight), not a policy that has been stuck for half an hour. */
const DEFERRED_MIN_MS = 30 * 60 * 1000;

/** `details[key]` as a finite number (a numeric string counts — a payload round-tripped through JSON
 *  may carry one); anything else is null, so a window is never fabricated from a payload that does
 *  not carry one. Mirrors the census's own `policyWindow`, for the drift row's two window fields. */
function detailWindow(details, key) {
  const raw = details && typeof details === 'object' ? details[key] : null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The `protections` array of a `lead-policy-relaunch-deferred` payload, strings only. */
function protectionsOf(details) {
  if (!details || typeof details !== 'object' || !Array.isArray(details.protections)) return [];
  return details.protections.filter((protection) => typeof protection === 'string');
}

/** A `lead-policy-relaunch` row that actually relaunched. A `started:false` row is a SPENT
 *  attempt (`park` succeeded, `start` returned false — `lib/lead-policy-drift-relaunch.js` counts it
 *  as a deferral), so it resolves nothing: that session is still stuck on its old window. */
function isRelaunch(row) {
  return row.event === 'lead-policy-relaunch' && row.details !== null && row.details.started === true;
}

/**
 * The four events' rows per CTM session id (the id the writer stamps: server/init/04.js's
 * `addSessionDiagnostic(ctmSessionId, ...)`), oldest first, as `{event, ms, details}`. A row whose
 * `created_at` cannot be parsed is dropped — it cannot be ordered against a deferral — and a
 * `details_json` that is not an object reads as null (no payload, never a guessed one).
 * @param {object} telemetry  an open, read-only telemetry.db handle
 * @param {{parseTs: (text: unknown) => (number|null)}} deps  the census's `parseDiagnosticTs`
 */
function loadDeferredRows(telemetry, { parseTs }) {
  const placeholders = DEFERRED_EVENTS.map(() => '?').join(',');
  const stmt = telemetry.prepare(
    `select session_id, event, details_json, created_at from session_diagnostics where event in (${placeholders})`,
  );
  const bySession = new Map();
  for (const row of stmt.iterate(...DEFERRED_EVENTS)) {
    const ms = parseTs(row.created_at);
    if (ms === null) continue;
    let details = null;
    try {
      details = JSON.parse(row.details_json);
    } catch {
      /* expected: a details_json mid-write or not JSON — the row reads as carrying no payload */
      details = null;
    }
    const session = row.session_id === null || row.session_id === undefined ? '' : String(row.session_id);
    if (!bySession.has(session)) bySession.set(session, []);
    bySession.get(session).push({
      event: row.event,
      ms,
      details: details && typeof details === 'object' ? details : null,
    });
  }
  for (const rows of bySession.values()) rows.sort((a, b) => a.ms - b.ms);
  return bySession;
}

/**
 * One session's current stale-policy EPISODE, or null when it has nothing to list.
 *
 * The episode reading: the episode is what happened AFTER the last successful relaunch
 * (`lead-policy-relaunch {started:true}`), and its `first_deferred_at` is the first deferral since
 * then. A `started:false` attempt does not start one: it is a spent attempt, and the
 * session is exactly as stuck as it was before. A session that relaunched and was deferred again
 * later is therefore listed on the LATER, still-open episode — the literal "first deferral ever"
 * reading would hide it forever behind a relaunch it already had.
 *
 * `relaunched_at` is the successful relaunch that RESOLVES the episode's deferral. By construction
 * there is none inside an episode — a successful relaunch after the first deferral would itself be
 * the episode's start — so every row that is listed carries `relaunched_at: null`, the
 * listing condition ("now - first_deferred_at >= 30 min and relaunched_at is null"). It is computed
 * rather than hard-coded, so the two sides of that rule cannot drift apart.
 * @param {Array<{event: string, ms: number, details: object|null}>} rows  one session's, oldest first
 * @returns {{firstMs: number, relaunchedMs: (number|null), driftDetails: (object|null),
 *   protections: string[]}|null}
 */
function episodeFor(rows) {
  let episodeStart = null;
  for (const row of rows) if (isRelaunch(row)) episodeStart = row.ms;
  const episode = episodeStart === null ? rows : rows.filter((row) => row.ms > episodeStart);
  const first = episode.find((row) => row.event === 'lead-policy-relaunch-deferred');
  if (first === undefined) return null;
  const resolved = episode.find((row) => row.ms > first.ms && isRelaunch(row));
  const deferrals = episode.filter((row) => row.event === 'lead-policy-relaunch-deferred');
  const last = deferrals[deferrals.length - 1];
  // The window pair comes from the newest `lead-policy-drift` row of the episode at or before its
  // first deferral: that is the drift the deferrals answer, and a window change writes a new row.
  let driftDetails = null;
  for (const row of episode) {
    if (row.ms > first.ms) break;
    if (row.event === 'lead-policy-drift') driftDetails = row.details;
  }
  return {
    firstMs: first.ms,
    relaunchedMs: resolved ? resolved.ms : null,
    driftDetails,
    protections: protectionsOf(last.details),
  };
}

/**
 * The CTM session id a usage row belongs to, by the same rule every other table uses: the id itself
 * when it is already a CTM id, else the `agent_session_id` -> `ctm_session_id` map (`maps.a2c`), so a
 * call stamped with the provider's own session id is still counted.
 */
function ctmOf(sessionId, maps) {
  return maps.a2c.has(sessionId) ? maps.a2c.get(sessionId) : sessionId;
}

/**
 * The spend of every listed session at or after its first deferral: `{usd, calls}` per CTM id.
 * Only Claude calls count (`model like 'claude-%'`) — another provider's tokens are not
 * this policy's burn. The candidate sessions' provider ids are folded into the query so SQLite can
 * use its `(session_id, ts, call_key)` index instead of scanning the window.
 */
function spendSince(usage, maps, candidates, numberOrZero) {
  const wanted = new Set(candidates.keys());
  for (const [provider, ctm] of maps.a2c) if (candidates.has(ctm)) wanted.add(provider);
  const spend = new Map();
  if (wanted.size === 0) return spend;
  const list = [...wanted];
  const floor = Math.min(...[...candidates.values()].map((candidate) => candidate.firstMs));
  const stmt = usage.prepare(
    "select session_id, ts, cost_micros from usage_calls where model like 'claude-%' and ts >= ? "
    + `and session_id in (${list.map(() => '?').join(',')})`,
  );
  for (const row of stmt.iterate(floor, ...list)) {
    const session = ctmOf(row.session_id, maps);
    const candidate = candidates.get(session);
    if (!candidate || numberOrZero(row.ts) < candidate.firstMs) continue;
    const entry = spend.get(session) || { usd: 0, calls: 0 };
    entry.usd += numberOrZero(row.cost_micros) / 1e6;
    entry.calls += 1;
    spend.set(session, entry);
  }
  return spend;
}

/**
 * Table P's `deferred` rows. `bySession` is `loadDeferredRows`' map and `now` the
 * run's clock (`--now-ms`, or `Date.now()`). Sorted by `usd_since_first_deferral` desc, ties by
 * session id; the census's single `canonicalize()` sorts the keys on the way out.
 * @param {{usage: object, maps: object, bySession: Map, now: number, pyRound: Function,
 *   roleLookup: Function, numberOrZero: Function}} deps
 * @returns {Array<object>}
 */
function tableDeferred({ usage, maps, bySession, now, pyRound, roleLookup, numberOrZero }) {
  const candidates = new Map();
  for (const [session, rows] of bySession) {
    const episode = episodeFor(rows);
    if (episode === null) continue;
    if (episode.relaunchedMs !== null) continue;
    if (now - episode.firstMs < DEFERRED_MIN_MS) continue;
    candidates.set(session, episode);
  }
  const spend = spendSince(usage, maps, candidates, numberOrZero);
  const rows = [];
  for (const [session, episode] of candidates) {
    const paid = spend.get(session) || { usd: 0, calls: 0 };
    rows.push({
      session: session.slice(0, 8),
      title: maps.title.get(ctmOf(session, maps)) || '',
      role: roleLookup(session, maps),
      applied_window: detailWindow(episode.driftDetails, 'applied_window'),
      expected_window: detailWindow(episode.driftDetails, 'expected_window'),
      first_deferred_at: new Date(episode.firstMs).toISOString(),
      last_protections: episode.protections,
      usd_since_first_deferral: pyRound(paid.usd),
      calls_since_first_deferral: paid.calls,
      relaunched_at: null,
    });
  }
  rows.sort((a, b) => (b.usd_since_first_deferral - a.usd_since_first_deferral)
    || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
  return rows;
}

module.exports = {
  DEFERRED_EVENTS,
  DEFERRED_MIN_MS,
  loadDeferredRows,
  tableDeferred,
};
