'use strict';
// The box-local
// ACCOUNTING PASS — the primitive behind "no queue can miss a commit".
//
// THE DEFECT THIS REMOVES. A runner draws ONLY from `queue.json`'s `order` array
// (`lib/landing/queue-batches.js`), and four job states are either declared terminal while their
// work is unfinished (`blocked`, `parked_conflict`) or non-terminal yet deliberately absent from
// `order` (`forwarded`, `forwarding`). Nothing on a box ever asked "is every job record here
// accounted for?" — records sat unworked and invisible for days until a
// hand-run census found them. This pass asks the question, on a beat, on EVERY box.
//
// WHAT IT IS. `classifyJob` is PURE: no clock (an injected `now`), no fs, no git, no state. It is
// TOTAL over the nine canonical job states — every record lands in exactly one of four buckets — and
// a record matching none is itself reported (`UNACCOUNTED` / `unclassifiable`) rather than dropped.
// `UNACCOUNTED` additionally carries a `severity`: `structural` (unfinished work nothing will
// advance — must be zero, and it alarms) or `residual` (a dead job with no proven destination —
// reported with its age, never an alarm).
// `accountJobs` is the pass: it reads this box's store through INJECTED readers, classifies every
// record, and persists ONE per-box summary (`<root>/accounting.json`) under the queue mutex. Its
// containment probe is LAZY and MEMOIZED: only a job that reaches the containment arm is
// probed, and two jobs sharing a tip cost one probe — a beat that spawns ~1800 git processes to
// re-answer what most records already answer by their state is a beat that gets switched off.
//
// WHAT IT IS NOT. It never repairs, requeues, gates, trains, merges or pushes, and it never
// writes `queue.json`: it classifies and reports, and it is read-only over every record it reads.
// The repair arms are the mirror invariant, `landedAs` and the recovery pass.
//
// NO STATE IS ADDED, RENAMED OR REMOVED: the canonical sets come from the landing queue
// facade, never re-spelled here. The one ancestry reader is `inspectInclusion`
// (`lib/landing/execution-progress.js`) — injected, never reimplemented.

const path = require('path');
const store = require('./state');
const queue = require('./queue');
const { inspectInclusion } = require('./execution-progress');
const { isAncestor, landingError } = require('./git');

// The `counts` keys of the summary, one per bucket — the four buckets, exhaustive and
// mutually exclusive: `classifyJob` returns exactly one of them.
const COUNT_KEYS = Object.freeze({ DRAINABLE: 'drainable', HANDED_OFF: 'handedOff', CLOSED: 'closed', UNACCOUNTED: 'unaccounted' });

