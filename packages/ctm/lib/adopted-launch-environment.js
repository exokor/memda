'use strict';

//
// ONE pure converter: the launch environment an adopted session keeps is DERIVED from the host-carried
// record (adapter.launchEnvironment), never frozen from a stamp a previous CTM wrote. The record
// is the authority -- it holds the bytes the child actually received -- so the spawn receipt's
// `sourceEnvironmentReference` is cross-checked (reported as `mismatch`), never allowed to override it.
//
// An adapter with NO record was spawned by an older host (or restored from a manifest one wrote):
// that is rule 1, converted on read by the stated rule below. The four legacy rows are the
// whole reason 'unknown' is no longer assignable at adoption: every adopted session leaves this module
// with one of captured / captured-empty / unavailable. 'unknown' stays reserved for sessions whose
// `_launchEnvOverrides` field CTM itself never wrote (API attach, lib/coding-session-generation-runtime.js;
// named out of scope) -- it is never produced here.
//
// The returned `overrides` is a NEW frozen object (the adapter's already-sanitized modelStorageRoots
// plus the record's values); the caller may hand it to a session, never mutate it.

const { LAUNCH_ENV_RULE, LAUNCH_ENV_STATES, captureLaunchEnvironment } = require('./launch-environment');

// The two values lib/model-execution-recipe-metadata.js accepts for `sourceEnvironmentReference`, i.e. the
// spawn receipt's own reading of the private environment. They are the receipt half of the cross-check.
const REFERENCE_CAPTURED = 'private-owner-required';
const REFERENCE_CAPTURED_EMPTY = 'captured-empty';

// The launch environment is private only for a LEAD harness: a worker's environment is not CTM's to
// reinterpret, and a shell/memda session is not a lead at all.
const LEAD_AGENT_TYPES = Object.freeze(['claude', 'codex']);

// The sources, one per row of the derivation table, exported so a caller (or the gate's sentence map)
// never re-spells them.
const ADOPTION_SOURCES = Object.freeze(['host-record', 'host-record-unavailable', 'legacy-recipe',
  'legacy-reinterpreted', 'legacy-worker', 'legacy-no-receipt']);

/** A record is trusted only as a well-formed observation in the launch-environment vocabulary with a rule
 * this reader knows (1..LAUNCH_ENV_RULE); anything else (a tampered record, a rule newer than this code)
 * has no record at all and the legacy rows decide. Never throws: it only reads own data properties. */
function validRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!Number.isInteger(value.rule) || value.rule < 1 || value.rule > LAUNCH_ENV_RULE) return null;
  if (!LAUNCH_ENV_STATES.includes(value.state)) return null;
  if (value.state === 'unavailable') {
    if (typeof value.reason !== 'string' || !value.reason || value.values !== null) return null;
    return { rule: value.rule, state: 'unavailable', values: null, reason: value.reason };
  }
  if (value.reason !== null) return null;
  // The values are re-bounded by the rule-0 primitive: a record whose declared state no longer agrees
  // with a re-capture is not a record.
  const recaptured = captureLaunchEnvironment(value.values);
  if (recaptured.state !== value.state) return null;
  return { rule: value.rule, state: value.state, values: recaptured.values, reason: null };
}

/** The receipt half of the cross-check: under the record's rule a captured set is private-owner-required
 * and an empty one is captured-empty, so a receipt that says otherwise disagrees with the bytes the child
 * received. Absent/blank receipts carry no claim (an older CTM wrote none) and never disagree. */
function receiptMismatch(reference, recordState) {
  if (typeof reference !== 'string' || !reference) return null;
  const expected = recordState === 'captured' ? REFERENCE_CAPTURED : REFERENCE_CAPTURED_EMPTY;
  if (reference === expected) return null;
  return Object.freeze({ receipt: reference, record: recordState });
}

