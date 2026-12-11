'use strict';

// Trusted-pool mesh links.
//
// The bridge is SYMMETRIC: a member's role (hub or box) comes only from who opened the
// CONTROL link, so any member can serve a request. What that costs is BOUNDED: the
// mesh is not a trust-all full mesh — it keeps a CONTROL link (lib/remote-machine-link.js
// `openLink`) only to the peers this machine currently ADMITS as population targets.
//
//   reconcile()  desired = admittedPeerIds() - self, gated by trustFor(id) === 'always' and an
//                enabled + reachable registry row; for each desired member:
//                  openLink(row)             (idempotent — the link module reuses a live link)
//                  holdPurpose(link,'ambient')  ONCE per acquisition, an idempotent release
//                  fetchCatalog(row)         ONCE, at acquisition (ownership needs the list)
//                A member that is no longer desired — or whose link was replaced — releases ONLY
//                this module's own hold. It never calls closeLink and never touches another
//                caller's hold or the relay's socketGeneration: a live viewer keeps its link.
//                A member that cannot be reached simply has no hold — the 30 s tick is the retry.
//
// No keep-warm re-fetch: the initial catalog fetch happens at ACQUISITION, so subsequent 30 s passes
// fetch nothing (the link's own 60 s idle close is held off by the hold itself, not by polling). An
// untrusted-by-default pool (the default 'ask') opens nothing at all.
//
// Everything is injectable so the unit test never boots a server, opens a socket or reads a db.

const { boolFlag, registerFlag } = require('./env-flags');

const MESH_INTERVAL_MS = 30000;

// Default ON: `CTM_HUB_BRIDGE_MESH=0` keeps the earlier behaviour — only
// the links something else asked for (a viewer, a create, a catalog sweep) exist.
registerFlag('CTM_HUB_BRIDGE_MESH', {
  kind: 'bool',
  default: true,
  desc: 'Bounded coordinator interests: keep a held CONTROL link to each ADMITTED population peer this machine trusts (\'always\') — never a trust-all full mesh; 0 disables the mesh',
});

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// Production defaults. Every one of them is a lazy require, so a unit test that injects its own deps
// never loads the link/catalog/pool modules (the lib/** dependency-cycle ceiling and the hermetic rule).
const DEFAULT_DEPS = {
  selfInstanceId: () => '',
  // The ADMITTED population peers — the ONE source of the mesh's desired set. It is NOT the
  // pool roster: a roster row this machine has not admitted is never dialled, and an unconfigured
  // (fail-closed) runtime answers `[]`, so an unconfigured machine opens nothing.
  admittedPeerIds: () => require('./population-runtime').admittedPeerIds(),
  trustFor: (machineInstanceId) => require('./hub-bridge-access').trustFor(machineInstanceId),
  machineRow: (machineInstanceId) => {
    const rows = require('./remote-machine-catalog').machineRows() || [];
    const id = _string(machineInstanceId, 160);
    return rows.find((row) => _string(row && row.instanceId, 160) === id) || null;
  },
  openLink: (row, deps) => require('./remote-machine-link').openLink(row, deps),
  linkFor: (machineInstanceId) => require('./remote-machine-link').linkFor(machineInstanceId),
  // The mesh HOLDS an ambient purpose on the link instead of owning it.
  holdPurpose: (link, purpose) => require('./remote-machine-link').holdPurpose(link, purpose),
  fetchCatalog: (machineOrId, deps) => require('./remote-machine-catalog').fetchCatalog(machineOrId, deps),
  setIntervalFn: (fn, ms) => setInterval(fn, ms),
  clearIntervalFn: (timer) => clearInterval(timer),
  log: console,
};

let _deps = null;
let _timer = null;
// machineInstanceId -> { release, link }: the ambient hold THIS module owns. Only these are ever
// released by stop() or by a reconcile that no longer desires the member (never touch a link
// we do not hold a purpose on, and never force it shut).
const _holds = new Map();

function configure(deps = {}) {
  _deps = { ...DEFAULT_DEPS, ...(deps || {}) };
  return _deps;
}

function _d() {
  return _deps || DEFAULT_DEPS;
}

/** Flag read at CALL time so a test can flip CTM_HUB_BRIDGE_MESH per-process (never at module load). */
function isEnabled() {
  return boolFlag('CTM_HUB_BRIDGE_MESH', true);
}

