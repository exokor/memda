'use strict';
// BASE-RED SUBTRACTION for the batch verdict.
//
// A batch fails on the identities its gate named — but main can already be red on some of them, and
// re-gating a batch for a failure main already has is a full gate spent to learn nothing.
// A batch can be requeued `culprit_regate` for an identity the verifier had already recorded red, on an
// ancestor of the batch's base, minutes earlier.
//
// So the batch verdict is a DIFFERENCE, not a sum: the identities the verifier already recorded red
// at (or before) the batch's plan base come out of the failing set FIRST, and only what is left can
// name a member. A batch whose every failing identity is base-red adds no failure — the caller lands
// it through the base-red promotion (`landBaseRedTrain`) and never opens a culprit search or a
// halving.
//
// The evidence, in one place (`baseRedFor`):
//   * the NEWEST `{event:'verify', verdict:'FAIL'}` metrics row — written by `merge-first.js`
//     `runVerifier` — whose `tip` is the plan base or an ancestor of it, and whose `base..tip` range
//     holds none of the commits this batch is landing (a run that covered them is evidence about
//     them, not about main's debt);
//   * the fence observation the last verifier run left behind (`fence-state.json`), when the tip
//     it describes is at or before the plan base: its `identities` are what main was red on then.
//
// An INCONCLUSIVE run is never evidence: only `verdict:'FAIL'` rows with a non-empty identity
// list contribute, and a batch whose log named no identity at all is never "all subtracted" — it keeps
// its INCONCLUSIVE hold, which the caller reaches before ever asking this module.
//
// Read-only: this module opens files for reading and runs `git` probes, and writes nothing.

const { isAncestor } = require('./git');
const stats = require('./stats');
const state = require('./state');
const mergeFirst = require('./merge-first');
const train = require('./train');
// The bare-base rerun is `triage`'s own mechanism and its gate timeout is the bound
// the gate it diagnoses was allowed — required, never re-implemented.
const triage = require('./triage');
// The terminal settles real job records and appends the batch row.
const queue = require('./queue');
const failureIdentity = require('./failure-identity');
const { boolFlag, intFlag } = require('../env-flags');

// `failure-identity.identityKey`'s separator: `kind\0phase\0key`.
const SEP = '\u0000';
const EMPTY = new Set();

// On in source, off only when the operator says so (`LAND_BATCH_BASE_RED=0` restores today's
// verdict for every batch). Read per call, never at load, so a long-lived runner and a test each see
// the environment their process was started with.
function baseRedEnabled() {
  return boolFlag('LAND_BATCH_BASE_RED', true);
}

/**
 * The `{kind, key}` an identityKey names, or null when the string is not one. The subtraction compares
 * on (kind, key) only: a test file's phase is the gate phase it failed under, which two runs of the
 * same file may spell differently, while the file itself is what is red either way.
 * @param {string} identityKey
 * @returns {{kind: string, key: string}|null}
 */
function identityParts(identityKey) {
  const fields = String(identityKey === undefined || identityKey === null ? '' : identityKey).split(SEP);
  if (fields.length !== 3) return null;
  return { kind: fields[0], key: fields[2] };
}

// The comparable spelling of one identityKey — `kind\0key` — or null for a string that is not one.
// A malformed key names nothing this module can compare, so it can never excuse a failure.
function narrow(identityKey) {
  const parts = identityParts(identityKey);
  return parts ? `${parts.kind}${SEP}${parts.key}` : null;
}

/**
 * PURE: `newIdentities = failing − baseRedFor(); PASS iff newIdentities is empty`.
 *
 * `readable` false (or an empty `identities`) is the INCONCLUSIVE shape — a log that named no failure,
 * or a run whose verdict was not a FAIL — and it is NEVER subtracted: there is no claim to
 * make about a batch that named nothing, so its verdict is FAIL.
 *
 * @param {{identities?: Array<object>, baseRed?: Set<string>, readable?: boolean}} o
 * @returns {{verdict: 'PASS'|'FAIL', baseRed: string[], newIdentities: string[], inconclusive: boolean}}
 *          `baseRed` is the identities that came out (full identityKeys, as `baseRedFor` returned
 *          them), `newIdentities` what is left.
 */
