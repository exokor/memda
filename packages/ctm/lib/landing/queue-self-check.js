'use strict';
// THE QUEUE WATCHES ITSELF.
//
// THE PROBLEM. One hold reason can hold a large share of the queue's jobs at once, and nothing might
// land for hours. Every alarm that existed watched the RUNNER or the FENCE; none watched the QUEUE, so
// a queue that was uniformly blocked by one rule looked exactly like a quiet one. This module is the
// missing observer.
//
// DETECTS ONLY (this half is detect + notify; the breaker/releases/re-enqueue are the act half). The one
// deliberate seam is the tick's injected `act(faults, ctx)`, which defaults to a no-op — a later work
// package adds behaviour there without this module growing a side effect. Nothing here may slow, hold or
// pause admission of any job.
//
// PURE. `detectQueueFaults(snapshot, now, prev)` does no I/O — it is the replayable half
// (a test replays it over historical metrics) — and returns `{ faults, next }`, where `next` is the detector
// clock (`firstSeen` for F1, `runnableSince` for F3) the caller persists and hands back.
//
// F4 `v_lag` and F5 `phase_wallclock` add two more pure detectors:
// F4 reads the fence observation V, the last 10 verify durations and the live verifier claim; F5 reads
// each recent verifier run's render-phase verdict row (rc + elapsed wall time) against the render suite's
// own `DEFAULT_GLOBAL_TIMEOUT_MS`. Their I/O lives in `readVLag`/`readPhaseRuns`/`readRenderLimit`, all
// async and all total. Neither is a brake: F4 fires only with no verifier claim (verification is not
// already in flight), F5 fires only on infra saturation, and nothing here holds, delays or denies a job.
//
// ASYNC I/O. `readSnapshot` is the I/O half and is `async`: the daily metrics JSONL
// files are 1-1.4 MB each and TWO are read every 5 minutes inside CTM, so a synchronous read would block
// the CTM main thread (`bin/main-thread-lint.js` flagged exactly that `fs.readFileSync`). It reads the
// metrics with `fs.promises.readFile` and NEVER throws or rejects (an unreadable landing root is an empty
// snapshot, which is the same answer as a quiet one — a missing observer must not become a crash). The
// jobs/order read stays on the queue's own sync readers, which the lint already permits.

const fs = require('fs');
const path = require('path');
const { isRunnableJob } = require('./queue-holds');
const { TERMINAL_STATES } = require('./queue');
const { readFenceState } = require('./fence-status');
const verifierClaim = require('./verifier-claim');
const train = require('./train');

// The F1 thresholds. `≥ 3` AND `≥ 50 %` keeps ONE conflict hold in a 2-job queue from tripping;
// 30 min of sustain is what separates "a rule is refusing" from "a rule has taken the queue".
const DOMINANCE_MIN_JOBS = 3;
const DOMINANCE_SHARE = 0.5;
const DOMINANCE_SUSTAIN_MS = 30 * 60 * 1000;
// F3: 3 h of "runnable work waiting, nothing landing" — long enough to separate a real stall from the
// ordinary gaps between runs.
const NO_LANDING_MS = 3 * 60 * 60 * 1000;
// A signature clears after 2 consecutive healthy ticks (10 min at the default 5-min tick).
const CLEAR_TICKS = 2;
// F2: a `starts_capped` row is news only while it is recent — the reader window is the last 7 days
// (today + the previous 7 metrics files).
const STARTS_CAPPED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const METRICS_WINDOW_DAYS = 7;

// ── F4 `v_lag` ──────────────────────────────────────────────────────────────────────────────
// A verifying machine can sit far behind with no alarm, because `fenceStaleness`'s clock (`observation.since`)
// was null. F4 ignores that clock and measures the COMMIT timestamps instead: the age of the OLDEST
// first-parent commit in `V..target`. The floor is 2 h (the fence's own window) and the ceiling is
// 4× the median of the last 10 measured verify durations. A live verifier claim means
// verification is already in flight, so the
// lag is not a stall.
const V_LAG_MIN_MS = 2 * 60 * 60 * 1000;
const V_LAG_VERIFY_MULTIPLE = 4;
const V_LAG_VERIFY_SAMPLE = 10;

// ── F5 `phase_wallclock` ────────────────────────────────────────────────────────────────────
// The gate log DOES record a phase's elapsed wall time — the section
// verdict row `[test-gate] FAIL  ctm-render-edited (exit 1, 1202s wall, …)` (and the same row reprinted
// in the run's `--- summary ---`). F5 reads that row: a RENDER phase (`ctm-render*`) that finished RED at
// ≥ 98 % of its configured wall-clock limit (`DEFAULT_GLOBAL_TIMEOUT_MS`, the Playwright global timeout)
// on 2 of the last 5 runs. That is infra saturation, not a product red — a fix-request names the limit's
// file:line; nothing is quarantined because no TEST failed.
const PHASE_WALLCLOCK_RATIO = 0.98;
const PHASE_WALLCLOCK_MIN_RED = 2;
const PHASE_WALLCLOCK_RUNS = 5;
const RENDER_PHASE_PREFIX = 'ctm-render';
// The limit's own source, read at runtime (`readRenderLimit`) so the number and its `file:line` evidence
// can never drift from `render-suite-budget.js`.
const RENDER_LIMIT_MODULE = 'packages/ctm/tests/rendering/render-suite-budget.js';
const RENDER_LIMIT_SYMBOL = 'DEFAULT_GLOBAL_TIMEOUT_MS';
// A phase's verdict row is reprinted in the run's tail summary, so a bounded TAIL read finds every phase
// without loading the full gate log, which is far larger than the summary block it needs.
const PHASE_LOG_TAIL_BYTES = 1 << 20;

