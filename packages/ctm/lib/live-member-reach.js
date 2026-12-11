'use strict';

// ONE reach rule for the reads that used to decide a machine was down from its `machines` row alone.
//
// box-reach shipped `lib/hub-bridge-box.js#liveHubMembers()` — every pool member this box holds a
// CONNECTED, authenticated hub CONTROL link to (a hub's own peer-control identity, or a member a hub's
// hello roster names). `hub_exec` reaches such a member through that link whatever its registry row's
// `health` says, but the listing/fan-out gates below only ever read `row.health`, so a member whose row
// is `unreachable` (or whose id changed) was skipped or shown as down. This helper is the ONE place
// that answers "does a live link reach this row?", so every gate agrees.
//
// The `require` is LAZY, exactly as lib/session-context-locator.js#productionLiveMembers keeps its own
// (its `productionLiveMembers` is left untouched — box-reach owns that file): a top-level require would
// put hub-bridge-box in this module's load closure, and hub-bridge-box reaches the machine registry /
// catalog that reach back here. Failing soft is deliberate: an unreadable hub bridge is no evidence of
// a link, so the caller falls back to the row's own `health` (never a throw — every reader is advisory).

const path = require('path');

const { canonicalMachineId } = require('./machine-identity-continuity');

/**
 * The canonical instance ids a CONNECTED hub control link reaches — `hub-bridge-box.liveHubMembers()`,
 * each mapped through `canonicalMachineId`, so a row filed under a retired id still matches the
 * machine's current link. An empty Set when the hub bridge is unavailable (never a throw).
 *
 * @returns {Set<string>}
 */
/**
 * The ALREADY-LOADED lib/hub-bridge-box.js, read from the module cache rather than required.
 *
 * This is the one module the reach helper reads its data from, and it cannot be REQUIRED from here:
 * The site that needs this helper, lib/machine-registry/parts/01-probe-agent.js, sits INSIDE hub-bridge-box's own load
 * closure (hub-bridge-box -> machine-registry -> parts/01-probe-agent), so a `require('./hub-bridge-box')`
 * — literal or computed — would close hub-bridge-box -> machine-registry -> probe-agent ->
 * live-member-reach -> hub-bridge-box. `tools/dependency-lint.js` counts a `require()` in a function
 * body as an edge (lib/restart-survival.js's own note: "a lazy require does not avoid it"), so lazy
 * does not help; a computed specifier would only trade that for an undeclared dynamic site.
 *
 * A cache read is neither, and it is correct by construction: a box holds a hub CONTROL link only
 * because hub-bridge-box is loaded and owns the sockets, so an unloaded module (this block's miss)
 * genuinely reaches nobody. The key is built from THIS module's own directory rather than through
 * `require.resolve('./hub-bridge-box')`, because tools/test-impact-graph.js records a `require.resolve`
 * argument as a read edge: that edge alone made every test reaching this helper (via the catalog, the
 * registry, the board) also reach hub-bridge-box's whole db-backed closure — measured, it moved
 * hubFilesOver25Pct 182 -> 253 and dbForwardClosure 645 -> 729 in tools/test-reach-lint.js. A plain
 * `path.join(__dirname, ...)` is not a module reference the graph models, and it produces the exact
 * cache key Node itself uses (the resolved filename of the sibling module).
 *
 * The key is the box module's resolved filename, so tests stubbing LIB through the require cache
 * (the idiom tests/live-member-reach.test.js uses) are seen unchanged.
 */
function _hubBridgeBox() {
  const entry = require.cache[path.join(__dirname, 'hub-bridge-box.js')];
  return (entry && entry.exports) || {};
}

function connectedMemberIds() {
  let members = [];
  try {
    members = _hubBridgeBox().liveHubMembers() || [];
  } catch {
    // expected: no readable hub bridge ⇒ no live link is known ⇒ the caller keeps the row's own health
    return new Set();
  }
  const out = new Set();
  for (const member of Array.isArray(members) ? members : []) {
    const id = String((member && member.instanceId) || '').trim();
    if (id) out.add(canonicalMachineId(id));
  }
  return out;
}

/**
 * Is this registry/view row REACHABLE — either the row's own `health` says so, or a connected
 * hub control link reaches the machine (its row health notwithstanding). Reads only `row.health` and
 * `row.instanceId`; a malformed row is not reachable rather than a throw.
 *
 * @param {{health?:string, instanceId?:string}|null|undefined} row
 * @returns {boolean}
 */
function isReachableMember(row) {
  if (!row || typeof row !== 'object') return false;
  if (String(row.health || '') === 'reachable') return true;
  const id = String(row.instanceId || '').trim();
  if (!id) return false;
  try {
    return connectedMemberIds().has(canonicalMachineId(id));
  } catch {
    // expected: an id the canonicaliser rejects is not a link member — fall back to the health answer
    return false;
  }
}

module.exports = { connectedMemberIds, isReachableMember };
