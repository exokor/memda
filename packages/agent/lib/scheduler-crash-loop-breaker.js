'use strict';

// Brief C — the scheduler must not replay, on the next boot, a job the previous
// daemon died while running.
//
// A job that wedges the daemon's main thread long enough for the supervisor to
// kill it (correct — a wedged main thread hangs every MCP client) would otherwise
// be seen as "missed" by the respawned daemon's restart catch-up
// (agent.js -> scheduler.runMissedJobs, deferred at boot) and replayed, wedging
// and killing the next daemon the same way — a crash loop that only ends when a
// run happens to be fast. THIS is the generic breaker, so ANY job that can kill
// the daemon stops looping it.
//
// A job that was mid-run when its daemon died is not replayed on the next boot.
// Its next eligibility is pushed out by a backoff that doubles per consecutive
// died-mid-run boot (from the job's own interval, floored at 30 min, capped at
// 24 h). The counter resets on the next run that completes normally.
//
// State lives in kv_store beside scheduler_job_state — the house scheduler
// side-state store (see Scheduler#_readModelOverrides) — so no new table and no
// schema change, and kv_store is host-local (never in REPLICATED_TABLES), so a
// crash-loop marker never syncs across boxes. The marker is written
// SYNCHRONOUSLY at run start / run end (never through the scheduler's buffered
// job-state writer), so a hard daemon death mid-run always leaves it on disk.
//
// Lives here rather than in lib/scheduler.js for the same reason scheduler-skip.js
// / scheduler-hydration.js / job-breaker.js do: lib/scheduler.js is a
// file-size-frozen file (it may only shrink).

/** kv_store key holding the per-job run marker map. */
const KV_KEY = 'scheduler_crashed_mid_run';
/** Floor for the crash-loop backoff — never re-run a died-mid-run job sooner. */
const CRASH_LOOP_MIN_BACKOFF_MS = 30 * 60 * 1000; // 30 min
/** Ceiling for the crash-loop backoff. */
const CRASH_LOOP_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000; // 24 h
/** Each consecutive died-mid-run boot multiplies the backoff by this. */
const CRASH_LOOP_BACKOFF_FACTOR = 2;
/** Jobs with a shorter interval get no in-flight marker (see markStarted). */
const MARK_MIN_INTERVAL_MS = 15 * 60 * 1000; // 15 min
/** Jobs this daemon marked and has not yet un-marked, so markEnded skips the kv read for the rest. */
const _markedThisProcess = new Set();

/**
 * Read the marker map. A missing/corrupt marker degrades to "no marker" — the
 * worst case is one extra catch-up run of one job, never a wedged daemon.
 */
function _readMarker(brain) {
  if (!brain || typeof brain.getKv !== 'function') return {};
  let raw = null;
  try {
    raw = brain.getKv(KV_KEY);
  } catch (e) {
    console.warn(`[scheduler] crash-loop: could not read run marker: ${e.message}`);
    return {};
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    /* expected: a corrupt marker JSON is treated as "no marker" — the alternative (throwing) would break the whole restart catch-up */
    return {};
  }
}

function _writeMarker(brain, marker) {
  if (!brain || typeof brain.setKv !== 'function') return;
  try {
    brain.setKv(KV_KEY, JSON.stringify(marker));
  } catch (e) {
    console.warn(`[scheduler] crash-loop: could not persist run marker: ${e.message}`);
  }
}

/**
 * Backoff before the next attempt after `count` consecutive died-mid-run boots.
 * Starts from the job's own interval (never below CRASH_LOOP_MIN_BACKOFF_MS),
 * doubles per consecutive occurrence, capped at CRASH_LOOP_MAX_BACKOFF_MS.
 */
function backoffMs(intervalMs, count) {
  const base = Math.max(Number(intervalMs) || 0, CRASH_LOOP_MIN_BACKOFF_MS);
  const steps = Math.max(0, Math.trunc(Number(count) || 1) - 1);
  return Math.min(CRASH_LOOP_MAX_BACKOFF_MS, base * (CRASH_LOOP_BACKOFF_FACTOR ** steps));
}

/**
 * Record that a run of `jobName` started under the current daemon (`pid`).
 * Preserves any prior died-mid-run counter so consecutive deaths accumulate.
 * Returns `now`, so a caller can fold this into an existing `Date.now()`
 * assignment without spending an extra source line (see Scheduler#_dispatch).
 */
