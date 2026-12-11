'use strict';

// Memda's ONE retry/backoff engine.
//
// This is a deliberate ~100-line duplicate of packages/ctm/lib/kernel/retry-policy.js.
// A shared root-level core (bin/lib-retry-policy-core.js re-exported by both kernels)
// was ruled out because memda work is scoped to packages/agent/ only — hoisting the CTM
// file would touch packages/ctm/lib/kernel/retry-policy.js. Keep the body below
// byte-for-byte in step with the CTM kernel; when the shared core lands, this file becomes a
// one-line re-export and nothing else changes.
//
// The six engines that delegate their delay curve / attempt policy here (each keeps its own
// exported API and its own distinctive shape, pinned by tests/retry-engines-characterization.test.js):
//   lib/scheduler.js            — connection-budget full-jitter, timeout cooldown, slow-run backoff
//   lib/job-breaker.js          — open/half-open cooldown ladder
//   lib/boot-job-retry.js       — retryAfterMs-seeded boot retry under an elapsed-time budget
//   channels/channel-retry.js   — fixed schedule [1s, 3s, 10s] with classify()
//   channels/idle-poll-backoff.js — multiplier ladder [1,2,4,6,12] with a ceiling
//   llm/retry.js                — 2s·2^n capped at 30s (+ equal-jitter band for the outer step)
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
// hand-rolled backoff onto this shared policy can reproduce their EXACT prior delay sequence —
// e.g. a fixed schedule or a multiplier ladder — instead of being forced onto exponential and
// silently changing production timing. NOTE: a custom delayFn is NOT capped by maxMs — the
// caller owns its own ceiling.

const { classifyKind } = require('../error-kinds');
const { recordRetry } = require('./diag-retry');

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
  // Identify this policy's call site for the memda.retry diag record. Optional —
  // omitting them just records 'unknown'/'unknown' rather than failing; every call site SHOULD
  // set them, but a missing label must never break the retry loop itself.
  const layer = options.layer || null;
  const operation = options.operation || null;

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
        const nextDelayMs = delayForAttempt(attempt);
        // Every retry through the kernel emits a memda.retry record — this is the
        // ONE emission point for the three engines that call run() (channels/channel-retry.js,
        // llm/retry.js, lib/boot-job-retry.js). The other three (lib/job-breaker.js,
        // lib/scheduler.js x2) borrow only delayForAttempt and call policy.recordRetry() at
        // their own retry-scheduling call site instead.
        try {
          recordRetry({
            layer, operation, attempt, delayMs: nextDelayMs, kind: classifyKind(error),
          });
        } catch { /* expected: the diag sink must never break the retry loop */ }
        if (typeof onRetry === 'function') {
          try {
            onRetry({ attempt, error, nextDelayMs });
          } catch { /* expected: an onRetry observer must not break the retry loop */ }
        }
        await waitBetween(attempt, signal);
      }
    }
    throw lastError;
  }

  // For the three curve-only engines (they call delayForAttempt() directly and never
  // run()) — call this at their own retry-scheduling point so every kernel-curve retry, not just
  // every run()-driven one, reaches the same memda.retry sink. `error` is optional; omitting it
  // classifies as FATAL (never silently "unknown-but-fine").
  function policyRecordRetry({ attempt, delayMs, error } = {}) {
    try {
      return recordRetry({
        layer, operation, attempt, delayMs, kind: classifyKind(error),
      });
    } catch {
      return null; /* expected: the diag sink must never break the caller's retry scheduling */
    }
  }

  return {
    run,
    delayForAttempt,
    recordRetry: policyRecordRetry,
    get baseMs() { return baseMs; },
    get maxMs() { return maxMs; },
    get maxAttempts() { return maxAttempts; },
  };
}

module.exports = { createRetryPolicy };
