'use strict';

// The
// three pieces of CA-certificate logic shared by every provider-save/test
// HTTP route (http/model-admin.js's raw create + test-connection, http/
// setup-api.js's edit-in-place save), pulled out of model-admin.js so that
// file's changes are call sites only (a review note — the
// file-size ratchet exists to push new logic out of the big files, not to
// let them keep growing in place).

const crypto = require('node:crypto');

const CA_CERT_PEM_MAX_BYTES = 64 * 1024;
const CERT_EXPIRY_WARN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Validate an optional PEM CA certificate submitted from either provider
 * dialog. Returns { ok, value, error }. `value` is undefined for a
 * blank/absent field (caller decides create-vs-keep) and null is never
 * returned here — an explicit clear is out of scope here.
 */
function validateCaCertPemField(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error: 'caCert must be a string' };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: undefined };
  if (Buffer.byteLength(trimmed, 'utf8') > CA_CERT_PEM_MAX_BYTES) {
    return { ok: false, error: 'caCert exceeds the 64 KB limit' };
  }
  if (!trimmed.startsWith('-----BEGIN CERTIFICATE-----') || !trimmed.includes('-----END CERTIFICATE-----')) {
    return { ok: false, error: 'caCert must be a PEM certificate (starting with -----BEGIN CERTIFICATE-----)' };
  }
  // A PEM-shaped string that is not an X.509 certificate is rejected
  // here, once, for both save routes. The message never echoes the input.
  let inspection;
  try {
    inspection = inspectCaCertPem(trimmed);
  } catch {
    /* expected: node's X509 parse error text is not safe to relay; the fixed message below is the disposition */
    return { ok: false, error: 'caCert is not a valid X.509 certificate' };
  }
  return { ok: true, value: trimmed, inspection };
}

/**
 * Describe a pasted CA certificate without ever returning the PEM.
 * Inspects the FIRST certificate in the text; https.request's `ca` option
 * (llm/ca-trust-fetch.js passes the whole stored string) trusts ALL of them,
 * which the multi-certificate warning states. Throws on text that is not an
 * X.509 certificate (the caller maps that to a 400 without echoing input).
 */
function inspectCaCertPem(pem) {
  const blocks = String(pem || '').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
  if (blocks.length === 0) throw new Error('no certificate found');
  const cert = new crypto.X509Certificate(blocks[0]);
  const oneLine = (dn) => String(dn || '').split('\n').join(', ');
  const validToMs = Date.parse(cert.validTo);
  const validTo = Number.isFinite(validToMs) ? new Date(validToMs).toISOString() : String(cert.validTo);
  const selfSigned = cert.subject === cert.issuer && cert.verify(cert.publicKey);
  const isCa = cert.ca === true;
  const warnings = [];
  if (blocks.length > 1) {
    warnings.push(`Only the first certificate in the pasted text is inspected; ${blocks.length} were found. All of them are trusted.`);
  }
  if (!isCa) {
    warnings.push(`This is a server certificate, not an authority. It expires on ${validTo}.`);
  } else if (!selfSigned) {
    warnings.push(`This is an intermediate authority. It expires on ${validTo}.`);
  }
  if (Number.isFinite(validToMs) && validToMs - Date.now() < CERT_EXPIRY_WARN_MS) {
    warnings.push(validToMs < Date.now()
      ? `This certificate expired on ${validTo}.`
      : `This certificate expires on ${validTo}.`);
  }
  return {
    subject: oneLine(cert.subject),
    issuer: oneLine(cert.issuer),
    valid_to: validTo,
    fingerprint256: cert.fingerprint256,
    is_ca: isCa,
    self_signed: selfSigned,
    warnings,
  };
}

const TLS_TRUST_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
]);
const TLS_CODES = new Set([...TLS_TRUST_CODES, 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']);
const TLS_TRUST_HINT = "This endpoint's certificate is signed by a private authority. Paste that authority's root certificate into the provider's CA certificate field.";
const TLS_HINTS = {
  CERT_HAS_EXPIRED: "The endpoint's certificate has expired.",
  ERR_TLS_CERT_ALTNAME_INVALID: "The endpoint's certificate does not cover this host name or address.",
};

// Codes that say the endpoint itself cannot be reached (a configuration
// problem, not a problem with the row being processed).
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH']);
const AUTH_REJECTED_HINT = 'The provider rejected the API key.';
const UNREACHABLE_HINT = 'The endpoint could not be reached.';

// 401/403 from the provider: the adapters' structured status field first
// (openai SDK APIError.status, Ollama's err.status, a decorated providerError),
// the message only when there is none (Ollama's streaming paths throw
// "Ollama API error 401: ..." with no field).
function authStatusOf(err) {
  for (const candidate of [err && err.providerError && err.providerError.status, err && err.status, err && err.statusCode]) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value >= 100 && value < 600) return (value === 401 || value === 403) ? value : null;
  }
  const m = /^(?:.*?\b(?:error|HTTP|status)[\s:]+)?(401|403)\b/i.exec(err && err.message ? String(err.message) : '');
  return m ? Number(m[1]) : null;
}

