'use strict';

// The two
// flags of the LAN listener, both default ON/resolved-in-source.
//
//   CTM_LAN_DIRECT  bool, default true  — 0 opens NO LAN listener at all. It gates the
//                                         listener only: the certificate helper and the
//                                         machines-only rule are policy-free and stay usable.
//   CTM_LAN_PORT    int,  default 0     — 0 means "the primary port + 10" (the LAN_PORT_OFFSET
//                                         convention); any positive value is the exact port.
//
// Both are read only through lib/env-flags.js so the raw `process.env` read lives in exactly one
// place (tools/flag-lint.js) and the truthiness parser is the shared one. Shape copied verbatim from
// lib/coordinator-switch-flag.js.

const { boolFlag, intFlag, registerFlag } = require('./env-flags');

// The LAN listener sits ten ports above the primary one, so a fixture that leases a port pair
// (or an operator who moves the primary) keeps both coherent without a second number to maintain.
const LAN_PORT_OFFSET = 10;

registerFlag('CTM_LAN_DIRECT', {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'A pooled machine serves https on its own private IPv4 addresses for pool members only; 0 opens no LAN listener',
});

registerFlag('CTM_LAN_PORT', {
  kind: 'int',
  default: 0,
  expires: null,
  desc: 'The LAN listener port; 0 (default) means primaryPort + 10',
});

/** True unless `CTM_LAN_DIRECT` is set to a falsy token. Default ON. */
function lanDirectEnabled() {
  return boolFlag('CTM_LAN_DIRECT', true);
}

/** The configured LAN port, or 0 when it is derived from the primary port. */
function lanPortOverride() {
  const value = intFlag('CTM_LAN_PORT', 0);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

module.exports = {
  LAN_PORT_OFFSET,
  lanDirectEnabled,
  lanPortOverride,
};
