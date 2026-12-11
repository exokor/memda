'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');

// The request-provenance predicates (loopback peer/Host tests, the
// proxy-marker list, and the complete singleton Origin/document-reference
// grammar) are the canonical pure owner at ../../shared/request-provenance —
// re-exported below under their existing names so every current consumer keeps
// its import. Nothing here re-derives or re-parses those values.
const {
  hasProxyForwardingMarkers,
  hostHeaderName,
  inspectRequestDocumentReferences,
  inspectRequestOrigin,
  isLoopbackAddress,
  isLoopbackHost,
  isLoopbackHostName,
  isLoopbackRequest,
  proxyRefusalNotice,
  stripIpv6Brackets,
} = require('@memda/shared/request-provenance');
// An ingress request is remote, its scheme and trusted host come from the
// registered listener's declared trust policy — never from a header. The host itself is
// resolved off the request path (a plugin refreshes it), so this is an in-memory read.
const { INGRESS_PLUGIN } = require('./plugin-ingress');
const pluginHost = require('@memda/shared/plugin-host');

// A marked socket whose listener is no longer registered (rolled back, typo'd mark) keeps
// every remote rule with NO trusted host: fail closed, never "unmarked".
const FAIL_CLOSED_INGRESS = Object.freeze({
  host: () => '', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true,
});

/**
 * The declared trust policy of the plugin ingress listener that accepted
 * this request's socket, or null for an ordinary (unmarked) socket. Core interprets the
 * policy with the fixed rules below; a plugin only supplies the trusted host.
 */
function ingressPolicy(req) {
  const socket = req?.socket;
  if (!socket) return null;
  const mark = socket[INGRESS_PLUGIN];
  if (!mark) return null;
  return pluginHost.getIngressListener(mark.pluginId, mark.listenerId)?.trust || FAIL_CLOSED_INGRESS;
}

function ingressTrustedHost(policy) {
  try {
    return String(policy.host() || '');
  } catch {
    return ''; // expected: a throwing host() is "no trusted host" — fail closed
  }
}

/**
 * Every hostname the listener serves, from its optional `trust.hosts()` — the
 * declared `host()` first when the plugin supplies no such function. Lower-cased, empties dropped,
 * deduped, and `[]` for a policy whose `hosts()` throws (fail closed to the `host()` rule). Pure
 * and synchronous: the request path must never await a plugin.
 */
function ingressTrustedHosts(policy) {
  if (!policy) return [];
  let values;
  try {
    values = typeof policy.hosts === 'function' ? policy.hosts() : [ingressTrustedHost(policy)];
  } catch {
    return []; // expected: a throwing hosts() means "no trusted hosts" — fail closed
  }
  const hosts = [];
  for (const value of [].concat(values || [])) {
    const host = String(value || '').toLowerCase().trim();
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

// The tailnet address predicates MOVED to the shared PURE leaf lib/lan-shared.js, so a
// dial-path module (lib/owner-machine-channel.js, which must ask "is this host a tailnet address?"
// before letting the pool bearer travel in the clear) can ask it WITHOUT pulling this module — and its
// ./plugin-ingress + packages/shared/plugin-host closure — into the dialer's module graph; lib/lan-shared.js's
// header records that same closure-growth incident. They are re-exported below under their existing
// names, so every current consumer keeps its import and nothing is re-derived here.
const { isTailscaleIPv4, isTailscaleIPv6 } = require('./lan-shared');

function firstHeaderValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw || '').split(',')[0].trim();
}

function stripHeaderQuotes(value) {
  const raw = String(value || '').trim();
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1);
  }
  return raw;
}

function parseForwardedHeader(value) {
  const first = firstHeaderValue(value);
  const out = {};
  for (const piece of first.split(';')) {
    const idx = piece.indexOf('=');
    if (idx < 0) continue;
    const key = piece.slice(0, idx).trim().toLowerCase();
    const val = stripHeaderQuotes(piece.slice(idx + 1));
    if (key && val) out[key] = val;
  }
  return out;
}

