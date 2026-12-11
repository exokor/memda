'use strict';
// The verifier walks FORWARD in bounded milestones.
//
// THE PROBLEM. `verifierDue` sets `due.tip` to the target's NEWEST tip and
// `due.base` to the fence, so the verify range is `validated..tip`: while the fence is held, every
// run is BROADER than the one before it. Each run covers a growing range of changed files and
// spends a large total in gate time, several of them reaching the gate cap — and when the fence
// never advances, the next run starts even wider. A cut
// (fail-fast) run never advances by design, so the loop only ever gets worse.
//
// WHAT THIS MODULE DECIDES. One question — "how far past V can ONE gate reach?" — answered as
// the tip of the longest PREFIX of the landed first-parent steps whose combined selection stays
// inside a file budget, at least one step. `narrowDue` hands that back as a `due` with a narrower
// `tip`. It changes WHICH TIP is verified, never HOW a verdict is judged: `runVerifier` still gates
// `due.tip` with `base = due.base`, a PASS still advances the fence to the gated tip through the
// existing `advanceValidated`, and the truth table in `fence-decision.js` is untouched. A red step
// is localized to its milestone instead of being buried in one very large run.
//
// NO INVENTED NUMBERS (a hard rule). The budget below is in the gate planner's OWN units and
// comes from measurement: `LAND_VERIFY_MILESTONE_FILES` default 200, sized from the CTM selection of
// gate plans on this box — most land in the low band, few in the middle (the valley),
// the rest above. 200 sits in that valley: a narrow landed step stays inside ONE milestone, a broad
// step becomes a milestone of its own.
//
// The selection count comes from the GATE'S OWN PLANNER (`tools/test-plan.js`), never from a second
// implementation of selection: `merge-delta.js` already owns the one registered planner child in
// `lib/` (`runPlanner`, exempted in `lib/main-thread-lint-exemptions.json`), and this module reuses
// it. Everything the planner needs beyond argv (`countSelection`, the step list, the verdict/proof
// readers) is injectable so the unit tier drives the ring with no child process at all.

const fs = require('fs');
const path = require('path');
const { boolFlag, intFlag } = require('../env-flags');
const { git, runGitRaw, gitFailed, landingError, commonDir, revParse, isAncestor } = require('./git');
const { loadTargetLandingConfig, gatesHash } = require('./config');
const train = require('./train');
const mergeDelta = require('./merge-delta');
const gate = require('./gate');
const proof = require('./proof');
const fenceStatus = require('./fence-status');
const state = require('./state');
// CONDITION 3 reuses
// `verify-quarantine.js#landedQuarantineSteps`, and the ONE landed-step bound (`REPAIR_SCAN_MAX`) is
// DEFINED there. The dependency runs one way — verify-milestone requires verify-quarantine, never the
// reverse — so no require cycle exists for the dependency lint to ratchet on.
const { REPAIR_SCAN_MAX, landedQuarantineSteps } = require('./verify-quarantine');

// The budget's flag and its measured default — see the header for the provenance of 200.
const MILESTONE_FILES_FLAG = 'LAND_VERIFY_MILESTONE_FILES';
const MILESTONE_FILES_DEFAULT = 200;
// The kill switch: `LAND_VERIFY_MILESTONE=0` restores today's `due.tip = main tip` exactly.
const MILESTONE_FLAG = 'LAND_VERIFY_MILESTONE';

// The ONE reusable probe worktree, moved to whatever prefix is being measured
// (`train.trainDirFor(trainsRoot, 'milestone')` → `<trains>/land-milestone`). It shares the trains
// root, the prune/lock rules and the cache-path links the gate itself uses, and is removed however
// the pick ends.
const PROBE_TRAIN_ID = 'milestone';

// The CTM project id in the planner's own report (`[test-gate] plan ctm: N of M selected`).
const CTM_PROJECT = 'ctm';

/**
 * `LAND_VERIFY_MILESTONE_FILES` — read per call (nothing cached at module scope), a POSITIVE
 * integer, default 200. Anything else (unset, non-numeric, 0, negative) is the default: a budget of
 * zero files would make every milestone one step, i.e. a full gate per landed commit.
 */
function milestoneFiles() {
  const value = intFlag(MILESTONE_FILES_FLAG, MILESTONE_FILES_DEFAULT);
  return Number.isInteger(value) && value > 0 ? value : MILESTONE_FILES_DEFAULT;
}

/** The switch — ON unless `LAND_VERIFY_MILESTONE=0` (`boolFlag` owns the truthiness spelling). */
function milestoneEnabled() {
  return boolFlag(MILESTONE_FLAG, true);
}

/**
 * The landed steps after `validated`, up to `tip`, OLDEST FIRST: `git rev-list --first-parent
 * --ancestry-path --reverse validated..tip`. First-parent only, because a merge commit's second parent
 * is another lane's history, not a landed step of this target. Ancestry-path, because `validated` can
 * join main through a merge's SECOND parent: without it the range also lists older first-parent steps
 * that do not descend from `validated`, and the gate refuses them ("--plan-base … is not an ancestor
 * of HEAD", the false code red of). Throws `git_failed` for an unreadable range —
 * the caller turns that into "no narrowing", never into a failed verify.
 */