function _report(message) {
  const log = _d().log;
  if (log && typeof log.warn === 'function') log.warn(`[hub-bridge-mesh] ${message}`);
}

/**
 * The members this machine wants a mesh link to: the iteration source is the ADMITTED peer
 * set — never a roster — and each id is then gated by (a) not self, (b) a registered, ENABLED,
 * reachable row, and (c) trust 'always' (`trustFor` already falls back to the file default).
 * An admission, row or trust fault reads as "not desired" (fail to the ask flow, never to ambient
 * trust). `rosterMembers` is deliberately NOT consulted: pairing alone never grants ambient links.
 */
function desiredMembers() {
  const d = _d();
  let admitted = [];
  try {
    admitted = d.admittedPeerIds() || [];
  } catch (error) {
    _report(`admitted-peer read failed: ${error && error.message ? error.message : error}`);
    return [];
  }
  const self = _string(typeof d.selfInstanceId === 'function' ? d.selfInstanceId() : '', 160);
  const out = [];
  for (const raw of Array.isArray(admitted) ? admitted : []) {
    // An admitted set is a list of ids; a roster-shaped object is accepted too, for compatibility.
    const id = _string(raw && typeof raw === 'object' ? raw.instanceId : raw, 160);
    if (!id || id === self || out.includes(id)) continue;
    if (!_dialable(_rowFor(id))) continue; // registered + enabled + reachable, or nothing to dial
    let trust = 'ask';
    try {
      trust = _string(d.trustFor(id), 40) || 'ask';
    } catch (error) {
      trust = 'ask'; // REPORT via the skip: an unreadable trust file is not a grant
      _report(`trust read failed for ${id}: ${error && error.message ? error.message : error}`);
    }
    if (trust === 'always') out.push(id);
  }
  return out;
}

function _rowFor(machineInstanceId) {
  const d = _d();
  if (typeof d.machineRow !== 'function') return null;
  try {
    return d.machineRow(machineInstanceId) || null;
  } catch (error) {
    _report(`machine row read failed for ${machineInstanceId}: ${error && error.message ? error.message : error}`);
    return null;
  }
}

/**
 * A row this module may dial: registered, enabled and judged reachable by the probe sweep. `unknown`
 * is NOT dialable here — the mesh must not keep a link (and a 30 s retry) for a machine the registry
 * has never proved, which is what keeps a NAT-blocked member at zero cost.
 */
function _dialable(row) {
  if (!row) return false;
  if (row.enabled === false || row.enabled === 0) return false;
  return _string(row.health, 40) === 'reachable';
}

/** The link this module currently holds an ambient purpose on, or null when it holds none. */
function _heldLink(machineInstanceId) {
  const hold = _holds.get(machineInstanceId);
  if (!hold || !hold.link || hold.link.closed) return null;
  const d = _d();
  let current = null;
  try {
    current = typeof d.linkFor === 'function' ? d.linkFor(machineInstanceId) : null;
  } catch {
    current = null; // expected: an unreadable link map means "cannot prove it is still ours"
  }
  // Only the exact link we hold, and only while the link module still publishes it for this machine:
  // a REPLACED link means the old hold must be released and a new one acquired.
  return !current || current === hold.link ? hold.link : null;
}

/**
 * Release ONLY this module's own ambient hold for a machine. Never `closeLink`, never a socket
 * generation bump: another caller (a viewer, the catalog) may still hold the link, and a link that
 * is genuinely unused arms the link module's own 60 s idle close by itself.
 */
function _releaseHeld(machineInstanceId) {
  const hold = _holds.get(machineInstanceId);
  _holds.delete(machineInstanceId);
  if (!hold || typeof hold.release !== 'function') return false;
  try {
    hold.release();
    return true;
  } catch (error) {
    _report(`purpose release failed for ${machineInstanceId}: ${error && error.message ? error.message : error}`);
    return false;
  }
}

/** Acquire this module's ambient hold on `link`, or null when the link module refuses it. */
function _holdFor(link) {
  const d = _d();
  try {
    return (typeof d.holdPurpose === 'function' ? d.holdPurpose(link, 'ambient') : null) || null;
  } catch (error) {
    _report(`purpose hold failed: ${error && error.message ? error.message : error}`);
    return null;
  }
}

