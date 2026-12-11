'use strict';

// Small generic worker pool — runs
// `worker` over `items` with at most `limit` in flight at once, preserving result order.
// Pulled out to its own module (rather than kept local to server.js) purely so it's directly
// unit-testable; the current caller is the standup timeline-summary rebuild
// (_buildStandupSnapshot in server.js), which sequentially awaited one slow lookup per session
// before this — a small pool bounds the wall-clock cost of a cold-cache rebuild.
async function runWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  if (!list.length) return results;
  let next = 0;
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const runners = new Array(boundedLimit).fill(null).map(async () => {
    while (next < list.length) {
      const current = next;
      next += 1;
      results[current] = await worker(list[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

// Races `promise` against a timer; on timeout resolves to `fallbackValue` instead of
// rejecting — callers degrade gracefully rather than treating a slow lookup as an error.
function withTimeout(promise, ms, fallbackValue) {
  if (!ms || ms <= 0) return promise;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

module.exports = {
  runWithConcurrency,
  withTimeout,
};
