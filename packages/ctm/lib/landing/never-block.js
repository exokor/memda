'use strict';
// THE ONE IMMEDIATE DECISION PER HELD FAIL.
//
// The damage this closes: the post-merge verifier failed repeatedly
// in many runs and held the validated fence for hours; every held FAIL waited for a person.
// DESIGN RULE: the merge train is never blocked. A held FAIL is either reverted, when the
// offender is known from the log and `git log` alone, or quarantined with a follow-up session to fix
// the tests. Revert only when the offender is known FAST — from
// the log and `git log` alone, never by waiting on a rerun — and code-red past a data-derived cap.
//
// This module is the PURE core: units in, one action out. It has no fs, no git and no clock beyond an
// injected `nowMs`, so the whole procedure is a table test. The side-effecting half —
// running the revert, writing the fix request, the advisory scan — is `never-block-settle.js`, and the
// single call site is `merge-first.js#settleCulprit`.
//
// The procedure, IN ORDER (step 0 is the gate-gap case):
//   0. zero units, zero unattributable and no gate phase seen at all ... hold (ONLY while an automatic
//        action is in flight; otherwise commit to fix_forward/main_red — see below)
//   1. every unit's every path is owned by a `landing.regenerate[]` entry ................ regenerate
//   2. the offender is known fast from git alone ......................................... revert
//        (b) the range has one member, or (b) one member touched every named path, and no identity
//            was unattributable
//   3a. NO unit that can become a ledger entry (narrowed below) fix_forward(main_red_no_units)
//        — a `code_red` request with zero test-file units is a bug, so it is never chosen (runs before
//          every `code_red` return, so a cap can never answer `code_red` for such a red). A red
//          whose only identity is a `lint` unit, or an unattributable identity of a LINT phase, now HAS a
//          quarantine path (`phase:<phase>`) and leaves through 4 instead of degrading here.
//   3b. quarantinable units, decided PER UNIT, with nothing else blocking (see the per-unit rule) .... quarantine
//        — hoisted ABOVE the code-red guard and the three rolling caps; the units that could NOT go to
//          the ledger (file-less / static / unattributable) ride along on `forward`
//        (A TOUCHED test file is quarantinable too — step 2 already ruled out a revert; the
//         entry's evidence names the touchers. A `lint`/lint-phase identity is a whole-phase
//         entry. A lint/static unit in the SAME red no longer withholds it)
//   4. more identities than the code-red cap, or this action would pass the rolling cap .... code_red
//        (reachable only for a red with NOTHING quarantinable in hand, `staticOnly` subsumed by 3a)
//   5. some test unit touched by >= 2 members ......................................... fix_forward(members)
//   6. anything else (static / lint / unattributable, offender unknown) .......... fix_forward(main_red)
//
// ── The hold rule ───────────
// "Every hold has a clock and an owner. A hold may persist ONLY while an automatic action is in flight
// or scheduled. If the resolver cannot name the action it will take within one verifier cycle it must
// choose quarantine or fix_forward — never hold and never code_red."
//
// MEASURED: over the window the resolver took `code_red` most often, then `fix_forward`, `hold`
// (with no side effect at all), and rarely `revert` or `quarantine`; main-red time-to-green ran to
// many hours. The mechanism existed and was almost never chosen. The resolver now COMMITS.
//
// The one input that carries it is `actionInFlight` (DEFAULT FALSE): a hold is returned ONLY while
// that is true. `decide()` with `actionInFlight === false` can never answer `hold` — that invariant, and
// `tests/landing-never-block.test.js` proves it exhaustively over the enumerated input space.

const { boolFlag, createEnvFlags } = require('../env-flags');

// The code-red caps, DERIVED FROM DATA, never guessed. r = 0.59 new failing identities per
// commit (the worst measured day) × the owner's planned 10 commits/h → λ = 5.9/h → the Poisson 99.9th
// percentile is 15; × 24 h → 180. A normal hour at the planned throughput reaches a cap about once per
// thousand hours, so reaching it means something is really wrong and users are told at once.
const CODE_RED_DEFAULTS = Object.freeze({ perVerify: 15, perHour: 15, perDay: 180 });

// The actions counted against the rolling caps (`countActions`). `code_red` itself is deliberately
// NOT here: a code red makes no automatic change to main, so it must not consume the budget that bounds
// the ones that do.
const AUTOMATIC_ACTIONS = Object.freeze(['revert', 'quarantine', 'regenerate', 'fix_forward']);

// incident (stale-tip duplicate quarantines, a fix request): the row `reason`
// `never-block-settle.js` writes when an ALREADY-QUEUED revert of a member of base..tip handles the red.
// It is not a new automatic action, so `countActions` skips it (`revert` is in `AUTOMATIC_ACTIONS`, and
// without this the row would eat the rolling caps for work this settle did not do).
const REVERT_AHEAD_REASON = 'revert_ahead';

// ── The bound on the unbounded hold ───────────────────────────────────────────────────────
//
// MEASURED: 34 `run_unresolved` code-reds and 1 `no_verdict` hold over three days,
// and the doc's own histogram makes `run_unresolved` the SINGLE largest `never_block` reason. The hold
// at step 0 above is deliberately not in AUTOMATIC_ACTIONS, so it consumes no rolling-cap budget and
// raises nothing — "a hold that consumes no budget and raises no notice is UNBOUNDED BY CONSTRUCTION".
//
// The hold is bounded by COUNT, not by time: N CONSECUTIVE unresolved outcomes on the SAME target raise
// exactly ONE attention and ONE push. The counter is DERIVED from the durable `never_block` metrics
// rows (the same source `countActions` folds), so it survives a process restart with no new state file
// and no clock of its own — see `unresolvedRunLength`.
//
// This is a NOTIFICATION and RE-ATTEMPT policy, never an action. The decision's `action` stays
// `hold` (or `code_red`, where it already was); nothing here reverts, quarantines or fix-forwards.
const HOLD_BOUND_DEFAULT = 3;

// The two reasons — a run that reached NO verdict about main: the step-0 hold (`no_verdict`)
// and the code red a skipped triage mints (`run_unresolved`). Every other `never_block` row is a real
// verdict about main and RESETS the run.
//
// DELIBERATE UPDATE (checked, not orphaned): step 0 is a COMMITTED action whenever nothing
// is in flight, so `no_verdict` is now minted ONLY while `actionInFlight === true` — it is the transient
// hold it describes, not the terminal one it replaces. `run_unresolved` — the code red a skipped
// triage still mints — is unchanged and remains the surviving UNRESOLVED path, so the bound stays
// reachable through it (and through a transient `no_verdict` hold). Both reasons stay in the set on
// purpose: the set is the READER's vocabulary over the DURABLE store, and older rows are
// still `no_verdict`, so dropping it would silently reset a historical run and orphan the bound on the
// very rows it was built from. `never-block-settle.js#settle` is the only writer, and it passes the
// action through unchanged, so the count, the crossing and the "exactly one attention, one push" are
// exactly as before. Asserted deliberately in `tests/landing-never-block-bound.test.js`.
const UNRESOLVED_REASONS = Object.freeze(['no_verdict', 'run_unresolved']);
const UNRESOLVED_REASON_SET = new Set(UNRESOLVED_REASONS);

// `intFlag`'s sibling `boolFlag` warns on an unrecognized value; the bound's own read is part of a
// decision the caller already reports, so it stays silent (`never-block-status.js` folds the same way).
const silentFlagWarn = () => {};

// ON in source, off only when the operator says so, and read per call rather than at load, so a
// long-lived runner and a test each see the environment their process was started with.
function holdBoundEnabled() {
  return boolFlag('LAND_NEVER_BLOCK_BOUND', true);
}

// The bound itself, `HOLD_BOUND_DEFAULT` overridden by `LAND_NEVER_BLOCK_BOUND_N` through the
// sanctioned `intFlag` accessor (never a plist, an `.env` file or a `.ctm.json` entry). The same
// discipline as `codeRedCaps`: a bound is a safety net, so a value that is not a positive count falls
// back rather than silently disabling it (`'0'`, `'-2'`, `''`, `'abc'` and unset all fall back).
function holdBoundN(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const value = createEnvFlags({ env: source, warn: silentFlagWarn }).intFlag('LAND_NEVER_BLOCK_BOUND_N', HOLD_BOUND_DEFAULT);
  return positiveInt(value, HOLD_BOUND_DEFAULT);
}

