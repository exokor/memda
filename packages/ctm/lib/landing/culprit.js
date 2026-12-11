'use strict';
// The PREFIX CULPRIT SEARCH.
//
// A batch FAILs with NEW failure identities (identities base does not reproduce — the base check's work, done by
// `triage.js`). Blind halving then spends 4-30 minute gates looking for a member that a 1.4 s lint
// re-run names outright, and a ratchet PAIR (`m3` lowers a ceiling, `m5` adds over it) is exactly the
// case halving splits apart. So: rebuild the train's own cumulative prefixes T_j = base + m1..mj for
// j = 1..n-1 (T_n is the gate run that already failed), evaluate ONLY the new identities on each, and
// the first prefix that reproduces one of them names m_j.
//
// What this module deliberately does NOT own:
//   * the merge — `train.buildBatchTrain({ baseOid })` builds every T_j, so a prefix is the SAME
//     object graph the train the gate judged was built from (no second merge implementation);
//   * the lint runner and its violation-line comparison — `triage.rerunLintsInWorktree` +
//     `triage.lintClassification` (the base-check rule, read backwards: "this tree has every line the
//     train printed" means the tree reproduces the failure);
//   * the test rerun — `train.rerunOnBase`, the very call the base diagnosis makes, rooted at T_j.
//
// Bounds: `maxRuns` (LAND_CULPRIT_MAX_RUNS, default 8) counts EVALUATED PREFIXES; the
// budget is checked before every evaluation, so the search can never exceed it. An abort (`signal`)
// stops the loop and returns `budget` — no verdict, and the caller keeps its bounded fallback.
//
// Two fixes to the verdict, in one place each — `reproduces` is checked before `unproven` and is never
// downgraded by the rerun's case titles, and a TEST rerun is bounded by its TIER's own per-file ceiling
// plus a minute instead of by the lint timeout. The A/B/A interleave is deliberately NOT implemented:
// it spends extra reruns to learn what this scan already knows. The rule it follows: revert as soon as
// the scan is confident, rather than waiting on reruns to find out.

const path = require('path');

const train = require('./train');
const triage = require('./triage');
const lintCache = require('./lint-cache');
const failureIdentity = require('./failure-identity');
const git = require('./git');
// A candidate that changes NOTHING but isolated ledger files is never named a
// revert culprit — the ONE rule lives in `auto-revert.js`, read here so the scan agrees with `decide`.
const { isLedgerOnlyCommit } = require('./auto-revert');
const { commonDir } = git;
const { boolFlag, intFlag } = require('../env-flags');
// The per-tier per-file ceiling a test file's OWN runner enforces. The scan's outer
// bound has to sit above it, or the scan kills the rerun before the runner can reach a verdict.
//
// That table lives in the DEVELOPER test-environment module, which the PUBLIC PAYLOAD EXCLUDES
// (see packages/ctm/lib/tier-constants.js's header), so it is reached ON FIRST USE and a
// `MODULE_NOT_FOUND` is `null` -- the idiom the shared export loader, `gate.js` and `warm.js`
// already follow. It must be lazy: a module-scope load would throw while this module is being
// evaluated, which is exactly the boot abort this guards against, and `tools/check-public-runtime-closure.js` now
// refuses that shape. The landing scan is a tools-checkout owner operation, so the module is present
// wherever this function is really called; a runtime snapshot without the repo-root script directory
// gets `null` and `evaluatesOn` SKIPS the rerun (its `unproven` verdict, "this tree judged nothing")
// instead of the scan dying on a bound nobody could derive.
function loadFileTimeoutMsFor() {
  try {
    return require('../../../../tools/lib-test-env').fileTimeoutMsFor; // export: optional
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root script directory — no
       per-file ceiling table, so no rerun can be bounded; the caller reports the skip */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error; // RETHROW: a module that IS present but throws while loading is a real failure
  }
}

const DEFAULT_MAX_RUNS = 8;

// Headroom over a test file's own per-file ceiling. The runner kills the file
// at `TIER_FILE_TIMEOUT_MS[tier]` (300 s for an integration file) and still has to write its receipt and
// print its summary; 60 s is the margin.
const TEST_RERUN_HEADROOM_MS = 60_000;

