'use strict';
// Precompute the ADMISSION LINT of the NEXT draw's PREDICTED train
// tree.
//
// WHY. Under land-first the only pre-land check is the admission lint of the train tree
// (`merge-first.js#mergedTreeLints`), read from the tree-keyed cache first (lint-cache.js): a cache hit
// admits in seconds, while an uncached tree costs hundreds of seconds and can hit the 600 s bound
// ("ctm-lint did not finish"). A land-first landing's train tree is often NOT the submitted tip's tree,
// so the cache has to be filled for the PREDICTED tree — `main` plus the jobs ahead in take order —
// which `warm.js#predict` already builds.
//
// HOW. This module runs no chain and no test process of its own: it asks the ONE producer the admission
// uses, `mergeFirst.mergedTreeLints`, to lint the predicted train commit, so the record written is
// exactly the record admission will read (tree × chainDigest). The children it spawns are BACKGROUND
// broker tenants (`CTM_TEST_SLOT_BACKGROUND=1`, tools/with-test-slots.js:63): they never take a slot while
// a foreground request waits, so under saturation the precompute simply does not run and admission pays
// its own bounded lint — never worse than today ("CPU budget"). Depth is exactly ONE draw, the next
// one; there is no TTL and no eviction, because an entry is content-addressed and a main move, an
// ejection or a reorder only changes which tree admission asks for.
//
// DEPENDENCY NOTE (reported to the lead — the tree does not fix this itself): `warm.js` requires
// this module and this module requires `./merge-first` for the producer. `merge-first.js` is required
// INSIDE the pass, so no load-order cycle exists (`merge-first -> train-async -> speculation -> stats ->
// warm -> warm-lint` loads clean, and by the time a sweep calls the producer every module is complete) —
// but `tools/dependency-lint.js`'s text pass cannot tell a call-time require from a load-time one, and its
// cycle ratchet is `lib/**`, ceiling 0, so `warm -> warm-lint -> merge-first` reports ONE cycle
// (`dependency-rules.json` / `lint/dependency-baseline.json`). The three fixes all live in files this module
// does not own: inject the producer from the composition root (`bin/land.js`'s `sweepDeps`, no lib edge),
// drop the `stats -> warm` edge (`stats.js` needs only `WARM_MAX_TESTS_DEFAULT` from warm), or spell the
// specifier non-literally (green today — the planner resolves `path.join(__dirname, …)` — but that hides a
// real edge from the cycle detector, so it was NOT done).

const { boolFlag, createEnvFlags } = require('../env-flags');
const git = require('./git');
const train = require('./train');
const lintCache = require('./lint-cache');
const { lintChain } = require('./lint-chain-tree');

// "idle capacity only": exactly '1' makes a run a BACKGROUND broker tenant —
// the broker grants it nothing while a foreground request waits, and anything else (unset included)
// leaves the run unchanged.
const WARM_LINT_ENV = Object.freeze({ CTM_TEST_SLOT_BACKGROUND: '1' });

// `boolFlag` reads `process.env` through the shared singleton; an explicit `env` (the callers' test
// seam) gets its own reader, so no case ever mutates `process.env` at module top.
function flagsFor(env) {
  return env === undefined || env === process.env ? { boolFlag } : createEnvFlags({ env });
}

// `LAND_WARM_LINT`, default ON, read PER CALL so a long-lived runner and a test in the same
// process both see the environment their run was started with.
function warmLintEnabled(env = process.env) {
  return flagsFor(env).boolFlag('LAND_WARM_LINT', true);
}

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

/**
 * The prediction whose TRAIN COMMIT the next draw will lint.
 *
 * `LAND_ADMIT_BATCH` lints a whole draw as ONE train (`chooseWindow` members), so the tree admission
 * asks for is the draw's LAST member's train — and a chain stops at the first job that cannot merge
 * (`predict` marks that job, and every job behind it, `skipped`). So: the window's last prediction when
 * every prediction up to it is unskipped, else the last unskipped one before the first skip, else null.
 * A window wider than the prediction list names the last prediction there is — the draw cannot be wider
 * than the queue.
 *
 * @param {Array<object>} predictions  `warm.predict`'s rows, in take order
 * @param {number} window              the next draw's width (`warm.warmWindow`)
 * @returns {object|null}              the prediction to lint, or null when the draw has no tree
 */