// ── F7 `unjudged_requeue_loop` ──────
// A member requeued with `refund: true` — `singleton_fallback` / `verifier_owed` / `train_busy` — was
// never JUDGED: the requeue hands its start back (`requeueHalf`'s `refund`), so no retry budget
// bounds the loop and the member can be re-drawn, requeued and re-drawn forever. A run observed such a
// member taken many times and requeued alternately `singleton_fallback` and `verifier_owed` with NO
// admission row: the takes between its requeues are the refunds being handed back, so they do NOT break
// the run. Three refund-requeue transitions with no admission row between them is the loop. REPORT ONLY
// (it detects and notifies only; nothing here slows, holds or pauses admission of any job).
const REFUND_REQUEUE_REASONS = Object.freeze(['singleton_fallback', 'verifier_owed', 'train_busy']);
const UNJUDGED_REQUEUE_MIN = 3;

// The tick's state file under the landing root, written with the repo's atomic writer.
const SELF_CHECK_STATE_FILE = 'self-check.json';

// The metrics EVENT row the tick appends, one per state change.
const QUEUE_FAULT_EVENT = 'queue_fault';

// The empty detector clock — the shape `next` always has, so a caller can persist it unconditionally.
function emptyDetectorState() {
  return { firstSeen: {}, runnableSince: null };
}

// ── the pure detector ──────────────────────────────────────────────────────────────────────

const isTerminalState = (state) => TERMINAL_STATES.includes(state);

/** The reason a job's hold names, or `null` for a job with no hold (or a hold with no reason). */
function holdReasonOf(job) {
  const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  return hold && hold.reason ? String(hold.reason) : null;
}

/**
 * F1 `hold_dominance`: among NON-TERMINAL jobs, one reason R holds `≥ 3` jobs AND `≥ 50 %` of the
 * queue, continuously for `≥ 30 min`. `prev.firstSeen[sig]` is stamped on the FIRST breaching tick and
 * DELETED on any non-breaching tick, so a dip resets the clock rather than accumulating across it.
 * `next.firstSeen` carries only the signatures breaching THIS tick — it is F1's clock alone.
 */
function detectHoldDominance(nonTerminal, now, firstSeenIn, faults) {
  const byReason = new Map();
  for (const job of nonTerminal) {
    const reason = holdReasonOf(job);
    if (!reason) continue;
    byReason.set(reason, (byReason.get(reason) || 0) + 1);
  }
  const nonTerminalCount = nonTerminal.length;
  const nextFirstSeen = {};
  for (const [reason, held] of byReason) {
    if (held < DOMINANCE_MIN_JOBS) continue;
    if (nonTerminalCount === 0) continue;
    const share = held / nonTerminalCount;
    if (share < DOMINANCE_SHARE) continue;
    const sig = `hold_dominance:${reason}`;
    const seen = Number.isFinite(firstSeenIn[sig]) ? firstSeenIn[sig] : now;
    nextFirstSeen[sig] = seen;
    const sustainedMs = now - seen;
    // Not yet sustained: the clock is stamped, no fault yet. `next` keeps it, so the NEXT tick counts.
    if (sustainedMs < DOMINANCE_SUSTAIN_MS) continue;
    faults.push({
      fault: 'hold_dominance',
      signature: sig,
      subject: reason,
      class: 'queue_rule',
      evidence: {
        reason, held, nonTerminal: nonTerminalCount, share: Number(share.toFixed(4)),
        since: new Date(seen).toISOString(), sustainedMs,
      },
    });
  }
  return nextFirstSeen;
}

/**
 * F2 `starts_burned_held`: a `starts_capped` row for a job that has NO transition row with a finite
 * `gateSeconds > 0` — i.e. the retry budget was burned without a gate ever running for it. Transition
 * rows carry no `tip` (metric schema), so the gate evidence is keyed by `${jobId}` when a row has
 * no tip and by `${jobId}@${tip}` when it does; either key suppresses the fault. Rows older than 7 days
 * are not news. One fault per job.
 */
