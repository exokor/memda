'use strict';
// Split out of `queue.js` (pure move, no behavior change): the runnable
// order — conflict-preview filtering, the carried batch id, `takeNextBatch` and the serial
// `takeNextJob`. A FACTORY, never `require('./queue')`; it requires only leaf modules.

const path = require('path');
const state = require('./state');
const envFlags = require('../env-flags');
const batchEvidence = require('./batch-evidence');
const stop = require('./stop');
const trainClaim = require('./train-claim');
// The runner-admission reader of the "queue intake closed" switch (a leaf module).
const intake = require('./intake');

// The MEASURE half of the automatic releases (`queue-holds`), required LAZILY — on the
// first take, never at load. `queue-holds` deletes and re-requires its own modules when its entry is
// required after them, so a require taken at load time could hold a discarded copy of the module whose
// state carries the map; by the time a take runs, the boot has settled and the cache holds the one copy
// everything else uses. A process where the module is missing entirely keeps the original behaviour:
// nothing is measured and every sweep measures inside the lock.
let heldReleases = null;
function heldReleaseMeasurer() {
  if (heldReleases === null) heldReleases = require('./queue-holds/parts/02-queue-owned-2');
  return heldReleases;
}

// The fill is IMPACT-AWARE. When a window or a proven-first
// draw has more runnable candidates than slots, a candidate whose affected-test intersection with the
// members already drawn exceeds the budget is passed over for that draw — at most `LAND_FILL_SKIP_MAX`
// consecutive draws, after which it is drawn in order. The head of a draw is always taken.
//
// `FILL_BUDGET_DEFAULT` MUST equal warm.js's `WARM_MAX_TESTS_DEFAULT` (the budget a warm run would
// spend is the budget an overlap may exceed — the two speak of the same number), and
// packages/ctm/tests/landing-window-fill.test.js asserts the two are equal. It is SPELLED here
// rather than imported: warm.js requires queue.js, so requiring warm.js from here would be a cycle.
const FILL_BUDGET_DEFAULT = 200;
// The fill bound, in DRAWS (so it is persisted on the job — see `fillSkipsOf`).
const FILL_SKIP_DEFAULT = 2;

// The three switches, read on EVERY call through the shared parser (`lib/env-flags.js`, a leaf module:
// queue-batches requires only leaves). A malformed or out-of-range value reads as the default.
function fillByImpact() {
  return envFlags.boolFlag('LAND_FILL_BY_IMPACT', true);
}

function fillBudget() {
  const value = envFlags.intFlag('LAND_WARM_MAX_TESTS', FILL_BUDGET_DEFAULT);
  return Number.isInteger(value) && value > 0 ? value : FILL_BUDGET_DEFAULT;
}

function fillSkipMax() {
  const value = envFlags.intFlag('LAND_FILL_SKIP_MAX', FILL_SKIP_DEFAULT);
  return Number.isInteger(value) && value >= 0 ? value : FILL_SKIP_DEFAULT;
}

// A job's recorded impact, or `null` for UNKNOWN. It is known only when ALL of these hold:
// `warm` is an object, the record is not a skipped prediction, its `jobTip` IS this job's tip (a
// record written before a re-tip describes another commit and must never steer the fill), and
// `impact` is an object. An unknown impact is never passed over.
function defaultImpactOf(job) {
  const warm = job && job.warm;
  if (!warm || typeof warm !== 'object' || Array.isArray(warm)) return null;
  if (warm.skipped) return null;
  if (warm.jobTip !== job.tip) return null;
  const impact = warm.impact;
  if (!impact || typeof impact !== 'object') return null;
  if (impact.all) return { all: true };
  return { all: false, files: new Set(Array.isArray(impact.files) ? impact.files : []) };
}

// How much of what `b` needs is already covered by `a` — the affected-test intersection.
// `null` on either side is UNKNOWN and never overlaps anything; `all` is "everything", so `all` vs
// `all` is unbounded and `all` vs a known set is exactly that set's size.
function overlap(a, b) {
  if (!a || !b) return 0;
  if (a.all && b.all) return Infinity;
  if (a.all) return b.files.size;
  if (b.all) return a.files.size;
  let shared = 0;
  for (const file of a.files) if (b.files.has(file)) shared += 1;
  return shared;
}

// The UNION of the drawn members' known impacts — what the draw already has to test.
// Members with an unknown impact contribute nothing, and ANY drawn member with `all` makes the whole
// union `all` (a draw that must run everything overlaps everything).
function unionImpact(drawn, impact) {
  if (!impact) return drawn;
  if (!drawn) return impact.all ? { all: true } : { all: false, files: new Set(impact.files) };
  if (drawn.all || impact.all) return { all: true };
  for (const file of impact.files) drawn.files.add(file);
  return drawn;
}

