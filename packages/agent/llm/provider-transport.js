'use strict';

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_REQUEST_DEADLINE_MS = 600_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function normalizeBound(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), MAX_TIMER_DELAY_MS));
}

function resolveTransportBounds(provider, opts = {}) {
  const idleTimeoutMs = normalizeBound(
    opts.idleTimeoutMs
      ?? process.env.MEMDA_IDLE_TIMEOUT_MS
      // Deprecated compatibility alias. Prefer MEMDA_IDLE_TIMEOUT_MS.
      ?? process.env.MEMDA_STREAM_STALL_MS,
    DEFAULT_IDLE_TIMEOUT_MS,
  );
  const requestDeadlineMs = normalizeBound(
    opts.requestDeadlineMs ?? process.env.MEMDA_REQUEST_DEADLINE_MS,
    DEFAULT_REQUEST_DEADLINE_MS,
  );
  const nativeStreaming = provider?.capabilities?.streaming === true
    && provider?.chatStream?.synthetic !== true;
  return nativeStreaming
    ? { mode: 'stream', idleTimeoutMs, requestDeadlineMs: null }
    : { mode: 'blocking', idleTimeoutMs: null, requestDeadlineMs };
}

module.exports = {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_DEADLINE_MS,
  resolveTransportBounds,
};
