'use strict';

function deadlineBudgetMs(expectedMs, options = {}) {
  if (typeof options === 'number') {
    return Math.max(options, Number(expectedMs || 0) * 8);
  }
  const opClass = String(options.opClass || 'interactive');
  const defaultFloor = opClass === 'bulk'
    ? Number(process.env.CTM_DB_OWNER_BULK_DEADLINE_MS) || 10_000
    : (opClass === 'background' ? 30_000 : 60_000);
  const minimumMs = Math.max(1, Number(options.minimumMs) || defaultFloor);
  return Math.max(minimumMs, Number(expectedMs || 0) * 8);
}

function runWithAsyncDeadline({
  op,
  expectedMs,
  body,
  dispatchStack = '',
  onDeadline = null,
  minimumMs,
  opClass = 'interactive',
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let result;
  try {
    result = body();
  } catch (error) {
    return Promise.reject(error);
  }
  if (!result || typeof result.then !== 'function') return Promise.resolve(result);

  const budgetMs = deadlineBudgetMs(expectedMs, { minimumMs, opClass });
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimer(() => {
      const error = new Error(`DB owner operation deadline exceeded: ${op}`);
      error.code = 'OP_DEADLINE';
      error.op = op;
      error.dispatchStack = dispatchStack;
      error.expectedMs = expectedMs;
      error.budgetMs = budgetMs;
      try { onDeadline?.(error); } catch {}
      reject(error);
    }, budgetMs);
    timer?.unref?.();
  });
  return Promise.race([Promise.resolve(result), deadline]).finally(() => {
    if (timer) clearTimer(timer);
  });
}

module.exports = { deadlineBudgetMs, runWithAsyncDeadline };