// The rule says "linear for n ≤ 8, binary search over j otherwise". A linear scan of the 8-member ratchet
// case is FIVE runs — T_5 is the fifth probe — which is over the ≤ 4-run bound, so the
// threshold here is the run budget, not the batch size: linear while it can cost at most
// LINEAR_MAX_PREFIXES runs (n ≤ 5), binary above (≤ ⌈log₂(n-1)⌉ runs). Both are the same search; the
// binary one is simply the one that keeps its cost under the stated bound.
const LINEAR_MAX_PREFIXES = 4;

// The identity kinds a tree can be RE-RUN for: a lint command (`tools/lint-parallel.js`'s own spelling) or
// one test file (`run-hermetic`/`run-test-suite.js`). A `phase`-only identity is not runnable until
// `tools/test-gate.sh` grows a phase selector, so it is never a verdict about a member. One set,
// read by both the prefix scan (`findCulprit`) and the single-tree confirmation (`reproducesAt`), so
// the two can never disagree about which identities are runnable.
const RUNNABLE_KINDS = new Set(['lint', 'test']);

// On in source, off only when the operator says so (`LAND_CULPRIT_SCAN=0` restores the
// halving for every batch). Read per FAIL, not at load time, so a long-lived runner and a test both see
// the environment the run was started with.
function scanEnabled() {
  return boolFlag('LAND_CULPRIT_SCAN', true);
}

function maxRunsFromEnv() {
  const value = intFlag('LAND_CULPRIT_MAX_RUNS', DEFAULT_MAX_RUNS);
  return value > 0 ? value : DEFAULT_MAX_RUNS;
}

// How long ONE rerun of `identity` may take before the scan kills it.
//
// A test file runs through its project's runner, which enforces its OWN ceiling by TIER
// (`tools/lib-test-env.js` `TIER_FILE_TIMEOUT_MS`: 300 s for an integration file). Bounding the scan by
// the lint timeout (120 s) put the OUTER kill under the runner's own ceiling, so the outer timer fired
// first and a genuinely reproducing file was read as `unproven` — the second half of the bug. The
// identity key is repo-root relative, and `fileTimeoutMsFor`/`tierForFile` strip the owned component
// prefix themselves (`packages/ctm/`, `packages/ctm/`), so the repository root is the project
// root convention here — the same reading the runner's own adapter gets for one file.
//
// A lint identity keeps `triage.lintTimeoutMs`: it is one command with no per-file runner ceiling.
//
// `null` when the per-file ceiling table is not in this runtime (see `loadFileTimeoutMsFor`);
// `evaluatesOn` turns that into its `unproven` verdict -- a skipped rerun, never a throw.
// `loadTimeoutMsFor` is the injection seam for that absence: production passes nothing (the real
// repository-root lookup above), and a test passes `() => null` to exercise the SKIP without a tree
// that actually lacks the script directory.
function rerunBoundMs(identity, { config = null, projectRoot = null, loadTimeoutMsFor = loadFileTimeoutMsFor } = {}) {
  if (identity && identity.kind === 'test') {
    const fileTimeoutMsFor = loadTimeoutMsFor();
    if (fileTimeoutMsFor === null) return null;
    return fileTimeoutMsFor(identity.key, { projectRoot }) + TEST_RERUN_HEADROOM_MS;
  }
  return triage.lintTimeoutMs(config);
}

// --- the commands a submitter can re-run -----------------------------------------------------------

// The exact command that reproduces one identity BY HAND ("the wake text contains the
// identity and the `cd … && node …` rerun command"). Lint commands are printed by
// `tools/lint-parallel.js` as `<cmd>` with `cwd = <project>`, so the rerun is `cd <project> && <cmd>`;
// a test identity re-runs through the SAME launcher `train.rerunOnBase` routes it to. Pure.
function rerunCommand(identity) {
  if (!identity) return '';
  if (identity.kind === 'test') {
    const routed = train.launcherFor(identity.key);
    const argv = routed.launcher.argv([routed.file]).map(train.shQuote).join(' ');
    return `cd ${routed.launcher.dir || '.'} && node ${argv}`;
  }
  return `cd ${identity.project || '.'} && ${identity.key}`;
}

// `kind key (phase p)` — the one spelling of "which check", shared by both wake paragraphs.
function identityLabel(identity) {
  if (!identity) return 'a failing check';
  return `${identity.kind} ${identity.key}${identity.phase ? ` (phase ${identity.phase})` : ''}`;
}

