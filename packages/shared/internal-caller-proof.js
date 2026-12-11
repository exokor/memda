'use strict';

// Internal-caller proof. Memda's on-box surfaces (internal/*, sync/v2/*, internal/brain-op) are
// called by CTM's direct client and by Memda's own subprocesses, all of which hold the Memda
// service token. CTM's generic proxy ALSO attaches that token for remote callers, so the bearer
// alone cannot tell them apart. The proof is an HMAC of the token under a fixed label: only a
// token holder can compute it, and no proxy adds it (CTM's proxy strips any inbound copy).
//
// This is the ONE definition of the header, the label and the constant-time check. It lives in
// its own module, not in packages/shared/request-provenance.js, because that file is a require-free pure
// leaf (release payload contract) and this one needs node:crypto.
//
// This is the single canonical copy; the former byte-identical standalone twin at
// `packages/agent/shared/internal-caller-proof.js` has been removed --
// memda now requires this file directly.

const crypto = require('node:crypto');

const INTERNAL_CALLER_PROOF_HEADER = 'x-internal-caller-proof';
const INTERNAL_CALLER_PROOF_LABEL = 'internal-caller-proof-v1';

// '' for an empty token (nothing can be proven without one), else the lowercase hex
// HMAC-SHA256 of the fixed label keyed by the token. Deterministic, token-bound, and
// brand-neutral: the header name and label carry no product name.
function internalCallerProof(token) {
  const key = typeof token === 'string' ? token : '';
  if (!key) return '';
  return crypto.createHmac('sha256', key).update(INTERNAL_CALLER_PROOF_LABEL).digest('hex');
}

// The proof header's single value, or null. Same rule as request-provenance's singleton reader:
// an own-present non-string (undefined, null, ANY array) is invalid; a broken rawHeaders list is
// invalid; a duplicated raw occurrence is invalid even when both values match; and when both the
// parsed and the raw representation exist they must agree.
function singleProofHeader(req) {
  const name = INTERNAL_CALLER_PROOF_HEADER;
  const headers = req && typeof req === 'object' ? req.headers : null;
  const own = !!headers && Object.prototype.hasOwnProperty.call(headers, name);
  if (own && typeof headers[name] !== 'string') return null;
  const rawHeaders = req && typeof req === 'object' ? req.rawHeaders : undefined;
  const raw = [];
  if (rawHeaders !== undefined && rawHeaders !== null) {
    if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return null;
    for (let index = 0; index < rawHeaders.length; index += 2) {
      const key = rawHeaders[index];
      const value = rawHeaders[index + 1];
      if (typeof key !== 'string' || typeof value !== 'string') return null;
      if (key.toLowerCase() === name) raw.push(value);
    }
  }
  if (raw.length > 1) return null;
  if (raw.length === 1) {
    if (own && raw[0] !== headers[name]) return null;
    return raw[0];
  }
  return own ? headers[name] : null;
}

// Fail-closed: false whenever no proof can be expected (empty token) and for a missing,
// duplicated, non-string or array-valued header. Comparison is constant-time on equal-length
// buffers.
function hasInternalCallerProof(req, token) {
  const expected = internalCallerProof(token);
  if (!expected) return false;
  const value = singleProofHeader(req);
  if (value === null) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(value, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  hasInternalCallerProof,
  INTERNAL_CALLER_PROOF_HEADER,
  internalCallerProof,
};