function batchVerdict({ identities = [], baseRed = EMPTY, readable = true } = {}) {
  const list = Array.isArray(identities) ? identities : [];
  // Nothing to subtract FROM is not the same as nothing left: an unreadable log, or a set the caller
  // never measured, is INCONCLUSIVE and takes no subtraction at all.
  const evidence = readable && list.length ? new Set([...baseRed].map(narrow).filter(Boolean)) : EMPTY;
  const proven = new Set([...baseRed].filter((key) => typeof key === 'string'));
  const baseRedKeys = [];
  const newIdentities = [];
  for (const identity of list) {
    const key = failureIdentity.identityKey(identity);
    const comparable = narrow(key);
    if (comparable && evidence.has(comparable)) {
      // Report the caller's own spelling of the identity when it is in the evidence set, so a reader
      // sees exactly what the metrics row carried.
      baseRedKeys.push(proven.has(key) ? key : [...baseRed].find((candidate) => narrow(candidate) === comparable));
    } else {
      newIdentities.push(key);
    }
  }
  return {
    verdict: list.length && newIdentities.length === 0 ? 'PASS' : 'FAIL',
    baseRed: baseRedKeys,
    newIdentities,
    inconclusive: !(readable && list.length),
  };
}

// `tip` is the plan base itself, or an ancestor of it. An unresolvable revision (a commit this clone
// does not have — a row written on another box) is not base evidence; it is skipped, never fatal.
function atOrBefore(cwd, tip, planBase) {
  if (!tip || !planBase) return false;
  if (tip === planBase) return true;
  try {
    return isAncestor(cwd, tip, planBase);
  } catch (error) {
    /* expected: a tip this repository cannot resolve is evidence from elsewhere, never a reason to
       fail the batch — the row is skipped like any other ineligible one */
    return false;
  }
}

// Does the row's own `base..tip` range hold a commit this batch is landing? A run that gated those
// commits is evidence about them, and is excluded from the subtraction by construction.
function coversBatchCommit(cwd, row, members) {
  const list = (Array.isArray(members) ? members : []).filter((member) => member && member.tip);
  if (!list.length || !row || !row.base || !row.tip) return false;
  for (const member of list) {
    try {
      if (isAncestor(cwd, row.base, member.tip) && isAncestor(cwd, member.tip, row.tip)) return true;
    } catch (error) {
      /* expected: an unreadable commit is not a match — the row stays eligible */
      continue;
    }
  }
  return false;
}

// The fence observation `merge-first.js` writes (`fence-state.json`). Read through the path that
// module exports and with the same `readJsonSafe` it uses, so a torn or absent file is "no observation
// yet" rather than an error; a file this process cannot read contributes nothing.
function readFenceObservation(root) {
  if (!root) return null;
  try {
    return state.readJsonSafe(mergeFirst.fenceStatePath(root));
  } catch (error) {
    /* REPORT: an unreadable observation file is "no observation yet" — the metrics rows are the
       primary evidence and the subtraction is never made worse by a missing secondary one */
    return null;
  }
}

/**
 * The identities main is ALREADY red on at `planBase` — a `Set<identityKey>`.
 *
 * @param {{root: string, cwd: string}} ctx  the landing root (the metrics store) and a worktree
 * @param {string} planBase                  the batch's plan base (the train's `base`)
 * @param {{workdir?: string, members?: Array<{tip: string}>, rows?: Array<object>}} [opts]
 *        `workdir` overrides `ctx.cwd` for the git probes; `members` are the jobs the batch is
 *        landing (the range exclusion); `rows` injects an already-read metrics stream (a test's
 *        replay of recorded rows — the "records" case).
 * @returns {Promise<Set<string>>}
 */
