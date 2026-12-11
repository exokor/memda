'use strict';

// The orchestrator: resolve repos and ownership, snapshot
// holders, classify, and in --apply remove only what still passes every rule at act
// time -- writing the ledger and last-report.json. In dry-run (the default) it prints
// and writes nothing.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gitlib = require('./git');
const classify = require('./classify');
const remove = require('./remove');
const salvage = require('./salvage');
const ownershipLib = require('./ownership');
const { holderSource } = require('./holders');
const { DEFAULTS, REASONS, DEFAULT_PROTECT_GLOBS, WALK_BOUND } = require('./constants');
const { realpathOrNull, apparentBytes } = require('./util');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** `$XDG_STATE_HOME/ctm-memda/disk-reaper`, fallback `~/.local/state/...`. */
function defaultStateDir(home, env = process.env) {
  const base = env.XDG_STATE_HOME && String(env.XDG_STATE_HOME).trim()
    ? String(env.XDG_STATE_HOME)
    : path.join(home, '.local', 'state');
  return path.join(base, 'ctm-memda', 'disk-reaper');
}

/** The default scratch root: `$HOME/.cache/ctm-memda`. */
function defaultCacheDir(home) {
  return path.join(home, '.cache', 'ctm-memda');
}

function dfBytes(target) {
  try {
    const stat = fs.statfsSync(target);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    // expected: the target does not exist / is unreadable -- no df signal.
    return null;
  }
}

function appendLedger(ledgerPath, line) {
  fs.appendFileSync(ledgerPath, `${JSON.stringify(line)}\n`);
}

/**
 * act-time re-check of the mutable state: nested, clean, held and idle.
 * Holders come from the fresh reading the caller just took (`ctx.freshHolders`), and
 * the idle verdict is recomputed -- a file touched since the snapshot makes it young.
 */
