'use strict';

function createImageUploadCanary(options = {}) {
  if (typeof options.probe !== 'function') throw new TypeError('probe is required');
  const now = options.now || Date.now;
  const logger = options.logger || console;
  const recordAlert = options.recordAlert || (() => {});
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const startDelayMs = Math.max(0, Number(options.startDelayMs) || 0);
  const intervalMs = Math.max(1, Number(options.intervalMs) || 10 * 60 * 1000);

  let state = {
    state: 'pending',
    code: '',
    reason: '',
    checkedAt: null,
    durationMs: null,
    failingSince: null,
    failingSinceMs: null,
  };
  let inFlight = null;
  let bootTimer = null;
  let intervalTimer = null;

  function status() {
    return { ...state };
  }

  function run() {
    if (inFlight) return inFlight;
    const startedAt = now();
    let probeResult;
    try { probeResult = options.probe(); }
    catch (error) { probeResult = Promise.reject(error); }
    inFlight = Promise.resolve(probeResult)
      .then(() => {
        const durationMs = Math.max(0, Math.round(now() - startedAt));
        state = {
          state: 'healthy',
          code: '',
          reason: '',
          checkedAt: new Date(now()).toISOString(),
          durationMs,
          failingSince: null,
          failingSinceMs: null,
        };
        logger.log(`[img-canary] ok ms=${durationMs}`);
        return status();
      })
      .catch(error => {
        const durationMs = Math.max(0, Math.round(now() - startedAt));
        const code = String(error?.code || 'CTM_IMAGE_CANARY_FAILED');
        const reason = String(error?.message || 'Image upload canary failed').slice(0, 300);
        const at = now();
        const held = state.state === 'failing' && state.failingSinceMs;
        state = {
          state: 'failing',
          code,
          reason,
          checkedAt: new Date(at).toISOString(),
          durationMs,
          failingSince: held ? state.failingSince : new Date(at).toISOString(),
          failingSinceMs: held ? state.failingSinceMs : at,
        };
        logger.error(`[img-canary] failed code=${code} ms=${durationMs} reason=${reason}`);
        try { recordAlert(status()); } catch {}
        return status();
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  }

  function start() {
    if (bootTimer || intervalTimer) return;
    bootTimer = setTimeoutFn(() => run(), startDelayMs);
    intervalTimer = setIntervalFn(() => run(), intervalMs);
    bootTimer?.unref?.();
    intervalTimer?.unref?.();
  }

  function stop() {
    if (bootTimer) clearTimeoutFn(bootTimer);
    if (intervalTimer) clearIntervalFn(intervalTimer);
    bootTimer = null;
    intervalTimer = null;
  }

  return { run, start, status, stop };
}

module.exports = { createImageUploadCanary };
