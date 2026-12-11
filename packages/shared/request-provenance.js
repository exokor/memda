'use strict';

// Canonical request-provenance primitives.
//
// Pure by construction: no filesystem, environment, network, process or cache
// access, and no mutable global registry — built-in URL parsing and immutable
// constants are the whole toolbox. Every export returns fresh plain data and
// never mutates or consumes the request it inspects.
//
// Accepted policy:
//   * A PRESENT Origin that is not an explicit, complete `http(s)://authority[/]`
//     origin is invalid — never coerced with String(value || ''), never split at
//     its first comma, never read as its first array element.
//   * ABSENT is a distinct admitted state; own-present ''/null/undefined is NOT
//     absence, it is invalid input.
//   * Referer/referrer are DOCUMENT URLs: paths, query and fragment are legal
//     there, and a comma inside a legitimate document path is not an origin
//     list. A malformed/remote/duplicated document reference only removes
//     anonymous-local privilege; it never defeats a valid service bearer.
//   * Anonymous local privilege still requires ALL of: an exact loopback
//     socket peer, no proxy/tunnel forwarding marker, no non-loopback browser
//     origin/document reference, and an absent/loopback Host. No DNS lookup is
//     ever performed, and a loopback Host alone never rescues a remote peer.
//
// This is the single canonical copy; the former byte-identical standalone twin at
// `packages/agent/shared/request-provenance.js` has been removed --
// memda now requires this file directly.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
// RFC 6761 reserves *.localhost for loopback, and browsers resolve it there.
// Header-name only: bind/listener/lockout code keeps the exact LOOPBACK_HOSTS set.
const LOCALHOST_SUBDOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost$/;

// Proxy/tunnel forwarding headers a genuinely local browser or CLI never sends.
// A devtunnel (or any reverse proxy) forwards remote traffic to CTM/Memda over
// the loopback interface, so socket.remoteAddress alone cannot tell local apart
// from tunneled. Exactly nine names — absent/null/blank values are not markers.
// Appends `x-ctm-relay-tunnel`: the marker header a plugin ingress
// terminator writes on every request it forwards to CTM's ingress Unix socket,
// so any request that ever reaches CTM over a TCP path still carries a
// marker. v1 has exactly one fixed name; the header is data, not a plugin selector.
const PROXY_FORWARDING_HEADERS = Object.freeze([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'x-real-ip',
  'x-ms-original-host',
  'x-original-host',
  'cf-connecting-ip',
  'x-ctm-relay-tunnel',
]);

