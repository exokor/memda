'use strict';

// The two v1 OBSERVATION
// ADAPTERS — one `registerFactAdapter({ kind, aspect, observe })` call per live source, and nothing
// else. The core (`brain/running-facts.js`) stays generic: it looks an adapter up by the caller's own
// `(kind, aspect)` pair and never knows which sources exist. Every vocabulary mapping below is DATA
// (the registry's health words, the presence model's surface words), never a branch in the core.
//
// Each `observe(subjectId)` resolves `{ state, since?, source, observed_at }` or `null` (no
// observation — never a state flip), and NEVER throws: a thrown error, a null answer, a non-2xx and a
// value that maps to `unknown` all read as `null`. The state words it resolves are the ones
// the v1 registrations declare (`memory/fact-subjects.js`), so a caller can compare them verbatim.
//
// WHERE THE WORDS COME FROM (read-only; no CTM file is changed here):
//   * `GET /api/machines` — the row's `health` field. The registry's own vocabulary lives in
//     packages/ctm/lib/machine-registry/init/01.js:104 `HEALTH_STATES`
//     (`reachable | unknown | unreachable | unhealthy | restarting`), surfaced verbatim on each row by
//     packages/ctm/lib/api/machines/parts/01-self-hub.js:847-849 (`health: machine.health`).
//     `machine/availability`'s fact states are `up | degraded | down | unknown`.
//   * `GET /api/owner-presence` — the `active` surface row's `state`. The model's surface vocabulary
//     lives in packages/ctm/lib/owner-presence.js:49 `STATES`
//     (`active | idle | away | gone`), projected onto the wire by
//     packages/ctm/lib/api/owner-presence.js:110-118 (`active: projectSurface(view.active, …)`).
//     `owner/availability`'s fact states are `available | limited | away | unknown`.
//
// `since` is deliberately ABSENT. The brief allows it only when the row itself carries one or when the
// health-transitions ledger (`packages/ctm/lib/machine-health-transitions.js:70`) is already
// exposed in the SAME response — it is not (it is its own route, `GET /api/machines/:id/health-history`),
// so no observation guesses a `since`.

const facts = require('../brain/running-facts');
const errorSink = require('../lib/error-sink');
const { readMachineRows } = require('./fact-subjects');
const { fetchOwnerPresence } = require('./hub-bridge-client');

// The machine registry is a LOCAL read on a 10-minute job; a 30 s in-process stamp keeps a sweep's
// per-fact reads to one CTM call. A stamp comparison, not a timer (nothing to clear, nothing to leak).
const MACHINE_CACHE_MS = 30 * 1000;

// ── machine health → the `machine/availability` fact states ───────────────────────────────────────
// (packages/ctm/lib/machine-registry/init/01.js:104 → memory/fact-subjects.js machine row).
// `unhealthy` (the box answered but its manifest read failed) and `restarting` are both a live box
// that is not fully `up` → `degraded`; `unreachable` is `down`. Every other word — including the
// registry's own `unknown` and any future word — maps to no state (null), so no observation is made.
const MACHINE_HEALTH_STATES = Object.freeze({
  reachable: 'up',
  unhealthy: 'degraded',
  restarting: 'degraded',
  unreachable: 'down',
});

/** The fact state for one registry `health` word, or null when it names no observation. */
function mapMachineHealth(health) {
  const word = typeof health === 'string' ? health.trim() : '';
  return MACHINE_HEALTH_STATES[word] || null;
}

// ── owner presence surface state → the `owner/availability` fact states ───────────────────────────
// (packages/ctm/lib/owner-presence.js:49 → memory/fact-subjects.js owner row). `active` is the
// owner at a surface → `available`; `idle` is a present-but-unattended surface → `limited`; `away` is
// a surface the owner has left → `away`; `gone` is a surface that has disconnected past its retain
// window, i.e. no live surface to read → no observation (null).
const OWNER_PRESENCE_STATES = Object.freeze({
  active: 'available',
  idle: 'limited',
  away: 'away',
});

/** The fact state for one presence surface `state`, or null when it names no observation. */
function mapOwnerState(state) {
  const word = typeof state === 'string' ? state.trim() : '';
  return OWNER_PRESENCE_STATES[word] || null;
}

// ── the machine observation ───────────────────────────────────────────────────────────────────────
let _machineCache = { at: 0, rows: null };

// The two source readers, held in one place so a test can drive the adapter's mapping end to end
// without a live CTM (`_setSourcesForTest`). Production never calls the setter.
let _readMachineRows = readMachineRows;
let _fetchOwnerPresence = fetchOwnerPresence;

function _resetMachineCacheForTest() {
  _machineCache = { at: 0, rows: null };
}

