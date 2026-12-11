'use strict';
// The verifier waits for its OWN auto-quarantine, and re-checks main before it gates.
//
// THE MEASURED RACE. A verify FAILs on a commit and `never_block`
// enqueues several urgent auto-quarantine jobs. The verifier's `verifierDue` had already read
// main ONCE (`merge-first.js:814`) and its `verifierTick` claimed a tip WITHOUT those ledgers
// later; the quarantine commits landed just after that and the gate
// started minutes later on the OLD tip. The run then FAILs again on identities main already
// quarantined. Nothing re-read main in between.
//
// WHAT THIS MODULE DOES, and nothing else:
//   * `holdForQuarantine`: while an auto-quarantine job the last verify's own FAIL enqueued is
//     still `queued`/`in_progress`, the tick starts NO verify. The wait is the job's own land latency
//     (seconds) and is bounded by `QUARANTINE_WAIT_CAP_MS`, so a wedged job cannot become a
//     certification brake.
//   * `retipBeforeGate`/`retipOrNull`: a check immediately before `gate.runGate` on a
//     quarantine-ADD commit that landed on main after the run chose its tip. No verdict is recorded, no
//     `never_block` settle runs and the fence does not move: the next tick re-derives `due` from main.
//   * The mid-run stop was REMOVED:
//     a quarantine-add landing while a verify is in flight no longer aborts it, because the verifier reads main's
//     head ledger at decision time (its red is still credited). `stopOrNull` stays only for a real gate
//     stop (e.g. a shutdown).
//
// The kill switch `LAND_VERIFY_QUARANTINE_AWARE` is read per call and is ON by default in source; with
// `=0` every function below returns its "do nothing" value and behaviour is exactly today's.
//
// EVERY function catches its own failures and returns the "do nothing" value: a helper problem is
// reported (stderr + a `verify_quarantine_error` row where a root is known) and NEVER fails or blocks a
// verify. The two git/spawn reads go through `./git` (`runGitRaw`), the same synchronous plumbing every
// `lib/landing` reader uses; the ledgers are read with `git show <commit>:<path>`.

const path = require('node:path');

const { boolFlag } = require('../env-flags');
const { runGitRaw, revParseOrNull } = require('./git');
const queue = require('./queue');
const gate = require('./gate');
const train = require('./train');
const { isQueueOwned } = require('./queue-holds');
// The bound: how many landed first-parent steps ONE graph walk reads, NEWEST first. It bounds this
// module's quarantine-add walk (`firstParentSteps`) AND `verify-milestone.js`'s CONDITION 2b repair scan,
// so one verifier run's graph walk is bounded in exactly one place. A repair or a quarantine that answers
// the FAIL that just happened is a recent landed commit, so the newest steps are the ones that can hold
// it; the bound keeps one verifier run from spawning a git process per commit on a fence hundreds of
// steps behind.
//
// Moved the DEFINITION here from `verify-milestone.js` so the dependency runs ONE way —
// verify-milestone requires verify-quarantine, never the reverse — with no require cycle for the
// dependency lint's zero-cycle ratchet to catch. `verify-milestone.js` re-exports it unchanged.
const REPAIR_SCAN_MAX = 20;
const { readFenceState } = require('./fence-status');

// The kill switch. `boolFlag` owns the truthiness spelling; the default is the source default (ON).
const FLAG = 'LAND_VERIFY_QUARANTINE_AWARE';

// THE MEASURED CAP (no invented numbers; a hard rule).
//
// Command (read-only, over the primary `.git/landing`):
//   G=$(git rev-parse --git-common-dir); for each jobs/*.json with kind==='quarantine', take its
//   transition rows {jobId, from, to, at} from $G/landing/metrics/*.jsonl and compute
//   queued -> landed seconds. Window (the last 7 days of the store).
// Numbers (LANDED jobs only) are read from that window; the max is rounded up to the next whole minute.
// A job that did NOT land in the window is excluded, deliberately: a wedged job that never lands is
// exactly what a cap exists to bound.
const QUARANTINE_WAIT_CAP_MS = 540000;