// ---------------------------------------------------------------------------
// The
// `x-ctm-*` header registry. The relay terminator used to delete the whole
// NAMESPACE — `PROXY_HEADER_RE` matched any `x-ctm-` name — so a browser on a
// relay origin silently lost its own application headers. The rule replaces the
// namespace with an explicit, frozen classification: `END_TO_END_CTM_HEADERS`
// are the browser's own headers that raise no authority and must be passed
// through; `AUTHORITY_CTM_HEADERS` name authority and must be stripped (the
// relay's `relay-tunnel` is re-derived from the OPEN meta, never forwarded).
//
// FAIL-CLOSED: a header in NEITHER list is stripped, so a new browser header is
// refused until it is classified here (the registry test in
// packages/ctm/tests/ctm-header-registry.test.js forces that).
//
// A header is END-TO-END only when its server reader does exactly one of:
//   (a) validates it against state bound to the already-authenticated principal;
//   (b) uses it as a correlation / idempotency id;
//   (c) treats it as a parameter authorized separately and already accepted in
//       another UNSTRIPPED form (the `?machine=` query, the purge intent id).
// Anything a server reader uses to choose WHOSE authority applies is AUTHORITY.
//
// header -> { reader, class } (documentation only; the relay reads the name set).
const CTM_HEADER_CLASSES = Object.freeze({
  // (a) double-submit secret validated against the owner session's own token.
  'x-ctm-csrf': { reader: 'packages/ctm/lib/owner-request-integrity.js:60-64', class: 'a' },
  // (b) correlation / idempotency ids. None of these choose authority.
  'x-ctm-client-id': { reader: 'packages/ctm/lib/api/settings-write.js:103', class: 'b' },
  'x-ctm-upload-request-id': { reader: 'packages/ctm/lib/api/session-images.js:188', class: 'b' },
  'x-ctm-history-request-id': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:58', class: 'b' },
  'x-ctm-history-mode': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:61', class: 'b' },
  'x-ctm-history-cycle-id': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:60', class: 'b' },
  'x-ctm-history-cursor': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:62', class: 'b' },
  'x-ctm-history-controller-instance-id': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:74', class: 'b' },
  'x-ctm-history-contract-version': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:59', class: 'b' },
  'x-ctm-history-requested-generation': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:63', class: 'b' },
  'x-ctm-history-requested-ordering-generation': { reader: 'packages/ctm/lib/api/session-messages/parts/01-functions.js:65', class: 'b' },
  // The image marker is a RESPONSE header (written lib/api-prompts.js:1938, read
  // public/js/message-renderer/init/01.js:147) — no server request reader uses it
  // to choose authority, so it raises none.
  'x-ctm-image': { reader: 'packages/ctm/lib/api-prompts.js:1938', class: 'b' },
  // (c) a parameter authorized separately and already accepted unstripped.
  'x-ctm-machine': { reader: 'packages/ctm/lib/machine-host-history.js:146', class: 'c' },
  'x-ctm-purge-intent': { reader: 'packages/ctm/lib/prompt-purge-http.js:58', class: 'c' },
  'x-ctm-legacy-purge-intent': { reader: 'packages/ctm/lib/prompt-purge-http.js:112', class: 'c' },
  // (c) the peer lane's capability declaration. `lib/tunnel-ws-compression.js:38`
  // (CAPS_HEADER) reads it ONLY to admit permessage-deflate at upgrade, and
  // `capsOf` (:76) unions it with the same value the browser lane passes
  // UNSTRIPPED as `?caps=` — advisory, never auth/rules/scopes, so passing the
  // header raises no authority the unstripped query does not already carry.
  'x-ctm-caps': { reader: 'packages/ctm/lib/tunnel-ws-compression.js:38', class: 'c' },
});

const END_TO_END_CTM_HEADERS = Object.freeze(Object.keys(CTM_HEADER_CLASSES));

// Authority: a server reader uses each of these to choose WHOSE authority
// applies. They never travel through the relay terminator; member traffic that
// needs them rides the pinned tunnel instead.
const AUTHORITY_CTM_HEADERS = Object.freeze([
  'x-ctm-owner-assert', // packages/ctm/lib/program/owner-auth.js:20
  'x-ctm-forwarded-by', // packages/ctm/lib/fleet-session-lists.js:85
  'x-ctm-sync-peer', // packages/ctm/lib/auth-context.js:165,444
  'x-ctm-peer-link', // packages/ctm/lib/remote-machine-create/parts/02-peer-credential.js:8
  'x-ctm-session-id', // packages/ctm/lib/browser-host-api.js:106
  'x-ctm-relay-tunnel', // re-derived from the OPEN meta (a plugin ingress writes it outbound)
]);

// Whitespace (including NBSP/unicode spaces) plus C0/C1 control bytes. Node's
// HTTP parser may strip wire whitespace before a value is exposed; this rejects
// whatever the value still carries and claims nothing about the bytes it does not.
const WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

// Explicit origin authority syntax: scheme + `//` + a non-empty authority with
// no embedded slash, optionally followed by exactly ONE `/`. Checked BEFORE URL
// parsing so the forgiving parser can never launder `http:localhost`,
// backslashes, `/./`, `/?`, `/#` or a `user:pass@authority` into an origin.
const ORIGIN_AUTHORITY_RE = /^(https?):\/\/([^/]+)\/?$/i;
const ABSOLUTE_HTTP_RE = /^https?:\/\//i;

