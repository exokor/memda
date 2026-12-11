'use strict';

//
// ONE rule-versioned capture function for the per-session launch environment. The record it produces is a
// self-describing OBSERVATION -- { rule, state, values, reason } -- never a verdict about the session: it
// carries the rule that produced it (LAUNCH_ENV_RULE) so a later reader can convert a record written under
// an older rule (see lib/adopted-launch-environment.js) instead of guessing. `rule` is an ordinal,
// not a content hash; the hash of the rule's inputs lives in tests/launch-environment.test.js
// (launchEnvironmentRuleDigest) so changing a projected key, a bound or the credential regex without
// bumping LAUNCH_ENV_RULE fails loudly.
//
// Dependency-free on purpose: node:crypto (rule digest) and node:buffer (byte bounds). No fs, no config.

const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');

// Rule 2 = "the projected launch-context keys HOME/CODEX_HOME/TMPDIR are not private"; rule 1 = the
// earlier reading.
const LAUNCH_ENV_RULE = 2;

// The keys a lead-model switch re-projects into the launch context (lib/lead-model-restore-reconciliation.js
// projectDeferredRestoreLaunch: HOME / CODEX_HOME from the launch context, TMPDIR alongside them). They are
// PROJECTED launch context, not per-session private overrides: a spawn still receives them, but their presence
// must never turn an otherwise empty override set into a private environment that only a surviving owner can
// reproduce. Anything else in the env is private and is captured by value.
const PROJECTED_LAUNCH_CONTEXT_KEYS = Object.freeze(['HOME', 'CODEX_HOME', 'TMPDIR']);

// Bounds of a capturable private environment (moved here from lib/lead-model-restore-reconciliation.js).
const MAX_SOURCE_ENV_ENTRIES = 64;
const MAX_SOURCE_ENV_BYTES = 32 * 1024;
const MAX_SOURCE_ENV_VALUE_BYTES = 8 * 1024;

// A key whose value is credential-shaped must never be written to a handoff manifest file.
const CREDENTIAL_KEY_RE = /(?:API_KEY|AUTH_TOKEN|_TOKEN|SECRET|PASSWORD|CREDENTIAL)/i;

const LAUNCH_ENV_STATES = Object.freeze(['captured', 'captured-empty', 'unavailable']);
const LAUNCH_ENV_REASONS = Object.freeze(['not_object', 'too_many_entries', 'bad_key', 'bad_value',
  'too_many_bytes', 'credential_keys', 'legacy_worker_private_env', 'legacy_no_receipt']);

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Returns a NEW object holding only the non-projected entries of `env`; never mutates its input and maps a
 * non-object to `{}`. */
function privateOverridesFromEnv(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!PROJECTED_LAUNCH_CONTEXT_KEYS.includes(key)) out[key] = value;
  }
  return out;
}

function unavailable(reason) {
  return Object.freeze({ rule: LAUNCH_ENV_RULE, state: 'unavailable', values: null, reason });
}

/** Captures a raw per-session private environment. Frozen result; never throws. */
function captureLaunchEnvironment(privateEnv) {
  if (!privateEnv || typeof privateEnv !== 'object' || Array.isArray(privateEnv)) return unavailable('not_object');
  const entries = Object.entries(privateEnv);
  if (entries.length > MAX_SOURCE_ENV_ENTRIES) return unavailable('too_many_entries');
  const values = {};
  let bytes = 0;
  for (const [key, value] of entries) {
    if (!ENV_KEY_RE.test(key)) return unavailable('bad_key');
    if (typeof value !== 'string' || value.includes('\0')
        || Buffer.byteLength(value, 'utf8') > MAX_SOURCE_ENV_VALUE_BYTES) return unavailable('bad_value');
    bytes += Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8');
    if (bytes > MAX_SOURCE_ENV_BYTES) return unavailable('too_many_bytes');
    values[key] = value;
  }
  const state = entries.length ? 'captured' : 'captured-empty';
  return Object.freeze({ rule: LAUNCH_ENV_RULE, state, values: Object.freeze(values), reason: null });
}

// A record is a NEW frozen object rebuilt from validated fields: a tampered record (extra fields, a
// non-frozen values object, values that no longer satisfy the bounds) never reaches a caller as itself.
function normalizeLaunchEnvironment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.rule !== LAUNCH_ENV_RULE || !LAUNCH_ENV_STATES.includes(value.state)) return null;
  if (value.state === 'unavailable') {
    if (typeof value.reason !== 'string' || !LAUNCH_ENV_REASONS.includes(value.reason)) return null;
    if (value.values !== null) return null;
    return Object.freeze({ rule: LAUNCH_ENV_RULE, state: 'unavailable', values: null, reason: value.reason });
  }
  if (value.reason !== null) return null;
  const recaptured = captureLaunchEnvironment(value.values);
  if (recaptured.state !== value.state) return null;
  return Object.freeze({ rule: LAUNCH_ENV_RULE, state: value.state, values: recaptured.values, reason: null });
}

/** Validator in the `modelStorageRootsMetadata` style: `{}` or `{ launchEnvironment: frozenRecord }` so a
 * caller spreads it. Only rule-2 records whose declared state agrees with a re-capture are accepted. With
 * `{ manifest: true }` a record whose values hold a CREDENTIAL_KEY_RE key is REWRITTEN to
 * `{ rule, state:'unavailable', values:null, reason:'credential_keys' }` (so no secret reaches the 0600
 * manifest file); the other record keeps its values. */
function launchEnvironmentMetadata(value, { manifest = false } = {}) {
  const record = normalizeLaunchEnvironment(value);
  if (!record) return {};
  if (manifest && record.values && Object.keys(record.values).some((key) => CREDENTIAL_KEY_RE.test(key))) {
    return { launchEnvironment: Object.freeze({ rule: LAUNCH_ENV_RULE, state: 'unavailable', values: null,
      reason: 'credential_keys' }) };
  }
  return { launchEnvironment: record };
}

/** sha256 over the rule's inputs: projected keys, bounds and the credential regex. Pinned in
 * tests/launch-environment.test.js -- bump LAUNCH_ENV_RULE and add a converter case when it changes. */
function launchEnvironmentRuleDigest() {
  return crypto.createHash('sha256').update(JSON.stringify({
    rule: LAUNCH_ENV_RULE,
    projected: PROJECTED_LAUNCH_CONTEXT_KEYS,
    limits: [MAX_SOURCE_ENV_ENTRIES, MAX_SOURCE_ENV_BYTES, MAX_SOURCE_ENV_VALUE_BYTES],
    credentialRe: CREDENTIAL_KEY_RE.source,
  })).digest('hex');
}

module.exports = { LAUNCH_ENV_RULE, PROJECTED_LAUNCH_CONTEXT_KEYS, LAUNCH_ENV_STATES, LAUNCH_ENV_REASONS,
  privateOverridesFromEnv, captureLaunchEnvironment, launchEnvironmentMetadata, launchEnvironmentRuleDigest,
  MAX_SOURCE_ENV_ENTRIES, MAX_SOURCE_ENV_BYTES, MAX_SOURCE_ENV_VALUE_BYTES, CREDENTIAL_KEY_RE };
