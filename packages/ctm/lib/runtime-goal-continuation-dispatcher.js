'use strict';

function resolveStartupTaskContext(dbModule, context = {}) {
  if (!dbModule || typeof dbModule.getStartupTask !== 'function') {
    throw new TypeError('startup task store is required');
  }
  const task = dbModule.getStartupTask(context.sessionId, { includeParked: true });
  return { ...context, cwd: String(task?.cwd || '').trim() };
}

function createRuntimeGoalContinuationDispatcher({
  registry,
  requestMemdaData,
  resolveContext = async (context) => context,
  maxAttempts = 6,
  retryBaseMs = 2_000,
  retryMaxMs = 30_000,
  schedule = setTimeout,
  clearSchedule = clearTimeout,
} = {}) {
  if (!registry?.enqueueGoalContinuation || !registry?.takeGoalContinuation) {
    throw new TypeError('runtime work registry is required');
  }
  if (typeof requestMemdaData !== 'function') throw new TypeError('requestMemdaData is required');
  if (typeof resolveContext !== 'function') throw new TypeError('resolveContext must be a function');
  const attemptLimit = Math.max(1, Math.floor(Number(maxAttempts) || 1));
  const baseDelay = Math.max(1, Math.floor(Number(retryBaseMs) || 1));
  const maxDelay = Math.max(baseDelay, Math.floor(Number(retryMaxMs) || baseDelay));
  const timers = new Set();
  const active = new Set();
  let closed = false;

  const run = (goalId, context, attempt) => {
    if (closed) return;
    let operation;
    operation = Promise.resolve().then(async () => {
      const resolved = await resolveContext(context);
      const cwd = String(resolved?.cwd || '').trim();
      return requestMemdaData(
        `/api/memda/coding/goals/${encodeURIComponent(goalId)}/recover`,
        { method: 'POST', body: {
          ctmSessionId: context.sessionId,
          reason: context.reason || 'startup_recovery',
          ...(cwd ? { cwd } : {}),
        } },
        10_000,
      );
    }).then(() => {
      registry.takeGoalContinuation(goalId);
    }).catch(() => {
      if (closed) return;
      if (attempt >= attemptLimit) {
        // Release the in-process admission claim after bounded delivery
        // exhaustion. The durable goal row remains the source of truth, so a
        // later recovery scan can safely admit a fresh delivery generation.
        registry.takeGoalContinuation(goalId);
        return;
      }
      const delay = Math.min(maxDelay, baseDelay * (2 ** (attempt - 1)));
      let timer;
      timer = schedule(() => {
        timers.delete(timer);
        run(goalId, context, attempt + 1);
      }, delay);
      timers.add(timer);
      timer?.unref?.();
    }).finally(() => active.delete(operation));
    active.add(operation);
  };

  return {
    dispatch(goalId, context = {}) {
      const cleanGoalId = String(goalId || '').trim();
      if (closed || !cleanGoalId || !registry.enqueueGoalContinuation(cleanGoalId, context)) return false;
      run(cleanGoalId, context, 1);
      return true;
    },
    async drain() {
      while (active.size) await Promise.allSettled(Array.from(active));
    },
    close() {
      if (closed) return;
      closed = true;
      for (const timer of timers) clearSchedule(timer);
      timers.clear();
    },
  };
}

module.exports = { createRuntimeGoalContinuationDispatcher, resolveStartupTaskContext };
