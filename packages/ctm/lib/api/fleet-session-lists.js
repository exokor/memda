'use strict';

// Member side: the ONE place a fleet-list route's
// local answer is written as a CONDITIONAL response, so a repeat read of an unchanged list comes back
// as a bodiless 304.
//
// WHY IT LIVES BEHIND sendConditionalJson. lib/api/conditional-json.js owns the tag rule and the
// `If-None-Match` match (including the `-gzip` coded form); this module only decides WHICH bytes the
// tag is computed over. A fleet list re-emitted unchanged still carries fields that legitimately move
// on every read without the content changing (`stale` flips as the published catalog is rebuilt,
// `catalogGeneration` increments per build, a `...At`/`now` stamp names the read). Tagging the whole
// body would churn the tag on every poll and defeat the 304, so `fleetListEtagBody` drops exactly
// those keys — the 200 body is emitted whole and unchanged; only the tag ignores them.

const { sendConditionalJson } = require('./conditional-json');

// The per-read top-level keys the fleet-list bodies carry that do NOT describe the row content. Kept
// as an explicit list (never a regex over `*At`) so a content field a row happens to name `...At`
// cannot be dropped by accident.
const PER_READ_TOP_LEVEL_KEYS = new Set([
  'stale', 'catalogGeneration', 'generatedAt', 'readAt', 'observedAt', 'now',
  'asOf', 'as_of', 'scannedAt', 'serverTime', 'refreshedAt', 'fetchedAt',
  // The fleet envelope's own per-member read stamps ride `machines[].as_of`; the array itself is
  // content (the machine statuses), so only a top-level `as_of` (if one ever appears) is dropped.
  'as_of',
]);

/**
 * The body an ETag is computed over for a fleet-list route: the caller's body with the per-read
 * top-level keys removed. A non-object body is returned untouched (its JSON text is the tag input).
 *
 * @param {object} body  the parsed response body
 * @param {string[]} [extraKeys]  route-specific per-read keys beyond the shared set
 */
function fleetListEtagBody(body, extraKeys = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const drop = extraKeys && extraKeys.length
    ? new Set([...PER_READ_TOP_LEVEL_KEYS, ...extraKeys])
    : PER_READ_TOP_LEVEL_KEYS;
  const out = {};
  for (const key of Object.keys(body)) {
    if (drop.has(key)) continue;
    out[key] = body[key];
  }
  return out;
}

/**
 * Write one fleet-list answer conditionally. Identical to lib/api/conditional-json.js
 * `sendConditionalJson` except the tag is taken over the churn-stripped body by default.
 */
function sendConditionalFleetList(req, res, statusCode, body, headers = {}, options = {}) {
  const etagBody = options.etagBody === undefined
    ? fleetListEtagBody(body, options.perReadKeys)
    : options.etagBody;
  return sendConditionalJson(req, res, statusCode, body, headers, { etagBody });
}

module.exports = { fleetListEtagBody, sendConditionalFleetList, PER_READ_TOP_LEVEL_KEYS };