// The one paragraph an attributed eject wakes its submitter with. It carries three facts and nothing
// else: which member was blamed, WHICH identity blamed it (phase and command/file), and the command to
// re-run. Pure, so the wording is testable without a queue.
function wakeText({ job = {}, identity = null, rerun = null } = {}) {
  const id = job.id || '';
  const branch = job.branch || '';
  const tip = String(job.tip || '').slice(0, 12);
  const what = identityLabel(identity);
  const command = rerun || (identity ? rerunCommand(identity) : '');
  return `Landing job ${id} (${branch}@${tip}) was ejected from its batch: it introduced ${what}.`
    + ` Re-run it: ${command}.`;
}

// --- one evaluation --------------------------------------------------------------------------------

// Does THIS tree reproduce the identity? One command per call, so the cost of a prefix is the cost of
// the identities the caller asked for and nothing else. `reproduces` is the base-check's subset rule read in the
// other direction (the tree's violation lines contain every line the train printed); a lint that could
// not run — timed out, errored, or printed no violation line at all — is NOT a reproduction, exactly as
// `triage.lintClassification` refuses to call it base-red.
//
// `cache` (optional) is the tree-keyed lint cache of the ADMISSION caller —
// `{ root, digest }`. A prefix tree the scan already linted is answered from it, and a probe that runs
// writes its own phase back, so the prefix a batch finally LANDS is not linted a second time. The
// verdict rule is unchanged: `triage.lintClassification` reads the same identity against either a live
// run or the run a cached phase rebuilds into (`lintCache.runFromPhase`).
async function evaluatesOn(workdir, commit, identity, { dir, root, jobId, signal, cachePaths, config = null, projectRoot = null, cache = null, loadTimeoutMsFor = loadFileTimeoutMsFor }) {
  const timeoutMs = rerunBoundMs(identity, { config, projectRoot, loadTimeoutMsFor });
  if (timeoutMs === null) {
    // REPORT: no per-file ceiling table in this runtime, so no test rerun can be bounded. The
    // scan SKIPS this identity rather than running it under the lint timeout — the bound this change proved
    // wrong — and `unproven` is the verdict that already means "this tree judged nothing".
    return { reproduces: false, aborted: false, unproven: true };
  }
  if (identity.kind === 'test') {
    const res = await train.rerunOnBase(workdir, {
      base: commit, files: [identity.key], root, jobId, signal, cachePaths, timeoutMs,
    });
    // `reproduces` is `failedOnBase.includes(key)` and NOTHING else
    // downgrades it. `train.rerunOnBase` records `caseFailures[file]` for every failed rerun that wrote
    // a receipt (train.js:1241-1245), so folding that in here read every real test culprit as
    // `unproven` — the receipt is evidence OF the failure, never a reason to distrust it.
    //
    // `unproven` is the TWO ways the tree judged nothing: the file never reached a verdict
    // (`res.unknown`), or the launcher hit its own ceiling / never started — which `rerunOnBase` reports
    // separately in `res.inconclusiveOnBase` (`{ file, why: 'timed_out'|'spawn_error' }`, train.js:1256-1259,
    // :1287). Both are "no verdict about this file", never green.
    const inconclusive = Array.isArray(res.inconclusiveOnBase)
      && res.inconclusiveOnBase.some((entry) => entry && entry.file === identity.key);
    return { reproduces: res.failedOnBase.includes(identity.key), aborted: Boolean(res.aborted),
      // A `quarantined` file is excused, never green at this prefix.
      unproven: !Array.isArray(res.unknown) || res.unknown.includes(identity.key) || inconclusive
        || (Array.isArray(res.quarantined) && res.quarantined.includes(identity.key)) };
  }
  // An identity names a lint by its command (`key`); the runner speaks `{ phase, cmd, detail }` — the
  // same row `train.failedFilesFromLog(...).lints` prints, so nothing new is invented here.
  //
  // `triage.lintRerunPlan` is what turns the identity into that row — the
  // identity's own command when its `key` is one, the phase's command when the key is a PATH (the
  // `npm run lint` chain's, or the gate's own for a phase the chain does not carry, e.g. the
  // oss-isolation ratchet), and `null` when it is neither or when THIS tree cannot run it. A `null`
  // plan is `unproven`: this tree judged nothing (a path is not a command, and shelling one is the
  // `run_unresolved` defect), and unproven is never `reproduces`.
  const plan = await triage.lintRerunPlan(identity, workdir);
  if (!plan) {
    return { reproduces: false, unproven: true, aborted: false, reason: await triage.lintUnresolvedReason(identity, workdir) };
  }
  const tree = cache ? lintCache.treeOf(workdir, commit) : null;
  const stored = tree ? lintCache.cachedPhase(cache.root, tree, cache.digest, plan.phase) : null;
  if (stored) {
    const verdict = triage.lintReplayClassification(identity, lintCache.runFromPhase(stored));
    return { reproduces: verdict === 'baseRed', unproven: verdict === 'inconclusive', aborted: false, cached: true };
  }
  const res = await triage.rerunLintsInWorktree(workdir, {
    dir, commit, lints: [{ phase: plan.phase, cmd: plan.cmd, detail: identity.detail || [] }],
    root, jobId, signal, cachePaths, timeoutMs, header: CULPRIT_LINT_HEADER,
  });
  const run = res.runs.get(triage.runKey(plan));
  if (tree) lintCache.storePhases(cache.root, tree, cache.digest, [{ phase: plan.phase, run }]);
  const verdict = triage.lintReplayClassification(identity, run);
  return { reproduces: verdict === 'baseRed', unproven: verdict === 'inconclusive', aborted: Boolean(res.aborted) };
}