// How many draws this job has already been passed over for. The counter is about the
// CURRENT tip (`fillSkips.tip`), so a re-tip resets it to zero without any other code remembering to.
function fillSkipsOf(job) {
  const record = job && job.fillSkips;
  if (!record || typeof record !== 'object') return 0;
  if (record.tip !== job.tip) return 0;
  return Number.isInteger(record.count) && record.count >= 0 ? record.count : 0;
}

// The caller's impact source, or `null` when the fill rule is OFF — an explicit `impactOf: null` disables it
// even with the flag on, and an `impactOf` that is neither a function nor `undefined` is not a reader.
function impactSource(impactOf) {
  if (typeof impactOf === 'function') return impactOf;
  if (impactOf !== undefined) return null;
  return fillByImpact() ? defaultImpactOf : null;
}

// The members of the gate-first train THIS runner is still gating
// (`stop.liveTrainJobIds`, set and cleared by train-async.js), or an empty set. The reap in
// `takeNextBatch` recovers a DEAD runner's `in_progress` leftovers; it must not reap the live train's own
// members (refunding their starts and re-queueing them ahead of everything while their gate still runs).
//
// The SAME rule for a train another LIVE process is still gating — a
// handoff's old runner keeps gating while its successor holds the lease, and its cross-process claim
// (`train-claim.js`) is the only place that is written down. Its members are neither reaped back to
// `queued` nor drawn, exactly like this process's own in-flight train; the moment the claim's pid is
// dead the set is empty again and the ordinary reap recovers whatever the dead runner left behind.
function liveTrainJobIds(root) {
  const live = new Set(stop.liveTrainJobIds() || []);
  const foreign = root ? trainClaim.foreignLive(root) : null;
  if (foreign && Array.isArray(foreign.jobIds)) for (const id of foreign.jobIds) live.add(id);
  return live;
}

// The priority class a hoisted job belongs to — the SAME keys `sortOrder` orders by first
// (the running/queued split, the publish/lane split, then the priority string), so the hoist below can
// never cross one: a running job stays ahead of every queued one, a publish job ahead of every lane job,
// and urgent/high ahead of normal. A job with no priority reads as `normal`, exactly as `priorityOf` does.
function requeueFirstClass(job) {
  const lane = job && job.kind === 'sync' ? 'publish' : 'lane';
  const running = job && job.state === 'in_progress' ? 'run' : 'queued';
  return `${running}:${lane}:${job && job.priority ? job.priority : 'normal'}`;
}

// A member the land-first singleton fallback requeued (`singletonFallback` marks it
// `requeueFirst`) is drawn FIRST among SAME-PRIORITY jobs on the very next take. Its turn was never
// about its own code — it was pushed back only because the draw's first member kept the train — so it
// must not spend a second turn behind that sibling. `sortOrder` stays the ordering authority: this only
// moves a marked job to the front of its OWN class (never across a class, never ahead of a publish job),
// and returns `sortOrder`'s result untouched when nothing is marked.
function hoistRequeueFirst(ids, jobsById, sortOrderFn) {
  const sorted = sortOrderFn(ids, jobsById);
  // `jobsById` is a plain object in `takeNextBatch` and a `Map` in `peekRunnable` (`queue/parts/03-held-cell.js`),
  // so read it the way `jobFrom` (02-main-red.js) does — never a bare `jobsById[id]`, which is `undefined`
  // for a Map and would silently disable the hoist on that path.
  const at = (id) => {
    if (!jobsById) return null;
    if (typeof jobsById.get === 'function') return jobsById.get(id) || null;
    return jobsById[id] || null;
  };
  const marked = (id) => Boolean(at(id) && at(id).requeueFirst);
  if (!sorted.some(marked)) return sorted;
  const out = [];
  let group = [];
  let groupClass = null;
  const flush = () => {
    if (!group.length) return;
    out.push(...group.filter(marked), ...group.filter((id) => !marked(id)));
    group = [];
  };
  for (const id of sorted) {
    const job = at(id);
    if (!job) continue;
    const cls = requeueFirstClass(job);
    if (groupClass !== null && cls !== groupClass) flush();
    groupClass = cls;
    group.push(id);
  }
  flush();
  return out;
}