/**
 * How many UNRESOLVED outcomes this target has ALREADY recorded, counting back from the most
 * recent `never_block` row. Pure: rows and a clock in, one number out.
 *
 * "Consecutive" and "same target" are both load-bearing. A `never_block` row for the target whose
 * reason is neither `no_verdict` nor `run_unresolved` is a real verdict and STOPS the count. Rows for a
 * DIFFERENT target are ignored, so two targets never share one counter into a false alarm. A row with no
 * readable `at` cannot be placed in order and is skipped (the conservative direction — it never extends
 * a run), and a row dated in the future is not part of one.
 *
 * @param {Array<{event?: string, target?: string, reason?: string, at?: string}>} rows
 * @param {{target?: string, now?: number}} [options]
 * @returns {number}
 */
function unresolvedRunLength(rows, { target = undefined, now = undefined } = {}) {
  const placed = [];
  const limit = Number(now);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'never_block') continue;
    if (row.target !== undefined && target !== undefined && row.target !== target) continue;
    const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (!Number.isFinite(at)) continue;
    if (Number.isFinite(limit) && at > limit) continue;
    placed.push({ at, reason: row.reason });
  }
  // `Array.prototype.sort` is stable, so rows sharing an `at` keep the order the caller read them in
  // (file append order) — the same order the metric writer produced.
  placed.sort((left, right) => left.at - right.at);
  let run = 0;
  for (let index = placed.length - 1; index >= 0; index -= 1) {
    if (!UNRESOLVED_REASON_SET.has(placed[index].reason)) break;
    run += 1;
  }
  return run;
}

/**
 * Is the outcome being decided now the one that CROSSES the bound? `priorRun` is what
 * `unresolvedRunLength` already found, so the outcome in hand is the `priorRun + 1`-th of its run.
 * Exactly one outcome per run can answer `true` — the run's N-th — which is what makes "exactly one
 * attention, one push" a property of the counter rather than of the caller's discipline.
 *
 * @param {{priorRun?: number, bound?: number}} [args]
 * @returns {boolean}
 */
function holdBoundCrossed({ priorRun, bound } = {}) {
  const n = Number(bound);
  const run = Number(priorRun);
  return Number.isInteger(n) && n > 0 && Number.isInteger(run) && run >= 0 && run + 1 === n;
}

// Is this reason one of the two the bound counts?
function isUnresolvedReason(reason) {
  return UNRESOLVED_REASON_SET.has(reason);
}

// ── The bound on the MILESTONE DEFERRAL ───────────────────────────────────────────────────
//
// MEASURED: the FAIL was found at a NON-TIP verifier milestone
// (`{steps:1, of:17}`), took no side effect AND wrote no record, and main stayed red for 4 h 10 min
// with 0 recovery actions. The load-bearing fact for this section: the deferral was the ONLY
// red in the system that is neither acted on nor bounded — the hold bound above counts only
// `no_verdict`/`run_unresolved` (its reasons mean "no verdict about main"), and the row's reason
// was `single_member`, a real verdict, so the run counter reset and the bound never fired.
//
// The deferral is therefore bounded by its OWN predicate, with the same idiom as the hold bound:
//   * `LAND_MILESTONE_DEFER_MAX` (default 3) deferrals, or
//   * `LAND_MILESTONE_DEFER_MS` (default 1 800 000 = 30 min) of wall clock,
//
// for the SAME (target, identity set) — whichever comes first. On breach the caller
// (`never-block-settle.js#settle`) executes the REAL decision so the red gets the quarantine/revert/
// fix-forward a tip run would get.
//
// ANTI-GOAL: `UNRESOLVED_REASONS` is NOT widened. Its meaning is "no verdict about
// main" and a deferral IS a verdict — widening it would corrupt the hold bound's own counter. This is a
// PARALLEL predicate over the same durable rows.
//
// The counter is derived from the durable `never_block` rows (the `unresolvedRunLength` idiom), never a
// new state file, so it survives a process restart — see `deferralRunLength`.
const DEFERRAL_BOUND_DEFAULT = 3;
const DEFERRAL_BOUND_MS_DEFAULT = 30 * 60 * 1000;

// One switch per bound: ON in source, off only when the operator says so, read per call
// rather than at load. `0` disables the ESCALATION only — the record the caller writes is not flag-gated (a
// red with identities is never ownerless) — so the kill switch restores today's "defer, never escalate".
function deferralBoundEnabled() {
  return boolFlag('LAND_MILESTONE_DEFER', true);
}

// The bound itself, overridden through the sanctioned `intFlag` accessor (never a plist, an `.env` file
// or a `.ctm.json` entry). A bound is a safety net, so a value the parser cannot read as a positive
// count falls back rather than silently disabling it — the same discipline as `holdBoundN`.
function deferralBoundN(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const value = createEnvFlags({ env: source, warn: silentFlagWarn }).intFlag('LAND_MILESTONE_DEFER_MAX', DEFERRAL_BOUND_DEFAULT);
  return positiveInt(value, DEFERRAL_BOUND_DEFAULT);
}

function deferralBoundMs(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const value = createEnvFlags({ env: source, warn: silentFlagWarn }).intFlag('LAND_MILESTONE_DEFER_MS', DEFERRAL_BOUND_MS_DEFAULT);
  return positiveInt(value, DEFERRAL_BOUND_MS_DEFAULT);
}

// The canonical form of an identity set: sorted, de-duplicated, NUL-joined. Two decisions that named
// the same identities produce the same signature whatever order the log named them in, and a set of a
// different SIZE (or different members) never collides with it.
function identitySignature(identities) {
  return [...new Set((Array.isArray(identities) ? identities : []).map((value) => String(value)))].sort().join('\n');
}

/**
 * How much of a DEFERRAL run this target has ALREADY recorded. Pure: rows and a clock in, one
 * object out — the `unresolvedRunLength` shape over `deferred:true` rows.
 *
 * "Consecutive", "same target" and "same identity set" are all load-bearing. A `never_block` row for the
 * target that is not `deferred:true`, or that names DIFFERENT identities, is a different outcome and
 * STOPS the count (a walk that moved on to another red is not the same walk). Rows for a DIFFERENT
 * target are ignored, so two targets never share one counter. A row with no readable `at` cannot be
 * placed in order and is skipped (the conservative direction — it never extends a run), and a row dated
 * in the future is not part of one.
 *
 * A red that named NO identity has no identity set to match, so it never has a run: the caller
 * (`settle`) only asks with a non-empty `identities`, and an empty set answers `{count: 0}`.
 *
 * @param {Array<{event?: string, target?: string, at?: string, deferred?: boolean, identities?: string[]}>} rows
 * @param {{target?: string, identities?: string[], now?: number}} [options]
 * @returns {{count: number, sinceMs: number|null}} `sinceMs` is the OLDEST row of the run (epoch ms),
 *          so `nowMs - sinceMs` is the run's age; `null` when the run is empty.
 */
function deferralRunLength(rows, { target = undefined, identities = [], now = undefined } = {}) {
  const wanted = identitySignature(identities);
  const limit = Number(now);
  const placed = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.event !== 'never_block') continue;
    if (row.target !== undefined && target !== undefined && row.target !== target) continue;
    const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (!Number.isFinite(at)) continue;
    if (Number.isFinite(limit) && at > limit) continue;
    placed.push({
      at,
      match: wanted !== '' && row.deferred === true && identitySignature(row.identities) === wanted,
    });
  }
  // `Array.prototype.sort` is stable, so rows sharing an `at` keep the order the caller read them in
  // (file append order) — the same order the metric writer produced.
  placed.sort((left, right) => left.at - right.at);
  let count = 0;
  let sinceMs = null;
  for (let index = placed.length - 1; index >= 0; index -= 1) {
    if (!placed[index].match) break;
    count += 1;
    sinceMs = placed[index].at;
  }
  return { count, sinceMs };
}