function stripIpv6Brackets(host) {
  const s = String(host || '').trim();
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

// The EXACT three-name loopback set (no *.localhost expansion): bind/listener/
// lockout code keeps this set, header-name tests use isLoopbackHostName.
function isLoopbackHost(host) {
  const h = stripIpv6Brackets(host).toLowerCase();
  return LOOPBACK_HOSTS.has(h);
}

// Header-name test for Host / X-Forwarded-Host / Origin / Referer hostnames.
// RFC 6761 reserves *.localhost for loopback, and browsers resolve it there.
// The socket-peer and proxy-marker checks still run first everywhere.
function isLoopbackHostName(name) {
  const h = stripIpv6Brackets(String(name || '')).toLowerCase();
  return isLoopbackHost(h) || LOCALHOST_SUBDOMAIN_RE.test(h);
}

function hostHeaderName(host) {
  const raw = String(host || '').trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end >= 0 ? raw.slice(1, end).toLowerCase() : stripIpv6Brackets(raw).toLowerCase();
  }
  return raw.replace(/:\d+$/, '').toLowerCase();
}

function isLoopbackAddress(address) {
  const h = stripIpv6Brackets(address).toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h === '::ffff:127.0.0.1';
}

function hasOwn(object, key) {
  return !!object && Object.prototype.hasOwnProperty.call(object, key);
}

// Every occurrence of `name` in the raw header list, in wire order. A complete
// rawHeaders array with a non-string name/value (broken parity) is invalid
// input, not an absent header: we cannot prove the request carried no Origin.
function rawHeaderOccurrences(req, name) {
  const rawHeaders = req ? req.rawHeaders : undefined;
  if (rawHeaders === undefined || rawHeaders === null) return { ok: true, values: [] };
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return { ok: false, values: [] };
  const values = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const key = rawHeaders[index];
    const value = rawHeaders[index + 1];
    if (typeof key !== 'string' || typeof value !== 'string') return { ok: false, values: [] };
    if (key.toLowerCase() === name) values.push(value);
  }
  return { ok: true, values };
}

// Complete singleton header extraction. Deliberately avoids
// `String(value || '')`, trim, split and array indexing: an own-present
// undefined/null, or ANY array (even of length 1), is invalid input, and a
// duplicate raw occurrence is refused even when the two values are identical.
// When both representations exist they must agree — no convenient pick.
function readSingletonHeader(req, name) {
  const headers = req && typeof req === 'object' ? req.headers : null;
  const own = hasOwn(headers, name);
  let normalized = '';
  if (own) {
    const value = headers[name];
    if (typeof value !== 'string') return { state: 'invalid' };
    normalized = value;
  }
  const raw = rawHeaderOccurrences(req, name);
  if (!raw.ok) return { state: 'invalid' };
  if (raw.values.length > 1) return { state: 'invalid' };
  if (raw.values.length === 1) {
    if (own && raw.values[0] !== normalized) return { state: 'invalid' };
    return { state: 'present', value: raw.values[0] };
  }
  if (own) return { state: 'present', value: normalized };
  return { state: 'absent' };
}

// A browser Origin: explicit authority syntax first, URL normalization second.
// Returns the normalized origin/hostname (preserving the allowed case and
// default-port normalization) or null when the value is not a complete origin.
function parseOriginValue(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw === 'null') return null;
  if (WHITESPACE_OR_CONTROL_RE.test(raw)) return null;
  if (raw.includes('\\') || raw.includes(',') || raw.includes('@')) return null;
  if (raw.includes('?') || raw.includes('#')) return null;
  const match = ORIGIN_AUTHORITY_RE.exec(raw);
  if (!match || !match[2]) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    // Not a URL at all (e.g. a bare authority, or a broken IPv6 literal).
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.pathname !== '/') return null;
  if (url.search || url.hash) return null;
  if (!url.hostname) return null;
  if (url.origin === 'null') return null;
  return { origin: url.origin, hostname: url.hostname };
}