function detectStartsBurnedHeld(snapshot, now, faults) {
  const gated = snapshot.gatedTips instanceof Set
    ? snapshot.gatedTips
    : new Set(Array.isArray(snapshot.gatedTips) ? snapshot.gatedTips : []);
  const rows = Array.isArray(snapshot.startsCapped) ? snapshot.startsCapped : [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row.jobId !== 'string' || !row.jobId) continue;
    if (!Number.isFinite(row.at) || now - row.at > STARTS_CAPPED_WINDOW_MS) continue;
    const keys = [row.jobId];
    if (typeof row.tip === 'string' && row.tip) keys.unshift(`${row.jobId}@${row.tip}`);
    if (keys.some((key) => gated.has(key))) continue;
    const sig = `starts_burned_held:${row.jobId}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    faults.push({
      fault: 'starts_burned_held',
      signature: sig,
      subject: row.jobId,
      class: 'queue_rule',
      evidence: {
        jobId: row.jobId, tip: row.tip == null ? null : row.tip,
        starts: Number.isFinite(row.starts) ? row.starts : null,
        max: Number.isFinite(row.max) ? row.max : null,
        at: new Date(row.at).toISOString(),
      },
    });
  }
}

/**
 * F3 `no_landing`: nothing has landed for `≥ 3 h` AND a runnable job existed at EVERY tick in that
 * window (`prev.runnableSince` is stamped when a runnable job first appears and cleared when none is —
 * a queue that went idle is not a stall). The subject is the landing TARGET.
 *
 * `attributedTo`: when an F1 fault fires in the SAME result, F3's evidence carries that
 * signature, so the act half can send ONE notice for what is really one incident rather than two.
 */
function detectNoLanding(snapshot, nonTerminal, now, runnableSinceIn, faults, target) {
  const runnable = nonTerminal.filter((job) => isRunnableJob(job, now));
  const runnableSince = runnable.length > 0 ? (runnableSinceIn == null ? now : runnableSinceIn) : null;
  const lastLandedAt = Number.isFinite(snapshot.lastLandedAt) ? snapshot.lastLandedAt : null;
  if (lastLandedAt == null || runnableSince == null) return runnableSince;
  const sinceLandedMs = now - lastLandedAt;
  const runnableMs = now - runnableSince;
  if (sinceLandedMs < NO_LANDING_MS || runnableMs < NO_LANDING_MS) return runnableSince;
  const evidence = {
    target: target == null ? null : String(target),
    lastLandedAt: new Date(lastLandedAt).toISOString(), sinceLandedMs,
    runnableSince: new Date(runnableSince).toISOString(), runnableMs, runnable: runnable.length,
  };
  const f1 = faults.find((fault) => fault.fault === 'hold_dominance');
  if (f1) evidence.attributedTo = f1.signature;
  faults.push({
    fault: 'no_landing',
    signature: `no_landing:${target == null ? '' : target}`,
    subject: target == null ? null : target,
    class: 'queue',
    evidence,
  });
  return runnableSince;
}

/**
 * F6 `wrong_cause`: a NON-TERMINAL job whose `hold.escalated` exists and either names a DIFFERENT hold
 * than the job carries now, or is the wordless `target_gone` mark while the job has a hold. This is
 * an INVARIANT; the detector is its regression alarm. One fault per job.
 */
function detectWrongCause(snapshot, jobById, faults) {
  const escalations = Array.isArray(snapshot.escalations) ? snapshot.escalations : [];
  const seen = new Set();
  for (const entry of escalations) {
    if (!entry || typeof entry.jobId !== 'string' || !entry.jobId) continue;
    const job = jobById.get(entry.jobId);
    if (!job || isTerminalState(job.state)) continue;
    if (!job.hold || typeof job.hold !== 'object') continue; // F6 is about a job that HAS a hold
    const jobHoldReason = entry.jobHoldReason == null ? null : String(entry.jobHoldReason);
    const recordReason = entry.holdReason == null ? null : String(entry.holdReason);
    const mismatch = recordReason != null && jobHoldReason != null && recordReason !== jobHoldReason;
    const missing = entry.why === 'target_gone' && (recordReason == null || recordReason === '');
    if (!mismatch && !missing) continue;
    const sig = `wrong_cause:${entry.jobId}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    faults.push({
      fault: 'wrong_cause',
      signature: sig,
      subject: entry.jobId,
      class: 'queue_rule',
      evidence: {
        jobId: entry.jobId, why: entry.why == null ? null : String(entry.why),
        holdReason: recordReason, jobHoldReason, ...(entry.at ? { at: entry.at } : {}),
      },
    });
  }
}

/** The median of the last `V_LAG_VERIFY_SAMPLE` measured verify durations, in ms; `null` when none. */
function medianVerifyMs(verifySeconds) {
  const seconds = (Array.isArray(verifySeconds) ? verifySeconds : [])
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0)
    .slice(-V_LAG_VERIFY_SAMPLE)
    .sort((a, b) => a - b);
  if (!seconds.length) return null;
  const mid = Math.floor(seconds.length / 2);
  const median = seconds.length % 2 ? seconds[mid] : (seconds[mid - 1] + seconds[mid]) / 2;
  return median * 1000;
}

