'use strict';

// The row URL a machine row
// carries for an SSH/tailnet forward has the shape `http://<name>.localhost:<port>` (minted by
// bin/ctm-pool.js), and that forward LISTENS on the DIALLING host's 127.0.0.1 (bin/box-forward.js).
// RFC 6761 section 6.3 reserves the `*.localhost` names for the loopback interface, so the name is
// *supposed* to resolve to the loopback.
//
// MEASURED, Node v25.2.1 on this Mac: it does NOT.
//   node -e "require('dns').lookup('x.localhost',(e,a)=>console.log(e&&e.code,a))"  -> ENOTFOUND undefined
//   dns.promises.lookup('x.localhost', { all: true })                                -> ENOTFOUND
// Every `fetch()` of such a row therefore fails with `fetch failed / getaddrinfo ENOTFOUND`, which
// is what POST /api/machines answers as `machine_unreachable`, what `ctm-pool adopt --all` reports as
// `adopted 0/2 (unreachable)`, and what stops the sync feed from reaching a peer. Only the owner
// channel (lib/owner-machine-channel.js) and phone access (lib/phone-access.js) work, because they
// dial 127.0.0.1 themselves instead of the row's name.
//
// WHY A URL REWRITE AND NOT A `Host` HEADER: `Host` is a FORBIDDEN header name in Fetch — a fetch
// cannot set it at all — so preserving the row's name that way is not available. It is also not
// load-bearing: the target's identity is pinned by the manifest INSTANCE ID
// (lib/machine-registry.js `_probeManifest`), never by Host, and the target already treats the
// `127.*` peer as loopback (packages/shared/request-provenance.js). Rewriting the URL to
// `127.0.0.1:<port>` dials the same forward, on the interface it actually listens on, and changes
// nothing about what the answer is trusted to be.
//
// PURE: no IO, no DNS, no state.

// The SAME single-label regex as lib/owner-machine-channel.js: ONE label, then `.localhost`. A name
// like `a.b.localhost` is not a forward row.
const LOCALHOST_ROW_HOST_RE = /^[a-z0-9][a-z0-9-]*\.localhost$/;

/**
 * Rewrite a `<name>.localhost:<port>` row URL to its loopback form `127.0.0.1:<port>`, keeping the
 * path, query and hash verbatim (`http://box-a.localhost:3556/api/sync/manifest?x=1` ->
 * `http://127.0.0.1:3556/api/sync/manifest?x=1`).
 *
 * Every other URL is returned EXACTLY as given, so a caller can apply this at every dial site: a
 * malformed URL, a URL with userinfo, a protocol other than `http:`, a bare `localhost`, a LAN
 * address or a tailnet name all keep their original dial target.
 */
function loopbackDialUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return url; // expected: an unparsable URL is dialled as given and fails at the transport, as before
  }
  if (parsed.protocol !== 'http:') return url;
  if (parsed.username || parsed.password) return url;
  if (!LOCALHOST_ROW_HOST_RE.test(parsed.hostname.toLowerCase())) return url;
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return url;
  return `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
}

module.exports = { loopbackDialUrl, LOCALHOST_ROW_HOST_RE };