function createBatches({ readQueue, readJob, writeJob, writeQueue, appendMetric, sortOrder, nowIso, newBatchId, heldByTargetMove, heldByNotBefore, heldByTargetDirty, isHeld, TERMINAL_STATES, maxUnchangedStarts, startsForTip, refundedStarts, finishJobLocked, releaseTrustHoldsLocked = () => 0, releaseQueueOwnedHoldsLocked = () => 0 }) {
  // Take the head job. Two duties ride along, both safe because the caller already holds the
  // lease (so no other runner exists for this repository):
  //   * ids of terminal jobs are dropped from `queue.json`;
  //   * a job left in `in_progress` by a previous, dead runner goes back to the HEAD of the queue.
  //
  // The remaining ids are re-sorted with `sortOrder` before `order[0]` is taken and the sorted
  // order is what gets written, so the invariant is SELF-HEALING — a hand edit, an older binary that
  // appended a normal job, or a crash cannot make this runner take a lower-ranked job first.
  //
  // `onEmpty` runs INSIDE the mutex when the queue is empty: the runner releases its lease there, so
  // a submitter's enqueue (also under the mutex) either lands before the check and is taken, or lands
  // after the release and finds no live runner and starts one. Releasing outside the mutex would leave
  // a window where a job is enqueued behind a runner that has already decided to exit.
  // A job is not RUNNABLE while the merge it will be gated on is already known
  // to conflict — the submit precheck wrote that preview, and re-gating a conflict the queue cannot
  // resolve burns a gate to reach a verdict `buildTrain` computes in milliseconds. A job with a CLEAR
  // preview (`null`) and a job that has never conflicted are both runnable.
  function hasConflictPaths(job) {
    const preview = job && job.conflictPreview;
    return Boolean(preview) && Array.isArray(preview.paths) && preview.paths.length > 0;
  }

  // The batch id EVERY one of `jobs` already carries, or null when they do not agree (or when any of
  // them carries none). `requeueHalf` hands a re-gated group back with the same `batch.id` it was taken
  // under, so a remainder's next attempt is that same batch rather than a newly minted one; a member with
  // no batch record at all (a fresh submit, a seeded job) can never be adopted into one this way.
  function carriedBatchId(jobs) {
    let id = null;
    for (const job of jobs) {
      const value = job && job.batch && typeof job.batch.id === 'string' ? job.batch.id.trim() : '';
      if (!value) return null;
      if (id === null) id = value;
      else if (id !== value) return null;
    }
    return id;
  }

  // Take the batch. The HEAD of the runnable order is always
  // taken — that is the job `takeNextJob` has always taken, and a job the submitter queued with
  // `--queue-anyway` must still reach the runner's `blocked (conflict)` verdict rather than sit in the
  // queue forever. The remaining slots are filled, in the same order, with the runnable jobs that have
  // no conflict preview, up to `window`.
  //
  // The two duties of `takeNextJob` ride along unchanged (they are safe because the caller already
  // holds the lease): terminal ids are dropped from `queue.json`, and a job left `in_progress` by a
  // previous, dead runner goes back to the HEAD of the queue.
  //
  // The PROVEN-FIRST draw. The caller may inject a
  // cheap `provable(job) -> bool` pre-filter (no train is built, no worktree touched — `batch-runner.js`
  // answers it from the proof store and the existing fast-path lookup); when it does, the runnable jobs
  // it names are drawn FIRST, in queue order, up to `admitMax`, and that draw goes to the caller's
  // admission path. Only when NO runnable job is provable does the caller's window take run — and then
  // the window holds unproven jobs only, for the same reason: a provable job would have been drawn here
  // (the loop below stops at `admitMax`, so a non-empty provable set is always the draw, and the window
  // branch is reached only when that set is empty — nothing to exclude).
  //
  // The conflict-path rule is the one the window applies to every non-head member: a job whose
  // submit-time precheck already knows its merge conflicts cannot be admitted, so it is never drawn
  // here. With no `provable` injected (the flag off), this returns no draw at all and every line below
  // is byte-for-byte the original take.
  //
  // `impact` (null when the rule is off) carries the impact reader, the budget and the skip
  // ceiling, plus the ids this draw passed over. The fill rule is active only when the draw has MORE candidates
  // than slots — its own condition ("more runnable candidates than slots") — and that is decided
  // LAZILY: the probe below stops as soon as `cap + 1` admittable jobs are known, so a draw that can
  // take every candidate never walks the whole queue. Below that threshold the draw is base order (a
  // pass-over could only shrink the batch); above it the FIRST candidate is the head and is always
  // taken, and every later one is subject to the same conflict rule, then to the overlap rule.
  function provenFirstDraw(runnableIds, jobsById, isProvable, admitMax, impact) {
    if (typeof isProvable !== 'function') return [];
    const cap = Number.isInteger(admitMax) && admitMax >= 1 ? admitMax : 1;
    // A candidate is a job the existing rules already admit: no conflict preview, and provable.
    const admittable = (id) => !hasConflictPaths(jobsById[id]) && isProvable(jobsById[id]);
    const probed = [];
    for (const id of runnableIds) {
      // With the fill rule off the probe stops at `cap`, exactly the earlier draw; with it on, one more proves a surplus.
      if (probed.length >= (impact ? cap + 1 : cap)) break;
      if (admittable(id)) probed.push(id);
    }
    // As many (or fewer) candidates than slots: nothing to pass over — the draw is base order.
    if (!impact || probed.length <= cap) return probed.slice(0, cap);
    // The fill rule IS ACTIVE: the head is drawn unconditionally, every later candidate is subject to the overlap
    // rule, and the scan re-tests from the head (cheap, and only on this path — the probe is what keeps
    // the ordinary full draw from walking the queue).
    const drawn = [];
    let drawnImpact = null;
    for (const id of runnableIds) {
      if (drawn.length >= cap) break;
      if (!admittable(id)) continue;
      if (!drawn.length) {
        drawnImpact = unionImpact(null, impact.of(jobsById[id]));
        drawn.push(id);
        continue;
      }
      const candidate = impact.of(jobsById[id]);
      if (candidate
        && overlap(drawnImpact, candidate) > impact.budget
        && fillSkipsOf(jobsById[id]) < impact.skipMax) {
        impact.skipped.push(id);
        continue;
      }
      drawnImpact = unionImpact(drawnImpact, candidate);
      drawn.push(id);
    }
    return drawn;
  }

  // The WINDOW fill, a sibling of `provenFirstDraw` (lifted out of `takeNextBatch` so the take
  // stays under its size budget). The head (`runnable[0]`) is drawn here and is never subject to the fill rule.
  //
  // The fill rule is active only when the draw has MORE candidates than slots: the non-head runnable jobs without
  // a conflict path must outnumber the slots left after the head. A draw that can take every candidate is
  // base order — with two candidates and two slots, passing one over would shrink the batch for nothing.
  function windowFill(runnable, jobsById, limit, impact) {
    const members = [runnable[0]];
    const candidates = runnable.slice(1).filter((id) => !hasConflictPaths(jobsById[id]));
    const rule = impact && candidates.length > limit - 1 ? impact : null;
    let drawnImpact = rule ? unionImpact(null, rule.of(jobsById[runnable[0]])) : null;
    for (const id of candidates) {
      if (members.length >= limit) break;
      if (rule) {
        const candidate = rule.of(jobsById[id]);
        if (candidate
          && overlap(drawnImpact, candidate) > rule.budget
          && fillSkipsOf(jobsById[id]) < rule.skipMax) {
          rule.skipped.push(id);
          continue;
        }
        drawnImpact = unionImpact(drawnImpact, candidate);
      }
      members.push(id);
    }
    return members;
  }

  // The passed-over candidates carry their counter forward, in the SAME `state.withMutex` hold
  // as the take (`takeNextBatch` calls this once, after the draw). The counter is what makes
  // "consecutive" mean across draws — a job passed over `LAND_FILL_SKIP_MAX` times is drawn in
  // order on the next one, so the fill rule can never starve it.
  function writeFillSkips(root, impact) {
    if (!impact) return;
    for (const id of impact.skipped) {
      const job = readJob(root, id);
      if (!job) continue;
      writeJob(root, { ...job, fillSkips: { tip: job.tip, count: fillSkipsOf(job) + 1 } });
    }
  }

  // What the
  // take records about the runner that performed it and about the wait this job served — the revision
  // this process loaded (`runnerCodeRev`), whether that revision was already behind main's
  // (`runnerCodeStale`), main's own revision at that moment (`mainCodeRev`, so the pair IS the revision
  // delta a reader prints), and the two attributable waits (`queueWaitMs`, `verifierWaitMs`).
  // They are plain take options, so a caller that knows them (the drain loop) passes them and a caller
  // that does not (a test, a simulator) gets `null` — never a guess about a revision this process did
  // not read.
  //
  // ALL THREE ride on the JOB RECORD (not only on the take's metrics row): a job taken by a
  // runner whose code main had already replaced must be recognisable as such from the job alone, so a
  // terminal red it produced names the stale runner that produced it instead of leaving the reader to
  // correlate a separate metrics row.
  //
  // The attribution a terminal write re-states: the take's runner fields, read off the job record (an
  // older record has neither key and reads as "cannot tell", never as a guess).
  function runnerTakeAttribution(job) {
    const record = job || {};
    return {
      runnerCodeRev: Object.hasOwn(record, 'runnerCodeRev') ? record.runnerCodeRev : null,
      runnerCodeStale: record.runnerCodeStale === true,
      mainCodeRev: Object.hasOwn(record, 'mainCodeRev') ? record.mainCodeRev : null,
    };
  }

  function queueWaitMs(job, atIso) {
    const queuedAt = Date.parse(job && job.timestamps && typeof job.timestamps.queued === 'string' ? job.timestamps.queued : '');
    const at = Date.parse(atIso);
    return Number.isFinite(queuedAt) && Number.isFinite(at) ? Math.max(0, at - queuedAt) : null;
  }

  // `exclude` is the set of ids the caller has already decided not to include (a member whose stop
  // request arrived is dropped from the NEXT train build).
  // A `preempt` on a job that is not `in_progress` is MOOT
  // (`stop.js#isMootPreempt`) -- it named a running job that has since stopped -- so it must never
  // outlive the run it was written for and hide the job from this draw or any later one. Called in the
  // draw's own mutex hold, for every non-terminal job the draw can see, after the dead-runner reap has
  // returned a dead runner's `in_progress` job to `queued`. A `cancel`/`requeue` is a standing intent and
  // is left exactly as it is. The row is an EVENT, not a transition (no top-level `to`), so the
  // state-transition readers skip it.
  function clearMootPreempts(root, ids, jobsById) {
    for (const id of ids) {
      const job = jobsById[id];
      if (!stop.isMootPreempt(job.stopRequest, job.state)) continue;
      const cleared = { ...job };
      delete cleared.stopRequest;
      jobsById[id] = cleared;
      writeJob(root, cleared);
      appendMetric(root, {
        event: 'stale_preempt_cleared',
        jobId: id,
        state: job.state,
        forJob: (job.stopRequest && job.stopRequest.forJob) || null,
        at: nowIso(),
      });
    }
  }

  // The intake admission of one take's draw order. Kept OUT of `takeNextBatch`'s mutex
  // closure (the function-size lint measures that closure's own lines) so the closure holds only the draw
  // it names. A job QUEUED after the queue's intake closed (`timestamps.queued` after `since`), on a
  // branch the `landing.intakeallow` globs do not cover, is refused HERE — through the queue's own
  // terminal write, under the caller's same hold — so an OLD submitter binary that never ran the intake-admission
  // check cannot slip work into a frozen queue. A job already under a LIVE train is never touched (it is
  // landing), and a job queued BEFORE the switch is never late, so already-queued work keeps landing.
  // `refuseIntake(job)` (or null) is the caller's intake read.
  //
  // The read runs under the queue's mutex hold and `readIntake` can THROW (`git_failed` when the
  // repository cannot be spawned in). A throw here must never fail the take: every job is drawable for
  // THIS take (`intakeState = null` makes `lateJobRefusal` a no-op) and the failure is reported ONCE
  // through the queue's own metric path. The submit-side refusal stays the primary guard.
  function drawIntakeAdmitted({ root, drawnOrder, jobsById, live, refuseIntake, readIntakeState }) {
    const drawable = [];
    let intakeState;
    for (const id of drawnOrder) {
      const job = jobsById[id];
      let lateRefusal = null;
      if (job && !live.has(id)) {
        if (typeof refuseIntake === 'function') lateRefusal = refuseIntake(job);
        else {
          // The queue's own repository is the landing root's parent (`<git-common-dir>`). Read it
          // LAZILY — an empty queue spawns no git child — and once per take.
          if (intakeState === undefined) {
            try {
              intakeState = readIntakeState(path.dirname(root), { record: true });
            } catch (error) {
              /* REPORT: a git config read that throws is a telemetry gap, never a failed take — the
                 runner keeps drawing (fail-open, the earlier behaviour) and the row below is the
                 one durable record of it */
              intakeState = null;
              appendMetric(root, { event: 'intake_read_failed', site: 'take_next_batch', reason: (error && (error.code || error.message)) || String(error), at: nowIso() });
            }
          }
          lateRefusal = intakeState ? intake.lateJobRefusal(intakeState, job) : null;
        }
      }
      if (!lateRefusal) { drawable.push(id); continue; }
      jobsById[id] = finishJobLocked(root, id, {
        ...runnerTakeAttribution(job),
        state: 'canceled',
        reason: lateRefusal.code,
        error: { code: lateRefusal.code, message: lateRefusal.message },
        verdict: null,
        timestamps: { ...(job.timestamps || {}), gated: nowIso() },
      }, { gateSeconds: null });
      appendMetric(root, { event: 'intake_refused', jobId: id, branch: job.branch, reason: lateRefusal.code, at: nowIso() });
    }
    return drawable;
  }

  // Finish every job whose tip has already been started `max` times
  // in this same hold — `failed`, reason `retry_exhausted`, with the cap's own metric row. Kept OUT of
  // `takeNextBatch`'s mutex closure (the function-size lint measures that closure's own lines) so the
  // closure holds only the draw it names.
  function finishCappedLocked(root, jobsById, capped, startsLimit) {
    for (const id of capped) {
      const job = jobsById[id];
      const count = startsForTip(job);
      jobsById[id] = finishJobLocked(root, id, {
        // The runner attribution rides the TERMINAL write. `finishJobLocked` spreads the
        // record it read, so this is belt-and-braces: the red a stale runner produced names the stale
        // runner by construction, and a record written before these fields existed reads as "cannot
        // tell" rather than as an inference.
        ...runnerTakeAttribution(job),
        state: 'failed',
        reason: 'retry_exhausted',
        verdict: 'FAIL',
        lastFailure: {
          reason: job.reason || null,
          at: (job.timestamps && job.timestamps.gated) || null,
          gateLog: job.gateLog || null,
          failingFiles: Array.isArray(job.failingFiles) ? job.failingFiles.slice() : [],
        },
        timestamps: { ...(job.timestamps || {}), gated: nowIso() },
      }, { gateSeconds: null });
      // The terminal row `finishJobLocked` writes carries no `reason` (its shape is shared by every
      // terminal write), so the cap's own row names it — the metrics stream alone then explains the
      // transition, and `job.starts` stays the machine-readable counter.
      appendMetric(root, {
        event: 'starts_capped',
        jobId: id,
        tip: job.tip,
        starts: count,
        max: startsLimit,
        reason: 'retry_exhausted',
        at: nowIso(),
      });
    }
  }

  function takeNextBatch(root, { onEmpty, targetTip, window: windowSize = 1, exclude = null, batchId = null, attempt = 1, targetDirtyPaths = null, provable = null, admitMax = 1, runnerCodeRev = null, runnerCodeStale = false, mainCodeRev = null, verifierWaitMs = null, impactOf = undefined, refuseIntake = null, readIntake = null } = {}) {
    // The intake READER is a seam like `refuseIntake` — the real `intake.readIntake`
    // unless a caller injects one (a test proving a throwing read never fails the take).
    const readIntakeState = typeof readIntake === 'function' ? readIntake : intake.readIntake;
    const limit = Number.isInteger(windowSize) && windowSize >= 1 ? windowSize : 1;
    const excluded = exclude instanceof Set ? exclude : new Set(Array.isArray(exclude) ? exclude : []);
    // The impact rule for THIS take. Read once, here, so the flags are parsed on every call
    // but never mid-draw. `null` (the off state) means every line below is the original take.
    const impactOfFn = impactSource(impactOf);
    const impact = impactOfFn
      ? { of: impactOfFn, budget: fillBudget(), skipMax: fillSkipMax(), skipped: [] }
      : null;
    // The automatic releases run INSIDE this
    // mutex, and `land submit` waits 10 s for the same one — so their READ-ONLY verdicts are taken here,
    // BEFORE the lock, and the sweeps below only apply them. Measured on the integrator's own landing
    // state: 23,114 ms per take, 22,732 ms of it the release fence's guard re-measuring 7 held jobs that
    // had not changed. Nothing about the draw changes when the pass cannot measure: it files nothing, and
    // every sweep then measures inside the lock exactly as it did before this change.
    const measureHolds = heldReleaseMeasurer().measureHeldReleases;
    if (typeof measureHolds === 'function') measureHolds(root, { readQueue, readJob, nowIso, targetTip });
    // `label` names this hold in a `[landing-mutex]` line when it runs long — the runner's take
    // runs synchronous git inside the mutex, so a slow one must identify itself in the warning.
    return state.withMutex(root, () => {
      // The tick that takes work is also the tick that releases a
      // `repo_not_trusted` hold whose repository IS trusted now — the job keeps its place and the very
      // draw below can take it. Called here (inside the mutex) so a released job is runnable in the
      // same tick; a store with no such hold writes nothing at all.
      releaseTrustHoldsLocked(root);
      // And the tick that
      // takes work is also the tick that releases a queue-owned `gate_failed` hold whose failure is
      // STALE — the take names the target tip it will run against (`targetTip`), and a hold that failed
      // against a different tip was failing against a main that has since moved. The job keeps its place
      // and the very draw below can take it; a job that failed against THIS tip (or a session-owned
      // hold, or an unknown tip) is left exactly as it stands.
      releaseQueueOwnedHoldsLocked(root, targetTip);
      const raw = readQueue(root);
      const live = liveTrainJobIds(root);
      const jobsById = {};
      const requeued = [];
      const rest = [];
      for (const id of raw.order) {
        const job = readJob(root, id);
        jobsById[id] = job;
        if (!job) continue;
        if (TERMINAL_STATES.includes(job.state)) continue;
        // `in_progress` under the LIVE train keeps its place and is held out of the draw below.
        if (job.state !== 'in_progress' || live.has(id)) rest.push(id);
        else requeued.push(id);
      }
      for (const id of requeued) {
        const job = jobsById[id];
        const timestamps = { ...(job.timestamps || {}) };
        delete timestamps.started;
        // (lead review): the runner died mid-gate, so this start produced no verdict about this
        // job's own code — refund it (`refundedStarts`), never spend the cap on it.
        jobsById[id] = { ...job, state: 'queued', timestamps, starts: refundedStarts(job) };
        writeJob(root, jobsById[id]);
        appendMetric(root, { jobId: id, from: 'in_progress', to: 'queued', at: nowIso(), seconds: null, gateSeconds: null, reason: 'runner_reaped' });
      }
      clearMootPreempts(root, [...requeued, ...rest], jobsById);
      const drawnOrder = [...requeued, ...hoistRequeueFirst(rest, jobsById, sortOrder)];
      const drawable = drawIntakeAdmitted({ root, drawnOrder, jobsById, live, refuseIntake, readIntakeState });
      // The start cap, applied BEFORE the head is drawn, so a job
      // whose tip has already been started `max` times can never be the head — the next job in the
      // order is taken instead and the capped job is finished here, in this same hold, `failed` with
      // reason `retry_exhausted`. Removing it from `order` (not just from `runnable`) is what keeps
      // `queue.json` honest: the terminal id is gone from the written order below AND from the order
      // `finishJobLocked` filters, so the two writes cannot put it back.
      //
      // The submitter is woken by the existing machinery: `lib/landing/rewake-watch.js` polls the job
      // file armed at submit time and reports any TERMINAL_STATES transition. A `failed` job needs no
      // new notify path (the same one every other failure uses), and the record carries the last
      // failure it knows about so the wake text and `land inspect` explain why.
      const startsLimit = maxUnchangedStarts();
      const capped = [];
      const order = [];
      for (const id of drawable) {
        if (live.has(id)) { order.push(id); continue; } // Already running; never capped from under its gate
        if (startsLimit > 0 && startsForTip(jobsById[id]) >= startsLimit) capped.push(id);
        else order.push(id);
      }
      finishCappedLocked(root, jobsById, capped, startsLimit);
      // A job the runner parked as `base_broken` is not runnable while the target tip
      // is still the tip its rerun measured — re-gating it would report main's own failure again as
      // this branch's. It stays in `queue.json` (the whole non-terminal order is written either way),
      // so it is still visible to `land status` and still holds its place; `drain` passes the tip it
      // resolved this iteration. EVERY remaining job held is the same as an empty queue for the runner:
      // there is nothing to do, so `onEmpty` releases the lease (a later `land submit` or the next
      // target move starts it again).
      // A job the runner held on a dirty target checkout is not runnable
      // while ANY of the paths git named is still dirty there — the checkout is a human's, and nothing
      // here touches it. The probe (`targetDirtyPaths`, `train.targetDirtyPaths`) runs at most ONCE per
      // take and only when the queue actually carries such a job, so the ordinary take spawns no git
      // child at all; a take that finds nothing runnable returns [] and its caller decides whether to
      // wait (`drain`) or release the lease — the check is never a busy loop.
      const holdsDirty = order.some((queuedId) => jobsById[queuedId] && jobsById[queuedId].retryAfterTargetClean === true);
      const dirtyPaths = holdsDirty && typeof targetDirtyPaths === 'function' ? targetDirtyPaths() : null;
      const runnable = order.filter((queuedId) => !live.has(queuedId)
        && !heldByTargetMove(jobsById[queuedId], targetTip)
        && !heldByNotBefore(jobsById[queuedId]) && !heldByTargetDirty(jobsById[queuedId], dirtyPaths)
        && !isHeld(jobsById[queuedId]) && !excluded.has(queuedId));
      if (!runnable.length) {
        writeQueue(root, order);
        if (onEmpty) onEmpty();
        return [];
      }
      // Proven first. The provable jobs are the draw when there are any — the caller admits
      // them without a gate, and the gate-first batch it may take afterwards is formed from unproven
      // jobs only. With none (or with no predicate injected), this is the window take: the head, then
      // the runnable jobs without a conflict preview, up to `window`. Both draws apply
      // (`windowFill` / `provenFirstDraw`); `writeFillSkips` then moves the counter on, in this hold.
      let members = provenFirstDraw(runnable, jobsById, provable, admitMax, impact);
      if (!members.length) members = windowFill(runnable, jobsById, limit, impact);
      writeFillSkips(root, impact);
      // A re-gated remainder is the SAME batch on its next attempt.
      // `requeueHalf`/`ejectMembers`/`finishBatch` write the batch id onto every member they hand back,
      // so when EVERY taken member already agrees on one non-empty id this attempt reuses it — the
      // ejected member's `attributed.batchId` still names the train its remainder is gated as, and a
      // metrics reader counts one batch across its rounds rather than one per attempt. Any disagreement
      // (or a member that carries none) mints exactly as before: the caller's `batchId` when it named
      // one, a fresh id for a real batch, the member's own id for a singleton.
      const carried = carriedBatchId(members.map((memberId) => jobsById[memberId]));
      const id = batchId || carried || (members.length > 1 ? newBatchId() : members[0]);
      appendMetric(root, {
        ...batchEvidence.buildSelectionEvidence({
          selectionId: id, attempt, targetTip: targetTip ?? null,
          // The ceiling THIS selection was bounded by — the window for a window take, and the
          // proven-first draw itself (capped at `LAND_ADMIT_MAX` by the caller, never by the window) for
          // the draw above. A window take is unaffected: its members never exceed `limit`.
          capacity: Math.max(limit, members.length),
          order, jobsById, runnable, selected: members, excluded: [...excluded],
        }),
        // The ids this draw PASSED OVER, in queue order. Present only when non-empty, so
        // every selection row written before this change is byte-identical.
        ...(impact && impact.skipped.length ? { impactSkipped: impact.skipped.slice() } : {}),
        at: nowIso(),
      });
      const taken = [];
      for (let index = 0; index < members.length; index += 1) {
        const memberId = members[index];
        const job = readJob(root, memberId);
        const from = job.state;
        const next = { ...job, state: 'in_progress', timestamps: { ...(job.timestamps || {}), started: nowIso() } };
        // THIS take is a start of `job.tip` — the one place the counter moves. A
        // record carrying a different tip (or none) starts from zero, which is what makes a re-tip a
        // fresh allowance without any other code having to remember to clear it.
        next.starts = { tip: job.tip, count: (job.starts && job.starts.tip === job.tip && Number.isInteger(job.starts.count) ? job.starts.count : 0) + 1 };
        // Taking the job spends its skip counter (it will not be passed over again until a
        // LATER draw passes it over). Deleted rather than zeroed, and only when present, so a job that
        // never carried one is byte-identical.
        if (Object.hasOwn(next, 'fillSkips')) delete next.fillSkips;
        // Taking it is the whole point of the flag: the hold is spent, and the record must not claim a
        // wait that is over. Written explicitly as `false`, never deleted, so a reader sees the
        // transition rather than a missing key.
        if (job.retryAfterTargetMoves === true) next.retryAfterTargetMoves = false;
        // The same for a re-attempt hold: this take IS the re-attempt the hold waited for, so the marker
        // must not survive it (a stale one would make the NEXT take skip a job that is not held any
        // more). Written explicitly as `false`, never deleted — the record shows the transition, and
        // `holdReason`/`holdPaths`/`heldSince` stay as the evidence of what the hold waited for.
        if (job.retryAfterTargetClean === true) next.retryAfterTargetClean = false;
        // The take IS the turn the hoist above bought — spent, so the next take sorts this
        // job normally. Deleted (not written `false`) so a record that never carried one is unchanged.
        if (Object.hasOwn(next, 'requeueFirst')) delete next.requeueFirst;
        // Taking the job spends the INCONCLUSIVE hold too — the job is gated, not held. Deleted
        // rather than written `false` (there is no numeric hold left to point at), but
        // `inconclusiveAttempts` is KEPT: the cap counts across holds, so a host that stays broken
        // still surfaces after INCONCLUSIVE_MAX_ATTEMPTS.
        if (Number.isFinite(job.retryNotBefore)) delete next.retryNotBefore;
        // The batch rides on every member — but ONLY on a real batch. A window of
        // one is today's serial runner, and its job record (and therefore every line `land status`
        // prints) must stay byte-identical to what it was.
        if (members.length > 1) next.batch = { id, members: members.slice(), attempt, index };
        // The take names the landing-code
        // revision that performed it, whether that revision was already behind main's, main's own
        // revision (the pair is the delta), and the two attributable waits — the time this job
        // spent queued before this take, and how long THIS runner was waiting on its own verifier when
        // it took it. Additive fields only: the schema contract and every existing key are untouched, and
        // a caller that knows no revision (a test, a simulator) records `null`, which is "cannot tell" —
        // never main's.
        next.runnerCodeRev = runnerCodeRev;
        next.runnerCodeStale = Boolean(runnerCodeStale);
        next.mainCodeRev = mainCodeRev;
        next.queueWaitMs = queueWaitMs(job, next.timestamps.started);
        next.verifierWaitMs = verifierWaitMs;
        writeJob(root, next);
        // The take's own row carries the revision, whether it was already behind
        // main's, AND main's revision — the pair the scorecard reads as `staleRunnerTakes`, and the
        // evidence a breach had no way to leave behind.
        appendMetric(root, { jobId: memberId, from, to: 'in_progress', at: nowIso(), seconds: null, gateSeconds: null, runnerCodeRev, runnerCodeStale: Boolean(runnerCodeStale), mainCodeRev });
        taken.push(next);
      }
      writeQueue(root, order);
      return taken;
    }, { label: 'takeNextBatch' });
  }

  // The serial entry point: one job, exactly as before this change. Every existing caller (and every
  // existing test) keeps its contract because a window of one never writes a `batch` field.
  function takeNextJob(root, opts = {}) {
    return takeNextBatch(root, { ...opts, window: 1 })[0] || null;
  }
  return { hasConflictPaths, takeNextBatch, takeNextJob };
}

module.exports = {
  createBatches,
  // Exported so the acceptance cases can pin the budget's identity with warm.js's
  // `WARM_MAX_TESTS_DEFAULT` and drive the pure overlap/reader helpers directly.
  FILL_BUDGET_DEFAULT,
  fillByImpact,
  fillBudget,
  fillSkipMax,
  defaultImpactOf,
  overlap,
  // The SAME class-preserving hoist `takeNextBatch` applies, exported so `peekRunnable`
  // (`queue/parts/03-held-cell.js`) orders the window `drain` sizes exactly as the take will draw it.
  // Pure and read-only: it reads `job.requeueFirst` and never writes.
  hoistRequeueFirst,
  requeueFirstClass,
};