function cleanHostHeaderValue(value) {
  const raw = stripHeaderQuotes(firstHeaderValue(value));
  if (!raw) return '';
  if (/[\s/?#@\\]/.test(raw)) return '';
  return raw;
}

// A plugin-contributed managed-tunnel suffix (for example a
// plugin's own tenant zone) joins the managed-tunnel families. Nothing here
// hard-codes a domain: the suffixes come from the plugin registry. This is the ONLY change:
// `classifyTunnelRequest`'s trusted-host branch (`trustedForwardedHost` returns
// the listener's declared trusted host on an ingress socket) then reports `kind: 'tunnel'`
// for such traffic with no new branch here, which is what gives it an egress-ledger row
// and the permessage-deflate offer.
function isManagedHttpsTunnelHost(host) {
  const name = hostHeaderName(host);
  return name.endsWith('.devtunnels.ms')
    || name.endsWith('.trycloudflare.com')
    || (!!name && pluginHost.listManagedTunnelSuffixes().some((suffix) => name.endsWith(suffix)));
}

function trustedForwardedHost(req) {
  // On a plugin ingress socket the trusted host is the listener's own
  // declared host — NEVER a header value (a forged `X-Forwarded-Host: 127.0.0.1` cannot
  // make ingress traffic look local). '' means "no trusted host", which is fail-closed.
  //
  // A listener may also serve ALIAS names besides that declared one — a relay
  // holds target aliases besides its own relay name, listed in `trust.hosts()` — so a request whose
  // own `Host` names one of those served names reports it (a phone paired at `box-b.r.memda.sh` must
  // see `https://box-b.r.memda.sh`, not the box's own `box-a.r.memda.sh`); any other `Host`, or a
  // listener with no declared host, still resolves to the declared host, never an untrusted header.
  const ingress = ingressPolicy(req);
  if (ingress) {
    const declared = ingressTrustedHost(ingress);
    const requestHost = hostHeaderName(req?.headers?.host || '');
    if (declared && requestHost && ingressTrustedHosts(ingress).includes(requestHost)) {
      return requestHost;
    }
    return declared;
  }
  if (!isLoopbackAddress(req?.socket?.remoteAddress || '')) return '';
  const directHostName = hostHeaderName(req?.headers?.host || '');
  if (directHostName && !isLoopbackHostName(directHostName)) return '';
  const forwarded = parseForwardedHeader(req?.headers?.forwarded || '');
  return cleanHostHeaderValue(
    req?.headers?.['x-forwarded-host']
    || req?.headers?.['x-original-host']
    || req?.headers?.['x-ms-original-host']
    || forwarded.host
  );
}

// The forwarded-header family a
// reverse proxy (Dev Tunnels, cloudflared) adds to a request it forwards to CTM over
// loopback. Exactly these six names; a blank/absent value is not a marker.
const FORWARDED_FAMILY = Object.freeze([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'x-original-proto',
  'forwarded',
]);

function forwardedFamilyPresent(headers) {
  for (const name of FORWARDED_FAMILY) {
    if (!Object.prototype.hasOwnProperty.call(headers, name)) continue;
    const value = headers[name];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.some((entry) => String(entry || '').trim() !== '')) return true;
      continue;
    }
    if (String(value).trim() !== '') return true;
  }
  return false;
}