/**
 * F4 `v_lag`: the validated fence V is behind the target AND the OLDEST first-parent commit in
 * `V..target` is at least `max(2 h, 4 × median(last 10 verify.seconds))` old AND no live verifier claim
 * exists. `prev`/`next` carry no clock here — the fault is a pure function of the snapshot and `now`.
 */
function detectVLag(snapshot, now, faults, target) {
  const vLag = snapshot.vLag && typeof snapshot.vLag === 'object' ? snapshot.vLag : null;
  if (!vLag || vLag.liveVerifierClaim) return;
  const oldest = vLag.oldestUnverifiedAt;
  if (!Number.isFinite(oldest)) return;
  const medianMs = medianVerifyMs(vLag.verifySeconds);
  const boundMs = Math.max(V_LAG_MIN_MS, V_LAG_VERIFY_MULTIPLE * (medianMs == null ? 0 : medianMs));
  const ageMs = now - oldest;
  if (!Number.isFinite(ageMs) || ageMs < boundMs) return;
  faults.push({
    fault: 'v_lag',
    signature: `v_lag:${target == null ? '' : target}`,
    subject: target == null ? null : target,
    class: 'queue',
    evidence: {
      target: target == null ? null : String(target),
      validated: vLag.validated == null ? null : String(vLag.validated),
      oldestUnverifiedAt: new Date(oldest).toISOString(), ageMs, boundMs,
      medianVerifyMs: medianMs, samples: Array.isArray(vLag.verifySeconds) ? vLag.verifySeconds.length : 0,
    },
  });
}

/**
 * F5 `phase_wallclock`: a RENDER phase finished RED at ≥ 98 % of its configured wall-clock limit on 2 of
 * the last 5 verifier runs. `snapshot.phaseRuns` is a flat list of `{runId, phase, rc, elapsedMs}` facts
 * (newest last), one per (run, render phase) verdict row `readSnapshot` found; `snapshot.renderLimit` is
 * `{ms, file, line}` (or null). One fault per phase that breaches, carrying the limit's `file:line`.
 */
function detectPhaseWallclock(snapshot, faults) {
  const limit = snapshot.renderLimit;
  if (!limit || !Number.isFinite(limit.ms) || limit.ms <= 0) return;
  const rows = (Array.isArray(snapshot.phaseRuns) ? snapshot.phaseRuns : []).filter((row) => row && typeof row === 'object');
  if (!rows.length) return;
  // The last PHASE_WALLCLOCK_RUNS distinct runs (newest last); a row with no runId is its own run.
  const runOrder = [];
  for (const row of rows) {
    const id = row.runId == null ? '' : String(row.runId);
    if (id && !runOrder.includes(id)) runOrder.push(id);
  }
  const window = new Set(runOrder.slice(-PHASE_WALLCLOCK_RUNS));
  const thresholdMs = PHASE_WALLCLOCK_RATIO * limit.ms;
  const byPhase = new Map();
  for (const row of rows) {
    // A run outside the last-5 window does not count. A row with no runId is always in-window (its own run).
    if (row.runId != null && !window.has(String(row.runId))) continue;
    if (!Number.isFinite(row.rc) || row.rc === 0) continue;
    if (!Number.isFinite(row.elapsedMs) || row.elapsedMs < thresholdMs) continue;
    const phase = row.phase == null || row.phase === '' ? RENDER_PHASE_PREFIX : String(row.phase);
    if (!byPhase.has(phase)) byPhase.set(phase, []);
    byPhase.get(phase).push(row);
  }
  const limitLabel = `${limit.file}:${limit.line}`;
  for (const [phase, red] of byPhase) {
    if (red.length < PHASE_WALLCLOCK_MIN_RED) continue;
    faults.push({
      fault: 'phase_wallclock',
      signature: `phase_wallclock:${phase}`,
      subject: phase,
      class: 'queue_rule',
      evidence: {
        phase, runs: Math.max(runOrder.length, rows.length), redRuns: red.length,
        limitMs: limit.ms, limitFile: String(limit.file), limitLine: limit.line, limit: limitLabel,
        thresholdMs: Math.round(thresholdMs),
        elapsedMs: red.map((row) => row.elapsedMs),
        runIds: red.map((row) => (row.runId == null ? null : String(row.runId))),
      },
    });
  }
}

/**
 * F7 `unjudged_requeue_loop`: a NON-TERMINAL job with ≥ `UNJUDGED_REQUEUE_MIN` refund-requeue
 * transitions (`snapshot.transitions`) and NO admission row among them — the member was never
 * JUDGED, only bounced. A ROW with no `reason` (a take's `to:'in_progress'`, a submit verdict) does
 * NOT break the run: the refund hands the start back, so the loop can repeat without any judgement
 * (takes interleave with its requeues). A row carrying a DIFFERENT reason — a judged
 * transition — or an `event:'admission'` row resets the run. One fault per job; REPORT ONLY.
 */
