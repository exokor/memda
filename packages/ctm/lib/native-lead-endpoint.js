'use strict';

//
// The PUBLIC, credential-free endpoint of a native Claude lead —
// `https://127.0.0.1:<port>/native-lead/v1`.
//
// The carrier is mTLS, and the public half of that identity is not a credential: the certificate and
// its SHA-256 fingerprint are public metadata, and what TLS proves is possession of the PRIVATE KEY
// (the listener verifies the presented chain against the local CA and then resolves the live
// registry entry for the fingerprint). A certificate alone — copied out of a file, a log or a status
// panel — grants nothing. So this endpoint carries no secret, and CTM's own `ctml_` token stays
// private internal revoke/registration identity rather than something this module ever mints or
// appends ("the ctml token remains private internal revoke/registration identity; it is absent
// from URLs and native auth headers").
//
// This module owns ONLY the fixed-prefix grammar: build, claim/parse, and suffix validation. It is a
// pure leaf — no I/O, no DB, no registry, no TLS, no model choices, and no require-time side effects
// — so the proxy can call it before it authenticates anything, and a diagnostic path can read the
// fixed prefix without reaching state.
//
// Two invariants hold for every function here:
//   * a value that CLAIMS the reserved namespace is never reported as `not-native`, so a malformed
//     reserved-path spelling can never fall through to the legacy keychain-bearing ingress;
//   * an `invalid` result is a FIXED SHAPE that carries a bounded code and nothing else — never the
//     raw request target — while a `native` result carries only the caller's own opaque suffix/query
//     (The public endpoint and the certificate fingerprint are metadata, not authorization).
//
// Note what is deliberately NOT here: the parser never adds, mints or appends a CTM credential, and it
// does not police caller data on the way through. A suffix or query that happens to spell something
// token-shaped is opaque caller bytes to preserve, not a grant to honour or a special case to refuse —
// the rejected capability-URL transport never shipped, so it needs no compatibility grammar. Authority
// lives only in the listener's certificate check against the live registry.

// The fixed public prefix, WITHOUT a trailing slash — `buildNativeLeadBaseUrl({port})` is exactly
// this prefix on the loopback TLS port, and a request's API suffix starts at the next '/'.
const NATIVE_LEAD_PREFIX = '/native-lead/v1';
// The claimed namespace, one segment ABOVE the fixed version: `/native-lead/v2/...` is a claim on
// this namespace too, and must be rejected rather than handed to legacy dispatch.
const NATIVE_LEAD_NAMESPACE = '/native-lead/';
const NATIVE_LEAD_CLAIM = '/native-lead';
const NATIVE_LEAD_INVALID_CODE = 'native_endpoint_invalid';
const LOOPBACK_HOST = '127.0.0.1';
const MAX_TCP_PORT = 65535;
// The proxy's own internal namespaces ("Deny admin/health/non-native paths on TLS"). Rejecting
// them in the syntax primitive is what keeps this endpoint from ever addressing CTM's own control
// surface; the fixed upstream origin has no such endpoints either.
const DENIED_FIRST_SEGMENTS = new Set(['_admin', '_health']);

function hasControlByte(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Percent-decode, for namespace CLAIMING only. The decoded text is never parsed, never forwarded
// and never returned: an encoded spelling of the reserved namespace is a claim that is rejected,
// not a path that is rewritten ("no decoding result is ever forwarded").
//
// The decoder is deliberately TOLERANT and total: a percent escape is decoded byte-wise, and an
// escape that is not two hex digits (a malformed `%zz`, or a `%` at the end) is kept literally.
// `decodeURIComponent` cannot be used here — it throws on ANY malformed escape or malformed UTF-8
// sequence in the whole string, so one bad byte in the query or suffix would silently hide the
// claim and let a reserved-path spelling fall through to legacy dispatch.
function decodeForClaim(rawUrl) {
  if (rawUrl.indexOf('%') === -1) return rawUrl;
  let decoded = '';
  for (let index = 0; index < rawUrl.length; index += 1) {
    const char = rawUrl[index];
    if (char !== '%') {
      decoded += char;
      continue;
    }
    const escape = rawUrl.slice(index + 1, index + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(escape)) {
      decoded += char;
      continue;
    }
    // String.fromCharCode on the raw byte never throws on a partial/stray UTF-8 sequence; the
    // result is only ever fed to the ASCII prefix check below.
    decoded += String.fromCharCode(parseInt(escape, 16));
    index += 2;
  }
  return decoded;
}

function claimsReservedNamespace(value) {
  if (typeof value !== 'string') return false;
  // Case-insensitive on purpose: a differently-cased spelling is still a claim on the reserved
  // namespace (never routed to legacy dispatch), while only the exact lowercase spelling can parse.
  const lowered = value.toLowerCase();
  return lowered === NATIVE_LEAD_CLAIM
    || lowered.startsWith(NATIVE_LEAD_NAMESPACE)
    || lowered.startsWith(`${NATIVE_LEAD_CLAIM}?`);
}

/**
 * The one supported local endpoint for a native Claude lead. It carries no credential — the client
 * certificate is public identity material, TLS proves possession of the private key, and CTM's own
 * registration token is never part of this URL.
 * @param {{port:number}} input loopback HTTPS port; the listener binds it at the proxy's HTTP port + 1
 * @returns {string} `https://127.0.0.1:<port>/native-lead/v1` (no trailing slash, no secret)
 * @throws {TypeError} on a non-integer/out-of-range port; the message embeds no caller value
 */
function buildNativeLeadBaseUrl(input = {}) {
  const { port } = input && typeof input === 'object' ? input : {};
  if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
    throw new TypeError('buildNativeLeadBaseUrl: port must be an integer TCP port between 1 and 65535');
  }
  return `https://${LOOPBACK_HOST}:${port}${NATIVE_LEAD_PREFIX}`;
}

