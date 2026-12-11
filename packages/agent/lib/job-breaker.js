'use strict';

/**
 * Circuit-break scheduler jobs that always time out.
 *
 * A scheduler job whose runtime sits right at its own job-level watchdog (the
 * `backfill` job, at 90000ms) times out on nearly every run. Every timeout is a
 * full retry cycle:
 * ~3 minutes later the job runs again, still fails, forever. Nothing ever
 * stops it, and per findings in scheduler.js's own `_failureBackoffMs()`, the
 * existing adaptive-backoff path does not even recognize this job's failure
 * as a "timeout" for backoff purposes — so it gets zero
 * cooldown between attempts.
 *
 * This module is a small per-job circuit breaker, deliberately independent of
 * `_applyFailureCooldown`'s existing single-job exponential backoff (which
 * keeps running short/decreasing-cooldown retries). The breaker's job is
 * coarser and more drastic: after enough *consecutive, unambiguous* timeout
 * outcomes, stop scheduling the job entirely for a cooldown window, then
 * admit exactly one probe run before deciding whether to resume normal
 * scheduling.
 *
 * Anti-goal (this is the important part): a job that is merely flaky —
 * succeeds, times out a couple of times, succeeds again — must NEVER trip
 * the breaker. Any success resets the consecutive-timeout counter to zero.
 * Only genuine, back-to-back terminal-timeout outcomes count toward opening.
 * A fast/non-timeout failure (a real bug, a validation error, whatever) is
 * NEVER counted toward opening — silently disabling a healthy job because it
 * legitimately errored once in a while would hide bugs, which is worse than
 * the starvation problem this breaker exists to fix.
 *
 * A self-inflicted signal crash counts too. When a worker child dies on
 * its own signal (SIGABRT/SIGSEGV/SIGBUS/SIGILL/SIGFPE — see
 * isChildSelfCrashError and runtime-process-pool's exit handler), that is a
 * deterministic crash, not a validation error, and it takes exactly the same
 * breaker path as a terminal timeout. External kills do NOT count: SIGKILL and
 * SIGTERM arrive from outside the child (our own retire, the OS, an EDR kill),
 * so they are somebody else's decision and must never open the breaker.
 */

const { createRetryPolicy } = require('./kernel/retry-policy');

const JOB_BREAKER = Object.freeze({
  // Re-read at Registry construction time (see resolveJobBreakerEnabled),
  // never cached at module load — a scheduler is constructed once per
  // process in production, but each test in job-breaker.test.js constructs
  // its own Registry against its own process.env value.
  get enabled() { return resolveJobBreakerEnabled(); },
  consecutiveFailuresToOpen: 3,
  baseCooldownMs: 15 * 60 * 1000,      // 15 min
  maxCooldownMs: 6 * 60 * 60 * 1000,   // 6 h ceiling
  backoffFactor: 2,
  halfOpenProbes: 1,                   // one probe run before closing
});

/**
 * Default-ON in source (hard project rule): only an explicit `'0'` disables.
 */
function resolveJobBreakerEnabled(env = process.env) {
  return env.MEMDA_JOB_BREAKER !== '0';
}

/**
 * Terminal-timeout outcomes only. Deliberately an exact-code allowlist, not
 * a message-regex — being permissive here is the failure mode we were
 * explicitly warned about ("distinguishing a terminal timeout from an
 * ordinary failure... getting this wrong in the permissive direction means
 * the breaker silently disables healthy jobs").
 *
 * - MEMDA_RUNTIME_PROCESS_TIMEOUT — RuntimeProcessPool's own per-request
 *   watchdog (runtime-process-pool.js:147), fired when the forked db/tool
 *   process doesn't answer in time. This is the code the shared db-heavy
 *   worker pool throws.
 * - MEMDA_WORKER_REQUEST_TIMEOUT — worker-thread-pool.js's client-side
 *   request timeout (worker-thread-pool.js:308), for jobs routed through the
 *   thread-pool flavor of worker execution.
 * - MEMDA_SCHEDULER_WATCHDOG_TIMEOUT — the scheduler's own job-level
 *   watchdog (_forceReset, scheduler.js:1832), fired when a locally-run
 *   (non-worker) job exceeds its descriptor's timeoutMs. This is the one
 *   `backfill` actually hits (registered without `worker: true`).
 *
 * Explicitly NOT included: MEMDA_RUNTIME_PROCESS_QUEUE_FULL,
 * MEMDA_WORKER_QUEUE_FULL, MEMDA_RUNTIME_PROCESS_START_TIMEOUT,
 * MEMDA_SQLITE_CONNECTION_BUDGET, MEMDA_RESOURCE_DEFERRED — these are
 * admission/capacity rejections that fail fast (the job's own work never
 * even ran), not "the process ran and didn't finish in time." Counting them
 * would let a merely-congested-but-otherwise-fine job trip the breaker.
 */
const TERMINAL_TIMEOUT_CODES = new Set([
  'MEMDA_RUNTIME_PROCESS_TIMEOUT',
  'MEMDA_WORKER_REQUEST_TIMEOUT',
  'MEMDA_SCHEDULER_WATCHDOG_TIMEOUT',
]);

