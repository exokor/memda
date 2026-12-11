'use strict';
// After the fence advances, the LINTS the last FAIL named are re-run on the tip V has just
// moved to.
//
// Why it exists. `V` is `refs/landing/validated/<target>` — the tip the post-merge verifier last
// PASSED (`fence.validatedTip`). On a FAIL-ADVANCE (`advance_no_new` / `advance_published_debt` /
// `advance_flaky`) the fence moves onto a tip the run did NOT prove: every identity the run named was
// proven red at the PREVIOUS `V` (or replayed green alone on the tip), so the new `V` is certified
// while a lint row it named can still be red there. Nothing re-executed those lints against the new
// `V`, so a ratchet could sit red, unproven, until some unrelated gate happened to run it.
//
// What this module is. ONE chokepoint: `merge-first.js#afterValidated` — the wrapper EVERY advance
// path calls (the PASS branch, the cached PASS, the FAIL-advance branch and the hold-probe advance).
// The wrapper delegates to `afterValidated` here, which runs the origin half's publish record first
// (so this step never blocks it) and then re-runs the identities.
//
// The identity list comes from the store the FAIL path ALREADY writes — the OPEN main-red / published
// debt ledger (`fence-debt.readOpenDebt`, read at the new `V`), never a second provenance. Only
// `kind === 'lint'` identities are re-runnable here: a `test` identity is what the gate's own runner
// owns, and this step exists to close the lint hole the FAIL leaves. No lint identity, no work — a
// clean PASS with no debt is a no-op (no runner, no write).
//
// The runner is the gate's OWN `triage.rerunLintsInWorktree` (the same launcher the base rerun, the
// culprit scan and the tip rerun use), rooted at the advanced tip through `train.baseWorktreeDir`.
// Never a bare shell. The child env deletes the two run-scoped role names a hermetic child must not
// inherit (`tools/lib-test-env.js` LIVE_DATA_GUARD_ENV_KEYS — the pair `buildHermeticTestEnv` deletes):
// `triage.rerunLintsInWorktree` overlays its `env` onto `process.env` (`git.js#childEnv`), and Node's
// `spawn` SKIPS an `undefined` value, so the landing runner's own role never reaches a lint child.
//
// EVIDENCE, using the writers the queue already has:
//   * a GREEN re-run closes the record through `queue.closeMainRed`, with the exact evidence string
//     `main-red-close.closeEvidenceFor` mints (`[lint-parallel] PASS <cmd> (<phase>)`) — the same
//     reader `runMainRedCloseDecision` uses, so nothing new is invented;
//   * a STILL-RED re-run leaves the record OPEN (it is already open in `main-red/`) and names the
//     identity in the returned result, the persisted receipt, and one metrics event row.
//
// NEVER throws and NEVER changes a verdict: the fence has already advanced, so a re-run is EVIDENCE
// about the new V, not a decision about main. A throwing runner is REPORTed (`console.error`) and the
// advance stands (requirement 3 of the brief).
//
// The BOUND (requirement 5): a persisted receipt keyed by the advanced tip, `<landing>/post-advance-
// lint-rerun.json` (written by the existing `state.writeJsonAtomic`, the same writer `fence-state.json`
// uses). A tip whose identity set was already re-run is skipped, so the step runs at most once per
// advancing tip and never re-executes on the many ticks that observe the same V.
//
// `LAND_POST_ADVANCE_LINT_RERUN=0` restores today's behaviour byte for byte. Read per call (`!== '0'`),
// like every sibling `LAND_*` switch.

const path = require('path');

const fenceDebt = require('./fence-debt');
const triage = require('./triage');
const train = require('./train');
const mainRedClose = require('./main-red-close');
const failureIdentity = require('./failure-identity');
const state = require('./state');
const { boolFlag } = require('../env-flags');
// The ONE pair of run-scoped role names a hermetic child must not inherit — the same VALUE
// `buildHermeticTestEnv` deletes, read from the SHIPPED single source that
// `tools/lib-test-env.js` also re-exports, never re-spelled. It is NOT required from that developer
// module: `lib/**` ships in the public payload and the repo-root script directory does not, so a
// module-scope load of it here is the abort `tools/check-public-runtime-closure.js` now refuses.
// The module's basename must not start with `test-` either — packages/installer/lib/build-surface.js
// refuses to copy such a payload file, so a literal relative load of it is refused as unresolvable.
const { LIVE_DATA_GUARD_ENV_KEYS } = require('../tier-constants');

// The header the re-run appends its own output under, so a reader can tell it from the gate's own runs.
const RERUN_HEADER = '[triage] post-advance lint rerun on ';
// The persisted receipt (requirement 5). One object, keyed by the advanced tip.
const RECEIPT_FILE = 'post-advance-lint-rerun.json';
// The metrics EVENT row's contract (the row schema, not the state contract). `queue` keeps its own
// constant private, so it is spelled here with the reason it is 2, exactly as `fence.js` does.
const EVENT_CONTRACT = 2;

function postAdvanceRerunEnabled() {
  return boolFlag('LAND_POST_ADVANCE_LINT_RERUN', true);
}

