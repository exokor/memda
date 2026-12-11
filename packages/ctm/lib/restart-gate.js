'use strict';

const crypto = require('node:crypto');

// The PROCESS
// IDENTITY the gate publishes so a client can prove a gate came from the NEW process after a restart.
// `boot_id` is minted ONCE here (module load = process load) and can never repeat across reboots the
// way a pid can; `booted_at` is this module's load time; `build` comes from the caller's `bootBuild`
// seam (S._bootBuildSha). It is what lets the banner say "did not happen" only when the SAME process
// is still serving -- never because it read another press's stale receipt (the box-b false banner).
const BOOT_ID = crypto.randomUUID();
const BOOTED_AT = new Date().toISOString();

// `restart_gate` is the ONE
// read-only, cached fact that says whether a CTM restart would be accepted right now, why not, and
// what became of the last one -- so neither client has to POST (and be refused) to find out.
//
// It is deliberately thin. Every input is a SEAM the caller (server/parts/52-restart-guard.js) wires
// to the SAME functions the restart DOOR already uses, so the gate can never disagree with the door
// about what blocks a restart:
//   * `guardSnapshot` -> server/parts/52-restart-guard.js#_restartGuardSnapshot;
//   * `backupInfo` -> server/parts/52-restart-guard.js#_backupBlocker (the facts, snake_case)
//   * `lastReceipt`   -> the newest lib/restart-ledger.js#buildRestartReceipts row, read ASYNC;
//   * `memdaSkew`     -> packages/shared/ctm-memda-pair-protocol.js `pair_protocol.skew`;
//   * `inhibitors` -> The covering restart-inhibitor list (lib/restart-guard.js), read
//                        ASYNC because the on-disk HEAD it needs is;
//   * `snapshotLive` -> Fired once per evaluation that ACTUALLY read the registry, it
//                        persists the live-inhibitor list to `<registryDir>/.last-live.json` so the next
//                        boot can announce the holds a restart/reboot interrupted. Optional; defaults to
//                        lib/restart-inhibitor-announce.js#recordLiveSnapshot through a LAZY require.
//   * `bootBuild` -> A SYNC fn returning this process's 9-char build (S._bootBuildSha)
//                        a throwing/missing seam yields `null` (never a wrong build).
//   * `receiptById` -> An ASYNC fn `(restartId) => receipt|null` reading ONE press's
//                        receipt off the ledger tail (lib/restart-ledger.js#readRestartReceiptById);
//                        `read({ restartId })` uses it and bypasses the 30 s cache for `last_restart`.
//
// The validated-boot blocker (a HEAD ahead of refs/landing/validated/main) was REMOVED:
// a restart is never refused
// for that reason, so the gate reports no such blocker and there is no guard switch.
//
// READ-ONLY and TIMER-FREE: this module arms no timer at all -- the 30 s TTL is a
// TIMESTAMP COMPARISON on read (`now() - cachedAt < RESTART_GATE_TTL_MS`), so tools/stabilization-lint.js
// sees nothing to register, and a box that is never polled does no work.
//
// STALE-WHILE-REVALIDATE: an EXPIRED cache is served AT ONCE and refreshed in the background, so a
// poll never waits on a verdict -- only a COLD cache (no value yet) awaits `compute()`. This keeps
// both pollers responsive (the desktop's 20 s banner poll and the route fleet-apply loop).
//
// SINGLE-FLIGHT: concurrent `read()`s share ONE in-flight promise -- the cold first compute
// and a background revalidation alike -- so N simultaneous polls cost one evaluation. `read()` never
// rejects (every seam is individually guarded) -- a gate read is served on `/api/services/status`,
// and a poll must never 500 because a verdict could not be read.

// Chosen to be >= 1.5x the desktop's 20 s `GLOBAL_BANNER_POLL_MS`, so the cache absorbs every
// steady-state poll and a verdict runs at most once per 30 s per box.
const RESTART_GATE_TTL_MS = 30000;

// The remedy: the same sentence the Memda restart door answers with on a pair-protocol skew
// (lib/api/worktrees.js's 409 `ctm_restart_required` body, field `next`). Spelled here so the gate
// can name the remedy WITHOUT reading that response; keep the two in step.
const CTM_RESTART_REQUIRED_NEXT = 'bash packages/ctm/bin/restart-ctm.sh (a CTM boot replaces Memda)';

