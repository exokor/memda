'use strict';

// (per-model execution profiles) + the progress guard decides
// "stop this worker" OFF the status-read path. It subscribes to the stream observer's events and
// a coarse timer, so stops fire on their own even when nobody polls.
//
// What stops a worker: REPETITION (OpenHands stuck-detector parity) -- the same action with the
// same observation REPEATED_ACTION_LIMIT times in a row (worker_repeated_action), or the same
// action erroring REPEATED_ERROR_LIMIT times in a row (worker_repeated_error) -- and the deadline.
// The observation is part of the key, so a poll whose output changes is never a repeat.
// "No verified write" is NOT a stop: reading and orienting is legitimate work. After
// noProgressTerminalTurns write-less turns (and, when Bash ran, an unchanged workspace snapshot)
// the guard only records an advisory.

const fs = require('node:fs/promises');
const path = require('node:path');
const { WorkerStreamObserver } = require('../worker-turn-counter');
const { captureWorkerProgress } = require('./worker-progress');
const { notifyWorkerAdvisory } = require('./worker-observability');
const { killSessionProcess } = require('../session-class');
const { isProxiedRecipe } = require('./worker-budget-setup');
const { LEASE_CEILING, ABSOLUTE_LIFETIME_MS } = require('../model-proxy/request-budget');
const { createWorkerClock } = require('../model-proxy/worker-clock');

const REPEATED_ACTION_LIMIT = 4; // same action + same observation; a source constant, not a profile field
const REPEATED_ERROR_LIMIT = 3; // same action erroring; a source constant, not a profile field
const DEFAULT_NO_PROGRESS_TURNS = 40;
const DEFAULT_DEADLINE_MS = 1800000;
const TICK_MS = 60000;
const BUDGET_TICK_MS = 15000; // proxied workers: how often the proxy's stop record is polled
const BUDGET_READ_WARN_EVERY = 10;
const RENEW_AT = 0.75; // a lease is renewed once any budget dimension reaches this share of its effective limit
const RECHECK_TURNS = 5; // unknown workspace evidence is re-verified only after this many further turns

/**
 * Forward one observer `denied` event to the attention sink (`deps.workerAttention`
 * in production). Never throws into the observer: a sink that is absent, throws synchronously, or
 * rejects asynchronously is REPORTED here and costs only the wake, never the denial record the
 * observer has already written.
 * @param {{note?: Function}|null|undefined} attention the worker-attention sink
 * @param {object} session the worker session
 * @param {number} generation the guard's generation
 * @param {{tool?: string, path?: string|null}} event the observer's denied event
 */
function notifyDenied(attention, session, generation, event) {
  if (!attention || typeof attention.note !== 'function') return;
  try {
    const result = attention.note(session && session.id, {
      generation, kind: 'permission_denied', tool: event.tool || null, path: event.path || null,
    });
    // note() never rejects by contract; this is the belt to its braces (an injected double may).
    if (result && typeof result.catch === 'function') {
      result.catch((error) => console.error('[worker-progress-guard] attention note rejected:', (error && error.message) || error));
    }
  } catch (error) {
    console.error('[worker-progress-guard] attention note failed:', (error && error.message) || error);
  }
}

/**
 * Forward the observer's `turn_end_waiting` event to the same attention sink
 * the denial path uses (`deps.workerAttention` in production). The generation start time is handed
 * through as `generation_started_at_ms` so the sink can compare the report's mtime against it
 *. Same contract as notifyDenied: never throws into the observer, never rejects unhandled.
 * @param {{note?: Function}|null|undefined} attention the worker-attention sink
 * @param {object} session the worker session
 * @param {number} generation the guard's generation
 * @param {number} generationStartedAtMs the epoch ms the guard's start() recorded for this generation
 */
function notifyReportWaiting(attention, session, generation, generationStartedAtMs) {
  if (!attention || typeof attention.note !== 'function') return;
  try {
    const result = attention.note(session && session.id, {
      generation, kind: 'report_waiting', generation_started_at_ms: generationStartedAtMs,
    });
    if (result && typeof result.catch === 'function') {
      result.catch((error) => console.error('[worker-progress-guard] report_waiting note rejected:', (error && error.message) || error));
    }
  } catch (error) {
    console.error('[worker-progress-guard] report_waiting note failed:', (error && error.message) || error);
  }
}