function listSteps(cwd, validated, tip) {
  if (!cwd || !validated || !tip) return [];
  const lines = (out) => out.split('\n').map((line) => line.trim()).filter(Boolean);
  // The two flags are NOT combined in one walk: with `--first-parent`, `--ancestry-path` only sees the
  // first-parent chain, so when `validated` sits two or more hops down a merge's second-parent line
  // nothing on that chain is marked as its descendant and the walk lists ZERO steps (git 2.43:
  // a validated tip that joined main through a merge's second parent several hops deep
  // would otherwise fall back to the whole validated..tip range and hit the gate cap). Instead: the
  // descendants of `validated` come from a full ancestry-path walk, and the steps are the first-parent
  // commits in that set, oldest first.
  const descendants = new Set(lines(git(cwd, ['rev-list', '--ancestry-path', `${validated}..${tip}`])));
  return lines(git(cwd, ['rev-list', '--first-parent', '--reverse', `${validated}..${tip}`]))
    .filter((commit) => descendants.has(commit));
}

/**
 * N for one planner output — the number the gate itself prints as `plan ctm: N of M selected`
 * (`selectedByProject.ctm`, the planner's own count of `run` rows for this project). A BROAD plan
 * (`fallback: true`) marks its rows `scheduled-broad-lane` and reports 0 selected, so it is read as
 * the whole CTM inventory instead: a range the planner could not narrow must never look cheap.
 * Throws when the output carries neither number — the caller records "unmeasurable" and keeps
 * today's behaviour.
 */
function ctmSelectionCount(plan) {
  if (!plan || typeof plan !== 'object') throw landingError('milestone_plan_invalid', 'milestone planner returned no plan');
  if (plan.fallback === true) {
    const inventory = plan.inventorySizes ? Number(plan.inventorySizes[CTM_PROJECT]) : NaN;
    return Number.isFinite(inventory) ? inventory : Number.POSITIVE_INFINITY;
  }
  const selected = plan.selectedByProject ? Number(plan.selectedByProject[CTM_PROJECT]) : NaN;
  if (!Number.isFinite(selected)) {
    throw landingError('milestone_plan_invalid', 'milestone planner output carries no ctm selection count');
  }
  return selected;
}

/**
 * The production counter: `countSelection(base, tip)` runs the gate's planner over `base...tip`.
 *
 * The planner diffs `base...HEAD` of its `--root` (`tools/test-plan.js#changedFiles`), so measuring a
 * PREFIX range — a milestone tip that is an ancestor of the current tip — needs a checkout AT that
 * prefix. That checkout is the landing queue's own plumbing, not a second mechanism: ONE reusable
 * detached worktree under the trains root (`train.addTrainWorktree`, which prunes a leftover one by
 * name first), moved onto each prefix with `git checkout --detach`, with the configured cache paths
 * linked in (`train.linkCachePaths`) exactly as `gate.runGate` does before it plans a train — the
 * planner resolves `acorn` from the tree it lives in, so an unlinked probe tree cannot plan at all.
 *
 * Every failure here (no config, no worktree, planner refused, unparseable output) THROWS: the
 * caller (`pickMilestone`/`narrowDue`) records it and keeps today's `validated..tip`, which is a
 * worse verify, never a wrong one.
 */
function createPlannerCounter(cwd, deps = {}) {
  const runPlanner = deps.runPlanner || mergeDelta.runPlanner;
  const config = deps.config || loadTargetLandingConfig(cwd);
  const trainsRoot = deps.trainsRoot || train.trainsRoot(cwd, commonDir(cwd)).dir;
  const dir = train.trainDirFor(trainsRoot, PROBE_TRAIN_ID);
  const cachePaths = Array.isArray(config.cachePaths) ? config.cachePaths : [];
  let ready = false;
  return {
    async count(base, tip) {
      if (!ready) {
        train.addTrainWorktree(cwd, dir, tip, PROBE_TRAIN_ID);
        train.linkCachePaths(dir, cwd, cachePaths);
        ready = true;
      } else {
        const args = ['checkout', '--detach', tip];
        const res = runGitRaw(dir, args);
        if (res.status !== 0) throw gitFailed(dir, args, res);
      }
      const result = await runPlanner({ trainDir: dir, base });
      if (!result || !result.ok) {
        throw landingError('milestone_plan_failed', `milestone planner: ${(result && result.detail) || 'no result'}`, { base, tip });
      }
      return ctmSelectionCount(result.plan);
    },
    close() {
      if (!ready) return;
      ready = false;
      train.removeTrainWorktree(cwd, dir);
    },
  };
}

