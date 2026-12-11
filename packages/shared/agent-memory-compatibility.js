'use strict';

/*
 * The shared agent-memory integrity contract:
 * the ONE pure normalizer/comparator for a process's LOADED memory capability report.
 *
 * WHY A PURE SHARED MODULE. A "which memory code is this process running?" answer is only worth
 * anything if it can be computed the same way on every surface (CTM's fleet status, the supervisor's
 * readiness probe, Memda's memory_status). That means the comparison itself must be data: this file
 * requires exactly one pure shared module (`./agent-memory-contract`, the required-version
 * declaration) and imports NO application module, NO `fs`, NO database client and NO subprocess —
 * so it cannot read a HEAD sha, a lockfile or a running process to "upgrade" an answer, and it can
 * be loaded from `tools/lib/` by both applications without creating a dependency edge or a require cycle.
 *
 * WHAT IT PROVES (and does not). The comparison is strictly REQUIRED (the frozen declaration in the
 * shared contract) versus OBSERVED (the values the running process actually loaded, handed in by its
 * higher-layer bootstrap). It never infers a version from disk, from a successful MCP handshake or
 * from a process that merely exists — an unreported value stays `null` ("unknown"), exactly as the
 * runtime reports it.
 *
 * CLOSED STATES. `active` — every required capability was reported and equals the required
 * value. `incompatible` — the report is complete but at least one reported value differs. `unknown` —
 * anything less than that: no report at all, a malformed container, a missing/invalid process
 * identity, or a required capability absent/non-positive in the report. A mix of known mismatches and
 * missing values is `unknown` (the report is not complete enough to be called incompatible) while the
 * mismatched keys stay EXPOSED in the result, so a reader can still see which values disagree.
 *
 * DIAGNOSTIC ONLY. Nothing here fails a readiness check, restarts a daemon, refreshes a report or
 * authorizes any action. A caller that wants to act on incompatibility must say so itself.
 */

const { REQUIRED_MEMORY_CAPABILITIES } = require('./agent-memory-contract');

// The report container this reader understands, and nothing else: a report whose `schema` is absent,
// malformed or from the future is NOT parsed as if it were compatible.
const REPORT_SCHEMA = 1;

// The closed state vocabulary. There is deliberately no third failure mode.
const COMPATIBILITY_STATES = Object.freeze(['active', 'incompatible', 'unknown']);

const SIDES = Object.freeze(['ctm', 'memda']);

// The closed key sets — read FROM the required declaration, so adding a required capability can never
// leave a side un-normalized (an unknown key on the wire is dropped, never smuggled through).
const CTM_CAPABILITY_KEYS = Object.freeze(Object.keys(REQUIRED_MEMORY_CAPABILITIES.ctm));
const MEMDA_CAPABILITY_KEYS = Object.freeze(Object.keys(REQUIRED_MEMORY_CAPABILITIES.memda));
const CAPABILITY_KEYS_BY_SIDE = Object.freeze({
  ctm: CTM_CAPABILITY_KEYS,
  memda: MEMDA_CAPABILITY_KEYS,
});

// Bounds on the identity metadata a report may carry. A longer or control-character-bearing value is
// dropped to null rather than truncated into something that only looks like a build identity.
const MAX_BOOT_SHA_LENGTH = 64;
const MAX_STARTED_AT_LENGTH = 64;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** The closed capability key list for one side, or null for an unknown side. */
function capabilityKeys(side) {
  return Object.prototype.hasOwnProperty.call(CAPABILITY_KEYS_BY_SIDE, side)
    ? CAPABILITY_KEYS_BY_SIDE[side]
    : null;
}

/** A version is reported only when it is a POSITIVE SAFE INTEGER; anything else is unknown (null). */
function normalizeVersion(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A bounded, control-character-free identity string, or null. Never truncated, never coerced. */
function boundedText(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && !CONTROL_CHARS_RE.test(value)
    ? value
    : null;
}

/**
 * Normalize ONE observed report into the closed contract shape, or null when it is not evidence at
 * all. Null means "no usable report": not an object, an unknown container schema, or no positive
 * process identity. A valid report always carries EVERY closed key — an unreported one is null.
 */
function normalizeObservedReport(report, side) {
  const keys = capabilityKeys(side);
  if (!keys) return null;
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  if (report.schema !== REPORT_SCHEMA) return null;
  const pid = report.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const source = report.capabilities && typeof report.capabilities === 'object'
    && !Array.isArray(report.capabilities)
    ? report.capabilities
    : {};
  const capabilities = {};
  for (const key of keys) capabilities[key] = normalizeVersion(source[key]);
  return Object.freeze({
    schema: REPORT_SCHEMA,
    pid,
    started_at: boundedText(report.started_at, MAX_STARTED_AT_LENGTH),
    boot_sha: boundedText(report.boot_sha, MAX_BOOT_SHA_LENGTH),
    capabilities: Object.freeze(capabilities),
  });
}

/** A frozen copy of one side's required map, restricted to the closed key set. */
function requiredMap(side) {
  const keys = capabilityKeys(side);
  const declared = REQUIRED_MEMORY_CAPABILITIES[side] || {};
  const out = {};
  for (const key of keys) out[key] = declared[key];
  return Object.freeze(out);
}

/**
 * Compare ONE side. Returns the closed state plus the required/observed maps and the fixed key
 * arrays. `missing` holds every required key the report did not positively supply (including a
 * malformed REQUIRED declaration, which is equally not a value to compare against); `mismatched`
 * holds every key the report supplied with a different known value. A required declaration that is
 * not itself a positive version is reported as missing rather than silently accepted.
 */
function compareSide(side, report) {
  const keys = capabilityKeys(side);
  const required = requiredMap(side);
  const observedReport = normalizeObservedReport(report, side);
  const observed = {};
  const missing = [];
  const mismatched = [];
  for (const key of keys) {
    const requiredValue = normalizeVersion(required[key]);
    const observedValue = observedReport ? observedReport.capabilities[key] : null;
    observed[key] = observedValue;
    if (requiredValue === null || observedValue === null) missing.push(key);
    else if (observedValue !== requiredValue) mismatched.push(key);
  }
  const state = missing.length
    ? 'unknown'
    : (mismatched.length ? 'incompatible' : 'active');
  return Object.freeze({
    state,
    keys,
    required,
    observed: Object.freeze(observed),
    missing: Object.freeze(missing),
    mismatched: Object.freeze(mismatched),
  });
}

/**
 * Compare BOTH sides. `reports` is `{ ctm, memda }` of OBSERVED reports (or null/undefined for a
 * side with none). The overall state is the worst side: a known mismatch anywhere is
 * `incompatible`, otherwise an unknown side is `unknown`, otherwise `active`.
 */
function compareMemoryCompatibility(reports = {}) {
  const source = reports && typeof reports === 'object' ? reports : {};
  const ctm = compareSide('ctm', source.ctm);
  const memda = compareSide('memda', source.memda);
  const state = ctm.state === 'incompatible' || memda.state === 'incompatible'
    ? 'incompatible'
    : (ctm.state === 'unknown' || memda.state === 'unknown' ? 'unknown' : 'active');
  return Object.freeze({ state, ctm, memda });
}

module.exports = {
  REPORT_SCHEMA,
  COMPATIBILITY_STATES,
  SIDES,
  CTM_CAPABILITY_KEYS,
  MEMDA_CAPABILITY_KEYS,
  MAX_BOOT_SHA_LENGTH,
  capabilityKeys,
  normalizeVersion,
  normalizeObservedReport,
  compareSide,
  compareMemoryCompatibility,
};
