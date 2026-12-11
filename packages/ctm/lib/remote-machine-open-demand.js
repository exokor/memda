'use strict';

// A bounded OPEN
// DEMAND for the post-create catalog refresh.
//
// WHY. Between the periodic openers being off and the mesh admission rules, the hub's only remaining
// control-link opener for an uplink-only box is the ONE fire-and-forget catalog refresh right after a
// forwarded create (`lib/remote-machine-create/parts/03-send-frame.js` `_refreshCatalog` ->
// `.../02-peer-credential.js` `refreshCatalog`). Nothing retried it and the reach route-change
// listener only re-aimed links that already existed. So an ordinary create whose refresh read
// the registry BEFORE the box's uplink went live (`machine_unreachable`) simply lost the open — the
// hub then held no control link and no permission card ever reached the owner.
//
// WHAT THIS IS. Not a new dial path and not a retry loop. It is a BOUNDED, SINGLE-USE record that an
// owner demand (the forwarded create) is outstanding for one machine:
//
//   * recorded ONLY when the post-create `fetchCatalog` resolves `machine_unreachable` or
//     `machine_unknown` (a `disabled` row is an admission refusal, never a demand);
//   * immediately re-checked ONCE with a FRESH registry read (bypassing the catalog snapshot) so a
//     route that went live between the refresh's read and the recording is not missed;
//   * otherwise consumed by the NEXT `onRouteChange({live:true, instanceId})` for that machine, and
//     the fetch then runs through the UNCHANGED catalog gates (`enabled`, `reachable`, `openLink`);
//   * dropped on expiry (checked lazily — no timer), and NEVER renewed by a `live:false` event;
//   * at most ONE in-flight fetch per demand: a re-check in flight blocks the route-change leg, so a
//     race can never open the link twice.
//
// Both consuming legs now read the FRESH row via `deps.readRegistryRow(id)`
// and hand THAT ROW OBJECT to `fetchCatalog` — never the bare id. `fetchCatalog(id)` resolves the id
// through `_findMachine`, which reads the catalog's 2 s `machineRows()` snapshot
// (lib/remote-machine-catalog/parts/02-last-good.js:818); a snapshot taken before the route went live
// is still `unreachable`, so an id-fetch could open nothing even on the leg that was supposed to fix
// it. `fetchCatalog` passes an object through unchanged and `_fetchCatalogInner`
// accepts a row object, so a reachable FRESH row is dialled directly.
//
// A LEAF: node built-ins plus `lib/reach-links.js` (also a leaf). Everything that could reach back
// into the catalog or the registry — `fetchCatalog`, the fresh registry row read, the clock, the log —
// is INJECTED by the caller (`lib/remote-machine-create/parts/02-peer-credential.js`), so this module
// closes no lib/** dependency cycle and is trivially unit-testable. The subscription is wired ONCE at
// load, the same shape as lib/remote-machine-link.js:344-347.

/** How long a recorded demand stays consumable. */
const OPEN_DEMAND_TTL_MS = 120000;

/** The demand's own state machine: 'pending' -> 'checking' -> consumed, or 'pending' until expiry. */
const FETCH_TRIGGERS = Object.freeze(['machine_unreachable', 'machine_unknown']);

function _string(value, max = 160) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** machineId -> { expiresAt, deps, state }. In-memory on purpose: a demand dies with the process. */
const _demands = new Map();
let _routeUnsubscribe = null;

function _now(deps) {
  try {
    return Number(typeof deps.now === 'function' ? deps.now() : Date.now()) || 0;
  } catch {
    return 0; // expected: a faulty clock must not fail a demand
  }
}

/** One log line per record/fulfil/expire — never the command text, just the machine id. */
function _log(deps, line) {
  try {
    if (deps && deps.log && typeof deps.log.log === 'function') deps.log.log(line);
    else console.log(line);
  } catch {
    // expected: a logging fault must never fail a demand
  }
}

function _expired(entry, deps) {
  return !!entry && _now(deps) >= Number(entry.expiresAt || 0);
}

/** Is this registry row dialable? The catalog's own two gates, read on the FRESH row. */
function _reachable(row) {
  return !!row && row.enabled !== false && _string(row.health, 40) === 'reachable';
}

function _runFetch(deps, target) {
  // The fetch is the caller's catalog call, INJECTED — never a global `fetch`, so this module has no
  // dial of its own (and no env-proxy surface): `run` is `deps.fetchCatalog`. `target` is an ID (the
  // post-create refresh) or a FRESH row OBJECT (the two demand legs, so the catalog never re-reads the
  // stale snapshot) — passed through AS IS; `fetchCatalog`/`_fetchCatalogInner` accept both.
  const run = deps && deps.fetchCatalog;
  if (typeof run !== 'function') return Promise.resolve(null);
  try {
    return Promise.resolve(run(target)).catch(() => {
      // expected: a catalog/fetch fault is the caller's to report; the demand path only needs "no
      // result", so a rejected fetch resolves null here and never rejects out of the demand.
      return null;
    });
  } catch {
    return Promise.resolve(null); // expected: a synchronous fetch fault must never fail the demand accounting
  }
}

/**
 * Consume the demand (single-use) and run `fetchCatalog` ONCE through the unchanged gates, on the
 * FRESH row (`row`) — never the id — so the catalog cannot answer from the stale snapshot. A failed
 * dial is logged once and is NEVER re-recorded (single-use, no loop).
 */
