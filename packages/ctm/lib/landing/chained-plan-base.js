'use strict';
// The CHAINED plan base the post-merge verifier hands the gate.
//
// The problem this answers, in one line: the verifier plans main's tip T against the FENCE V
// (`refs/landing/validated/<target>`). While the fence holds, `V..T` grows, and a plan range of many
// commits selects almost the whole tree against almost nothing at a few commits -- so a verifier run
// that should re-prove a handful of landed commits re-proves the world.
//
// The rule: plan from P = M, where M is the `prev` that `strict-changed-base.js#strictChangedBase`
// ALREADY finds (the tip of the newest GATED PASS/FAIL `event:'verify'` row for this target, an
// ancestor of T, a descendant of V) when the chain proves out, else from V -- byte-identical to today.
// `M..T` is exactly the train this run newly sees, so the plan is narrow by construction.
//
// A narrow plan base is only sound when nothing M's run named falls out of the plan's reach. M's
// verify row named identities (`${kind}\0${phase}\0${key}`, `failure-identity.js#identityKey`); every
// `kind:'test'` one is FORCE-INCLUDED (its file, `key`), minus the ones a quarantine ledger in T's own
// tree excuses, PLUS every quarantine entry present at M and absent at T (a released entry is a file
// whose failures M's run counted and T's tree no longer forgives -- so it must run).
//
// Fall back to V (never a guess) when the chain cannot be proven, with the exact reason:
// `fallback:flag_off` (`LAND_VERIFY_CHAINED_BASE === '0'`), `fallback:no_prev` (no gated prev row),
// `fallback:verdict` (M's row is not PASS/FAIL), `fallback:hold_load` (M's row is a `hold_load` run), `fallback:fail_fast` (M's FAIL stopped early),
// `fallback:ledger_unreadable` (a ledger at M or T does not parse), `fallback:phase_identity` (M named a
// `phase`/`lint` identity no `phase:<name>` entry at T excuses), `fallback:include_over_max` (the
// include list is longer than `LAND_VERIFY_CHAIN_INCLUDE_MAX`, default 200).
//
// This module moves the PLANNER's base only. The fence decision (`fenceDecision`), the triage
// base rerun and `newIdentities` keep reading V (`due.validated` / `base`), and `merge-first.js` skips
// the milestone narrowing (`verify-milestone.js#narrowDue`) exactly when `reason === 'chained'` -- a
// chained run re-proves the NEWEST tip, which is the whole point.
//
// The pure decision (`decideChain`) takes M's parsed row plus the two parsed ledger sets, so it unit-tests
// with no repository, no child process and no clock. The git reads are `git show <commit>:<ledger>`
// through `lib/landing/git.js#runGitRaw` (the module the rest of the landing queue uses -- never a second
// git wrapper). Ledger directories come from `tools/lib-repo-layout.js#projectDirs` (the ONE layout table),
// so the OSS export's `packages/ctm/` spelling is found exactly like `packages/ctm/`.

const failureIdentity = require('./failure-identity');
const git = require('./git');
const { strictChangedBase } = require('./strict-changed-base');
const verifyMilestone = require('./verify-milestone');

// How many paths the include list may carry before the chain is refused (`fallback:include_over_max`).
// A list longer than this is not a narrower plan than V -- it is evidence the chain measured the wrong
// window, so V stands.
const CHAIN_INCLUDE_MAX_DEFAULT = 200;
// The one ledger path, PROJECT-relative (tools/lib-repo-layout.js#projectDirs gives the project directory;
// `''` is the checkout's own ledger).
const LEDGER_REL = 'tests/quarantine.json';
// The two phase-ledger spellings, verbatim from tools/quarantine-lib.js (`PHASE_FILE_PREFIX`/`PHASE_SENTINEL`):
// a phase is quarantined by an entry whose `file` is `phase:<name>`, whole-phase by the `(phase)` sentinel.
// Spelled here because this module reads a ledger through `git show` and never loads the runner lib.
const PHASE_FILE_PREFIX = 'phase:';
const PHASE_SENTINEL = '(phase)';
const FLAG = 'LAND_VERIFY_CHAINED_BASE';
const MAX_FLAG = 'LAND_VERIFY_CHAIN_INCLUDE_MAX';

