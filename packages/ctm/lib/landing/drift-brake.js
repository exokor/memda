'use strict';
// THE DRIFT
// ALARM — the MEASUREMENT of how far main has run ahead of the verified fence V. It is an alarm only.
//
// THE MEASURED FAILURE. Under land-first, admission has NO bound on unverified drift:
// main can run far ahead of V while V stands still, and every one of
// those commits re-feeds the ratchet — the single verifier gates the newest tip as ONE batch, the batch
// fails on a red belonging to one commit in a long batch, and nothing can isolate it. A bound is what stops
// the queue from digging: Zuul's `window` and GitHub-MQ's `max`, applied to the ref the queue already
// reads (both bound how much UNVERIFIED work may be outstanding, not how long it may take).
//
// AMENDED: the drift brake's ADMISSION PAUSE — the draw being
// diverted off proof admission onto the gate-first path once `V..tip` exceeded `LAND_MAX_UNVERIFIED` —
// is REMOVED, exactly as the red brake was removed earlier. That is the same shape the
// already ruled out, and this is narrower than that revert: the module and its tests stay. What
// remains is the MEASUREMENT. While `V..tip` is longer than `LAND_MAX_UNVERIFIED` commits (default
// 200) the alarm notes it: ONE `drift_brake`
// metrics row naming `ahead` and `max` and one printed line. The rule is absolute — the
// measurement may record a row and print a line, but it MUST NEVER change a draw's path — so the
// admission entry calls it as an unconditional statement and branches on nothing it returns.
//
// WHAT THIS MODULE IS NOT. It is not a latch, and that is the whole point: a latch is the bug this
// post-mortem is about. The reading is DERIVED state — recomputed from the CURRENT `V..tip` on every
// call — so the first advance clears it with no restart and nothing to clear. The one thing
// stored is the V a row was already appended for, and a missing, torn or stale stamp can only ever
// write one row too many: it never changes a decision (see `recordDriftBrake`).
//
// the cap is read per call through the sanctioned accessor (`intFlag`), ON in source, never via a
// plist, `.env` or `.ctm.json`. There is no raw `process.env` read here and no timer, so this module
// adds no flag-lint and no stabilization-timer surface. There is no off-switch either: the amendment
// forbids a flag standing in for the removal, and `LAND_MAX_UNVERIFIED` is the alarm's threshold —
// nothing more.

const path = require('node:path');

const { intFlag } = require('../env-flags');
const landFirst = require('./land-first');
const queue = require('./queue');
const state = require('./state');
const train = require('./train');
const { revParseOrNull } = require('./git');
const { landedChain, validatedRef, shortSha } = require('./fence');

// The cap (commits of unverified drift), ON in source. A non-positive or non-integer value cannot mean
// "off": a cap of 0 would alarm on a fence a single commit behind — noise, not a threshold — so
// anything but a positive integer IS the default (the same rule
// `verify-milestone.js#milestoneFiles` applies to its budget). It is the alarm's threshold; it gates
// nothing (there is deliberately no off-switch — see the header).
const LAND_MAX_UNVERIFIED = 200;
// The metrics-EVENT schema version (`queue.js`'s EVENT_CONTRACT — the same literal every event row
// carries, `fence.js` included).
const EVENT_CONTRACT = 2;
// The stamp: which V a `drift_brake` row was already appended for. It lives in the landing root beside
// the queue's own state, never inside a worktree.
const STAMP_FILE = 'drift-brake.json';

/** `LAND_MAX_UNVERIFIED` — read per call (nothing cached at module scope), default 200. */
function landMaxUnverified() {
  const value = intFlag('LAND_MAX_UNVERIFIED', LAND_MAX_UNVERIFIED);
  return Number.isInteger(value) && value > 0 ? value : LAND_MAX_UNVERIFIED;
}

/** arithmetic, and nothing else: how many commits is `tip` ahead of `validated`, and does that
 * exceed the cap? Pure — no row, no progress line, no I/O of its own.
 * `ahead` is `null` when it cannot be counted at all (no fence, `tip` IS the fence, or git could not
 * read the range): a measurement nobody made is never an over-cap reading, exactly as an unmeasured
 * red is never a code red (rule). `max` and `landedChain` are injectable so the unit
 * tier drives every boundary with a number instead of a repository. `pause` is the alarm's own name
 * for "over cap" and is read by tests and by `land status` ONLY — no admission path branches on it.
 * @param {string} workdir the repository to count in
 * @param {{validated?: string|null, tip?: string|null, max?: number|null, landedChain?: Function|null}} [facts]
 * @returns {{pause: boolean, ahead: number|null, max: number, reason: string}}
 */
function driftBrake(workdir, { validated = null, tip = null, max = null, landedChain: counter = null } = {}) {
  const cap = Number.isInteger(max) && max > 0 ? max : landMaxUnverified();
  const count = typeof counter === 'function' ? counter : landedChain;
  let chain = null;
  if (validated && tip && validated !== tip) {
    try {
      chain = count(workdir, validated, tip);
    } catch (error) {
      /* HANDLE: an unreadable range is an UNMEASURED one — `ahead` stays null and a git failure never
         pauses admission (stale-fence alarm is the reader for a fence nobody can measure, and
         `landedChain` itself answers [] rather than throwing; this is the belt for an injected
         counter) */
      chain = null;
    }
  }
  const ahead = Array.isArray(chain) ? chain.length : null;
  // the alarm is silent when land-first is off — there is no proof chain to bound, so the
  // reading says so and writes no row; a repository that never took land-first keeps today's behaviour
  // exactly.
  if (!landFirst.landFirstEnabled()) return { pause: false, ahead, max: cap, reason: 'land_first_off' };
  if (ahead === null) return { pause: false, ahead: null, max: cap, reason: 'no_fence' };
  if (ahead <= cap) return { pause: false, ahead, max: cap, reason: 'under_cap' };
  return { pause: true, ahead, max: cap, reason: 'over_cap' };
}