/**
 * The milestone pick: the tip of the longest PREFIX of `steps` whose combined
 * selection `validated..step` is ≤ `maxFiles`, and always at least ONE step — a single landed step
 * that alone costs more than the budget is its own milestone, never a zero-step answer that would
 * leave `due.tip` at the main tip.
 *
 * `countSelection(base, tip)` is the planner probe. Probes are cached and the search is exponential
 * (1, 2, 4, 8, …) followed by a binary search between the last fitting and the first failing prefix,
 * so the planner runs O(log steps) times — never once per step. Exactly ONE step never calls it.
 *
 * NO PICK EXCEEDS THE BUDGET. The pick is the budget-fitting prefix, and
 * a RED milestone's growth is capped by that same budget instead of overriding it. Until
 * the fix, `Math.max(lo, 2 × failedPrefix)` let a red double the pick past the budget; on a long red
 * train that grew unboundedly into one very large gate run.
 * The one exception is deliberate and bounded to a single step: when the budget admits nothing past a
 * red prefix, the pick advances exactly ONE step past it so the walk cannot re-pick the same tree
 * forever (see `count` below).
 *
 * Returns `{ tip, steps, of, files, reason }`: the milestone tip, how many steps it covers, how many
 * the range had, the selection it measured, and — only when the range could not be measured — why.
 * An unmeasurable range answers `tip` (today's behaviour) with a `reason`.
 */
async function pickMilestone({ cwd, validated, tip, maxFiles = milestoneFiles(), countSelection, steps = null, pastTip = null }) {
  let probe = { at: countSelection || null, close: () => {} };
  let of = 0;
  try {
    const chain = steps || listSteps(cwd, validated, tip);
    of = chain.length;
    if (of === 0) return { tip, steps: 0, of: 0, files: null, reason: 'no_steps' };
    // STEP PAST A RED MILESTONE (bounded): `pastTip` is a milestone the last
    // run on this same V proved red with named identities. The fence only needs SOME later step's tree
    // to pass, and a pick that only ever reads the file budget re-picks the same red prefix forever
    // (a red milestone whose lint main had already fixed would otherwise be re-picked forever).
    // So the walk steps PAST the failed prefix — but the step (`minSteps` = 2 × the failed
    // prefix) is CAPPED by the same budget the rest of the pick obeys, so a red can never inflate the
    // milestone past what one budgeted gate run admits (the pre-fix `Math.max(lo, minSteps)` let the
    // doubling override the budget and run away — see the module/handler comment and `count` below).
    const failedAt = pastTip ? chain.indexOf(pastTip) : -1;
    const minSteps = failedAt >= 0 ? Math.min(of, 2 * (failedAt + 1)) : 1;
    if (of === 1) return { tip: chain[0], steps: 1, of, files: null };
    if (!probe.at) probe = probeCounter(cwd);
    const measured = new Map();
    const at = async (n) => {
      if (!measured.has(n)) measured.set(n, await probe.at(validated, chain[n - 1]));
      return measured.get(n);
    };
    const fits = async (n) => (await at(n)) <= maxFiles;
    let lo = (await fits(1)) ? 1 : 0; // the longest prefix known to fit
    let hi = lo === 0 ? 1 : 0; // the shortest prefix known not to fit (0 = none found)
    for (let n = 2; hi === 0; n *= 2) {
      const k = Math.min(n, of);
      // eslint-disable-next-line no-await-in-loop
      if (await fits(k)) {
        lo = k;
        if (k === of) break;
      } else {
        hi = k;
        break;
      }
    }
    while (hi !== 0 && hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      // eslint-disable-next-line no-await-in-loop
      if (await fits(mid)) lo = mid; else hi = mid;
    }
    // The largest step the walk's OWN budget admits, floored at one step — a single over-budget
    // step is still one step. `lo` is the longest fitting prefix the search above already measured, so
    // the cap reuses that one number rather than deriving a second rule.
    const budgetSteps = Math.max(lo, 1);
    // A red's growth is CAPPED by the budget (`Math.min`, never the old `Math.max`): the doubling is an
    // optimisation for reaching the tip quickly, not a licence to exceed the budget that makes a
    // milestone bounded. With no red the pick is simply the budget-fitting prefix, unchanged.
    let count = failedAt >= 0 ? Math.min(minSteps, budgetSteps) : budgetSteps;
    // PROGRESS FLOOR — the invariant that keeps the walk terminating: with a red, the pick must be
    // STRICTLY past the failed prefix `R = failedAt + 1`, because a pick at or before it can be the
    // very tree that just FAILed, re-picked for ever (the livelock the 2 × comment describes). The cap
    // above already clears the red (`count = min(minSteps, budgetSteps) > R`) whenever the red is not
    // the last step AND `budgetSteps > R`; only when the budget admits nothing past the red does this
    // floor bind, and it then advances exactly ONE step past it. `failedAt` strictly increases run over
    // run, so the walk reaches the tip, `chain[of-1]`, in at most `of` red runs — no livelock. (If the
    // red IS the last step there is nothing past it to pick; the same prefix is returned and `narrowDue`
    // turns a re-picked already-FAILed tree into a whole-range verify.)
    if (failedAt >= 0 && count <= failedAt + 1) count = Math.min(of, failedAt + 2);
    return { tip: chain[count - 1], steps: count, of, files: await at(count), ...(failedAt >= 0 ? { pastRed: pastTip } : {}) };
  } catch (error) {
    /* REPORT: an unmeasurable range keeps today's `validated..tip` — a broad verify, never a wrong
       one — and the reason travels with it so `land status` can name why the ring did not narrow */
    return { tip, steps: 0, of, files: null, reason: `count_selection_failed: ${messageOf(error)}` };
  } finally {
    probe.close();
  }
}