/**
 * ONE classifier for "did this request arrive through a managed public tunnel?"
 *
 * The observed production shape is a loopback socket carrying forwarded headers
 * (`x-forwarded-host` = the tunnel hostname) while `req.headers.host` is the
 * on-box value — so a Host-only test fires on nothing. This is the only place
 * allowed to look at Host for that question.
 *
 * @param {import('http').IncomingMessage} req
 * @returns {{ kind: 'tunnel'|'forwarded'|'local', hostSeen: 'public'|'loopback'|'other', tunnelHost: string }}
 *   kind:     'tunnel'    the direct Host, trustedForwardedHost(req) or the raw x-forwarded-host
 *                         names a managed HTTPS tunnel host (*.devtunnels.ms / *.trycloudflare.com)
 *             'forwarded' loopback peer + at least one FORWARDED_FAMILY header, no tunnel host named
 *             'local'     everything else (on-box desktop, LAN, tailnet)
 *   hostSeen: class of the DIRECT Host hostname ('other' when Host is absent)
 *   tunnelHost: the managed tunnel hostname (no port, lowercase) that decided kind==='tunnel', else ''
 *
 * Total and deterministic: never throws on a missing req/headers/socket.
 */
function classifyTunnelRequest(req) {
  const headers = (req && typeof req.headers === 'object' && req.headers) || {};
  const directHostName = hostHeaderName(headers.host || '');
  const hostSeen = !directHostName
    ? 'other'
    : (isManagedHttpsTunnelHost(directHostName) ? 'public'
      : (isLoopbackHostName(directHostName) ? 'loopback' : 'other'));
  // A request that arrived on a reach link is remote by
  // construction — the transport is a `CONNECT` stream H's `http.Server` was
  // handed by `lib/reach-ingress.js` (`socket[Symbol.for('ctm.ingress.reach')] =
  // { linkId, grantId }`), so it is never loopback, tailnet or local in any
  // predicate. Read through the global symbol registry so this standalone copy
  // never requires a CTM file (same pattern as the ingress marks below).
  if (req?.socket?.[Symbol.for('ctm.ingress.reach')]) return { kind: 'tunnel', hostSeen, tunnelHost: '' };
  if (hostSeen === 'public') return { kind: 'tunnel', hostSeen, tunnelHost: directHostName };
  const trusted = trustedForwardedHost(req);
  if (trusted && isManagedHttpsTunnelHost(trusted)) {
    return { kind: 'tunnel', hostSeen, tunnelHost: hostHeaderName(trusted) };
  }
  const rawForwardedHost = cleanHostHeaderValue(headers['x-forwarded-host']);
  if (rawForwardedHost && isManagedHttpsTunnelHost(rawForwardedHost)) {
    return { kind: 'tunnel', hostSeen, tunnelHost: hostHeaderName(rawForwardedHost) };
  }
  const peerIsLoopback = isLoopbackAddress((req && req.socket && req.socket.remoteAddress) || '');
  if (peerIsLoopback && forwardedFamilyPresent(headers)) {
    return { kind: 'forwarded', hostSeen, tunnelHost: '' };
  }
  return { kind: 'local', hostSeen, tunnelHost: '' };
}

function cleanIpHeaderValue(value) {
  let raw = stripHeaderQuotes(firstHeaderValue(value));
  if (!raw || raw.toLowerCase() === 'unknown') return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    raw = end >= 0 ? raw.slice(1, end) : stripIpv6Brackets(raw);
  } else if (net.isIP(raw) === 0) {
    const colonCount = (raw.match(/:/g) || []).length;
    if (colonCount === 1 && /^\d+\.\d+\.\d+\.\d+:\d+$/.test(raw)) {
      raw = raw.replace(/:\d+$/, '');
    }
  }
  raw = stripIpv6Brackets(raw);
  return net.isIP(raw) ? raw : '';
}

function forwardedClientIp(req) {
  // An ingress terminator writes X-Forwarded-For from the peer it
  // observed, so on an ingress socket the FIRST hop of XFF is the client IP. Absent or
  // malformed -> '' (never the socket's Unix path, never a loopback rescue).
  if (ingressPolicy(req)?.clientIp === 'xff-first') return cleanIpHeaderValue(req?.headers?.['x-forwarded-for']);
  const forwarded = parseForwardedHeader(req?.headers?.forwarded || '');
  for (const value of [
    req?.headers?.['x-forwarded-for'],
    req?.headers?.['x-real-ip'],
    req?.headers?.['cf-connecting-ip'],
    forwarded.for,
  ]) {
    const ip = cleanIpHeaderValue(value);
    if (ip) return ip;
  }
  return '';
}