// The lint rerun's own header in the batch log, so a reader can tell a culprit probe from the base
// check that came before it (`triage.js` owns the other spelling).
const CULPRIT_LINT_HEADER = '[culprit] lint rerun on ';

// Is THIS identity something the tree can be re-run for? A test identity names the file
// `train.rerunOnBase` would run; a lint identity names a command that runs with the cwd
// `failure-identity.PHASE_PROJECT` gives its phase (the same table `triage.rerunLintsInWorktree` reads,
// never the identity's own `project` — that is where the run happens). `git rev-parse <tree>:<path>`
// resolving is the whole test: a blob for a file, a tree for a directory.
function evaluableIn(workdir, tree, identity) {
  const rel = identity.kind === 'test'
    ? identity.key
    : (failureIdentity.PHASE_PROJECT[identity.phase] || identity.project);
  if (!rel || rel === '.') return true;
  try {
    return git.revParseOrNull(workdir, `${tree}:${rel}`) !== null;
  } catch (error) {
    /* expected: an unreadable tree/object is not something to blame a member for — halve instead */
    return false;
  }
}

// --- the search ------------------------------------------------------------------------------------

function budgetResult(runs, seconds) {
  return { culprit: null, index: null, runs, seconds, reason: 'budget' };
}

function notReproduced(runs, seconds) {
  return { culprit: null, index: null, runs, seconds, reason: 'not_reproduced' };
}

// EVERY point of the range — the base included — reproduces the
// identity, so no member introduced it. Deliberately carries NO `index` (not `null`, not 0): there is
// no member this scan may name, and every caller reads a missing `index` as "no member" (`found.index
// === undefined ? null: found.index` in never-block-settle/02-fail-memo, `reason === 'found' ? … :
// null` in merge-first) — the same "no culprit" path it takes for `budget`/`not_reproduced`.
function predatesBase(runs, seconds) {
  return { culprit: null, runs, seconds, reason: 'predates_base' };
}

/**
 * Prefix scan: name the member that introduced a NEW failure identity.
 *
 * @param {object} o
 * @param {string} o.workdir      the repository (the runner lease's own worktree)
 * @param {string} o.base         the train's base commit — T_0, which the base check already proved green for
 *                                these identities (that is what "new" means)
 * @param {Array<{id: string, tip: string}>} o.members  queue order
 * @param {Array<object>} o.identities  the NEW identities only
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.maxRuns]    LAND_CULPRIT_MAX_RUNS; a run is one EVALUATED PREFIX
 * @param {string} [o.root]       the landing root the log is appended to
 * @param {string} [o.jobId]      the batch id the runs are logged under
 * @param {object} [o.config]     the landing policy (the lint timeout and cache paths)
 * @param {{root: string, digest: string}} [o.cache]  the caller's tree-keyed lint cache, so a
 *                                prefix this scan already linted is not linted again by whoever lands it
 * @returns {Promise<{culprit: string|null, index?: number|null, runs: number, seconds: number,
 *                    reason: 'found'|'predates_base'|'not_reproduced'|'unproven'|'budget'|'unrunnable',
 *                    detail?: string}>} `index` is the 0-based position of `culprit` in `members`; a
 *          `predates_base` verdict carries NO `index` (no member is named — the base itself reproduces
 *          the identity); an `unrunnable` verdict carries a `detail` — 'no_runnable_identity',
 *          'too_few_members' or 'not_in_train_tree:<path>'.
 */