/** Test seam: override the source readers (and reset the cache so the next read is the new source). */
function _setSourcesForTest(overrides = {}) {
  if (typeof overrides.readMachineRows === 'function') _readMachineRows = overrides.readMachineRows;
  if (typeof overrides.fetchOwnerPresence === 'function') _fetchOwnerPresence = overrides.fetchOwnerPresence;
  _resetMachineCacheForTest();
}

/** The registry rows, served from a 30 s in-process stamp when one is fresh. */
async function _machineRowsCached(nowMs) {
  if (Array.isArray(_machineCache.rows) && nowMs - _machineCache.at < MACHINE_CACHE_MS) {
    return _machineCache.rows;
  }
  let rows = [];
  try {
    rows = await _readMachineRows();
  } catch (error) {
    // REPORT: a read fault is "no rows this pass"; the resolver's own try/catch already turns an
    // unreachable CTM into `[]`, so this is the belt-and-suspenders path and is never silent.
    errorSink.report('fact-adapters', 'read-machines', error);
    rows = [];
  }
  _machineCache = { at: nowMs, rows: Array.isArray(rows) ? rows : [] };
  return _machineCache.rows;
}

/** The id a `/api/machines` row is keyed by — the same precedence `readMachines` uses. */
function _machineRowId(row) {
  const r = row && typeof row === 'object' ? row : {};
  const pick = (v) => (typeof v === 'string' ? v.trim() : '');
  return pick(r.instanceId) || pick(r.instance_id) || pick(r.id) || pick(r.name);
}

/**
 * Observe `machine/availability` from `GET /api/machines`. Resolves
 * `{ state, source, observed_at }` or null. Never throws.
 */
async function observeMachineAvailability(subjectId, nowMs = Date.now()) {
  const id = typeof subjectId === 'string' ? subjectId.trim() : '';
  if (!id) return null;
  let rows;
  try {
    rows = await _machineRowsCached(nowMs);
  } catch {
    // expected: the cached read already reports its own fault; a fault here reads as no observation
    return null;
  }
  const row = rows.find((m) => _machineRowId(m) === id);
  if (!row) return null;
  const state = mapMachineHealth(row.health);
  if (!state) return null;
  return { state, source: 'machines', observed_at: new Date(nowMs).toISOString() };
}

// ── the owner observation ─────────────────────────────────────────────────────────────────────────
/**
 * Observe `owner/availability` from `GET /api/owner-presence`. Resolves
 * `{ state, source, observed_at }` or null. `fetchOwnerPresence` already answers null for an
 * unreachable/older CTM; a disabled presence read (no view) is likewise no observation. Never throws.
 *
 * The core's adapter contract is `observe(subjectId)` — the presence read is process-wide (there is
 * one owner), so the id is not consulted, but it MUST stay the first parameter so the clock keeps its
 * default when the core calls `adapter(subjectId)`.
 */
async function observeOwnerAvailability(_subjectId, nowMs = Date.now()) {
  let body;
  try {
    body = await _fetchOwnerPresence();
  } catch {
    // expected: `fetchOwnerPresence` resolves null rather than throwing; a fault reads as no observation
    return null;
  }
  if (!body || typeof body !== 'object' || body.ok !== true || body.disabled === true) return null;
  const active = body.active;
  if (!active || typeof active.state !== 'string') return null;
  const state = mapOwnerState(active.state);
  if (!state) return null;
  return { state, source: 'owner-presence', observed_at: new Date(nowMs).toISOString() };
}

// ── registration (idempotent; the same shape as `registerFactSubjects`) ───────────────────────────
const FACT_ADAPTERS = Object.freeze([
  { kind: 'machine', aspect: 'availability' },
  { kind: 'owner', aspect: 'availability' },
]);

let _registered = false;

/**
 * Register the v1 adapters once per process. A second call is a NO-OP (not a throw), so it is safe
 * to call from every process that serves facts — beside `registerFactSubjects()` at the memory-job
 * registration site and from the `memda_fact` tool's own entry.
 *
 * @returns {string[]} the `kind/aspect` pairs the adapters cover
 */
function registerFactAdapters() {
  if (_registered) return FACT_ADAPTERS.map((a) => `${a.kind}/${a.aspect}`);
  _registered = true;
  facts.registerFactAdapter({ kind: 'machine', aspect: 'availability', observe: observeMachineAvailability });
  facts.registerFactAdapter({ kind: 'owner', aspect: 'availability', observe: observeOwnerAvailability });
  return FACT_ADAPTERS.map((a) => `${a.kind}/${a.aspect}`);
}

module.exports = {
  registerFactAdapters,
  mapMachineHealth,
  mapOwnerState,
  observeMachineAvailability,
  observeOwnerAvailability,
  _resetForTest: () => {
    _registered = false;
    _readMachineRows = readMachineRows;
    _fetchOwnerPresence = fetchOwnerPresence;
    _resetMachineCacheForTest();
  },
  _resetMachineCacheForTest,
  _setSourcesForTest,
};