function requestClientIp(req) {
  // This is the rate-limit / lockout key (`_remoteIpFromReq`), so an
  // ingress request must resolve to the terminator-reported XFF hop and never to the
  // Unix-socket peer (whose remoteAddress is empty — an unkeyed '' lockout, i.e. no
  // lockout at all).
  if (ingressPolicy(req)) return forwardedClientIp(req);
  const direct = stripIpv6Brackets(req?.socket?.remoteAddress || '');
  if (!isLoopbackAddress(direct)) return direct;
  const tunnelHost = trustedForwardedHost(req) || cleanHostHeaderValue(req?.headers?.host);
  if (!isManagedHttpsTunnelHost(tunnelHost)) return direct;
  const forwardedIp = forwardedClientIp(req);
  if (forwardedIp && !isLoopbackAddress(forwardedIp)) return forwardedIp;
  const tunnelName = hostHeaderName(tunnelHost);
  return tunnelName ? `tunnel:${tunnelName}` : direct;
}

function primaryProcessIpLockoutExemptions(primaryHost) {
  const out = new Set(['127.0.0.1', '::1']);
  const host = stripIpv6Brackets(primaryHost).trim();
  if (host && !isLoopbackHost(host)) out.add(host);
  return Array.from(out);
}

// Go-Live wizard bootstrap trust boundary (loopback-or-tailnet). Broader than
// isLoopbackRequest: also trusts a request
// whose socket peer is a Tailscale address, PROVIDED it carries none of the
// signals that mean the request actually arrived through a tunnel/proxy sitting
// on that address (proxy-forwarding markers, or a Host/Origin naming a managed
// public tunnel host). This mirrors isLoopbackRequest's fail-closed posture —
// same tunnel-forwarding threat, just admitting one more genuinely-local peer
// class (the tailnet) alongside loopback.
function isLocalOrTailnetRequest(req) {
  if (isLoopbackRequest(req)) return true;
  const remoteAddress = stripIpv6Brackets(req?.socket?.remoteAddress || '');
  if (!isTailscaleIPv4(remoteAddress) && !isTailscaleIPv6(remoteAddress)) return false;
  if (hasProxyForwardingMarkers(req)) return false;
  const forwardedHost = trustedForwardedHost(req);
  if (forwardedHost && isManagedHttpsTunnelHost(forwardedHost)) return false;
  const host = hostHeaderName(req?.headers?.host || '');
  if (host && isManagedHttpsTunnelHost(host)) return false;
  // Complete, validated browser provenance — a malformed Origin is never
  // trusted, and document references come from the ONE canonical inspector
  // (singleton extraction + document grammar; no local re-implementation).
  const originState = inspectRequestOrigin(req);
  if (originState.state === 'invalid') return false;
  if (originState.state === 'valid' && isManagedHttpsTunnelHost(originState.hostname)) return false;
  const references = inspectRequestDocumentReferences(req);
  if (references.state === 'invalid') return false;
  for (const document of references.documents) {
    // The tailnet branch keeps its own BROADER policy: it vetoes only a managed
    // public tunnel hostname, not every non-loopback document.
    if (isManagedHttpsTunnelHost(document.hostname)) return false;
  }
  return true;
}

function normalizeBindHost(value) {
  const raw = String(value || '').trim() || '127.0.0.1';
  const host = stripIpv6Brackets(raw);
  const lower = host.toLowerCase();
  if (lower === '0.0.0.0' || lower === '::' || lower === '*') {
    return {
      ok: false,
      code: 'wildcard_host_not_allowed',
      message: 'CTM_HOST must be localhost or a specific Tailscale address, not a wildcard bind.',
    };
  }
  if (isLoopbackHost(host) || isTailscaleIPv4(host) || isTailscaleIPv6(host)) {
    return { ok: true, host: lower === 'localhost' ? 'localhost' : host };
  }
  return {
    ok: false,
    code: 'unsupported_host',
    message: 'CTM_HOST must be 127.0.0.1, ::1, localhost, or a Tailscale 100.64.0.0/10 or fd7a:115c:a1e0::/48 address.',
  };
}

