'use strict';
// The batched runner's three reconcile helpers, moved VERBATIM out of lib/landing/batch-runner.js
// (its 1500-line cap) when the target_dirty hold (`requeueRefusedTrain`) and the
// blocked-job sweep (`sweepBlockedContained`) met in one tree. Same `configure(deps)` seam:
// batch-runner.js#configure forwards the runner's deps here, and re-exports these by name.

const { revParseOrNull } = require('./git');
const queue = require('./queue');
const containedSettle = require('./contained-settle');
// The HELD-job supersession sweep — a job held `queued` whose own
// commits already landed under another id. Advisory, like the blocked sweep beside it.
const supersededHeld = require('./superseded-held');
// The missing SECOND look at a `parked_conflict` job — one the supersession
// sweep did not retire and nothing else ever revisited. Advisory, on the same pass, AFTER supersession.
const parkedRedrive = require('./parked-redrive');
// (revert job <job-id>): a conflict-held AUTOMATIC revert with no submitter
// falls back to quarantining the culprit's red tests (+ a fix_forward request) instead of holding main red.
const heldRevertFallback = require('./held-revert-fallback');
// A queued red-fixer job whose fix request is already closed as fixed (or fixLanded by another
// commit on the target) is retired superseded instead of re-gating a fix the target already carries.
const supersededFixer = require('./superseded-fixer');
// The phase-bisect sweep — an unattributable,
// uncoded, non-lint `phase` red that `never-block.js#decide` step 2 refuses is bisected to a single
// commit here and handed to the existing auto-revert. Advisory, on the same pass, AFTER supersession.
const phaseBisect = require('./phase-bisect');
// Read through the module object at CALL time (not destructured at load), exactly as batch-runner.js
// did before these helpers moved here: a caller that swaps `config.loadTargetLandingConfig` and re-loads
// the runner must reach these helpers too, and this module is not re-loaded with it.
const landingConfig = require('./config');

// progress, submitterWorkdir, branchRef — the runner's own, handed in through batch-runner.js
let deps = {};

function configure(next) {
  deps = next; // Share the runner's already-built object; do not read supplied getters twice.
}

// Settle the drawn members
// whose work the target already contains, through the queue's own terminal write, and hand back the
// ones that still need a train (the settlement itself lives in `contained-settle.js` — this file is at
// its function-size budget).
//
// The target tip is resolved HERE, once, from the submitting worktree's own policy: the same
// `.ctm.json` and the same `branchRef` the run itself uses, so the ref the run moved and the commit
// the ancestry is read against are one value. A tip that does not resolve settles NOTHING —
// `inspectInclusion` reads a null target as `no_target`, so no inclusion claim is made and every
// member gates exactly as before (a runner pointed at a bare directory is not evidence of anything).
function settleContainedMembers(ctx, members) {
  const workdir = deps.submitterWorkdir(ctx, members[0]);
  const config = landingConfig.loadTargetLandingConfig(workdir);
  const targetTip = revParseOrNull(workdir, deps.branchRef(config.target));
  return containedSettle.settleContainedJobs({
    root: ctx.root, cwd: workdir, target: config.target, targetTip, jobs: members,
  });
}