// The reason strings. Stable identifiers a reader (or the status line) can match on: `reason` is
// WHY this record is in this bucket, and the unaccounted reasons name the state that produced them,
// so nothing has to re-derive the state to be actionable.
//
//   DRAINABLE   in-order                      — ACTIVE, in `order`, and this box can drain it
//   HANDED_OFF  forwarded / forwarding        — the outcome lives on the integrator (reconcile)
//   CLOSED      landed                        — the state IS the answer
//               destination-pointer           — an operator retire or a proven `landedAs`
//               contained-in-target           — the tip is an ancestor of the target (probe-proven)
//   UNACCOUNTED mirror-cannot-drain           — ACTIVE on a mirror: this box cannot drain it
//               active-not-in-order           — ACTIVE but absent from `order`: nothing draws it
//               blocked-unfinished            — terminal, but the work is not finished
//               parked-conflict-unfinished    — terminal, but the work is not finished
//               canceled-no-destination       — dead with no proven destination
//               failed-no-destination         — dead with no proven destination
//               forward-failed-stranded       — a mirror's forward died permanently and its commits
//                                               never left this box (the "no queue can miss commit"
//                                               hole: a `failed/forward_failed` job whose tip is NOT
//                                               in the target is UNFINISHED work, not a dead record)
//               unclassifiable                — matches no bucket at all: itself a defect
// The UNACCOUNTED rows also carry a `severity`: `structural` for the unfinished-work reasons
// (mirror-cannot-drain, active-not-in-order, blocked-unfinished, parked-conflict-unfinished,
// forward-failed-stranded, unclassifiable) and `residual` for the two dead-with-no-destination reasons.
const REASONS = Object.freeze({
  IN_ORDER: 'in-order',
  LANDED: 'landed',
  DESTINATION_POINTER: 'destination-pointer',
  CONTAINED_IN_TARGET: 'contained-in-target',
  MIRROR_CANNOT_DRAIN: 'mirror-cannot-drain',
  ACTIVE_NOT_IN_ORDER: 'active-not-in-order',
  BLOCKED_UNFINISHED: 'blocked-unfinished',
  PARKED_UNFINISHED: 'parked-conflict-unfinished',
  CANCELED_NO_DESTINATION: 'canceled-no-destination',
  FAILED_NO_DESTINATION: 'failed-no-destination',
  FORWARD_FAILED_STRANDED: 'forward-failed-stranded',
  UNCLASSIFIABLE: 'unclassifiable',
});
// The `reason` a `failed` job carries when a MIRROR's forward died permanently (`forward.js`
// `failPendingForward`, the earlier permanent-refusal disposition, and `maybeForward`'s terminal
// catch). Spelled once, matched by name below: a job in this state has NOT reached the target — the
// commits are still only on the mirror — so it is not the ordinary dead-with-no-destination residual.
const FORWARD_FAILED_REASON = 'forward_failed';
// The per-terminal-state reason map. A terminal state the map does not know is `unclassifiable`
// (honest: the pass has no rule for it) rather than an invented one.
const UNFINISHED_REASONS = Object.freeze({
  blocked: REASONS.BLOCKED_UNFINISHED,
  parked_conflict: REASONS.PARKED_UNFINISHED,
  canceled: REASONS.CANCELED_NO_DESTINATION,
  failed: REASONS.FAILED_NO_DESTINATION,
});

// `UNACCOUNTED` carries a severity, and only ONE of the two alarms. `structural` is a
// record whose state has unfinished work that no process will advance — that set MUST be zero and it
// is what alarms (a stranded job is a bug). `residual` is a dead job (`canceled`/`failed`) with no
// proven destination — reported with its age, and it must NEVER alarm. Why the distinction exists
// (measured the same day, by this module's own census): the boxes hold hundreds of pointer-less
// canceled/failed records — hundreds on one box alone — so an alarm on
// `unaccounted > 0` would fire forever and be ignored, which is exactly how a real alarm dies.
const SEVERITIES = Object.freeze({ STRUCTURAL: 'structural', RESIDUAL: 'residual' });

// One map from reason → severity, so a NEW reason cannot be silently forgotten: the test asserts every
// reason the classifier can return is listed here. A reason missing from the map reads as `structural`
// (the safe direction — an unknown kind of unaccounted-ness alarms rather than hides).
const SEVERITY_OF_REASON = Object.freeze({
  [REASONS.MIRROR_CANNOT_DRAIN]: SEVERITIES.STRUCTURAL,
  [REASONS.ACTIVE_NOT_IN_ORDER]: SEVERITIES.STRUCTURAL,
  [REASONS.BLOCKED_UNFINISHED]: SEVERITIES.STRUCTURAL,
  [REASONS.PARKED_UNFINISHED]: SEVERITIES.STRUCTURAL,
  [REASONS.FORWARD_FAILED_STRANDED]: SEVERITIES.STRUCTURAL,
  [REASONS.UNCLASSIFIABLE]: SEVERITIES.STRUCTURAL,
  [REASONS.CANCELED_NO_DESTINATION]: SEVERITIES.RESIDUAL,
  [REASONS.FAILED_NO_DESTINATION]: SEVERITIES.RESIDUAL,
});

