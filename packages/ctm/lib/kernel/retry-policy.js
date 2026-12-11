'use strict';

// Kernel primitive. Shared full-jitter exponential-backoff retry policy
// so retry loops scattered across the codebase (HTTP listener bind retry, restore backoff, …)
// converge on one tested implementation instead of each hand-rolling its own setTimeout math.
//
// createRetryPolicy({ baseMs, maxMs, maxAttempts, jitter=0.1, classify, clock, sleep, delayFn })
//   classify(err) -> 'transient' | 'permanent'   (default: everything is 'transient')
//   run(fn, { onRetry, signal }) -> Promise<result of fn()>
//
// 'permanent' stops immediately (rethrows). Exhausting maxAttempts rethrows the last error.
// AbortSignal is checked before each attempt and aborts the wait between attempts (rejects with
// the signal's abort reason, or an AbortError if none).
//
// delayFn(attempt) is an optional override for the delay CURVE (default: full-jitter
// exponential — see delayForAttempt below). This exists so call sites migrating an existing
// hand-rolled backoff onto this shared policy can reproduce their EXACT prior
// delay sequence — e.g. a linear `baseMs * attempt` — instead of being forced onto exponential
// and silently changing production timing.

function defaultClassify() {
  return 'transient';
}

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function createRetryPolicy(options = {}) {
  // Number(x) || fallback would silently discard an explicit 0 (a legitimate "no delay"
  // config, e.g. a test double or a caller with maxCooldownMs=0) — use Number.isFinite so 0
  // means 0, not "unset".
  const baseMs = Math.max(0, Number.isFinite(Number(options.baseMs)) ? Number(options.baseMs) : 100);
  const maxMs = Math.max(baseMs, Number.isFinite(Number(options.maxMs)) ? Number(options.maxMs) : 30_000);
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || 5);
  const jitter = Math.min(1, Math.max(0, Number.isFinite(options.jitter) ? Number(options.jitter) : 0.1));
  const classify = typeof options.classify === 'function' ? options.classify : defaultClassify;
  const clock = typeof options.clock === 'function' ? options.clock : Date.now;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const customDelayFn = typeof options.delayFn === 'function' ? options.delayFn : null;

  // Full-jitter backoff: delay = random(0, min(maxMs, baseMs * 2^(attempt-1))). attempt is
  // 1-indexed (the delay BEFORE attempt N, for N>1).
  function delayForAttempt(attempt) {
    if (customDelayFn) return Math.max(0, Number(customDelayFn(attempt)) || 0);
    const cap = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
    if (jitter <= 0) return cap;
    const floor = cap * (1 - jitter);
    return floor + random() * (cap - floor);
  }

  async function waitBetween(attempt, signal) {
    const ms = delayForAttempt(attempt);
    if (signal && signal.aborted) throw abortError(signal);
    if (ms <= 0) return;
    if (!signal) {
      await sleep(ms);
      return;
    }
    let onAbort;
    let settled = false;
    try {
      await Promise.race([
        sleep(ms),
        new Promise((_resolve, reject) => {
          onAbort = () => {
            if (settled) return;
            reject(abortError(signal));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      settled = true;
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async function run(fn, { onRetry, signal } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal && signal.aborted) throw abortError(signal);
      try {
        return await fn(attempt);
      } catch (error) {
        lastError = error;
        const verdict = classify(error);
        if (verdict === 'permanent') throw error;
        if (attempt >= maxAttempts) throw error;
        if (typeof onRetry === 'function') {
          try {
            onRetry({ attempt, error, nextDelayMs: delayForAttempt(attempt) });
          } catch { /* expected: an onRetry observer must not break the retry loop */ }
        }
        await waitBetween(attempt, signal);
      }
    }
    throw lastError;
  }

  return { run, delayForAttempt, get baseMs() { return baseMs; }, get maxMs() { return maxMs; }, get maxAttempts() { return maxAttempts; } };
}

module.exports = { createRetryPolicy };