function detectUnjudgedRequeueLoop(snapshot, jobById, faults) {
  const rows = Array.isArray(snapshot.transitions) ? snapshot.transitions : [];
  if (!rows.length) return;
  const refundReasons = new Set(REFUND_REQUEUE_REASONS);
  const byJob = new Map();
  for (const row of rows) {
    if (!row || typeof row.jobId !== 'string' || !row.jobId) continue;
    if (!byJob.has(row.jobId)) byJob.set(row.jobId, []);
    byJob.get(row.jobId).push(row);
  }
  for (const [jobId, list] of byJob) {
    const job = jobById.get(jobId);
    if (!job || isTerminalState(job.state)) continue;
    list.sort((a, b) => transitionAt(a) - transitionAt(b));
    let run = 0;
    for (const row of list) {
      if (row.event === 'admission') { run = 0; continue; } // judged: the loop is broken
      const reason = row.reason == null || row.reason === '' ? null : String(row.reason);
      if (reason == null) continue; // a start/submit row is not a judgement — the refund loop survives it
      if (!refundReasons.has(reason)) { run = 0; continue; } // any other reason is a judgement
      run += 1;
      if (run >= UNJUDGED_REQUEUE_MIN) break;
    }
    if (run < UNJUDGED_REQUEUE_MIN) continue;
    faults.push({
      fault: 'unjudged_requeue_loop',
      signature: `unjudged_requeue_loop:${jobId}`,
      subject: jobId,
      class: 'queue_rule',
      evidence: { jobId, requeues: run },
    });
  }
}

/** A transition row's clock in ms, or 0 when it carries none (the sort then leaves its input order). */
function transitionAt(row) {
  return Number.isFinite(row && row.at) ? row.at : 0;
}

/**
 * The whole detector in one pure call.
 *
 * @param {{jobs?: object[], order?: string[], target?: string|null, lastLandedAt?: number|null,
 *          startsCapped?: Array<{jobId:string, tip?:string|null, at:number, starts?:number, max?:number}>,
 *          gatedTips?: Set<string>|string[],
 *          transitions?: Array<{jobId:string, event?:string|null, to?:string|null, reason?:string|null, at:number|null}>,
 *          vLag?: {oldestUnverifiedAt:number|null, verifySeconds:number[], liveVerifierClaim:boolean, validated?:string|null},
 *          phaseRuns?: Array<{runId?:string, phase:string|null, rc:number|null, elapsedMs:number|null}>,
 *          renderLimit?: {ms:number, file:string, line:number}|null,
 *          escalations?: Array<{jobId:string, why:string, holdReason:string|null, jobHoldReason:string|null, at?:string}>}} snapshot
 * @param {number} now  the tick's clock (ms epoch)
 * @param {{firstSeen?: Record<string, number>, runnableSince?: number|null}|null} prev  the detector clock
 * @returns {{faults: object[], next: {firstSeen: Record<string, number>, runnableSince: number|null}}}
 */
function detectQueueFaults(snapshot = {}, now = 0, prev = null) {
  const at = Number.isFinite(now) ? now : 0;
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const previous = prev && typeof prev === 'object' ? prev : {};
  const firstSeenIn = previous.firstSeen && typeof previous.firstSeen === 'object' ? previous.firstSeen : {};
  const runnableSinceIn = Number.isFinite(previous.runnableSince) ? previous.runnableSince : null;
  const jobs = Array.isArray(snap.jobs) ? snap.jobs.filter(Boolean) : [];
  const nonTerminal = jobs.filter((job) => !isTerminalState(job.state));
  const jobById = new Map();
  for (const job of jobs) if (typeof job.id === 'string') jobById.set(job.id, job);
  const faults = [];
  const firstSeen = detectHoldDominance(nonTerminal, at, firstSeenIn, faults);
  detectStartsBurnedHeld(snap, at, faults);
  const runnableSince = detectNoLanding(snap, nonTerminal, at, runnableSinceIn, faults, snap.target);
  detectWrongCause(snap, jobById, faults);
  detectVLag(snap, at, faults, snap.target);
  detectPhaseWallclock(snap, faults);
  detectUnjudgedRequeueLoop(snap, jobById, faults);
  return { faults, next: { firstSeen, runnableSince } };
}

// ── the I/O half: the snapshot and the tick's own state file ───────────────────────────────────────