// Transition 1: the once-per-run reconcile sweep for BLOCKED
// jobs. Called by the drain loop BEFORE the first take (bin/land.js `drain`), so a runner started on
// a store carrying the residue of a target move converges it exactly once per run instead of paying a
// `git merge-base` probe per train. The scan is bounded (200 per call, `contained-settle.js`), and a
// target tip that does not resolve settles NOTHING — no ancestry claim is made off a missing ref.
//
// `deps.progress`, `deps.branchRef` and `ctx.cwd` are the runner's own: the sweep is the runner's
// write, under the runner's lease, with the same `.ctm.json` policy the run itself uses.
async function sweepBlockedContained(ctx, { limit = 200 } = {}) {
  const workdir = ctx.cwd;
  let config;
  try {
    config = landingConfig.loadTargetLandingConfig(workdir);
  } catch (error) {
    /* REPORT: the sweep is advisory — an unreadable policy means "no ancestry claim", never a run
       aborted before its first take; the job it actually takes still loads (and enforces) the policy */
    deps.progress(`blocked reconcile sweep skipped (${error && error.code ? error.code : 'unexpected'})`);
    return { settled: [], scanned: 0, superseded: emptySupersededSweep(), parkedRedrive: emptyParkedRedrive(), heldRevertFallback: emptyAdvisory(), supersededFixers: emptyAdvisory(), phaseBisect: emptyAdvisory() };
  }
  const targetTip = revParseOrNull(workdir, deps.branchRef(config.target));
  if (!targetTip) return { settled: [], scanned: 0, superseded: emptySupersededSweep(), parkedRedrive: emptyParkedRedrive(), heldRevertFallback: emptyAdvisory(), supersededFixers: emptyAdvisory(), phaseBisect: emptyAdvisory() };
  const result = containedSettle.settleContainedBlockedJobs({
    root: ctx.root, cwd: workdir, target: config.target, targetTip, limit,
  });
  if (result.settled.length) {
    deps.progress(`settled ${result.settled.length} blocked job(s) already contained in ${config.target}`);
  }
  // The SAME advisory pass also retires a HELD
  // job (`queued` + `job.hold`) whose own commits already landed on the target under another id —
  // rebased resubmissions whose patch ids/trees differ, which neither the ancestry nor the patch-id
  // detector can see. It is called HERE rather than at the two `bin/land.js` call sites because that
  // file is frozen by `tools/file-size-lint.js` (baseline `bin/land.js: 2090`), so the sweep rides the
  // one advisory pass every caller already runs instead of growing a frozen file.
  const superseded = sweepSupersededHeld(ctx, { limit });
  // The parked jobs
  // the supersession sweep did NOT retire are given a SECOND look — re-driven as a fresh job when the
  // target has moved on, surfaced when their re-drive bound is spent. It runs AFTER the supersession
  // sweep so a job that was just retired superseded is `canceled` (never a re-drive candidate).
  const parked = sweepParkedRedrive(ctx, { limit });
  // The two remaining advisory sweeps on the same pass, AFTER supersession and re-drive.
  const heldRevert = await runAdvisorySweep(ctx, 'held-revert fallback', (args) => heldRevertFallback.sweepHeldReverts({ ...args, limit: Math.min(limit, 50) }),
    (out) => (out.fellBack.length ? `fell back on ${out.fellBack.length} conflict-held revert(s): quarantined the culprit's red tests` : ''));
  const fixers = await runAdvisorySweep(ctx, 'superseded-fixer', (args) => supersededFixer.sweepSupersededFixers({ ...args, limit: Math.min(limit, 100) }),
    (out) => (out.retired.length ? `retired ${out.retired.length} red-fixer job(s) whose fix already landed` : ''));
  // The phase-bisect sweep — the LAST advisory sweep, on the same pass. It probes a gate (minutes),
  // so it rides this once-per-run pass rather than the verifier's synchronous settle; a red it bisects to
  // a single commit is handed to the existing auto-revert, and a red it cannot name is left `fix_forward`.
  const bisect = await runAdvisorySweep(ctx, 'phase-bisect', (args) => phaseBisect.sweepPhaseBisects({ ...args, limit: Math.min(limit, 3) }),
    (out) => ((out && Array.isArray(out.culprits) && out.culprits.length)
      ? `bisected ${out.culprits.length} phase red(s) to a culprit commit — auto-reverting`
      : ''));
  return { ...result, superseded, parkedRedrive: parked, heldRevertFallback: heldRevert, supersededFixers: fixers, phaseBisect: bisect };
}

function emptySupersededSweep() {
  return { superseded: [], skipped: [], retired: [], failed: [], scanned: 0 };
}

function emptyAdvisory() {
  return { scanned: 0, skipped: [] };
}

// One advisory sweep with the siblings' contract — the target policy and tip resolved from
// the runner's own workdir, an unreadable policy or unresolved tip acts on NOTHING, and a throw never
// aborts the run (each sweep module already never throws; this is the belt to its braces). ASYNC because
// `sweepHeldReverts` awaits `auto-quarantine.js#execute`; both callers in bin/land.js await the pass.
async function runAdvisorySweep(ctx, label, run, summarize) {
  const workdir = ctx.cwd;
  try {
    const config = landingConfig.loadTargetLandingConfig(workdir);
    const targetTip = revParseOrNull(workdir, deps.branchRef(config.target));
    if (!targetTip) return emptyAdvisory();
    const out = (await run({ root: ctx.root, cwd: workdir, target: config.target, targetTip })) || emptyAdvisory();
    const line = summarize(out);
    if (line) deps.progress(`${line} on ${config.target}`);
    return out;
  } catch (error) {
    /* REPORT: advisory — a failed sweep acts on nothing and never aborts the run before its first take */
    deps.progress(`${label} sweep skipped (${error && error.code ? error.code : 'unexpected'})`);
    return emptyAdvisory();
  }
}

function emptyParkedRedrive() {
  return { redriven: [], surfaced: [], skipped: [], scanned: 0 };
}