async function findCulprit({
  workdir, base, members = [], identities = [], signal, maxRuns = maxRunsFromEnv(),
  root = null, jobId = null, config = null, cache = null,
} = {}) {
  const started = Date.now();
  const elapsed = () => Number(((Date.now() - started) / 1000).toFixed(3));
  const list = (Array.isArray(members) ? members : []).filter((member) => member && member.tip);
  const unrunnable = { culprit: null, index: null, runs: 0, seconds: elapsed(), reason: 'unrunnable' };
  // A PHASE identity is `unrunnable` until tools/test-gate.sh can run one phase alone: its parser
  // takes --commit/--fast/--changed/--full/--slow/--fail-fast/--merged-tree/--root/--evidence-root/
  // --no-lock/--no-cache/--phases-file/--selection-out/--plan-base/--print-phases/--certification-
  // baseline and no phase selector, and `--phases-file` overrides phase COMMANDS rather than choosing
  // one. So the scan runs the identities it CAN run (the lint lint-parallel named, the test files
  // run-hermetic named) and a log carrying nothing else — a phase-only failure — keeps the bounded
  // halving instead of being guessed at. A real gate log carries both spellings for one failure, so
  // dropping the phase row here must not disable the search for the lint/test row beside it.
  const wanted = (Array.isArray(identities) ? identities : []).filter(
    (identity) => identity && RUNNABLE_KINDS.has(identity.kind),
  );
  // The row says WHICH refusal fired, never a bare `unrunnable`. Two branches reach
  // here — no identity this module can run at all, or too few members to halve between — and before this
  // they were indistinguishable in the metrics — the exact gap this row closes.
  if (!wanted.length || list.length < 2) {
    return { ...unrunnable, detail: wanted.length ? 'too_few_members' : 'no_runnable_identity' };
  }
  // …and an identity the TRAIN cannot even run is `unrunnable` too. `train.rerunOnBase` skips a test
  // file the tree does not have ("added by the branch: base cannot be broken by it"), so re-running a
  // name no tree carries would answer "reproduced nowhere" — a FLAKE verdict (one re-gate, then
  // INCONCLUSIVE) for something that was never a runnable check, and a real failure would be excused as
  // nondeterminism. Existence is checked against T_n, the train the gate already failed, so a test file
  // or a project directory a MEMBER added stays evaluable and stays a candidate culprit.
  const whole = train.buildBatchTrain(workdir, null, list, { baseOid: base });
  // The third refusal names the path no tree carries, so a `unrunnable` row is never a
  // dead end — it says which identity was not evaluable and where it was looked for.
  const unbuildable = wanted.find((identity) => !evaluableIn(workdir, whole.tree, identity));
  if (unbuildable) return { ...unrunnable, detail: `not_in_train_tree:${unbuildable.key}` };

  const last = list.length - 1; // the highest prefix this scan may blame: T_n is the gate run itself
  const dir = path.join(train.trainsRoot(workdir, commonDir(workdir)).dir, `land-culprit-${jobId || 'scan'}`);
  const cachePaths = (config && config.cachePaths) || [];
  let runs = 0;

  // One probe: build T_j with the train's OWN merge code, then ask every wanted identity about it.
  // Returns null when the run budget or the abort stop the search.
  const probe = async (j) => {
    if (signal && signal.aborted) return null;
    if (runs + 1 > maxRuns) return null;
    runs += 1;
    const built = train.buildBatchTrain(workdir, null, list.slice(0, j), { baseOid: base });
    // A prefix that carries nothing (every member a no-op on this base) is green by construction
    // already showed base does not reproduce these identities.
    if (built.train !== base) {
      for (const identity of wanted) {
        const outcome = await evaluatesOn(workdir, built.train, identity, {
          dir, root, jobId, signal, cachePaths, config, projectRoot: workdir, cache,
        });
        if (outcome.aborted) return null;
        // A REPRODUCTION is checked first and is never downgraded — the
        // earlier order asked `unproven` before `reproduces`, and since `rerunOnBase` records the case
        // titles of every failed rerun, "reproduced the file" and "unproven" came back true together and
        // the flake answer won.
        if (outcome.reproduces) return { j, identity };
        if (outcome.unproven) return { j, unproven: true };
      }
    }
    return { j, identity: null };
  };

  // The scan's premise is the base check's — the base does NOT reproduce
  // these identities, so T_0 is green and the first prefix that reproduces can only be a member. That
  // premise is not re-derived here, and when it is WRONG (a base already red for the same identity)
  // every prefix reproduces and the search lands on index 0, blaming `members[0]` for a failure it
  // never introduced — the live case, where a real bisect showed both failing tests were already red at
  // the base and earlier. So a verdict on the FIRST member is confirmed by replaying the identities
  // once more AT the base itself, through the same single-tree primitive `reproducesAt` wraps
  // (`evaluatesOn`): a reproduction there means the failure PREDATES the whole range. The replay is a
  // run like any other — it is counted in `runs`/`seconds` and refused when the budget is spent
  // (`budget`, never a culprit).
  const baseReproduces = async (only) => {
    for (const identity of (only ? [only] : wanted)) {
      if (signal && signal.aborted) return 'aborted';
      if (runs + 1 > maxRuns) return 'budget';
      runs += 1;
      // eslint-disable-next-line no-await-in-loop -- one command per identity, in order, until one reproduces
      const outcome = await evaluatesOn(workdir, base, identity, {
        dir, root, jobId, signal, cachePaths, config, projectRoot: workdir, cache,
      });
      if (outcome.aborted) return 'aborted';
      if (outcome.reproduces) return 'reproduced';
    }
    return 'green';
  };

  // The one place a member is NAMED: `index` is its 0-based position in `members`. Index
  // 0 is the only verdict that must be confirmed against the base first — a later index has a green prefix
  // (T_{index}) before it, which the base check cannot be wrong about in the same way.
  const blameMember = async (index, identity) => {
    // A member whose commit changes NOTHING but
    // Ledger files is never the code offender (`auto-revert.js#isLedgerOnlyCommit`) — reverting it
    // would delete a reviewed ledger write and fix nothing, so the scan names NO culprit and the caller
    // fixes forward instead. The check is positive-evidence only: a member git cannot diff is unaffected.
    if (list[index] && list[index].tip && isLedgerOnlyCommit(workdir, list[index].tip)) {
      return { culprit: null, index: null, runs, seconds: elapsed(), reason: 'ledger_only' };
    }
    if (index > 0) return { culprit: list[index].id, index, runs, seconds: elapsed(), reason: 'found', identity };
    const verdict = await baseReproduces(identity); // only the identity that blamed member 0
    if (verdict === 'reproduced') return predatesBase(runs, elapsed());
    if (verdict === 'budget' || verdict === 'aborted') return budgetResult(runs, elapsed());
    return { culprit: list[0].id, index: 0, runs, seconds: elapsed(), reason: 'found', identity };
  };

  try {
    const linear = last <= LINEAR_MAX_PREFIXES;
    let lo = 0;            // T_0 (base) is green for these identities — the base-check premise
    let hi = last + 1;     // sentinel: T_n is the gate run that already failed
    let identity = null;   // the identity the search narrowed to, for the caller's wake text
    // Linear: the first prefix that reproduces wins, in order.
    if (linear) {
      for (let j = 1; j <= last; j += 1) {
        // eslint-disable-next-line no-await-in-loop -- one probe at a time: each builds a tree and runs a command
        const hit = await probe(j);
        if (hit === null) return budgetResult(runs, elapsed());
        if (hit.unproven) return { culprit: null, index: null, runs, seconds: elapsed(), reason: 'unproven' };
        if (hit.identity) return blameMember(hit.j - 1, hit.identity);
      }
      return notReproduced(runs, elapsed());
    }
    // Binary: keeps the invariant "T_lo is green, T_hi reproduces" with T_n's failure known from the
    // gate run, so a batch of 8 costs ⌈log₂7⌉ = 3 probes instead of 7.
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      // eslint-disable-next-line no-await-in-loop -- the probe's outcome decides the next midpoint
      const hit = await probe(mid);
      if (hit === null) return budgetResult(runs, elapsed());
      if (hit.unproven) return { culprit: null, index: null, runs, seconds: elapsed(), reason: 'unproven' };
      if (hit.identity) { hi = mid; identity = hit.identity; } else lo = mid;
    }
    if (hi > last) return notReproduced(runs, elapsed()); // no prefix in 1..n-1 reproduced it
    return blameMember(hi - 1, identity);
  } finally {
    // The scratch worktree is this scan's own and never survives it (the test half removes its
    // own inside `train.rerunOnBase`). A removal that fails leaves a `land-culprit-*` directory behind,
    // which the next scan's `prepareTrainDir` reaps — never a throw out of the search.
    try {
      train.removeTrainWorktree(workdir, dir);
    } catch (error) {
      /* expected: a scratch directory that cannot be removed is left for the next scan's
         `prepareTrainDir` to reap, so nothing about the verdict depends on this call succeeding —
         and no throw may escape the search after its result is decided */
    }
  }
}