let layoutCache = null;
/** The one layout table, loaded on first use (the `lib/landing/auto-quarantine.js#repoLayout` idiom). */
function repoLayout() {
  try {
    return require('../../../../tools/lib-repo-layout');
  } catch (error) {
    /* HANDLE: MODULE_NOT_FOUND in a runtime snapshot without the repo-root bin/ -- with no layout table
       only the checkout's own `tests/quarantine.json` can be named, and the chain narrows accordingly */
    if (error && error.code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * The ledger files to read, as `{dir, ledger}`: the checkout's own (`dir: ''`) plus one per project
 * directory `tools/lib-repo-layout.js#projectDirs` reports. Sorted, so the read order is deterministic.
 * @param {string} root the checkout being planned
 * @returns {Array<{dir: string, ledger: string}>}
 */
function ledgerTargets(root) {
  const dirs = new Set(['']);
  const layout = repoLayout();
  if (layout) {
    let table;
    try {
      table = layout.projectDirs(root);
    } catch (error) {
      /* REPORT: an unreadable layout is not a chain decision -- the checkout's own ledger still stands */
      console.warn(`[chained-plan-base] layout table unreadable: ${(error && error.message) || error}`);
      table = {};
    }
    for (const dir of Object.values(table || {})) if (dir) dirs.add(dir);
  }
  return [...dirs].sort().map((dir) => ({ dir, ledger: dir ? `${dir}/${LEDGER_REL}` : LEDGER_REL }));
}

/** `git show <commit>:<ledger>` -- the ledger's bytes at `commit`, or `null` when the file is absent. */
function readCommitFile(cwd, commit, ledger) {
  const res = git.runGitRaw(cwd, ['show', `${commit}:${ledger}`]);
  return res && res.status === 0 ? res.stdout : null;
}

/**
 * Every quarantine entry at `commit`, with `file` normalised to the REPO-relative spelling an identity
 * key uses (the ledger's own `file` is project-relative: `tools/quarantine-lib.js` + `auto-quarantine.js#ledgerFor`
 * strip the project directory). A missing ledger is no entries; an unparsable one is `unreadable` -- never
 * a silent empty set (the `fallback:ledger_unreadable`).
 */
function readLedgers({ cwd, root, commit, readFile }) {
  const entries = [];
  for (const target of ledgerTargets(root)) {
    const text = readFile(cwd, commit, target.ledger);
    if (text === null || text === undefined) continue;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      /* An unparsable ledger cannot prove the chain -- refuses with `fallback:ledger_unreadable` */
      return { unreadable: true, entries: [] };
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return { unreadable: true, entries: [] };
    for (const entry of parsed.entries) {
      if (!entry || typeof entry !== 'object') continue;
      const file = typeof entry.file === 'string' ? entry.file : '';
      const test = typeof entry.test === 'string' ? entry.test : '';
      if (!file || !test) continue;
      entries.push({ file: target.dir ? `${target.dir}/${file}` : file, test });
    }
  }
  return { unreadable: false, entries };
}

/** True when a `phase:<name>` entry at T excuses this `phase`/`lint` identity (whole-phase sentinel, or
 *  the lint command's exact row). PURE. Mirrors `tools/quarantine-lib.js#findPhaseQuarantine`'s two arms. */
function phaseExcused(entries, identity) {
  const file = `${PHASE_FILE_PREFIX}${identity.phase}`;
  return entries.some((entry) => entry.file === file && (entry.test === PHASE_SENTINEL || entry.test === identity.key));
}

/**
 * The include list. PURE: M's parsed identity keys plus the two ledger sets, nothing else.
 *
 *   (a) every `kind:'test'` identity's file that no ledger entry at T excuses;
 *   (b) every entry present at M and absent at T (a RELEASED quarantine entry -- its file's failures M
 *       counted and T's tree no longer forgives).
 *
 * `(file)` sentinel and a named case are the same fact at this granularity (the runner reruns the file
 * either way), so any T entry on a file excuses that file's identities -- exactly the whole-file reading
 * `tools/test-process-launcher.js#classifyRecordFacts` made the ledger's meaning in <sha>.
 * Sorted, so two runs over the same row emit identical bytes.
 */
function chainInclude({ identities, ledgersAtT, ledgersAtM }) {
  const excusedFiles = new Set(ledgersAtT.map((entry) => entry.file));
  const atTs = new Set(ledgersAtT.map((entry) => `${entry.file}\t${entry.test}`));
  const include = [];
  const seen = new Set();
  const push = (file) => {
    if (!file || seen.has(file) || file.startsWith(PHASE_FILE_PREFIX)) return;
    seen.add(file);
    include.push(file);
  };
  for (const identity of identities) {
    if (identity.kind === 'test' && !excusedFiles.has(identity.key)) push(identity.key);
  }
  for (const entry of ledgersAtM) {
    if (atTs.has(`${entry.file}\t${entry.test}`)) continue;
    push(entry.file);
  }
  return include.sort();
}

/**
 * The PURE decision. No fs, no git, no clock.
 *
 * @param {{row?: object|null, prev?: string|null, validated?: string|null, includeMax?: number,
 *          env?: object, ledgersAtT?: Array, ledgersAtM?: Array, unreadable?: boolean}} o
 *   `row` M's `event:'verify'` metrics row, `prev` its resolved commit (`strictChangedBase.prev`),
 *   `validated` V, `unreadable` a ledger that did not parse.
 * @returns {{planBase: (string|null), reason: string, include: string[]}}
 */
function decideChain({
  row = null,
  prev = null,
  validated = null,
  includeMax = CHAIN_INCLUDE_MAX_DEFAULT,
  env = {},
  ledgersAtT = [],
  ledgersAtM = [],
  unreadable = false,
} = {}) {
  const fallback = (reason) => ({ planBase: validated || null, reason, include: [] });
  if (env && env[FLAG] === '0') return fallback('fallback:flag_off');
  if (!row || typeof row !== 'object' || typeof prev !== 'string' || !prev) return fallback('fallback:no_prev');
  if (row.verdict !== 'PASS' && row.verdict !== 'FAIL') return fallback('fallback:verdict');
  if (row.fence === 'hold_load') return fallback('fallback:hold_load');
  // A fail-fast FAIL stopped at its first failure: the files after it never ran at M, so M..T
  // would certify tests nobody ran. Only a complete run may anchor the chain.
  if (row.verdict === 'FAIL' && row.failFast) return fallback('fallback:fail_fast');
  if (unreadable) return fallback('fallback:ledger_unreadable');
  const identities = (Array.isArray(row.identities) ? row.identities : []).map(failureIdentity.parseIdentityKey).filter(Boolean);
  if (identities.some((identity) => identity.kind !== 'test' && !phaseExcused(ledgersAtT, identity))) return fallback('fallback:phase_identity');
  const include = chainInclude({ identities, ledgersAtT, ledgersAtM });
  if (include.length > includeMax) return fallback('fallback:include_over_max');
  return { planBase: prev, reason: 'chained', include };
}

/** `LAND_VERIFY_CHAIN_INCLUDE_MAX` (default 200): `CHAIN_INCLUDE_MAX_DEFAULT` for an absent/malformed value. */
function includeMaxFromEnv(env = process.env) {
  const raw = env && env[MAX_FLAG];
  if (raw === undefined || raw === null || String(raw).trim() === '') return CHAIN_INCLUDE_MAX_DEFAULT;
  const value = Number(String(raw).trim());
  return Number.isInteger(value) && value >= 0 ? value : CHAIN_INCLUDE_MAX_DEFAULT;
}

/**
 * The plan base this run's gate should plan from.
 *
 * `strict` is the result the caller ALREADY has from `strictChangedBase` (this module never reads
 * the metrics stream -- there is exactly one reader). Never throws: a git or parse failure is REPORTED and
 * answered with V.
 *
 * @param {{cwd: string, root: string, validated: string|null, tip: string, strict?: object,
 *          env?: object, readFile?: Function}} o
 * @returns {Promise<{planBase: (string|null), reason: string, include: string[]}>}
 */
async function chainedPlanBase({ cwd, root, validated, tip, strict, env = process.env, readFile = readCommitFile } = {}) {
  const includeMax = includeMaxFromEnv(env);
  const off = { planBase: validated || null, reason: 'fallback:flag_off', include: [] };
  if (env && env[FLAG] === '0') return off;
  // A row-less / unresolved strict result is "no prev": the chain has nothing to chain from.
  if (!strict || strict.reason !== null || !strict.prev || !strict.row) {
    return decideChain({ row: null, validated, env, includeMax });
  }
  let atT;
  let atM;
  try {
    atT = readLedgers({ cwd, root, commit: tip, readFile });
    atM = readLedgers({ cwd, root, commit: strict.prev, readFile });
  } catch (error) {
    /* An unreadable ledger cannot prove the chain -- falls back to V rather than guessing */
    console.warn(`[chained-plan-base] falling back to the plan base: ${(error && error.message) || error}`);
    return { planBase: validated || null, reason: 'fallback:ledger_unreadable', include: [] };
  }
  if (atT.unreadable || atM.unreadable) {
    console.warn(`[chained-plan-base] falling back to the plan base: a quarantine ledger did not parse at ${tip} or ${strict.prev}`);
  }
  return decideChain({
    row: strict.row,
    prev: strict.prev,
    validated,
    includeMax,
    env,
    ledgersAtT: atT.entries,
    ledgersAtM: atM.entries,
    unreadable: atT.unreadable || atM.unreadable,
  });
}

/**
 * The strict changed window AND the chained plan base for one run, asked together so the metrics stream is
 * read once (`strictChangedBase`'s `prev` IS M). `base` is the run's plan base V.
 */
async function planChainFor(ctx, due, base) {
  const strict = await strictChangedBase({ cwd: ctx.cwd, root: ctx.root, base, tip: due.tip, target: due.target });
  const chain = await chainedPlanBase({ cwd: ctx.cwd, root: ctx.root, validated: base, tip: due.tip, strict });
  return { strict, chain };
}

/**
 * `runVerifier`'s one read of both bases: the pair `chainNarrow` already computed for this `due` when it
 * could (the metrics stream read once), else computed here (a direct caller, or a `due` whose tip the
 * milestone narrowing moved -- the window then belongs to the narrowed tip).
 */
async function resolvePlanBases(ctx, due, base) {
  if (due && due.planStrict && due.planChain) return { strict: due.planStrict, chain: due.planChain };
  return planChainFor(ctx, due, base);
}

/**
 * The chain is computed BEFORE the milestone narrowing, and the narrowing is SKIPPED when it applies
 * (`reason === 'chained'`) -- a chained run re-proves the newest tip by construction. The decision rides
 * back on `due` (`planChain`/`planStrict`) so `runVerifier` never asks a second time. The narrowing is
 * the untouched `verify-milestone.js` call in every other case; the strict window is carried only when the
 * tip did not move (a narrowed tip owns a different window).
 */
async function chainNarrow(ctx, due, deps = {}) {
  if (!due || !due.tip || !due.base || due.cachedPass) return verifyMilestone.narrowDue(ctx, due, deps);
  const { strict, chain } = await planChainFor(ctx, due, due.base);
  if (chain.reason === 'chained') return { ...due, planChain: chain, planStrict: strict };
  const next = await verifyMilestone.narrowDue(ctx, due, deps);
  if (next.tip === due.tip) {
    next.planChain = chain;
    next.planStrict = strict;
  }
  return next;
}

/** The `built` fields the chain adds, or `{}` -- so a fallback builds byte-identical to today. */
function chainBuilt(chain, base) {
  if (!chain || chain.reason !== 'chained' || !chain.planBase || chain.planBase === base) return {};
  return { planBase: chain.planBase, planInclude: chain.include };
}

module.exports = {
  CHAIN_INCLUDE_MAX_DEFAULT,
  LEDGER_REL,
  decideChain,
  chainInclude,
  chainedPlanBase,
  planChainFor,
  resolvePlanBases,
  chainNarrow,
  chainBuilt,
};