// The census's own age basis: "age" is the time since the NEWEST of the record's
// timestamps — the moment its current position was last recorded — falling back to `parked.at`.
// Read as ms since the epoch; `null` when the record carries no parseable instant at all.
function instantOf(job) {
  const stamps = [];
  const timestamps = job && job.timestamps;
  if (timestamps && typeof timestamps === 'object' && !Array.isArray(timestamps)) {
    for (const value of Object.values(timestamps)) {
      const ms = typeof value === 'string' ? Date.parse(value) : NaN;
      if (Number.isFinite(ms)) stamps.push(ms);
    }
  }
  const parkedAt = job && job.parked && typeof job.parked.at === 'string' ? Date.parse(job.parked.at) : NaN;
  if (Number.isFinite(parkedAt)) stamps.push(parkedAt);
  if (stamps.length === 0) return null;
  let newest = stamps[0];
  for (const ms of stamps) if (ms > newest) newest = ms;
  return newest;
}

// `firstSeenAt`: the ISO instant `ageMs` is measured from — the record's OWN newest recorded
// transition. It keeps no history (reusing `stranded-seen.json` is forbidden: it measures
// target-vs-origin COMMITS, a different axis), so this is a fact about the record, not a pass-local
// ledger. `null` when the record carries no parseable timestamp.
function firstSeenAtOf(job) {
  const ms = instantOf(job);
  return ms === null ? null : new Date(ms).toISOString();
}

// `ageMs` is computed from the injected `now` and nothing else — no `Date.now()` ever runs in this
// module's classification path, so a caller's clock is the only clock (the pass's own `now`).
function ageOf(job, now) {
  const ms = instantOf(job);
  if (ms === null || !Number.isFinite(now)) return null;
  return Math.max(0, now - ms);
}

// A recorded destination pointer on the dead record — where the work went, or a HUMAN
// decision that retired it. `retiredBy` carries the canonical retire kind (`queue.RETIRE_KINDS`:
// 'operator' | 'superseded'), and the two are NOT equivalent answers:
//   kind 'operator'   — a person withdrew the job (`land cancel <id>`). A human decided; that is a
//                       terminal answer, so the record is CLOSED.
//   kind 'superseded' — the same branch's newer job replaced this one. The census measured that of
//                       **of many superseded records only a few ever landed**, so a supersede retires the
//                       RECORD without accounting for the WORK: it stays UNACCOUNTED/residual until a
//                       proven `landedAs` exists. Treating `retiredBy` as an answer regardless of kind
//                       is precisely how stranded jobs could be counted as resolved.
// `landedAs` with a real `detectedBy` counts as before; an INCONCLUSIVE one (`detectedBy: 'unknown'`)
// deliberately does NOT — "an inconclusive prober never fabricates a landing".
const POINTER_RETIRE_KINDS = Object.freeze(['operator']);

function hasPointer(job) {
  const retiredBy = job && job.retiredBy;
  if (retiredBy && typeof retiredBy === 'object' && !Array.isArray(retiredBy)
    && typeof retiredBy.kind === 'string' && POINTER_RETIRE_KINDS.includes(retiredBy.kind)) return true;
  const landedAs = job && job.landedAs;
  return Boolean(landedAs)
    && typeof landedAs === 'object'
    && !Array.isArray(landedAs)
    && typeof landedAs.detectedBy === 'string'
    && landedAs.detectedBy !== 'unknown';
}

// Whether this box may drain a job at all. `canDrain` wins when given; otherwise it follows the role
// (the rule the whole landing subsystem already uses: only a mirror cannot drain).
function canDrain(ctx) {
  if (typeof ctx.canDrain === 'boolean') return ctx.canDrain;
  return ctx.boxRole !== 'mirror';
}

// The probe arm: is this dead job's work already IN the target? The evidence comes from the
// INJECTED reader (`inspectInclusion`, never a second ancestry reader). A missing probe, an
// absent tip/target, an inconclusive answer or a throwing probe all read as "not proven", never as a
// landing: the classifier reports what it can prove and nothing more.
function containedInTarget(job, ctx) {
  const proof = ctx && ctx.proof;
  if (!proof || typeof proof.isContained !== 'function') return false;
  const tip = job && typeof job.tip === 'string' && job.tip ? job.tip : null;
  const target = typeof ctx.targetTip === 'string' && ctx.targetTip ? ctx.targetTip : null;
  try {
    return proof.isContained(tip, target) === true;
  } catch (error) {
    return false; /* HANDLE: an inconclusive probe is not a landing — reported, never thrown out of a report verb */
  }
}

