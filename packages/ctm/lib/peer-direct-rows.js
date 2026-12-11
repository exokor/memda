'use strict';

// The ONE row-shape helper the
// pool session search (lib/session-context-locator.js `scope=pool`), the session-context locator and
// the fleet session lists (lib/fleet-session-lists.js) run their machine rows through before they
// fan out.
//
// THE OBSERVED FAULT. On a box, a sibling's registry row carries the HUB'S ssh forward
// as its `url` (`http://<name>.localhost:<port>`); nothing listens there on the box, and the row's
// copied `health` is whatever the hub last wrote. On a NON-coordinator the HTTP fan-outs therefore
// dialled a dead hub forward and skipped rows whose copied health was not `reachable` — from one box
// the pool search reported the other box `status:"error"` while the hub was up and the sibling was
// perfectly reachable at its own pinned LAN https address.
//
// THE FIX, and nothing else: a sibling row whose `url` is a `.localhost` forward AND that publishes
// LAN https urls behind a 64-hex fingerprint (`row.lanTls`) is presented to those fan-outs
// with `url = <first https lanTls url>` and `health: 'reachable'`, so the leg is dialled at the
// address the peer actually advertises (and pinned by lib/peer-transport.js through the existing
// lib/remote-machine-proxy.js `forwardMachineHttp` path — the row is passed through unchanged apart
// from what is spelled out here, so the pin still travels with it). The leg's OWN result decides its
// status; nothing here invents a success.
//
// A COORDINATOR IS UNCHANGED (its rows are its own, and the hub forward is the address it dials), as
// is a row with no LAN url, no/invalid fingerprint, or a non-forward url, and the whole lane is off
// when CTM_PEER_DIRECT=0 (lib/peer-direct-flag.js).
//
// `isCoordinator` lives HERE because both this module and lib/hub-bridge-box.js need the ONE
// definition of "am I a coordinator of my current population assignment"; hub-bridge-box requires it
// back instead of keeping a second copy (its own dep wiring is unchanged: it still passes its own
// `selfIdentity`).

const { peerDirectEnabled: readPeerDirectFlag } = require('./peer-direct-flag');

// The pin shape lib/peer-transport.js `pinFor` accepts (PIN_RE): 64 hex chars, either case.
const FINGERPRINT_RE = /^[0-9a-f]{64}$/i;

/**
 * Is THIS machine a coordinator of its current population assignment — i.e. does
 * `assignment.coordinatorIds` name it? The cheapest sync read is lib/population-configuration.js's
 * owner-pinned cache (the same `{configured, assignment}` view lib/hub-bridge-demand.js
 * `_configuration()` reads). Unconfigured, unready or unreadable is `false`: a non-coordinator, so
 * the peer lane runs first and the local-origin lane is NOT taken.
 *
 * Moved verbatim out of lib/hub-bridge-box.js (`_readCoordinatorAssignment` + its `_selfIdentity`
 * read); `deps.selfIdentity` and `deps.currentPopulationConfiguration` are test seams, both
 * defaulting to the production readers.
 *
 * @param {{selfIdentity?: Function, currentPopulationConfiguration?: Function}} [deps]
 * @returns {boolean}
 */
function isCoordinator(deps = {}) {
  let view = null;
  try {
    view = typeof deps.currentPopulationConfiguration === 'function'
      ? deps.currentPopulationConfiguration()
      : require('./population-configuration').currentPopulationConfiguration();
  } catch {
    return false; // expected: no population module in this process ⇒ unconfigured ⇒ not a coordinator
  }
  if (!view || view.configured !== true || !view.assignment) return false;
  const self = _selfInstanceId(deps);
  if (!self) return false;
  const roots = Array.isArray(view.assignment.coordinatorIds) ? view.assignment.coordinatorIds : [];
  return roots.some((id) => String(id || '') === self);
}

/** This machine's instance id, through the injected identity dep when there is one. Never throws. */
function _selfInstanceId(deps) {
  if (typeof deps.selfIdentity === 'function') {
    try {
      const identity = deps.selfIdentity();
      return String((identity && identity.instanceId) || '');
    } catch {
      return ''; // expected: an unready identity is simply unnamed, never a fault (REPORT via '')
    }
  }
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return String((identity && identity.instanceId) || '');
  } catch {
    return ''; // expected: identity is not minted before the DB is open — an unknown local id is honest
  }
}