function markStarted(brain, jobName, { pid = process.pid, now = Date.now(), intervalMs = Infinity } = {}) {
  // Only jobs restart catch-up actually replays get a marker: the marker is a synchronous kv write on the
  // daemon's main thread, and a 2-5 s job paying two of those per run against a busy brain write lock
  // would itself stall the loop. A job below the floor is re-run on its own short interval anyway.
  if (brain && jobName && Number(intervalMs) >= MARK_MIN_INTERVAL_MS) {
    _markedThisProcess.add(jobName);
    const marker = _readMarker(brain);
    const prev = marker[jobName] || {};
    marker[jobName] = { pid, started_at: now, count: Number(prev.count) || 0 };
    _writeMarker(brain, marker);
  }
  return now;
}

/**
 * Record that a run of `jobName` ended — success, failure or timeout. Clears
 * the in-flight marker and resets the consecutive died-mid-run counter: the job
 * is healthy again. A no-op (and never a write) when nothing was recorded.
 */
function markEnded(brain, jobName) {
  if (!brain || !jobName || !_markedThisProcess.delete(jobName)) return; // never marked by this daemon: no kv read
  const marker = _readMarker(brain);
  if (marker[jobName] === undefined) return;
  delete marker[jobName];
  _writeMarker(brain, marker);
}

function _logRecovery({ name, died, deadPid, count, delayMs, nextEligibleAt }) {
  const next = new Date(nextEligibleAt).toISOString();
  if (died) {
    console.error(
      `[scheduler] crash-loop breaker: job="${name}" died mid-run under daemon pid ${deadPid};`
      + ` consecutive died-mid-run boots=${count}; next eligible ${next} (+${delayMs}ms) — withheld from restart catch-up`
    );
  } else {
    console.error(
      `[scheduler] crash-loop breaker: job="${name}" still backing off after ${count} died-mid-run boot(s);`
      + ` next eligible ${next} (+${delayMs}ms) — withheld from restart catch-up`
    );
  }
}

function _appendRuntimeEvent(brain, { name, died, deadPid, count, delayMs }) {
  if (!brain || typeof brain.appendRuntimeEvent !== 'function') return;
  try {
    brain.appendRuntimeEvent({
      source: 'memda.scheduler',
      event_type: 'scheduler_job_crashed_mid_run',
      status: 'warning',
      summary: `Job "${name}" died mid-run (daemon pid ${deadPid ?? 'unknown'}); withheld from restart catch-up `
        + `(${count} consecutive, backoff ${delayMs}ms)`,
      metrics: {
        died_mid_run: died ? 1 : 0,
        consecutive: count,
        backoff_ms: delayMs,
      },
    });
  } catch (e) {
    console.warn(`[scheduler] crash-loop: could not append runtime event for "${name}": ${e.message}`);
  }
}