function isTerminalTimeoutError(err) {
  const code = String(err?.code || '');
  return TERMINAL_TIMEOUT_CODES.has(code);
}

/**
 * Signals that only the child itself can raise — a deterministic abort/segfault
 * inside the runtime process, not an external kill. SIGKILL/SIGTERM are
 * deliberately absent: they come from outside (our own retire path, the OS, an
 * EDR kill) and must never count toward opening the breaker.
 */
const SELF_CRASH_SIGNALS = Object.freeze(new Set(['SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE']));

/**
 * True when a runtime-process child died on its own signal (see
 * runtime-process-pool.js's exit handler, which attaches `signal`). The exact
 * exit code is required so an unrelated error that happens to carry a signal
 * field is not miscounted.
 */
function isChildSelfCrashError(err) {
  return String(err?.code || '') === 'MEMDA_RUNTIME_PROCESS_EXITED' && SELF_CRASH_SIGNALS.has(String(err?.signal || ''));
}

function _defaultState() {
  return {
    state: 'closed',          // 'closed' | 'open' | 'half_open'
    consecutiveTimeouts: 0,
    openedAt: 0,
    cooldownMs: 0,
    ladderStep: 0,            // Rung on the cooldown ladder (1 = base); 0 while closed
    probesUsed: 0,
    totalSkips: 0,
  };
}

class JobBreakerRegistry {
  /**
   * @param {Object} [opts]
   * @param {boolean} [opts.enabled] - overrides resolveJobBreakerEnabled()
   * @param {Function} [opts.now] - injectable clock, defaults to Date.now
   * @param {Function} [opts.logger] - injectable log fn(line), defaults to console.warn
   * @param {Object} [opts.config] - overrides for JOB_BREAKER tunables (tests only)
   */
  constructor(opts = {}) {
    this.enabled = typeof opts.enabled === 'boolean' ? opts.enabled : resolveJobBreakerEnabled();
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.logger = typeof opts.logger === 'function' ? opts.logger : ((line) => console.warn(line));
    this.config = {
      consecutiveFailuresToOpen: JOB_BREAKER.consecutiveFailuresToOpen,
      baseCooldownMs: JOB_BREAKER.baseCooldownMs,
      maxCooldownMs: JOB_BREAKER.maxCooldownMs,
      backoffFactor: JOB_BREAKER.backoffFactor,
      halfOpenProbes: JOB_BREAKER.halfOpenProbes,
      ...opts.config,
    };
    // The cooldown ladder is the kernel retry curve — rung k waits
    // min(maxCooldownMs, baseCooldownMs · backoffFactor^(k-1)). backoffFactor 2 is
    // the kernel's own exponential; any other factor is expressed as a delayFn.
    const { baseCooldownMs, maxCooldownMs, backoffFactor } = this.config;
    this._cooldownPolicy = createRetryPolicy({
      baseMs: baseCooldownMs,
      maxMs: maxCooldownMs,
      jitter: 0,
      layer: 'job-breaker',
      operation: 'cooldown',
      ...(backoffFactor === 2 ? {} : { delayFn: (rung) => Math.min(maxCooldownMs, baseCooldownMs * (backoffFactor ** (rung - 1))) }),
    });
    this._jobs = new Map();
  }

  _cooldownForRung(rung) {
    // Re-apply maxCooldownMs: the kernel floors maxMs at baseMs, and a config
    // with max < base must still clamp to max like the earlier ladder did.
    return Math.min(this.config.maxCooldownMs, this._cooldownPolicy.delayForAttempt(rung));
  }

  _get(jobName) {
    let st = this._jobs.get(jobName);
    if (!st) {
      st = _defaultState();
      this._jobs.set(jobName, st);
    }
    return st;
  }

  _log(line) {
    try { this.logger(line); } catch { /* expected: logging must never break scheduling — an injected logger that throws must not take the breaker down with it */ }
  }

  /**
   * Admission check for a job that is otherwise due to run. Every call that
   * results in a skip logs a line and increments totalSkips — silent
   * suppression is forbidden (a breaker nobody can see is an invisible
   * outage). Every transition into half-open also logs.
   *
   * @returns {{ allowed: boolean, isProbe: boolean }}
   */
  admit(jobName, now = this.now()) {
    if (!this.enabled) return { allowed: true, isProbe: false };
    const st = this._get(jobName);

    if (st.state === 'closed') return { allowed: true, isProbe: false };

    if (st.state === 'open') {
      const remainingMs = (st.openedAt + st.cooldownMs) - now;
      if (remainingMs > 0) {
        st.totalSkips += 1;
        this._log(`[job-breaker] job=${jobName} SKIPPED remainingMs=${remainingMs} totalSkips=${st.totalSkips}`);
        return { allowed: false, isProbe: false };
      }
      // Cooldown elapsed — transition to half-open and admit one probe.
      st.state = 'half_open';
      st.probesUsed = 0;
    }

    // st.state === 'half_open'
    if (st.probesUsed >= this.config.halfOpenProbes) {
      st.totalSkips += 1;
      this._log(`[job-breaker] job=${jobName} SKIPPED remainingMs=0 totalSkips=${st.totalSkips}`);
      return { allowed: false, isProbe: false };
    }
    st.probesUsed += 1;
    this._log(`[job-breaker] job=${jobName} HALF_OPEN probe=${st.probesUsed}`);
    return { allowed: true, isProbe: true };
  }

