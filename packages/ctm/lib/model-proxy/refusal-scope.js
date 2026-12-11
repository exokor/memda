'use strict';

// One entry per (client, feature): the refusal wording whose MEASURED fallback scope is the
// narrowest the client offers. Re-measure with the `reprobe` command after each Claude Code update.
//
// A 400 whose message names any of the tokens in `forbiddenTokens` (case-insensitive) makes the
// client turn server-side review off for its WHOLE SESSION -- the host latch
// `thirdPartyServerClassifierRefused()` fires and the lead process keeps classifying locally after
// a single subagent was refused. The wording below names none of them, so the client falls back for
// that ONE CONVERSATION and the session-scoped latch is never set. On PASS, bump `measuredOn`.
//
// On a later client version the latch no longer fires: native leads no longer receive this 400, so
// `measuredOn` stays as recorded, and the 400 below is now only ever reached by a translated ROUTED
// lead, which launches with CLAUDE_CODE_AUTO_MODE_SERVER=0 and does not ask.
//
// `version` is only ever the `\d+\.\d+\.\d+` capture of `entry.userAgent`, never raw header text,
// so nothing but a version number can reach a log line.

const REFUSAL_SCOPE_UNVERIFIED_PREFIX = '[model-proxy] refusal_scope_unverified';

const REVIEW_UNAVAILABLE_MESSAGE =
  'This translated route cannot run server-side action review for this request '
  + '(ctm: review_unavailable_on_route). Send it without that review.';

const REFUSAL_SCOPE_ENTRIES = Object.freeze([
  Object.freeze({
    id: 'claude-code/server-review',
    client: 'claude-code',
    feature: 'server-review',
    userAgent: /^claude-cli\/(\d+\.\d+\.\d+)\b/,
    measuredOn: '2.1.314',
    scope: 'conversation',
    status: 400,
    errorType: 'invalid_request_error',
    message: REVIEW_UNAVAILABLE_MESSAGE,
    forbiddenTokens: Object.freeze(['safeguard', 'dangerous-tool-use', 'dangerous_tool_use', 'afk-mode']),
    reprobe: 'node packages/ctm/bin/probe-refusal-scope.js',
  }),
]);

const SCOPE_VERIFIED = 'verified';
const SCOPE_UNVERIFIED = 'unverified';
const SCOPE_UNKNOWN = 'unknown';

// Bound on the once-per-(entry.id, version) warn set: after this many distinct versions the
// module stops recording AND stops warning, so an oscillating client cannot grow the set or
// flood the log without limit.
const MAX_TRACKED_VERSIONS = 64;

// The versions already warned about, keyed `${entry.id}\u0000${version}`. Process-global by
// design: "once per process" is the contract.
const warnedVersions = new Set();

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// One header value by case-insensitive name, or `undefined`. Node lower-cases incoming header
// names, but a caller-built map may spell them any way, so the lookup never relies on that.
function _headerValue(headers, name) {
  if (!_isPlainObject(headers)) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key === 'string' && key.toLowerCase() === name) return value;
  }
  return undefined;
}

/**
 * The registered entry for a (client, feature) pair.
 * @param {string} client
 * @param {string} feature
 * @returns {object|null} the frozen entry, or null when none is registered
 */
function refusalEntry(client, feature) {
  for (const entry of REFUSAL_SCOPE_ENTRIES) {
    if (entry.client === client && entry.feature === feature) return entry;
  }
  return null;
}

/**
 * The client version `X.Y.Z`, parsed with `entry.userAgent` out of the request's `user-agent`
 * header (any case). Only the regex capture is ever returned, so a header that carries more
 * than a version (e.g. `claude-cli/2.1.314<script>`) yields exactly `2.1.314`.
 * @param {object|null} entry
 * @param {unknown} headers
 * @returns {string|null}
 */
function clientVersion(entry, headers) {
  if (!entry || !(entry.userAgent instanceof RegExp)) return null;
  const raw = _headerValue(headers, 'user-agent');
  const value = Array.isArray(raw) ? raw.find((part) => typeof part === 'string') : raw;
  if (typeof value !== 'string') return null;
  const match = entry.userAgent.exec(value);
  return match && typeof match[1] === 'string' ? match[1] : null;
}

/**
 * Whether the client's measured fallback scope for this entry still holds for the version seen.
 * @param {object|null} entry
 * @param {string|null|undefined} version
 * @returns {'verified'|'unverified'|'unknown'} 'unknown' when no version could be read
 */
function scopeVerification(entry, version) {
  if (!entry) return SCOPE_UNKNOWN;
  if (typeof version !== 'string' || version === '') return SCOPE_UNKNOWN;
  return version === entry.measuredOn ? SCOPE_VERIFIED : SCOPE_UNVERIFIED;
}

/**
 * The refusal response for an entry, as fresh objects on every call (a caller may mutate them).
 * @param {object|null} entry
 * @returns {{status:number, body:{type:string, error:{type:string, message:string}}}|null}
 */
function refusalResponse(entry) {
  if (!entry) return null;
  return {
    status: entry.status,
    body: {
      type: 'error',
      error: { type: entry.errorType, message: entry.message },
    },
  };
}

/**
 * Warn ONCE per (entry.id, version) per process when the installed client version is not the one
 * the entry was measured on. A no-op for 'verified'/'unknown' and for a missing entry.
 * @param {object|null} entry
 * @param {string|null|undefined} version
 */
function warnIfUnverified(entry, version) {
  if (scopeVerification(entry, version) !== SCOPE_UNVERIFIED) return;
  const key = `${entry.id}\u0000${version}`;
  if (warnedVersions.has(key)) return;
  if (warnedVersions.size >= MAX_TRACKED_VERSIONS) return; // bounded: stop recording and warning
  warnedVersions.add(key);
  console.warn(
    `${REFUSAL_SCOPE_UNVERIFIED_PREFIX} entry=${entry.id} client_version=${version}`
    + ` measured_on=${entry.measuredOn} reprobe="${entry.reprobe}"`,
  );
}

module.exports = {
  REVIEW_UNAVAILABLE_MESSAGE,
  REFUSAL_SCOPE_ENTRIES,
  refusalEntry,
  clientVersion,
  scopeVerification,
  refusalResponse,
  warnIfUnverified,
};
