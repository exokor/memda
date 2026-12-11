'use strict';

// The LAN edition's shared address policy: ONE pure classifier, required by both sides of the
// slice — the listener that enumerates this host's LAN IPv4 addresses (lib/lan-listener.js) and the
// dial path that decides whether a peer host is a pinned LAN dial (lib/peer-transport.js).
//
// WHY IT IS ITS OWN LEAF: the dial path used to take this predicate from lib/lan-listener.js, which
// pulled the whole HTTPS listener — plus lib/lan-tls.js and its native-lead TLS authority — into
// every module graph that reaches the dialer (measured: packages/ctm/db.js's forward
// closure grew by 4 files through that one edge, and the dialer never calls anything else in the
// listener). The predicate itself has no dependencies at all, so it lives here and both callers
// require THIS file. Nothing about the classification changed.
//
// Limit: address classification only. No IO, no DNS, no interface enumeration, no state — a caller
// that wants this host's addresses asks lib/lan-listener.js#listLanAddresses, which uses this.
//
// This leaf ALSO owns the TAILNET predicates — `TAILSCALE_IPV6_PREFIX`, `isTailscaleIPv4`,
// `isTailscaleIPv6` (MOVED here verbatim from lib/transport-security.js, which re-exports all three
// under their existing names) and `isTailnetHost`, the "is this host a tailnet address BY RANGE?"
// question the owner channel's plaintext rule asks. They live here for the same reason the LAN
// classifier does: a DIAL-PATH module (lib/owner-machine-channel.js) must be able to ask it without
// pulling lib/transport-security.js — and its ./plugin-ingress + packages/shared/plugin-host closure — into the
// dialer's module graph. Its one non-core require is the shared PURE request-provenance leaf, which
// already owns `stripIpv6Brackets` for this whole tree (re-implementing the trim here would be the
// second copy of a predicate the repo keeps in exactly one place).

const net = require('node:net');
const { stripIpv6Brackets } = require('@memda/shared/request-provenance');

/**
 * The one LAN-address classifier: a dotted-quad IPv4 inside 10/8, 172.16/12 or 192.168/16.
 * 169.254/16 (link local), 100.64/10 (CGNAT), loopback, multicast, "this network" and every
 * malformed spelling are all false — deliberately NOT a widening of
 * `lib/transport-security.js`'s `normalizeBindHost`, which keeps refusing wildcards.
 *
 * @param {string} value
 * @returns {boolean}
 */
function isPrivateLanIPv4(value) {
  const parts = String(value === undefined || value === null ? '' : value).trim().split('.');
  if (parts.length !== 4) return false;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const octet = Number(part);
    if (octet > 255) return false;
    octets.push(octet);
  }
  const [first, second] = octets;
  if (first === 10) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  return first === 192 && second === 168;
}

// --- the tailnet address predicates (moved verbatim from lib/transport-security.js) -------------

const TAILSCALE_IPV6_PREFIX = 'fd7a:115c:a1e0:';

/** Is `host` a tailnet IPv4 — 100.64.0.0/10, i.e. the CGNAT block Tailscale allocates from? */
function isTailscaleIPv4(host) {
  const h = stripIpv6Brackets(host);
  if (net.isIP(h) !== 4) return false;
  const parts = h.split('.').map((p) => Number(p));
  return parts.length === 4
    && parts[0] === 100
    && Number.isInteger(parts[1])
    && parts[1] >= 64
    && parts[1] <= 127;
}

/** Is `host` a tailnet IPv6 — the fd7a:115c:a1e0::/48 Tailscale allocates from? */
function isTailscaleIPv6(host) {
  const h = stripIpv6Brackets(host).toLowerCase();
  return net.isIP(h) === 6 && h.startsWith(TAILSCALE_IPV6_PREFIX);
}

/**
 * Is `host` a TAILNET ADDRESS — by RANGE, not by label? Either address family counts
 * (`isTailscaleIPv4` || `isTailscaleIPv6`); a `*.ts.net`, `*.local` or any other NAME never does,
 * because a name is a claim a row can simply write while the range is something the address either
 * is or is not. This is the whole basis of the owner channel's plaintext exemption
 * (lib/owner-machine-channel.js: a bearer may travel in the clear only inside the WireGuard tunnel).
 *
 * @param {string} hostname a hostname or IP literal, bracketed (`[fd7a::1]`) or bare
 * @returns {boolean}
 */
function isTailnetHost(hostname) {
  return isTailscaleIPv4(hostname) || isTailscaleIPv6(hostname);
}

module.exports = {
  isPrivateLanIPv4,
  isTailnetHost,
  isTailscaleIPv4,
  isTailscaleIPv6,
  TAILSCALE_IPV6_PREFIX,
};