// The env OVERLAY `triage.rerunLintsInWorktree` merges onto the child (`git.js#childEnv` spreads
// `process.env` then assigns this). An `undefined` value is SKIPPED by Node's `spawn`, so the two role
// names reach the lint child UNSET — the landing runner's own role never leaks into a re-run.
function hermeticLintEnv(keys = LIVE_DATA_GUARD_ENV_KEYS) {
  const env = {};
  for (const key of keys) env[key] = undefined;
  return env;
}

function receiptPath(root) {
  return path.join(root, RECEIPT_FILE);
}

function readReceipt(root) {
  return state.readJsonSafe(receiptPath(root));
}

// PURE: the `kind === 'lint'` identities the open ledger carries, deduped, in key order. The ledger's
// KEYS are identity keys (`failure-identity.identityKey`), the exact spelling `recordMainRed` writes,
// so the parse is the one reader every other consumer of the ledger uses.
function lintIdentitiesFromDebt(debt) {
  const out = [];
  const seen = new Set();
  for (const key of debt instanceof Map ? debt.keys() : []) {
    if (typeof key !== 'string' || seen.has(key)) continue;
    seen.add(key);
    const identity = failureIdentity.parseIdentityKey(key);
    if (identity && identity.kind === 'lint') out.push({ key, identity });
  }
  return out;
}

// The `run` facts `main-red-close.runMainRedCloseDecision` reads, built from THIS re-run: a phase is
// GREEN only when every one of its entries in the re-run passed, and each PASS gets the command's own
// `[lint-parallel] PASS <cmd>` line — so `closeEvidenceFor` mints exactly the shape it mints for a gate
// run. PURE.
function factsFromRerun(entries, runs) {
  const greenPhases = new Set();
  const failedPhases = new Set();
  const passedInPhase = new Map();
  const failedInPhase = new Map();
  const passLineByCmd = new Map();
  for (const entry of entries) {
    const run = runs.get(triage.runKey(entry));
    const passed = Boolean(run) && run.status === 0 && !run.timedOut && !run.error;
    (passed ? greenPhases : failedPhases).add(entry.phase);
    const bag = passed ? passedInPhase : failedInPhase;
    if (!bag.has(entry.phase)) bag.set(entry.phase, new Set());
    bag.get(entry.phase).add(entry.cmd);
    if (passed) passLineByCmd.set(entry.cmd, `[lint-parallel] PASS ${entry.cmd} (${entry.phase})`);
  }
  return { greenPhases, failedPhases, passedInPhase, failedInPhase, passLineByCmd };
}

function cachePathsOf(due) {
  const paths = due && due.config ? due.config.cachePaths : null;
  return Array.isArray(paths) ? paths : [];
}

function jobIdFor(tip) {
  return `post-advance-${String(tip).slice(0, 12)}`;
}

// The same key set (order-insensitive), so a tip re-run for the SAME identity set is recognized however
// the ledger happened to enumerate it. PURE.
function sameKeySet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((key) => set.has(key));
}

/**
 * Re-run the lint identities the OPEN ledger names, against `due.tip`, and record the outcome.
 * NEVER throws (its own REPORT); a repository with no lint debt is a no-op with no writes.
 *
 * @param {object} o
 * @param {{root?: string, cwd?: string}} o.ctx the runner context
 * @param {{tip: string, target?: string, validated?: string|null, config?: object}} o.due the advance's
 *   due facts (`tip` is the V just moved to)
 * @param {string} [o.workdir] the repository the re-run runs in (defaults to `ctx.cwd`)
 * @param {object} [o.deps] test seam: `readOpenDebt`, `lintRerunPlan`, `rerunLintsInWorktree`,
 *   `closeMainRed`, `appendMetric`, `signal`
 * @returns {Promise<{applies: boolean, ran: boolean, tip?: string, reran: string[], open: string[],
 *   unresolved: string[], skipped?: string, seconds?: number, error?: string}>}
 */
async function rerunPostAdvanceLints({ ctx, due, workdir = null, deps = {} } = {}) {
  const empty = { applies: false, ran: false, reran: [], open: [], unresolved: [] };
  if (!postAdvanceRerunEnabled()) return empty;
  const root = ctx && ctx.root;
  const tip = due && due.tip;
  const cwd = workdir || (ctx && ctx.cwd);
  if (!root || !tip || !cwd) return empty;
  try {
    return await runRerun({ due, root, tip, workdir: cwd, deps });
  } catch (error) {
    /* REPORT: the fence has already advanced and origin's publish funnel has already run; a re-run is
       EVIDENCE about the new V, never a verdict about main, so a throw is reported and never propagated */
    console.error(`[land] post-advance lint rerun failed for ${String(tip).slice(0, 12)}: ${(error && error.message) || error}`);
    return { ...empty, applies: true, tip, error: (error && error.message) || String(error) };
  }
}