// The blocker order: backup, then a declared-work hold, then sessions.
const BLOCKER_ORDER = ['backup_in_progress', 'restart_inhibited', 'active_sessions'];

/** `new Date(ms).toISOString()`, or null when the clock is unusable (never throws on a poll). */
function checkedAtIso(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** The order for a blocker list (unknown codes keep their relative place, first). */
function orderBlockers(blockers) {
  return [...blockers].sort((a, b) => BLOCKER_ORDER.indexOf(a && a.code) - BLOCKER_ORDER.indexOf(b && b.code));
}

/**
 * `false` iff any blocker other than `active_sessions`; `'confirm'` iff only `active_sessions`;
 * `true` iff none. `active_sessions` is a real, ready restart behind the existing named-session
 * confirm (`?force=true`), so it is not a refusal; `backup_in_progress` is a plain POST the door
 * would answer 409 to.
 */
function ctmAllowed(blockers) {
  const list = Array.isArray(blockers) ? blockers : [];
  if (list.length === 0) return true;
  return list.every((blocker) => blocker && blocker.code === 'active_sessions') ? 'confirm' : false;
}

/** The blocker, or null when no backup is in flight. The caller's seam supplies snake_case. */
function backupBlocker(info) {
  if (!info || typeof info !== 'object') return null;
  const startedAt = info.started_at == null ? null : String(info.started_at);
  const deadlineAt = info.deadline_at == null ? null : String(info.deadline_at);
  if (!startedAt && !deadlineAt) return null;
  const retryAfterS = Number.isFinite(Number(info.retry_after_s)) ? Number(info.retry_after_s) : null;
  return {
    code: 'backup_in_progress',
    started_at: startedAt,
    deadline_at: deadlineAt,
    retry_after_s: retryAfterS,
    waiver: 'abandon_backup=true',
  };
}

/** The blocker, or null when nothing would be interrupted. */
function sessionsBlocker(guard) {
  const count = Number(guard && guard.blockingCount);
  if (!Number.isFinite(count) || count <= 0) return null;
  return { code: 'active_sessions', active_sessions: count, waiver: 'force=true' };
}

/**
 * The declared-work blocker, or null when nothing covers this restart. `rows` is whatever
 * the injected `inhibitors` reader returned -- already the refusal rows, so the gate and the 409
 * body name the same holders. `force=true` is deliberately not the waiver: the deciding fact is that
 * the standard restart command passes it routinely.
 */
function inhibitorsBlocker(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  if (list.length === 0) return null;
  return { code: 'restart_inhibited', inhibitors: list, waiver: 'override_inhibitors' };
}

/**
 * `last_restart`: the newest `buildRestartReceipts` row, reduced to the seven fields the policy
 * needs. `requested_at`/`finished_at` come from the receipt's own stage stamps; `boot_sha` is what the
 * NEW process booted (falling back to the requested build while the restart is still in flight);
 * `error_code` is the failed stage's machine code, never its prose.
 */
function reduceReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const stages = Array.isArray(receipt.stages) ? receipt.stages : [];
  const requested = stages.find((stage) => stage && stage.stage === 'requested');
  const last = stages.length ? stages[stages.length - 1] : null;
  const error = receipt.error;
  const errorCode = error == null
    ? null
    : (typeof error === 'string' ? error : (error.code || null));
  const newProcess = receipt.newProcess && typeof receipt.newProcess === 'object' ? receipt.newProcess : null;
  const request = receipt.request && typeof receipt.request === 'object' ? receipt.request : null;
  const oldProcess = receipt.oldProcess && typeof receipt.oldProcess === 'object' ? receipt.oldProcess : null;
  return {
    restart_id: receipt.restartId == null ? null : String(receipt.restartId),
    verdict: receipt.verdict == null ? null : String(receipt.verdict),
    requested_at: (requested && requested.at) || null,
    finished_at: (last && last.at) || null,
    exit_cause: (oldProcess && oldProcess.exitCause) || null,
    error_code: errorCode == null ? null : String(errorCode),
    boot_sha: (newProcess && newProcess.build) || (request && request.build) || null,
  };
}

