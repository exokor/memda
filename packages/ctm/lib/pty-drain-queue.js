'use strict';

function positiveInt(value, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function createPtyDrainQueue(options = {}) {
  const sliceChars = positiveInt(options.sliceChars, 16 * 1024);
  const maxChars = positiveInt(options.maxChars, 4 * 1024 * 1024);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const onEvict = typeof options.onEvict === 'function' ? options.onEvict : () => {};
  const onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : () => {};
  const chunks = [];
  let queuedChars = 0;

  function take(max = sliceChars) {
    if (!queuedChars) return '';
    const parts = [];
    let taken = 0;
    while (chunks.length && taken < max) {
      const next = chunks[0];
      const remaining = max - taken;
      if (next.length <= remaining) {
        parts.push(next);
        chunks.shift();
        taken += next.length;
        queuedChars -= next.length;
      } else {
        parts.push(next.slice(0, remaining));
        chunks[0] = next.slice(remaining);
        taken += remaining;
        queuedChars -= remaining;
      }
    }
    return parts.join('');
  }

  function push(value) {
    const text = String(value || '');
    if (!text) return { evictedChars: 0, queuedChars };
    chunks.push(text);
    queuedChars += text.length;
    let evictedChars = 0;
    const evicted = [];
    while (queuedChars > maxChars) {
      const part = take(Math.min(sliceChars, queuedChars - maxChars));
      if (!part) break;
      evicted.push(part);
      evictedChars += part.length;
    }
    if (evictedChars) {
      onEvict(evicted.join(''));
      onDiagnostic({ evictedChars, queuedChars });
    }
    return { evictedChars, queuedChars };
  }

  function drain({ process, force = false, budgetMs = 8 } = {}) {
    if (typeof process !== 'function') throw new TypeError('process is required');
    const started = now();
    let processed = 0;
    while (queuedChars > 0) {
      if (!force && processed > 0 && now() - started >= budgetMs) break;
      const chunk = take(sliceChars);
      if (!chunk) break;
      process(chunk);
      processed += 1;
    }
    return { processed, queuedChars };
  }

  return {
    drain,
    push,
    take,
    get queuedChars() { return queuedChars; },
  };
}

module.exports = { createPtyDrainQueue };