/**
 * Is the deferral in hand the one that CROSSES the bound? Pure arithmetic, both arms of the
 * "whichever comes first":
 *
 *   * COUNT — `count >= n`. `count` is the run length INCLUDING the deferral in hand (so `settle`
 *     passes `priorRun + 1`), which makes the Nth deferral of a run the one that fires.
 *   * TIME  — `nowMs - sinceMs >= ms`, `sinceMs` being the run's oldest row.
 *
 * A non-positive bound disables that arm (the counter is a safety net, never a tripwire at 0), and a
 * value that is not a number answers `false` — the conservative direction for a caller that would
 * otherwise escalate on a malformed row. A `sinceMs` of `null` (the empty run `deferralRunLength`
 * reports) has no age at all, so the TIME arm cannot fire on it: an absent run is never "infinitely
 * old" (`Number(null)` is 0, which would make every empty run look 1 800 000 ms old).
 *
 * @param {{count?: number, sinceMs?: number|null}} state
 * @param {{n?: number, ms?: number}} bounds
 * @param {number} nowMs
 * @returns {boolean}
 */
function deferralBoundCrossed({ count, sinceMs } = {}, { n, ms } = {}, nowMs) {
  const run = Number(count);
  const bound = Number(n);
  const since = sinceMs === null || sinceMs === undefined ? NaN : Number(sinceMs);
  const age = Number(nowMs) - since;
  const limit = Number(ms);
  return (Number.isFinite(run) && bound > 0 && run >= bound)
    || (Number.isFinite(age) && limit > 0 && age >= limit);
}

/**
 * The WHOLE deferral assessment for one `settle` outcome — the run length, the run's age, and
 * whether THIS outcome is the one that crosses the bound. PURE: this target's rows, this red's identity
 * set, a clock and the two switches in; one object out. `settle` supplies the inputs and dispatches on
 * `deferring`; all of the reasoning lives here, which is also why it is one function rather than five
 * lines scattered through the dispatcher.
 *
 * That is why this is a SEPARATE predicate and not a widening of the hold bound above
 * (`unresolvedRunLength`/`holdBoundCrossed`): that bound counts "no verdict about main", and a milestone
 * deferral IS a verdict — its `single_member` reason RESETS that counter — which is exactly how the
 * red stayed unbounded for 4 h 10 min. This bound counts the DEFERRALS themselves,
 * per (target, identity set), over THIS target's own durable `never_block` rows: never a new state file,
 * so a fresh process bounds a run it did not start and two targets never share one counter.
 *
 * `deferrals` counts the deferral IN HAND (the prior run + this one), which is what makes the "at most
 * N deferrals" read as "the Nth deferral is the one that defers no longer". `deferralSinceMs` is the
 * run's OLDEST row, so `deferralMs` is the run's age at this outcome — the TIME arm's input.
 *
 * ANTI-GOAL: this does NOT consult or widen `UNRESOLVED_REASONS`. Its meaning is "no
 * verdict about main"; a deferral is a verdict. Widening it would corrupt the hold bound's own counter.
 *
 * `milestoneHold === false` (any ordinary tip red) short-circuits to an empty run and `deferring: false`,
 * so a non-milestone call is unaffected. `bounds.enabled === false` (`LAND_MILESTONE_DEFER=0`) reports
 * the decision and never escalates — today's behaviour, restored. `deferring` is the caller's whole
 * dispatch: a run deferring no further behaves EXACTLY like a tip run, i.e. `settle` calls
 * `executeDecision`, so the row carries the resolved action (`quarantine`, `revert`, …) and the run
 * counts against the rolling caps like any other action on main.
 *
 * @param {{rows?: object[], target?: string, identities?: string[], nowMs?: number, milestoneHold?: boolean,
 *          bounds?: {n?: number, ms?: number, enabled?: boolean}}} [input]
 * @returns {{identityKeys: string[], deferrals: number, deferralSinceMs: number, deferralMs: number,
 *           escalate: boolean, deferring: boolean}}
 */
function deferralAssessment({
  rows, target = undefined, identities = [], nowMs, milestoneHold = false, bounds = {},
} = {}) {
  // Sorted and de-duplicated, so two decisions that named the same identities match whatever order the
  // log named them in, and a set of a different SIZE (or different members) never collides with it.
  const identityKeys = [...new Set((Array.isArray(identities) ? identities : []).map((value) => String(value)))].sort();
  const now = Number(nowMs);
  const prior = milestoneHold
    ? deferralRunLength(rows, { target, identities: identityKeys, now })
    : { count: 0, sinceMs: null };
  const deferrals = prior.count + 1;
  const deferralSinceMs = Number.isFinite(prior.sinceMs) ? prior.sinceMs : now;
  // Never `NaN` on the row, even if a caller forgot the clock: an unmeasurable age reports 0.
  const deferralMs = Number.isFinite(now) && Number.isFinite(deferralSinceMs) ? Math.max(0, now - deferralSinceMs) : 0;
  const n = bounds && bounds.n !== undefined ? bounds.n : DEFERRAL_BOUND_DEFAULT;
  const ms = bounds && bounds.ms !== undefined ? bounds.ms : DEFERRAL_BOUND_MS_DEFAULT;
  const enabled = !bounds || bounds.enabled !== false;
  const escalate = Boolean(milestoneHold) && enabled
    && deferralBoundCrossed({ count: deferrals, sinceMs: deferralSinceMs }, { n, ms }, now);
  return {
    identityKeys,
    deferrals,
    deferralSinceMs,
    deferralMs,
    escalate,
    deferring: Boolean(milestoneHold) && !escalate,
  };
}

const ACTION_SET = new Set(AUTOMATIC_ACTIONS);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ON in source, off only when the operator says so (`LAND_NEVER_BLOCK=0` restores today's
// `settleCulprit` byte for byte). Read per call, never at load, so a long-lived runner and a test
// each see the environment their process was started with.
function neverBlockEnabled() {
  return boolFlag('LAND_NEVER_BLOCK', true);
}

// A finite positive integer, or the default. `'15.5'`, `''`, `'0'`, `'-2'`, `'abc'` and an unset name
// all fall back — the caps are a safety net, so a value the parser cannot read as a positive count is
// never allowed to disable them.
function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// The caps, `CODE_RED_DEFAULTS` overridden by `LAND_CODE_RED_PER_{VERIFY,HOUR,DAY}`.
function codeRedCaps(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  return {
    perVerify: positiveInt(source.LAND_CODE_RED_PER_VERIFY, CODE_RED_DEFAULTS.perVerify),
    perHour: positiveInt(source.LAND_CODE_RED_PER_HOUR, CODE_RED_DEFAULTS.perHour),
    perDay: positiveInt(source.LAND_CODE_RED_PER_DAY, CODE_RED_DEFAULTS.perDay),
  };
}

/**
 * How many AUTOMATIC actions this target took inside the rolling windows, read off the
 * `never_block` metrics rows. Pure: the caller supplies the rows and the clock. A row is counted only
 * when it is a `never_block` row whose `action` is one of `AUTOMATIC_ACTIONS` and whose `at` parses to a
 * time not in the future and no older than the window.
 *
 * A row marked `deferred: true` (a red recorded at a NON-TIP verifier milestone, where the
 * resolver commits to an action but takes no side effect on main — see `never-block-settle.js`) is NOT
 * counted. The budget bounds the actions that CHANGE MAIN, and a deferral changes nothing; counting it
 * would let a historical milestone red push a later, real red over the cap and into a spurious
 * `code_red`. The same rule `code_red` itself already follows (a code red makes no automatic change, so
 * it is not in `AUTOMATIC_ACTIONS`).
 *
 * incident (stale-tip duplicate quarantines, a fix request): a row whose
 * `reason` is `revert_ahead` is NOT counted either. It records that an ALREADY-QUEUED revert handles the
 * red (`never-block-settle.js`) — no new automatic action was taken, so it must not eat the rolling caps.
 *
 * @param {Array<{event?: string, action?: string, at?: string, deferred?: boolean, reason?: string}>} rows
 * @param {number} nowMs
 * @returns {{lastHour: number, lastDay: number}}
 */
function countActions(rows, nowMs) {
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return { lastHour: 0, lastDay: 0 };
  let lastHour = 0;
  let lastDay = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    // incident: `revert_ahead` (an already-queued revert handles the red) took no automatic
    // action, so it is excluded exactly like a `deferred` row (see the doc above).
    if (!row || row.event !== 'never_block' || row.deferred === true
      || row.reason === REVERT_AHEAD_REASON || !ACTION_SET.has(row.action)) continue;
    const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (!Number.isFinite(at)) continue;
    const age = now - at;
    if (age < 0) continue; // a row dated in the future is not inside a rolling window
    if (age <= DAY_MS) lastDay += 1;
    if (age <= HOUR_MS) lastHour += 1;
  }
  return { lastHour, lastDay };
}

