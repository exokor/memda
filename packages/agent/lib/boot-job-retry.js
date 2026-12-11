'use strict';

const { createRetryPolicy } = require('./kernel/retry-policy');

// Module-level count of boot jobs that exhausted retries
// without success this process lifetime — surfaced in /healthz's
// readiness.migrations.bootJobs.incomplete. Not a registry of individual
// jobs (no consumer needs that yet), just the count report() below already
// computes per-job; this is process lifetime, not persisted across restarts.
let _incompleteCount = 0;

function getIncompleteCount() {
  return _incompleteCount;
}

// The retry loop is the kernel retry-policy; this module keeps only its
// distinctive shape — a retryAfterMs-seeded delay (floored at 1s, capped at
// maxRetryMs) under an ELAPSED-TIME budget (maxElapsedMs) rather than an
// attempt count, plus the firstAttempt/completion/cancel surface boot code uses.
function startBootJobWithRetry(name, run, options = {}) {
  if (typeof run !== 'function') throw new TypeError('boot job requires a run function');
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const logger = options.logger || console;
  const maxElapsedMs = Math.max(1_000, Number(options.maxElapsedMs) || 5 * 60_000);
  const maxRetryMs = Math.max(1_000, Number(options.maxRetryMs) || 60_000);
  const startedAt = now();
  let attempts = 0;
  let settle;
  let settleFirst;
  let firstSettled = false;
  let retryTimer = null;
  let pendingError = null;
  const completion = new Promise((resolve) => { settle = resolve; });
  const firstAttempt = new Promise((resolve) => { settleFirst = resolve; });
  // cancel() aborts with this sentinel so a post-cancel terminal failure of an
  // already-running attempt still reports (earlier behavior), while the
  // kernel's own abort rejection is recognized and stays silent.
  const CANCELLED = new Error('boot job cancelled');
  const abort = new AbortController();

  const report = (error) => {
    const details = {
      ok: false,
      reported: true,
      name,
      attempts,
      elapsed_ms: Math.max(0, now() - startedAt),
      code: String(error?.code || 'MEMDA_BOOT_JOB_FAILED'),
      reason: String(error?.reason || error?.message || 'boot-job-failed').slice(0, 160),
      // A child crash carries its exit
      // detail and the ABI.
      signal: error?.signal || null,
      exit_code: Number.isInteger(error?.exitCode) ? error.exitCode : null,
      child_uptime_ms: Number.isFinite(error?.childUptimeMs) ? Math.round(error.childUptimeMs) : null,
      node_abi: String(process.versions.modules || ''),
    };
    logger.error?.(
      `[memda] Boot job "${name}" did not complete after ${attempts} attempt(s): ${details.reason}`,
    );
    _incompleteCount += 1;
    try {
      options.onReport?.(details, error);
    } catch (reportError) {
      logger.warn?.(
        `[memda] Boot job "${name}" report callback failed: ${reportError.message}`,
      );
    }
    settle(details);
  };

  const retryDelayMs = (error) => Math.min(
    maxRetryMs,
    Math.max(1_000, Number(error?.retryAfterMs) || 1_000),
  );
  // A failed first attempt settles `firstAttempt` only once its retry timer is
  // scheduled (or once it is reported) — the earlier loop did both in one
  // synchronous catch block, and boot code awaiting firstAttempt relies on the
  // retry already being armed when it resumes.
  const settleFirstFailure = (error) => {
    if (firstSettled) return;
    firstSettled = true;
    settleFirst({ ok: false, error });
  };

  const policy = createRetryPolicy({
    maxAttempts: Infinity,
    jitter: 0,
    layer: 'boot',
    operation: name,
    // Only a resource deferral retries, and only while the next wait still
    // fits inside the elapsed budget — everything else is terminal.
    classify(error) {
      const elapsedMs = Math.max(0, now() - startedAt);
      if (error?.code !== 'MEMDA_RESOURCE_DEFERRED' || elapsedMs >= maxElapsedMs) return 'permanent';
      if (elapsedMs + retryDelayMs(error) > maxElapsedMs) return 'permanent';
      return 'transient';
    },
    delayFn: () => retryDelayMs(pendingError),
    sleep: (ms) => new Promise((resolve) => {
      retryTimer = setTimer(() => {
        retryTimer = null;
        resolve();
      }, ms);
      retryTimer?.unref?.();
      settleFirstFailure(pendingError);
    }),
  });

  const attempt = async () => {
    attempts += 1;
    try {
      const value = await run({ attempt: attempts, elapsedMs: Math.max(0, now() - startedAt) });
      if (!firstSettled) {
        firstSettled = true;
        settleFirst({ ok: true, value });
      }
      return value;
    } catch (error) {
      pendingError = error;
      throw error;
    }
  };

  Promise.resolve()
    .then(() => policy.run(attempt, { signal: abort.signal }))
    .then((value) => settle({ ok: true, name, attempts, value }))
    .catch((error) => {
      if (error === CANCELLED) return; // expected: cancel() already settled both promises
      settleFirstFailure(error);
      report(error);
    });

  return {
    firstAttempt,
    completion,
    cancel() {
      abort.abort(CANCELLED);
      if (retryTimer) clearTimer(retryTimer);
      retryTimer = null;
      if (!firstSettled) {
        firstSettled = true;
        settleFirst({ ok: false, cancelled: true });
      }
      settle({ ok: false, cancelled: true, name, attempts });
    },
  };
}

module.exports = { startBootJobWithRetry, getIncompleteCount };