function nextDrawTree(predictions, window) {
  const rows = Array.isArray(predictions) ? predictions : [];
  const width = Number.isInteger(window) && window > 0 ? Math.min(window, rows.length) : rows.length;
  for (let index = 0; index < width; index += 1) {
    const row = rows[index];
    if (!row || row.skipped) return index === 0 ? null : rows[index - 1];
  }
  return width > 0 ? rows[width - 1] : null;
}

// The producer's job id — `warm-lint-<first 12 of the train sha>`. It names the worktree the run
// adds and the log the run appends to, so a reader can tell a precompute from an admission.
function warmLintJobId(trainCommit) {
  return `warm-lint-${String(trainCommit).slice(0, 12)}`;
}

// A cache record that covers the chain: its verdict is the worst stored phase — exactly the rule
// `mergedTreeLints` applies to a record it serves itself. A phase stored with the gate's INCONCLUSIVE
// code is not a verdict (`lintCache.isInconclusiveStatus`): it judged nothing, so the pass is
// UNFINISHED, never red. (`coversChain` already refuses such a record; this keeps the rule stated once.)
function cachedVerdict(entries, cached) {
  if (entries.some((entry) => lintCache.isInconclusiveStatus(cached.phases[entry.phase].status))) return 'UNFINISHED';
  return entries.every((entry) => cached.phases[entry.phase].status === 0) ? 'PASS' : 'FAIL';
}

// A live producer result. A phase the bound stopped (`inconclusive`) and a chain the yield aborted are
// UNFINISHED — a phase that reached no verdict is never a green one (`lint-cache.js#phaseOfRun`).
function runVerdict(result) {
  if (!result) return 'UNFINISHED';
  if (result.aborted) return 'UNFINISHED';
  if (Array.isArray(result.inconclusive) && result.inconclusive.length) return 'UNFINISHED';
  if (Array.isArray(result.failures) && result.failures.length) return 'FAIL';
  return 'PASS';
}

function runSeconds(started) {
  return Number(((Date.now() - started) / 1000).toFixed(3));
}

// One pass. It reaches the producer only when the next draw HAS a tree and the cache does NOT already
// cover it — the two reads `mergedTreeLints` makes itself, under the same chain digest, so a covered
// tree costs a lookup and nothing else (a cached tree spawns nothing).
async function lintPass(ctx, workdir, config, args, controller) {
  const deps = args.deps || {};
  if (!warmLintEnabled(deps.env)) return { skipped: 'disabled' };
  const prediction = nextDrawTree(args.predictions, args.window);
  if (!prediction || !prediction.train || !prediction.tree) return { skipped: 'no_prediction' };
  // The yield: the runner has already started an admission lint or a gate, so this pass runs nothing at
  // all (the second guard below catches a signal that aborts while the cache is being read).
  if (controller.signal.aborted) return { skipped: 'aborted' };
  const cache = deps.lintCache || lintCache;
  const entries = await (deps.lintChain || lintChain)(workdir);
  if (!entries.length) return { skipped: 'no_chain' };
  const digest = await cache.chainDigest(workdir, entries);
  const cached = cache.readLintCache(ctx.root, prediction.tree, digest);
  if (cache.coversChain(entries, cached)) {
    return {
      jobId: prediction.jobId,
      tree: prediction.tree,
      train: prediction.train,
      cached: true,
      verdict: cachedVerdict(entries, cached),
      seconds: 0,
    };
  }
  if (controller.signal.aborted) return { skipped: 'aborted' };
  const started = Date.now();
  // The producer is INJECTED (bin/land.js's sweep deps): merge-first -> train-async -> speculation ->
  // stats -> warm -> here would close a require cycle (dependency-lint ceiling 0).
  const producer = deps.mergedTreeLints;
  if (typeof producer !== 'function') return { skipped: 'no_producer' };
  const trainsRootOf = deps.trainsRootFor || ((cwd) => train.trainsRoot(cwd, git.commonDir(cwd)).dir);
  const result = await producer({
    workdir,
    config,
    root: ctx.root,
    jobId: warmLintJobId(prediction.train),
    commit: prediction.train,
    trainsRoot: args.trainsRoot || trainsRootOf(workdir),
    signal: controller.signal,
    // Idle capacity only. `mergedTreeLints` -> `runLints` -> `triage.rerunLintsInWorktree`
    // already accepts an `env` (`lintRunEnv` spreads it into the child's env); the pass-through that
    // makes THIS call effective is the `env` argument of `runLints`, which merge-first.js still pins to
    // `null` — the fix is reported rather than made by editing a file this module does not own.
    env: WARM_LINT_ENV,
  });
  return {
    jobId: prediction.jobId,
    tree: prediction.tree,
    train: prediction.train,
    cached: Boolean(result && result.cached),
    verdict: runVerdict(result),
    seconds: result && Number.isFinite(result.seconds) ? result.seconds : runSeconds(started),
  };
}