async function runRerun({ due, root, tip, workdir, deps }) {
  const readDebt = typeof deps.readOpenDebt === 'function' ? deps.readOpenDebt : fenceDebt.readOpenDebt;
  const debt = await readDebt(root, workdir, { atOrBefore: tip });
  const lints = lintIdentitiesFromDebt(debt);
  // Requirement 2: no lint identity the FAIL named -> a no-op, with no runner and no write.
  if (!lints.length) return { applies: true, ran: false, tip, reran: [], open: [], unresolved: [] };
  const keys = lints.map((lint) => lint.key);
  // Requirement 5: the bound. A tip already re-run for this identity set is skipped.
  const previous = readReceipt(root);
  if (previous && previous.tip === tip && sameKeySet(previous.identities, keys)) {
    return { applies: true, ran: false, tip, skipped: 'already_rerun', reran: [], open: [], unresolved: [] };
  }
  const planFor = typeof deps.lintRerunPlan === 'function' ? deps.lintRerunPlan : triage.lintRerunPlan;
  const rerun = typeof deps.rerunLintsInWorktree === 'function' ? deps.rerunLintsInWorktree : triage.rerunLintsInWorktree;
  const close = typeof deps.closeMainRed === 'function' ? deps.closeMainRed : require('./queue').closeMainRed;
  const appendMetric = typeof deps.appendMetric === 'function' ? deps.appendMetric : require('./queue').appendMetric;
  const jobId = jobIdFor(tip);
  const started = Date.now();
  const entries = [];
  const unresolved = [];
  for (const lint of lints) {
    // eslint-disable-next-line no-await-in-loop -- one plan per identity, in ledger order
    const plan = await planFor(lint.identity, workdir);
    if (!plan || !plan.phase || !plan.cmd) { unresolved.push(lint.key); continue; }
    entries.push({ phase: plan.phase, cmd: plan.cmd, key: lint.key });
  }
  const outcome = entries.length
    ? await rerun(workdir, {
      dir: train.baseWorktreeDir(workdir, jobId),
      commit: tip,
      lints: entries.map((entry) => ({ phase: entry.phase, cmd: entry.cmd, detail: [] })),
      root,
      jobId,
      signal: deps.signal || null,
      env: hermeticLintEnv(),
      cachePaths: cachePathsOf(due),
      timeoutMs: triage.lintTimeoutMs(due && due.config),
      header: RERUN_HEADER,
    })
    : null;
  const runs = outcome && outcome.runs instanceof Map ? outcome.runs : new Map();
  const decision = mainRedClose.runMainRedCloseDecision({ records: entries.map((entry) => ({ file: entry.key })), run: factsFromRerun(entries, runs) });
  const reran = [];
  for (const entry of decision.close) {
    // eslint-disable-next-line no-await-in-loop -- one record per close, under the same mutex writer
    const record = await close(root, { file: entry.file, closedBy: jobId, evidence: entry.evidence });
    if (record) reran.push(entry.file);
  }
  const seconds = Number(((Date.now() - started) / 1000).toFixed(3));
  const result = { applies: true, ran: Boolean(outcome), tip, reran, open: decision.open, unresolved, seconds };
  persist(root, { tip, identities: keys, reran, open: decision.open, unresolved, at: new Date().toISOString(), seconds }, appendMetric);
  return result;
}

// The receipt and the metrics row (requirements 4/5). BOTH are records, not the verdict: an unwritable
// store is REPORTed on its own and never propagated — the close above already stands.
function persist(root, receipt, appendMetric) {
  try {
    state.writeJsonAtomic(receiptPath(root), receipt);
  } catch (error) {
    /* REPORT: the close is the evidence; an unwritable receipt costs one duplicate re-run on the next
       tick that observes this tip, never a lost close */
    console.warn(`[land] post-advance lint rerun receipt not written: ${(error && error.message) || error}`);
  }
  try {
    appendMetric(root, { contract: EVENT_CONTRACT, event: 'post_advance_lint_rerun', ...receipt });
  } catch (error) {
    /* REPORT: the metrics row is housekeeping; the receipt beside it is the durable record */
    console.warn(`[land] post-advance lint rerun metric not written: ${(error && error.message) || error}`);
  }
}

/**
 * The PASS's origin half, now with the post-advance lint re-run — the ONE chokepoint every advance
 * path reaches (`merge-first.js` calls exactly this). The publish record runs FIRST and its result is
 * returned unchanged (so the origin funnel is never blocked or altered); the re-run runs after it and
 * can never throw.
 */
async function afterValidated(ctx, due, deps = {}) {
  let published = null;
  if (typeof deps.afterValidated === 'function') {
    try {
      published = await deps.afterValidated(ctx, { target: due.target, tip: due.tip });
    } catch (error) {
      /* REPORT: the fence advanced and stands; only the publish was skipped */
      published = null;
    }
  }
  await rerunPostAdvanceLints({ ctx, due, deps });
  return published;
}

module.exports = {
  postAdvanceRerunEnabled,
  hermeticLintEnv,
  receiptPath,
  readReceipt,
  lintIdentitiesFromDebt,
  factsFromRerun,
  sameKeySet,
  rerunPostAdvanceLints,
  afterValidated,
  RERUN_HEADER,
  RECEIPT_FILE,
};
