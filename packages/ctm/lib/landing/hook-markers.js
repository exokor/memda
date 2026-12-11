'use strict';
// The markers the
// installed hooks carry.
//
// This module is a LEAF: it requires nothing local, so both installers can share a marker without
// forming a require edge between them (lib/landing/guard-install.js installs the legacy fence,
// lib/landing/eventual-hooks-install.js installs the v2 wrappers, and the v2 installer is handed the
// legacy marker so it can tell a managed legacy hook from a foreign one).

// The legacy `landing-ref-guard.sh` fence's managed marker, written into the installed
// `reference-transaction` hook and checked by the doctor's legacy state read.
const GUARD_MARKER = '# landing-ref-guard (managed)';

module.exports = {
  GUARD_MARKER,
};
