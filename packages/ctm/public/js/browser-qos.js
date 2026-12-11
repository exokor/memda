(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CTMBrowserQos = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PRIORITY = { 'user-blocking': 0, visible: 1, background: 2 };

  function createPriorityDefer(options) {
    const opts = options || {};
    const taskScheduler = opts.scheduler || globalThis.scheduler;
    const timer = opts.setTimeout || setTimeout;
    return (fn, priority) => {
      const taskPriority = priority === 'user-blocking' ? 'user-blocking'
        : priority === 'background' ? 'background' : 'user-visible';
      if (taskScheduler && typeof taskScheduler.postTask === 'function') {
        return taskScheduler.postTask(fn, { priority: taskPriority });
      }
      return timer(fn, 0);
    };
  }

  function createBrowserQosScheduler(opts) {
    opts = opts || {};
    const budgetMs = Math.max(1, Number(opts.budgetMs) || 8);
    const now = opts.now || (() => performance.now());
    const defer = opts.defer || ((fn, priority) => {
      if (globalThis.scheduler && typeof globalThis.scheduler.postTask === 'function') {
        return globalThis.scheduler.postTask(fn, { priority: priority === 'background' ? 'background' : 'user-visible' });
      }
      setTimeout(fn, 0);
    });
    const onError = typeof opts.onError === 'function' ? opts.onError : (() => {});
    const onOverBudget = typeof opts.onOverBudget === 'function' ? opts.onOverBudget : null;
    const queues = [[], [], []];
    const keyed = new Map();
    const totals = { scheduled: 0, completed: 0, superseded: 0, aborted: 0, failed: 0, slices: 0, overBudget: 0 };
    let maxQueueDepth = 0;
    let maxPhysicalQueueDepth = 0;
    let maxLeafMs = 0;
    let running = false;

    function liveQueueDepth() {
      return queues.reduce((count, queue) => (
        count + queue.reduce((subtotal, job) => subtotal + (job.aborted ? 0 : 1), 0)
      ), 0);
    }

    function physicalQueueDepth() {
      return queues.reduce((count, queue) => count + queue.length, 0);
    }

    function removeQueuedJob(job) {
      for (const queue of queues) {
        const index = queue.indexOf(job);
        if (index < 0) continue;
        queue.splice(index, 1);
        return true;
      }
      return false;
    }

    function schedule(key, priority, work) {
      const normalized = Object.prototype.hasOwnProperty.call(PRIORITY, priority) ? priority : 'visible';
      totals.scheduled += 1;
      if (key && keyed.has(key)) {
        const previous = keyed.get(key);
        previous.aborted = true;
        totals.superseded += 1;
        removeQueuedJob(previous);
        previous.resolve({ aborted: true });
      }
      let resolve;
      const done = new Promise((complete) => { resolve = complete; });
      const job = { key: key || '', priority: normalized, work, aborted: false, resolve, done };
      if (job.key) keyed.set(job.key, job);
      queues[PRIORITY[normalized]].push(job);
      maxQueueDepth = Math.max(maxQueueDepth, liveQueueDepth());
      maxPhysicalQueueDepth = Math.max(maxPhysicalQueueDepth, physicalQueueDepth());
      if (!running) { running = true; defer(run, normalized); }
      return {
        done,
        abort() {
          if (job.aborted) return;
          job.aborted = true;
          totals.aborted += 1;
          removeQueuedJob(job);
          job.resolve({ aborted: true });
          if (job.key && keyed.get(job.key) === job) keyed.delete(job.key);
        },
      };
    }

    async function run() {
      const queue = queues.find((candidate) => candidate.length);
      if (!queue) { running = false; return; }
      const job = queue.shift();
      if (job.aborted) {
        if (job.key && keyed.get(job.key) === job) keyed.delete(job.key);
        scheduleNext();
        return;
      }

      let more = null;
      let forceYield = false;
      let failed = null;
      let leafLabel = '';
      const leafStartedAt = now();
      try {
        totals.slices += 1;
        more = await job.work({
          shouldYield: () => now() - leafStartedAt >= budgetMs,
          aborted: () => job.aborted,
          yieldNow: () => { forceYield = true; },
          setLabel: value => { leafLabel = String(value || '').slice(0, 80); },
        });
      } catch (error) {
        failed = error;
      }
      const elapsedMs = Math.max(0, now() - leafStartedAt);
      maxLeafMs = Math.max(maxLeafMs, elapsedMs);
      if (elapsedMs > budgetMs) {
        totals.overBudget += 1;
        if (onOverBudget) {
          try {
            onOverBudget({ key: job.key, priority: job.priority, label: leafLabel, elapsedMs, budgetMs });
          } catch (error) {
            onError(error, { key: job.key, priority: job.priority, phase: 'over-budget-report' });
          }
        }
      }

      if (failed) {
        totals.failed += 1;
        onError(failed, { key: job.key, priority: job.priority });
        job.resolve({ aborted: false, error: failed });
        if (job.key && keyed.get(job.key) === job) keyed.delete(job.key);
      } else if (typeof more === 'function' && !job.aborted) {
        job.work = more;
        if (job.key) keyed.set(job.key, job);
        queues[PRIORITY[job.priority]].push(job);
      } else {
        totals.completed += 1;
        if (job.key && keyed.get(job.key) === job) keyed.delete(job.key);
        job.resolve({ aborted: job.aborted });
      }
      void forceYield;
      scheduleNext();
    }

    function scheduleNext() {
      const nextPriority = queues.findIndex((candidate) => candidate.length);
      if (nextPriority < 0) {
        running = false;
        return;
      }
      defer(run, Object.keys(PRIORITY)[nextPriority]);
    }

    return {
      schedule,
      snapshot: () => ({
        queueDepth: liveQueueDepth(),
        physicalQueueDepth: physicalQueueDepth(),
        keyedJobs: keyed.size,
        running,
        maxQueueDepth,
        maxPhysicalQueueDepth,
        maxLeafMs,
        totals: { ...totals },
      }),
      _drainForTest: run,
    };
  }

  return { createBrowserQosScheduler, createPriorityDefer };
});
