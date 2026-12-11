'use strict';

// The ONE managed-tunnel
// (phone-ingress) predicate every machine-base-URL write site calls, and the refusal code it raises
// — a phone-ingress host must never be persisted as a peer base URL (a row like that makes every
// hub->box peer call 401 peer_via_phone_ingress on the box).
//
// WHY IT IS ITS OWN LEAF: the machine-registry probe (lib/machine-registry/parts/01-probe-agent.js)
// is one of those write sites, and taking this predicate from lib/canonical-origin.js dragged
// canonical-origin's other dependency — lib/transport-security.js, and transport-security's own
// lib/plugin-ingress.js — into packages/ctm/db.js's forward closure through the probe
// (measured: 583 > the 580 ceiling). The predicate needs exactly one thing, the managed-tunnel
// suffix registry, and the registry is read at CALL TIME (never cached at module load), so a plugin
// that registers a suffix later in the process is still honoured.
//
// lib/canonical-origin.js requires this file and RE-EXPORTS both names, so every existing caller and
// test keeps its import path. The predicate itself is unchanged.
//
// Limit: one host-based predicate plus its code. No IO, no state, no caching — a caller that wants
// an ORIGIN-level managed-tunnel answer asks lib/canonical-origin.js#managedTunnelSuffixFor.

const pluginHost = require('@memda/shared/plugin-host');

// The error code is fixed.
const MACHINE_URL_PHONE_INGRESS = 'machine_url_is_phone_ingress';

/**
 * Is this machine base URL a managed-tunnel (phone-ingress) host?
 *
 * Host-based on purpose: a base URL may carry a path (`https://x.r.memda.sh/ctm` is the same ingress
 * host), which the origin-only `managedTunnelSuffixFor` would not see. The suffix registry is read at
 * CALL TIME, like every other managed-tunnel read, so a plugin that registers later is honoured.
 *
 * @param {string} url
 * @returns {boolean}
 */
function machineUrlIsPhoneIngress(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  if (!raw) return false;
  let hostname = '';
  try {
    hostname = new URL(raw).hostname.toLowerCase();
  } catch {
    return false; /* expected: an unparsable URL is a different refusal (machine_url_required), not this one */
  }
  if (!hostname) return false;
  // Suffixes are registered as `.zone.tld` (plugin-host enforces the leading dot), so a plain
  // `endsWith` is a label-boundary match and never matches a bare `r.memda.sh` origin.
  return pluginHost.listManagedTunnelSuffixes().some((suffix) => hostname.endsWith(suffix));
}

module.exports = {
  machineUrlIsPhoneIngress,
  MACHINE_URL_PHONE_INGRESS,
};
