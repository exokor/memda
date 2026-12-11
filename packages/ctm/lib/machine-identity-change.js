'use strict';

// The ONE reader that
// turns a probe verdict into an "identity changed" observation.
//
// A registry row is PINNED to a minted instance id: a probe of the row's URL that answers with a
// DIFFERENT instance id is a definite identity change (the box is up, just not the one this row names),
// never a plain outage. Every mismatch verdict now carries the answering id (`observedInstanceId`), and
// this helper is the single place that recognises the code and extracts it — so the health walk, the
// name resolver and the skip reasons all agree on what "identity changed" means.
//
// Pure: no state, no clock, no I/O, no requires. `null` means "not an identity change" — a probe that
// is `ok`, a transport failure, a manifest fault, or a mismatch that (defensively) carried no id.

/**
 * @param {object} probe  a probe verdict (`{ code, observedInstanceId? }`)
 * @returns {{observedInstanceId: string}|null} the change, or null when this verdict is not one
 */
function identityChangeOf(probe) {
  if (!probe || typeof probe !== 'object') return null;
  if (probe.code !== 'machine_identity_mismatch') return null;
  const observed = probe.observedInstanceId;
  if (typeof observed !== 'string' || !observed) return null;
  return { observedInstanceId: observed };
}

module.exports = { identityChangeOf };