/**
 * The default report-size reader a review worker's renewal evidence needs.
 * `reportPath` absent is 0 (a guard with no report to watch can never show report growth); ENOENT is
 * also 0, so a report CREATED after the guard started counts as growth from an empty file. Any other
 * failure is unknown evidence: the last successful measurement is returned and REPORTED on stderr --
 * never a silent catch that would read a broken stat as "no growth from zero". Async only (main-thread-lint).
 * @param {string|undefined|null} reportPath
 * @returns {() => Promise<number>}
 */
function makeReportBytesReader(reportPath) {
  let lastKnown = 0;
  return async () => {
    if (typeof reportPath !== 'string' || !reportPath) return lastKnown;
    try {
      const stats = await fs.stat(reportPath);
      lastKnown = Number.isSafeInteger(stats.size) && stats.size >= 0 ? stats.size : lastKnown;
      return lastKnown;
    } catch (error) {
      if (error && error.code === 'ENOENT') return 0;
      // REPORT: an unreadable report is unknown evidence, never proof of no growth; keep the last size.
      console.warn(`[worker-progress-guard] report size unreadable (${String(error && error.code || 'stat_failed').slice(0, 48)})`);
      return lastKnown;
    }
  };
}

function createProgressGuard({
  session, observer, recipe, now, clock, setTimer = setTimeout, clearTimer = clearTimeout, onStop, writeToolCalls,
  pendingShellCalls, bashCalls, verifyWorkspaceUnchanged, proxied = false, readBudget, onBudgetStop, budgetTickMs = BUDGET_TICK_MS,
  renewLease, captureFingerprint, onRenew, generation = 1, ownedPaths = [], onAdvisory, onDenied, onReportWaiting,
  profile: profileOption, reportPath, readReportBytes: readReportBytesOption,
} = {}) {
  const cfg = recipe && typeof recipe === 'object' ? recipe : {};
  // One clock per guard. `clock` is the deterministic test seam (an OS awake
  // reading); an explicit `now` keeps the previous semantics, where both readings are that one
  // function; production uses the OS awake clock, so an hour of host sleep costs no work time.
  const nowInjected = typeof now === 'function';
  const wallNow = nowInjected ? now : Date.now;
  let resolvedClock = null;
  function guardClock() {
    if (resolvedClock) return resolvedClock;
    if (clock && typeof clock.wallNow === 'function' && typeof clock.awakeNow === 'function') {
      resolvedClock = { basis: clock.basis === 'legacy_wall' ? 'legacy_wall' : 'awake', wallNow: () => clock.wallNow(), awakeNow: () => clock.awakeNow() };
    } else if (nowInjected) {
      resolvedClock = { basis: 'legacy_wall', wallNow, awakeNow: wallNow };
    } else {
      try {
        const production = createWorkerClock();
        resolvedClock = { basis: 'awake', wallNow: production.wallNow, awakeNow: production.awakeNow };
      } catch (error) {
        // Never a silent wall fallback: the readings fail and the guard stops by name.
        resolvedClock = { basis: 'awake', wallNow: () => { throw error; }, awakeNow: () => { throw error; } };
      }
    }
    return resolvedClock;
  }
  const profile = profileOption || cfg.workerProfile || session?._workerProfile || 'legacy';
  // The renewal evidence a REVIEW worker is judged on is report growth, so the guard
  // reads the report's byte size. An explicit `readReportBytes` (a test seam, or attachProgressGuard
  // binding its own report path) wins; otherwise the default reader is built from `reportPath`.
  const readReportBytes = typeof readReportBytesOption === 'function' ? readReportBytesOption : makeReportBytesReader(reportPath);
  const inert = profile === 'legacy' || !observer || typeof observer.onEvent !== 'function';
  const limit = Number.isSafeInteger(cfg.noProgressTerminalTurns) && cfg.noProgressTerminalTurns > 0
    ? cfg.noProgressTerminalTurns : DEFAULT_NO_PROGRESS_TURNS;
  const deadlineCandidate = cfg.executionProfile?.values?.deadlineMs ?? cfg.requestPolicy?.deadlineMs;
  const deadlineMs = Number.isFinite(deadlineCandidate) && deadlineCandidate > 0 ? deadlineCandidate : DEFAULT_DEADLINE_MS;
  const readWrites = typeof writeToolCalls === 'function'
    ? writeToolCalls
    : () => (observer && Number.isInteger(observer.writerActions) ? observer.writerActions : 0);

  const readPending = typeof pendingShellCalls === 'function'
    ? pendingShellCalls : () => (observer && observer.pendingShellCalls === null ? 1 : (observer && observer.pendingShellCalls) || 0);
  const readBash = typeof bashCalls === 'function' ? bashCalls : () => (observer && observer.bashCalls) || 0;

  let startedAt = 0;
  let activeStartedAt = 0; // the guard's own awake sample; `startedAt` stays the caller's epoch
  let wallStartedAt = 0;
  let lastAwakeSample = null; // the last VALID awake reading: a regression is measured against this, not only the mint sample
  let turnCount = 0;
  let nextVerifyAt = 0;
  let verifying = false;
  let unsubscribe = null;
  let timer = null;
  let started = false;
  let finished = false;
  let stopped = null;
  let noWriteTurns = 0;
  let lastWrites = 0;
  let run = null; // action+observation run: { key, name, count }
  let errorRun = null; // action+error run: { key, name, count }
  const advisories = [];
  let advisoryWoken = false;

  const inflightCaptures = new Set(); // AbortControllers of fingerprint captures still running

  function clearAll() {
    finished = true;
    for (const controller of inflightCaptures) controller.abort();
    inflightCaptures.clear();
    if (unsubscribe) { try { unsubscribe(); } finally { unsubscribe = null; } }
    if (timer != null) { clearTimer(timer); timer = null; }
  }

  function trip(code, evidence) {
    if (finished || stopped) return;
    stopped = code;
    clearAll();
    if (typeof onStop === 'function') onStop(code, evidence);
  }

  // A proxied worker's deadline and limits belong to the proxy: this guard has no clock for them, only a reader of the proxy's stop record.
  // The same read renews the lease: when a dimension is >= RENEW_AT used and the worker made progress since the last checkpoint, ask for the next lease.
  let budgetReading = false, budgetStopped = false, budgetReadFailures = 0, renewRefusalLogged = false;
  let checkpoint = { writes: 0, bash: 0, fingerprint: null, reportBytes: 0 };
  function snapshotFingerprint() {
    if (!proxied || typeof captureFingerprint !== 'function' || finished) return Promise.resolve(null);
    const controller = new AbortController();
    inflightCaptures.add(controller);
    const release = () => { inflightCaptures.delete(controller); };
    try {
      return Promise.resolve(captureFingerprint(controller.signal)).then(
        (fp) => { release(); return fp || null; },
        () => { release(); return null; /* expected: an unreadable workspace, or a capture aborted because the guard stopped, is unknown evidence */ },
      );
    } catch { release(); return Promise.resolve(null); /* expected: as above */ }
  }
  /** The snapshot's measured active elapsed time, or the previous wall arithmetic for a legacy snapshot. */
  function activeElapsedOf(snapshot) {
    const timing = snapshot.timing;
    if (timing && timing.basis === 'awake' && Number.isSafeInteger(timing.activeElapsedMs)) return timing.activeElapsedMs;
    return wallNow() - snapshot.startedAt;
  }
  function renewTrigger(snapshot) {
    const l = snapshot.limits || {}; // effective = base x lease (request-budget.js:126-131)
    // The TASK totals, the same
    // numbers admission compares (request-budget.js:351-352). A generation-only count
    // can never reach RENEW_AT in a resumed generation that carries prior counts.
    const taskRequests = Number.isSafeInteger(snapshot.taskRequests) ? snapshot.taskRequests : (snapshot.priorRequests || 0) + (snapshot.requestCount || 0);
    const taskOutput = (Number.isSafeInteger(snapshot.taskOutputTokens) ? snapshot.taskOutputTokens : (snapshot.priorOutputTokens || 0) + (snapshot.knownOutputTokens || 0)) + (snapshot.reservedOutputTokens || 0);
    const ratios = [
      ['requests', l.maxProviderRequests > 0 ? taskRequests / l.maxProviderRequests : 0],
      ['output', l.maxOutputTokensTotal > 0 ? taskOutput / l.maxOutputTokensTotal : 0],
      // A v4 snapshot states its measured ACTIVE elapsed time; only a legacy snapshot
      // (no timing, or a legacy_wall basis) falls back to the previous wall arithmetic.
      ['deadline', l.deadlineMs > 0 ? activeElapsedOf(snapshot) / l.deadlineMs : 0], // per generation, unchanged
    ];
    const best = ratios.reduce((acc, item) => (item[1] > acc[1] ? item : acc), ['requests', -Infinity]);
    return best[1] >= RENEW_AT ? best[0] : null;
  }
  async function maybeRenew(snapshot) {
    // A generation that has entered finalizing can never renew -- the
    // proxy refuses it by design -- so this guard must return BEFORE it captures an owned-path
    // fingerprint or calls renewLease. Without this, every budget tick would re-attempt a renewal
    // the proxy has already refused (and pay for a fingerprint capture) for as long as the admitted
    // final response streams. pollBudget keeps polling for a true hard stop: only a `stop` on the
    // snapshot ends the worker, and phase 'finalizing' is never a stop by itself.
    if (snapshot.phase === 'finalizing') return;
    if (typeof renewLease !== 'function' || !Number.isInteger(snapshot.lease) || !Number.isInteger(snapshot.leaseCeiling) || snapshot.lease >= snapshot.leaseCeiling) return;
    const trigger = renewTrigger(snapshot);
    if (!trigger) return;
    const writes = readWrites(), bash = readBash();
    let progressed = false;
    let fingerprint = null;
    let evidence = 'writer_actions';
    let reportBytes = checkpoint.reportBytes;
    if (profile === 'review') {
      // A review worker writes no code, so a writer-action count is never its
      // evidence -- renewal means the REPORT grew. Neither the writer-action branch nor the
      // owned-path fingerprint branch is consulted for review.
      reportBytes = await readReportBytes();
      progressed = reportBytes > checkpoint.reportBytes;
      evidence = 'report_growth';
    } else {
      // Only the worker's own evidence renews: its writer calls, or a fingerprint restricted to the files its brief owns.
      // The whole-workspace fingerprint (shared with the lead's other workers) is never a renewal input.
      progressed = writes > checkpoint.writes;
      if (!progressed && ownedPaths.length > 0 && bash > checkpoint.bash && checkpoint.fingerprint) {
        fingerprint = await snapshotFingerprint();
        progressed = !!fingerprint && fingerprint !== checkpoint.fingerprint;
        if (progressed) evidence = 'owned_fingerprint';
      }
    }
    if (!progressed) return;
    const lease = snapshot.lease + 1;
    const result = await renewLease({ generation, lease });
    if (result && result.accepted) {
      checkpoint = profile === 'review'
        ? { writes, bash, fingerprint: null, reportBytes }
        : { writes, bash, fingerprint: fingerprint || await snapshotFingerprint(), reportBytes };
      // The persisted ceiling is the snapshot's (the task's), not the constant.
      if (typeof onRenew === 'function') onRenew({ at_ms: wallNow(), lease, trigger, writes, ceiling: snapshot.leaseCeiling, evidence });
    } else if (!renewRefusalLogged) {
      renewRefusalLogged = true;
      console.warn(`[worker-progress-guard] lease renewal refused (${String(result && result.code || 'refused').slice(0, 48)})`); // never a stop: the proxy stop record is the only stop
    }
  }
  function pollBudget() {
    if (!proxied || typeof readBudget !== 'function' || budgetStopped || budgetReading) return;
    budgetReading = true;
    let pending;
    try { pending = Promise.resolve(readBudget()); } catch (error) { pending = Promise.reject(error); }
    pending.then(async (snapshot) => {
      if (budgetStopped || !snapshot) return;
      if (session && snapshot.lastThrottle && Number.isSafeInteger(snapshot.lastThrottle.at)) session._workerLastThrottle = { at: snapshot.lastThrottle.at, retryAfterMs: Number.isSafeInteger(snapshot.lastThrottle.retryAfterMs) ? snapshot.lastThrottle.retryAfterMs : null };
      if (snapshot.stop) {
        budgetStopped = true;
        if (typeof onBudgetStop === 'function') onBudgetStop(snapshot);
        return;
      }
      await maybeRenew(snapshot);
    }).catch((error) => {
      budgetReadFailures += 1;
      if (budgetReadFailures % BUDGET_READ_WARN_EVERY === 1) console.warn(`[worker-progress-guard] budget read failed (${String(error && error.code || 'read_failed').slice(0, 48)})`); // never a stop
    }).finally(() => { budgetReading = false; });
  }

  // A proxyless worker's deadline is ACTIVE time off the OS awake clock (host
  // sleep does not spend it), plus the absolute 24 h lifetime, which is wall based and never
  // renews. An unreadable clock stops the worker by name instead of silently charging wall time.
  // A reading that is not a safe nonnegative integer, or that REGRESSES below the last valid one
  // (even while still above the mint sample), is a broken clock: the worker stops, and the elapsed
  // is never clamped to zero and never resets the allowance. The WALL reading is different: a wall
  // correction (NTP) is legal and only moves the absolute expiry, so a wall sample is validated for
  // finiteness/safety but never rejected for regressing.
  function checkDeadline() {
    if (proxied) return;
    const reads = guardClock();
    let activeSample, wallSample;
    try {
      activeSample = reads.awakeNow();
      wallSample = reads.wallNow();
      if (!Number.isSafeInteger(activeSample) || activeSample < 0 || !Number.isSafeInteger(wallSample) || wallSample < 0) {
        throw new Error('worker clock reading is not a nonnegative integer millisecond count');
      }
      if (lastAwakeSample !== null && activeSample < lastAwakeSample) throw new Error('worker awake clock regressed below its last valid reading');
    } catch {
      trip('worker_clock_unavailable', { limit: null, used: null });
      return;
    }
    lastAwakeSample = activeSample;
    const active = activeSample - activeStartedAt;
    // A backwards wall step clamps to zero (the absolute expiry simply moves later); only a
    // nonsensical wall reading (nonfinite/unsafe) is a stop, and the active allowance is untouched.
    const wall = Math.max(0, wallSample - wallStartedAt);
    if (!Number.isSafeInteger(active) || active < 0 || !Number.isSafeInteger(wall) || wall < 0) {
      trip('worker_clock_unavailable', { limit: null, used: null });
      return;
    }
    if (active >= deadlineMs) { trip('worker_deadline_exceeded', { limit: deadlineMs, used: active }); return; }
    if (wall >= ABSOLUTE_LIFETIME_MS) trip('worker_absolute_deadline_exceeded', { limit: ABSOLUTE_LIFETIME_MS, used: wall });
  }

  function addAdvisory() {
    if (advisories.some((item) => item.kind === 'no_verified_write_action')) return;
    advisories.push({ kind: 'no_verified_write_action', no_write_turns: noWriteTurns, at_ms: wallNow() });
    if (!advisoryWoken) { // one wake per generation (this guard is rebuilt per generation), even if the advisory is withdrawn and re-added
      advisoryWoken = true;
      if (typeof onAdvisory === 'function') {
        try { onAdvisory('no_verified_write_action'); } catch (error) { console.warn(`[worker-progress-guard] advisory wake failed (${String(error && error.code || 'wake_failed').slice(0, 48)})`); }
      }
    }
  }

  function onToolResult(event) {
    if (event.canonicalInput == null || event.observationHash == null) run = null;
    else {
      const key = `${event.name}\u0000${event.canonicalInput}\u0000${event.observationHash}`;
      run = run && run.key === key ? { ...run, count: run.count + 1 } : { key, name: event.name, count: 1 };
    }
    if (event.isError === true && event.canonicalInput != null) {
      const key = `${event.name}\u0000${event.canonicalInput}`;
      errorRun = errorRun && errorRun.key === key ? { ...errorRun, count: errorRun.count + 1 } : { key, name: event.name, count: 1 };
    } else errorRun = null;
    if (run && run.count >= REPEATED_ACTION_LIMIT) { trip('worker_repeated_action', { limit: REPEATED_ACTION_LIMIT, used: run.count }); return true; }
    if (errorRun && errorRun.count >= REPEATED_ERROR_LIMIT) { trip('worker_repeated_error', { limit: REPEATED_ERROR_LIMIT, used: errorRun.count }); return true; }
    return false;
  }

  // Bash was used and none is pending: only an unchanged complete workspace snapshot proves no write.
  function verifyThenDecide() {
    if (verifying || turnCount < nextVerifyAt || typeof verifyWorkspaceUnchanged !== 'function') return;
    verifying = true;
    let pending;
    try { pending = Promise.resolve(verifyWorkspaceUnchanged()); }
    catch (error) { pending = Promise.reject(error); }
    pending.catch((error) => {
      console.warn(`[worker-progress-guard] workspace verification failed (${String(error && error.code || 'verify_failed').slice(0, 48)})`);
      return null;
    }).then((unchanged) => {
      verifying = false;
      if (finished || stopped) return;
      if (unchanged === true) addAdvisory();
      else if (unchanged === false) {
        noWriteTurns = 0;
        const at = advisories.findIndex((item) => item.kind === 'no_verified_write_action');
        if (at >= 0) advisories.splice(at, 1);
      } else nextVerifyAt = turnCount + RECHECK_TURNS;
    });
  }

  function onEvent(event) {
    if (finished || stopped || !event) return;
    if (proxied && (event.type === 'error' || event.type === 'result' || event.type === 'terminal')) pollBudget();
    // The observer's FIRST refusal of a (tool, path) pair is the one fact this guard forwards
    // to the lead; the observer already deduped, so one event per pair. Handled before the terminal
    // return so a denial arriving beside the turn-end result still delivers -- and it never touches
    // the stop/advisory bookkeeping below.
    if (event.type === 'denied') notifyDenied(onDenied, session, generation, event);
    // A turn-end `result` with a background task still live is the moment a
    // written report becomes actionable -- the process is alive and will run another turn. Like
    // `denied`, handled BEFORE the terminal return (the observer emits it just before `terminal`).
    if (event.type === 'turn_end_waiting') notifyReportWaiting(onReportWaiting, session, generation, startedAt);
    if (event.type === 'terminal') { clearAll(); return; }
    if (event.type === 'turn') turnCount += 1;
    const writes = readWrites();
    if (writes > lastWrites) {
      lastWrites = writes; noWriteTurns = 0;
      const at = advisories.findIndex((item) => item.kind === 'no_verified_write_action');
      if (at >= 0) advisories.splice(at, 1);
    }
    else if (event.type === 'turn' && profile === 'implementation') noWriteTurns += 1;
    if (event.type === 'tool_result' && onToolResult(event)) return;
    if (profile === 'implementation' && noWriteTurns >= limit && !advisories.some((item) => item.kind === 'no_verified_write_action')) {
      if (readBash() === 0 && readPending() === 0) addAdvisory();
      else if (readPending() === 0) verifyThenDecide();
    }
    checkDeadline();
  }

  function arm() {
    if (finished) return;
    timer = setTimer(() => {
      timer = null;
      if (finished || stopped) return;
      checkDeadline();
      pollBudget();
      if (!finished) arm();
    }, proxied ? budgetTickMs : TICK_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    start(generationStartedAtMs) {
      if (inert || started || finished) return this;
      started = true;
      // A PROXIED worker's time authority is the proxy
      // journal. This guard never resolves, samples or enforces a clock of its own for such a worker
      // -- it only reads the proxy snapshot (`pollBudget`), so an unreadable local clock can never
      // stop a proxied worker that was never relying on it.
      if (proxied) {
        startedAt = Number.isFinite(generationStartedAtMs) ? generationStartedAtMs : Date.now();
        wallStartedAt = startedAt;
        activeStartedAt = startedAt;
      } else {
        const reads = guardClock();
        // A legacy (injected-now) guard keeps the caller's epoch as its only reference; the awake
        // guard takes its own sample, because a wall epoch is not an uptime reading.
        const legacyStart = reads.basis === 'legacy_wall' && Number.isFinite(generationStartedAtMs) ? generationStartedAtMs : null;
        try {
          wallStartedAt = legacyStart !== null ? legacyStart : reads.wallNow();
          activeStartedAt = legacyStart !== null ? legacyStart : reads.awakeNow();
        } catch {
          startedAt = legacyStart !== null ? legacyStart : wallNow();
          trip('worker_clock_unavailable', { limit: null, used: null });
          return this;
        }
        startedAt = wallStartedAt;
      }
      // The shared tail: seed the checkpoint and subscribe. A proxied worker also seeds the owned-path
      // fingerprint its renewal evidence needs; it never reads a local clock on the way here.
      lastWrites = readWrites();
      checkpoint = { writes: lastWrites, bash: readBash(), fingerprint: null, reportBytes: 0 };
      // Seed reportBytes from the report's CURRENT size, like the fingerprint seed below.
      // Async (no statSync on the main thread): start at 0 and set it when the stat resolves, unless the
      // guard already finished -- a resumed generation then renews only on growth PAST this size.
      readReportBytes().then((bytes) => { if (!finished && Number.isSafeInteger(bytes) && bytes > checkpoint.reportBytes) checkpoint.reportBytes = bytes; });
      if (proxied) snapshotFingerprint().then((fp) => { if (!finished && !checkpoint.fingerprint) checkpoint.fingerprint = fp; });
      unsubscribe = observer.onEvent(onEvent);
      arm();
      return this;
    },
    stop() { clearAll(); },
    record() {
      return {
        noWriteTurns,
        advisories: advisories.map((item) => ({ ...item })),
        repeated: run && run.count > 1 ? { name: run.name, count: run.count, observationRepeats: run.count } : null,
        repeatedError: errorRun && errorRun.count > 1 ? { name: errorRun.name, count: errorRun.count } : null,
        stopped,
      };
    },
  };
}

/** true = same complete fingerprint; false = changed; null = unknown (partial, error, missing, not newer). */
function workspaceUnchanged(baseline, current) {
  if (!baseline || !current || baseline.partial === true || current.partial === true || baseline.error || current.error) return null;
  if ((baseline.scope || 'workspace') !== (current.scope || 'workspace')) return null; // different pathspecs are not comparable
  if (typeof baseline.fingerprint !== 'string' || !baseline.fingerprint || typeof current.fingerprint !== 'string' || !current.fingerprint) return null;
  if (!(Number(current.atMs) > Number(baseline.atMs))) return null;
  return current.fingerprint === baseline.fingerprint;
}

function parseRuntime(row) {
  if (!row || typeof row.runtime_json !== 'string' || !row.runtime_json) return {};
  try {
    const parsed = JSON.parse(row.runtime_json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // expected: a malformed runtime row is treated as empty, never a launch failure
  }
}

// The file whose byte size is a review worker's renewal evidence is the worker's report
// a pure function of the ctm_session_id inside <dataDir>/worker-reports (read-worker's
// _reportPathForSession -- not required here, that module requires THIS one, so the same two lines
// are restated with the same traversal guard). null when the data dir or the id is unavailable, in
// which case the guard still runs but can never show report growth.
function resolveWorkerReportPath(deps, ctmSessionId) {
  if (!deps || typeof deps.getDataDir !== 'function' || typeof ctmSessionId !== 'string' || !ctmSessionId) return null;
  const reportsDir = path.resolve(deps.getDataDir(), 'worker-reports');
  const resolved = path.resolve(reportsDir, `${ctmSessionId}.md`);
  if (resolved !== reportsDir && !resolved.startsWith(reportsDir + path.sep)) return null; // defence in depth, as _reportPathForSession
  return resolved;
}

function attachProgressGuard(session, { recipe, generation, deps } = {}) {
  if (!session) return null;
  if (session._progressGuard) session._progressGuard.stop();
  const observer = session._workerTurnCounter
    || (session._workerTurnCounter = new WorkerStreamObserver({ agent: session._workerAgent }));
  const gen = Number(generation) || 1;
  const nowFn = Date.now;
  // The profile and report path the renewal rule needs. The profile rides the durable
  // launch recipe (workerProfile), else the live session marker; the report path is derived from the
  // data dir and the session id (never persisted on the recipe -- see _reportPathForSession).
  const profile = (recipe && recipe.workerProfile) || session._workerProfile || 'legacy';
  const reportPath = resolveWorkerReportPath(deps, session.id);
  const ownedPaths = Array.isArray(recipe && recipe.ownedPaths) ? recipe.ownedPaths.filter((p) => typeof p === 'string' && p) : [];
  const verifyWorkspaceUnchanged = async () => {
    const cwd = recipe && recipe.cwd;
    if (!cwd) return null;
    let baseline = null;
    const db = deps && deps.dbModule;
    try {
      const entries = parseRuntime(db.getWorkerSession(session.id)).progress;
      const entry = (entries && Array.isArray(entries.generations) ? entries.generations : []).find((item) => Number(item && item.generation) === gen);
      baseline = entry && entry.baseline || null;
    } catch { baseline = null; } // expected: an unreadable row means no baseline, so the verdict is unknown
    const cached = session._workerProgressCache;
    if (!baseline && cached && cached.generation === gen) baseline = cached.snapshot || null;
    if (!baseline) return null;
    const capture = deps && typeof deps.captureWorkerProgress === 'function' ? deps.captureWorkerProgress : captureWorkerProgress;
    let current = null;
    try { current = await capture(cwd, { now: nowFn, runGit: deps && deps.runGit, paths: ownedPaths.length ? ownedPaths : null }); }
    catch { current = null; } // expected: a failed capture is unknown evidence, never a stop
    return workspaceUnchanged(baseline, current);
  };
  const proxied = isProxiedRecipe(recipe);
  const supervisor = deps && deps.oauthProxySupervisor;
  const readBudget = supervisor && typeof supervisor.getWorkerBudget === 'function'
    ? () => supervisor.getWorkerBudget(session.id, gen).then((result) => (result && result.budget) || null) : undefined;
  const renewLease = proxied && supervisor && typeof supervisor.renewWorkerLease === 'function'
    ? ({ lease }) => Promise.resolve(supervisor.renewWorkerLease(session.id, { generation: gen, lease })) : undefined;
  const captureFingerprint = async (signal) => {
    const cwd = recipe && recipe.cwd;
    if (!cwd) return null;
    const capture = deps && typeof deps.captureWorkerProgress === 'function' ? deps.captureWorkerProgress : captureWorkerProgress;
    const current = await capture(cwd, { now: nowFn, runGit: deps && deps.runGit, signal, paths: ownedPaths.length ? ownedPaths : null });
    return current && current.partial !== true && !current.error && typeof current.fingerprint === 'string' && current.fingerprint ? current.fingerprint : null;
  };
  const guard = createProgressGuard({
    session, observer, recipe, verifyWorkspaceUnchanged, proxied, readBudget, renewLease, captureFingerprint, generation: gen, ownedPaths,
    // Pass the derived profile and the report path so a review worker renews on report
    // growth (the default reader stats this path). Both are no-ops for implementation/legacy.
    profile, reportPath,
    onAdvisory: (kind) => { const notify = deps && typeof deps.notifyWorkerAdvisory === 'function' ? deps.notifyWorkerAdvisory : notifyWorkerAdvisory; notify(session.id, kind); },
    // The denial sink is the delegate-worker deps' `workerAttention` (built at
    // server init with call-time getters); absent in a test/tree that never wired it, in which case
    // a denial is still recorded by the observer and simply not delivered. `onEvent` hands this
    // straight to `notifyDenied`, so it must be the SINK (an object with `note`), never a wrapper --
    // a wrapper has no `.note` and the denial would be silently dropped.
    onDenied: deps && deps.workerAttention,
    // The same sink. `notifyReportWaiting` passes the generation start time
    // `start()` recorded, which the sink compares against the report's mtime.
    onReportWaiting: deps && deps.workerAttention,
    onRenew(entry) {
      const db = deps && deps.dbModule;
      if (!db || typeof db.updateWorkerSession !== 'function' || typeof db.getWorkerSession !== 'function') return;
      try {
        const runtime = parseRuntime(db.getWorkerSession(session.id));
        const prior = runtime.lease && Number(runtime.lease.generation) === gen && Array.isArray(runtime.lease.renewals) ? runtime.lease.renewals : [];
        db.updateWorkerSession(session.id, { runtime_json: JSON.stringify({ ...runtime, lease: { generation: gen, lease: entry.lease, ceiling: entry.ceiling ?? LEASE_CEILING, renewals: [...prior, entry] } }) });
      } catch (error) {
        console.warn(`[worker-progress-guard] lease renewal not persisted (${String(error && error.code || 'persist_failed').slice(0, 48)})`);
      }
    },
    onBudgetStop(snapshot) {
      if (session._budgetStopRequested) return;
      session._budgetStopRequested = true;
      const db = deps && deps.dbModule;
      if (db && typeof db.updateWorkerSession === 'function' && typeof db.getWorkerSession === 'function') {
        try {
          db.updateWorkerSession(session.id, { runtime_json: JSON.stringify({ ...parseRuntime(db.getWorkerSession(session.id)), requestBudget: snapshot }) });
        } catch (error) {
          console.warn(`[worker-progress-guard] budget stop not persisted (${String(error && error.code || 'persist_failed').slice(0, 48)})`);
        }
      }
      if (snapshot && snapshot.stop && snapshot.stop.kind === 'worker_lead_stop') killSessionProcess(session, 'worker_lead_stop', { signal: 'SIGTERM' });
      else killSessionProcess(session, 'worker_budget_stop'); // the one budget kill site
    },
    onStop(code, evidence) {
      session._progressStopRequested = true;
      const record = { generation: gen, terminalCode: code, limit: evidence.limit, used: evidence.used, at_ms: nowFn() };
      const db = deps && deps.dbModule;
      if (db && typeof db.updateWorkerSession === 'function' && typeof db.getWorkerSession === 'function') {
        try {
          const row = db.getWorkerSession(session.id);
          const runtime = parseRuntime(row);
          db.updateWorkerSession(session.id, { runtime_json: JSON.stringify({ ...runtime, progressStop: record }) });
        } catch (error) {
          console.warn(`[worker-progress-guard] stop record not persisted (${String(error && error.code || 'persist_failed').slice(0, 48)})`);
        }
      }
      session._progressStop = record;
      const stopError = killSessionProcess(session, code);
      if (stopError) record.stop_error = stopError;
    },
  });
  session._progressGuard = guard;
  guard.start(Date.now());
  return guard;
}

module.exports = { createProgressGuard, attachProgressGuard, REPEATED_ACTION_LIMIT, REPEATED_ERROR_LIMIT, BUDGET_TICK_MS, RENEW_AT };