/**
 * The milestone the last verifier run on THIS fence proved red, from its observation
 * (`fence-state.json`, written by `noteFenceObservation`): same `validated`, verdict FAIL, and at
 * least one named identity. A FAIL that names nothing (gate timeout, no verdict) is infrastructure,
 * not a red the walk may step past, so it answers null and the same milestone runs again.
 */
function redMilestone(observation, validated) {
  if (!observation || observation.validated !== validated || observation.lastVerdict !== 'FAIL') return null;
  if (!Array.isArray(observation.identities) || observation.identities.length === 0) return null;
  return observation.tip || null;
}

function probeCounter(cwd) {
  const counter = createPlannerCounter(cwd);
  return { at: (base, tip) => counter.count(base, tip), close: () => counter.close() };
}

// --- THE RULE ------------------------------------------------------------------------------
//
// THE DEFECT. `pickMilestone` picks the longest prefix of `V..tip` the planner still calls
// narrow. A prefix can end early: the planner falls back to `mode: broad` for every
// range containing a GATE-INFRASTRUCTURE change (`tools/curated-browser-membership.js` first differs from
// V early on), and a broad plan reports the whole CTM inventory, so `fits(n)` is
// false from that step on. `budgetSteps` is then small, `count = Math.min(minSteps, budgetSteps)`, and the
// PROGRESS FLOOR takes over: `count = failedAt + 2` — exactly ONE first-parent step past the last red.
// A red that never advances V therefore walks ONE step per run while main lands
// several steps in the same window: the verifier gates a tip hours and many first-parent
// steps behind the newest tip, and main's own released quarantines (which the narrowed tree predates)
// fail the run. The fence can never reach main.
//
// THE RULE. Narrowing must never pick a tip that is missing what landed IN RESPONSE to the last FAIL:
//
//   1. STALE FENCE. If the fence has been stale for longer than ONE MEASURED VERIFY PERIOD, verify
//      main's newest tip. The period is MEASURED, never a constant: the median `seconds` of the
//      newest `{event:'verify'}` rows in `<root>/metrics/*.jsonl` (the same store `stats.readMetrics`
//      reads for `land stats`). No history -> no period -> the condition cannot hold. Staleness is
//      read from the observation's `since`, and — because `since` is `null` on the ADVANCED branch's
//      record, the state the run after an advance reads — from the record's own `advancedAt`.
//   2. A LANDED FIX THE NARROWED TIP LACKS. If the fence's last verdict is FAIL and either
//      (a) any fix request FOR THAT VERDICT — open or closed — names a landed commit the picked
//      milestone does not contain (`<root>/fix-requests/*.json`, read-only), or
//      (b) any landed first-parent step between the fence and main's newest tip that the picked
//      milestone does not contain touches a file the FAIL's `test` identities name (the commit graph
//      arm — a plain landed repair with no fix request, which is what the real fix was),
//      verify main's newest tip.
//
// Narrowing keeps its real job — isolating a culprit inside a long FRESH range — whenever neither
// condition holds. Nothing else about the pick changes.
const VERIFY_METRIC_EVENT = 'verify';
// How many of the newest verify rows the period is measured over. A median over a bounded sample is
// robust to the 7-second EARLY FAIL rows a red produces, which a mean would drag down.
const VERIFY_PERIOD_SAMPLE = 20;
const FIX_REQUESTS_DIR = 'fix-requests';

/**
 * ONE MEASURED VERIFY PERIOD, in ms — the median duration of the newest `VERIFY_PERIOD_SAMPLE`
 * `{event:'verify'}` rows with a finite, positive `seconds` field (the wall time the gate reported).
 * `null` when the store carries no such row: the caller then cannot claim staleness at all, which is
 * the honest answer for a repository that has never verified anything.
 */
function measuredVerifyPeriodMs(rows, sample = VERIFY_PERIOD_SAMPLE) {
  const seconds = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.event === VERIFY_METRIC_EVENT)
    .map((row) => Number(row.seconds))
    .filter((value) => Number.isFinite(value) && value > 0)
    .slice(-sample)
    .sort((a, b) => a - b);
  if (!seconds.length) return null;
  const mid = Math.floor(seconds.length / 2);
  const median = seconds.length % 2 ? seconds[mid] : (seconds[mid - 1] + seconds[mid]) / 2;
  return median * 1000;
}

