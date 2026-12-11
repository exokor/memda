'use strict';

// The coding path's provider-failure vocabularies.
//
// They live in their own module for two reasons. First, `coding-orchestrator.js`
// is under a file-size freeze that may only ever shrink (the hook refuses a
// raised freeze ledger outright — there is no lead override), so a new entry
// cannot be added there. Second, two independent predicates read them —
// `recordCodingProviderFailure` and `isProviderFailureRecoverableByCli` — so a
// single home per vocabulary is what keeps them honest; the source-level guard
// in `tests/provider-error.test.js` pins both.
//
// A 403 is now classified `auth_forbidden` (a policy/authority refusal,
// not a credential fault — RFC 9110), so it must appear everywhere
// `auth_error` did. Re-typing an error must never silently drop it out of a
// vocabulary it used to occupy.
//
// Keep one entry per line: the guard test reads these as `new Set([...])`
// literals, and a future re-typing that misses one should be a loud diff.

// Types credited as a provider health failure on the coding path.
const CODING_PROVIDER_HEALTH_FAILURE_TYPES = new Set([
  'network',
  'timeout',
  'provider_unavailable',
  'rate_limited',
  'auth_error',
  'auth_forbidden',
  'quota_exceeded',
  'model_unavailable',
]);

// Types a coding run may recover from by falling back to the CLI.
const CLI_RECOVERABLE_PROVIDER_ERROR_TYPES = new Set([
  'auth_error',
  'auth_forbidden',
  'route_forbidden',
  'quota_exceeded',
  'model_unavailable',
  'provider_unavailable_local',
  'tool_calls_unsupported',
  'provider_deadline',
  'timeout',
]);

module.exports = {
  CODING_PROVIDER_HEALTH_FAILURE_TYPES,
  CLI_RECOVERABLE_PROVIDER_ERROR_TYPES,
};