function recheckWorktree(candidate, ctx) {
  const reasons = [];
  if (classify.isNested(candidate, ctx)) reasons.push(REASONS.nested);
  for (const reason of gitlib.worktreeStatus(ctx.invoke, candidate.path, ctx.gitEnv).reasons) {
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  const holders = ctx.freshHolders || ctx.holders;
  if (holders.isHeld(candidate.path)) reasons.push(REASONS.held);
  const idleSince = classify.idleSinceFor(candidate, ctx.ownership.lookup(candidate.path), ctx);
  const cutoff = ctx.now() - ctx.idleHours * HOUR_MS;
  if (idleSince === null || idleSince >= cutoff) reasons.push(REASONS.young);
  return reasons;
}

/** Copy the holder detail `[{pid, comm}]` from a source onto a report entry. */
function withHolders(entry, source) {
  if (Array.isArray(source.holders)) entry.holders = source.holders;
  return entry;
}

/** The fresh holder reading taken immediately before one removal. */
function freshHoldings(ctx) {
  return ctx.holderSource ? ctx.holderSource.next() : ctx.holders;
}

/** The `holders=<pid>:<comm>,...` suffix for a held item (empty otherwise). */
function holderSuffix(item) {
  if (!Array.isArray(item.holders) || item.holders.length === 0) return '';
  return ` holders=${item.holders.map((holder) => `${holder.pid}:${holder.comm || '?'}`).join(',')}`;
}

/** The dry-run label for a verdict: one word, upper case, matching the verdict name. */
const DISPOSITIONS = Object.freeze({ remove: 'REMOVE', report: 'REPORT', skip: 'SKIP' });

/** `--salvage` labels the dirty/unmerged report items SALVAGE (dry run only prints). */
function dispositionFor(item, salvageMode) {
  if (salvageMode && salvage.isSalvageCandidate(item.reasons)) return 'SALVAGE';
  return DISPOSITIONS[item.verdict] || 'KEEP';
}

function printItem(out, kind, item, salvageMode) {
  const disposition = dispositionFor(item, salvageMode);
  const bytes = item.bytes === undefined || item.bytes === null ? '-' : String(item.bytes);
  const reasons = item.reasons.length > 0 ? item.reasons.join(',') : '-';
  out(`${disposition} ${kind} ${item.path} ${bytes} ${reasons}${holderSuffix(item)}\n`);
}

function printResult(result, opts, out) {
  if (opts.json) {
    out(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  out(`mode: ${result.mode}${result.salvage ? ' (salvage)' : ''}\n`);
  out(`ownership: ${result.ownership}\n`);
  out(`run: ${result.runId} machine: ${result.machine}\n`);
  for (const item of result.classification.worktrees) printItem(out, 'worktree', item, result.salvage);
  for (const item of result.classification.rounds) printItem(out, 'round', item, result.salvage);
  for (const item of result.classification.scratch) printItem(out, 'scratch', item, result.salvage);
  out(`TOTALS removed=${result.totals.removedCount} bytes=${result.totals.removedBytes} reported=${result.totals.reportedCount}\n`);
}

function totalsFor(removed, reported) {
  let removedBytes = 0;
  for (const item of removed) removedBytes += typeof item.bytes === 'number' ? item.bytes : 0;
  return { removedCount: removed.length, removedBytes, reportedCount: reported.length };
}

/**
 * The mutable state the apply phases write into: what stopped the run, what was really
 * removed, and everything kept-by-report (seeded from the classification's `report` items).
 */
function createRunState(classification) {
  const reported = [];
  const seed = (kind, items) => {
    for (const item of items) {
      if (item.verdict === 'report') {
        reported.push(withHolders({ kind, path: item.path, reasons: item.reasons }, item));
      }
    }
  };
  seed('worktree', classification.worktrees);
  seed('round', classification.rounds);
  seed('scratch', classification.scratch);
  return { stopped: null, removed: [], reported, worktreeRemovals: 0 };
}

/** The deadline/stop gate every phase checks before each removal. */
function stopBeforeNext(ctx, state) {
  if (state.stopped) return true;
  if (ctx.now() >= ctx.deadlineAt) {
    state.stopped = 'deadline';
    return true;
  }
  return false;
}

/** The ledger object for one removal attempt. */
function ledgerLine(ctx, phase, kind, path, bytes, reasons, extra = {}) {
  return {
    v: 1,
    ts: new Date(ctx.now()).toISOString(),
    run: ctx.runId,
    machine: ctx.machine,
    type: 'removed',
    phase,
    kind,
    path,
    bytes,
    reasons,
    ...extra,
  };
}

/** The reported entry for an item the act-time re-check kept, with its holder detail. */
function heldEntry(kind, item, fresh, reasons) {
  return withHolders({ kind, path: item.path, reasons }, { holders: classify.heldDetail(fresh, reasons, item.path) });
}

/** Remove one worktree and record its begin/done (or begin/refused) ledger pair. */
function removeOneWorktree(item, ctx, state) {
  const meta = { repo: item.repo, branch: item.branch, head: item.head };
  appendLedger(ctx.ledgerPath, ledgerLine(ctx, 'begin', 'worktree', item.path, item.bytes, item.reasons, meta));
  const result = remove.removeWorktree(item.path, { repo: item.repo, invoke: ctx.invoke, gitEnv: ctx.gitEnv, home: ctx.home });
  if (!result.ok) {
    appendLedger(ctx.ledgerPath, ledgerLine(ctx, 'refused', 'worktree', item.path, item.bytes, [REASONS.gitRefused], meta));
    state.reported.push({ kind: 'worktree', path: item.path, reasons: [REASONS.gitRefused] });
    return;
  }
  appendLedger(ctx.ledgerPath, ledgerLine(ctx, 'done', 'worktree', item.path, item.bytes, item.reasons, meta));
  state.removed.push({ kind: 'worktree', path: item.path, bytes: item.bytes, reasons: item.reasons });
  state.worktreeRemovals += 1;
}

/** The ledger object for one salvage step (`type:'salvage'`). */
function salvageLedgerLine(ctx, phase, path, extra) {
  return {
    v: 1,
    ts: new Date(ctx.now()).toISOString(),
    run: ctx.runId,
    machine: ctx.machine,
    type: 'salvage',
    phase,
    kind: 'worktree',
    path,
    ...extra,
  };
}

/** Set the reported entry for a worktree to `reasons`, or add it if the seed missed it. */
function setReported(state, path, reasons) {
  const entry = state.reported.find((item) => item.kind === 'worktree' && item.path === path);
  if (entry) entry.reasons = reasons;
  else state.reported.push({ kind: 'worktree', path, reasons });
}

/** Drop a worktree from the reported set (it was removed, not kept). */
function dropReported(state, path) {
  const index = state.reported.findIndex((item) => item.kind === 'worktree' && item.path === path);
  if (index >= 0) state.reported.splice(index, 1);
}

/**
 * The `--salvage` phase. For each dirty/unmerged report item -- after the same
 * act-time re-check the clean phase uses, minus `dirty` (the salvage target) -- commit the
 * WIP, tag, copy ignored files, verify, then remove. A refusal or a verify mismatch keeps
 * the worktree and reports it (`salvage-refused:<why>`). Never deletes a branch or tag.
 */
function runSalvagePhase(plan, ctx, state) {
  for (const item of plan) {
    if (stopBeforeNext(ctx, state)) break;
    if (state.worktreeRemovals >= ctx.maxRemovals) {
      state.stopped = 'max-removals';
      break;
    }
    const fresh = freshHoldings(ctx);
    if (!fresh.ok) {
      state.stopped = 'holders-unavailable';
      break;
    }
    ctx.freshHolders = fresh;
    if (typeof ctx.onBeforeRemove === 'function') ctx.onBeforeRemove(item, ctx);
    const blockers = recheckWorktree(item, ctx).filter((reason) => reason !== REASONS.dirty);
    if (blockers.length > 0) {
      setReported(state, item.path, blockers);
      continue;
    }
    item.bytes = apparentBytes(item.path, ctx.bytesBound).bytes;
    // Every salvage step is ledgered like a removal pair, keyed to this item's path.
    ctx.salvageLog = (phase, extra) => appendLedger(ctx.ledgerPath, salvageLedgerLine(ctx, phase, item.path, extra));
    const outcome = salvage.salvageWorktree(item, ctx, { verify: ctx.salvageVerify });
    if (!outcome.ok) {
      setReported(state, item.path, [outcome.reasonForReport]);
      continue;
    }
    dropReported(state, item.path);
    removeOneWorktree(item, ctx, state);
  }
}

/** Remove one round or scratch dir (`kind`) and record its ledger pair. */
function removeOneTree(kind, item, ctx, state) {
  const bytes = typeof item.bytes === 'number' ? item.bytes : apparentBytes(item.path, ctx.bytesBound).bytes;
  const removalCtx = kind === 'round'
    ? { worktreePath: item.worktreePath, home: ctx.home }
    : { cacheDir: ctx.cacheDir, home: ctx.home };
  appendLedger(ctx.ledgerPath, ledgerLine(ctx, 'begin', kind, item.path, bytes, item.reasons));
  try {
    remove.removeTree(item.path, kind, removalCtx);
    appendLedger(ctx.ledgerPath, ledgerLine(ctx, 'done', kind, item.path, bytes, item.reasons));
    state.removed.push({ kind, path: item.path, bytes, reasons: item.reasons });
  } catch (error) {
    appendLedger(ctx.ledgerPath, ledgerLine(ctx, 'refused', kind, item.path, bytes, [REASONS.gitRefused], { error: String((error && error.message) || error) }));
    state.reported.push({ kind, path: item.path, reasons: [REASONS.gitRefused] });
  }
}

/** Worktree phase: sequential, act-time re-checked, capped and deadline-checked. */
function runWorktreePhase(plan, ctx, state) {
  for (const item of plan) {
    if (stopBeforeNext(ctx, state)) break;
    if (state.worktreeRemovals >= ctx.maxRemovals) {
      state.stopped = 'max-removals';
      break;
    }
    const fresh = freshHoldings(ctx);
    if (!fresh.ok) {
      // A scan we cannot trust stops the phase -- report the item and remove nothing.
      state.reported.push({ kind: 'worktree', path: item.path, reasons: [REASONS.held] });
      state.stopped = 'holders-unavailable';
      break;
    }
    ctx.freshHolders = fresh;
    if (typeof ctx.onBeforeRemove === 'function') ctx.onBeforeRemove(item, ctx);
    const recheck = recheckWorktree(item, ctx);
    if (recheck.length > 0) {
      state.reported.push(heldEntry('worktree', item, fresh, recheck));
      continue;
    }
    removeOneWorktree(item, ctx, state);
  }
}

/**
 * Round and scratch phase. One function for both kinds because the two loops
 * are identical apart from the `kind` string and the removal ctx -- the phase names live
 * at the call sites in `run`.
 */
function runTreePhase(kind, plan, ctx, state) {
  for (const item of plan) {
    if (stopBeforeNext(ctx, state)) break;
    const fresh = freshHoldings(ctx);
    if (!fresh.ok) {
      state.reported.push({ kind, path: item.path, reasons: [REASONS.held] });
      state.stopped = 'holders-unavailable';
      break;
    }
    if (fresh.isHeld(item.path)) {
      state.reported.push(heldEntry(kind, item, fresh, [REASONS.held]));
      continue;
    }
    removeOneTree(kind, item, ctx, state);
  }
}

/** In dry-run nothing is touched; the plan is only listed. */
function collectDryRun(plans, ctx, state) {
  for (const item of plans.worktrees.slice(0, ctx.maxRemovals)) {
    state.removed.push({ kind: 'worktree', path: item.path, bytes: item.bytes, reasons: item.reasons });
  }
  if (plans.worktrees.length > ctx.maxRemovals) state.stopped = 'max-removals';
  for (const item of plans.rounds) {
    state.removed.push({ kind: 'round', path: item.path, bytes: item.bytes, reasons: item.reasons });
  }
  for (const item of plans.scratch) {
    state.removed.push({ kind: 'scratch', path: item.path, bytes: item.bytes, reasons: item.reasons });
  }
}

/** The run_end ledger line plus last-report.json, after every phase (apply only). */
function writeRunEnd(ctx, result) {
  appendLedger(ctx.ledgerPath, {
    v: 1,
    ts: new Date(ctx.now()).toISOString(),
    run: ctx.runId,
    machine: ctx.machine,
    type: 'run_end',
    stopped: result.stopped,
    totals: result.totals,
    df: result.df,
  });
  fs.writeFileSync(ctx.reportPath, `${JSON.stringify(result, null, 2)}\n`);
}

/**
 * Run the reaper. `opts.mode` is 'dry' (default) or 'apply'. Returns a RunResult plus
 * an `exitCode` (0 ran, 3 holder scan unavailable under --apply).
 */
async function run(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const invoke = opts.invoke || gitlib.defaultInvoke;
  const home = opts.home || os.homedir();
  const cwd = opts.cwd || process.cwd();
  const platform = opts.platform || process.platform;
  const gitEnv = opts.gitEnv || process.env;
  const out = opts.stdout || ((chunk) => process.stdout.write(chunk));
  const mode = opts.mode === 'apply' ? 'apply' : 'dry';
  const only = new Set(opts.only && opts.only.length > 0 ? opts.only : ['worktrees', 'rounds', 'scratch']);
  const idleHours = Number.isFinite(opts.idleHours) ? opts.idleHours : DEFAULTS.idleHours;
  const keepRounds = Number.isFinite(opts.keepRounds) ? opts.keepRounds : DEFAULTS.keepRounds;
  const scratchDays = Number.isFinite(opts.scratchDays) ? opts.scratchDays : DEFAULTS.scratchDays;
  const deadlineMs = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : DEFAULTS.deadlineMs;
  const maxRemovals = Number.isFinite(opts.maxRemovals) ? opts.maxRemovals : DEFAULTS.maxRemovals;
  const protectGlobs = [...DEFAULT_PROTECT_GLOBS, ...(opts.protectGlobs || [])];
  const bytesBound = Number.isFinite(opts.bytesBound) ? opts.bytesBound : WALK_BOUND;
  const cacheDir = path.resolve(opts.cacheDir || defaultCacheDir(home));
  const stateDir = path.resolve(opts.stateDir || defaultStateDir(home, opts.env || process.env));
  const knownCacheEntries = opts.knownCacheEntries
    || require('../../test-cache-retention').KNOWN_CACHE_ENTRIES;

  const startedAt = new Date(now()).toISOString();
  const runId = opts.runId || crypto.randomUUID();
  const machine = opts.machine || os.hostname();
  const deadlineAt = now() + deadlineMs;

  // ── ownership ────────────────────────────────────────────────────────────────
  let ownership;
  let ownershipUnavailable = false;
  if (opts.ownership) {
    ownership = ownershipLib.buildLookup(opts.ownership);
  } else if (opts.ownershipFile) {
    const loaded = ownershipLib.loadOwnershipFile(opts.ownershipFile);
    ownership = loaded.available ? ownershipLib.buildLookup(loaded.data) : ownershipLib.unavailableLookup(loaded.reason);
    ownershipUnavailable = !loaded.available;
  } else if (opts.ctmUrl) {
    const fetched = await ownershipLib.fetchOwnership(opts.ctmUrl, { fetchImpl: opts.fetchImpl });
    ownership = fetched.available ? ownershipLib.buildLookup(fetched.data) : ownershipLib.unavailableLookup(fetched.reason);
    ownershipUnavailable = !fetched.available;
  } else {
    ownership = ownershipLib.unavailableLookup('no-ctm-url');
    ownershipUnavailable = true;
  }

  // ── repos ────────────────────────────────────────────────────────────────────
  let repos = (opts.repos || []).map((repo) => path.resolve(repo));
  if (repos.length === 0 && ownership.available && ownership.repos.length > 0) {
    repos = ownership.repos.map((repo) => path.resolve(repo));
  }
  if (repos.length === 0) {
    const root = gitlib.findRepoRoot(invoke, cwd, gitEnv);
    if (root) repos = [root];
  }

  // ── holders ────────────────────────────────────────────────────────────
  // The run-start snapshot, plus a source for the fresh reading required before
  // every removal (Linux: a cheap /proc re-scan; darwin: a fresh lsof).
  const holderSrc = holderSource({
    holders: opts.holders,
    holdersFactory: opts.holdersFactory,
    platform,
    exec: opts.lsofExec,
    procDir: opts.procDir,
    now,
  });
  const holders = holderSrc.initial();

  // ── gather registered worktrees ──────────────────────────────────────────────
  const entries = [];
  const repoErrors = [];
  for (const repo of repos) {
    try {
      for (const entry of gitlib.listWorktrees(invoke, repo, gitEnv)) {
        entry.repo = repo;
        entry.path = realpathOrNull(entry.path) || entry.path;
        entries.push(entry);
      }
    } catch (error) {
      // REPORT: a repo we cannot list is skipped, never guessed at.
      repoErrors.push({ repo, error: String((error && error.message) || error) });
    }
  }

  const ctx = {
    invoke,
    gitEnv,
    now,
    home,
    cwd,
    idleHours,
    keepRounds,
    scratchDays,
    protectGlobs,
    holders,
    holderSource: holderSrc,
    ownership,
    registeredWorktrees: entries.map((entry) => entry.path),
    knownCacheEntries,
    cacheDir,
    stateDir,
    bytesBound,
    scratchBound: WALK_BOUND,
    // The apply phases read these off ctx (they own the removal loops, not run()).
    runId,
    machine,
    repos,
    deadlineAt,
    maxRemovals,
    onBeforeRemove: opts.onBeforeRemove,
    // The test seam for the salvage 4-way verify and the per-step ledger.
    salvageVerify: opts.salvageVerify,
    salvageLog: null,
    ledgerPath: null,
    reportPath: null,
  };

  // ── classify ─────────────────────────────────────────────────────────────────
  const worktrees = only.has('worktrees') ? entries.map((entry) => classify.classifyWorktree(entry, ctx)) : [];
  const rounds = [];
  if (only.has('rounds')) {
    for (const entry of entries) rounds.push(...classify.classifyRounds(entry.path, ctx));
  }
  const scratch = only.has('scratch') ? classify.classifyScratch(cacheDir, ctx) : [];

  const worktreePlan = worktrees.filter((item) => item.verdict === 'remove');
  const roundPlan = rounds.filter((item) => item.verdict === 'remove');
  const scratchPlan = scratch.filter((item) => item.verdict === 'remove');
  // Dirty/unmerged report items are the `--salvage` phase's plan (apply only).
  const salvagePlan = worktrees.filter((item) => item.verdict === 'report' && salvage.isSalvageCandidate(item.reasons));

  // ── apply ────────────────────────────────────────────────────────────────────
  const state = createRunState({ worktrees, rounds, scratch });
  const plans = { worktrees: worktreePlan, rounds: roundPlan, scratch: scratchPlan };
  const before = dfBytes(repos[0] || cacheDir || home);
  let ledgerPath = null;
  let reportPath = null;

  if (mode === 'dry') {
    collectDryRun(plans, ctx, state);
  } else {
    fs.mkdirSync(stateDir, { recursive: true });
    ledgerPath = path.join(stateDir, 'ledger.jsonl');
    reportPath = path.join(stateDir, 'last-report.json');
    Object.assign(ctx, { ledgerPath, reportPath });
    appendLedger(ledgerPath, { v: 1, ts: new Date(now()).toISOString(), run: runId, machine, type: 'run_start', mode: 'apply' });

    if (!holders.ok) {
      state.stopped = 'holders-unavailable';
    } else {
      runWorktreePhase(worktreePlan, ctx, state);
      // Only `--salvage --apply` acts on the dirty/unmerged report set.
      if (opts.salvage) runSalvagePhase(salvagePlan, ctx, state);
      runTreePhase('round', roundPlan, ctx, state);
      runTreePhase('scratch', scratchPlan, ctx, state);
      // `git worktree prune` once per repo after removals.
      for (const repo of repos) remove.pruneWorktrees(repo, { invoke, gitEnv });
    }
  }

  const after = dfBytes(repos[0] || cacheDir || home);
  const totals = totalsFor(state.removed, state.reported);
  const result = {
    runId,
    machine,
    mode,
    salvage: Boolean(opts.salvage),
    startedAt,
    endedAt: new Date(now()).toISOString(),
    stopped: state.stopped,
    removed: state.removed,
    reported: state.reported,
    totals,
    df: { before, after },
    ownership: ownershipUnavailable ? 'unavailable' : 'available',
    repos,
    repoErrors,
    classification: { worktrees, rounds, scratch },
    exitCode: state.stopped === 'holders-unavailable' ? 3 : 0,
  };

  if (mode === 'apply' && ledgerPath) writeRunEnd(ctx, result);

  printResult(result, opts, out);
  return result;
}

module.exports = {
  run,
  defaultStateDir,
  defaultCacheDir,
  dfBytes,
  recheckWorktree,
  printResult,
  totalsFor,
  DAY_MS,
};
