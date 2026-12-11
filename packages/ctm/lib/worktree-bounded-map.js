'use strict';

// Bounded per-worktree mapper, moved out of git-utils.js (frozen at its file-size ceiling).
const { createSemaphore } = require('./async-semaphore');

// `options.beforeJob(hook)` runs at the START of every job, after the job takes its slot and before
// it does any work (the fan-out above starts every closure at once, so a hook awaited before
// `acquire` would run for all N items in the first tick and could never see a task queued later).
// It receives `hook.inFlight()` — the jobs that have passed the hook and not yet finished — and
// `hook.waitIdle()`, which resolves once that count is 0. A job parked inside `beforeJob` is not
// in flight, so a `waitIdle()` it awaits is satisfied by the other jobs and never by itself.
async function mapWorktreesBounded(items, mapper, options = {}) {
  const semaphore = createSemaphore(options.concurrency);
  const beforeJob = typeof options.beforeJob === 'function' ? options.beforeJob : null;
  let inFlight = 0;
  const idleWaiters = [];
  const hook = beforeJob && {
    inFlight: () => inFlight,
    waitIdle: () => (inFlight === 0 ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve))),
  };
  return Promise.all(items.map(async (item, index) => {
    await semaphore.acquire();
    try {
      if (hook) await beforeJob(hook);
      inFlight += 1;
      try {
        return await mapper(item, index);
      } finally {
        inFlight -= 1;
        if (inFlight === 0) for (const resolve of idleWaiters.splice(0)) resolve();
      }
    } finally {
      semaphore.release();
    }
  }));
}

module.exports = { mapWorktreesBounded };