/** One catalog fetch, fire-and-forget: a failed fetch is `{ok:false}` by contract, never a throw. */
function _fetchOnce(row) {
  const d = _d();
  try {
    const pending = d.fetchCatalog(row);
    if (pending && typeof pending.then === 'function') {
      return pending.then(
        (result) => result,
        (error) => ({ ok: false, code: 'machine_unreachable', error: _string(error && error.message, 300) }),
      );
    }
  } catch (error) {
    // REPORT via the resolved value: the link is up, the list is a freshness bonus.
    return Promise.resolve({ ok: false, code: 'machine_unreachable', error: _string(error && error.message, 300) });
  }
  return Promise.resolve({ ok: false, code: 'machine_unreachable', error: 'catalog_not_wired' });
}

/**
 * One pass: release the holds whose member is no longer desired (or whose link was replaced), hold
 * the rest. Never throws — a reconcile runs on a timer, and a fault in one member must not stop the
 * others. Resolves to a small summary (`{ok, enabled, linked, closed}`) for tests and diagnostics.
 */
async function reconcile() {
  if (!isEnabled()) {
    // The flag is the operator's "no mesh" switch: the holds this module owns are released, every
    // other user's (viewers, catalog) is untouched and no link is force-closed.
    const released = [];
    for (const id of [..._holds.keys()]) {
      if (_releaseHeld(id)) released.push(id);
    }
    return { ok: true, enabled: false, linked: [], closed: released };
  }

  const desired = desiredMembers();
  // Release what is no longer desired, or whose link was REPLACED under us. Only our own hold goes.
  const released = [];
  for (const [id] of [..._holds]) {
    if (desired.includes(id) && _heldLink(id)) continue;
    if (_releaseHeld(id)) released.push(id);
  }

  const linked = [];
  const fetches = [];
  for (const id of desired) {
    const row = _rowFor(id);
    // Already held on the CURRENT link: nothing to acquire and — deliberately — nothing to fetch
    // on this pass. No keep-warm full catalog poll rides the 30 s tick.
    if (_heldLink(id)) { linked.push(id); continue; }
    if (!_dialable(row)) continue; // no link, and no attempt until the next tick
    // openLink REUSES an existing link for this machine (the catalog's or a live viewer's). A link
    // someone else opened is HELD, never adopted: releasing our hold later cannot close their link.
    let link = null;
    try {
      link = typeof _d().linkFor === 'function' ? _d().linkFor(id) : null;
    } catch {
      link = null; // expected: an unreadable link map reads as "no link yet"
    }
    if (!link) {
      try {
        link = _d().openLink(row);
      } catch (error) {
        _report(`openLink failed for ${id}: ${error && error.message ? error.message : error}`);
        link = null;
      }
    }
    if (!link) continue;
    const release = _holdFor(link);
    if (!release) continue;
    _holds.set(id, { release, link });
    linked.push(id);
    // Learn that member's sessions ONCE, at acquisition — the ownership check needs them, and
    // this is the only full list this module ever requests.
    fetches.push(_fetchOnce(row));
  }
  await Promise.allSettled(fetches);
  return { ok: true, enabled: true, linked, closed: released };
}

/**
 * Start the mesh: one reconcile now (so a boot with links already trusted does not wait a tick), then
 * one unref'd 30 s interval. Idempotent — a second start() while running is a no-op.
 */
function start() {
  if (_timer) return;
  reconcile().catch(() => {
    // expected: reconcile never rejects; a defensive catch keeps a timer callback from throwing.
  });
  const d = _d();
  const timer = d.setIntervalFn(() => {
    reconcile().catch(() => {
      // expected: as above — a tick is fire-and-forget.
    });
  }, MESH_INTERVAL_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  _timer = timer;
}

/** Stop the mesh: clear the tick and release every hold this module owns (never force-close a link). */
function stop() {
  const d = _d();
  if (_timer) {
    try {
      d.clearIntervalFn(_timer);
    } catch {
      // expected: the injected timer is already cleared.
    }
    _timer = null;
  }
  for (const id of [..._holds.keys()]) _releaseHeld(id);
}

function isRunning() {
  return !!_timer;
}

/** The machine ids this module currently holds an ambient purpose on (diagnostics + tests). */
function openedMachineIds() {
  return [..._holds.keys()].sort();
}

function _resetForTests() {
  stop();
  _deps = null;
  _holds.clear();
}

module.exports = {
  MESH_INTERVAL_MS,
  configure,
  isEnabled,
  desiredMembers,
  reconcile,
  start,
  stop,
  isRunning,
  openedMachineIds,
  _resetForTests,
};