/**
 * The message describeConnectionError always produced, plus a
 * structured verdict. `tls` is true only for the listed certificate codes;
 * `hint` is a one-line instruction for the user (never a PEM or header).
 * `configuration` is 'tls' | 'auth_rejected' | 'unreachable' when the
 * failure is about the endpoint or its credentials rather than the request,
 * else null; a 401/403 reports code HTTP_401/HTTP_403.
 */
function classifyConnectionError(err) {
  const top = err && err.message ? String(err.message) : 'Provider request failed';
  let cause = err && err.cause;
  let bestCoded = null;
  let firstMessage = null;
  let tlsCoded = null;
  for (let depth = 0; depth < 5 && cause; depth += 1) {
    if (cause.code && !bestCoded) bestCoded = cause;
    if (cause.code && !tlsCoded && TLS_CODES.has(cause.code)) tlsCoded = cause;
    if (!firstMessage && (cause.code || cause.message)) firstMessage = cause;
    cause = cause.cause;
  }
  const chosen = bestCoded || firstMessage;
  let message = top;
  if (chosen) {
    const detail = [chosen.code, chosen.message].filter(Boolean).join(': ');
    if (detail && !top.includes(detail)) message = `${top}: ${detail}`;
  }
  const codeSource = tlsCoded || bestCoded || (err && err.code ? err : null);
  let code = codeSource && codeSource.code ? String(codeSource.code) : null;
  const tls = !!(code && TLS_CODES.has(code));
  // A status-bearing error (the openai SDK also sets code 'invalid_api_key') is judged by its status.
  const authStatus = tls ? null : authStatusOf(err);
  if (authStatus) code = `HTTP_${authStatus}`;
  const unreachable = !tls && !authStatus && !!(code && UNREACHABLE_CODES.has(code));
  let hint = null;
  if (tls) hint = TLS_TRUST_CODES.has(code) ? TLS_TRUST_HINT : TLS_HINTS[code];
  else if (authStatus) hint = AUTH_REJECTED_HINT;
  else if (unreachable) hint = UNREACHABLE_HINT;
  const configuration = tls ? 'tls' : (authStatus ? 'auth_rejected' : (unreachable ? 'unreachable' : null));
  return { message, code, tls, hint, configuration };
}

/** The test-connection failure body: the existing `error` string plus the structured fields. */
function connectionErrorBody(err) {
  const { message, code, tls, hint } = classifyConnectionError(err);
  return { error: message, code, tls, hint };
}

/** code/tls/hint for a failed adapter probe (Ollama's probeConnection returns instead of throwing). */
function probeTlsFields(probe) {
  if (!probe || !probe.error_object) return {};
  const { code, tls, hint } = classifyConnectionError(probe.error_object);
  return { code, tls, hint };
}

/**
 * Unwrap up to 5 levels of `.cause` looking for a node TLS error code
 * (UNABLE_TO_VERIFY_LEAF_SIGNATURE, SELF_SIGNED_CERT_IN_CHAIN, etc.) so a
 * generic "Connection error."/"fetch failed" wrapper doesn't hide it. The
 * openai SDK's APIConnectionError wraps a native `fetch` TypeError
 * ("fetch failed") which itself wraps the real TLS error one level down, so
 * stopping at the first `.cause` loses the code entirely.
 */
function describeConnectionError(err) {
  return classifyConnectionError(err).message;
}

/**
 * Resolve the CA to use for a test-connection call. A CA typed
 * directly into the request body wins (a not-yet-saved row being tested
 * before Save); otherwise fall back to a stored row's ca_cert_pem — a saved
 * row's CA is never returned by GET, so a stored-row test-connection (no
 * caCert in the body) must fall back to the row itself, or a saved GPU-host
 * row could never pass its own test.
 */
function resolveTestConnectionCa({ body, storedRow } = {}) {
  const bodyCa = typeof body?.caCert === 'string' && body.caCert.trim() ? body.caCert.trim() : null;
  if (bodyCa) return bodyCa;
  return storedRow?.ca_cert_pem || null;
}

module.exports = {
  CA_CERT_PEM_MAX_BYTES,
  validateCaCertPemField,
  describeConnectionError,
  classifyConnectionError,
  connectionErrorBody,
  probeTlsFields,
  inspectCaCertPem,
  resolveTestConnectionCa,
};
