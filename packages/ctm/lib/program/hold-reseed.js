'use strict';

// The
// PERIODIC re-assert of every active program's CURRENT hold into its lanes' landing-root LEDGER.
//
// WHY THIS EXISTS. Two writers already seed the landing-root ledger the RUNNER reads
// (`<landing root>/program-publication-holds.json`, lib/landing/publication-hold-ledger.js):
//   * the hold route (lib/api/program-publication-hold.js) on every hold WRITE, and
//   * lane creation (lib/program/lane-create.js) at a lane's birth.
// Neither covers a program created BEFORE this code, nor a repo whose ledger file was lost or hand-edited:
// the runner reads "no entry" as `publication_hold_unverified` for a PROGRAM-STAMPED job (fail closed,
// lib/landing/publication-hold-queue.js#verdictFrom), so a program that is NOT held would have its batch
// and forwarded jobs stuck forever. This step cures exactly that: for each ACTIVE program it reads the
// program's own hold (the single source, lib/program/publication-hold.js#readPublicationHold) and writes
// it into the landing root of every LOCAL lane worktree — an EXPLICIT `held:false` when the program is
// not held, never a deletion (the same positive-fact rule the whole ledger follows).
//
// ASYNC FS ONLY, NO SYNC CHILD — a sync `git` on a watchdog tick must never happen again.
// This runs on CTM's single event loop, so nothing here spawns a SYNCHRONOUS child: `resolveLandingRoot`
// reimplements git's `commondir` rule with `fs.promises`. One ASYNC edge this module
// has — the role read + the hold FORWARD to the integrator (`lib/program/hold-propagate.js`, itself
// async-only) — and only ever on the same bounded cadence.
//
// BOUNDED CADENCE. `tickOnce()` re-asserts each program at most once per `RESEED_INTERVAL_MS`, and a
// write happens ONLY when the entry's `held`/`at`/`reason` differ from what is already on disk — a steady
// state costs one read per program per interval and zero writes. The same pass is the hold's RETRY —
// it forwards the entry to the integrator when the entry CHANGED or the last forward failed (`sendAnyway`),
// never on a bare steady state. A failure is REPORTED, never thrown: one program's problem must never cost
// the others their pass.
//
// The LEASE. On the integrator box a RELEASE that arrived through the `hold` stage is a LEASE,
// not a durable fact (`lib/landing/publication-hold-queue.js#releaseLeaseExpired`): it stops being
// believed once `RELEASE_LEASE_MS` (10 min) has passed with no refresh. So the box that OWNS the release
// re-states it much more often than that — `tickOnce()` re-sends a released program's `held:false` every
// `RELEASE_REFRESH_INTERVAL_MS` (3 min, two full windows inside the lease) even when nothing changed. A
// `held:true` program and a locally written entry never refresh: only a forwarded release is a lease, so
// a live hold is never re-sent on a cadence (it cannot be "refreshed away") and the steady state pays
// nothing.
//
// The DRIVER — the regression. The refresh above is only real if something CALLS
// `tickOnce()` well inside the lease. The one production caller was the progress-ledger tick, whose period
// is `CTM_PROGRAM_LEDGER_MS` — default 900 s, floored at 300 s (`lib/program/progress-ledger-flag.js`) —
// i.e. LONGER than `RELEASE_LEASE_MS` (600 s). A forwarded release therefore always expired before the
// next tick could refresh it. The step now carries its OWN beat: `startHoldReseedLoop` runs
// `tickOnce()` every `RELEASE_REFRESH_INTERVAL_MS`, whatever else ticks the step. See that function.

const fs = require('node:fs');
const path = require('node:path');

const { createEnvFlags } = require('../env-flags');
const { PUBLICATION_HOLD_FLAG, readPublicationHold } = require('./publication-hold');
const { listLanes } = require('./store-read');
const { resolveLandingRoot, readHoldLedger, writeHoldEntry } = require('../landing/publication-hold-ledger');
// The forward to the integrator (async, never throws) and the async role/boxId read.
const holdPropagate = require('./hold-propagate');

