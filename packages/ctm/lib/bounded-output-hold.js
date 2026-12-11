'use strict';

function createBoundedOutputHold(options = {}) {
  const delayMs = Math.max(1, Number(options.delayMs) || 250);
  const releaseOutput = typeof options.release === 'function' ? options.release : () => false;
  const schedule = typeof options.schedule === 'function' ? options.schedule : setTimeout;
  const cancel = typeof options.cancel === 'function' ? options.cancel : clearTimeout;
  const defaultReason = String(options.reason || 'bounded-hold-ceiling');
  let buffer = '';
  let timer = null;

  function release(reason = defaultReason) {
    if (timer) cancel(timer);
    timer = null;
    if (!buffer) return false;
    const data = buffer;
    buffer = '';
    return releaseOutput(data, reason) !== false;
  }

  function append(value) {
    const data = String(value || '');
    if (!data) return false;
    buffer += data;
    if (!timer) {
      timer = schedule(() => {
        timer = null;
        release(defaultReason);
      }, delayMs);
      timer?.unref?.();
    }
    return true;
  }

  return {
    append,
    release,
    get bufferedChars() { return buffer.length; },
  };
}

module.exports = { createBoundedOutputHold };
