'use strict';

// The ONE accessor for
// "outbound-only is in force on this machine", plus the change subscription the LAN listener, mDNS and
// the uplink reconcile on.
//
// No inbound listener (one switch, owner-set): in force ⇔ `machine_self.outbound_only = 1`
// AND the `CTM_OUTBOUND_ONLY_POLICY` policy flag is not `'0'`. Nothing here infers the state from
// topology — the predecessor rule "a role is never inferred" still holds
// (lib/migrations/v63-machine-self-outbound-only.js), and the fact travels through the same cache the
// manifest path reads (lib/machine-self.js). A caller may pass its own reader as `machineSelf` — the
// boot reads the row through a read-only shim before the cache is polled (server/init/06.js).
//
// Leaf module: lib/env-flags.js (the one parser) and lib/machine-self.js (the cache), nothing else — no
// DB, no network, no listener. `outboundOnlyInForce()` NEVER throws: an unreadable flag or cache is
// "not in force", which is the safe direction (an unreadable fact must never silently expose an inbound
// port; it also keeps the legacy behaviour of a machine that never set the fact).

const envFlags = require('./env-flags');

/** Is the policy flag on? The caller's map is parsed by the one registered parser. */
function _policyOn(env) {
  return envFlags.outboundOnlyPolicyEnabled(env) === true;
}

/** The machine-self cache module, required lazily so this file stays a leaf at load time. */
function _machineSelf() {
  return require('./machine-self');
}

/** A cache row is "outbound-only" for either spelling the cache/row can carry (boolean true or 0/1). */
function _rowIsOutboundOnly(row) {
  return !!(row && (row.outboundOnly === true || Number(row.outboundOnly) === 1));
}

/**
 * Is the outbound-only policy in force on this machine?
 *
 * @param {object} [options]
 * @param {{current: () => object}} [options.machineSelf] the machine-self cache (default
 *        lib/machine-self.js); the boot passes a read-only shim so it can consult the DB row before
 *        the cache has loaded.
 * @param {object} [options.env] the environment map (default process.env)
 * @returns {boolean} true iff `machine_self.outbound_only` reads as 1 AND the policy flag is on
 */
function outboundOnlyInForce({ machineSelf, env } = {}) {
  let on = false;
  try {
    on = _policyOn(env);
  } catch {
    // expected: an unreadable flag map is "policy off" — never open the closed path on a parse fault
    return false;
  }
  if (!on) return false;
  let self = null;
  try {
    self = (machineSelf || _machineSelf()).current();
  } catch {
    // expected: an unreadable cache is "fact off" — the cache's own defaults are the truth
    return false;
  }
  return _rowIsOutboundOnly(self);
}

/**
 * Subscribe to a change of the EFFECTIVE value. The fact is process-live: the cache
 * (lib/machine-self.js) emits after `POST /api/machine-self` commits a row, so the LAN listener and
 * mDNS stop or restart within one reconcile. The policy flag is process-static and never changes at
 * runtime, so no flag watcher is needed.
 *
 * @param {(inForce: boolean) => void} listener
 * @returns {() => void} unsubscribe
 */
function onOutboundOnlyChange(listener) {
  if (typeof listener !== 'function') return () => {};
  try {
    return _machineSelf().onChange((self) => listener(_rowIsOutboundOnly(self)));
  } catch {
    // expected: no cache module in this tree (a bare fixture) ⇒ nothing to subscribe to
    return () => {};
  }
}

module.exports = { outboundOnlyInForce, onOutboundOnlyChange };