/** The UTC `YYYY-MM-DD` a metrics FILE is named for, `daysBack` days before `now`. */
function utcDate(now, daysBack) {
  return new Date(now - daysBack * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Parse one metrics file into rows; an unreadable file or a bad line is skipped, never thrown.
 *  ASYNC: `fs.promises.readFile`, so a 1-1.4 MB metrics file never blocks CTM's
 *  main thread. */
async function readMetricRows(file) {
  let raw;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (error) {
    /* expected: a missing metrics file is "no rows", never an error — the store is append-only and a
       day with no landing simply has no file */
    return [];
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      rows.push(JSON.parse(text));
    } catch (error) {
      /* expected: a torn last line (a crash mid-append) is one unreadable row, not a lost file */
    }
  }
  return rows;
}

/**
 * Read the landing root into the detector's snapshot shape. ASYNC and NEVER rejects: an unreadable
 * root (or a torn state file) yields the empty snapshot, which is indistinguishable from a quiet queue,
 * and that is the safe answer for an observer.
 */
async function readSnapshot(root, { now = Date.now(), target = null, workdir = '', gitRun = null } = {}) {
  const at = Number.isFinite(now) ? now : Date.now();
  const empty = {
    jobs: [], order: [], target, lastLandedAt: null, startsCapped: [], gatedTips: new Set(), escalations: [],
    transitions: [], vLag: emptyVLag(), phaseRuns: [], renderLimit: null,
  };
  if (!root || typeof root !== 'string') return empty;
  const queue = require('./queue');
  let jobs;
  let order;
  try {
    jobs = queue.listJobs(root);
    order = queue.readQueue(root).order;
  } catch (error) {
    /* REPORT: a landing root that cannot be read is an empty snapshot — the detector must not crash the
       timer, and the next tick asks again */
    console.warn(`[queue-self-check] snapshot read failed for ${root}: ${(error && error.message) || error}`);
    return empty;
  }
  let lastLandedAt = null;
  for (const job of jobs) {
    if (!job || job.state !== 'landed') continue;
    const landed = job.timestamps && Number.isFinite(job.timestamps.landed) ? job.timestamps.landed : null;
    if (landed != null && (lastLandedAt == null || landed > lastLandedAt)) lastLandedAt = landed;
  }
  const startsCapped = [];
  const gatedTips = new Set();
  // F4/F5 reads ride the SAME metrics pass: the verify durations (F4) and the recent verifier run
  // identities (F5) come off the same rows this loop already parses, so no second 1-1.4 MB read.
  const verifySeconds = [];
  const verifyRuns = [];
  // F7's input rides the SAME metrics pass: the contract-1 transition rows and the contract-2
  // `admission` rows for each job, in file order (files newest-first, rows append-only within a file —
  // the detector sorts them by `at`, so no second read and no ordering assumption here).
  const transitions = [];
  for (let daysBack = 0; daysBack <= METRICS_WINDOW_DAYS; daysBack += 1) {
    const file = path.join(root, 'metrics', `${utcDate(at, daysBack)}.jsonl`);
    for (const row of await readMetricRows(file)) {
      if (!row || typeof row !== 'object') continue;
      if (row.event === 'starts_capped' && typeof row.jobId === 'string') {
        const eventAt = Date.parse(row.at);
        startsCapped.push({
          jobId: row.jobId, tip: row.tip == null ? null : row.tip,
          at: Number.isFinite(eventAt) ? eventAt : at,
          starts: row.starts, max: row.max,
        });
      }
      if (Number.isFinite(row.gateSeconds) && row.gateSeconds > 0 && typeof row.jobId === 'string') {
        gatedTips.add(row.jobId);
        if (typeof row.tip === 'string' && row.tip) gatedTips.add(`${row.jobId}@${row.tip}`);
      }
      if (row.event === 'verify' && typeof row.tip === 'string') {
        if (Number.isFinite(row.seconds)) verifySeconds.push(row.seconds);
        verifyRuns.push({
          runId: `verify-${row.target == null ? (target == null ? '' : target) : row.target}-${row.tip.slice(0, 12)}`,
          at: Date.parse(row.at),
        });
      }
      // F7: a contract-1 state transition (`to` present) or a contract-2 `admission` row.
      if (typeof row.jobId === 'string' && row.jobId && (row.event === 'admission' || row.to != null)) {
        const rowAt = Date.parse(row.at);
        transitions.push({
          jobId: row.jobId,
          event: row.event == null ? null : String(row.event),
          to: row.to == null ? null : String(row.to),
          reason: row.reason == null ? null : String(row.reason),
          at: Number.isFinite(rowAt) ? rowAt : null,
        });
      }
    }
  }
  const escalations = [];
  for (const job of jobs) {
    if (!job || !job.hold || typeof job.hold !== 'object') continue;
    const escalated = job.hold.escalated;
    if (!escalated || typeof escalated !== 'object') continue;
    escalations.push({
      jobId: job.id,
      why: escalated.why == null ? null : String(escalated.why),
      holdReason: escalated.holdReason == null ? null : String(escalated.holdReason),
      jobHoldReason: holdReasonOf(job),
      at: escalated.at == null ? null : String(escalated.at),
    });
  }
  const vLag = readVLag(root, { target, workdir, gitRun, verifySeconds });
  const phaseRuns = await readPhaseRuns(root, { verifyRuns });
  const renderLimit = await readRenderLimit();
  return { jobs, order, target, lastLandedAt, startsCapped, gatedTips, escalations, transitions, vLag, phaseRuns, renderLimit };
}

// ── F4's I/O: V's sha, the verify durations and the live claim ─────────────────────────────────────

/** The empty F4 input — the shape `vLag` always has, so a caller can read it unconditionally. */
function emptyVLag() {
  return { oldestUnverifiedAt: null, verifySeconds: [], liveVerifierClaim: false, validated: null };
}

/** The live FOREIGN verifier claim (`verifierClaim.foreignLive`), or `false`. A read that throws is
 *  "no claim" — the same posture `fenceRecoveryTick` takes (a claim we cannot read is not evidence of a
 *  live run), so F4 degrades toward alarming rather than toward a silent no-op. */
function readLiveVerifierClaim(root) {
  try {
    return Boolean(verifierClaim.foreignLive(root));
  } catch (error) {
    /* REPORT: an unreadable claim file is "not live" — the fence read and the notice below stand */
    console.warn(`[queue-self-check] verifier-claim read failed: ${(error && error.message) || error}`);
    return false;
  }
}

/**
 * F4's input: V's sha (`readFenceState(root).validated` — the same observation `fenceStaleness` reads),
 * the last 10 verify durations, and the live claim. The one git call is `git log --first-parent
 * --format=%H %ct V..<target>` through the INJECTED runner (default `./git#runGitRaw`), read oldest-of-range
 * from its last line. A read that fails is `oldestUnverifiedAt: null` (no fault), never a throw.
 */
function readVLag(root, { target = null, workdir = '', gitRun = null, verifySeconds = [] } = {}) {
  const base = {
    ...emptyVLag(),
    verifySeconds: (Array.isArray(verifySeconds) ? verifySeconds : []).slice(-V_LAG_VERIFY_SAMPLE),
    liveVerifierClaim: readLiveVerifierClaim(root),
  };
  const observation = readFenceState(root);
  const validated = observation && typeof observation.validated === 'string' ? observation.validated : null;
  if (!validated) return base;
  base.validated = validated;
  if (!workdir || !target) return base;
  const run = typeof gitRun === 'function' ? gitRun : require('./git').runGitRaw;
  try {
    const res = run(workdir, ['log', '--first-parent', '--format=%H %ct', `${validated}..${train.targetRef(target)}`]);
    if (!res || res.status !== 0) return base;
    const lines = String(res.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
    if (!lines.length) return base;
    // `git log` is newest-first, so the OLDEST commit in the range is the LAST line.
    const ct = Number(lines[lines.length - 1].split(/\s+/)[1]);
    if (Number.isFinite(ct)) base.oldestUnverifiedAt = ct * 1000;
  } catch (error) {
    /* REPORT: a git read that fails is "no lag measured" — the next tick asks again, and F4 never throws
       into the timer (the one deliberate exception is a short sync git call, the same shape the fence uses) */
    console.warn(`[queue-self-check] v_lag git read failed: ${(error && error.message) || error}`);
  }
  return base;
}

// ── F5's I/O: the render phase's rc and elapsed wall time, per recent verifier run ─────────────────

/** The last `maxBytes` of `file` as utf8, or `null` when it cannot be read. ASYNC + POSITIONAL: a gate
 *  log is ~30 MB and only its tail (the run's summary block) is needed. */
async function readLogTail(file, maxBytes = PHASE_LOG_TAIL_BYTES) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    /* expected: a run whose log was rotated/removed — that run contributes no phase facts */
    return null;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (error) {
    /* REPORT: a read that fails is a run with no phase facts, never a lost tick */
    console.warn(`[queue-self-check] phase-log read failed for ${file}: ${(error && error.message) || error}`);
    return null;
  } finally {
    await handle.close();
  }
}

/** The gate's per-phase verdict row, in BOTH its forms: `[test-gate] PASS  <phase> (<n>s wall, …)` and
 *  `[test-gate] FAIL  <phase> (exit <n>, <n>s wall, …)`. The run's `--- summary ---` reprints every row. */
const RENDER_VERDICT_ROW = /^\[test-gate\] (PASS|FAIL)\s+([\w-]+)\s+\((?:exit (\d+),\s*)?(\d+)s wall/;

/** The LAST verdict row per RENDER phase (`ctm-render*`) in `text` — `{phase, rc, elapsedMs}`. Pure, so a
 *  case pins the exact recorded line it parsed. */
function parseRenderPhaseRows(text) {
  const byPhase = new Map();
  for (const line of String(text == null ? '' : text).split('\n')) {
    const match = RENDER_VERDICT_ROW.exec(line.trim());
    if (!match) continue;
    const phase = match[2];
    if (!phase.startsWith(RENDER_PHASE_PREFIX)) continue;
    const rc = match[1] === 'PASS' ? 0 : Number(match[3]);
    const elapsedMs = Number(match[4]) * 1000;
    if (!Number.isFinite(elapsedMs)) continue;
    byPhase.set(phase, { phase, rc: Number.isFinite(rc) ? rc : 1, elapsedMs });
  }
  return [...byPhase.values()];
}

/** F5's input: for each of the last `PHASE_WALLCLOCK_RUNS` verifier runs, the render phase verdicts read
 *  from that run's log tail. A run with no render row (a commit-lane run that deferred render to the
 *  nightly) yields `{phase:null, rc:null, elapsedMs:null}`, so it counts toward the denominator but never
 *  toward the reds. */
async function readPhaseRuns(root, { verifyRuns = [] } = {}) {
  const runs = (Array.isArray(verifyRuns) ? verifyRuns : []).filter((run) => run && typeof run.runId === 'string' && run.runId);
  runs.sort((a, b) => (Number.isFinite(a.at) ? a.at : 0) - (Number.isFinite(b.at) ? b.at : 0));
  const out = [];
  for (const run of runs.slice(-PHASE_WALLCLOCK_RUNS)) {
    const text = await readLogTail(path.join(root, 'logs', `${run.runId}.log`));
    const facts = parseRenderPhaseRows(text);
    if (!facts.length) { out.push({ runId: run.runId, phase: null, rc: null, elapsedMs: null }); continue; }
    for (const fact of facts) out.push({ runId: run.runId, ...fact });
  }
  return out;
}

/** Parse the numeric RHS of a `const NAME = <expr>;` line. Only digits, `*`, `+`, `(`, `)` and spaces are
 *  accepted, so a value that is anything but arithmetic reads as `null` rather than being evaluated. */
function parseNumericExpression(expr) {
  const text = String(expr == null ? '' : expr).trim();
  if (!/^[\d*+()\s]+$/.test(text)) return null;
  // A tiny recursive-descent reader (sum of products of integers or parenthesised groups): no code is
  // ever evaluated, which the create-memda runtime closure requires.
  const tokens = text.match(/\d+|[*+()]/g) || [];
  let at = 0;
  const factor = () => {
    const token = tokens[at++];
    if (token === '(') { const inner = sum(); return tokens[at++] === ')' ? inner : NaN; }
    return /^\d+$/.test(token || '') ? Number(token) : NaN;
  };
  const product = () => { let value = factor(); while (tokens[at] === '*') { at += 1; value *= factor(); } return value; };
  const sum = () => { let value = product(); while (tokens[at] === '+') { at += 1; value += product(); } return value; };
  const value = sum();
  return at === tokens.length && Number.isFinite(value) && value > 0 ? value : null;
}

/** F5's limit: `DEFAULT_GLOBAL_TIMEOUT_MS` from `render-suite-budget.js`, read AT RUNTIME (the constant
 *  is not exported) and returned with its own `{ms, file, line}` so the evidence can never drift. */
async function readRenderLimit() {
  const file = RENDER_LIMIT_MODULE;
  // Resolved from this project's own directory, not the repo root: the export moves the project one
  // level down (packages/ctm), so a root-relative join would name a path that does not exist there.
  const abs = path.resolve(__dirname, '..', '..', 'tests', 'rendering', 'render-suite-budget.js');
  let text;
  try {
    text = await fs.promises.readFile(abs, 'utf8');
  } catch (error) {
    /* REPORT: an unreadable budget file is "no limit known" — F5 does not fire, and the next tick asks
       again (the file lives in the running checkout, so this is a packaging failure, not a queue state) */
    console.warn(`[queue-self-check] render limit unreadable (${file}): ${(error && error.message) || error}`);
    return null;
  }
  const pattern = new RegExp(`\\b${RENDER_LIMIT_SYMBOL}\\s*=\\s*([^;]+);`);
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index]);
    if (!match) continue;
    const ms = parseNumericExpression(match[1]);
    if (ms == null) return null;
    return { ms, file, line: index + 1 };
  }
  return null;
}