async function baseRedFor(ctx, planBase, { workdir = null, members = [], rows = null } = {}) {
  const evidence = new Set();
  // The switch gates the whole feature, the reader included: `LAND_BATCH_BASE_RED=0` is "today's
  // verdict", so no caller can obtain evidence the runner is not subtracting.
  if (!baseRedEnabled()) return evidence;
  if (!ctx || !planBase) return evidence;
  const cwd = workdir || ctx.cwd;
  let all = rows;
  if (!Array.isArray(all)) {
    try {
      all = (await stats.readMetrics(ctx.root)).rows;
    } catch (error) {
      /* REPORT: an unreadable metrics stream is "no evidence" — the batch verdict falls back to the
         gate's own identities, which is exactly today's behaviour and never a false subtraction */
      all = [];
    }
  }
  // The newest eligible row WINS and the search stops there: the subtraction is about what main is red
  // on NOW, so an older row — written before main moved on — must not keep excusing identities a later
  // run no longer reproduces.
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const row = all[index];
    if (!row || row.event !== 'verify' || row.verdict !== 'FAIL') continue;
    if (!Array.isArray(row.identities) || !row.identities.length) continue;
    if (!atOrBefore(cwd, row.tip, planBase)) continue;
    if (coversBatchCommit(cwd, row, members)) continue;
    for (const key of row.identities) {
      if (typeof key === 'string' && narrow(key)) evidence.add(key);
    }
    break;
  }
  // …plus what the last verifier run observed main to be red on, when that observation is about a tip
  // this batch is built on (`fence-state.json`). It is a SECOND source on purpose: a verifier run that
  // classified an identity base-red at V advances the fence and records it here, while its metrics row
  // keeps the raw identity list.
  const observation = readFenceObservation(ctx.root);
  if (observation && Array.isArray(observation.identities) && atOrBefore(cwd, observation.tip, planBase)) {
    for (const key of observation.identities) {
      if (typeof key === 'string' && narrow(key)) evidence.add(key);
    }
  }
  return evidence;
}

// --- The bounded attribution ladder's own switches and record ------------------------
//
// The base-red ELIMINATION pass on an `ambiguous` decision — on in source, off only when the
// operator says so (`LAND_ATTRIBUTION_ELIMINATION=0` restores today's halving for every batch). Read per
// FAIL, not at load, so a long-lived runner and a test each see their own environment.
//
// It is ALSO gated by the base-rerun kill switch, `triage.noNewFailuresEnabled()` (`LAND_NO_NEW_FAILURES`).
// The pass IS a base rerun — it reuses `triage`'s own mechanism by design — so an operator who
// turned base reruns off must not have one spent on their behalf, and `LAND_NO_NEW_FAILURES=0` has to
// restore today's behaviour for the LADDER too, not only for the pre-attribution diagnosis
// (the batch halves, and the halves park `base_broken`). Without this the switch held on one
// half of the base work and not the other.
function eliminationEnabled() {
  return boolFlag('LAND_ATTRIBUTION_ELIMINATION', true) && triage.noNewFailuresEnabled();
}

// How many times ONE batch may halve before an `ambiguous` verdict is terminal
// (`attribution_exhausted`). `LAND_MAX_BISECT_ROUNDS=0` is "no bound" — the golden switch that, on its
// own or beside `LAND_ATTRIBUTION_ELIMINATION=0`, leaves the decision sequence exactly as it was.
const DEFAULT_MAX_BISECT_ROUNDS = 3;

function maxBisectRounds() {
  const raw = intFlag('LAND_MAX_BISECT_ROUNDS', DEFAULT_MAX_BISECT_ROUNDS);
  return Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_MAX_BISECT_ROUNDS;
}

// The `ambiguous` route of the FAIL decision. PURE, so the whole rule table is testable
// without a repository; `rounds.bisectRound` rides on the JOB record.
//
// The two rules are deliberately NOT the same kind of thing, and the difference is what keeps the
// earlier rule table byte-identical:
//
//   * the bound is a DECISION RULE. Once the batch has halved `maxRounds` times, an `ambiguous`
//     verdict is terminal (`attribution_exhausted`) — that is true whatever the caller can do next, so
//     it does not depend on `elimination`.
//   * the `elimination` is an ACTION PLAN: "re-run THESE files on bare base before halving". It is
//     returned only to a caller that will run it (`elimination` resolved by that caller — the runner
//     passes `eliminationEnabled()`; see `settleBaseRed`). A pure reader — the FAIL rule table, a
//     `land status` decoder — gets the decision shape it always had, with no plan to act on.
function ambiguousDecision({ identities = [], failing = [], rounds = {}, elimination = false, maxRounds = maxBisectRounds() } = {}) {
  const round = Number.isInteger(rounds && rounds.bisectRound) && rounds.bisectRound > 0 ? rounds.bisectRound : 0;
  if (maxRounds > 0 && round >= maxRounds) return { action: 'bisect', reason: 'attribution_exhausted', identities };
  return elimination
    ? { action: 'bisect', reason: 'ambiguous', identities, elimination: failing.slice() }
    : { action: 'bisect', reason: 'ambiguous', identities };
}