  /**
   * Record the outcome of a run that `admit()` allowed. `isTimeout` must
   * come from `isTerminalTimeoutError(err)` — the caller decides that, this
   * function just applies the state machine.
   *
   * A single success at any point resets the consecutive-timeout counter to
   * zero and closes the breaker if it was open/half-open. A non-timeout
   * failure never counts toward opening and never escalates cooldown
   * — during a probe it's treated as inconclusive (re-opens at the same
   * cooldown, no backoff step) rather than as evidence the job is still
   * unhealthy.
   *
   * `isCrash === true` (a self-inflicted child signal crash, see
   * isChildSelfCrashError) takes exactly the terminal-timeout path: the same
   * `consecutiveTimeouts` counter, the same open threshold, the same half-open
   * re-open and ladder escalation, and the same cooldowns. Only the OPEN log's
   * `kind=` token and the retry-policy error code differ, plus `signal=<sig>`.
   */
  recordOutcome(jobName, { success, isTimeout, isCrash, signal } = {}, now = this.now()) {
    if (!this.enabled) return;
    const st = this._get(jobName);

    if (success) {
      st.consecutiveTimeouts = 0;
      if (st.state !== 'closed') {
        const afterMs = now - st.openedAt;
        st.state = 'closed';
        st.openedAt = 0;
        st.cooldownMs = 0;
        st.ladderStep = 0;
        st.probesUsed = 0;
        this._log(`[job-breaker] job=${jobName} CLOSED afterMs=${afterMs}`);
      }
      return;
    }

    const isCrashOutcome = isCrash === true;
    if (!isTimeout && !isCrashOutcome) {
      // Fast/non-timeout/non-crash failure: never opens the breaker,
      // never resets progress toward opening either — it's simply not evidence
      // either way for the terminal-outcome signal we're tracking.
      if (st.state === 'half_open') {
        // Inconclusive probe: re-open, same cooldown, no backoff escalation.
        st.state = 'open';
        st.openedAt = now;
        st.probesUsed = 0;
      }
      return;
    }

    // Terminal outcome: a timeout or a self-inflicted child crash. Both count
    // identically; only the kind token, log suffix and retry-policy code differ.
    const kindLog = isCrashOutcome ? ` kind=crash signal=${signal || 'unknown'}` : ' kind=timeout';
    const retryErrorCode = isCrashOutcome ? 'MEMDA_JOB_BREAKER_CRASH' : 'MEMDA_JOB_BREAKER_TIMEOUT';
    st.consecutiveTimeouts += 1;

    if (st.state === 'half_open') {
      // Probe failed with a real terminal outcome — re-open with the next backoff step.
      st.state = 'open';
      st.openedAt = now;
      st.ladderStep = Math.max(1, st.ladderStep) + 1;
      st.cooldownMs = this._cooldownForRung(st.ladderStep);
      st.probesUsed = 0;
      // A job-breaker cooldown always follows a terminal outcome (the
      // timeout/crash branch above), so the code is fixed rather than derived from an `err`
      // object this state machine never receives.
      this._cooldownPolicy.recordRetry({ attempt: st.ladderStep, delayMs: st.cooldownMs, error: { code: retryErrorCode } });
      this._log(`[job-breaker] job=${jobName} OPEN consecutiveTimeouts=${st.consecutiveTimeouts} cooldownMs=${st.cooldownMs}${kindLog}`);
      return;
    }

    if (st.state === 'closed' && st.consecutiveTimeouts >= this.config.consecutiveFailuresToOpen) {
      st.state = 'open';
      st.openedAt = now;
      // Rung 1 is the raw base (not clamped to max) — the earlier ladder
      // only clamped from rung 2 on; kept verbatim so the first OPEN log line
      // and the cooldown a misconfigured max<base registry reports are unchanged.
      st.ladderStep = 1;
      st.cooldownMs = this.config.baseCooldownMs;
      this._cooldownPolicy.recordRetry({ attempt: st.ladderStep, delayMs: st.cooldownMs, error: { code: retryErrorCode } });
      this._log(`[job-breaker] job=${jobName} OPEN consecutiveTimeouts=${st.consecutiveTimeouts} cooldownMs=${st.cooldownMs}${kindLog}`);
    }
  }

  /** Read-only snapshot for status/debug endpoints and tests. */
  getState(jobName) {
    return { ...this._get(jobName) };
  }
}

module.exports = {
  JOB_BREAKER,
  resolveJobBreakerEnabled,
  isTerminalTimeoutError,
  isChildSelfCrashError,
  SELF_CRASH_SIGNALS,
  TERMINAL_TIMEOUT_CODES,
  JobBreakerRegistry,
};