// A document reference (Referer/referrer): an absolute http(s) URL whose path,
// query and fragment are all legitimate. Only the parts that make it not a
// document URL at all remove local trust.
function parseDocumentReference(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw === 'null') return null;
  if (WHITESPACE_OR_CONTROL_RE.test(raw)) return null;
  if (raw.includes('\\')) return null;
  if (!ABSOLUTE_HTTP_RE.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    // Not a URL at all — the reference is malformed, so it cannot be local.
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  if (url.origin === 'null') return null;
  return { origin: url.origin, hostname: url.hostname };
}

// A browser Origin/Referer hostname counts as loopback iff it is the exact
// loopback set, OR it is a *.localhost name that matches the request's own Host
// (same-origin page). A DIFFERENT *.localhost name (e.g. evil.localhost driving
// box-a.localhost) is a genuinely cross-origin page and must NOT be trusted.
function isLoopbackBrowserOriginHost(originHostname, req) {
  const host = String(originHostname || '').toLowerCase();
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  if (!LOCALHOST_SUBDOMAIN_RE.test(host)) return false;
  return host === hostHeaderName(req?.headers?.host || '');
}

// The ONE document-reference inspector (referer/referrer). Fresh plain data:
//   {state:'absent',  documents: []}
//   {state:'invalid', documents: []}
//   {state:'valid',   documents: [{origin, hostname}, ...]}  (one per present alias)
//
// A document URL's path/query/fragment — including commas inside a legitimate
// path — is valid. What removes document trust is exactly what makes the value
// not a single complete absolute http(s) document reference: an own-present
// empty/null/undefined/array/non-string, a raw duplicate occurrence (even
// identical), a raw/normalized disagreement, credentials, a backslash,
// whitespace/control bytes, a relative or opaque value. No raw header value,
// parsed URL object or mutable registry escapes, and this is NOT a global 403
// condition: an invalid document reference only removes anonymous-local trust.
function inspectRequestDocumentReferences(req) {
  const documents = [];
  for (const name of ['referer', 'referrer']) {
    const read = readSingletonHeader(req, name);
    if (read.state === 'invalid') return { state: 'invalid', documents: [] };
    if (read.state !== 'present') continue;
    const parsed = parseDocumentReference(read.value);
    if (!parsed) return { state: 'invalid', documents: [] };
    documents.push({ origin: parsed.origin, hostname: parsed.hostname });
  }
  if (!documents.length) return { state: 'absent', documents: [] };
  return { state: 'valid', documents };
}

// {state:'absent'} | {state:'invalid', code:'origin_not_allowed'} |
// {state:'valid', origin, hostname}. Fresh plain data, never the raw header in
// diagnostics, never a parsed URL object.
function inspectRequestOrigin(req) {
  const read = readSingletonHeader(req, 'origin');
  if (read.state === 'invalid') return { state: 'invalid', code: 'origin_not_allowed' };
  if (read.state === 'absent') return { state: 'absent' };
  const parsed = parseOriginValue(read.value);
  if (!parsed) return { state: 'invalid', code: 'origin_not_allowed' };
  return { state: 'valid', origin: parsed.origin, hostname: parsed.hostname };
}

// Fail-closed browser-provenance veto: true also for malformed/duplicated Origin
// or document-reference values, not only for remote ones. Every present document
// reference must itself be local — a local Origin never rescues a remote/malformed
// referer, and vice versa.
function hasNonLoopbackBrowserOrigin(req) {
  const origin = readSingletonHeader(req, 'origin');
  if (origin.state === 'invalid') return true;
  if (origin.state === 'present') {
    const parsed = parseOriginValue(origin.value);
    if (!parsed) return true;
    if (!isLoopbackBrowserOriginHost(parsed.hostname, req)) return true;
  }
  const references = inspectRequestDocumentReferences(req);
  if (references.state === 'invalid') return true;
  for (const document of references.documents) {
    if (!isLoopbackBrowserOriginHost(document.hostname, req)) return true;
  }
  return false;
}