// --- one tree, confirmed ---------------------------------------------------------------------------

// Does THIS ONE tree reproduce any of these identities? The prefix scan cannot answer for
// a batch of ONE landed member (`findCulprit` needs two prefixes to halve between) and its
// `not_reproduced` verdict has to be told apart from "the scan never looked at T" — so a single member,
// and a chain no prefix reproduced, both ask this instead.
//
// One run per runnable identity, in order, stopping at the first that reproduces: the identity that
// reproduced IS the evidence the caller asks for, so paying for the rest would buy nothing. The scratch
// directory is this call's own (`land-culprit-<jobId>-tip`), removed in a `finally` the same way
// `findCulprit` removes its own — a removal that fails leaves a directory the next scan's
// `prepareTrainDir` reaps, never a throw out of the verdict.
//
// Reasons: 'reproduced' (an identity failed here), 'not_reproduced' (none did), 'unrunnable' (no
// runnable identity to run — a phase-only failure; the row carries `detail: 'no_runnable_identity'`
// on it) and 'aborted' (the caller's signal, or no commit to evaluate at all). Never throws for those:
// a run that cannot start is `aborted`.
async function reproducesAt({ workdir, commit, identities = [], root = null, jobId = null, config = null, signal } = {}) {
  const started = Date.now();
  const elapsed = () => Number(((Date.now() - started) / 1000).toFixed(3));
  const wanted = (Array.isArray(identities) ? identities : []).filter(
    (identity) => identity && RUNNABLE_KINDS.has(identity.kind),
  );
  if (!wanted.length) {
    return { reproduced: false, identity: null, runs: 0, seconds: elapsed(), reason: 'unrunnable', detail: 'no_runnable_identity' };
  }
  if (!commit) return { reproduced: false, identity: null, runs: 0, seconds: elapsed(), reason: 'aborted' };
  const dir = path.join(train.trainsRoot(workdir, commonDir(workdir)).dir, `land-culprit-${jobId || 'scan'}-tip`);
  const cachePaths = (config && config.cachePaths) || [];
  let runs = 0;
  try {
    for (const identity of wanted) {
      if (signal && signal.aborted) return { reproduced: false, identity: null, runs, seconds: elapsed(), reason: 'aborted' };
      runs += 1;
      // eslint-disable-next-line no-await-in-loop -- one command per identity, in order, until one reproduces
      const outcome = await evaluatesOn(workdir, commit, identity, { dir, root, jobId, signal, cachePaths, config, projectRoot: workdir });
      if (outcome.aborted) return { reproduced: false, identity: null, runs, seconds: elapsed(), reason: 'aborted' };
      if (outcome.reproduces) return { reproduced: true, identity, runs, seconds: elapsed(), reason: 'reproduced' };
    }
    return { reproduced: false, identity: null, runs, seconds: elapsed(), reason: 'not_reproduced' };
  } finally {
    try {
      train.removeTrainWorktree(workdir, dir);
    } catch (error) {
      /* expected: a scratch directory that cannot be removed is left for the next scan's
         `prepareTrainDir` to reap, so nothing about the verdict depends on this call succeeding */
    }
  }
}

module.exports = {
  DEFAULT_MAX_RUNS,
  LINEAR_MAX_PREFIXES,
  CULPRIT_LINT_HEADER,
  RUNNABLE_KINDS,
  scanEnabled,
  maxRunsFromEnv,
  rerunCommand,
  identityLabel,
  wakeText,
  findCulprit,
  reproducesAt,
  // Exported for the absence-of-the-per-file-ceiling-table test only (the SKIP path).
  loadFileTimeoutMsFor,
  rerunBoundMs,
  evaluatesOn,
};
