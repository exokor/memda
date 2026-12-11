'use strict';

// the ONE phase clock every
// create on this machine is measured with, and the ONE `[create]` line built from it.
//
// The clock is a chain of deltas, not a set of timestamps: each `mark(key)` stores the elapsed time
// since the PREVIOUS mark (the first one measures from the clock's creation), so the eleven phases of
// _PHASE_KEYS tile the create's wall-clock instead of overlapping. `now` is injected and
// defaults to `performance.now` — a monotonic timer, never a wall-clock timestamp — so a phase is
// unaffected by clock steps, and a host that wants a deterministic clock (tests) simply supplies one.
//
// Nothing here reads the message, the socket, the session or the environment: this module is pure
// which is what makes "a create's telemetry can never change a create's behaviour" checkable.

/**
 * The phase keys, in the ORDER the `[create]` line prints them. A key that was never marked reads
 * -1 (`UNMARKED`) in `fields()` — "not reached on this exit", never a fabricated 0.
 */
const CREATE_PHASE_KEYS = Object.freeze([
  'admitMs',     // handleCreatePrepared entry -> end of the idempotency block (prepared.js)
  'reserveMs',   // reserveSessionGeneration
  'mkdirMs',     // createCwd mkdir; -1 when no folder was requested
  'metaMs',      // readLaunchMetadata
  'warmMs',      // _launchPlanWarmInputs
  'planMs',      // _launchPlanCoordinator.prepare
  'rungMs',      // _resolveMissingTranscriptRung + re-plan
  'restoreMs',   // block verdict + copyBakToMissingLive
  'codexMcpMs',  // _awaitCodexMcpReadinessForPlan
  'estimateMs',  // _resumeReadyEstimator.estimate
  // The awaited `handleCreate` call in prepared.js, marked the moment it returns (success or null):
  // provider preparation, PTY spawn and the `created` send all happen inside that one call, so it is
  // the last phase and it reaches `created`. A `handleCreate` that THROWS never returns and leaves it
  // -1, like every other phase whose await did not resolve.
  'providerMs',
]);

const UNMARKED = -1;

/**
 * A monotonic phase clock. Deltas are whole milliseconds (`Math.round`), so a line is stable to read
 * and a sub-millisecond phase is 0 rather than 0.4.
 *
 * @param {{ now?: => number }} [opts] `now` defaults to `performance.now`.
 * @returns {{ mark: (key: string) => void, fields: => Record<string, number>, totalMs: => number }}
 *   `mark(key)` stores `round(now() - previousMark)` under `key` (the first mark measures from
 *   creation) and throws a `TypeError` for a key outside CREATE_PHASE_KEYS; a key never marked reads
 *   -1 in `fields()`; `totalMs()` is the elapsed time since creation.
 */
function createPhaseClock(opts) {
  const source = opts && typeof opts === 'object' ? opts : {};
  const now = typeof source.now === 'function' ? source.now : () => performance.now();
  const startedAt = now();
  const marks = new Map();
  let previous = startedAt;
  return {
    mark(key) {
      if (!CREATE_PHASE_KEYS.includes(key)) throw new TypeError(`Unknown create phase key: ${String(key)}`);
      const at = now();
      marks.set(key, Math.round(at - previous));
      previous = at;
    },
    fields() {
      const fields = {};
      for (const key of CREATE_PHASE_KEYS) fields[key] = marks.has(key) ? marks.get(key) : UNMARKED;
      return fields;
    },
    totalMs() {
      return Math.round(now() - startedAt);
    },
  };
}

/** A number or -1. Never throws: a written field is the only way a phase value reaches the line. */
function _number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : UNMARKED;
}

/** A scalar as text; anything else (a missing field, an object, a function) reads ''. Never throws. */
function _text(value) {
  const type = typeof value;
  if (type === 'string') return value;
  if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value);
  return '';
}

/**
 * The ONE `[create]` line: the fixed prefix, then the eleven CREATE_PHASE_KEYS in order, then
 * load1/cores. NEVER throws — a line that cannot be built is still a line, because this is the only
 * record that a create happened at all (a bad argument degrades a field to '' or -1, never the
 * caller's create). Every value is coerced through {@link _text}/{@link _number}, and `clock` is used
 * only through the two methods this module itself defines.
 *
 * @param {{ id?: string, agent?: string, forwardedBy?: string,
 *           outcome?: 'created'|'duplicate'|'refused'|'failed', code?: string,
 *           clock?: ReturnType<typeof createPhaseClock>, load1?: number, cores?: number }} [r]
 * @returns {string} e.g.
 *   "[create] id=<id> agent=claude forwardedBy=<machine> outcome=created code=- totalMs=12345
 *    admitMs=2 reserveMs=41 mkdirMs=-1 metaMs=12 warmMs=0 planMs=11 rungMs=3 restoreMs=0 codexMcpMs=-1
 *    estimateMs=4 providerMs=15020 load1=0.4 cores=8"
 */
function formatCreateLine(r) {
  const source = r && typeof r === 'object' ? r : {};
  const clock = source.clock && typeof source.clock.fields === 'function' ? source.clock : null;
  const fields = clock ? clock.fields() : null;
  const values = fields && typeof fields === 'object' ? fields : {};
  const totalMs = clock && typeof clock.totalMs === 'function' ? clock.totalMs() : UNMARKED;
  let line = '[create]'
    + ` id=${_text(source.id).slice(0, 8)}`
    + ` agent=${_text(source.agent) || '-'}`
    + ` forwardedBy=${_text(source.forwardedBy)}`
    + ` outcome=${_text(source.outcome) || 'failed'}`
    + ` code=${_text(source.code) || '-'}`
    + ` totalMs=${_number(totalMs)}`;
  for (const key of CREATE_PHASE_KEYS) line += ` ${key}=${_number(values[key])}`;
  return `${line} load1=${_number(source.load1)} cores=${_number(source.cores)}`;
}

module.exports = { CREATE_PHASE_KEYS, createPhaseClock, formatCreateLine };
