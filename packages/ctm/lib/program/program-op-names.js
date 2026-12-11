'use strict';

// The ONE list
// of program op names, in its own leaf module.
//
// "delivery and calls cross over named ops only" — the set is CLOSED, and two files must agree
// on it: lib/program/peer-transport.js (the sender + the registry) and lib/hub-bridge.js:40
// RELAYABLE_OPS (the one door that lets `hub-bridge-box.call({machine})` relay an op through a
// connected member). Keeping the list here, in a module that requires NOTHING, is what lets
// lib/hub-bridge.js read it without closing a require cycle:
//
//   lib/hub-bridge.js -> lib/program/program-op-names.js            (no requires at all)
//   lib/program/peer-transport.js -> lib/hub-bridge-ops.js -> lib/hub-bridge.js
//
// (The same "one list, two readers" shape lib/hub-bridge-box.js's own RELAYABLE_OPS comment
// describes.) Adding an op is one edit here; both readers see it.

/**
 * The six program ops. Frozen — nothing widens the closed set at runtime.
 *
 * `ask.deliver` / `ask.settle` ride this SAME transport rather
 * than the frozen `relay.session.*` registrations — a session ask across machines
 * is exactly "one named op, addressed to one pool member", which is what this set is. The set stays
 * closed: adding them here is the one edit, and both readers (lib/program/peer-transport.js's registry
 * and lib/hub-bridge.js's RELAYABLE_OPS) see the relay forms for free.
 */
const PROGRAM_OPS = Object.freeze([
  'program.join',
  'program.deliver',
  'program.release',
  'program.notice',
  'program.call',
  'program.claims_digest',
  // The ORIGIN sends the ask; the TARGET creates the row and delivers it locally.
  'ask.deliver',
  // The TARGET sends the verdict home; the ORIGIN settles its shadow row and wakes the asker.
  'ask.settle',
  // The three session-group
  // replication ops. They ride this SAME transport for the same reason `ask.*` does — replication is
  // exactly "one named op, addressed to one pool member" — and, like `ask.*`, they are ordinary
  // entries here, so lib/program/peer-transport.js gives each its `relay.` form for free.
  // group.push the writer's changed rows -> `{applied:n}` (the receiver merges and NEVER
  // re-sends, one hop)
  // group.digest this replica's digest of its own rows -> `{same:true}` or `{rows}` (the
  // answerer's full rows; the ASKER merges them and pushes its own back)
  // group.close_members the members a machine owns, to be closed through its own close path
  'group.push',
  'group.digest',
  'group.close_members',
  // The HOME fetch for a
  // cited id this machine does not hold — `{ids: string[≤5], ask_id, purpose}` ->
  // `{ok:true, attestations:[{record,sig}]}`. READ-ONLY (it reads rows and signs), and an ordinary
  // entry here, so lib/hub-bridge.js#RELAYABLE_OPS derives its relay form for free.
  'object.attest',
  // Remote-lane placement lanes that run on ANOTHER
  // pool machine. The home probes a candidate box (`program.lane_probe`), asks it to create + launch
  // the lane (`program.lane_launch`) and drives the lane's lifecycle (`program.lane_control`). All
  // three are ordinary entries here, so this ONE edit gives each its `relay.` form and its
  // lib/hub-bridge.js#RELAYABLE_OPS membership for free.
  // program.lane_probe read-only facts about the box, at placement time
  // program.lane_launch create worktree + launch the lead + claim, idempotent on delivery_id
  // program.lane_control resume | end | liveness | approval_answer | dialog_answer
  'program.lane_probe',
  'program.lane_launch',
  'program.lane_control',
]);

module.exports = { PROGRAM_OPS };
