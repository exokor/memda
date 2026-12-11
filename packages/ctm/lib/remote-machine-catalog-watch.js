'use strict';

// The hub catalog's WATCH POLICY — "hold one standing watch per reachable box, and skip the periodic
// list while that box's own stream is current".
//
// Measured what this removes: 99.2% of the hub's steady control-link bytes to a box were SOLICITED
// full lists (the 15 s probe sweep asking `list`), while the same socket already carried the box's
// own `sessions`/`sessions-delta` broadcasts into the catalog. The strategy is K8s's list-then-watch,
// not a cheaper poll: seed once with a `list`, then follow the stream; re-list only when
// the link's cursor is unusable.
//
//   One watch per ENABLED machine whose health is `reachable`/`restarting` (one held catalog
//        user, so the 60 s idle close cannot fire while the machine is up); released for everything
//        else, including a listed control link whose machine is no longer enabled (the leak guard).
//   Currency is `isSessionStreamCurrent(link)` — per SOCKET, never `listSeq` compared
//        across box processes.
//   The periodic callers (probe sweep `refreshAll`, hub-bridge mesh reconcile) call
//        `refreshIfStale`; every explicit-fresh caller (link hello, post-create, relayed kill, bridge
//        ownership miss) keeps calling `fetchCatalog` directly.
//   Health still belongs to the HTTP probe: an `unreachable`/`unknown` machine is never dialled
//        here, and the stream never sets health.
//
// This module also
// owns the ambient SWEEP ORCHESTRATION (`refreshScoped`, the body behind the catalog's `refreshAll`) —
// resolve the admitted-target scope FIRST, reconcile the watches for exactly that scope, then refresh
// each reachable machine in it, re-reading the live admission immediately before the dial, the watch
// hold and the fetch. It lives here rather than in lib/remote-machine-catalog.js because that file is
// at its line cap, and because the whole sweep is pure DI: the enabled rows, the change notifier, the
// reporter and the two scope helpers all arrive injected, so this module still requires NOTHING.
//
// DEPENDENCY DIRECTION: this module requires NOTHING — the link API, the catalog readers and the
// catalog fetch all arrive as INJECTED deps from lib/remote-machine-catalog.js (which requires THIS
// module, so a require back would close a lib/** cycle). Callers that inject nothing get today's
// behaviour exactly: a missing function means "the stream is not current" and "never hold".

/** Fixed vocabulary: the fetch triggers. An unknown/absent trigger counts as `other`.
 *  `ready` is the
 *  READINESS kick's trigger (a cache settle, an admission, a role/population write) — the same
 *  scoped sweep leg, acted on the moment readiness lands instead of at the next 15 s tick. */
const FETCH_TRIGGERS = Object.freeze(['sweep', 'mesh', 'linkReady', 'create', 'kill', 'bridge', 'ready', 'other']);
/** Fixed vocabulary: only the PERIODIC triggers can be skipped. Unchanged: `ready` is a
 *  readiness-triggered (event-driven) caller, so a current stream is not a skip worth counting. */
const SKIP_TRIGGERS = Object.freeze(['sweep', 'mesh']);
/** The two registry health values a machine is watched at. `reachable` may also be DIALED. */
const WATCH_HEALTH = Object.freeze(['reachable', 'restarting']);

const _counters = {
  // Lists actually requested, by trigger.
  fetches: { sweep: 0, mesh: 0, linkReady: 0, create: 0, kill: 0, bridge: 0, ready: 0, other: 0 },
  // A periodic caller found the stream current and sent nothing.
  skipped: { sweep: 0, mesh: 0 },
  // Lifetime watch transitions.
  watches: { held: 0, released: 0 },
};

// The machine ids THIS process believes it holds a catalog watch for. The link carries its own
// `catalogWatched` flag; this is the bookkeeping that lets reconcile report transitions and
// count them once.
const _heldIds = new Set();

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _report(d, message) {
  // REPORT (never throw): a watch-policy fault is a missed optimization or a slow release, never a
  // hub fault — the sweep and the catalog keep working without it.
  try {
    if (d && d.log && typeof d.log.warn === 'function') d.log.warn(`[remote-machine-catalog-watch] ${message}`);
  } catch { /* expected: an injected log that throws must not break the caller */ }
}