// The states named here: a job that has not yet left the queue.
const PENDING_STATES = Object.freeze(['queued', 'in_progress']);
// `contract: 2` is the EVENT_CONTRACT every event row carries (see drift-brake.js / queue_depth).
const EVENT_CONTRACT = 2;
// The ledger's own tail, taken from gate.js's rule rather than re-spelled here.
const LEDGER_TAIL = gate.QUARANTINE_LEDGER_REL.split(/[\\/]/).join('/');
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** Read per call (nothing cached at module scope). */
function awareEnabled() {
  return boolFlag(FLAG, true);
}

// A helper problem is a REPORT, never a throw into the verify: one stderr line, and — where the caller
// has a landing root — one append-only row an operator can count.
function reportProblem(root, where, error) {
  const message = (error && (error.code || error.message)) || String(error);
  process.stderr.write(`[verify-quarantine] ${where}: ${message}\n`);
  if (!root) return;
  try {
    queue.appendMetric(root, {
      contract: EVENT_CONTRACT, event: 'verify_quarantine_error', where, message, at: new Date().toISOString(),
    });
  } catch (appendError) {
    /* REPORT: a root this process cannot write is already the outer problem — the stderr line above
       stands and a broken ledger must never turn a bookkeeping failure into a verify failure */
    void appendError;
  }
}

// --- The quarantine-ADD steps between two commits ---------------------------------------

/** Is `rel` a ledger path by gate.js's own rule (the root and ONE level below it, `.`-dirs skipped)? */
function isLedgerRel(rel) {
  const norm = String(rel || '').split('\\').join('/');
  if (!norm.endsWith(LEDGER_TAIL)) return false;
  // The directory ahead of the tail, WITHOUT the separator: `slice` must never be handed a negative
  // length (it would count from the end and mangle the root ledger's path into a two-part one).
  const dir = norm.slice(0, norm.length - LEDGER_TAIL.length);
  if (dir === '') return true; // the worktree root
  if (!dir.endsWith('/')) return false; // a sibling file that merely ends with the tail
  const parts = dir.slice(0, -1).split('/').filter(Boolean);
  if (parts.length !== 1) return false;
  return !parts[0].startsWith('.') && !SKIP_DIRS.has(parts[0]);
}

/** The first-parent steps `fromTip..toTip`, OLDEST first, bounded to the newest `REPAIR_SCAN_MAX`. */
function firstParentSteps(cwd, fromTip, toTip, run) {
  const res = run(cwd, ['rev-list', '--first-parent', '--reverse', `${fromTip}..${toTip}`]);
  if (!res || res.status !== 0) return [];
  const all = String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  return all.length > REPAIR_SCAN_MAX ? all.slice(-REPAIR_SCAN_MAX) : all;
}

/** The commit's FIRST parent, or null (a root commit). Read-only; an unreadable sha answers null. */
function firstParentOf(cwd, commit, run) {
  const res = run(cwd, ['rev-list', '--parents', '-n', '1', commit]);
  if (!res || res.status !== 0) return null;
  const fields = String(res.stdout || '').trim().split(/\s+/).filter(Boolean);
  return fields.length > 1 ? fields[1] : null;
}

/** The paths a step brought to the target: its delta against its FIRST parent (a merge included). */
function changedPaths(cwd, commit, run) {
  const res = run(cwd, ['diff', '--name-only', '-z', `${commit}^1`, commit]);
  if (!res || res.status !== 0) return [];
  return String(res.stdout || '').split('\u0000').filter(Boolean);
}

/** The `{file,test}` entry keys a ledger holds at `commit`; an absent/unparseable file is EMPTY. */
function ledgerEntryKeys(cwd, commit, rel, run) {
  const res = run(cwd, ['show', `${commit}:${rel}`]);
  if (!res || res.status !== 0) return new Set();
  let data;
  try {
    data = JSON.parse(String(res.stdout || ''));
  } catch (error) {
    /* REPORT: a ledger this commit cannot be parsed from names nothing — the step is judged on the
       ledgers that DID read, never on a schema the reader invented */
    void error;
    return new Set();
  }
  const entries = data && Array.isArray(data.entries) ? data.entries : [];
  const keys = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    keys.add(`${entry.file}\u0000${entry.test}`);
  }
  return keys;
}