function getBindHostCandidates(interfaces = os.networkInterfaces()) {
  const out = [{
    value: '127.0.0.1',
    label: 'Localhost only',
    family: 'IPv4',
    interface: 'lo0',
    kind: 'loopback',
  }];
  const seen = new Set(out.map((item) => item.value));
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    for (const addr of addrs || []) {
      const address = stripIpv6Brackets(addr.address || '');
      if (!address || seen.has(address)) continue;
      const tailscale = isTailscaleIPv4(address) || isTailscaleIPv6(address);
      if (!tailscale) continue;
      seen.add(address);
      out.push({
        value: address,
        label: `${name} ${address}`,
        family: addr.family || (net.isIP(address) === 6 ? 'IPv6' : 'IPv4'),
        interface: name,
        kind: 'tailscale',
      });
    }
  }
  return out;
}

function splitOriginList(raw) {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean);
  return String(raw || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function parseAllowedOrigins(raw) {
  const origins = [];
  const seen = new Set();
  for (const item of splitOriginList(raw)) {
    try {
      const u = new URL(item);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) continue;
      if (!seen.has(u.origin)) {
        seen.add(u.origin);
        origins.push(u.origin);
      }
    } catch {}
  }
  return origins;
}

function requestProtocol(req, hostOverride = '') {
  // An ingress terminator speaks TLS to the peer and forwards in the
  // clear over the Unix socket, so an ingress request is https by construction — never by
  // a header. This is also what gives ingress traffic HSTS and `Secure` cookies
  // (applySecurityHeaders keys off the same decision).
  if (ingressPolicy(req)?.scheme === 'https') return 'https';
  if (req?.socket?.encrypted) return 'https';
  const forwardedHeader = parseForwardedHeader(req?.headers?.forwarded || '');
  const forwarded = (firstHeaderValue(req?.headers?.['x-forwarded-proto']) || forwardedHeader.proto || '').toLowerCase();
  if (forwarded === 'https' || forwarded === 'http') return forwarded;
  return isManagedHttpsTunnelHost(hostOverride || req?.headers?.host || '') ? 'https' : 'http';
}

function requestOrigin(req) {
  const host = trustedForwardedHost(req) || cleanHostHeaderValue(req?.headers?.host);
  if (!host) return '';
  const protocol = requestProtocol(req, host);
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return '';
  }
}

function originHostIsLoopback(origin) {
  try {
    return isLoopbackHostName(new URL(origin).hostname);
  } catch {
    return false;
  }
}