/**
 * The pending restart-when-idle intent, reduced to the fields the banner needs,
 * or `null` when there is none. Deliberately NOT a blocker: the intent is information ("Restart
 * scheduled · waiting for …"), never a reason a restart is refused, so it never reaches `ctm.blockers`
 * and never moves `ok`/`allowed`. `last_blockers` is capped at 10 rows; everything else is dropped.
 */
function reduceIntent(intent) {
  if (!intent || typeof intent !== 'object') return null;
  const requester = intent.requester && typeof intent.requester === 'object' ? intent.requester : {};
  const blockers = Array.isArray(intent.last_blockers) ? intent.last_blockers.slice(0, 10) : [];
  return {
    id: intent.id == null ? null : String(intent.id),
    scope: intent.scope == null ? null : String(intent.scope),
    state: intent.state == null ? null : String(intent.state),
    deadline_at: intent.deadline_at == null ? null : String(intent.deadline_at),
    created_at: intent.created_at == null ? null : String(intent.created_at),
    last_blockers: blockers,
    requester: {
      label: requester.label == null ? '' : String(requester.label),
      owner: requester.owner === true,
    },
  };
}

/**
 * createRestartGate({ guardSnapshot, backupInfo, lastReceipt, memdaSkew, inhibitors, snapshotLive, bootBuild, receiptById, intent, now })
 *   -> { read(): Promise<RestartGate>, peek(): RestartGate|null }
 *
 * Every seam is sync except `lastReceipt` and `inhibitors`, which may be sync or async (the
 * caller reads the ledger tail and the on-disk HEAD asynchronously). A seam that throws (or is
 * missing) degrades to the facts the gate could read -- a poll never 500s.
 */
