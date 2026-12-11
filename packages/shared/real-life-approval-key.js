'use strict';

// The ONE value fingerprint the real-life approvals path hashes a value with, byte-identical on the two
// sides that must agree: CTM's approvals store/route and the lint client tools/real-life-lint/approvals.js.
// The fingerprint: `valueSha256 = sha256("real-life-approval/1\0" + skeletonOf(value).toLowerCase())`, lowercase
// hex. The value itself is NEVER stored, logged or returned — only its hash leaves this call.
//
// `skeletonOf` is tools/privacy/company-normalize.js's normalisation view (NFKC, invisible format
// characters stripped, one TR39 confusable step, NFKC again). It is required ONCE, here — the same
// `../../tools/...` edge packages/shared/brand-family.js already takes to tools/lib-env-flags-core.js — so
// neither side re-implements the normalisation. Do NOT reimplement skeletonOf.

const { createHash } = require('node:crypto');
const { skeletonOf } = require('../../tools/privacy/company-normalize');

/** The domain-separation prefix. */
const HASH_PREFIX = 'real-life-approval/1\0';

/**
 * The lowercase-hex sha256 of the domain-separated, skeleton-folded, lowercased value.
 * @param {unknown} value the value whose fingerprint is wanted (never stored, never logged)
 * @returns {string} 64 lowercase hex characters
 */
function valueSha256Of(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return createHash('sha256').update(HASH_PREFIX + skeletonOf(text).toLowerCase(), 'utf8').digest('hex');
}

module.exports = { valueSha256Of, HASH_PREFIX };