/**
 * The launch environment of an adopted session, derived row by row (first match wins).
 *
 * record && state in {captured, captured-empty} -> the record's values over the host storage roots
 * record && state === 'unavailable' -> roots only, the record's own reason
 * !record && receipt === 'captured-empty' -> captured-empty (rule 1: the receipt proves it)
 * !record && receipt === 'private-owner-required' && a lead harness (not a worker)
 *                                                  -> captured-empty: under rule 1 the only lead-reachable
 *                                                     private keys were the projected HOME/CODEX_HOME/TMPDIR
 * !record && receipt === 'private-owner-required' -> unavailable/'legacy_worker_private_env'
 * Otherwise -> unavailable/'legacy_no_receipt'
 *
 * @param {object} input
 * @param {Readonly<Record>|undefined|null} input.launchEnvironment the host record, or undefined (legacy)
 * @param {object|undefined|null} input.modelStorageRoots the adapter's sanitized storage roots
 * @param {object|null|undefined} input.recipe the adopted (validated) execution recipe, or null
 * @param {string|null|undefined} input.agentRole `session.agentRole` after _stampWorkerMarkers; 'worker'
 *        is a worker
 * @param {string|null|undefined} input.agentType 'claude' | 'codex' | 'shell' | 'memda'
 * @returns {{overrides: Readonly<object>, state: 'captured'|'captured-empty'|'unavailable', reason:
 *           string|null, source: string, fromRule: 1|2, mismatch: Readonly<{receipt: string, record:
 *           string}>|null}} — frozen; `state` is never 'unknown'
 */
function deriveAdoptedLaunchEnvironment({ launchEnvironment, modelStorageRoots, recipe, agentRole, agentType } = {}) {
  const roots = modelStorageRoots && typeof modelStorageRoots === 'object' && !Array.isArray(modelStorageRoots)
    ? modelStorageRoots : {};
  const overridesOf = (values) => Object.freeze({ ...roots, ...(values || {}) });
  const record = validRecord(launchEnvironment);
  const reference = recipe && typeof recipe === 'object' ? recipe.sourceEnvironmentReference : null;
  // The record holds the bytes the child received; the receipt is only cross-checked against it.
  if (record && record.state !== 'unavailable') {
    return Object.freeze({ overrides: overridesOf(record.values), state: record.state, reason: null,
      source: 'host-record', fromRule: record.rule, mismatch: receiptMismatch(reference, record.state) });
  }
  // The host itself could not capture this session's environment; its reason is carried verbatim.
  if (record) {
    return Object.freeze({ overrides: overridesOf(null), state: 'unavailable', reason: record.reason,
      source: 'host-record-unavailable', fromRule: record.rule, mismatch: null });
  }
  // No record -- rule 1, reinterpreted by what the receipt says the source environment was.
  if (reference === REFERENCE_CAPTURED_EMPTY) {
    return Object.freeze({ overrides: overridesOf(null), state: 'captured-empty', reason: null,
      source: 'legacy-recipe', fromRule: 1, mismatch: null });
  }
  if (reference === REFERENCE_CAPTURED && agentRole !== 'worker' && LEAD_AGENT_TYPES.includes(agentType)) {
    return Object.freeze({ overrides: overridesOf(null), state: 'captured-empty', reason: null,
      source: 'legacy-reinterpreted', fromRule: 1, mismatch: null });
  }
  if (reference === REFERENCE_CAPTURED) {
    return Object.freeze({ overrides: overridesOf(null), state: 'unavailable',
      reason: 'legacy_worker_private_env', source: 'legacy-worker', fromRule: 1, mismatch: null });
  }
  return Object.freeze({ overrides: overridesOf(null), state: 'unavailable', reason: 'legacy_no_receipt',
    source: 'legacy-no-receipt', fromRule: 1, mismatch: null });
}

// LAUNCH_ENV_RULE is re-exported because the adoption block (server.js) stamps it on the launch-env-adopted
// diagnostic; it is imported above from the launch-environment primitive, never re-defined here.
module.exports = { deriveAdoptedLaunchEnvironment, ADOPTION_SOURCES, LAUNCH_ENV_RULE };