// A suffix is the raw API path forwarded to the fixed upstream origin. It starts with exactly one
// '/', carries no empty segment (so `//host` can never form an authority), no raw or encoded
// separator, no dot segment, and no control byte. Nothing here is decoded; the raw text is what would
// be forwarded, which is why encoded separators and encoded dots are rejected outright. Within those
// structural bounds the text is opaque caller data: it is never inspected for anything
// credential-shaped, because a name or a value in a path is not an authorization decision.
function isAcceptableSuffixPath(suffix) {
  if (typeof suffix !== 'string' || suffix.length < 2) return false;
  if (suffix[0] !== '/' || suffix[1] === '/') return false;
  if (hasControlByte(suffix) || suffix.includes('\\')) return false;
  if (/%2f|%5c|%2e|%00/i.test(suffix)) return false;
  const segments = suffix.split('/');
  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index] === '' || segments[index] === '.' || segments[index] === '..') return false;
  }
  if (DENIED_FIRST_SEGMENTS.has(segments[1])) return false;
  return true;
}

/**
 * Claim and parse a raw origin-form request target.
 *
 * An absolute-form target (`https://host/native-lead/v1/...`) is deliberately `not-native`: the
 * existing upstream constructor rejects it before OAuth or upstream forwarding, and honouring a
 * client-supplied authority here would weaken that, not fix it.
 * @param {string} rawOriginTarget the raw `req.url` spelling, never a parsed URL
 * @returns {{kind:'not-native'}|{kind:'invalid',code:string}|{kind:'native',suffix:string,query:string}}
 *   `query` keeps its raw spelling including the leading '?' when one is present. An `invalid` result is
 *   the fixed `{code}` shape only, so a rejected claim never echoes the caller's text; a `native` result
 *   carries the caller's own opaque suffix/query verbatim as DATA. Nothing here mints, adds or looks up a
 *   credential, and nothing in the suffix/query is read as authority — not even when it spells something
 *   token-shaped.
 */
function parseNativeLeadRequestUrl(rawOriginTarget) {
  if (typeof rawOriginTarget !== 'string' || rawOriginTarget === '') return { kind: 'not-native' };
  if (!claimsReservedNamespace(rawOriginTarget)) {
    // The claim is re-checked on a tolerant decode of the SAME string, so an encoded spelling of
    // the namespace is claimed even when some later escape is malformed.
    if (!claimsReservedNamespace(decodeForClaim(rawOriginTarget))) return { kind: 'not-native' };
    return { kind: 'invalid', code: NATIVE_LEAD_INVALID_CODE };
  }
  // Claimed: only the exact lowercase fixed prefix can ever parse. Anything else — a case variant, an
  // encoded spelling, a wrong version, the bare namespace, or trailing text glued to the version — is
  // rejected here and never reaches a caller.
  if (!rawOriginTarget.startsWith(NATIVE_LEAD_PREFIX)) return { kind: 'invalid', code: NATIVE_LEAD_INVALID_CODE };
  const suffixAndQuery = rawOriginTarget.slice(NATIVE_LEAD_PREFIX.length);
  if (hasControlByte(suffixAndQuery) || suffixAndQuery.includes('\\')) {
    return { kind: 'invalid', code: NATIVE_LEAD_INVALID_CODE };
  }
  const queryStart = suffixAndQuery.indexOf('?');
  const suffix = queryStart === -1 ? suffixAndQuery : suffixAndQuery.slice(0, queryStart);
  const query = queryStart === -1 ? '' : suffixAndQuery.slice(queryStart);
  if (!isAcceptableSuffixPath(suffix)) return { kind: 'invalid', code: NATIVE_LEAD_INVALID_CODE };
  return { kind: 'native', suffix, query };
}

module.exports = {
  NATIVE_LEAD_PREFIX,
  NATIVE_LEAD_INVALID_CODE,
  buildNativeLeadBaseUrl,
  parseNativeLeadRequestUrl,
};