/**
 * Classify ONE job record into exactly one bucket. PURE: no I/O, no `Date.now()`, no mutation.
 *
 * @param {object} job   a landing job record
 * @param {object} ctx   { boxRole:'integrator'|'mirror', canDrain?:boolean, inOrder?:boolean,
 *                         targetTip?:string|null, proof?:{isContained:Function}, now?:number }
 *                       `canDrain` defaults from `boxRole`; `now` is required for a numeric `ageMs`
 *                       and is never read from the clock here.
 * @returns {{bucket:'DRAINABLE'|'HANDED_OFF'|'CLOSED'|'UNACCOUNTED', reason:string,
 *            severity:'structural'|'residual'|null, ageMs:number|null}}
 *          `severity` is set for `UNACCOUNTED` only (`structural` alarms, `residual` never
 *          does); `null` for the other three buckets, where the question does not apply.
 */
function classifyJob(job, ctx = {}) {
  const ageMs = ageOf(job, ctx.now);
  // Four buckets stay four buckets: severity is an ATTRIBUTE of UNACCOUNTED, not a fifth one.
  const verdict = (bucket, reason) => ({
    bucket,
    reason,
    severity: bucket === 'UNACCOUNTED' ? (SEVERITY_OF_REASON[reason] || SEVERITIES.STRUCTURAL) : null,
    ageMs,
  });
  const state = job && typeof job.state === 'string' ? job.state : null;

  // A record with no state at all matches no rule: report it, never drop it.
  if (state === null) return verdict('UNACCOUNTED', REASONS.UNCLASSIFIABLE);

  // ACTIVE (queued/in_progress) — the two states a runner draws from `order`.
  if (queue.ACTIVE_STATES.includes(state)) {
    if (ctx.inOrder === true && canDrain(ctx)) return verdict('DRAINABLE', REASONS.IN_ORDER);
    // A mirror holds a job it cannot drain (the invariant), or an ACTIVE job is missing from
    // `order` — in both cases nothing on this box will advance it.
    return verdict('UNACCOUNTED', ctx.boxRole === 'mirror' ? REASONS.MIRROR_CANNOT_DRAIN : REASONS.ACTIVE_NOT_IN_ORDER);
  }

  // HANDED_OFF — the outcome has to be re-derived from the integrator (the canonical predicate).
  if (queue.isHandedOff(job)) return verdict('HANDED_OFF', state);

  // CLOSED — the record accounts for its own work: the state is the answer, or a pointer/proof
  // says where the work went.
  if (state === 'landed') return verdict('CLOSED', REASONS.LANDED);
  if (hasPointer(job)) return verdict('CLOSED', REASONS.DESTINATION_POINTER);
  if (containedInTarget(job, ctx)) return verdict('CLOSED', REASONS.CONTAINED_IN_TARGET);

  // Terminal but unfinished (blocked/parked_conflict) or dead with no destination (canceled/failed):
  // the work is not finished and no process will act on it — the bucket this whole design exists for.
  if (queue.TERMINAL_STATES.includes(state)) {
    // A MIRROR's forward that died PERMANENTLY (`failed/forward_failed`) and did NOT reach the target
    // (the pointer/containment arms above already CLOSED it if it landed some other way) is not the
    // ordinary dead-with-no-destination residual: its commits never left this box, so the work IS
    // unfinished and nothing on any box will advance it. It is STRUCTURAL, which is what makes the
    // existing stranded-work alarm fire — the "no queue can miss commit" guarantee for a session-less
    // forward. Every OTHER `failed` job (a gate failure, a base-broken park, a conflict) is unchanged.
    if (state === 'failed' && job.reason === FORWARD_FAILED_REASON) return verdict('UNACCOUNTED', REASONS.FORWARD_FAILED_STRANDED);
    return verdict('UNACCOUNTED', UNFINISHED_REASONS[state] || REASONS.UNCLASSIFIABLE);
  }

  // Non-terminal, not handed off, not in `order`: a state this pass has no rule for.
  return verdict('UNACCOUNTED', REASONS.UNCLASSIFIABLE);
}