// The halving round a set of members is on — the highest round any of them carries. It
// rides on the JOB (`bisectRound`, a top-level additive field `queue.requeueHalf` spreads unchanged)
// rather than in a process-local counter, so a `yield_to_publish` hand-back — or a runner restart —
// resumes at the NEXT round instead of silently re-running the round that already happened.
function bisectRoundOf(members) {
  let round = 0;
  for (const member of Array.isArray(members) ? members : []) {
    const value = member && Number(member.bisectRound);
    if (Number.isInteger(value) && value > round) round = value;
  }
  return round;
}

/**
 * The verdict of the base-red ELIMINATION pass for one
 * `ambiguous` batch — `files` differenced against the bare-base rerun's `failedOnBase`.
 *
 * PURE, and the same set algebra as `batchVerdict` (it builds the identity keys and asks it), so
 * "everything the batch failed on is also red on bare base" has ONE implementation:
 *   * `allBaseRed` — every file came out; the batch adds no failure and is settled `base_red`;
 *   * `baseRed`    — the files the elimination removed (main's debt);
 *   * `newFailing` — what is left, and the ONLY set that may name a member.
 *
 * An empty `files` is never `allBaseRed`: there is no claim to make about a batch that named nothing.
 *
 * @param {{files?: string[], failedOnBase?: string[]}} o
 * @returns {{allBaseRed: boolean, baseRed: string[], newFailing: string[]}}
 */
function eliminationVerdict({ files = [], failedOnBase = [] } = {}) {
  const list = (Array.isArray(files) ? files : []).map(String).filter(Boolean);
  const failed = new Set((Array.isArray(failedOnBase) ? failedOnBase : []).map(String).filter(Boolean));
  const identity = (file) => failureIdentity.identityKey({ kind: 'test', phase: '', key: file });
  const evidence = new Set([...failed].map(identity));
  const outcome = batchVerdict({ identities: list.map((file) => ({ kind: 'test', phase: '', key: file })), baseRed: evidence });
  const names = (keys) => keys.map((key) => {
    const parts = identityParts(key);
    return parts ? parts.key : String(key);
  });
  return {
    allBaseRed: list.length > 0 && outcome.verdict === 'PASS',
    baseRed: names(outcome.baseRed),
    newFailing: names(outcome.newIdentities),
  };
}

/**
 * The base-red ELIMINATION pass for the `ambiguous`
 * decision `decideFailedBatch` returned. Chromium's CQ rule ("re-run without the patch") and Zuul's
 * "re-test the rest without the failed change", reached from the one route that had neither.
 *
 * The evidence is the UNION of the two readings the repository already has:
 *   * `baseRedFor` — what the verifier already RECORDED red at (or before) the plan base (the
 *     subtraction, reused, never re-implemented); and
 *   * `rerun(files)` — the caller's bare-base rerun of the elimination set (`train.rerunOnBase`, the
 *     same base-rerun mechanism `triage.triageFailures` drives; this module writes no second one).
 *
 * Returns:
 *   * `{action:'base_red', landed}` — every elimination file is main's debt, so the caller settles the
 *     batch through `landBaseRedTrain` (no halve, no requeue);
 *   * `{action:'halve', baseRed, newFailing}` — the failure is (at least partly) this train's, so the
 *     caller halves ONCE with the elimination set removed from the identities the metric row records.
 *
 * A rerun that cannot RUN, and an unreadable store, are both "no evidence": the batch halves exactly as
 * it would have without the pass — never a false `base_red`.
 *
 * @param {{root: string, cwd: string}} ctx
 * @param {{decision: object, batch: object, rerun?: Function}} o
 * @returns {Promise<{action: 'base_red'|'halve', baseRed: string[], newFailing: string[], landed: object|null}>}
 */
