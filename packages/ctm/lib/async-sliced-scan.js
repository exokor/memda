'use strict';

const _yieldImmediate = () => new Promise((resolve) => setImmediate(resolve));

async function forEachAsyncSliced(items, visit, options = {}) {
  const values = Array.isArray(items) ? items : [...(items || [])];
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const yieldTick = typeof options.yieldTick === 'function' ? options.yieldTick : _yieldImmediate;
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;
  const sliceMs = Math.max(1, Number(options.sliceMs) || 16);
  let sliceStartedAt = now();

  for (let index = 0; index < values.length; index += 1) {
    if (shouldStop()) break;
    await visit(values[index], index);
    if (index + 1 < values.length && now() - sliceStartedAt >= sliceMs) {
      await yieldTick();
      sliceStartedAt = now();
    }
  }
}

module.exports = { forEachAsyncSliced };