/**
 * Call one injected link-API function, tolerating its absence (not in this tree) and its faults.
 * The fallback is returned for both, so a caller's predicate reads "not available" instead of
 * throwing: that is exactly the "older build keeps being polled" behaviour.
 */
function _safeCall(fn, args, fallback, d, label) {
  if (typeof fn !== 'function') return fallback;
  try {
    const value = fn(...args);
    return value === undefined ? fallback : value;
  } catch (error) {
    // REPORT: one faulty link call degrades one watch (or one skip), never the sweep that drove it.
    _report(d, `${label} failed: ${error?.message || error}`);
    return fallback;
  }
}

function _fetchTrigger(trigger) {
  const key = _string(trigger, 40);
  return FETCH_TRIGGERS.includes(key) ? key : 'other';
}

/** The control links the link module currently publishes (a viewer link is never watched). */
function _listedControlLinks(link, d) {
  const listed = _safeCall(link.listLinks, [], [], d, 'listLinks');
  return (Array.isArray(listed) ? listed : []).filter((open) => open && open.kind !== 'viewer');
}

/**
 * The live admission re-read, immediately before an I/O step. The scope array was resolved a
 * moment earlier, so a revocation that lands in between must stop this target's dial/hold/fetch rather
 * than be discovered after it. An injected predicate that throws reads as NOT admitted (fail closed);
 * an ABSENT predicate reads as admitted, which is the omitted-selector (explicit demand) contract.
 */
function _isAdmitted(d, id) {
  if (typeof d.isAmbientTargetAllowed !== 'function') return true;
  return _safeCall(d.isAmbientTargetAllowed, [id, d.isAdmittedTarget], false, d, 'isAmbientTargetAllowed') === true;
}

/** The enabled registry rows, through the injected reader (absent ⇒ no machines, exactly as today). */
function _enabledRows(d) {
  const rows = _safeCall(d.enabledMachines, [d], [], d, 'enabledMachines');
  return (Array.isArray(rows) ? rows : []).filter((machine) => machine && machine.enabled !== false);
}

/**
 * Reconcile the standing watches against the registry's ENABLED rows.
 *
 * `machines` is the enabled registry row set. A watch is held for every row whose health is
 * `reachable`/`restarting` AND whose control link exists — opened with `openLink` for a `reachable`
 * row (only the probe sweep may decide to dial) and, for a `restarting` row this
 * process holds NO planned-restart announcement for (its persisted `restarting` state is a hold
 * whose owner died with the hub process; the box's own `hello` on the dialled link is what ends it).
 * Released: every machine id we hold that is no longer desired (health flipped, disabled or removed)
 * and every listed control link whose machine is not in the enabled set (the leak guard — the
 * link list is the authority after a restart, our own bookkeeping may not be).
 *
 * Idempotent: a second tick over the same rows holds nothing new, releases nothing, and moves no
 * counter. Never throws (each link call is `_safeCall`-guarded).
 *
 * When the caller supplies `d.admitted` (the ambient scope's live re-read), a machine it does
 * NOT admit is skipped BEFORE the dial and again BEFORE the hold — a synchronous revocation raised by
 * an injected callback mid-tick can never be overtaken by this loop's own I/O. A revoked machine is
 * dropped from the desired set as well as the enabled set, so the watch it already held is released on
 * the SAME tick, and the release is this module's own hold only (`releaseCatalogWatch`): a viewer, a
 * bridge op or the mesh's `ambient` purpose on the same link is never force-closed.
 *
 * @returns {{held: string[], released: string[]}} machine ids whose watch STATE changed on THIS tick
 *          (empty arrays when nothing transitioned), which is also what the `watches` counters count.
 */