/**
 * How long THIS fence has been stale (ms); `null` when unknowable.
 *
 * `since` — the observation's own "V was first seen on a target that had moved past it" stamp — is the
 * exact clock whenever it is present, so it is preferred. It is NOT present on the state the writer's
 * ADVANCED branch leaves (`fence-status.js`: `since: null`, `advancedAt` set), which is exactly the
 * state the run immediately after an advance reads — and that is the only kind of run that follows a
 * red the fence just absorbed. Reading `since` alone made CONDITION 1 structurally unreachable there;
 * the record's own `advancedAt` (WHEN V was moved onto the tip it gated) fills the gap.
 *
 * `advancedAt` is an UPPER bound on staleness, never a lower one: V cannot have been behind before it
 * was V. The direction is deliberate — the condition fires only once the fence is at least one whole
 * MEASURED period old, so a fresh advance (seconds ago) still narrows exactly as before, while a fence
 * that has sat at V for longer than a verify period while main moved on is the stall this condition
 * exists to catch.
 */
function fenceStaleMs(observation, validated, now) {
  if (!observation || observation.validated !== validated) return null;
  const since = Date.parse(observation.since || '');
  const advancedAt = Number(observation.advancedAt);
  const from = Number.isFinite(since) ? since : (Number.isFinite(advancedAt) ? advancedAt : NaN);
  if (!Number.isFinite(from)) return null;
  const age = now - from;
  return age > 0 ? age : null;
}

/** The landed commits a fix request names: `members: ['commit-<sha>']`, plus a close's `fixCommit`. */
function landedCommitsOf(record) {
  const out = [];
  for (const member of Array.isArray(record && record.members) ? record.members : []) {
    const match = /^commit-([0-9a-f]{7,40})$/.exec(String(member));
    if (match) out.push(match[1]);
  }
  const claimed = record && record.closed && typeof record.closed === 'object' ? record.closed.fixCommit : null;
  if (typeof claimed === 'string' && /^[0-9a-f]{7,40}$/.test(claimed)) out.push(claimed);
  return out;
}

/**
 * Is this fix request "for that verdict"? The observation names the FAIL it left behind by `tip` (the
 * gated milestone) and, when the run held, by `holdJobId` (`verify-<target>-<tip12>`); a request
 * carries the verifier tip it was opened for, or the job it blames. Either match counts, so a record
 * written before `verifierTip` existed still answers.
 */
function fixRequestForVerdict(record, observation) {
  if (!record) return false;
  if (observation.tip && record.verifierTip === observation.tip) return true;
  if (observation.holdJobId && record.culpritJobId === observation.holdJobId) return true;
  return Boolean(observation.holdJobId) && record.quarantineJobId === observation.holdJobId;
}

/**
 * The first landed commit a fix request for this FAIL names that `tip` does NOT contain, or `null`.
 * A containment probe that cannot answer counts as "not contained" — the conservative direction, which
 * verifies main's newest tip rather than certifying a tree the repair may sit outside.
 */
function landedFixMissingFrom(cwd, observation, tip, requests, probe = isAncestor) {
  if (!observation || observation.lastVerdict !== 'FAIL' || !tip) return null;
  for (const record of Array.isArray(requests) ? requests : []) {
    if (!fixRequestForVerdict(record, observation)) continue;
    for (const commit of landedCommitsOf(record)) {
      let contained = false;
      try {
        contained = Boolean(probe(cwd, commit, tip));
      } catch (error) {
        /* REPORT: an unreadable pair (unknown object, no git) is "cannot prove containment", which
           keeps the run on main's newest tip — never a throw out of a verdict about the fence */
        contained = false;
      }
      if (!contained) return { commit, id: record.id || null };
    }
  }
  return null;
}

// --- CONDITION 2's COMMIT-GRAPH ARM ----------------------------------------------------------------
//
// WHY IT IS NEEDED. CONDITION 2 as first written asked the
// fix-request store, and the store was empty: a needed repair —
// a plain
// landed commit, not a fix request — has an observation that comes from an ADVANCE
// (`holdJobId: null`, `tip` = the fence itself). The arm was blind to it BY CONSTRUCTION, so the run
// re-gated the one-step tree, re-failed the same contract case, and V never reached main.
//
// THE ARM READS THE COMMIT GRAPH. A first-parent step between the fence and main's newest tip that
// touches a file the last FAIL's identities NAME is a landed repair for that FAIL; if the picked
// milestone does not contain it, the pick is a tree the repair sits outside of, so verify main's newest
// tip. `test` identities carry the failing test's repo path in their key (`kind\u0000phase\u0000path`);
// `phase`/`lint` identities name a phase or a command, not a file, and contribute nothing.

// How many steps past the pick the arm examines, NEWEST first: the bound is `REPAIR_SCAN_MAX`, defined in
// `./verify-quarantine` (moved there so the dependency runs one way). A repair for the FAIL that
// just happened is a recent landed commit, so the newest steps are the ones that can hold it; the bound
// keeps one verifier run from spawning a git process per commit on a fence hundreds of steps behind.
// The extensions a test module can carry. A test's fixture directory sits BESIDE the file and drops the
// extension (`tests/x.test.js` ↔ `tests/x.test/`), so a repair that rewrites `tests/x.test/init/03.js`
// is a repair of `tests/x.test.js`.
const TEST_FILE_EXT = /\.(?:c|m)?js$/;