/**
 * The first-parent steps in `(fromTip, toTip]` that ADD at least one `{file,test}` entry to a
 * quarantine ledger, oldest first, bounded by `REPAIR_SCAN_MAX`. A step is judged on the ledgers its own
 * first-parent diff touched (so a merge counts by what it brought to the target); a release commit
 * (entries REMOVED) adds nothing and is never a hit.
 *
 * `deps.runGitRaw` is injectable for the unit tier; its default is `./git`'s read-only plumbing. Throws
 * nothing: a git read that fails is reported and the walk keeps going.
 */
function landedQuarantineSteps(cwd, fromTip, toTip, deps = {}) {
  if (!awareEnabled()) return [];
  const run = deps.runGitRaw || runGitRaw;
  try {
    if (!cwd || !fromTip || !toTip || fromTip === toTip) return [];
    const steps = firstParentSteps(cwd, fromTip, toTip, run);
    if (!steps.length) return [];
    const out = [];
    for (const commit of steps) {
      const ledgers = changedPaths(cwd, commit, run).filter(isLedgerRel);
      if (!ledgers.length) continue;
      const parent = firstParentOf(cwd, commit, run);
      if (!parent) continue;
      const grew = [];
      let added = 0;
      for (const rel of ledgers) {
        const here = ledgerEntryKeys(cwd, commit, rel, run);
        if (!here.size) continue;
        const before = ledgerEntryKeys(cwd, parent, rel, run);
        let grewCount = 0;
        for (const key of here) if (!before.has(key)) grewCount += 1;
        if (grewCount > 0) { grew.push(rel); added += grewCount; }
      }
      if (added > 0) out.push({ commit, ledgers: grew, added });
    }
    return out;
  } catch (error) {
    /* REPORT: a walk that cannot run finds nothing — the caller treats that as "no quarantine landed"
       (today's behaviour) rather than failing the verify over a git read */
    reportProblem(deps.root, 'landedQuarantineSteps', error);
    return [];
  }
}

// --- The auto-quarantine jobs a verify waits for ---------------------------------------

/** The job shape: `kind:'quarantine'`, or the queue's own (no session, `auto_quarantine` history). */
function isAutoQuarantine(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.kind === 'quarantine') return true;
  return isQueueOwned(job);
}

/** `job.timestamps.queued` (the queue record's own field), as epoch ms, or NaN. */
function queuedAtMsOf(job) {
  const raw = job && job.timestamps && job.timestamps.queued ? job.timestamps.queued : null;
  return raw ? Date.parse(raw) : NaN;
}

/**
 * The auto-quarantine jobs this verify must wait for — `kind:'quarantine'` (or the queue's own
 * shape), in state `queued`/`in_progress`, queued at or after `sinceMs` (the last verify's end; `0`
 * means every job). Oldest first. `[]` when there are none. Never throws.
 */
function pendingQuarantineJobs(root, { sinceMs = 0, listJobs } = {}) {
  try {
    if (!root || !awareEnabled()) return [];
    const jobs = (listJobs || queue.listJobs)(root) || [];
    const out = [];
    for (const job of jobs) {
      if (!job || !PENDING_STATES.includes(job.state)) continue;
      if (!isAutoQuarantine(job)) continue;
      const queuedAtMs = queuedAtMsOf(job);
      if (sinceMs > 0 && !(Number.isFinite(queuedAtMs) && queuedAtMs >= sinceMs)) continue;
      out.push({ id: job.id, state: job.state, queuedAt: (job.timestamps && job.timestamps.queued) || null, queuedAtMs });
    }
    out.sort((a, b) => (Number.isFinite(a.queuedAtMs) ? a.queuedAtMs : 0) - (Number.isFinite(b.queuedAtMs) ? b.queuedAtMs : 0));
    return out;
  } catch (error) {
    /* REPORT: an unreadable job store is "no pending quarantine", never a held verify — the store is
       evidence about the queue, and the next tick re-reads it */
    reportProblem(root, 'pendingQuarantineJobs', error);
    return [];
  }
}