async function settleElimination(ctx, { decision = null, batch = null, rerun = null } = {}) {
  if (!batch) throw new Error('base-red: settleElimination needs a batch');
  const files = (Array.isArray(decision && decision.elimination) ? decision.elimination : []).map(String).filter(Boolean);
  if (!files.length) return { action: 'halve', baseRed: [], newFailing: [], landed: null };
  const recorded = await readEvidence(ctx, batch.built.base, { workdir: batch.workdir, members: batch.landingNow });
  // `readEvidence` answers a Set; `namesOfKind` reads an array (its callers pass `batchVerdict` output).
  const failedOnBase = new Set(namesOfKind([...recorded], 'test', 'phase'));
  if (typeof rerun === 'function') {
    let outcome = null;
    try {
      outcome = await rerun(files);
    } catch (error) {
      /* REPORT: a rerun that could not run proves nothing about base — the batch halves exactly as it
         would have without the pass, which is today's behaviour and never a false base-red reading */
      console.error(`[landing] base-red: elimination rerun failed for batch ${batch.batchId}: ${error && error.message}`);
      outcome = null;
    }
    for (const file of (outcome && Array.isArray(outcome.failedOnBase) ? outcome.failedOnBase : [])) {
      if (typeof file === 'string' && file) failedOnBase.add(file);
    }
  }
  const verdict = eliminationVerdict({ files, failedOnBase: [...failedOnBase] });
  if (!verdict.allBaseRed) return { action: 'halve', baseRed: verdict.baseRed, newFailing: verdict.newFailing, landed: null };
  const baseRedIdentities = verdict.baseRed.map((file) => {
    const fromLog = (Array.isArray(decision.identities) ? decision.identities : [])
      .find((identity) => identity && identity.kind === 'test' && identity.key === file);
    return failureIdentity.identityKey(fromLog || { kind: 'test', phase: '', key: file });
  });
  return {
    action: 'base_red',
    baseRed: verdict.baseRed,
    newFailing: [],
    landed: {
      batchId: batch.batchId, workdir: batch.workdir, config: batch.config, built: batch.built,
      landingNow: batch.landingNow, token: batch.token, attempt: batch.attempt, logFile: batch.logFile,
      gateSeconds: batch.gateSeconds, gateTelemetry: batch.gateTelemetry, windowBefore: batch.windowBefore,
      baseRed: verdict.baseRed,
      lintBaseRed: [],
      baseRedIdentities,
      // The route's own marker: this promotion came from the ELIMINATION pass (`ambiguous`), not from the
      // pre-attribution subtraction (`triage.land_base_red`). The scorecard's `attributionBaseRed`
      // counts exactly this route.
      attributionElimination: true,
      eliminationRound: Number.isInteger(batch.bisectRound) ? batch.bisectRound : 0,
    },
  };
}

/**
 * The runner's bare-base rerun, bound to the ONE base-rerun mechanism
 * this repository has — `train.rerunOnBase`, the same call `triage.triageFailures` drives. It is
 * exported so `batch-runner.js` (at its line cap) binds a call rather than a second copy.
 * @param {{root: string, workdir: string, base: string, batchId: string, config: object, signal?: object}} o
 * @returns {(files: string[]) => Promise<{failedOnBase: string[]}>}
 */
function baseRerun({ root, workdir, base, batchId, config, signal }) {
  return (files) => train.rerunOnBase(workdir, {
    base, files, root, jobId: batchId, signal,
    cachePaths: config && Array.isArray(config.cachePaths) ? config.cachePaths : [],
    // Bounded by the same timeout the gate it diagnoses was allowed (triage's own rule, shared).
    timeoutMs: triage.gateTimeoutMs(config),
  });
}

/**
 * The ladder's TERMINAL — attribution ran, named no
 * member, the elimination pass did not settle it, and this batch has already halved
 * `LAND_MAX_BISECT_ROUNDS` times.
 *
 * Every member finishes `failed/attribution_exhausted` with the gate's own evidence attached, and ONE
 * batch row carries `bisectReason: 'attribution_exhausted'` — the field `land stats --json` counts as
 * `attributionExhausted` and `--check` fails on. The window is NOT bumped: nothing about this
 * verdict says how wide the next train should be.
 *
 * @param {{root: string}} ctx
 * @returns {{jobs: object[], bisect: null}}
 */