// The browser
// Fetch Metadata signal naming the SITE a request was initiated by. A genuinely local client (CLI,
// hook, curl, Node/agent fetch) sends no Sec-Fetch-Site at all. `cross-site` with NO Origin and NO
// Referer/referrer is the blind shape a page on another website produces (an image or a navigation
// from a `Referrer-Policy: no-referrer` page), and it removes
// anonymous-local trust. A cross-site request that names its page keeps today's verdict: a remote or
// malformed Origin/Referer is already refused by hasNonLoopbackBrowserOrigin, and a loopback one (a
// page on another local origin, e.g. an allow-listed profile probe via CTM_PROFILE_PROBE_ORIGINS)
// can only read, because the CTM wall's origin gate refuses its state-changing requests.
// `same-site` (same host, another port: the CTM page's own profile-probe / source-ledger GETs to a
// sibling instance) and `none` (typed or bookmarked navigation) keep today's trust, and a
// navigation is additionally only ever served on the static leg, outside the wall. An own-present
// malformed/duplicated value is refused, mirroring hasNonLoopbackBrowserOrigin's fail-closed posture
// for the other browser signals.
function hasCrossSiteFetchMetadata(req) {
  const read = readSingletonHeader(req, 'sec-fetch-site');
  if (read.state === 'invalid') return true;
  if (read.state !== 'present') return false;
  if (String(read.value).trim().toLowerCase() !== 'cross-site') return false;
  if (readSingletonHeader(req, 'origin').state !== 'absent') return false;
  return inspectRequestDocumentReferences(req).state === 'absent';
}