/** The tick's state file path under a landing root — the ONE writer is `createQueueSelfCheckTick`, and
 *  the one reader is `lib/landing/fence-status.js#selfCheckLine` (which pins this name in its own test,
 *  because it must stay a leaf module and cannot import this one). */
function selfCheckStatePath(root) {
  return path.join(root, SELF_CHECK_STATE_FILE);
}

module.exports = {
  detectQueueFaults,
  readSnapshot,
  readVLag,
  readPhaseRuns,
  readRenderLimit,
  parseRenderPhaseRows,
  readLiveVerifierClaim,
  emptyVLag,
  selfCheckStatePath,
  emptyDetectorState,
  holdReasonOf,
  medianVerifyMs,
  SELF_CHECK_STATE_FILE,
  QUEUE_FAULT_EVENT,
  DOMINANCE_MIN_JOBS,
  DOMINANCE_SHARE,
  DOMINANCE_SUSTAIN_MS,
  NO_LANDING_MS,
  CLEAR_TICKS,
  STARTS_CAPPED_WINDOW_MS,
  METRICS_WINDOW_DAYS,
  V_LAG_MIN_MS,
  V_LAG_VERIFY_MULTIPLE,
  V_LAG_VERIFY_SAMPLE,
  PHASE_WALLCLOCK_RATIO,
  PHASE_WALLCLOCK_MIN_RED,
  PHASE_WALLCLOCK_RUNS,
  RENDER_PHASE_PREFIX,
  RENDER_LIMIT_MODULE,
};
