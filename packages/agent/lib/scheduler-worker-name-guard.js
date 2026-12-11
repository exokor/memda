'use strict';

// Extracted out of lib/scheduler.js (already at its file-size
// ratchet ceiling — see lint/file-size.config.json) so this addition doesn't
// grow that file.
//
// Production evidence: registering a scheduler job
// with `worker: true` whose name is missing from
// scheduler-worker-jobs.js#supportedSchedulerWorkerJobs() used to silently
// demote to main-thread execution with zero signal. resolveWorkerFlag() keeps
// that EXACT fallback behavior — it returns the same boolean
// `scheduler._workerJobNames.has(desc.name)` the inline expression used to —
// and, as a side effect, logs loudly (console.warn, stable prefix) the first
// time a given (scheduler instance, job name) pair hits the mismatch. No
// caller currently registers with an unsupported worker:true name (see
// tests/scheduler-descriptor-contract.test.js's correspondence check), so this
// warning is a safety net for future misregistration, not an expected
// steady-state log line.

const _loggedByScheduler = new WeakMap();

function resolveWorkerFlag(scheduler, desc) {
  const supported = scheduler._workerJobNames.has(desc.name);
  if (desc.worker === true && !supported) {
    let logged = _loggedByScheduler.get(scheduler);
    if (!logged) {
      logged = new Set();
      _loggedByScheduler.set(scheduler, logged);
    }
    if (!logged.has(desc.name)) {
      logged.add(desc.name);
      console.warn(`[scheduler] worker-job name not supported — running on main thread: ${desc.name}`);
    }
  }
  return supported;
}

module.exports = { resolveWorkerFlag };