function hasProxyForwardingMarkers(req) {
  const headers = (req && req.headers) || {};
  for (const name of PROXY_FORWARDING_HEADERS) {
    if (!hasOwn(headers, name)) continue;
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

// SECURITY INVARIANT: loopback === fully-trusted local admin, but ONLY for
// requests that are provably on-box. Trust requires ALL of: (1) a loopback
// socket peer, (2) no proxy/tunnel forwarding markers, (3) no non-loopback (and
// no malformed) browser Origin/Referer/referrer, (4) a loopback (or absent)
// Host, and (5) no blind `Sec-Fetch-Site: cross-site` request. A managed
// tunnel forwards remote clients to 127.0.0.1, so any signal that the request
// originated off-box forces normal bearer authentication.
// The x-forwarded-host/forwarded.host check transport-security also runs is
// subsumed here: every one of those names is a marker above, so a non-blank one
// already vetoes before the Host comparison.
function isLoopbackRequest(req) {
  // Reach, checked FIRST — before the plugin ingress mark below: a request that
  // arrived on a reverse reach link is remote by construction, even when its
  // socket peer happens to look loopback, because the transport is a
  // `CONNECT` stream H's `http.Server` was handed by `lib/reach-ingress.js`
  // (`socket[Symbol.for('ctm.ingress.reach')] = { linkId, grantId }`). Read
  // through the global symbol registry so this standalone copy never requires a
  // CTM file.
  if (req?.socket?.[Symbol.for('ctm.ingress.reach')]) return false;
  // The generic transport mark: a socket accepted by ANY registered plugin ingress
  // listener is remote by construction (the listener sets `socket[Symbol.for('ctm.ingress.plugin')]
  // = { pluginId, listenerId }`, see packages/ctm/lib/server-listeners.js). Read through the
  // global symbol registry so this standalone copy never requires a CTM file.
  if (req?.socket?.[Symbol.for('ctm.ingress.plugin')]) return false;
  // A socket accepted by a LAN listener is remote by construction — the
  // listener marks it `socket[Symbol.for('ctm.ingress.lan')] = true`
  // (packages/ctm/lib/lan-listener.js). The address check below already refuses a private
  // IPv4; the mark is the defence-in-depth half, covering a request that reaches a loopback peer
  // through a proxy or a forwarded dial. Read through the global symbol registry so this standalone
  // copy never requires a CTM file.
  if (req?.socket?.[Symbol.for('ctm.ingress.lan')]) return false;
  if (!isLoopbackAddress(req?.socket?.remoteAddress || '')) return false;
  if (hasProxyForwardingMarkers(req)) return false;
  if (hasNonLoopbackBrowserOrigin(req)) return false;
  if (hasCrossSiteFetchMetadata(req)) return false;
  const host = hostHeaderName(req?.headers?.host || '');
  return !host || isLoopbackHostName(host);
}

// ---------------------------------------------------------------------------
// The self-diagnosing local 401/403 hint.
//
// EXPLAIN, NEVER LOOSEN. The verdicts above are untouched: no check is
// weakened, no route is opened and no status code changes. These three helpers
// only name the cause of a refusal that ALREADY happened, and they return
// nothing at all for a request that carries no forwarding marker and has an
// absent/valid Origin — such a request's refusal body stays byte-identical.
//
// `origin_invalid` outranks `proxy_forwarding_headers`: a present-but-invalid
// Origin is refused whether or not the socket peer is loopback.
// ---------------------------------------------------------------------------

// The received Origin value CLASS — never the raw header (at most the
// class, never a value that could carry a token or an attacker-chosen string).
// Read through the same complete-singleton reader as inspectRequestOrigin, so an
// own-present null/duplicated Origin is 'malformed', not laundered into 'null'.
function originValueClass(req) {
  const read = readSingletonHeader(req, 'origin');
  if (read.state === 'present' && read.value === 'null') return 'null';
  return 'malformed';
}

// 'origin_invalid' | 'proxy_forwarding_headers' | null.
//
// 'proxy_forwarding_headers' requires BOTH a loopback TCP PEER and a forwarding
// marker: a managed tunnel forwards a remote client to 127.0.0.1, so that pair
// is exactly the shape a local proxy client produces. A remote caller that
// merely sends X-Forwarded-For is refused on other grounds and gets no hint, so
// the hint never teaches a prober anything it did not already send. The peer
// test is the raw socket address, NOT isLoopbackRequest — the latter would be
// false for precisely this request (a marker vetoes it), hiding the hint.
function proxyRefusalHint(req) {
  if (inspectRequestOrigin(req).state === 'invalid') return 'origin_invalid';
  if (isLoopbackAddress((req && req.socket && req.socket.remoteAddress) || '')
    && hasProxyForwardingMarkers(req)) {
    return 'proxy_forwarding_headers';
  }
  return null;
}

const PROXY_FORWARDING_HINT_MESSAGE = 'This request reached CTM through a proxy. Add localhost and 127.0.0.1 to your proxy client\'s bypass list.';

// The one-line human explanation that rides WITH the hint. For origin_invalid the
// direct URL is named only when the request's own Host is loopback (the port the
// user must open); otherwise the URL is omitted rather than guessed.
function proxyRefusalMessage(req, hint) {
  if (hint === 'proxy_forwarding_headers') return PROXY_FORWARDING_HINT_MESSAGE;
  if (hint !== 'origin_invalid') return null;
  const host = String((req && req.headers && req.headers.host) || '');
  const port = /:(\d+)$/u.exec(host);
  const direct = port && isLoopbackHostName(hostHeaderName(host)) ? ` at http://localhost:${port[1]}/` : '';
  return `The browser sent an invalid Origin header (${originValueClass(req)}). Open CTM directly${direct} rather than through a proxy or sandboxed page.`;
}

// The composite a refusal site merges into its JSON body: null when no hint
// applies (the caller then emits its exact pre-change bytes), otherwise
// `{ hint, message }` plus `origin` (the value class) for origin_invalid.
function proxyRefusalNotice(req) {
  const hint = proxyRefusalHint(req);
  if (!hint) return null;
  const notice = { hint };
  if (hint === 'origin_invalid') notice.origin = originValueClass(req);
  notice.message = proxyRefusalMessage(req, hint);
  return notice;
}

module.exports = {
  AUTHORITY_CTM_HEADERS,
  END_TO_END_CTM_HEADERS,
  hasNonLoopbackBrowserOrigin,
  hasProxyForwardingMarkers,
  originValueClass,
  proxyRefusalHint,
  proxyRefusalNotice,
  hostHeaderName,
  inspectRequestDocumentReferences,
  inspectRequestOrigin,
  isLoopbackAddress,
  isLoopbackHost,
  isLoopbackHostName,
  isLoopbackRequest,
  stripIpv6Brackets,
};