function reconcileWatches(machines, deps = {}) {
  const d = deps || {};
  const link = d.link || {};
  const rows = Array.isArray(machines) ? machines : [];
  const enabled = new Set();
  const desired = new Map();
  // An ABSENT predicate admits (the omitted-selector/explicit-demand contract); a present
  // one admits only on an explicit `true`, so a revoked target is never dialled, held or kept enabled.
  const admittedNow = (id) => (typeof d.admitted === 'function' ? d.admitted(id) === true : true);
  for (const machine of rows) {
    if (!machine || machine.enabled === false) continue;
    const id = _string(machine.instanceId, 160);
    if (!id) continue;
    if (!admittedNow(id)) continue;
    enabled.add(id); // the leak guard's "still enabled" set — main's membership rule, admission-filtered
    const health = _string(machine.health, 40);
    if (!WATCH_HEALTH.includes(health)) continue;
    let open = _safeCall(link.linkFor, [id], null, d, 'linkFor');
    // The re-read lands AFTER the link read and immediately BEFORE the dial: `openLink` is the first
    // I/O this loop performs for the machine, so a revocation raised while the link was read must be
    // seen here rather than after a socket has been opened.
    if (!admittedNow(id)) { enabled.delete(id); continue; }
    // A `reachable` row is dialled here; opening a link for a `restarting` row is
    // the probe sweep's call — EXCEPT when this process holds no planned-restart announcement for it.
    // The hold (lib/machine-planned-restart.js) is in-memory and dies with the process, so a hub that
    // restarted inside the 120 s grace is left with a persisted `restarting` row and no hold: the
    // row's own box is up, and its `hello` — the positive proof that ends the row through
    // `notePlannedRestartEnded` (cause 'link-hello') — needs a link to arrive on. Without this dial
    // the hold-less row blocks its own recovery. A row WITH a live hold keeps today's rule: no dial
    // inside the grace.
    // A MISSING or THROWING `holdFor` dep reads as "hold present" (fail closed — no new
    // dial), so an older caller keeps today's behaviour exactly. `_safeCall`'s third arg is its
    // fallback, so `true` makes a fault mean "held".
    const holdLost = health === 'restarting' && typeof d.holdFor === 'function'
      && !_safeCall(d.holdFor, [id], true, d, 'holdFor');
    if (!open && (health === 'reachable' || holdLost)) open = _safeCall(link.openLink, [machine, d], null, d, 'openLink');
    if (!open) continue;
    desired.set(id, open);
  }

  const held = [];
  for (const [id, open] of desired) {
    // …and once more immediately before the HOLD (the already-watched branch included): a machine that
    // was revoked since the loop above is dropped from `desired` AND `enabled`, so the watch it held is
    // released on this very tick instead of being silently re-affirmed.
    if (!admittedNow(id)) {
      desired.delete(id);
      enabled.delete(id);
      continue;
    }
    if (typeof link.holdCatalogWatch !== 'function') continue; // absent: never hold (today's behaviour)
    // The LINK OBJECT is the authority for "is a watch held": a link that was re-dialled is a NEW
    // object with the flag false, so the watch is re-taken on it (an id-only test would leak it).
    if (open.catalogWatched === true) { _heldIds.add(id); continue; }
    _safeCall(link.holdCatalogWatch, [open, d], null, d, 'holdCatalogWatch');
    _heldIds.add(id);
    _counters.watches.held += 1;
    held.push(id);
  }

  const releaseIds = new Set();
  for (const id of _heldIds) if (!desired.has(id)) releaseIds.add(id);
  for (const open of _listedControlLinks(link, d)) {
    const id = _string(open.machineInstanceId, 160);
    if (id && !enabled.has(id)) releaseIds.add(id);
  }

  const released = [];
  for (const id of releaseIds) {
    const open = _safeCall(link.linkFor, [id], null, d, 'linkFor');
    // Release only what is actually held: our own record, or the flag the link carries. A
    // link that carries neither is not watched by anyone and is left alone.
    if (open && (_heldIds.has(id) || open.catalogWatched === true)) {
      _safeCall(link.releaseCatalogWatch, [open, d], null, d, 'releaseCatalogWatch');
    }
    if (_heldIds.delete(id)) {
      _counters.watches.released += 1;
      released.push(id);
    }
  }
  return { held, released };
}

function _resolveRow(machineOrId, d) {
  if (machineOrId && typeof machineOrId === 'object') return machineOrId;
  const id = _string(machineOrId, 160);
  if (!id || typeof d.machineRows !== 'function') return null;
  const rows = _safeCall(d.machineRows, [d], [], d, 'machineRows');
  return (Array.isArray(rows) ? rows : []).find((row) => _string(row && row.instanceId, 160) === id) || null;
}