// The REQUEST's own Origin is checked FIRST — a present-but-invalid
// request Origin never yields a trusted browser origin, whatever candidate the
// caller passes. Then the accepted browser value must be an explicit,
// complete absolute http(s) URL: never an array, own-present empty/null,
// whitespace/control, a backslash, credentials, a comma inside the AUTHORITY, an
// opaque/null origin or a non-http(s) scheme — so this helper can no longer
// launder `http:localhost`, a broken authority or an Origin list into a trusted
// origin. A comma in a legitimate document path/query/fragment stays admissible.
//
// A DOCUMENT reference's path/query/fragment is tolerated here because this
// helper's non-Origin consumer (lib/mobile-auth-api.js requestWebAuthnOrigin,
// which derives the WebAuthn RP id and is NOT an authorization decision)
// legitimately passes a Referer. Authorization callers do not rely on that
// tolerance: originAllowed() validates the request's own Origin against the
// exact shared ORIGIN-ONLY grammar (inspectRequestOrigin) BEFORE reaching here.
const ABSOLUTE_HTTP_URL_RE = /^https?:\/\//i;
const AUTHORITY_ONLY_RE = /^https?:\/\/([^/?#]*)/i;
const HEADER_WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

function normalizeBrowserOriginValue(input) {
  if (typeof input !== 'string') return '';
  if (!input || input === 'null') return '';
  if (HEADER_WHITESPACE_OR_CONTROL_RE.test(input)) return '';
  if (input.includes('\\')) return '';
  if (!ABSOLUTE_HTTP_URL_RE.test(input)) return '';
  const authority = AUTHORITY_ONLY_RE.exec(input);
  if (!authority || !authority[1] || authority[1].includes(',')) return '';
  let url;
  try {
    url = new URL(input);
  } catch {
    // Not a URL at all: nothing to normalize, and never a trusted origin.
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (!url.hostname) return '';
  if (url.origin === 'null') return '';
  if (url.host.includes(',')) return '';
  return url.origin;
}

function requestBrowserOrigin(req, input) {
  // A request whose own Origin is present-but-invalid is refused here,
  // before any normalization of the candidate input.
  if (inspectRequestOrigin(req).state === 'invalid') return '';
  const parsedOrigin = normalizeBrowserOriginValue(input);
  if (!parsedOrigin) return '';
  if (!originHostIsLoopback(parsedOrigin)) return parsedOrigin;

  const forwarded = trustedForwardedHost(req);
  if (!isManagedHttpsTunnelHost(forwarded)) return parsedOrigin;
  return requestOrigin(req) || parsedOrigin;
}

function originAllowed(req, allowedOriginsRaw) {
  const fetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return {
      ok: false,
      code: 'fetch_site_not_allowed',
      message: 'Cross-site mutating requests are not allowed.',
    };
  }

  // Strict, complete Origin state BEFORE the tunnel/allowlist normalization, so
  // a malformed or own-present-empty Origin can never fail open here — whether
  // this is reached from the HTTP listener or from a direct helper call.
  const originState = inspectRequestOrigin(req);
  if (originState.state === 'invalid') {
    return { ok: false, code: 'origin_not_allowed', message: 'Invalid Origin header.' };
  }
  if (originState.state === 'absent') return { ok: true };

  const origin = requestBrowserOrigin(req, originState.origin);
  if (!origin) {
    return { ok: false, code: 'origin_not_allowed', message: 'Invalid Origin header.' };
  }

  const allowed = new Set(parseAllowedOrigins(allowedOriginsRaw));
  const sameOrigin = requestOrigin(req);
  if (sameOrigin) allowed.add(sameOrigin);
  if (allowed.has(origin)) return { ok: true };
  return { ok: false, code: 'origin_not_allowed', message: 'Origin is not on the CTM allowlist.' };
}

function authorizeRequestOrigin(req, rule, options = {}) {
  if (!rule || !rule.mutation) return { ok: true };
  return originAllowed(req, options.allowedOrigins);
}

// --- invalid-Origin rejection: the ONE rejection shape and the two
// listener-boundary guards. Deliberately tiny, synchronous and pure: they must
// reject a present-but-invalid Origin BEFORE any route dispatch, URL parsing,
// query-token handling, CORS/OPTIONS short circuit, auth resolution, ledger
// write or DB read — and must never echo the raw Origin, a bearer or a cookie.
const ORIGIN_NOT_ALLOWED_BODY = '{"error":"origin_not_allowed"}';

// The 403 body is now a function of the request, so a refusal that a local
// proxy or an invalid browser Origin explains can name its cause. The status, the check and the
// bytes are untouched for every other request: proxyRefusalNotice() returns null and this returns
// ORIGIN_NOT_ALLOWED_BODY itself.
function originNotAllowedBody(req) {
  const notice = proxyRefusalNotice(req);
  return notice ? JSON.stringify({ error: 'origin_not_allowed', ...notice }) : ORIGIN_NOT_ALLOWED_BODY;
}

function writeOriginNotAllowedResponse(res, req) {
  const body = originNotAllowedBody(req);
  res.writeHead(403, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// Shared HTTP-listener boundary (every created CTM listener routes through it).
// Returns true when it rejected the request.
function rejectInvalidOriginRequest(req, res) {
  if (inspectRequestOrigin(req).state !== 'invalid') return false;
  writeOriginNotAllowedResponse(res, req);
  return true;
}

// WebSocket-upgrade boundary: a finite HTTP 403 on the owned upgrade socket,
// before the compression offer is adjusted and before any ws ticket is
// resolved. The queued response must flush before teardown — never destroy
// first — and no ticket is consumed, pre-consumed, regenerated or re-routed
// through a new query/header field at this seam.
function rejectInvalidOriginUpgrade(req, socket) {
  // An ingress upgrade must carry exactly
  // `Origin: https://<declared trusted host>` -- no Origin, a foreign site, or a listener
  // with no trusted host yet ('') is refused before any WebSocket handling.
  //
  // The relay client stamps `Host` with the name the VISITOR used and only when that
  // name is one this box serves (its own relay name plus every held alias — `trust.hosts()`). So an
  // alias upgrade (`Host: box…`, `Origin: https://box…`) must be admitted, while a `Host` that
  // disagrees with the `Origin` (or names a host this listener does not serve) is refused: the
  // request's own Host must be a served name AND the Origin must be exactly `https://` that name.
  // A listener without `hosts` keeps the previous rule unchanged.
  const ingress = ingressPolicy(req);
  const ingressHost = ingress ? ingressTrustedHost(ingress) : '';
  const origin = req.headers?.origin;
  let ingressRefused = false;
  if (ingress) {
    const requestHost = hostHeaderName(req.headers?.host || '');
    const servedNameAdmitted = !!ingressHost && !!requestHost
      && origin === `https://${requestHost}`
      && ingressTrustedHosts(ingress).includes(requestHost);
    // The declared host unchanged: no Host header at all, or a Host that names that same host.
    const declaredHostAdmitted = !!ingressHost
      && origin === `https://${ingressHost}`
      && (!requestHost || requestHost === ingressHost);
    ingressRefused = !servedNameAdmitted && !declaredHostAdmitted;
  }
  if (!ingressRefused && inspectRequestOrigin(req).state !== 'invalid') return false;
  // The body stays EMPTY (a WS-upgrade refusal is a raw 403 line, not JSON).
  // The cause rides on one non-null header instead, and only when a hint applies — otherwise the
  // response is byte-identical to before.
  const notice = proxyRefusalNotice(req);
  const lines = [
    'HTTP/1.1 403 Forbidden',
    'Connection: close',
    'Content-Type: application/json',
  ];
  if (notice) lines.push(`X-CTM-Hint: ${notice.hint}`);
  lines.push('Content-Length: 0', '', '');
  const response = lines.join('\r\n');
  try {
    socket.end(response);
  } catch {
    // Expected: the peer may already be gone (EPIPE/ECONNRESET) — the upgrade
    // is refused either way and nothing else may run for this socket.
    try { socket.destroy(); } catch { /* expected: already torn down */ }
  }
  return true;
}

function appendHeaderValue(res, name, value) {
  if (!res || typeof res.getHeader !== 'function' || typeof res.setHeader !== 'function') return;
  const existing = res.getHeader(name);
  if (!existing) {
    res.setHeader(name, value);
    return;
  }
  const values = Array.isArray(existing) ? existing : String(existing).split(',').map((item) => item.trim());
  if (!values.includes(value)) res.setHeader(name, [...values, value].join(', '));
}

function securityCspForPath(pathname = '/', options = {}) {
  const mobileStrict = String(pathname || '').startsWith('/m/') || pathname === '/m';
  const nonce = String(options.cspNonce || '').trim();
  const scriptSrc = mobileStrict
    ? [`'self'`, ...(nonce ? [`'nonce-${nonce}'`] : [])].join(' ')
    : `'self' 'unsafe-inline'`;
  const styleSrc = `'self' 'unsafe-inline'`;
  // The phone's boot-failure probe reads a PEER hub's public manifest with
  // `mode:'cors'`. CSP3 path matching (host-source path with no trailing slash = exact path,
  // `*` for host/port) lets the mobile policy name that ONE fixed path — constant size, never
  // roster-derived — instead of a scheme-wide `http:`/`https:` or a bare `*`, so no API path of
  // any origin becomes reachable. This is an allowance for the FIRST HOP's public manifest path
  // only: it is not XSS or redirect isolation, and a response that redirected would be matched by
  // its redirect target's own URL — only OUR probe's `redirect:'error'` refuses to follow one.
  // Desktop policy is untouched.
  const connectSrc = mobileStrict
    ? `'self' ws: wss: http://*:*/m/manifest.json https://*:*/m/manifest.json`
    : `'self' ws: wss: http://localhost:* http://127.0.0.1:*`;
  const frameAncestors = `'self'`;
  return [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    `img-src 'self' data: blob:`,
    `font-src 'self' data:`,
    `connect-src ${connectSrc}`,
    `worker-src 'self'`,
    `manifest-src 'self'`,
    `frame-ancestors ${frameAncestors}`,
    `base-uri 'self'`,
    `object-src 'none'`,
    `form-action 'self'`,
  ].join('; ');
}

function applySecurityHeaders(req, res, options = {}) {
  if (!res || typeof res.setHeader !== 'function') return;
  const pathname = options.pathname || (() => {
    try { return new URL(req?.url || '/', `http://${req?.headers?.host || 'localhost'}`).pathname; }
    catch { return '/'; }
  })();
  const protocol = requestProtocol(req);
  res.setHeader('Content-Security-Policy', securityCspForPath(pathname, options));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), payment=()');
  appendHeaderValue(res, 'Vary', 'Sec-Fetch-Site');
  if (protocol === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (String(pathname || '').startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function loadTlsOptions(env = process.env, fsImpl = fs) {
  const certPath = String(env.CTM_TLS_CERT || '').trim();
  const keyPath = String(env.CTM_TLS_KEY || '').trim();
  if (!certPath && !keyPath) return { enabled: false, scheme: 'http' };
  if (!certPath || !keyPath) {
    throw new Error('CTM_TLS_CERT and CTM_TLS_KEY must be set together.');
  }
  return {
    enabled: true,
    scheme: 'https',
    certPath,
    keyPath,
    options: {
      cert: fsImpl.readFileSync(certPath),
      key: fsImpl.readFileSync(keyPath),
    },
  };
}

module.exports = {
  applySecurityHeaders,
  classifyTunnelRequest,
  FORWARDED_FAMILY,
  getBindHostCandidates,
  isLoopbackHost,
  isLoopbackHostName,
  isLoopbackRequest,
  isLocalOrTailnetRequest,
  isTailscaleIPv4,
  isTailscaleIPv6,
  loadTlsOptions,
  normalizeBindHost,
  originAllowed,
  parseAllowedOrigins,
  primaryProcessIpLockoutExemptions,
  requestClientIp,
  requestBrowserOrigin,
  requestOrigin,
  requestProtocol,
  // The two primitive resolvers the ingress trust matrix pins
  // directly (trusted host and client IP); requestOrigin()/requestClientIp() layer
  // their own fallbacks on top of these.
  trustedForwardedHost,
  forwardedClientIp,
  ingressPolicy,
  // The listener's full served-name set (its declared host plus any alias names),
  // read by the WS-upgrade admission path above.
  ingressTrustedHosts,
  rejectInvalidOriginRequest,
  rejectInvalidOriginUpgrade,
  authorizeRequestOrigin,
  splitOriginList,
};