// The last verify's end: the fence observation's own `at`, stamped by the `noteFenceObservation` call at
// the END of every completed run (`merge-first.js#runVerifier`, both the PASS and the FAIL path). The
// retip/hold paths below write no observation, so this stays the last run that ACTUALLY gated.
function lastVerifyEndMs(root, deps = {}) {
  if (typeof deps.sinceMs === 'number') return deps.sinceMs;
  const observation = readFenceState(root);
  const ms = observation && observation.at ? Date.parse(observation.at) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

// ONE row per distinct (target, job-id set, capped) — the wait is evidence, not a
// per-tick stream. Reset when the wait clears so a later wait writes its own row. Module state, not a
// cached FLAG (`awareEnabled` reads the switch per call): the dedupe is inherently cross-call, and
// `resetHoldTracking()` clears it for a test process.
let lastWaitKey = null;

/** Clears the per-set row dedupe. Test seam only; production never needs to call it. */
function resetHoldTracking() {
  lastWaitKey = null;
}

/**
 * `true` = do NOT start a verify on this tick. Holds while an auto-quarantine job the last
 * verify's FAIL enqueued is still `queued`/`in_progress`, until the oldest one has waited `capMs`.
 * Writes ONE `verify_quarantine_wait` row per distinct job-id set (and one `capped:true` row when the
 * cap ends the wait). Never throws; a helper problem answers "do not hold".
 */
function holdForQuarantine(ctx, due, { now = Date.now(), capMs = QUARANTINE_WAIT_CAP_MS, listJobs, sinceMs } = {}) {
  if (!awareEnabled()) return false;
  const root = ctx && ctx.root;
  try {
    if (!root) return false;
    const jobs = pendingQuarantineJobs(root, { sinceMs: sinceMs === undefined ? lastVerifyEndMs(root) : sinceMs, listJobs });
    if (!jobs.length) { lastWaitKey = null; return false; }
    const oldest = jobs[0];
    const waitedMs = Number.isFinite(oldest.queuedAtMs) ? Math.max(0, now - oldest.queuedAtMs) : 0;
    const capped = waitedMs >= capMs;
    const jobIds = jobs.map((job) => job.id).sort();
    const key = `${(due && due.target) || ''}|${jobIds.join(',')}|${capped ? 'capped' : 'wait'}`;
    if (key !== lastWaitKey) {
      lastWaitKey = key;
      queue.appendMetric(root, {
        contract: EVENT_CONTRACT, event: 'verify_quarantine_wait', target: (due && due.target) || null,
        jobIds, waitedMs, capMs, ...(capped ? { capped: true } : {}), at: new Date(now).toISOString(),
      });
    }
    return !capped;
  } catch (error) {
    /* REPORT: a wait that cannot be measured does not hold — the verify proceeds exactly as today, and
       the failure is on the row/stderr the reporter writes */
    reportProblem(root, 'holdForQuarantine', error);
    return false;
  }
}

// --- Re-check main immediately before the gate -------------------------------------------

/** The target's CURRENT tip, or null. Injectable (`deps.targetTip`) for the unit tier. */
function currentTargetTip(ctx, due, deps) {
  if (typeof deps.targetTip === 'function') return deps.targetTip();
  if (typeof deps.targetTip === 'string') return deps.targetTip;
  const cwd = ctx && ctx.cwd;
  const target = (due && due.config && due.config.target) || (due && due.target);
  if (!cwd || !target) return null;
  return revParseOrNull(cwd, train.targetRef(target));
}

/**
 * `null`, or `{ reason: 'quarantine_landed_before_gate', steps, newTip }` when main gained a
 * quarantine-ADD step `due.tip` does not contain. Never throws.
 */
function retipBeforeGate(ctx, due, deps = {}) {
  if (!awareEnabled()) return null;
  try {
    const cwd = ctx && ctx.cwd;
    const newTip = currentTargetTip(ctx, due, deps);
    if (!cwd || !due || !due.tip || !newTip || newTip === due.tip) return null;
    const steps = landedQuarantineSteps(cwd, due.tip, newTip, deps);
    if (!steps.length) return null;
    return { reason: 'quarantine_landed_before_gate', steps, newTip };
  } catch (error) {
    /* REPORT: a check that cannot run is "nothing landed" — the run gates exactly as today */
    reportProblem(ctx && ctx.root, 'retipBeforeGate', error);
    return null;
  }
}

/**
 * The ONE call `runVerifier` makes: `null` (gate as today), or the run's result object for a
 * quarantine-add that landed after the tip was chosen — NO verdict, NO `never_block` settle, NO fence
 * change. Writes the `verify_retip` row and clears the run's `attempted` key (`deps.attempted`) so the
 * next tick re-derives `due` from main's newest tip. A helper failure answers `null`.
 */
function retipOrNull(ctx, due, deps = {}) {
  const hit = retipBeforeGate(ctx, due, deps);
  if (!hit) return null;
  const root = ctx && ctx.root;
  try {
    if (root) {
      queue.appendMetric(root, {
        contract: EVENT_CONTRACT, event: 'verify_retip', target: (due && due.target) || null, tip: due.tip,
        newTip: hit.newTip, reason: hit.reason, steps: hit.steps.map((step) => String(step.commit).slice(0, 12)),
        at: new Date().toISOString(),
      });
    }
  } catch (error) {
    /* REPORT: the row is evidence about the abandoned attempt — losing it loses a measurement, never the
       attempt's outcome (the run still returns without a gate) */
    reportProblem(root, 'retipOrNull.row', error);
  }
  try {
    if (deps.attempted && typeof deps.attempted.delete === 'function') deps.attempted.delete(`${due.base}..${due.tip}`);
  } catch (error) {
    /* REPORT: an un-clearable per-process bound at worst re-runs one tip in this process — never a
       verdict about main */
    reportProblem(root, 'retipOrNull.clear', error);
  }
  // The SHAPE `verifierTick`'s `.then` chain already treats as "nothing happened": `advanced` is false,
  // so `runVerifier`'s caller records no verdict, settles nothing and moves no fence (`held` is the
  // same shape `holdProbe.holdBeforeGate` returns for a run that never gated).
  return { held: true, advanced: false, reason: hit.reason, tip: due.tip, newTip: hit.newTip, steps: hit.steps };
}

// --- a real gate stop is "nothing happened" (the mid-run quarantine stop was removed) --------------

// REMOVED the mid-run
// stop: a quarantine-ADD landing on main while a verify is in flight no longer aborts that run. The verifier made
// the fence decision read the quarantine ledger at main's CURRENT head (`quarantineIdentity.readFenceCoverage`
// → `headLedgerCovered`), so a run whose red was quarantined after it chose its tip is still credited — the
// abort was pure waste. `preemptForQuarantine`,
// `takeRestartOf` and the `restartAwaitingTip`/`lastPreempt` module state they shared went with it;
// `holdForQuarantine` (before a run starts) and `retipBeforeGate`/`retipOrNull` (before the gate) stay,
// because no verdict is lost there.

/**
 * The STOPPED outcome this gate result IS, or `null` when it is not a stop. `gate_stopped` is the
 * gate's own abort path (`gate.js`) — a run stopped through it proved NOTHING, so the caller must return
 * this object BEFORE any verdict row, `never_block` settle, fence move or publish. An earlier version removed the
 * mid-run quarantine preempt that was the only caller that ever aborted a run, so this is now reached only
 * by a real gate stop (e.g. a shutdown): it writes NO row and marks NO restart — there is no quarantine
 * hit to record — and clears the run's `attempted` key (`deps.attempted`) so the next tick re-derives
 * `due`. The returned shape is the same "nothing happened" object `retipOrNull` returns. Never throws.
 */
function stopOrNull(ctx, due, result, deps = {}) {
  if (!awareEnabled() || !result || result.reason !== 'gate_stopped') return null;
  try {
    if (deps.attempted && typeof deps.attempted.delete === 'function') deps.attempted.delete(`${due.base}..${due.tip}`);
  } catch (error) {
    /* REPORT: an un-clearable per-process bound at worst skips one tip in this process — never a verdict */
    reportProblem(ctx && ctx.root, 'stopOrNull.clear', error);
  }
  return { held: true, advanced: false, stopped: true, reason: result.reason };
}

module.exports = {
  FLAG,
  QUARANTINE_WAIT_CAP_MS,
  // The ONE landed-step bound, defined here (moved from verify-milestone.js) so the dependency
  // runs one way. verify-milestone.js re-exports it, so both import paths keep working.
  REPAIR_SCAN_MAX,
  awareEnabled,
  isLedgerRel,
  landedQuarantineSteps,
  pendingQuarantineJobs,
  lastVerifyEndMs,
  resetHoldTracking,
  holdForQuarantine,
  retipBeforeGate,
  retipOrNull,
  stopOrNull,
};
