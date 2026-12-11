'use strict';

const net = require('node:net');
const http = require('node:http');
const https = require('node:https');

const DEFAULT_ALLOWED_PROTOCOLS = ['http:', 'https:'];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Statuses the WHATWG Response constructor refuses to carry a body for; a real
// server may answer with one, so the pinned transport passes null there.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

class SsrfGuardError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SsrfGuardError';
    this.code = 'ERR_MEMDA_SSRF_GUARD';
    this.details = details;
  }
}

function validateSafeUrl(input, options = {}) {
  const {
    allowLocal = false,
    allowedProtocols = DEFAULT_ALLOWED_PROTOCOLS,
    resolvedAddresses = [],
  } = options;
  const parsed = parseUrl(input);
  if (!parsed.ok) return parsed;

  const protocolAllowed = allowedProtocols.includes(parsed.url.protocol);
  if (!protocolAllowed) {
    return failure('blocked-protocol', `URL protocol is not allowed: ${parsed.url.protocol}`, parsed.url);
  }

  const host = normalizeHostname(parsed.url.hostname);
  if (!host) return failure('missing-hostname', 'URL must include a hostname', parsed.url);

  if (!allowLocal) {
    if (isLocalHostname(host)) return failure('local-hostname', `URL hostname is local: ${host}`, parsed.url);
    if (isPrivateAddress(host)) return failure('private-address', `URL hostname resolves to private address: ${host}`, parsed.url);
    for (const address of resolvedAddresses || []) {
      if (isPrivateAddress(address)) {
        return failure('private-resolved-address', `URL hostname resolved to private address: ${address}`, parsed.url, { address });
      }
    }
  }

  return {
    ok: true,
    url: parsed.url.toString(),
    protocol: parsed.url.protocol,
    hostname: host,
  };
}

// Resolve a hostname ONCE and validate every answer. The result also carries the
// single address the caller must pin its connection to (`address`/`family`), so a
// second resolution can never be reached between this check and the connect.
async function validateSafeUrlAsync(input, options = {}) {
  const initial = validateSafeUrl(input, options);
  if (!initial.ok) return initial;

  const literalFamily = net.isIP(initial.hostname);
  if (options.allowLocal || !options.resolveHostname) {
    return literalFamily ? { ...initial, address: initial.hostname, family: literalFamily } : initial;
  }
  if (literalFamily) return { ...initial, address: initial.hostname, family: literalFamily };

  let resolved;
  try {
    resolved = await options.resolveHostname(initial.hostname);
  } catch (err) {
    return failure('dns-resolution-failed', `Could not resolve URL hostname: ${initial.hostname}`, initial.url, {
      error: err.message,
    });
  }

  const entries = (Array.isArray(resolved) ? resolved : [resolved])
    .map(item => typeof item === 'string' ? { address: item } : item)
    .filter(item => item && typeof item.address === 'string' && item.address);
  if (entries.length === 0) {
    return failure('dns-resolution-failed', `URL hostname resolved to no address: ${initial.hostname}`, initial.url);
  }

  const validated = validateSafeUrl(initial.url, { ...options, resolvedAddresses: entries.map(entry => entry.address) });
  if (!validated.ok) return validated;

  const first = entries[0];
  return { ...validated, address: first.address, family: net.isIP(first.address) || first.family };
}

function createSafeFetch(options = {}) {
  const {
    fetchImpl,
    transport,
    maxRedirects = 5,
    ...guardOptions
  } = options;

  const hop = resolveTransport({ fetchImpl, transport });

  return async function safeFetch(input, init = {}) {
    let currentUrl = inputToUrl(input);
    let redirects = 0;
    let protocol = null;

    while (true) {
      // One verified lookup per hop: assertSafeUrl resolves the name once and hands
      // back the address to pin. `address`/`lookup` below bind the connection to that
      // exact address, so nothing re-resolves the hostname on the way to the socket.
      const guard = await assertSafeUrl(currentUrl, guardOptions);
      if (protocol !== null && guard.protocol !== protocol) {
        throw new SsrfGuardError(`Redirect changed URL scheme: ${protocol} -> ${guard.protocol}`, {
          url: currentUrl, from: protocol, to: guard.protocol,
        });
      }
      protocol = guard.protocol;

      const response = await hop(currentUrl, {
        ...init,
        redirect: 'manual',
        address: guard.address,
        family: guard.family,
        servername: guard.hostname,
        lookup: guard.address ? createPinnedLookup(guard.address, guard.family) : undefined,
      });
      if (response && response.url && response.url !== currentUrl) {
        await assertSafeUrl(response.url, guardOptions);
      }

      if (init.redirect === 'manual' || !isRedirectResponse(response)) return response;
      const location = response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('location')
        : null;
      if (!location) return response;
      if (init.redirect === 'error') {
        throw new SsrfGuardError('Redirect received while redirect mode is error', { url: currentUrl, location });
      }
      if (redirects >= maxRedirects) {
        throw new SsrfGuardError('Too many redirects while fetching URL', { url: currentUrl, maxRedirects });
      }
      redirects += 1;
      currentUrl = new URL(location, currentUrl).toString();
      if (response.body && typeof response.body.cancel === 'function') {
        try { await response.body.cancel(); } catch {}
      }
    }
  };
}

// Pick the function that performs one hop. A caller-supplied `transport` (or a
// non-platform `fetchImpl`) is honoured verbatim. The platform `fetch` is NOT: it
// resolves the hostname itself and ignores the pinned `lookup`/`address`, which is
// exactly the TOCTOU window this module closes -- so it is replaced by the pinned
// default transport, which connects to the validated address.
function resolveTransport({ fetchImpl, transport } = {}) {
  if (typeof transport === 'function') return transport;
  if (typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch) return fetchImpl;
  return createPinnedTransport();
}