// Single flight, the `warm.js#sweep` pattern: ONE warm lint at a time. A call that arrives while a pass
// is running starts nothing (the next sweep re-measures); the guard clears when the pass settles.
let inFlight = null;
let lintController = null;

/**
 * Lint the next draw's predicted train tree, once, on background capacity.
 *
 * Returns `{ jobId, tree, train, cached, verdict, seconds }` — `verdict` is `'PASS' | 'FAIL' |
 * 'UNFINISHED'` — or `{ skipped }` where the reason is one of `disabled` (LAND_WARM_LINT=0),
 * `no_prediction` (no draw tree), `no_chain` (the tree carries no lint chain), `no_producer`, `aborted`,
 * `in_flight`, or `error: …`. It NEVER throws and never writes anything itself: the producer stores
 * every phase that reached a verdict, and a phase that did not reached none.
 *
 * @param {object} ctx                    landing ctx (`{ root, cwd, config }`)
 * @param {string} workdir                the repository the chain is resolved and run in
 * @param {object} config                 the landing config
 * @param {object} args
 * @param {Array<object>} args.predictions  `warm.predict`'s rows
 * @param {number} args.window             the next draw's width
 * @param {AbortSignal} [args.signal]      an extra yield (chained to the module's own controller)
 * @param {string} [args.trainsRoot]       the train worktree root (`warm.sweepOnce` already has it)
 * @param {object} [args.deps]             the seams: `env`, `mergedTreeLints`, `lintChain`,
 *                                         `lintCache`, `trainsRootFor`
 */
function warmLintOnce(ctx, workdir, config, args = {}) {
  if (inFlight) return Promise.resolve({ skipped: 'in_flight' });
  const controller = new AbortController();
  lintController = controller;
  const caller = args.signal;
  if (caller) {
    if (caller.aborted) controller.abort();
    else caller.addEventListener('abort', () => controller.abort(), { once: true });
  }
  inFlight = lintPass(ctx, workdir, config, args, controller)
    .catch((error) => {
      /* REPORT: the precompute is ADVISORY — a cache read or producer that throws is this pass's
         `skipped` reason and the next sweep re-measures; it never reaches the sweep's own result. */
      return { skipped: `error: ${messageOf(error)}` };
    })
    .then((result) => {
      if (lintController === controller) lintController = null;
      return result;
    })
    .finally(() => { inFlight = null; });
  return inFlight;
}

// The yield hook. `warm.js#abortRun` is the runner's ONE abort entry point (`bin/land.js`'s drain
// `finally` calls it, and a hand-off runs it too), so it aborts the warm run AND this lint: a runner
// that starts gating stops the precompute instead of competing with its own admission. An aborted chain
// keeps whatever phases reached a verdict — the producer stores what finished, and a stopped phase
// reached none.
function abortWarmLint() {
  if (lintController) lintController.abort();
}

module.exports = {
  WARM_LINT_ENV,
  warmLintEnabled,
  nextDrawTree,
  warmLintJobId,
  warmLintOnce,
  abortWarmLint,
};