/** At most one re-assert per program per minute (a bounded cadence). */
const RESEED_INTERVAL_MS = 60_000;
/**
 * How often the tick RE-SENDS a RELEASE that this box homes, and how often the step's OWN
 * driver (`startHoldReseedLoop`) calls it. On the integrator box a release that arrived through the
 * `hold` stage (`by` = `forward:<box>`) is a LEASE, not a durable fact: the runner stops believing it
 * once `RELEASE_LEASE_MS` (10 min) has passed with no refresh, and then reads the program's jobs as
 * `publication_hold_unverified` (fail closed). The owner of the release — this box, the program's `home`
 * — therefore re-states `held:false` on a cadence WELL INSIDE that bound, so one missed or failed
 * delivery can never expire a live release; 3 min leaves two full refresh windows inside the 10 min
 * lease. Only RELEASED programs are refreshed here (`held:true` never expires, and a locally written
 * entry never expires either), and only the `propagate` seam actually sends — a box that IS the
 * integrator answers `local` and sends nothing.
 */
const RELEASE_REFRESH_INTERVAL_MS = 180_000;
// Crash-loop cadence: the first send happens this long after the loop starts (boot), not one full beat
// later, and a failed boot send is retried every BOOT_RESEED_RETRY_MS (>= RESEED_INTERVAL_MS, the
// per-program gate, so the retry is not skipped) until the beat takes over.
const BOOT_RESEED_DELAY_MS = 10_000;
const BOOT_RESEED_RETRY_MS = 60_000;
/**
 * How long a (program, failure code) pair stays quiet after its ONE
 * warn line. The send path is retried every `RELEASE_REFRESH_INTERVAL_MS` (3 min) — and on every
 * CHANGED entry — so an unrated warn would be a storm; one line per hour is enough to see a hold that
 * cannot be delivered. The clock is `deps.now`, so a test can step across the bound.
 */
const HOLD_WARN_INTERVAL_MS = 60 * 60 * 1000;
/** The writer's stamp, so a ledger reader can tell a watchdog re-assert from a route/lane write. */
const BY = 'watchdog';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function messageOf(error) {
  return String((error && error.message) || error);
}

/** The one flag reader, against the caller's `env` when it named one, else this process's own. */
function publicationHoldOn(env) {
  const reader = env === undefined || env === null
    ? createEnvFlags({ warn: () => {} })
    : createEnvFlags({ env, warn: () => {} });
  return reader.boolFlag(PUBLICATION_HOLD_FLAG, true);
}

/** Every ACTIVE program row. Ad-hoc, exactly like the watchdog's own list: a database that never ran a
 *  program has no `programs` table at all, which is an empty set rather than an error. The SELECT
 *  carries `em_ctm_session_id` — the real session the forward's hub call must name. */
function activePrograms(db) {
  try {
    return db.prepare("SELECT id, publication_hold_json, em_ctm_session_id FROM programs WHERE state = 'active'").all();
  } catch {
    // expected: no programs table yet — nothing to re-assert a hold for
    return [];
  }
}

/** The worktree path + branch of a lane's LOCAL git workspace, or `null` — a folder workspace, a
 *  cross-machine lane, or a lane with no branch has no landing root here. Mirrors
 *  lib/api/program-publication-hold.js#localWorktreeOf (which this leaf module must not require). */
function localWorktreeOf(lane) {
  const workspace = lane && lane.placement && lane.placement.workspace ? lane.placement.workspace : null;
  if (!workspace || workspace.kind !== 'git') return null;
  const worktreePath = nonEmptyString(workspace.path) ? workspace.path.trim() : '';
  const branch = nonEmptyString(workspace.branch) ? workspace.branch.trim() : '';
  if (!worktreePath || !branch) return null;
  return { worktreePath, branch };
}

/** Async presence probe: a lane whose worktree is not on this machine has no ledger to re-assert. */
async function worktreeExists(worktreePath) {
  try {
    const stats = await fs.promises.stat(path.join(worktreePath, '.git'));
    return stats.isDirectory() || stats.isFile();
  } catch {
    /* expected: a lane whose worktree is not on this machine — nothing to re-assert */
    return false;
  }
}

/** The landing root of a lane's LOCAL worktree, or `null` (not local, not a checkout, or unreadable). */
async function landingRootOf(lane) {
  const local = localWorktreeOf(lane);
  if (!local) return null;
  if (!(await worktreeExists(local.worktreePath))) return null;
  try {
    return await resolveLandingRoot(local.worktreePath);
  } catch {
    /* REPORT: an unresolvable root is simply a lane with no ledger to re-assert — never a throw */
    return null;
  }
}