/** The repo paths the FAIL's `test` identities name (`kind\u0000phase\u0000path` keys; nothing else). */
function identityFilePaths(identities) {
  const out = [];
  for (const key of Array.isArray(identities) ? identities : []) {
    if (typeof key !== 'string') continue;
    const parts = key.split('\u0000');
    if (parts[0] !== 'test' || parts.length < 3 || !parts[2]) continue;
    out.push(parts[2]);
  }
  return out;
}

/** Does a landed commit's changed path `changed` belong to the test module at `named`? */
function pathNamedBy(changed, named) {
  const rel = String(changed || '');
  const file = String(named || '');
  if (!rel || !file) return false;
  if (rel === file || rel.startsWith(`${file}/`)) return true;
  const root = file.replace(TEST_FILE_EXT, '');
  return root !== file && (rel === root || rel.startsWith(`${root}/`));
}

/**
 * The paths a commit brought to the target branch: its delta against its FIRST parent. A merge's
 * first-parent delta is exactly what that landed step added to main, which a bare `git show --name-only`
 * omits for every merge — and this repository lands by merge. Read-only; an unreadable commit (a root,
 * an object the repository does not have) answers `[]`, never a throw.
 */
function defaultChangedFiles(cwd, sha) {
  const res = runGitRaw(cwd, ['diff', '--name-only', '-z', `${sha}^1`, sha]);
  if (res.status !== 0) return [];
  return res.stdout.split('\u0000').filter(Boolean);
}

/**
 * CONDITION 2's commit-graph arm: the newest landed first-parent step between the fence and main's newest
 * tip that the picked milestone LACKS and that touches a file the last FAIL's identities name.
 *
 * `chain` is the full first-parent chain `V..tip` (`due.tip`, main's newest tip) OLDEST first, so the
 * steps beyond the pick are exactly `chain.slice(pickSteps)` — "outside the narrowed tip" without a
 * second graph walk. `readChangedFiles(cwd, sha)` is injectable (the unit tier drives the arm with no
 * repository); its default is a read-only `git diff`. Returns `{commit, path}`, or `null` when there is
 * no FAIL, no named test file, no chain, or no landed step outside the milestone that touches one.
 */
function landedRepairMissingFrom(cwd, observation, { chain, pickSteps } = {}, readChangedFiles = defaultChangedFiles) {
  if (!observation || observation.lastVerdict !== 'FAIL') return null;
  const named = identityFilePaths(observation.identities);
  if (!named.length) return null;
  const beyond = Array.isArray(chain) ? chain.slice(Math.max(0, Number(pickSteps) || 0)) : [];
  if (!beyond.length) return null;
  // Newest first: the repair that answers THIS FAIL landed most recently, so the common case answers
  // after one read and the bound above only bites on a fence that has fallen far behind.
  for (const commit of beyond.slice(-REPAIR_SCAN_MAX).reverse()) {
    let changed = null;
    try {
      changed = readChangedFiles(cwd, commit);
    } catch (error) {
      /* REPORT: a step whose delta cannot be read is not evidence of a repair — the scan moves on and
         the run narrows exactly as it did before; a git read never becomes a verdict about the fence */
      continue;
    }
    const hit = (Array.isArray(changed) ? changed : []).find((rel) => named.some((name) => pathNamedBy(rel, name)));
    if (hit) return { commit, path: hit };
  }
  return null;
}

/**
 * The landed first-parent chain `V..tip`, or `null` when git cannot read the range. `pickMilestone`
 * calls `listSteps` itself when handed `null` and turns a throw into "no narrowing", so hoisting the
 * read here — CONDITION 2's commit-graph arm needs the same chain the pick used — never turns an
 * unreadable range into a failed verify.
 */
function readSteps(cwd, validated, tip) {
  try {
    return listSteps(cwd, validated, tip);
  } catch (error) {
    /* REPORT: an unreadable range is "no chain"; the pick re-reads it and reports the reason on
       `due.milestone`, and the graph arm simply does not run */
    return null;
  }
}

/** The verify rows behind the measured period (`stats.readMetrics` — one metrics store, no second one). */
async function readVerifyRows(root, deps) {
  if (!root) return [];
  const read = deps.readMetrics || require('./stats').readMetrics;
  const { rows } = await read(root);
  return rows || [];
}

/**
 * Every fix request under `<root>/fix-requests/`, oldest filename first — the SAME directory
 * `lib/landing/fix-request.js` owns, read here with `fs.promises` (CTM's main thread bans sync fs) and
 * read-only. A missing directory is an empty list and a torn file is skipped: one unreadable request
 * must never be the reason a run aborts, and never the reason it narrows either.
 */
async function readFixRequestRecords(root, deps) {
  if (!root) return [];
  if (typeof deps.readFixRequests === 'function') return (await deps.readFixRequests(root)) || [];
  const dir = path.join(root, FIX_REQUESTS_DIR);
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (error) {
    /* expected: no decision has ever written a fix request here — an empty list is the right answer */
    return [];
  }
  const records = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    try {
      records.push(JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8')));
    } catch (error) {
      /* REPORT: a dev-null read or a torn file loses ONE request; every other one still reads */
      continue;
    }
  }
  return records;
}

