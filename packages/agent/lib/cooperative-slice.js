'use strict';

// Generic cooperative slicer. Runs `sliceFn` repeatedly, yielding the
// event loop between calls, so a long batch job never holds the brain write lock
// (or blocks the event loop) for longer than one slice at a time. Pure — no DB,
// no filesystem, no process-specific state. See packages/agent/lib/loops/backfill.js:221,242
// for the pre-existing chunked-yield idiom this generalizes.
//
// sliceFn({ deadlineAt }) -> { done: boolean, processed: number } (sync or async).
//   `deadlineAt` is `Date.now() + sliceBudgetMs`, computed fresh before each call —
//   sliceFn MAY use it to decide how much work to do in this slice, but runSliced
//   itself never times out or interrupts a slice; it only decides whether to call
//   sliceFn again and whether to yield first.
//
// Returns { slices, processed, done } once sliceFn reports done:true, maxSlices is
// reached, or sliceFn returns a falsy `done`. Never throws for budget/slice
// exhaustion — a maxSlices cutoff with done:false is a normal, non-error result;
// the caller (e.g. a deferred boot job) is expected to re-invoke/re-arm until done.

function defaultYield() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runSliced(options, sliceFn) {
  if (typeof sliceFn !== 'function') {
    throw new TypeError('runSliced requires a sliceFn(({ deadlineAt }) => { done, processed })');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const sliceBudgetMs = Math.max(0, Number(opts.sliceBudgetMs) || 200);
  const rawMaxSlices = opts.maxSlices;
  const maxSlices = rawMaxSlices === undefined || rawMaxSlices === null || rawMaxSlices === Infinity
    ? Infinity
    : Math.max(0, Number(rawMaxSlices) || 0);
  const yieldFn = typeof opts.yieldFn === 'function' ? opts.yieldFn : defaultYield;

  let slices = 0;
  let processed = 0;
  let done = false;

  while (slices < maxSlices) {
    const deadlineAt = Date.now() + sliceBudgetMs;
    const result = await sliceFn({ deadlineAt });
    slices += 1;
    processed += Number(result?.processed) || 0;
    done = Boolean(result?.done);
    if (done) break;
    if (slices >= maxSlices) break;
    await yieldFn();
  }

  return { slices, processed, done };
}

module.exports = { runSliced, defaultYield };