function createRestartGate({
  guardSnapshot, backupInfo, lastReceipt, memdaSkew, inhibitors, snapshotLive, bootBuild, receiptById,
  intent,
  now = Date.now,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  let inFlight = null;

  /**
   * This PROCESS's identity, as the gate publishes it. `boot_id`/`booted_at`/`pid` are fixed
   * for the life of the process; `build` is read through the caller's sync seam each evaluation (a
   * throwing/missing seam yields null). Never throws on a poll.
   */
  function bootFact() {
    return {
      boot_id: BOOT_ID,
      pid: process.pid,
      build: callSeam(bootBuild, null),
      booted_at: BOOTED_AT,
    };
  }

  /**
   * Persist this read's live-inhibitor list so the NEXT boot can announce the holds a
   * restart or reboot interrupted. Fired OFF the poll -- never awaited, so a status poll never waits on
   * a disk write -- and only after a read that SUCCEEDED (a gate that could not read the registry has
   * no live list to record). The default writer is a LAZY require so this module's import-time reach
   * stays exactly what it was.
   */
  function snapshotLiveNow() {
    let write = snapshotLive;
    try {
      if (typeof write !== 'function') write = require('./restart-inhibitor-announce').recordLiveSnapshot;
      Promise.resolve(write()).catch(() => {
        /* expected: the advisory snapshot must never break a poll */
      });
    } catch {
      /* expected: a throwing snapshot seam (or a failed lazy require) must never break a poll */
    }
  }

  /** Call a sync seam, treating a throw as "the seam had nothing to say" -- a poll never 500s. */
  function callSeam(fn, fallback) {
    if (typeof fn !== 'function') return fallback;
    try {
      return fn();
    } catch {
      /* expected: a failed seam read must never break the caller's poll -- the gate degrades to the
         facts it could read */
      return fallback;
    }
  }

  /**
   * The pending intent fact. A missing or throwing seam is "no intent", never a failed
   * read (callSeam swallows the throw), and the value is reduced to the banner's fields.
   */
  function intentFact() {
    return reduceIntent(callSeam(intent, null));
  }

  /**
   * The declared-work blocker, in order with the rest. An unreadable registry is "no holds"
   * for this ADVISORY gate only (the gate is advisory -- the door re-checks inside
   * `restartCtmInProcess`, so a gate that could not read can never let a hold through).
   */
  async function computeCtmBlockers() {
    const blockers = [];
    const backup = backupBlocker(callSeam(backupInfo, null));
    if (backup) blockers.push(backup);
    let held = null;
    if (typeof inhibitors === 'function') {
      try {
        held = inhibitorsBlocker(await inhibitors());
        // This evaluation just READ the registry -- record what was live.
        snapshotLiveNow();
      } catch {
        /* expected: an unreadable registry is "no holds" for the advisory gate -- the door re-checks */
        held = null;
      }
    }
    if (held) blockers.push(held);
    const sessions = sessionsBlocker(callSeam(guardSnapshot, null));
    if (sessions) blockers.push(sessions);
    return orderBlockers(blockers);
  }

  /** `memda`: the facts, reduced to the one blocker a client can act on. */
  function memdaBlock() {
    const skewed = callSeam(memdaSkew, false) === true;
    return skewed
      ? { allowed: false, blockers: [{ code: 'ctm_restart_required', next: CTM_RESTART_REQUIRED_NEXT }] }
      : { allowed: true, blockers: [] };
  }

  async function readLastRestart() {
    if (typeof lastReceipt !== 'function') return null;
    try {
      return reduceReceipt(await lastReceipt());
    } catch {
      /* expected: an unreadable ledger tail is reported as "no last restart" -- never a wrong one */
      return null;
    }
  }

  async function compute() {
    const blockers = await computeCtmBlockers();
    return {
      checked_at: checkedAtIso(now()),
      // The process identity every client compares against its press-time boot.
      boot: bootFact(),
      // The pending restart-when-idle intent, beside the ctm/memda blocks. It is
      // INFORMATION for the banner -- never pushed into `ctm.blockers` and never folded into `allowed`.
      intent: intentFact(),
      ctm: { allowed: ctmAllowed(blockers), blockers },
      memda: memdaBlock(),
      last_restart: await readLastRestart(),
    };
  }

  /**
   * Run ONE evaluation and fold the result into the cache; the promise is the single flight.
   * `cachedAt` is stamped at the START of the evaluation, so a slow verdict can only make the cache
   * expire sooner, never later than the TTL after the read that started it. `compute()` guards every
   * seam and never rejects; the `catch` below is only a belt-and-braces guard so a background
   * revalidation can never become an unhandled rejection.
   */
  function startRefresh() {
    const at = now();
    inFlight = compute().then((value) => {
      cached = value;
      cachedAt = at;
      return value;
    }).catch(() => {
      /* expected: compute() wraps every seam, so it never rejects -- if it somehow did, keep serving
         the previous cached value rather than throwing onto an unawaited background flight */
      return cached;
    }).finally(() => { inFlight = null; });
    return inFlight;
  }

  /**
   * A caller that NAMES a `restart_id` gets THE receipt for that press -- never the
   * newest one, and never from the 30 s cache (which, right after a restart, still holds the OLD
   * process's verdict). The other facts ride the cache/one evaluation; only `last_restart` is read
   * fresh off the ledger (`receiptById`) and is `null` when no receipt carries that id yet.
   */
  async function readWithReceipt(restartId) {
    const base = (cached || await startRefresh()) || {};
    let receipt = null;
    if (typeof receiptById === 'function') {
      try {
        receipt = reduceReceipt(await receiptById(restartId));
      } catch {
        /* expected: an unreadable ledger tail is "no receipt for this press" -- the client then falls
           back to its boot comparison, never to another press's outcome */
        receipt = null;
      }
    }
    return { ...base, checked_at: checkedAtIso(now()), last_restart: receipt };
  }

  /**
   * Served from cache while younger than the TTL; an EXPIRED cache is served at once while a single
   * background flight revalidates it (stale-while-revalidate), and only a COLD cache awaits the
   * evaluation. One evaluation in flight at a time. `read({ restartId })` resolves
   * THAT press's receipt instead of the newest, bypassing the cache for `last_restart` only.
   */
  function read(options = {}) {
    const restartId = options && typeof options === 'object' ? options.restartId : null;
    if (restartId) return readWithReceipt(restartId);
    if (cached) {
      if ((now() - cachedAt) < RESTART_GATE_TTL_MS) return Promise.resolve(cached);
      if (!inFlight) startRefresh();
      return Promise.resolve(cached);
    }
    if (inFlight) return inFlight;
    return startRefresh();
  }

  return { read, peek: () => cached };
}

module.exports = {
  BLOCKER_ORDER,
  CTM_RESTART_REQUIRED_NEXT,
  RESTART_GATE_TTL_MS,
  createRestartGate,
  inhibitorsBlocker,
  reduceIntent,
  reduceReceipt,
};