/**
 * Is `url` a hub ssh forward row (`http://<name>.localhost:<port>`, bin/box-forward.js) — a host
 * that is `localhost` itself or ends in `.localhost`? An unparsable/absent url is not one.
 */
function isForwardRowUrl(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url === undefined || url === null ? '' : url));
  } catch {
    return false; // expected: an unparsable url is never a forward row — the caller's row is untouched
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!host) return false;
  return host === 'localhost' || host.endsWith('.localhost');
}

/** The row's https LAN urls (`row.lanTls.urls`), trimmed and filtered to `https:` ones, in order. */
function _httpsLanUrls(row) {
  const block = row && typeof row === 'object' ? row.lanTls : null;
  if (!block || typeof block !== 'object') return [];
  const out = [];
  for (const value of Array.isArray(block.urls) ? block.urls : []) {
    const url = String(value === undefined || value === null ? '' : value).trim();
    if (url && /^https:\/\//i.test(url)) out.push(url);
  }
  return out;
}

/** The row's LAN pin — the 64-hex fingerprint, or '' when it publishes none/an invalid one. */
function _lanFingerprint(row) {
  const block = row && typeof row === 'object' ? row.lanTls : null;
  if (!block || typeof block !== 'object') return '';
  const fingerprint = String(block.fingerprint === undefined || block.fingerprint === null ? '' : block.fingerprint).trim();
  return FINGERPRINT_RE.test(fingerprint) ? fingerprint : '';
}

/**
 * Present ONE row to a fan-out at the address the peer actually advertises.
 *
 * Returns the row UNCHANGED unless every one of these holds:
 *  - `enabled` (CTM_PEER_DIRECT) and this machine is NOT a coordinator, and
 *   - `row.url` is a `<name>.localhost` hub forward, and
 *   - `row.lanTls` publishes a 64-hex `fingerprint` and at least one `https:` url.
 * Then it returns `{ ...row, url: <first https lanTls url>, urls: <the https lanTls urls>,
 * health: 'reachable', directLan: true }` — the pinned LAN address (lib/peer-transport.js pins it
 * through the row's own `lanTls`) and a health the fan-out's `isDialable` accepts, because the leg's
 * own result — not a copied row's health — is what decides its status.
 *
 * @param {object} row
 * @param {{coordinator?: boolean, enabled?: boolean}} [options]
 * @returns {object} the row, or its direct-lan presentation
 */
function directRow(row, { coordinator = false, enabled = true } = {}) {
  if (!row || typeof row !== 'object') return row;
  if (!enabled || coordinator) return row;
  if (!isForwardRowUrl(row.url)) return row;
  if (!_lanFingerprint(row)) return row;
  const urls = _httpsLanUrls(row);
  if (!urls.length) return row;
  return { ...row, url: urls[0], urls, health: 'reachable', directLan: true };
}

/**
 * `directRow` over a row list, with the lane's two inputs resolved once: the flag
 * (lib/peer-direct-flag.js `peerDirectEnabled()`, default ON) and this machine's coordinator answer
 * (Unconfigured/unreadable ⇒ not a coordinator). Non-array input maps to `[]`.
 *
 * @param {object[]} rows
 * @param {{isCoordinator?: Function, selfIdentity?: Function, currentPopulationConfiguration?: Function,
 *          peerDirectEnabled?: Function}} [deps] test seams; production callers pass none
 */
function directRows(rows, deps = {}) {
  const enabled = typeof deps.peerDirectEnabled === 'function'
    ? deps.peerDirectEnabled() !== false
    : readPeerDirectFlag();
  // With the lane off, `directRow` rewrites nothing, so no assignment read is needed at all. An
  // unreadable coordinator answer leaves `true`: a row is only ever rewritten when this machine has
  // PROVED it is not a coordinator.
  let coordinator = true;
  if (enabled) {
    try {
      coordinator = (typeof deps.isCoordinator === 'function' ? deps.isCoordinator() : isCoordinator(deps)) === true;
    } catch {
      coordinator = true; // expected: an unreadable assignment leaves every row exactly as it was
    }
  }
  const list = Array.isArray(rows) ? rows : [];
  return list.map((row) => directRow(row, { coordinator, enabled }));
}

module.exports = {
  isCoordinator,
  isForwardRowUrl,
  directRow,
  directRows,
};