// A fetch-like transport built on node:http/https whose socket is bound to the
// pre-validated address. The URL keeps the ORIGINAL hostname, so the `Host` header,
// the TLS SNI `servername` and the certificate hostname check all still use the name;
// only the name resolution is short-circuited to the pinned address.
function createPinnedTransport(requestImpl) {
  return function pinnedTransport(url, init = {}) {
    const parsed = new URL(url);
    const request = typeof requestImpl === 'function'
      ? requestImpl
      : (parsed.protocol === 'https:' ? https.request : http.request);
    const requestOptions = pinnedRequestOptions(url, init);
    return new Promise((resolve, reject) => {
      const req = request(parsed, requestOptions, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode;
          const body = NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks);
          resolve(new Response(body, {
            status,
            statusText: res.statusMessage,
            headers: nodeHeadersToHeaders(res.headers),
          }));
        });
      });
      req.on('error', reject);
      if (init.body != null) req.write(init.body);
      req.end();
    });
  };
}

// The node:http(s) request options for one pinned hop. Exported (via _internal) so
// the pinning contract -- servername is the hostname, lookup returns the validated
// address without any DNS -- is testable without opening a socket.
function pinnedRequestOptions(url, init = {}) {
  const hostname = normalizeHostname(new URL(url).hostname);
  const requestOptions = {
    method: init.method || 'GET',
    headers: init.headers || {},
    servername: init.servername || hostname,
  };
  if (init.signal) requestOptions.signal = init.signal;
  if (init.address) requestOptions.lookup = createPinnedLookup(init.address, init.family);
  return requestOptions;
}

// A node-style `lookup` that ignores the hostname and always answers with the
// pre-validated address, honouring the `all` option. No DNS resolver is consulted.
function createPinnedLookup(address, family) {
  const resolvedFamily = family || net.isIP(address);
  return function pinnedLookup(hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    const lookupOptions = typeof options === 'function' ? {} : (options || {});
    if (lookupOptions.all) done(null, [{ address, family: resolvedFamily }]);
    else done(null, address, resolvedFamily);
  };
}

function nodeHeadersToHeaders(headers = {}) {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) out.append(key, item);
    } else if (value !== undefined) {
      out.append(key, value);
    }
  }
  return out;
}

async function assertSafeUrl(input, options = {}) {
  const result = await validateSafeUrlAsync(input, options);
  if (!result.ok) throw new SsrfGuardError(result.message, result);
  return result;
}

function parseUrl(input) {
  try {
    const url = input instanceof URL ? input : new URL(inputToUrl(input));
    return { ok: true, url };
  } catch (err) {
    return {
      ok: false,
      reason: 'invalid-url',
      message: `Invalid URL: ${err.message}`,
      url: String(input || ''),
    };
  }
}

function inputToUrl(input) {
  if (input instanceof URL) return input.toString();
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  if (input && typeof input === 'object' && typeof input.url === 'string') return input.url;
  return String(input || '');
}

function isRedirectResponse(response) {
  return response && REDIRECT_STATUSES.has(response.status);
}

function normalizeHostname(hostname) {
  return String(hostname || '')
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '')
    .split('%')[0]
    .toLowerCase();
}

function isLocalHostname(hostname) {
  const host = normalizeHostname(hostname);
  return host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'localdomain' ||
    host.endsWith('.localdomain') ||
    host.endsWith('.local');
}

function isPrivateAddress(address) {
  const value = normalizeHostname(address);
  const ipVersion = net.isIP(value);
  if (ipVersion === 4) return isPrivateIpv4(value);
  if (ipVersion === 6) return isPrivateIpv6(value);
  return false;
}

function isPrivateIpv4(address) {
  const parts = address.split('.').map(part => Number(part));
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(address) {
  const ip = normalizeHostname(address);
  const hextets = expandIpv6(ip);
  if (!hextets) return false;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  const upperZero = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;
  if (upperZero && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) return true; // :: and ::1
  // An IPv4 address carried inside IPv6: mapped (::ffff:0:0/96), the deprecated
  // compatible form (::/96) and the NAT64 well-known prefix (64:ff9b::/96) all
  // reach the embedded IPv4 host, so judge them by that address.
  const embedsIpv4 = (upperZero && (h5 === 0xffff || h5 === 0))
    || (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0);
  if (embedsIpv4) {
    return isPrivateIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff].join('.'));
  }
  if ((h0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((h0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((h0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  return false;
}

// Expand any valid IPv6 text form (compressed `::`, leading zeros, a trailing
// dotted IPv4) to its eight 16-bit groups, or null when it is not IPv6.
function expandIpv6(ip) {
  if (net.isIP(ip) !== 6) return null;
  let text = ip;
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const octets = dotted[2].split('.').map(Number);
    text = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const values = groups.map((group) => parseInt(group, 16));
  return values.length === 8 && values.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffff)
    ? values
    : null;
}

function failure(reason, message, url, details = {}) {
  return {
    ok: false,
    reason,
    message,
    url: url instanceof URL ? url.toString() : String(url || ''),
    ...details,
  };
}

module.exports = {
  SsrfGuardError,
  assertSafeUrl,
  createPinnedTransport,
  createSafeFetch,
  isLocalHostname,
  isPrivateAddress,
  validateSafeUrl,
  validateSafeUrlAsync,
  _internal: {
    createPinnedLookup,
    pinnedRequestOptions,
    resolveTransport,
  },
};