function finishAttributionExhausted(ctx, {
  batchId, reason, landingNow, built, logFile, gateSeconds, gateTelemetry, windowBefore, identities, bisectRound, progress,
}) {
  const round = Number.isInteger(bisectRound) ? bisectRound + 1 : bisectRound;
  const results = queue.finishBatch(ctx.root, batchId, landingNow, (member) => ({
    state: 'failed',
    reason: 'attribution_exhausted',
    verdict: 'FAIL',
    base: built.base,
    tree: built.tree,
    train: built.train,
    gateLog: logFile,
    gate: gateTelemetry,
    batch: member.batch,
    timestamps: { ...(member.timestamps || {}), gated: queue.nowIso() },
  }), {
    gateSeconds,
    gate: gateTelemetry,
    metric: {
      members: landingNow.map((m) => m.id),
      verdict: 'FAIL',
      reason,
      bisectReason: 'attribution_exhausted',
      bisectRound: round,
      gateSeconds,
      windowBefore,
      windowAfter: windowBefore,
      gate: gateTelemetry,
      ...(Array.isArray(identities) ? { identities: identities.map((identity) => failureIdentity.identityKey(identity)) } : {}),
    },
  });
  if (typeof progress === 'function') {
    progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — attribution exhausted after ${round} bisect round(s); ${landingNow.length} member(s) finished failed`);
  }
  return { jobs: results, bisect: null };
}

/**
 * The whole FAIL-path outcome the bounded
 * ladder adds, in one call — `null` when the ladder has nothing to say and the caller continues into the
 * culprit scan and the halving exactly as before.
 *
 *   * `attribution_exhausted` settles every member `failed/attribution_exhausted` (the terminal);
 *   * An `ambiguous` verdict runs the ELIMINATION pass and, when every elimination file is red on
 *     bare base, promotes the batch through `land` (the caller's `landBaseRedTrain`, INJECTED so this
 *     module never reaches back into the runner).
 *
 * @param {{root: string}} ctx
 * @param {{land: Function, progress?: Function}} hooks
 * @returns {Promise<{jobs: object[], bisect: object[]|null}|null>}
 */
async function settleLadder(ctx, {
  decision, workdir, config, built, landingNow, token, attempt, logFile, gateSeconds, gateTelemetry, windowBefore,
  reason, signal, batchId, land, progress,
}) {
  if (decision.reason === 'attribution_exhausted') {
    return finishAttributionExhausted(ctx, {
      batchId, reason, landingNow, built, logFile, gateSeconds, gateTelemetry, windowBefore,
      identities: decision.identities, bisectRound: bisectRoundOf(landingNow), progress,
    });
  }
  if (decision.reason !== 'ambiguous' || !Array.isArray(decision.elimination) || !decision.elimination.length) return null;
  const step = await settleElimination(ctx, {
    decision,
    batch: { batchId, workdir, config, built, landingNow, token, attempt, logFile, gateSeconds, gateTelemetry, windowBefore, bisectRound: bisectRoundOf(landingNow) },
    rerun: baseRerun({ root: ctx.root, workdir, base: built.base, batchId, config, signal }),
  });
  if (typeof progress === 'function') {
    progress(`batch ${batchId}: FAIL (${reason || 'gate'}) — ambiguous attribution; base-red elimination over ${decision.elimination.length} file(s): ${step.baseRed.length} base-red, ${step.newFailing.length} this train's`);
  }
  return step.landed ? land(step.landed) : null;
}

/**
 * The bare names (`failure-identity`'s `key`) of a base-red identity set — the spelling every existing
 * reader uses: the main-red ledger's `file`, a metric row's `baseRed`, a wake paragraph.
 * @param {Iterable<string>} identities
 * @returns {string[]}
 */
function baseRedNames(identities) {
  const names = [];
  for (const key of identities || []) {
    const parts = identityParts(key);
    if (parts && !names.includes(parts.key)) names.push(parts.key);
  }
  return names;
}

