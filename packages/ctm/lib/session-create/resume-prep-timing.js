'use strict';

// The ONE
// `[resume-prep]` wall-clock line per RESTORE create, timing every awaited step that
// `prepareProviderSession` (lib/session-create/provider-process/parts/01-read-codex.js) runs BEFORE
// the PTY spawn.
//
// Why: a cold resume spends ~3-14 s in CTM's MAIN PROCESS ahead of `_spawnSessionPty`
// (`[resume] ... spawnMs=136 ptyMs=4919`), and nothing timed the individual awaits, so no log line
// could say which one dominated. TIMING ONLY — nothing here changes behaviour, ordering or state.
//
// Emission order:
//   id totalMs queueAttemptMs queueLaunchMs seedMs leadGateMs leadRouteMs pinBackfillMs
//     subagentPickMs spawnBundleMs pluginTreeMs bundleResolveMs trustMs other
// The three `…Ms` fields between `spawnBundleMs` and `other` are its SUB-spans — printed
// after their parent, excluded from `other`'s sum (RESUME_PREP_SUBSTEPS).
// A step that was NOT taken prints -1 (a skipped await is not "0 ms"). `other` is totalMs minus the
// sum of the taken steps.
//
// The flag is read through lib/env-flags.js (the canonical parser, tools/flag-lint.js) rather than a
// raw `process.env.CTM_RESUME_SPAN_TELEMETRY` read: this module lives under lib/, which flag-lint
// scans, while the official `[resume]` emitter (server/parts/33-fire-resume.js) sits outside its
// roots. `boolFlag(name, true)` carries the same default-ON polarity as that line's own
// `process.env.CTM_RESUME_SPAN_TELEMETRY !== '0'`.

const { boolFlag } = require('../env-flags');

// The step fields, in emission order. `formatResumePrepLine` derives its sum/`other` from THIS
// list, so a caller can only ever widen the line by widening this list.
const RESUME_PREP_STEPS = Object.freeze([
  'queueAttemptMs', 'queueLaunchMs', 'seedMs', 'leadGateMs',
  'leadRouteMs', 'pinBackfillMs', 'subagentPickMs', 'spawnBundleMs',
]);

// SUB-spans of `spawnBundleMs`, marked by
// lib/agent-bundle/spawn.js#resolveSpawnBundleForSession itself. They are printed after their parent
// but deliberately NOT added into `other`'s sum — the parent already accounts for that wall time, and
// summing both would double-count. A box with no bundle marks none of them, so they print -1.
const RESUME_PREP_SUBSTEPS = Object.freeze(['pluginTreeMs', 'bundleResolveMs', 'trustMs']);

/** The `[resume]` line's own gate, through the canonical parser: default ON, `0` (or false/no/off) off. */
function resumePrepTelemetryEnabled() {
  return boolFlag('CTM_RESUME_SPAN_TELEMETRY', true) === true;
}

/**
 * A cursor-over-deltas timer. `mark(field)` records the wall time since the previous mark (or since
 * creation) under `field`; a field that is never marked stays absent and formats as -1. `now` is
 * injectable so the unit test is deterministic.
 */
function createResumePrepTimer(now = Date.now) {
  const startedAt = now();
  let cursor = startedAt;
  const spans = Object.create(null);
  return {
    startedAt,
    spans,
    mark(field) {
      const at = now();
      spans[field] = Math.max(0, Math.round(at - cursor));
      cursor = at;
      return spans[field];
    },
    elapsedMs() { return Math.max(0, Math.round(now() - startedAt)); },
  };
}

/** The ONE line format (see the header). Tolerates an absent/partial timer — it is logging, not logic. */
function formatResumePrepLine(id, timer) {
  const spans = timer && typeof timer.spans === 'object' && timer.spans ? timer.spans : {};
  const totalMs = timer && typeof timer.elapsedMs === 'function' ? timer.elapsedMs() : 0;
  let accounted = 0;
  const fields = RESUME_PREP_STEPS.map((field) => {
    const value = Object.hasOwn(spans, field) ? spans[field] : -1;
    if (value >= 0) accounted += value;
    return `${field}=${value}`;
  });
  // `other` is totalMs minus the taken steps. Floored at 0 because each span AND the total are
  // ROUNDED independently, so their difference can read -1 ms when nothing is unaccounted at all.
  const other = Math.max(0, Math.round(totalMs - accounted));
  const subFields = RESUME_PREP_SUBSTEPS.map((field) => `${field}=${Object.hasOwn(spans, field) ? spans[field] : -1}`);
  return `[resume-prep] id=${String(id || '').slice(0, 8)} totalMs=${totalMs} ${fields.join(' ')} ${subFields.join(' ')} other=${other}`;
}

/**
 * The single emission point. A create that is not a restore has no timer and prints nothing, exactly
 * like the `[resume]` line's gate.
 */
function logResumePrepLine(id, timer) {
  if (!timer) return false;
  if (!resumePrepTelemetryEnabled()) return false;
  console.log(formatResumePrepLine(id, timer));
  return true;
}

/**
 * Wraps the prep seam (`prepareProviderSession`) so the line is emitted on EVERY exit of the chain —
 * success, refusal or throw — instead of at each of its many returns, and so a non-restore create
 * allocates nothing and prints nothing. The timer rides in as the wrapped function's SECOND argument:
 * no module-level "current prep" slot, so two concurrent restores can never clobber each other's
 * marks. Nothing about the wrapped function's promise, value or ordering changes.
 */
function withResumePrepTiming(run) {
  if (typeof run !== 'function') throw new TypeError('withResumePrepTiming requires the prep function');
  return async function resumePrepTimed(state, ...rest) {
    const timer = state?.msg?._isRestore === true ? createResumePrepTimer() : null;
    try {
      return await run(state, timer, ...rest);
    } finally {
      logResumePrepLine(state?.id, timer);
    }
  };
}

exports.RESUME_PREP_STEPS = RESUME_PREP_STEPS;
exports.RESUME_PREP_SUBSTEPS = RESUME_PREP_SUBSTEPS;
exports.resumePrepTelemetryEnabled = resumePrepTelemetryEnabled;
exports.createResumePrepTimer = createResumePrepTimer;
exports.formatResumePrepLine = formatResumePrepLine;
exports.logResumePrepLine = logResumePrepLine;
exports.withResumePrepTiming = withResumePrepTiming;
