'use strict';

function createHostOutputBatcher(send, options = {}) {
  if (typeof send !== 'function') throw new TypeError('send is required');
  const maxDelayMs = Math.max(0, Number(options.maxDelayMs) || 8);
  const maxBytes = Math.max(1, Number(options.maxBytes) || 16 * 1024);
  const syncOff = String(options.syncOff || '\x1b[?2026l');
  const schedule = typeof options.schedule === 'function' ? options.schedule : setTimeout;
  const clear = typeof options.clear === 'function' ? options.clear : clearTimeout;
  let buffer = '';
  let timer = null;

  function cancelTimer() {
    if (timer !== null) clear(timer);
    timer = null;
  }

  function deliver(text) {
    if (text) send(text);
  }

  function flush() {
    cancelTimer();
    const text = buffer;
    buffer = '';
    deliver(text);
    return text;
  }

  function arm() {
    if (timer !== null || !buffer) return;
    timer = schedule(() => {
      timer = null;
      flush();
    }, maxDelayMs);
    timer?.unref?.();
  }

  function feed(value) {
    const text = String(value || '');
    if (!text) return;
    buffer += text;
    const completeAt = buffer.lastIndexOf(syncOff);
    if (completeAt >= 0) {
      const end = completeAt + syncOff.length;
      const complete = buffer.slice(0, end);
      buffer = buffer.slice(end);
      cancelTimer();
      deliver(complete);
    }
    if (Buffer.byteLength(buffer, 'utf8') >= maxBytes) flush();
    else arm();
  }

  return { feed, flush, pending: () => buffer };
}

module.exports = { createHostOutputBatcher };
