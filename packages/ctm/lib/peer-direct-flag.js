'use strict';

// The box-to-box direct peer
// lane's one flag, default ON/resolved-in-source.
//
//   CTM_PEER_DIRECT  bool, default true  — 0 restores the legacy behaviour exactly: no member key
//                                          is minted or advertised (the manifest and the roster carry
//                                          no `peer` block) and callers keep using the hub lane.
//
// Registered through lib/env-flags.js so the flag registry owns the name and the description, and
// the truthiness parser stays the shared one. Shape copied from lib/lan-direct-flag.js.
//
// The reader is deliberately the literal form (`!== '0'`, not the shared truthy-token set): the
// lane is ON for every value except the explicit off token, so an unset/blank/garbage value can only
// ever enable it — a box that never sets the flag is never silently demoted to the hub lane.

const { registerFlag } = require('./env-flags');

registerFlag('CTM_PEER_DIRECT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Box-to-box direct peer lane; 0 restores hub-routed box calls',
});

/** True unless `CTM_PEER_DIRECT` is exactly '0'. Default ON. */
function peerDirectEnabled(env = process.env) {
  return String(env.CTM_PEER_DIRECT ?? '') !== '0';
}

module.exports = {
  peerDirectEnabled,
};