/**
 * Boot recovery, called from Scheduler#runMissedJobs before it reads the stored
 * states. For every registered job whose marker shows a run that began under a
 * DIFFERENT daemon pid (the previous daemon died mid-run), withhold it from this
 * boot's restart catch-up and push its next eligibility out to an ABSOLUTE hold
 * deadline.
 *
 * The hold-deadline rule: a hold is anchored ONCE, as `held_until` in the marker
 * entry, and never re-anchored by a later boot.
 *   - A fresh mid-run death (died===true) anchors it at `now + backoffMs(interval, count)`.
 *   - A boot that sees that hold still in the future re-applies the SAME deadline
 *     (`nextEligibleAt` is max(existing, held_until), never `now + delay`) and
 *     leaves the entry unchanged.
 *   - A boot after the deadline RELEASES the job — it does not withhold it and does
 *     not push `nextEligibleAt` — but KEEPS the entry, so its `count` survives and a
 *     further mid-run death escalates to the next rung. markEnded clears the entry
 *     when a run completes normally (header: "The counter resets on the next run
 *     that completes normally"), so a healthy job resets its ladder. Deleting the
 *     entry here would silently drop the escalation the module header promises.
 *   - A legacy entry written before this field existed (no `held_until`, died===false)
 *     was already withheld for at least one boot. It is treated as elapsed:
 *     `held_until` is recorded as `now` (for
 *     visibility) and the job is released at once — no extra 24 h of hold on deploy.
 * This is what bounds a crash-loop hold: the previous `nextEligibleAt = now + backoff`
 * was re-anchored on EVERY boot, so on a box that restarts more often than the
 * backoff the job stayed withheld forever (a livelock) — the hold never elapsed.
 * Re-applying the stored absolute deadline also keeps a hold longer than the job's
 * own interval from being eroded by hydration's future-next_eligible_at clamp.
 *
 * The runtime event and loud log line fire only when a hold is APPLIED (a fresh
 * mid-run death) — not once per boot for an unchanged hold, which would flood the
 * runtime log with a non-event on a frequently-restarting box.
 *
 * Jobs with no marker (first boot after install, or a run that ended normally)
 * are untouched. A marker for a job that is no longer registered is pruned.
 *
 * @param {Object} args
 * @param {Object} args.brain   the scheduler's persist brain (getKv/setKv)
 * @param {Map}    args.jobs    the scheduler's registered jobs (name -> job)
 * @param {number} [args.pid]   this daemon's pid (defaults to process.pid)
 * @param {number} [args.now]   clock seam (defaults to Date.now)
 * @param {Function} [args.persist]  (name, job) -> void, to persist the new next_eligible_at
 * @param {Function} [args.log]      log seam (defaults to a loud console.error line)
 * @returns {Set<string>} names withheld from restart catch-up
 */
function recoverCrashedMidRunJobs({ brain, jobs, pid = process.pid, now = Date.now(), persist, log } = {}) {
  const recovered = new Set();
  if (!brain || typeof brain.getKv !== 'function') return recovered;
  const emit = typeof log === 'function' ? log : _logRecovery;
  const marker = _readMarker(brain);
  let changed = false;
  for (const name of Object.keys(marker)) {
    const job = jobs && typeof jobs.get === 'function' ? jobs.get(name) : null;
    if (jobs && !job) { delete marker[name]; changed = true; continue; } // tombstone for a renamed/removed job
    const entry = marker[name] || {};
    const died = entry.pid != null && Number(entry.pid) !== Number(pid);
    const count = (Number(entry.count) || 0) + (died ? 1 : 0);
    if (count <= 0) continue;

    // Anchor the hold ONCE, as an absolute `held_until`. A fresh death anchors it now; a boot that sees the
    // stored deadline still in the future re-applies it verbatim (never `now + delay`); a legacy entry with no
    // deadline is treated as elapsed (`held_until = now`), so it is released at once, not held another cycle.
    const heldUntil = died ? now + backoffMs(job?.descriptor?.intervalMs, count) : Number(entry.held_until) || 0;
    const legacy = !died && heldUntil <= 0;
    if (heldUntil <= now) {
      // The hold has elapsed (a legacy entry counts as already-elapsed): release the job — do not withhold it,
      // do not push next_eligible_at, do not log — but KEEP the entry so its `count` survives to escalate a
      // later death (markEnded clears it on a normal run). Only a legacy entry needs writing, to store the
      // `held_until` we just observed, so the release is visible on disk.
      if (legacy) { marker[name] = { pid: null, started_at: null, count, held_until: now }; changed = true; }
      continue;
    }
    const nextEligibleAt = Math.max(Number(job?.state?.nextEligibleAt) || 0, heldUntil);
    if (job && job.state) job.state.nextEligibleAt = nextEligibleAt;
    marker[name] = { pid: null, started_at: null, count, held_until: heldUntil };
    changed = true;
    const info = { name, died, deadPid: entry.pid ?? null, count, delayMs: heldUntil - now, nextEligibleAt };
    if (died) {
      emit(info);
      _appendRuntimeEvent(brain, info);
    }
    if (job && typeof persist === 'function') persist(name, job);
    recovered.add(name);
  }
  if (changed) _writeMarker(brain, marker);
  return recovered;
}

module.exports = {
  KV_KEY,
  CRASH_LOOP_MIN_BACKOFF_MS,
  CRASH_LOOP_MAX_BACKOFF_MS,
  CRASH_LOOP_BACKOFF_FACTOR,
  MARK_MIN_INTERVAL_MS,
  backoffMs,
  markStarted,
  markEnded,
  recoverCrashedMidRunJobs,
};
