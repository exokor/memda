'use strict';

function createConversationPublicationBackoff(options = {}) {
  const baseMs = Math.max(250, Number(options.baseMs) || 1000);
  const maxMs = Math.max(baseMs, Number(
    options.maxMs ?? process.env.CTM_CONVERSATION_PUBLICATION_BACKOFF_MAX_MS,
  ) || 30_000);
  const random = typeof options.random === 'function' ? options.random : Math.random;
  let failures = 0;
  let nextAttemptAt = 0;
  let degraded = false;
  let lastDelayMs = 0;

  function recordFailure(now = Date.now()) {
    const nominal = Math.min(maxMs, baseMs * (2 ** Math.min(20, failures)));
    lastDelayMs = Math.min(maxMs, Math.ceil(nominal * (1 + Math.max(0, Math.min(1, random())) * 0.2)));
    failures += 1;
    nextAttemptAt = Number(now) + lastDelayMs;
    return lastDelayMs;
  }

  function recordSuccess() {
    failures = 0;
    nextAttemptAt = 0;
    lastDelayMs = 0;
  }

  function observeDegraded(value, now = Date.now()) {
    const next = value === true;
    if (next === degraded) return { transition: '', degraded };
    degraded = next;
    if (degraded) {
      recordFailure(now);
      return { transition: 'degraded', degraded };
    }
    recordSuccess();
    nextAttemptAt = Number(now);
    return { transition: 'recovered', degraded };
  }

  return {
    canAttempt: (now = Date.now()) => !degraded && Number(now) >= nextAttemptAt,
    observeDegraded,
    recordFailure,
    recordSuccess,
    getStatus: () => ({
      degraded,
      failures,
      nextAttemptAt,
      lastDelayMs,
      maxDelayMs: maxMs,
    }),
  };
}

module.exports = { createConversationPublicationBackoff };