// ── The run_unresolved rate, as a first-class metric ───────────────────────────────────────
// "`run_unresolved` is the
// request-level reason for 13 of 39 fix-requests — the resolver could not name a unit. Report the
// unresolved rate as a first-class metric and drive it down; do not widen the resolver's tolerance
// silently."
//
// So this is a DERIVATION over the durable `never_block` rows, never a second store: the same rows
// `countActions` folds, read for the ONE reason that means "no unit was named". Pure — rows and a clock
// in, one object out — and reported by `never-block-status.js#summarize` beside the rolling caps. The
// rate is over the rows inside the window; `total === 0` answers a rate of 0 rather than `NaN` (the
// "nothing is not a rate" rule the rest of this module follows).
const UNRESOLVED_RATE_REASON = 'run_unresolved';

function unresolvedRate(rows, nowMs, { windowMs = DAY_MS } = {}) {
  const now = Number(nowMs);
  const window = positiveInt(windowMs, DAY_MS);
  let total = 0;
  let unresolved = 0;
  if (Number.isFinite(now)) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.event !== 'never_block') continue;
      const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
      if (!Number.isFinite(at)) continue;
      const age = now - at;
      if (age < 0 || age > window) continue;
      total += 1;
      if (row.reason === UNRESOLVED_RATE_REASON) unresolved += 1;
    }
  }
  return { total, unresolved, rate: total === 0 ? 0 : unresolved / total };
}

// The member id a member record is addressed by: its queue job id when it has one, else the
// `commit-<sha12>` placeholder `merge-first.js#landedMembers` mints for a commit no record owns.
function memberIdOf(member) {
  if (!member) return null;
  return member.id || member.jobId || null;
}

// The one member that touched every path of every unit — `null` unless every unit names at
// least one path, each path has exactly one toucher in V..tip, and it is the SAME member throughout
// ("units with no paths do not qualify").
function oneToucherMember(units, pathTouchers) {
  if (!units.length) return null;
  let same = null;
  for (const unit of units) {
    const paths = Array.isArray(unit.paths) ? unit.paths : [];
    if (!paths.length) return null;
    for (const path of paths) {
      const touchers = pathTouchers.get(path);
      if (!touchers || touchers.size !== 1) return null;
      const [id] = touchers;
      if (same === null) same = id;
      else if (same !== id) return null;
    }
  }
  return same;
}

// The LOAD-ATTRIBUTION exclusion, inside step 2. A `loadAttributed` unit is a ceiling kill or a starved
// run — HOST LOAD (`failure-identity.js`'s `CEILING_KILL_RE`/`STARVED_ROW_RE`), never evidence
// that a landed commit is wrong. So it may support a fast revert only when the candidate member actually
// touched one of its paths; an untouched `loadAttributed` unit withholds step 2 and lets the decision
// fall to the later steps (for a case-less test kill that is step 4's quarantine `(file)` entry).
// Every non-loadAttributed unit passes.
function loadAttributedBacks(units, pathTouchers, memberId) {
  for (const unit of units) {
    if (!unit.loadAttributed) continue;
    const paths = Array.isArray(unit.paths) ? unit.paths : [];
    if (!paths.some((path) => (pathTouchers.get(path) || new Set()).has(memberId))) return false;
  }
  return true;
}

// --- A QUARANTINE/LEDGER-ONLY commit is never the revert culprit --------------------------
//
// incident (verify-main-0000): the one commit in the window touched ONLY
// the destination quarantine ledger, yet step 2's fast revert (a one-member range, or one
// toucher for every named path) reverted it — undoing a reviewed ledger write and fixing no test. A
// commit that changes NOTHING but isolated-ledger files cannot be the CODE offender: reverting it
// removes a quarantine/ratchet record and leaves main red, so such a red is main's debt and falls
// through to the quarantine branch below instead.
//
// The path shapes are the isolation set `tools/check-isolated-commit.js#isSensitive` enforces
// (any `quarantine.json`, the root `.private-data-baseline.json`, `lint/*baseline*.json` ratchets, the
// declaration/pins/ceiling ratchet files, checked-in goldens). They are MIRRORED here rather than
// required: this module ships in the packed create-memda payload, whose runtime-closure policy does not
// carry `tools/check-isolated-commit.js`, so a relative `require` of it would be refused at publish.
const QUARANTINE_LEDGER_RE = /(^|\/)quarantine\.json$/;
const LEDGER_ONLY_EXACT = new Set([
  '.private-data-baseline.json',
  'tests/dynamic-requires.json',
  'lint/file-size.config.json',
]);
const RATCHET_JSON_RE = /^(source-pins|file-size\.config)\.json$/;
// The checked-in goldens (tools/regen-golden.sh's TARGETS, `check-isolated-commit.js#GOLDEN_FILES`): a
// commit whose only change is a regenerated golden is a ledger edit too, never a code offender.
const GOLDEN_JSON_RE = /\/lint\/(?:[a-z0-9-]+-golden\.json|oversight-metrics\.json)$/;

/**
 * Is `file` an isolated ledger/ratchet/golden path? Pure; accepts a repo-relative path. ANY
 * `quarantine.json` matches (tools and the OSS destination's quarantine directory alike).
 * @param {string} file
 * @returns {boolean}
 */
function isLedgerPath(file) {
  const path = String(file === undefined || file === null ? '' : file).replace(/\\/g, '/');
  if (!path) return false;
  if (QUARANTINE_LEDGER_RE.test(path)) return true;
  if (LEDGER_ONLY_EXACT.has(path)) return true;
  const parts = path.split('/');
  const name = parts[parts.length - 1];
  if (parts.slice(0, -1).includes('lint')) {
    if (name.includes('baseline') && name.endsWith('.json')) return true;
    if (RATCHET_JSON_RE.test(name)) return true;
  }
  return GOLDEN_JSON_RE.test(path);
}

// The paths a member's commits touched in V..tip: `pathTouchers` maps a path to the set of members that
// touched it (`never-block-settle.js#pathTouchersFromLog`), so inverting it yields that member's own
// changed-path set. EMPTY is NOT "ledger-only" — see `ledgerOnlyCulprit`.
function memberTouchedPaths(memberId, pathTouchers) {
  const paths = [];
  for (const [path, ids] of pathTouchers) {
    if (ids && ids.has(memberId)) paths.push(path);
  }
  return paths;
}

// True ONLY on POSITIVE evidence: the candidate has at least one recorded path in V..tip and EVERY one
// is a ledger file. An empty path set (no toucher evidence) is never read as ledger-only, so a red
// the caller could not attribute keeps today's fast revert.
function ledgerOnlyCulprit(memberId, pathTouchers) {
  const paths = memberTouchedPaths(memberId, pathTouchers);
  return paths.length > 0 && paths.every((path) => isLedgerPath(path));
}

// --- A WIDE-SELECTION relay is never evidence against a commit -----------------------------
//
// incident: main carried a root `package.json` /
// `package-lock.json` change (it added `acorn-walk`). The flip marked 1789 oss-routed test files
// "changed", so the `export-layout` phase narrowed its set to the first 50 in SORT order
// (`failure-attribution.js#EXPORT_LAYOUT_NARROWED`) and ran them. One sampled file,
// `packages/ctm/tests-e2e/managed-browser-continuation-e2e.test.js`, failed in the export layout
// only (`Cannot find module …/better-sqlite3`) — a PRE-EXISTING export-only red the phase had simply
// never run before, unrelated to the dependency bump. Triage reruns the file on base in the NORMAL
// layout, where an export-only failure PASSES, so it read as NEW; and step 2's single-member branch hands
// the one commit in the range the verdict REGARDLESS of paths, so `decide` reverted the innocent commit
// while main stayed red.
//
// A relay unit the phase marked `wideSelection` was chosen by PATH, never because the commit touched it,
// so a candidate that did not touch ANY such path has NO evidence against it: the guard withholds the
// fast revert and the red falls to step 4's quarantine. It fires ONLY on positive non-touch, reads EVERY
// unit (one ordinary unit — a real test failure — keeps the fast revert), and mirrors `ledgerOnlyCulprit`'s
// conservative direction: absence of a toucher is never read as "untouched".
function wideSelectionUntouched(memberId, units, pathTouchers) {
  if (!memberId || !units.length) return false;
  let touched = false;
  for (const unit of units) {
    if (unit.wideSelection !== true) return false;
    for (const path of Array.isArray(unit.paths) ? unit.paths : []) {
      if ((pathTouchers.get(path) || new Set()).has(memberId)) touched = true;
    }
  }
  return !touched;
}