/**
 * The bare names of the identities of the given KINDS, in order. A test file's identity (and a phase
 * identity, which names a phase rather than a file) answer the main-red ledger's `file` column, and a
 * lint command answers its lint column — the same split `triage.decideAfterTriage` reports.
 * @param {Iterable<string>} identities
 * @param {...string} kinds
 * @returns {string[]}
 */
function namesOfKind(identities, ...kinds) {
  const wanted = new Set(kinds);
  const picked = (Array.isArray(identities) ? identities : []).filter((key) => {
    const parts = identityParts(key);
    return Boolean(parts) && wanted.has(parts.kind);
  });
  return baseRedNames(picked);
}

// `baseRedFor` with the failure folded into "no evidence": a store this process cannot read is never a
// subtraction (the batch keeps the gate's own identities) and never a crashed runner.
async function readEvidence(ctx, planBase, { workdir, members }) {
  if (!baseRedEnabled()) return EMPTY;
  try {
    return await baseRedFor(ctx, planBase, { workdir, members });
  } catch (error) {
    /* REPORT: an unreadable store is "no evidence" — the batch keeps the gate's own identities */
    console.error(`[landing] base-red: evidence unreadable at ${String(planBase).slice(0, 12)}: ${error && error.message}`);
    return EMPTY;
  }
}

/**
 * The subtraction, wired for ONE failed batch, so that the runner grows
 * by a call rather than by a second copy of the verdict.
 *
 * `o.decide` is the runner's `decideFailedBatch`, kept injected because the wiring must not fork
 * the decision logic; `o.batch` carries that call's own inputs (`selection`, `members`, `ejectUsed`,
 * `attributeEnabled`) plus the `landBaseRedTrain` arguments. Returns `{decision, landed}`:
 *   * `decision` — `decide()`'s answer, with the base-red names already taken out of `failingFiles`
 *     and of `lintNew`: only what survives both — main's debt removed — can name a member;
 *   * `landed` — the `landBaseRedTrain` argument object when EVERY failing identity came out, i.e. the
 *     batch is a PASS by subtraction, or null when the batch must be decided as it always was.
 *
 * Nothing is subtracted for a log that named no identity, an unreadable one, or an off switch:
 * there is no claim to make about a batch that named no failure, so it keeps the gate's own verdict.
 *
 * @param {{root: string, cwd: string}} ctx
 * @param {{logText?: string, triageDecision?: object|null, batch?: object|null, decide?: Function}} o
 * @returns {Promise<{decision: object, landed: object|null}>}
 */
async function settleBaseRed(ctx, { logText = '', triageDecision = null, batch = null, decide = null } = {}) {
  if (!batch || typeof decide !== 'function') throw new Error('base-red: settleBaseRed needs a batch and decide()');
  const identitySet = failureIdentity.identitiesFromLog(logText || '', { root: ctx.cwd });
  const identities = Array.isArray(identitySet.identities) ? identitySet.identities : [];
  // The gate's own base rerun already ran — attribution saw ONLY the failures base did
  // not reproduce (`newFailing`), and a lint command base did not reproduce is this train's own.
  const triageFailing = triageDecision && triageDecision.action === 'attribute' ? triageDecision.newFailing : null;
  const lints = triageDecision && Array.isArray(triageDecision.lintNew) ? triageDecision.lintNew : null;
  const evidence = identitySet.readable && identities.length
    ? await readEvidence(ctx, batch.built.base, { workdir: batch.workdir, members: batch.landingNow })
    : EMPTY;
  const redNames = evidence.size ? new Set(baseRedNames(evidence)) : null;
  const keep = (name) => !(redNames && redNames.has(name));
  const parsed = train.failedFilesFromLog(logText || '', { root: ctx.cwd });
  const decision = decide({
    selection: batch.selection,
    logText,
    // The VERIFIED checkout the batch gated (`ctx.cwd`) — the batch decision's own identity/unit reads
    // (`decideFailedBatch`) must spell a file against it, never this code's tree (landing-verifier defect).
    root: ctx.cwd,
    members: batch.members,
    // The halve count rides on `rounds` beside `ejectUsed`, read back off the
    // members' records — the same persistence rule, so a `yield_to_publish` hand-back resumes at the
    // NEXT round rather than re-running the one that already happened.
    rounds: { ejectUsed: batch.ejectUsed, bisectRound: batch.bisectRound },
    attributeEnabled: batch.attributeEnabled,
    // The runner is the caller that can ACT on the elimination plan, so it is the caller
    // that resolves the switches — and the plan is offered exactly when both allow it (the flag, and
    // the base-rerun kill switch the pass itself depends on).
    elimination: eliminationEnabled(),
    ...(triageFailing || redNames ? { failingFiles: (triageFailing || parsed.tests).filter(keep) } : {}),
    ...(lints ? { lintNew: lints.filter(keep) } : {}),
  });
  if (!evidence.size) return { decision, landed: null };
  const outcome = batchVerdict({ identities, baseRed: evidence });
  if (outcome.verdict !== 'PASS') return { decision, landed: null };
  return {
    decision,
    landed: {
      batchId: batch.batchId, workdir: batch.workdir, config: batch.config, built: batch.built,
      landingNow: batch.landingNow, token: batch.token, attempt: batch.attempt, logFile: batch.logFile,
      gateSeconds: batch.gateSeconds, gateTelemetry: batch.gateTelemetry, windowBefore: batch.windowBefore,
      baseRed: namesOfKind(outcome.baseRed, 'test', 'phase'),
      lintBaseRed: namesOfKind(outcome.baseRed, 'lint'),
      baseRedIdentities: outcome.baseRed,
    },
  };
}

