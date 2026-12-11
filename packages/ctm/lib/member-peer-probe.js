'use strict';

// The SIGNED PEER LANE'S probe
// proof, lifted out of lib/machine-registry/parts/01-probe-agent.js — that file sits exactly on the
// 1500-line cap (lint/file-size.config.json), so the proof is offset in place, the same rule the
// file's other size-cap offsets follow (the ceiling is never raised). `_peerKeyOf` rides along for
// the same reason; its call site keeps the same name.
//
// This module is a LEAF: it requires nothing. In particular it must NEVER require lib/hub-bridge-peer.js
// (the lane's dialer) — that module reaches 01-probe-agent transitively (hub-bridge-peer →
// lib/instance-identity-access.js → db.js → … → lib/machine-registry.js → parts/01-probe-agent.js), so
// the require would close a `lib/**` cycle the dependency lint refuses (budget 0). The dialer is
// therefore taken as an ARGUMENT.

/** The hub's own string coercer (same contract as lib/machine-health-grace.js `_string`). */
function _str(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** The row's pinned peer key, '' when it pins none — then the signed lane is not its lane. */
function peerKeyOf(machine = {}) {
  const peer = machine && typeof machine.peer === 'object' && machine.peer ? machine.peer : null;
  return peer ? _str(peer.memberKey, 200) : '';
}

/**
 * Run the SIGNED lane once and reduce its answer to this probe's own verdict shape.
 *
 * The lane's `ping` answers identity only (no manifest blocks ride it), so a proof that matches the
 * row's id returns the success shape with every cache field null — exactly the shape the relay-only
 * branch has always returned. An answer for ANOTHER box is a definite identity mismatch (the lane
 * reached a box, just not this row's — identity, not silence). A refusal or a throw is "the lane
 * learned nothing" and returns null, so the caller keeps its own direct-walk verdict untouched.
 *
 * The proof is READ-ONLY and identity-only, so a caller may run it after a failed direct walk without
 * any risk of running a mutation twice.
 *
 * @param {Function} peerProbe the late-bound signed-lane dialer (never required here — see the header)
 * @param {object} machine the registry row (its `instanceId` is the identity the proof must match)
 * @param {object} options probe options, handed to the lane verbatim
 * @returns {Promise<object|null>} the success verdict, a `machine_identity_mismatch` verdict, or null
 */
async function proveOverPeerLane(peerProbe, machine = {}, options = {}) {
  let proof = null;
  try {
    proof = await peerProbe(machine, options);
  } catch {
    return null; // HANDLE: a faulting lane is this row's failed probe, never the sweep's
  }
  if (!proof || proof.ok !== true) return null;
  if (String(proof.instanceId) !== String(machine.instanceId)) {
    return { ok: false, code: 'machine_identity_mismatch', observedInstanceId: _str(proof.instanceId, 160), error: `peer ${proof.instanceId} != pinned ${machine.instanceId}` }; /* machine-id-ok: an identity-mismatch diagnostic compares the two ids; a label would hide which identity answered */
  }
  return { ok: true, instanceId: proof.instanceId, displayName: proof.displayName, host: null, build: null, hub: null, url: proof.url };
}

module.exports = { peerKeyOf, proveOverPeerLane };