/** "this machine's catalog entry is a delivered list AND its control link's stream is current". */
function _isStreamCurrent(machineId, d) {
  const entry = typeof d.catalogFor === 'function' ? _safeCall(d.catalogFor, [machineId], null, d, 'catalogFor') : null;
  if (!entry || entry.ok !== true) return false;
  const link = d.link || {};
  const open = _safeCall(link.linkFor, [machineId], null, d, 'linkFor');
  if (!open) return false;
  // A missing predicate is "not current", so an older build keeps being polled as today.
  return _safeCall(link.isSessionStreamCurrent, [open], false, d, 'isSessionStreamCurrent') === true;
}

/**
 * The PERIODIC entry point. Returns `{ ok: true, skipped: 'stream_current' }` without
 * touching the wire iff the machine already has a catalog entry and its control link's session stream
 * is current; otherwise it is exactly `fetchCatalog(row, deps, { trigger })`.
 *
 * `machineOrId` is a registry row or a machine instance id (like `fetchCatalog`). Never throws: a
 * fault resolves `{ ok: false, code: 'machine_unreachable', error }`, the same REPORT disposition the
 * surrounding catalog code uses.
 *
 * @param {{trigger?: string}} [options] 'sweep' | 'mesh' from the periodic callers.
 */
async function refreshIfStale(machineOrId, options = {}, deps = {}) {
  const d = deps || {};
  const trigger = _fetchTrigger(options && options.trigger);
  try {
    const row = _resolveRow(machineOrId, d);
    const machineId = _string(row && row.instanceId, 160);
    if (machineId && _isStreamCurrent(machineId, d)) {
      if (SKIP_TRIGGERS.includes(trigger)) _counters.skipped[trigger] += 1;
      return { ok: true, skipped: 'stream_current' };
    }
    if (typeof d.fetchCatalog !== 'function') {
      // Degraded, never a throw: an unwired watch module must not break a sweep caller.
      return { ok: false, code: 'machine_unreachable', error: 'catalog_fetch_not_wired' };
    }
    return await d.fetchCatalog(row || machineOrId, d, { trigger });
  } catch (error) {
    // REPORT via the return value; the caller (a sweep tick or the mesh reconcile) decides.
    _report(d, `refreshIfStale failed: ${error?.message || error}`);
    return { ok: false, code: 'machine_unreachable', error: _string(error?.message || error, 300) };
  }
}

/** One list is about to be requested, under `trigger` (an unknown trigger counts as `other`). */
function noteFetch(trigger) {
  const key = _fetchTrigger(trigger);
  _counters.fetches[key] += 1;
  return key;
}

/**
 * The SCOPED AMBIENT SWEEP — the body behind the catalog's `refreshAll`.
 *
 * Order is the contract:
 *   1. resolve the admitted-target scope ONCE (`resolveAmbientTargetIds(ambientTargetIds,
 *      isAdmittedTarget)`): a present scope is zero targets and never "all", an unresolvable PRESENT
 *      scope fails closed to zero (`_resolveScope`), and an OMITTED selector keeps the legacy
 *      unrestricted contract;
 *   2. RECONCILE the standing watches for exactly that scoped set — before the all-down early return,
 *      so a fleet that just went down, a scope that just emptied, or an admission that was just
 *      revoked all release their watches on the same tick;
 *   3. refresh every REACHABLE machine in the scope through `refreshIfStale`, re-reading the live
 *      admission immediately before the dispatch (the dial and the watch hold were already re-read
 *      inside `reconcileWatches`).
 *
 * Result counts stay truthful: `refreshed` counts only work actually paid for, and a machine whose
 * subscription was current lands in `skipped` (both are also counted, per trigger, in `counters()`).
 * Never rejects: a fault resolves the caller's `{ok: false, error}` shape.
 *
 * @param {object} deps the catalog's `_watchDeps(d)` — readers, notifier, reporter, scope helpers.
 *   An optional `deps.trigger` names the caller (`FETCH_TRIGGERS`; default `'sweep'`,
 *   an unknown value counts as `'other'`) and is handed to every `refreshIfStale` dispatch, so a
 *   readiness kick's fetches are countable apart from the periodic ticks.
 */