// The held-job supersession sweep, a sibling of `sweepBlockedContained` with the same
// policy/target resolution and the same "advisory, never aborts the run" contract — an unreadable
// policy or an unresolved target tip retires NOTHING (no evidence is claimed off a missing ref), and
// the job it actually takes still loads and enforces the policy. `deps.progress` reports the one line
// when something was retired.
function sweepSupersededHeld(ctx, { limit = 200 } = {}) {
  const workdir = ctx.cwd;
  let config;
  try {
    config = landingConfig.loadTargetLandingConfig(workdir);
  } catch (error) {
    /* REPORT: the sweep is advisory — an unreadable policy means "no supersession claim", never a run
       aborted before its first take */
    deps.progress(`superseded-held sweep skipped (${error && error.code ? error.code : 'unexpected'})`);
    return emptySupersededSweep();
  }
  const targetTip = revParseOrNull(workdir, deps.branchRef(config.target));
  if (!targetTip) return emptySupersededSweep();
  const result = supersededHeld.sweepSupersededHeld({
    root: ctx.root, cwd: workdir, target: config.target, targetTip, limit,
  });
  if (result.retired.length) {
    deps.progress(`retired ${result.retired.length} held job(s) whose commits already landed on ${config.target}`);
  }
  return result;
}

// The parked-job re-drive sweep, a sibling of `sweepSupersededHeld` with the same
// policy/target resolution and the same "advisory, never aborts the run" contract — an unreadable
// policy or an unresolved target tip re-drives NOTHING (no evidence is claimed off a missing ref).
// `deps.progress` reports the re-drives and, separately, any job whose re-drive bound is spent so an
// operator sees it on the run line too.
function sweepParkedRedrive(ctx, { limit = 200 } = {}) {
  const workdir = ctx.cwd;
  let config;
  try {
    config = landingConfig.loadTargetLandingConfig(workdir);
  } catch (error) {
    /* REPORT: the sweep is advisory — an unreadable policy means "no re-drive", never a run aborted
       before its first take */
    deps.progress(`parked re-drive sweep skipped (${error && error.code ? error.code : 'unexpected'})`);
    return emptyParkedRedrive();
  }
  const targetTip = revParseOrNull(workdir, deps.branchRef(config.target));
  if (!targetTip) return emptyParkedRedrive();
  const result = parkedRedrive.sweepParkedRedrive({
    root: ctx.root, cwd: workdir, target: config.target, targetTip, limit,
  });
  if (result.redriven.length) {
    deps.progress(`re-drove ${result.redriven.length} parked job(s) whose target moved on`);
  }
  if (result.surfaced.length) {
    deps.progress(`parked re-drive exhausted for ${result.surfaced.length} job(s); see \`land status\``);
  }
  return result;
}

// A train whose LANDING was refused — by a moving target
// (`cas_lost`) or by a checkout holding local changes (`target_dirty`). Neither is a failure of the
// members: every one of them goes back to the queue and the next drain iteration rebuilds the chain
// on the target as it is now.
//
// A `target_dirty` refusal REPEATED here is the batch form of the rule: after a PASS, it is a HOLD, not a
// failure — every member goes back to the queue carrying the PASS evidence and the paths git named,
// the take skips them until those paths are clean, and the cached PASS lands them with no new gate.
// `LAND_TARGET_DIRTY_HOLD=0` (`queue.holdTargetDirty` returns null) keeps the earlier requeue
// byte for byte. A `cas_lost` is never a hold — the target MOVED, which is the queue's own race, and
// the next round rebuilds on the new tip exactly as before. Nothing here touches the checkout, and
// the progress lines never say a held job FAILED (the submitter is told by rewake-watch).
function requeueRefusedTrain(ctx, members, error, { batchId, attempt, built, gateLog, gate, verdict = 'PASS' }) {
  const ids = members.map((member) => member.id);
  if (error.code === 'target_dirty') {
    const paths = Array.isArray(error.paths) ? error.paths : [];
    const held = members
      .map((member) => queue.holdTargetDirty(ctx.root, member.id, {
        paths,
        verdict,
        base: built ? built.base : null,
        tree: built ? built.tree : null,
        train: built ? built.train : null,
        gateLog,
        gate,
      }))
      .filter(Boolean);
    if (held.length) {
      deps.progress(`batch ${batchId}: target_dirty (${paths.join(', ')}); ${held.length} member(s) HELD — the PASS is cached, so they land automatically once those paths are clean; do not resubmit`);
      return { jobs: [], bisect: null };
    }
  }
  deps.progress(`batch ${batchId}: ${error.code}; requeueing ${members.length} member(s)`);
  queue.requeueHalf(ctx.root, members, { batchId, attempt: attempt + 1, batchMembers: ids });
  return { jobs: [], bisect: null };
}

module.exports = { configure, settleContainedMembers, sweepBlockedContained, sweepSupersededHeld, sweepParkedRedrive, requeueRefusedTrain };