function _consume(id, entry, via, row) {
  entry.state = 'consumed';
  _demands.delete(id);
  return _runFetch(entry.deps, row).then((result) => {
    if (result && result.ok === false) {
      _log(entry.deps, `[machine-open-demand] open failed machine=${id} via=${via} code=${_string(result.code, 40) || 'unknown'}`);
      return;
    }
    _log(entry.deps, `[machine-open-demand] fulfilled machine=${id} via=${via}`);
  });
}

/**
 * The ONE leg body both consumers share: read the FRESH registry row once, then either consume (the
 * fresh row is reachable — dial that row object) or go back to pending for the route-change event.
 * `state:'checking'` is set synchronously, so a route change that arrives while the read is in flight
 * is skipped — that is the "no double open" rule. `via` names the owning leg.
 */
function _recheck(id, entry, via) {
  if (entry.state !== 'pending') return;
  entry.state = 'checking';
  const deps = entry.deps;
  const read = deps && deps.readRegistryRow;
  Promise.resolve()
    .then(() => (typeof read === 'function' ? read(id) : null))
    .then((row) => {
      if (_reachable(row)) return _consume(id, entry, via, row);
      entry.state = 'pending';
      if (_expired(entry, deps)) {
        _demands.delete(id);
        _log(deps, `[machine-open-demand] expired machine=${id}`);
        return undefined;
      }
      _log(deps, `[machine-open-demand] awaiting route machine=${id} via=${via}`);
      return undefined;
    })
    .catch((error) => {
      // REPORT: a faulty reader leaves the demand pending for the route-change leg, never a throw.
      entry.state = 'pending';
      _log(deps, `[machine-open-demand] re-check failed machine=${id} via=${via}: ${(error && error.message) || String(error)}`);
    });
}

/**
 * Record a bounded open demand for `machineId` and immediately re-check it once.
 *
 * @param {string} machineId
 * @param {{fetchCatalog?:Function, readRegistryRow?:Function, now?:Function, log?:object}} [deps]
 * @returns {boolean} true iff a demand was recorded
 */
function record(machineId, deps = {}) {
  const id = _string(machineId, 160);
  if (!id) return false;
  const expiresAt = _now(deps) + OPEN_DEMAND_TTL_MS;
  const entry = { expiresAt, deps, state: 'pending' };
  _demands.set(id, entry);
  _log(deps, `[machine-open-demand] recorded machine=${id} expiresAt=${expiresAt}`);
  _recheck(id, entry, 'fresh-read');
  return true;
}

/**
 * The post-create refresh: run `fetchCatalog` once, and record a demand only if it resolved
 * `machine_unreachable` / `machine_unknown`. The ID is passed through — this IS the catalog read whose
 * staleness the demand exists to recover from.
 */
function refreshAfterCreate(machineId, deps = {}) {
  const id = _string(machineId, 160);
  if (!id) return;
  _runFetch(deps, id).then((result) => {
    if (!result || result.ok === true) return;
    if (!FETCH_TRIGGERS.includes(_string(result.code, 40))) return;
    record(id, deps);
  });
}

/**
 * The ONE route-change listener: a LIVE event for a machine with a pending demand consumes it — but
 * only after the SAME fresh-row read, so the fetch dials the live row, not the stale snapshot.
 */
function _onRouteChange(event) {
  // A dead event never renews a demand, and never opens anything.
  if (!event || event.live !== true) return;
  const id = _string(event.instanceId, 160);
  if (!id) return;
  const entry = _demands.get(id);
  if (!entry) return;
  // A re-check is already in flight for this demand — it owns the one fetch (no double open).
  if (entry.state !== 'pending') return;
  if (_expired(entry, entry.deps)) {
    _demands.delete(id);
    _log(entry.deps, `[machine-open-demand] expired machine=${id}`);
    return;
  }
  _recheck(id, entry, 'route-change');
}

/** Subscribe ONCE (lib/remote-machine-link.js:344-347's shape). Deliberately never unsubscribes. */
function _wireRouteChange() {
  if (_routeUnsubscribe) return;
  let links = null;
  try {
    links = require('./reach-links');
  } catch {
    return; // expected: no reach-link store in this process ⇒ no route to consume
  }
  if (!links || typeof links.onRouteChange !== 'function') return;
  _routeUnsubscribe = links.onRouteChange(_onRouteChange);
}
_wireRouteChange();

/**
 * Test seam: drop every demand and the ONE subscription, then put exactly one back — module state
 * outlives the call (the same contract as lib/remote-machine-link.js's `_resetForTests`).
 */
function _resetOpenDemandsForTests() {
  _demands.clear();
  if (_routeUnsubscribe) {
    try { _routeUnsubscribe(); } catch { /* expected: teardown */ }
  }
  _routeUnsubscribe = null;
  _wireRouteChange();
}

module.exports = {
  OPEN_DEMAND_TTL_MS,
  refreshAfterCreate,
  record,
  _resetOpenDemandsForTests,
  // Test-only reads: the pending ids and one entry's expiry, so a case can assert "consumed once".
  _pendingIdsForTests: () => [..._demands.keys()],
  _entryForTests: (machineId) => _demands.get(_string(machineId, 160)) || null,
};