function refreshScoped(deps = {}) {
  const d = deps || {};
  const trigger = d.trigger === undefined || d.trigger === null ? 'sweep' : _fetchTrigger(d.trigger);
  const all = _enabledRows(d);
  const scope = _resolveScope(d);
  const enabled = scope === null
    ? all
    : all.filter((machine) => scope.has(_string(machine && machine.instanceId, 160)));
  const admitted = scope === null ? null : (id) => _isAdmitted(d, id);

  reconcileWatches(enabled, Object.assign({}, d, { admitted }));

  const reachable = enabled.filter((machine) => _string(machine.health, 40) === 'reachable');
  if (!reachable.length) {
    // Zero machines (the single-machine install) stays silent; registered-but-all-down re-broadcasts.
    if (enabled.length) _safeCall(d.notifyChanged, [d], null, d, 'notifyChanged');
    return Promise.resolve({ ok: true, refreshed: 0, skipped: 0 });
  }
  let skipped = 0;
  return Promise.all(reachable.map((machine) => {
    const machineId = _string(machine.instanceId, 160);
    if (admitted && admitted(machineId) !== true) return Promise.resolve({ ok: false, code: 'population_not_admitted' });
    return Promise.resolve(refreshIfStale(machine, { trigger }, d)).then((result) => {
      if (result && result.skipped) skipped += 1;
      return result;
    });
  }))
    .then((results) => {
      // A sweep can flip a machine's health with no new list (a dropped box): re-broadcast so the
      // sidebar degrades to the mirror look now, not at the next unrelated local change.
      _safeCall(d.notifyChanged, [d], null, d, 'notifyChanged');
      return { ok: true, refreshed: results.filter((r) => r && r.ok && !r.skipped).length, skipped, results };
    })
    .catch((error) => {
      _report(d, `catalog sweep failed: ${error?.message || error}`);
      return { ok: false, refreshed: 0, error: _string(error?.message || error, 300) };
    });
}

/**
 * The admitted-target scope, resolved ONCE per sweep with the live predicate applied per id.
 *
 * FAIL CLOSED. Only an OMITTED selector (`undefined`/`null`) keeps the caller's legacy unrestricted
 * contract (`null`). A PRESENT selector is a scope, so every way of failing to resolve it — the
 * injected helper missing, throwing, or answering something that is not an array — is ZERO targets
 * (an empty Set), never "all": a malformed resolution must not silently widen a scoped sweep into a
 * fleet-wide one. (`resolveAmbientTargetIds` already fails closed on a faulty SELECTOR; this protects
 * the helper itself.)
 */
function _resolveScope(d) {
  if (d.ambientTargetIds === undefined || d.ambientTargetIds === null) return null; // omitted ⇒ legacy contract
  if (typeof d.resolveAmbientTargetIds !== 'function') return new Set(); // present scope, no resolver ⇒ zero
  const ids = _safeCall(d.resolveAmbientTargetIds, [d.ambientTargetIds, d.isAdmittedTarget], null, d, 'resolveAmbientTargetIds');
  return new Set(Array.isArray(ids) ? ids : []); // a throw/undefined/non-array answer is ZERO targets
}

/** The counters the diagnostics endpoint exposes (`catalogWatch`). A copy — callers cannot mutate. */
function counters() {
  return {
    fetches: { ..._counters.fetches },
    skipped: { ..._counters.skipped },
    watches: { ..._counters.watches },
  };
}

/** Test seam: the counters and the held-watch set are module state. */
function _resetForTests() {
  for (const key of FETCH_TRIGGERS) _counters.fetches[key] = 0;
  for (const key of SKIP_TRIGGERS) _counters.skipped[key] = 0;
  _counters.watches.held = 0;
  _counters.watches.released = 0;
  _heldIds.clear();
}

module.exports = {
  FETCH_TRIGGERS,
  SKIP_TRIGGERS,
  WATCH_HEALTH,
  reconcileWatches,
  refreshScoped,
  refreshIfStale,
  noteFetch,
  counters,
  _resetForTests,
};