// The batch verdict is a DIFFERENCE, not a
// sum. This is the runner's own half of the subtraction, kept out of `runBatchOnce` on purpose (a frozen
// function grows by nothing, and the wiring is new code) — the caller hands over its locals and gets
// back `{decision, landed}`, or `null` when this is not a test failure at all, in which case the caller
// decides exactly as it did before.
//
// `settleBaseRed` takes main's ALREADY-recorded debt — the verifier's own metrics rows at (or before) the
// plan base, plus the fence observation — out of the failing set BEFORE anything can name a member, and
// hands back the base-red landing when nothing is left. A batch can pay a full
// re-gate (`culprit_not_reproduced` → `culprit_regate`) for an identity the verifier had recorded red on
// an ancestor of the batch's base. A log that named nothing, and an unreadable store,
// are never subtracted: the batch keeps the gate's own verdict byte for byte.
async function settleForBatch(ctx, {
  testFailure, reason, logText, triageDecision, drawnMembers = [], ...batch
}, hooks) {
  const { decideFailedBatch, memberPathsOf, attributeEnabled, progress } = hooks;
  if (!testFailure) return null;
  const step = await settleBaseRed(ctx, {
    logText,
    triageDecision,
    decide: decideFailedBatch,
    batch: {
      ...batch,
      members: memberPathsOf(batch.workdir, batch.built.base, batch.landingNow),
      ejectUsed: drawnMembers.some((member) => Boolean(member.batch && member.batch.ejectUsed)),
      // The batch's halve count, read off the members' own records (a
      // `land status` reader can reconstruct the whole ladder from them).
      bisectRound: batch.bisectRound,
      attributeEnabled: attributeEnabled(),
    },
  });
  if (step.landed) {
    progress(`batch ${batch.batchId}: FAIL (${reason}) — every failing identity is base-red at ${batch.built.base.slice(0, 12)} (${step.landed.baseRedIdentities.length} identity/ies); landing as base-red, no culprit scan`);
  }
  return step;
}

module.exports = {
  settleForBatch,
  baseRedEnabled,
  identityParts,
  batchVerdict,
  baseRedFor,
  baseRedNames,
  namesOfKind,
  settleBaseRed,
  atOrBefore,
  // The elimination pass for an `ambiguous` decision —
  // exported so the runner grows by a call, and so the pure verdict is testable without a repository.
  eliminationVerdict,
  settleElimination,
  // The bare-base rerun, the terminal, and the two switches plus the
  // round reader the decision and the runner both ask about.
  baseRerun,
  finishAttributionExhausted,
  settleLadder,
  ambiguousDecision,
  eliminationEnabled,
  maxBisectRounds,
  DEFAULT_MAX_BISECT_ROUNDS,
  bisectRoundOf,
};