/**
 * At the verifier's own entry: narrow `due` onto a milestone.
 *
 * WHEN IT NARROWS: the flag is on, `due.base` (the fence, `validated`) is set, `due.tip` is not
 * already the validated tip, the pick is a strictly earlier commit with at least one step, and
 * neither of the two refusal conditions below holds.
 *
 * WHEN IT DOES NOT (returns `due` with `tip` UNCHANGED — main's newest tip — and a `reason` on
 * `due.milestone`): the flag is off, there is no fence to walk from, the whole range fits in
 * one milestone, the planner could not be reached, the fence has been stale for longer than one
 * measured verify period, or a landed fix for the fence's last FAIL sits outside the picked milestone.
 *
 * `cachedPass` is recomputed for the MILESTONE tree with the same two readers `verifierDue` uses for
 * the tip (`gate.readCachedVerdict` and `proof.readTreeProof`) — the tip's verdict is a verdict about
 * the tip's tree and must never be replayed onto a different one. Both readers are injectable
 * (`deps.readCachedVerdict`/`deps.readTreeProof`) so the unit tier exercises the milestone tree's
 * own lookup. `deps.readMetrics`/`deps.readFixRequests`/`deps.now` drive the two conditions the
 * same way, so the unit tier reaches them with no repository and no child process.
 */
async function narrowDue(ctx, due, deps = {}) {
  if (!due || !milestoneEnabled()) return due;
  // The full tip's tree already PASSed: accepting that cached verdict advances V to the newest tip at
  // no cost, which no milestone can beat.
  if (due.cachedPass) return due;
  const validated = due.base || null;
  const cwd = ctx && ctx.cwd;
  if (!validated || !due.tip || !cwd || validated === due.tip) return due;
  const observation = ((deps.readFenceState || fenceStatus.readFenceState)(ctx.root)) || null;
  const refused = (reason) => ({ ...due, milestone: { steps: 0, of: 0, files: null, reason } });
  // CONDITION 1 — the stale fence. Decided BEFORE the pick, because it does not depend on one: a fence
  // older than one measured verify period gets main's newest tip whatever the planner would have said.
  try {
    const period = measuredVerifyPeriodMs(await readVerifyRows(ctx.root, deps));
    const stale = fenceStaleMs(observation, validated, Number.isFinite(deps.now) ? deps.now : Date.now());
    if (period && stale && stale > period) {
      return refused(`stale_fence: ${Math.round(stale / 1000)}s stale > measured verify period ${Math.round(period / 1000)}s`);
    }
  } catch (error) {
    /* expected: an unreadable metrics store cannot prove staleness — the condition does not hold, the
       run narrows exactly as it did before, and a metrics read never throws out of a verdict about
       the fence */
  }
  // The landed chain `V..due.tip`, read ONCE: `pickMilestone` picks from it and CONDITION 2's
  // commit-graph arm asks it which steps the pick left out. `null` when unreadable — the pick then
  // re-reads it itself and reports the reason, exactly as it did before.
  const chain = deps.steps || readSteps(cwd, validated, due.tip);
  let pick = null;
  try {
    pick = await pickMilestone({
      cwd,
      validated,
      tip: due.tip,
      maxFiles: milestoneFiles(),
      countSelection: deps.countSelection,
      steps: chain,
      pastTip: redMilestone(observation, validated),
    });
  } catch (error) {
    /* REPORT: a pick that threw is the same non-answer as a pick that failed to measure — today's
       range stands, and the reason travels on `due.milestone` rather than aborting the verify */
    pick = { tip: due.tip, steps: 0, of: 0, files: null, reason: `milestone_failed: ${messageOf(error)}` };
  }
  if (!pick || pick.steps <= 0 || pick.tip === due.tip) {
    if (!pick || !pick.reason) return due;
    return { ...due, milestone: { steps: 0, of: pick.of || 0, files: null, reason: pick.reason } };
  }
  // CONDITION 2 — a landed fix the PICKED milestone does not contain. Checked after the pick, because
  // "does not contain" is a question about the picked tip; a hit discards the narrowing wholesale. Both
  // arms are asked: the fix-request store (a request names the commits it is about) and, when that store
  // is silent, the COMMIT GRAPH (a plain landed commit touching a test the FAIL named IS the repair —
  // the shape, where no fix request existed at all).
  try {
    const requests = await readFixRequestRecords(ctx.root, deps);
    const missing = landedFixMissingFrom(cwd, observation, pick.tip, requests, deps.isAncestor);
    if (missing) return refused(`landed_fix_outside_milestone: ${String(missing.commit).slice(0, 12)} (fix request ${missing.id || 'unknown'})`);
    const repair = landedRepairMissingFrom(cwd, observation, { chain, pickSteps: pick.steps }, deps.changedFiles);
    if (repair) return refused(`landed_repair_outside_milestone: ${String(repair.commit).slice(0, 12)} (${repair.path})`);
    // CONDITION 3 — a landed QUARANTINE the picked milestone does not contain. A
    // quarantine-add commit is a LEDGER-only change (entries added under `tests/quarantine.json`), so
    // neither 2a (the fix-request store) nor 2b (a commit touching a test the FAIL named) can match it:
    // a pick that predates one re-runs identities main has ALREADY quarantined, and the run fails again.
    // The steps outside the pick are `chain.slice(pick.steps)`, which is exactly the range
    // `landedQuarantineSteps(cwd, pick.tip, due.tip)` walks. Unlike 2a/2b this is NOT gated on the last
    // verdict: the pick predates the quarantine whatever the fence recorded.
    //
    // `deps.landedQuarantineSteps` is the injection point (the unit tier needs no repository); its
    // default is the one helper in `./verify-quarantine`. That helper returns `[]` under
    // `LAND_VERIFY_QUARANTINE_AWARE=0`, so the kill switch turns this arm off too.
    const quarantineStepsOf = deps.landedQuarantineSteps || landedQuarantineSteps;
    const quarantine = quarantineStepsOf(cwd, pick.tip, due.tip, deps);
    if (quarantine && quarantine.length) {
      // The OLDEST quarantine the pick lacks — the first step on main past the pick that is one.
      return { ...due, milestone: { steps: 0, of: pick.of, files: null, reason: `landed_quarantine_outside_milestone: ${String(quarantine[0].commit).slice(0, 12)}` } };
    }
  } catch (error) {
    /* expected: unreadable fix requests cannot prove a landed fix is outside the milestone — the run
       narrows exactly as it did before, and a fix-request read never throws out of a verdict about
       the fence */
  }
  const revParseFn = deps.revParse || revParse;
  const readCachedVerdict = deps.readCachedVerdict || gate.readCachedVerdict;
  const readTreeProof = deps.readTreeProof || proof.readTreeProof;
  const tipTree = revParseFn(cwd, `${pick.tip}^{tree}`);
  const hash = gatesHash(due.config.gates);
  // A milestone whose tree ALREADY failed these gates is a verdict we hold, not a question: re-gating
  // it can only fail again, and because the pick is deterministic from the same fence it would be
  // re-picked forever while a later repair sits outside the budget (a fix request: several
  // FAIL runs of one commit after main carried the fix). Verify the whole range instead — it holds
  // the repair — and say why on `due.milestone`.
  const readFailedVerdict = deps.readFailedVerdict || defaultReadFailedVerdict;
  if (readFailedVerdict(ctx.root, tipTree, hash)) {
    return { ...due, milestone: { steps: 0, of: pick.of || 0, files: null, reason: `milestone_already_failed: ${String(pick.tip).slice(0, 12)}` } };
  }
  const cachedPass = readCachedVerdict(ctx.root, tipTree, hash) || readTreeProof(ctx.root, { tree: tipTree, gatesHash: hash });
  // `overBudget` is the disclosure half of the rule: the pick is the longest prefix the planner
  // still calls narrow, and the run's own plan base is the fence `V`, so a milestone whose own
  // selection is already over the budget plans a BROAD range — the run saved nothing, and
  // `land status` must say so rather than imply a narrowing it did not make.
  const overBudget = Number.isFinite(pick.files) && pick.files > milestoneFiles();
  const next = { ...due, tip: pick.tip, milestone: { steps: pick.steps, of: pick.of, files: pick.files, overBudget, ...(pick.pastRed ? { pastRed: pick.pastRed } : {}) } };
  if (cachedPass) next.cachedPass = cachedPass;
  else delete next.cachedPass;
  return next;
}