/**
 * The mirror invariant — the ACTIVE jobs this box cannot drain, i.e. the ones the pass must forward
 * (or alarm on). PURE over its arguments.
 *
 * An ACTIVE job is undrainable when this box is a mirror (always), or when it is missing from
 * the box's `order` — `order` is the only thing a runner draws from, so an ACTIVE job outside it is
 * advanced by nothing, on any role.
 *
 * @param {Array} jobs
 * @param {{boxRole:'integrator'|'mirror', inOrder?:string[], now?:number}} opts
 * @returns {Array<{id:string, branch:string, state:string, ageMs:number|null}>}
 */
function undrainableActive(jobs, opts = {}) {
  const boxRole = opts.boxRole === 'mirror' ? 'mirror' : 'integrator';
  const inOrder = Array.isArray(opts.inOrder) ? opts.inOrder : [];
  const now = Number.isFinite(opts.now) ? opts.now : null;
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => Boolean(job) && typeof job.id === 'string' && queue.ACTIVE_STATES.includes(job.state))
    .filter((job) => boxRole === 'mirror' || !inOrder.includes(job.id))
    .map((job) => ({
      id: job.id,
      branch: typeof job.branch === 'string' ? job.branch : '',
      state: job.state,
      ageMs: ageOf(job, now),
    }));
}

/**
 * The pass: classify every record this box holds and return the summary it persists.
 *
 * Runs on the integrator AND on every mirror — it is NOT integrator-gated (contrast
 * `lib/landing/forward.js#requireIntegrator`, which refuses a mirror for `land run`). It never
 * mutates `queue.json` or any job record; the only file it writes is `<root>/accounting.json`,
 * atomically (`state.writeJsonAtomic`) under the queue mutex (`state.withMutex`), so two passes can
 * never interleave a partial summary. Level-triggered: it re-derives everything from the store, so a
 * missed tick self-heals.
 *
 * @param {object} opts
 * @param {string} opts.root        the landing dir (<root>/jobs, <root>/accounting.json)
 * @param {'integrator'|'mirror'} opts.boxRole
 * @param {Function} [opts.listJobs]   default queue.listJobs
 * @param {Function} [opts.inclusion]  default execution-progress.inspectInclusion (the ONE reader)
 * @param {Function} [opts.probe]      (tip, oid) -> boolean, injected; default git.isAncestor run in
 *                                     the CHECKOUT (`opts.repoRoot`/`opts.cwd`), never in the landing dir
 * @param {string} [opts.repoRoot]     the checkout the default probe runs `git` in (`opts.cwd` is also
 *                                     accepted). With NEITHER, the default probe proves nothing and
 *                                     returns `false` — it never runs git in the landing dir
 * @param {string|null} [opts.targetTip]  the target's tip, for the containment arm (default null)
 * @param {string[]} [opts.order]      the queue order, when the caller already read it
 * @param {Function} [opts.now]        injectable clock, default Date.now
 * @returns {{at:number, boxRole:string, counts:{drainable:number,handedOff:number,closed:number,
 *            unaccounted:number},
 *            unaccounted:Array<{id,branch,state,reason,severity,ageMs,firstSeenAt}>, contract:number}}
 */