/** The `drift_brake` metrics row: ONE row per V the alarm read as over cap, naming `ahead` and
 * `max`. Deduped on V through the stamp file, because the admission path is evaluated many times per
 * V (every draw of every runner) and a file of repeated rows is a file nobody reads.
 * The dedup is keyed on the EXACT V being recorded: a stamp naming any OTHER V — stale, dangling or
 * torn — is not a match and is simply overwritten, so a stale stamp can never suppress the row for
 * the V in hand. It can only ever write one row too many, never one too few.
 * NEVER throws: a root that cannot be written must not turn an alarm into a stall. The row is written
 * BEFORE the stamp, so a process that dies between the two writes one row twice rather than never.
 * @returns {object|null} the row it appended, or `null` when one was already there for this V
 */
function recordDriftBrake(root, { ahead, max, target = null, validated = null, tip = null } = {}) {
  if (!root || !validated) return null;
  const stampPath = path.join(root, STAMP_FILE);
  const stamp = state.readJsonSafe(stampPath);
  // Self-correcting by construction: only a stamp for THIS V is a match. A stamp for any other V (the
  // stale-commit case is exactly this) falls through and the row is written for the V in hand.
  if (stamp && stamp.validated === validated) return null;
  const row = {
    contract: EVENT_CONTRACT,
    event: 'drift_brake',
    target,
    validated,
    tip,
    ahead: Number.isFinite(ahead) ? ahead : null,
    max,
    at: queue.nowIso(),
  };
  try {
    queue.appendMetric(root, row);
    state.writeJsonAtomic(stampPath, { validated, ahead: row.ahead, max, target, at: row.at });
  } catch (error) {
    /* REPORT: the alarm reading is the measurement, the row is evidence — an unwritable root simply
       loses the evidence and the failure is left to the queue's own policy loader to surface. Nothing
       is decided here, so there is nothing to un-decide. */
    return null;
  }
  return row;
}

/**
 * The alarm at the admission's own entry: resolve V and the target tip, ask `driftBrake`, record the
 * row once per V, and — when over cap — say so on the run's progress line.
 *
 * This is NOT a gate. It returns nothing and the caller must branch on nothing: the amendment
 * removed the brake's admission pause (see the header), so a draw proceeds exactly as it would under
 * the cap. The name says what it is — a note, not a check.
 *
 * @returns {undefined} never a decision; the row and the progress line are the whole of it
 */
function noteAdmissionDrift({ ctx = null, config = null, workdir = null, deps = null, max = null, landedChain: counter = null } = {}) {
  const target = config && config.target;
  if (!target || !workdir) return;
  const validated = revParseOrNull(workdir, validatedRef(target));
  const tip = revParseOrNull(workdir, train.targetRef(target));
  const brake = driftBrake(workdir, { validated, tip, max, landedChain: counter });
  if (!brake.pause) return;
  recordDriftBrake(ctx && ctx.root, { ahead: brake.ahead, max: brake.max, target, validated, tip });
  const line = `drift alarm: ${brake.ahead} unverified commit(s) ahead of ${shortSha(validated)} `
    + `(LAND_MAX_UNVERIFIED=${brake.max}) — admission is NOT paused; the measurement is an alarm only`;
  if (deps && typeof deps.progress === 'function') deps.progress(line);
}

/** The `land status` reading (the overshoot the amendment still wants visible): walk `V..tip`
 * ONCE and hand back both the count the fence section already prints (`behind`) and, when the alarm
 * reads over cap, the reading it reports (`drift: { ahead, max }`, else `null`). ONE walk, because
 * `behind` IS the alarm's `ahead`: recounting it would be two walks of the same range for one line of
 * status. This lives here, not in `fence-status.js`, because `fence-status` is required by `./fence`
 * and a require of this module from there would close a `fence-status → drift-brake → fence →
 * fence-status` cycle.
 * @returns {{behind: number|null, drift: {ahead: number, max: number}|null}}
 */
function driftReading(workdir, { validated = null, tip = null, max = null, landedChain: counter = null } = {}) {
  const count = typeof counter === 'function' ? counter : landedChain;
  const chain = validated && tip ? count(workdir, validated, tip) : null;
  const behind = Array.isArray(chain) ? chain.length : null;
  const brake = driftBrake(workdir, { validated, tip, max, landedChain: () => (Array.isArray(chain) ? chain : []) });
  return { behind, drift: brake.pause ? { ahead: brake.ahead, max: brake.max } : null };
}

module.exports = {
  LAND_MAX_UNVERIFIED,
  EVENT_CONTRACT,
  STAMP_FILE,
  landMaxUnverified,
  driftBrake,
  recordDriftBrake,
  noteAdmissionDrift,
  driftReading,
};