/** The tree's recorded verdict, when it is a FAIL under the same gates hash (gate.js verdict record). */
function defaultReadFailedVerdict(root, tree, hash) {
  if (!root || !tree || !hash) return null;
  const raw = state.readJsonSafe(gate.verdictFile(root, tree));
  return raw && raw.gatesHash === hash && raw.verdict === 'FAIL' ? raw : null;
}

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

module.exports = {
  MILESTONE_FILES_FLAG,
  MILESTONE_FILES_DEFAULT,
  MILESTONE_FLAG,
  milestoneFiles,
  milestoneEnabled,
  listSteps,
  ctmSelectionCount,
  createPlannerCounter,
  pickMilestone,
  redMilestone,
  narrowDue,
  // The two refusal conditions, exported so the unit tier drives them directly —
  // never a second implementation of the rule.
  measuredVerifyPeriodMs,
  fenceStaleMs,
  landedCommitsOf,
  fixRequestForVerdict,
  landedFixMissingFrom,
  // CONDITION 2's commit-graph arm and the pieces it is built from, exported for the same
  // reason: the unit tier drives the rule itself, never a second implementation of it.
  identityFilePaths,
  pathNamedBy,
  landedRepairMissingFrom,
  // `REPAIR_SCAN_MAX` now lives in
  // `./verify-quarantine` so the dependency runs one way; it is re-exported here unchanged so every
  // existing reader keeps its import path.
  REPAIR_SCAN_MAX,
};