// Step 2's FAST-REVERT target — the ONE member git names as the offender, or `null` when no
// revert is justified. Extracted from `decide` so the four withhold rules below read as one thing (and so
// the function-size ratchet on `decide` is untouched): the candidate is the sole commit in V..tip
// (`single`) or the one toucher of every named path (`one_toucher`), and NONE of the four forbids it —
//
//   * `ledgerOnlyCulprit` — a commit that changed only ledger files is never the code offender;
//   * `wideSelectionUntouched` — a NARROWED export-layout relay in a file the commit did not touch is
//     sampling noise, not evidence;
//   * `loadAttributedBacks` — a `loadAttributed` (ceiling-kill/starved) unit the candidate did not touch
//     is HOST LOAD, not evidence against the commit.
function fastRevertTarget(units, pathTouchers, members) {
  const single = members.length === 1 ? memberIdOf(members[0]) : null;
  const fast = single || oneToucherMember(units, pathTouchers);
  if (!fast) return null;
  if (!loadAttributedBacks(units, pathTouchers, fast)) return null;
  if (ledgerOnlyCulprit(fast, pathTouchers)) return null;
  if (wideSelectionUntouched(fast, units, pathTouchers)) return null;
  return { fast, single };
}

// Every toucher of every path a unit names, in first-seen order (the `main_red` member list).
function allTouchers(units, pathTouchers) {
  const ids = [];
  for (const unit of units) {
    for (const path of Array.isArray(unit.paths) ? unit.paths : []) {
      for (const id of pathTouchers.get(path) || []) {
        if (!ids.includes(id)) ids.push(id);
      }
    }
  }
  return ids;
}

// ── The lint phases, and the identity-key reader the entry builder needs ────────────────────
//
// The lint phases a whole-phase entry may name — the SAME set as tools/test-gate.sh#is_lint_phase
// and tools/phase-quarantine.js#isLintPhaseName: a name ending in `-lint`, plus `privacy`. The gate's
// obligation registry (`*-lint|release-contracts|privacy`, test-gate.sh) also lists `release-contracts`,
// but that phase RUNS TEST FILES (the release-contracts adapter), so a `(phase)` entry for it would excuse
// every one of them: it is deliberately not a lint phase here. A phase named here (or ending in `-lint`) is a LINT phase: an
// unattributable identity of one becomes a whole-phase `phase:<name>` ledger entry. A TEST phase
// (`ctm-selected`, `memda-unit`, `create-memda-unit`, …) is NEVER one — a failing test phase is covered
// by its own test identities, and quarantining the phase would excuse every test in it.
const LINT_PHASES = Object.freeze(['privacy']);

function isLintPhase(phase) {
  const name = String(phase === undefined || phase === null ? '' : phase);
  return name.endsWith('-lint') || LINT_PHASES.includes(name);
}

// An identity key is `<kind>\0<phase>\0<key>` (`failure-identity.js#identityKey`), parsed INLINE rather
// than required: this module is the PURE core (no fs, no git, no clock) and `failure-identity.js` pulls
// in `./train`. A key this build did not mint returns null (the identity set is never guessed at).
function parseIdentityKey(key) {
  const parts = String(key === undefined || key === null ? '' : key).split('\u0000');
  if (parts.length !== 3) return null;
  return { kind: parts[0], phase: parts[1], key: parts[2] };
}

/**
 * (Design rule: quarantine the failing tests so other merges get in ASAP, keeping main
 * green) — THE QUARANTINE SET, decided ONE UNIT AT A TIME.
 *
 * This is per-unit now, with the LAST veto removed. The predicate this replaces required
 * `(pathTouchers.get(u.file) || new Set()).size === 0` — "nobody in V..tip touched the file" (keyed by the
 * unit's `file`; every reader HERE keys by the unit's `paths` — `allTouchers`, `oneToucherMember`,
 * `loadAttributedBacks`, and `multiToucherMembers` — since a producer may spell `file`
 * differently from `paths`). A file the range DID touch was therefore handed to a fix session and NEVER
 * quarantined, which is how the `test_multi_toucher` red
 * (`packages/installer/tests/public-runtime-win32-owner.test.js`, two members) sat red for hours while the queue
 * reported a refusal. Step 2's fast revert still runs FIRST —
 * when the offender IS known fast (one member, or one toucher for every path) the red is reverted and
 * nothing here is reached — so by the time this function is consulted no revert was possible and the red
 * is main's debt whatever touched the file.
 *
 *   * `kind === 'test'` — a test identity with a `file` becomes a ledger entry, touched or not.
 *   * `kind === 'lint'` — a lint identity becomes a WHOLE-PHASE entry (`phase:<phase>` /
 *     `<cmd>`), never a per-file one. A `static` unit is NOT quarantinable here (the red stays
 *     fix_forward — the static/lint exemption, still unchanged for `static`).
 *   * `kind === 'phase-step'` — a TEST phase whose own bytes named the STEP that failed (see
 *     `failure-attribution.js#phaseStepUnit`) becomes a PER-STEP entry (`phase:<phase>` / `<step>`),
 *     never a whole-phase `(phase)` one — a test phase is never excused wholesale. Like a `lint`
 *     unit it is never per-file; unlike `static` it IS quarantinable.
 *
 * @returns {object[]} the test units that may go to the ledger, in input order
 */
function quarantinableUnitsOf(units) {
  return units.filter((unit) => unit.kind === 'test' && Boolean(unit.file));
}