function accountJobs(opts = {}) {
  const root = typeof opts.root === 'string' && opts.root ? opts.root : null;
  if (!root) throw landingError('accounting_root_missing', 'accountJobs needs the landing root (opts.root)');
  const boxRole = opts.boxRole === 'mirror' ? 'mirror' : 'integrator';
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;
  const listJobs = typeof opts.listJobs === 'function' ? opts.listJobs : queue.listJobs;
  // The inclusion reader is INJECTED: this module must never grow a second ancestry reader.
  const inclusion = typeof opts.inclusion === 'function' ? opts.inclusion : inspectInclusion;
  // The default probe runs `git` in the CHECKOUT — `isAncestor` needs a work tree, and `root` is
  // `<git-common-dir>/landing`, where `git` could never answer. With no checkout given the default
  // proves nothing (`false`) rather than spawning git in the wrong directory.
  const checkout = typeof opts.repoRoot === 'string' && opts.repoRoot
    ? opts.repoRoot
    : (typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : null);
  const probe = typeof opts.probe === 'function'
    ? opts.probe
    : (checkout ? (tip, oid) => isAncestor(checkout, tip, oid) : () => false);
  const targetTip = typeof opts.targetTip === 'string' && opts.targetTip ? opts.targetTip : null;

  // One hold for the whole pass: the store is read and the summary written as ONE read-modify-write,
  // exactly as `queue.enqueue`/`finishJob` do it. With no `targetTip` no probe runs, so the hold is
  // milliseconds; when a tip IS given the probe is LAZY (see `isContained`) so only the jobs that
  // reach the containment arm cost a spawn.
  return store.withMutex(root, () => {
    const at = clock();
    const order = Array.isArray(opts.order) ? opts.order : queue.readQueue(root).order;
    const jobs = (listJobs(root) || []).filter((job) => Boolean(job) && typeof job.id === 'string');
    // COST IS A CORRECTNESS PROPERTY OF A PERIODIC BEAT. The probe is a SYNCHRONOUS
    // `git merge-base --is-ancestor` child process, and the real store holds over a thousand records on
    // the integrator box — precomputing containment for EVERY job spawns thousands of git processes
    // every 15 minutes, and a beat that expensive gets switched off, which is the exact failure this
    // design exists to prevent. So containment is LAZY (only a job that actually reaches the
    // containment arm is probed — `landed` and pointer-carrying jobs are CLOSED before it) and
    // MEMOIZED by tip (two jobs sharing a tip cost one probe). `classifyJob`'s `proof.isContained`
    // seam is already that lazy point; this is what stops precomputing the whole store into it.
    const proven = new Map(); // tip -> boolean
    const isContained = (tip, target) => {
      if (!tip || !target) return false; // nothing to prove — never a probe
      if (proven.has(tip)) return proven.get(tip);
      let included = false;
      try {
        const rows = inclusion([{ id: null, tip }], target, probe);
        included = Boolean(rows && rows.length > 0 && rows[0] && rows[0].included === true);
      } catch (error) {
        included = false; /* HANDLE: an inconclusive reader is not a landing — never a throw out of a report verb */
      }
      proven.set(tip, included);
      return included;
    };
    const counts = { drainable: 0, handedOff: 0, closed: 0, unaccounted: 0 };
    const unaccounted = [];
    for (const job of jobs) {
      const { bucket, reason, severity, ageMs } = classifyJob(job, {
        boxRole,
        canDrain: boxRole !== 'mirror',
        inOrder: order.includes(job.id),
        targetTip,
        now: at,
        proof: { isContained },
      });
      counts[COUNT_KEYS[bucket]] += 1;
      if (bucket !== 'UNACCOUNTED') continue;
      unaccounted.push({
        id: job.id,
        branch: typeof job.branch === 'string' ? job.branch : '',
        state: typeof job.state === 'string' ? job.state : null,
        reason,
        severity, // the alarm fires on 'structural' only; 'residual' is listed, never alarms.
        ageMs,
        firstSeenAt: firstSeenAtOf(job),
      });
    }
    // Oldest first — the stranded jobs an operator most needs to see. A row with no recorded instant
    // sorts last rather than pretending to be fresh.
    unaccounted.sort((left, right) => (right.ageMs === null ? -1 : right.ageMs) - (left.ageMs === null ? -1 : left.ageMs));
    const summary = { at, boxRole, counts, unaccounted, contract: store.CONTRACT };
    store.writeJsonAtomic(path.join(root, 'accounting.json'), summary);
    return summary;
  });
}

module.exports = { classifyJob, undrainableActive, accountJobs };