function normalizedAt(value) {
  return value === undefined || value === null ? null : String(value);
}

function normalizedReason(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** Write only when `held`/`at`/`reason` differ from `existing` (an absent/unreadable entry
 *  always differs, so a lost or torn ledger is cured on the next pass). */
function entryDiffers(existing, wanted) {
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return true;
  return (existing.held === true) !== (wanted.held === true)
    || normalizedAt(existing.at) !== normalizedAt(wanted.at)
    || normalizedReason(existing.reason) !== normalizedReason(wanted.reason);
}

/** The entry this program's current hold should produce in a landing root. */
function entryFor(hold) {
  return {
    held: Boolean(hold && hold.held === true),
    at: hold && hold.at !== undefined ? hold.at : null,
    reason: hold && hold.reason !== undefined ? hold.reason : '',
    by: BY,
  };
}

/** A lane row's `ended` is its parsed `ended_json` (`lib/program/store-read.js#toLaneRow`) — non-null
 *  exactly when the lane has ENDED. A lane that has ended keeps its old worktree on disk, but that
 *  worktree is no longer this program's live checkout, so it must never be the root's send target. */
function laneEnded(lane) {
  return Boolean(lane) && lane.ended !== null && lane.ended !== undefined;
}

/**
 * The DISTINCT local landing roots of `program`'s lanes, in first-seen order, each with its local lanes
 * in `listLanes` order (worktree path + whether ended). Lanes are deduped by ROOT — the ended and live
 * lane of one program can share a root — so the caller chooses ONE representative per root. A lane that
 * cannot be placed is REPORTed in `failures` and contributes no group.
 *
 * queue starvation: the ended lane was created FIRST, so `listLanes`' `created_at` order handed
 * its stale worktree to the forward; the fix keeps the per-root dedupe but lets `representativeOf` order
 * the root's lanes so a live lane is tried before an ended one.
 */
async function groupLanesByRoot(db, programId, failures) {
  const groups = new Map();
  for (const lane of listLanes(db, programId)) {
    let root = null;
    try {
      root = await landingRootOf(lane);
    } catch (error) {
      // REPORT: a lane that could not be placed is a failure row, never a throw from this pass
      failures.push({ root: null, error: messageOf(error) });
      continue;
    }
    if (!root) continue;
    let group = groups.get(root);
    if (!group) {
      group = { root, lanes: [] };
      groups.set(root, group);
    }
    const local = localWorktreeOf(lane);
    if (local) group.lanes.push({ worktreePath: local.worktreePath, ended: laneEnded(lane) });
  }
  return [...groups.values()];
}

/**
 * A root's SEND representative, in priority order:
 *   1. the first NON-ended lane whose role is TRUSTED (not `configured:false`);
 *   2. else the first ENDED lane whose role is trusted — a lane can END while the job it forwarded is
 *      still queued on the integrator, and clearing those queues depends on the hold still reaching it,
 *      so an ended lane with a trustworthy role is a valid forward target, NOT a silent skip;
 *   3. else, if any lane answered `configured:false`, one `role_unconfigured` failure;
 *   4. else (no lane at all, or no role reader) the empty representative.
 *
 * A role is TRUSTED unless it explicitly said `configured:false` — this clone cannot say whether it is
 * the integrator (`lib/landing/forward-op.js#readRepoRole`: `landing.integrator` is unset). `null` (no
 * reader, or an unreadable role) is not `configured:false`, so it stays trusted and `propagateHold`
 * reports `role_unreadable` itself. The `role_unconfigured` failure is returned so the caller REPORTS it
 * instead of the silent skip `propagateHold` would produce from a worktree answering `role:'integrator'`.
 *
 * @returns {Promise<{worktreePath:string, role:object|null, failure:object|null}>}
 */
async function representativeOf(group, readRole, forwardDeps) {
  const lanes = group && Array.isArray(group.lanes) ? group.lanes : [];
  // NON-ended lanes first (in list order), then ENDED ones: requirement 1 is tried before requirement 2.
  const ordered = [
    ...lanes.filter((lane) => lane && !lane.ended),
    ...lanes.filter((lane) => lane && lane.ended),
  ];
  let unconfigured = null;
  for (const lane of ordered) {
    // eslint-disable-next-line no-await-in-loop -- one role read per lane, in order, until one is trusted
    const role = readRole ? await readRole(lane.worktreePath, forwardDeps) : null;
    if (role && role.configured === false) {
      if (!unconfigured) unconfigured = lane;
      continue;
    }
    return { worktreePath: lane.worktreePath, role, failure: null };
  }
  if (unconfigured) {
    return {
      worktreePath: '',
      role: null,
      failure: {
        repo: unconfigured.worktreePath,
        code: 'role_unconfigured',
        message: 'this box cannot say whether it is the integrator of this program root '
          + '(landing.integrator is unset on its worktree), so the hold was not forwarded',
      },
    };
  }
  return { worktreePath: '', role: null, failure: null };
}

/**
 * Re-assert `program`'s current hold into every DISTINCT landing root of its local lanes.
 * Writes nothing when the on-disk entry already matches; REPORTs per-root failures instead of throwing.
 *
 * Every write is stamped with `home` — this box's own id (`deps.home`, or read through
 * `deps.readRole`) — so a program homed on the integrator cannot be overwritten by another box. And when
 * `deps.propagate` supplies the forward, each CHANGED entry (or `deps.sendAnyway`, the step's retry) is
 * also shipped to the integrator box. Both are ASYNC and optional: with neither given (a bare call) this
 * behaves exactly as it did before and spawns nothing.
 *
 * The forward's `propagateDeps.callerSessionId` is the program's EM session
 * (`programs.em_ctm_session_id`) unless the caller injected one — the hub refuses a session-scoped
 * `landing.forward` that names no real session of this box.
 *
 * queue starvation: lanes are grouped by landing ROOT and the forward's target is the root's
 * representative (`representativeOf`) — the first NON-ended lane whose role is trusted, or, when the
 * whole root has ended, the first ENDED lane whose role is trusted (an ended lane can still own a job
 * queued on the integrator, so its hold must still be shipped). A representative whose role is
 * `configured:false` (this clone cannot say it integrates) is never trusted, and an ENDED lane created
 * first is never preferred over a live one; if no lane qualifies a `role_unconfigured` sendFailure is
 * returned so the tick WARNS instead of skipping.
 *
 * @param {object} db an open core handle
 * @param {object} program a `programs` row (its `id` and `em_ctm_session_id` are used)
 * @param {{now?:Function, warn?:Function, home?:string, readRole?:Function, propagate?:Function,
 *   propagateDeps?:object, sendAnyway?:boolean}} [deps]
 * @returns {Promise<{written:string[], skipped:string[], failures:Array<{root:string|null,error:string}>,
 *   sent:string[], sendFailures:Array<object>}>}
 */
async function reseedProgram(db, program, deps = {}) {
  const { now, warn } = deps;
  const readRole = typeof deps.readRole === 'function' ? deps.readRole : null;
  const propagate = typeof deps.propagate === 'function' ? deps.propagate : null;
  const propagateDeps = deps.propagateDeps && typeof deps.propagateDeps === 'object' ? deps.propagateDeps : {};
  // The hub mirrors only REAL sessions of the caller, and `landing.forward` is session-scoped
  // (`lib/hub-bridge.js`) — a send with no session is refused `caller_session_not_on_machine`, which is
  // why every production shipment failed. Name the program's EM session (`programs.em_ctm_session_id`)
  // unless the caller injected its own.
  const emSession = nonEmptyString(program.em_ctm_session_id) ? String(program.em_ctm_session_id).trim() : '';
  const callerSessionId = nonEmptyString(propagateDeps.callerSessionId)
    ? propagateDeps.callerSessionId
    : (emSession || undefined);
  const forwardDeps = callerSessionId === undefined ? propagateDeps : { ...propagateDeps, callerSessionId };
  const sendAnyway = deps.sendAnyway === true;
  const programId = String(program.id);
  const wanted = entryFor(readPublicationHold(db, programId));
  const written = [];
  const skipped = [];
  const failures = [];
  const sent = [];
  const sendFailures = [];
  const perRoot = [];
  for (const group of await groupLanesByRoot(db, programId, failures)) {
    const { root } = group;
    let existing = null;
    try {
      const read = await readHoldLedger(root);
      existing = read && read.ok === true && read.programs ? read.programs[programId] : null;
    } catch {
      /* REPORT: an unreadable ledger differs by construction — the write below cures it */
      existing = null;
    }
    const changed = entryDiffers(existing, wanted);
    // The role (this box's id) is read only when it is actually needed: on a write, or on a forced
    // retry's send. A steady state that neither writes nor re-sends pays no child at all. The root's
    // representative is its first NON-ended lane (queue starvation) — an ended lane keeps a
    // stale worktree that answers `role:'integrator'` and would silently skip the forward.
    const representative = changed || sendAnyway
      ? await representativeOf(group, readRole, forwardDeps)
      : { worktreePath: '', role: null, failure: null };
    if (representative.failure) sendFailures.push(representative.failure);
    const home = nonEmptyString(deps.home)
      ? deps.home.trim()
      : (representative.role && representative.role.boxId ? representative.role.boxId : '');
    if (changed) {
      try {
        const result = await writeHoldEntry(root, programId, wanted, { now, home });
        if (result && result.ok === true) written.push(root);
        else failures.push({ root, error: 'ledger_write_failed' });
      } catch (error) {
        // REPORT: the ledger is the runner's copy of the hold; its failure never fails the pass
        failures.push({ root, error: messageOf(error) });
      }
    } else {
      skipped.push(root);
    }
    perRoot.push({ worktreePath: representative.worktreePath, role: representative.role, changed });
  }
  // Ship the entry to the integrator when this box is a MIRROR — on a change, or on the
  // step's retry after a failed send. At most one forward per distinct root, async, never a throw.
  for (const target of perRoot) {
    if (!propagate || !target.worktreePath) continue;
    if (!target.changed && !sendAnyway) continue;
    // eslint-disable-next-line no-await-in-loop -- one bounded forward per distinct landing root
    const outcome = await propagate({
      repo: target.worktreePath, programId, held: wanted.held, at: wanted.at, reason: wanted.reason, role: target.role,
    }, forwardDeps);
    if (outcome && outcome.sent === true) sent.push(target.worktreePath);
    for (const failure of (outcome && outcome.failures) || []) sendFailures.push({ repo: target.worktreePath, ...failure });
  }
  if (failures.length && typeof warn === 'function') {
    warn(`[hold-reseed] ${programId}: ${failures.length} landing root(s) could not be re-asserted`);
  }
  return { written, skipped, failures, sent, sendFailures };
}

/**
 * The tick's re-assert step, shaped like the review step (`{tickOnce}`). Built ONCE inside
 * `createProgressLedgerTick`; `tickOnce()` re-asserts every active program at most once per
 * `RESEED_INTERVAL_MS` and returns a `{programs, written, skipped, failures}` summary (or `null` when
 * the flag is off). Never throws.
 *
 * @param {{db?:Function|object, now?:Function, env?:object, intervalMs?:number, warn?:Function,
 *   readRole?:Function, propagate?:Function, propagateDeps?:object, releaseRefreshMs?:number}} [deps]
 *   `db` is a handle or a `() => handle`; `now` an injectable clock; `env` the flag source (tests). The
 *   Seams (`readRole`/`propagate`/`propagateDeps`) default to `lib/program/hold-propagate.js`;
 *   `releaseRefreshMs` bounds the release refresh — tests shrink it.
 * @returns {{tickOnce:Function}}
 */
function createHoldReseedStep(deps = {}) {
  const handle = typeof deps.db === 'function' ? deps.db : () => deps.db;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const env = deps.env;
  const intervalMs = Number.isFinite(deps.intervalMs) && deps.intervalMs > 0 ? Number(deps.intervalMs) : RESEED_INTERVAL_MS;
  const releaseRefreshMs = Number.isFinite(deps.releaseRefreshMs) && deps.releaseRefreshMs > 0
    ? Number(deps.releaseRefreshMs)
    : RELEASE_REFRESH_INTERVAL_MS;
  const warn = typeof deps.warn === 'function' ? deps.warn : (line) => console.error(line);
  const readRole = typeof deps.readRole === 'function' ? deps.readRole : holdPropagate.readRole;
  const propagate = typeof deps.propagate === 'function' ? deps.propagate : holdPropagate.propagateHold;
  const propagateDeps = deps.propagateDeps && typeof deps.propagateDeps === 'object' ? deps.propagateDeps : {};
  const lastRunMs = new Map();
  // The tick is the hold's RETRY. A program whose last forward failed is re-sent on the next
  // tick even when its entry did not change, so a transient lane fault cannot strand a hold for ever.
  const lastSendFailed = new Map();
  // When this box last refreshed a RELEASED program's lease (see RELEASE_REFRESH_INTERVAL_MS).
  // A release is re-sent on cadence, never on a bare steady state — so a steady HELD program, and a
  // steady release, are still silent between refreshes.
  const lastReleaseRefreshMs = new Map();
  // When each (programId, failure code) last warned (see HOLD_WARN_INTERVAL_MS). A hold that
  // cannot be DELIVERED used to be folded silently into the returned summary; now it is said out loud,
  // at most once per hour per pair, so a rate-limited line is the operator's only sign of a dead path.
  const lastWarnMs = new Map();

  async function tickOnce() {
    if (!publicationHoldOn(env)) return null;
    const at = Number(now());
    const clock = Number.isFinite(at) ? at : Date.now();
    /** One warn line per (programId, code) per HOLD_WARN_INTERVAL_MS, on the tick clock. */
    const warnOnce = (key, line) => {
      const last = lastWarnMs.get(key);
      if (last !== undefined && clock - last < HOLD_WARN_INTERVAL_MS) return;
      lastWarnMs.set(key, clock);
      warn(line);
    };
    const programs = activePrograms(handle());
    const summary = { programs: programs.length, written: 0, skipped: 0, failures: 0, sent: 0, refreshed: 0, send_failures: 0 };
    for (const program of programs) {
      const programId = String(program.id);
      const last = lastRunMs.get(programId);
      if (last !== undefined && clock - last < intervalMs) continue;
      lastRunMs.set(programId, clock);
      // The release this box homes is a LEASE on the integrator box — re-state it well inside
      // the bound. Only a RELEASED program refreshes; `held:true` never expires (fail-safe: a live hold
      // is not re-sent on a cadence, so a stuck hold can never be "refreshed away").
      const hold = readPublicationHold(handle(), programId);
      const released = !(hold && hold.held === true);
      const lastRefresh = lastReleaseRefreshMs.get(programId);
      const refreshDue = released && (lastRefresh === undefined || clock - lastRefresh >= releaseRefreshMs);
      try {
        // eslint-disable-next-line no-await-in-loop -- one program's pass at a time; the interval bounds repeats
        const result = await reseedProgram(handle(), program, {
          now, warn, readRole, propagate, propagateDeps,
          sendAnyway: lastSendFailed.get(programId) === true || refreshDue,
        });
        summary.written += result.written.length;
        summary.skipped += result.skipped.length;
        summary.failures += result.failures.length;
        summary.sent += result.sent.length;
        summary.send_failures += result.sendFailures.length;
        if (refreshDue && result.sent.length > 0) {
          summary.refreshed += result.sent.length;
          lastReleaseRefreshMs.set(programId, clock);
        }
        lastSendFailed.set(programId, result.sendFailures.length > 0);
        // A hold that could not be delivered is REPORTED (rate-limited), never dropped — the
        // defect that let this path fail for ever with zero `hold-reseed` lines in the log.
        for (const failure of result.sendFailures) {
          warnOnce(`${programId}\u0000${failure.code}`,
            `[hold-reseed] program ${programId}: hold not delivered to the integrator of ${failure.repo} (${failure.code}): ${failure.message}`);
        }
      } catch (error) {
        // REPORT: one program's failure must not cost the others their tick; the next tick retries
        summary.failures += 1;
        warn(`[hold-reseed] program ${programId} failed: ${messageOf(error)}`);
      }
    }
    return summary;
  }

  return { tickOnce };
}

/**
 * The DRIVER: run `step.tickOnce()` on the step's OWN beat — `RELEASE_REFRESH_INTERVAL_MS`
 * by default — so a released, forwarded program is re-sent inside the lease no matter what else ticks the
 * step (or how slowly). The regression this fixes: the step's only production caller is the
 * progress-ledger tick (`CTM_PROGRAM_LEDGER_MS`, default 900 s > `RELEASE_LEASE_MS` 600 s), so the 3 min
 * refresh was never actually reached in production.
 *
 * Mirrors `lib/program/watchdog-wiring-steps.js#startProgressLedgerLoop`: ONE pass at a time (a slow pass
 * is skipped, never stacked), the timer is `unref`'d so it never holds the process open, and the returned
 * function stops it. Every seam — `setTimer`/`clearTimer`, the period, the warn sink — is injectable, so a
 * unit test drives the whole cadence without sleeping.
 *
 * @param {{tickOnce:Function}} step the hold-reseed step (`createHoldReseedStep`'s value)
 * @param {{setTimer?:Function, clearTimer?:Function, intervalMs?:number, warn?:Function}} [deps]
 * @returns {Function} stop — clears the timer (idempotent)
 */
function startHoldReseedLoop(step, deps = {}) {
  if (!step || typeof step.tickOnce !== 'function') return () => {};
  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : setInterval;
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : clearInterval;
  const setOnce = typeof deps.setOnce === 'function' ? deps.setOnce : setTimeout;
  const clearOnce = typeof deps.clearOnce === 'function' ? deps.clearOnce : clearTimeout;
  const warn = typeof deps.warn === 'function' ? deps.warn : (line) => console.error(line);
  const intervalMs = Number.isFinite(deps.intervalMs) && deps.intervalMs > 0
    ? Number(deps.intervalMs)
    : RELEASE_REFRESH_INTERVAL_MS;
  const bootDelayMs = Number.isFinite(deps.bootDelayMs) && deps.bootDelayMs >= 0 ? Number(deps.bootDelayMs) : BOOT_RESEED_DELAY_MS;
  const retryMs = Number.isFinite(deps.bootRetryMs) && deps.bootRetryMs > 0 ? Number(deps.bootRetryMs) : BOOT_RESEED_RETRY_MS;
  let running = false;
  let stopped = false;
  let pending = null;
  const runTick = () => {
    if (running || stopped) return Promise.resolve(null);
    running = true;
    return Promise.resolve()
      .then(() => step.tickOnce())
      .catch((error) => { warn(`[hold-reseed] refresh loop failed: ${messageOf(error)}`); return { send_failures: 1 }; })
      .finally(() => { running = false; });
  };
  // Crash-loop cadence (the landing-queue program): a CTM that restarts more often than `intervalMs` never
  // reached the first interval tick, so every forwarded release outlived its RELEASE_LEASE_MS and the
  // queue froze. Send once right after boot, and retry soon (not at the full beat) while the forward path
  // is still coming up, so a release reaches the integrator within seconds of every boot.
  const once = (delayMs, retriesLeft) => {
    pending = setOnce(() => {
      pending = null;
      return runTick().then((summary) => {
        const failed = !summary || Number(summary.send_failures) > 0;
        if (failed && retriesLeft > 0 && !stopped) once(retryMs, retriesLeft - 1);
      });
    }, delayMs);
    if (pending && typeof pending.unref === 'function') pending.unref();
  };
  once(bootDelayMs, Math.max(0, Math.floor(intervalMs / retryMs) - 1));
  const timer = setTimer(() => (running || stopped ? undefined : runTick()), intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return () => {
    stopped = true;
    if (pending !== null && typeof clearOnce === 'function') clearOnce(pending);
    if (typeof clearTimer === 'function') clearTimer(timer);
  };
}

module.exports = {
  BOOT_RESEED_DELAY_MS,
  BOOT_RESEED_RETRY_MS,
  RESEED_INTERVAL_MS,
  RELEASE_REFRESH_INTERVAL_MS,
  HOLD_WARN_INTERVAL_MS,
  createHoldReseedStep,
  startHoldReseedLoop,
  reseedProgram,
  landingRootOf,
  entryDiffers,
  // queue starvation: the route (`lib/api/program-publication-hold.js#mirrorHoldToLanes`) shares
  // the SAME per-root representative rule — first NON-ended lane, and a `configured:false` role is never
  // trusted — so it reuses these rather than growing a second, divergent copy. Exported as the one seam.
  groupLanesByRoot,
  representativeOf,
};