// The two path shapes a ledger field may NEVER carry.
// The ledger is EXPORTED, and `tools/quarantine-lib.js#residueReason` refuses the WHOLE write on a home
// path — so ONE bad unit used to sink a whole batch. These are the SAME two shapes
// `auto-quarantine.js#sanitizeHint` strips from an evidence line; the sources are exported from HERE so
// the rule is spelled exactly once (the pure core owns the rule; the evidence sanitizer reuses it).
const HOME_PATH_RE = /(?:\/Users\/|\/home\/)[^\s'"]*/;
const ABSOLUTE_PATH_RE = /(^|[\s('"[=:])\/[^\s'"]*/;

// Does `value` quote a path? `.test` on a NON-global regex never advances `lastIndex`, so this is safe
// to call repeatedly.
function hasPathResidue(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return HOME_PATH_RE.test(text) || ABSOLUTE_PATH_RE.test(text);
}

// The runner's own EXIT-HANG DIAGNOSTIC fragments — facts ABOUT the runner
// (`tools/test-runner-adapter/parts/01-load-cache.js#exitHangDetail`: `EXIT-HANG …`, `TIER TIMEOUT …`,
// `diagnostic report(s): …`) and the suite's own release outcome
// (`tools/test-process-launcher.js`: `suite requested-release cleanup unverified`). None is ever a test name.
const RUNNER_DIAGNOSTIC_RE = /EXIT-HANG|TIER TIMEOUT|cleanup unverified|diagnostic report\(s\):/;

// Is this `cases[]` entry a real test TITLE? `failure-attribution.js#caseTitles` splits a test
// identity's REASON on `;`, and an EXIT-HANG identity's reason is the runner's diagnostic detail, so its
// fragments arrive here as if they were titles. Writing one as a ledger `test` refuses the entire write
// (the validation above), which is how ONE exit-hang unit cost a batch its other nine rows. A fragment
// that quotes a path, or that is one of the runner's own exit-hang fragments, is therefore NOT a title:
// the unit collapses to the whole-file sentinel `(file)` — the name the runner matches for a whole-file
// red (`tools/test-runner-adapter/parts/02-read-delegated.js` reads BOTH `(exit-hang)` and `(file)` per
// file, so `(file)` is honoured for an exit-hang too, and this unit carries no exit-hang marker to prefer
// the narrower spelling). A title with no path and no runner marker passes through byte-identical.
// Only a HOME path is refused here (the shape the ledger validator refuses): a real title may quote a
// route such as `GET /api/auth/identity`, which is not a filesystem path and must stay a title.
//
// (hub-bridge red): a runner MESSAGE is not a title either. The flaky-recurrence responder
// (`tools/flaky-ledger-lib.js#checkRecurrence`) prints `[flaky-recurrence] <file>::<title> has recurred …`
// into the runner row, and before `failure-attribution.js#caseTitles` learned to unwrap it that whole
// line arrived here as a `cases[]` entry and was written to the ledger as a `test`
// `tools/quarantine-lib.js#findQuarantineEntry` can never match. The two shapes below are exactly the ones
// the ledger schema now refuses (`tools/quarantine-lib.js#validateQuarantine`): a runner-tagged
// `[…]`-opening string, and the producer's `has recurred` wording. A case (or the whole unit) carrying
// one collapses to the whole-file `(file)` sentinel, which the runner honours per file — so the red is
// still held rather than renamed after the message.
const RUNNER_MESSAGE_TITLE_RE = /^\s*\[|\bhas recurred\b/;
function isCaseTitle(title) {
  return typeof title === 'string' && title !== '' && !HOME_PATH_RE.test(title)
    && !RUNNER_DIAGNOSTIC_RE.test(title) && !RUNNER_MESSAGE_TITLE_RE.test(title);
}

/**
 * The LEDGER ENTRIES one red produces, per unit: the test entries (file + case title,
 * falling back to the whole-file `(file)` sentinel) plus the lint/phase entries (`phase:<phase>`).
 *
 * A test entry whose file a member DID touch carries that fact in its `evidenceHint` ("touched by
 * <ids> in V..tip"), so the ledger — and the fix request quoting it — names whose change to look at
 * rather than hiding it. A `lint` unit becomes `{file: 'phase:<phase>', test: <cmd>}`; an
 * unattributable `phase` identity of a LINT phase becomes `{file: 'phase:<phase>', test: '(phase)'}`.
 *
 * One more entry-bearing unit: a `phase-step` unit becomes `{file: 'phase:<phase>',
 * test: <step>}` — a PER-STEP root-ledger row for a TEST phase whose own bytes named the tail step that
 * failed. It uses exactly the lint-phase convention (the same `{file, test, evidenceHint}` shape, which
 * `auto-quarantine.js#entriesFor` turns into `{file, test, evidence, owner, created, expires, note}`),
 * and is NEVER the `(phase)` sentinel: a test phase stays un-quarantinable wholesale.
 *
 * @param {{testUnits?: object[], lintUnits?: object[], phaseStepUnits?: object[], unattributable?: string[], pathTouchers?: Map}} input
 * @returns {{entries: object[], held: object[], consumed: Set<string>}} `held` is the units the entries
 *   came from; `consumed` is the unattributable identity keys that became a `(phase)` entry, so the
 *   caller's `forward` half never lists the same identity twice.
 */
function quarantineEntriesOf({
  testUnits = [], lintUnits = [], phaseStepUnits = [], unattributable = [], pathTouchers = new Map(),
} = {}) {
  const entries = [];
  const held = [];
  const consumed = new Set();
  for (const unit of testUnits) {
    const ids = [...(pathTouchers.get(unit.file) || new Set())];
    const touched = ids.length ? `touched by ${ids.join(', ')} in V..tip` : null;
    const hint = [unit.reason || null, touched].filter(Boolean).join('; ') || null;
    // A unit whose cases are ALL real titles keeps them byte-identical. If ANY case is runner
    // diagnostic text (an exit-hang, an unverified cleanup), that failure has no title to match, so the
    // unit collapses to the whole-file sentinel; quarantining only the real titles would leave the
    // diagnostic red failing and main red.
    const cases = Array.isArray(unit.cases) ? unit.cases : [];
    const titles = cases.length && cases.every((title) => isCaseTitle(title)) ? cases : ['(file)'];
    for (const title of titles) entries.push({ file: unit.file, test: title, evidenceHint: hint });
    held.push(unit);
  }
  for (const unit of lintUnits) {
    const parsed = parseIdentityKey(unit.identityKey);
    const phase = unit.phase || (parsed && parsed.phase) || '';
    entries.push({ file: `phase:${phase}`, test: (parsed && parsed.key) || unit.identityKey, evidenceHint: unit.reason || null });
    held.push(unit);
  }
  // A TEST phase that named the tail STEP which failed (`phase-step`, never the whole phase). The
  // step is the row's `test`; the phase identity key is the fallback spelling when a producer omitted
  // `step` (a step unit is only ever minted WITH a step, so this is defensive, never load-bearing).
  for (const unit of phaseStepUnits) {
    const parsed = parseIdentityKey(unit.identityKey);
    const phase = unit.phase || (parsed && parsed.phase) || '';
    const step = unit.step || (parsed && parsed.key) || '';
    entries.push({ file: `phase:${phase}`, test: step, evidenceHint: unit.reason || null });
    held.push(unit);
  }
  for (const key of Array.isArray(unattributable) ? unattributable : []) {
    const parsed = parseIdentityKey(key);
    if (parsed && parsed.kind === 'phase' && isLintPhase(parsed.phase)) {
      entries.push({ file: `phase:${parsed.phase}`, test: '(phase)', evidenceHint: null });
      consumed.add(key);
    }
  }
  return { entries, held, consumed };
}

/**
 * The pieces step 3a needs, extracted from `decide` so the decision procedure reads as its
 * steps and the QUARANTINE SET is one function: the red's `test` and `lint` units, and the ledger plan
 * built from them (the `test` entries, the whole-phase `lint`/`phase` entries, and the unattributable
 * identities a lint phase consumed). `testUnits` is returned because step 6 reads it again.
 *
 * @param {object[]} units
 * @param {string[]} unattributable
 * @param {Map<string, Set<string>>} pathTouchers
 * @returns {{testUnits: object[], lintUnits: object[], phaseStepUnits: object[], plan: {entries: object[], held: object[], consumed: Set<string>}}}
 */
function quarantineSetOf(units, unattributable, pathTouchers) {
  const testUnits = units.filter((unit) => unit.kind === 'test');
  const lintUnits = units.filter((unit) => unit.kind === 'lint');
  // A `phase-step` unit is entry-bearing too (a per-step root-ledger row), so it is passed beside
  // the lint units — it is NOT a test unit, and it must never reach `quarantinableUnitsOf` (which is
  // keyed on a test unit's `file`).
  const phaseStepUnits = units.filter((unit) => unit.kind === 'phase-step');
  const plan = quarantineEntriesOf({
    testUnits: quarantinableUnitsOf(testUnits), lintUnits, phaseStepUnits, unattributable, pathTouchers,
  });
  return { testUnits, lintUnits, phaseStepUnits, plan };
}

/**
 * The members who touched a MULTI-toucher test unit: two or more touchers on ANY of the
 * unit's `paths` is not one commit, so a revert cannot fast-forward and every toucher is named. Empty
 * when no test unit names such a path. Shared by step 6 (`decide`) and `forwardPlan` so the rule is
 * written once.
 *
 * Keyed by the unit's `paths`, exactly like every other reader of `pathTouchers`
 * (`allTouchers` / `oneToucherMember` / `loadAttributedBacks`) — never by `unit.file`. `pathTouchers` is
 * `Map<path, Set<memberId>>` built from the landed range's git log
 * (`never-block-settle.js#pathTouchersFromLog`), keyed by the landed paths; a producer may spell a unit's
 * `file` differently from its `paths` entry (a project-relative `file` against a repo-relative `paths`,
 * say), so keying by `file` found no touchers and the red fell through to `main_red`.
 */
function multiToucherMembers(units, pathTouchers) {
  const multi = units.filter((unit) => unit.kind === 'test'
    && (Array.isArray(unit.paths) ? unit.paths : []).some((path) => (pathTouchers.get(path) || new Set()).size >= 2));
  return allTouchers(multi, pathTouchers);
}

/**
 * The OTHER HALF of a red that has a quarantinable unit: everything that could NOT go to the
 * ledger, named rather than dropped. The reason and the member list are the ones steps 5/6 name for the
 * same units, so a reader never has to re-derive the classification (a test file with two touchers is
 * `test_multi_toucher`; everything else — a file-less or lint/static unit, an unattributable identity —
 * is `main_red`).
 *
 * `null` when the red was fully quarantinable: claiming a second half with no units on it would read as
 * a fixer for work nobody has to do.
 */
function forwardPlan(units, unattributable, quarantinable, pathTouchers) {
  const held = new Set(quarantinable);
  const forward = units.filter((unit) => !held.has(unit));
  const keys = Array.isArray(unattributable) ? unattributable.slice() : [];
  if (!forward.length && !keys.length) return null;
  const members = multiToucherMembers(forward, pathTouchers);
  if (members.length) return { reason: 'test_multi_toucher', units: forward, unattributable: keys, members };
  return { reason: 'main_red', units: forward, unattributable: keys, members: allTouchers(forward, pathTouchers) };
}

/**
 * The decision procedure, in order, as one pure function.
 *
 * @param {{units?: object[], unattributable?: string[], skipped?: string|null, sawGatePhase?: boolean,
 *          actionInFlight?: boolean,
 *          members?: Array<{id?: string, jobId?: string|null, tip?: string}>,
 *          pathTouchers?: Map<string, Set<string>>, regenerateOwner?: (path: string) => object|null,
 *          counts?: {lastHour?: number, lastDay?: number}, caps?: {perVerify?: number, perHour?: number, perDay?: number}}} input
 *   `sawGatePhase` — whether the log carried at least one `[test-gate] >>> <phase>` header
 *   (`failure-identity.js#identitiesFromLog`); absent is read as "no phase seen" (step 0).
 *   `actionInFlight` — true while an automatic action (a fixer, a quarantine or a revert job) is
 *   already running or scheduled. DEFAULT FALSE, and the ONLY thing that permits a `hold`: with it
 *   false a step-0 run commits to `fix_forward` instead of holding.
 *   `debt` — true on `merge-first.js`'s FAIL-advance path, where validated has already moved
 *   past the red. Forbids `revert` (no offender is in V..tip) and every `code_red` return (the red is
 *   quarantined, never escalated to a human). DEFAULT FALSE.
 * @returns {{action: 'hold'|'revert'|'regenerate'|'quarantine'|'fix_forward'|'code_red', reason: string,
 *            units: object[], culpritMemberId?: string, members?: string[], entries?: object[],
 *            forward?: {reason: string, units: object[], unattributable: string[], members: string[]}|null,
 *            regenerate?: object[]}}
 *   `forward` — on a `quarantine` decision, the SECOND HALF of the same red: every unit
 *   that could not go to the ledger and every unattributable identity, with the reason and the member
 *   list steps 6/7 would have named for them. `null` when nothing was left over. One red therefore
 *   carries a quarantine set AND a fix-forward set, instead of the single all-or-nothing action the
 *   earlier return could express.
 */
function decide(input = {}) {
  const units = Array.isArray(input.units) ? input.units : [];
  const unattributable = Array.isArray(input.unattributable) ? input.unattributable : [];
  const skipped = input.skipped || null;
  const members = Array.isArray(input.members) ? input.members : [];
  const pathTouchers = input.pathTouchers instanceof Map ? input.pathTouchers : new Map();
  const regenerateOwner = typeof input.regenerateOwner === 'function' ? input.regenerateOwner : () => null;
  const counts = { lastHour: 0, lastDay: 0, ...(input.counts || {}) };
  const caps = { ...CODE_RED_DEFAULTS, ...(input.caps || {}) };
  // An absent/odd value reads as "nothing is in flight" — the CONSERVATIVE direction, because
  // false is what forbids a hold. Only the literal `true` permits one.
  const actionInFlight = input.actionInFlight === true;
  // The DEBT mode — `merge-first.js`'s FAIL-advance path has already moved validated past
  // the red, so no revert target exists in V..tip and nothing may escalate to a human. Only the literal
  // `true` sets it.
  const debt = input.debt === true;

  // 0. The gate never reached a phase verdict at all: the log names no identity and saw no
  //    phase header (verify-main-0000 exited 2 on `--plan-base … is not an ancestor of HEAD`).
  //    That is not a verdict about main, so nothing is reverted, quarantined or fix-forwarded.
  //
  //    A hold may persist ONLY while an automatic action is in flight or scheduled, so this is
  //    TWO cases, not one:
  //      * `actionInFlight === true` — a fixer/quarantine/revert job is already running or scheduled, so
  //        the hold is TRANSIENT (the in-flight action will produce a verdict). `hold` is deliberately
  //        not in AUTOMATIC_ACTIONS, so it consumes no rolling-cap budget, and the run counter below
  //        still bounds a run that never reaches a verdict.
  //      * `actionInFlight === false` — nothing is in flight and nothing will produce one, so the
  //        resolver must COMMIT. With zero identities there is nothing to quarantine (step 4 needs a
  //        test unit) and nothing to attribute to a member (step 2 needs a unit), so the committed action
  //        is `fix_forward`/`main_red` with an empty member list: main is red, no automatic action applies,
  //        and the session that fixes it forward is named on the request. It is NOT a `code_red` — a code
  //        red is main's DEBT held for a human, and that path explicitly forbids reaching for it here.
  //    Either way the caller still writes exactly ONE `never_block` metrics row.
  if (!units.length && !unattributable.length && !input.sawGatePhase) {
    if (actionInFlight) return { action: 'hold', reason: 'no_verdict', units: [] };
    return { action: 'fix_forward', reason: 'main_red', units: [], members: [] };
  }

  // 1. derived first. Every unit names at least one path and every one of those paths is owned
  //    by a `landing.regenerate[]` entry: the queue can regenerate the file itself, so it neither reverts
  //    nor opens a session.
  if (units.length && units.every((unit) => Array.isArray(unit.paths) && unit.paths.length
    && unit.paths.every((path) => regenerateOwner(path)))) {
    const seen = new Set();
    const regenerate = [];
    for (const unit of units) {
      for (const path of unit.paths) {
        const entry = regenerateOwner(path);
        if (!entry) continue;
        const key = JSON.stringify(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        regenerate.push(entry);
      }
    }
    return { action: 'regenerate', reason: 'derived', units, regenerate };
  }

  // 2. the offender is known fast, from git alone. An unattributable identity is one git
  //    cannot place at all, so a range with one is never "known fast"; with NO attributable unit at all
  //    there is no offender to know (a run that named nothing is not a verdict about a member); and a
  //    `loadAttributed` unit the candidate did not touch is HOST LOAD, not evidence against the commit
  //    (see `loadAttributedBacks`) — it withholds a revert and falls through to the later steps.
  //
  //    `debt: true` FORBIDS a revert outright. The call arrives from `merge-first.js`'s
  //    FAIL-advance path, where validated has ALREADY moved past the red — the offender is by definition
  //    not in V..tip — so there is nothing to revert to and the red is main's debt, quarantined below.
  if (!debt && units.length && !unattributable.length) {
    const target = fastRevertTarget(units, pathTouchers, members);
    if (target) {
      return { action: 'revert', reason: target.single ? 'single_member' : 'one_toucher', units, culpritMemberId: target.fast, members: [target.fast] };
    }
  }

  // ── Step 3 — the QUARANTINE SET (per unit), then the code-red guard and the three rolling
  //    caps. TWO independent changes met here; BOTH survive, and they compose because their conditions
  //    are disjoint.
  //
  // 3a. A FIX REQUEST MUST CARRY THE
  //     FILES, OR IT IS NOT A FIX REQUEST. "A `code_red` request with zero test-file units is a bug, not
  //     an escalation. Either the units are present or the queue does not open a request."
  //
  //     The measured damage: 14 code-red requests opened in the window and NOT ONE named a failing
  //     test file — every one named only phases/static — so a fixer was handed a red it could not see the
  //     shape of, and 0 of them closed proven. This guard is the seam that makes that shape unreachable:
  //     a red with no `test` unit is never a `code_red`; it degrades to a `fix_forward`/`main_red_no_units`
  //     — a DEGRADATION, never a silent success (the caller still writes its one `never_block` row, and the
  //     red stays visible), and never a wait (`fix_forward` is a session, not a hold).
  //
  //     PLACEMENT — deliberately NOT where the original sketch draws it. The sketch shows this guard AFTER the
  //     rolling-cap returns, so a units-less red that ALSO crossed a cap would still answer
  //     `code_red/<cap>`; that violates the rule. It therefore sits FIRST in step 3, ahead of EVERY `code_red`
  //     return (`run_unresolved`, `per_verify`, `per_hour`, `per_day`), so no `code_red` can leave
  //     `decide()` without a test unit while the caps below are untouched and still fire for a red that
  //     DOES name one. Steps 1 (regenerate) and 2 (revert) run above and are unaffected: the rule governs the
  //     REQUEST a `code_red` would open, never a revert or a regenerate.
  //
  //     Consequence, stated rather than hidden: every red that reaches the guards below now names a test
  //     unit, so `staticOnly` (the static/lint exemption, below) can no longer be true there. It is
  //     left in place — the exemption is now subsumed by this guard — so the diff stays an insertion.
  //
  //     NARROWS this return: the guard fires only for a red with NOTHING that can become a
  //     ledger entry — no test unit with a file, no lint/phase unit. A red whose only identity is a
  //     `lint` unit (or an unattributable identity of a LINT phase) now HAS a quarantine path
  //     (`phase:<phase>` entry) and leaves through step 4 instead of degrading here. A red with only
  //     `static` units, or a file-less test unit, still degrades to `main_red_no_units` as before.
  //
  //     It narrows once more, the same way: a red whose only identity is a `phase-step` unit (a TEST
  //     phase that named the tail STEP which failed — `failure-attribution.js#phaseStepUnit`) now HAS a
  //     per-step quarantine path (`phase:<phase>` / `<step>`) and also leaves through step 4. It is
  //     never the `(phase)` sentinel, so a test phase is still never excused wholesale.
  const { testUnits, plan } = quarantineSetOf(units, unattributable, pathTouchers);
  if (!testUnits.length && !plan.entries.length) {
    return { action: 'fix_forward', reason: 'main_red_no_units', units, members: allTouchers(units, pathTouchers) };
  }

  const staticOnly = units.length > 0 && !unattributable.length
    && units.every((unit) => unit.kind === 'static' || unit.kind === 'lint');

  // 4. a failing test nobody in V..tip touched: quarantine the failing CASES
  //    and open a fix session. A test unit is quarantinable at FILE level: a whole-file
  //    failure is named by its file alone — no case titles, no `loadAttributed` — and the entry generated
  //    below falls back to `(file)` for it. The earlier predicate required `(cases.length ||
  //    loadAttributed)`, which made exactly that shape unreachable, so an untouched whole-file failure
  //    fell through to step 6 and was never quarantined.
  //
  //    This branch sits ABOVE the code-red guard and the three rolling caps below (it sat
  //    after them). "The rolling caps keep bounding escalation; they stop bounding quarantine" — so no
  //    count, no identity-kind test and no sibling unit stands between a red verdict and a ledger entry.
  //
  //    The "nobody in V..tip touched the file" veto is GONE. Step 2's fast revert already ran
  //    above, so by here no revert was possible and the red is main's debt whatever touched it — one
  //    touched test file must not hold the whole red hostage (the `test_multi_toucher` red).
  //    The entry's evidence names the touchers instead (`quarantineEntriesOf`), and the fix request the
  //    caller writes names the same members.
  //
  //    A `lint` unit and an unattributable identity of a LINT phase are quarantinable too —
  //    as whole-phase entries, never per-file ones (the rule: quarantine the ratchet failures too).
  //
  //    A unit that cannot be quarantined and every unattributable identity ride along on `forward`
  //    instead of vetoing the rest — otherwise a red with more failing units than `triage.maxFiles`, plus
  //    an unattributable phase identity, quarantines none of them.
  if (plan.entries.length) {
    return {
      action: 'quarantine',
      reason: 'untouched',
      units,
      entries: plan.entries,
      // The members whose commits touch the quarantined files — the same touchers the entry
      // evidence names, so the fix request `executeDecision` writes can name them too (the fixer knows
      // whose change to look at). Never the whole range: only the touchers of the held units' paths.
      members: allTouchers(plan.held, pathTouchers),
      // The other half of the SAME red, named rather than dropped. `null` when nothing was left over.
      // A lint-phase identity that became a `(phase)` entry is CONSUMED, never listed here again.
      forward: forwardPlan(units, unattributable.filter((key) => !plan.consumed.has(key)), plan.held, pathTouchers),
    };
  }

  // 5. code red. `skipped` means the base rerun did not finish, and the run is unresolved
  //    unless every unit is a static/lint unit read from phase output (a privacy or doc-lint red naming
  //    its files): those need no base rerun. (Such a red once reached the fix-forward HERE; the
  //    3a guard above now takes every units-less red first, `staticOnly` included, so the exemption is
  //    subsumed — kept for the diff's shape and because it is still the honest reading of the branch.)
  //    `+ 1` on the rolling windows is THIS action, which has not been taken yet. EVERY code_red
  //    return carries a non-empty `reason` naming why neither revert nor quarantine applies —
  //    `run_unresolved` (no unit was named: the base rerun did not finish), `per_verify` / `per_hour` /
  //    `per_day` (a rolling cap). The four branches are all reachable and all tested; nothing here is
  //    dead.
  //
  //    These are reachable only when NO unit of the red is quarantinable — back-pressure the
  //    design keeps by deliberate choice (the rule is about the quarantine limit, not about removing
  //    back-pressure on reds). Reachable today only for a red whose test units have no file.
  //
  //    `debt: true` forbids `code_red` too — the debt red is quarantined below, never
  //    escalated to a human, so none of these four returns may fire on the debt path.
  if (!debt && skipped && !staticOnly) {
    return { action: 'code_red', reason: 'run_unresolved', units };
  }
  if (!debt && units.length + unattributable.length > caps.perVerify) return { action: 'code_red', reason: 'per_verify', units };
  if (!debt && counts.lastHour + 1 > caps.perHour) return { action: 'code_red', reason: 'per_hour', units };
  if (!debt && counts.lastDay + 1 > caps.perDay) return { action: 'code_red', reason: 'per_day', units };

  // 6. a test unit touched by two or more members: the offender is not one commit, so the
  //    session fixes forward and every toucher is named. The touchers are read off the unit's `paths`
  //    (`multiToucherMembers`, the same key every other toucher reader uses). This is
  //    reachable ONLY for a red whose test units have no file (`quarantinableUnitsOf` takes every
  //    file-bearing one above); the file-bearing multi-toucher case is now a quarantine whose `forward`
  //    carries the same members.
  const multi = multiToucherMembers(testUnits, pathTouchers);
  if (multi.length) return { action: 'fix_forward', reason: 'test_multi_toucher', units, members: multi };

  // 7. static, lint or unattributable with no single offender: fix forward (main red), naming
  //    every toucher of every path a named unit carries (possibly none).
  return { action: 'fix_forward', reason: 'main_red', units, members: allTouchers(units, pathTouchers) };
}

module.exports = {
  decide,
  // The ledger-entry builder, exported so the shape it produces is testable directly.
  quarantineEntriesOf,
  // The one spelling of the path-residue rule (consumed by `auto-quarantine.js#sanitizeHint`), the
  // runner-diagnostic fragments a case title may never be, and the "is this a real title?" predicate.
  HOME_PATH_RE,
  ABSOLUTE_PATH_RE,
  hasPathResidue,
  isCaseTitle,
  isLintPhase,
  LINT_PHASES,
  // The ledger-path predicate and the ledger-only-culprit guard, so
  // `auto-revert.js`/`culprit.js` refuse the same candidate from ONE rule.
  isLedgerPath,
  memberTouchedPaths,
  ledgerOnlyCulprit,
  // (incident): the wide-selection guard, so `decide`'s refusal to blame a commit for
  // a path the export-layout phase sampled (never one the commit touched) is testable from ONE rule.
  wideSelectionUntouched,
  codeRedCaps,
  countActions,
  neverBlockEnabled,
  CODE_RED_DEFAULTS,
  AUTOMATIC_ACTIONS,
  // incident: the row reason that means "an already-queued revert handles this red" — the ONE
  // spelling `never-block-settle.js` writes and `countActions` skips.
  REVERT_AHEAD_REASON,
  // The run_unresolved rate, a first-class derivation over the durable rows.
  UNRESOLVED_RATE_REASON,
  unresolvedRate,
  // The bound on the unbounded hold.
  HOLD_BOUND_DEFAULT,
  UNRESOLVED_REASONS,
  holdBoundEnabled,
  holdBoundN,
  unresolvedRunLength,
  holdBoundCrossed,
  isUnresolvedReason,
  // The bound on the milestone deferral — a PARALLEL predicate, never a widening of
  // `UNRESOLVED_REASONS`.
  DEFERRAL_BOUND_DEFAULT,
  DEFERRAL_BOUND_MS_DEFAULT,
  deferralBoundEnabled,
  deferralBoundN,
  deferralBoundMs,
  deferralRunLength,
  deferralBoundCrossed,
  deferralAssessment,
};
