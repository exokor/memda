'use strict';

// Report-only server-side companion to the client wheel-gesture-summary. Samples the
// gap between a pure mouse-report input batch (a wheel forward, per isPureMouseReportInput) and
// the FIRST PTY output chunk that follows it for the same session -- the server-side half of the
// round trip the client's rttP50/rttP99 measures from send to xterm apply. Pure and side-effect
// free beyond the injected `record` callback: never writes to the PTY, never changes what onInput/
// onOutput's callers do with their return value (both are void), never retries or heals anything.

const DEFAULT_MIN_INTERVAL_MS = 300;
const DEFAULT_MAX_PENDING = 500;

function createWheelRttSampler({ now, record, minIntervalMs = DEFAULT_MIN_INTERVAL_MS, maxPending = DEFAULT_MAX_PENDING, isPureMouseReportInput: isPureMouseReportInputArg } = {}) {
  const nowFn = typeof now === 'function' ? now : Date.now;
  const recordFn = typeof record === 'function' ? record : () => {};
  const isPureMouseReportInputFn = typeof isPureMouseReportInputArg === 'function'
    ? isPureMouseReportInputArg
    : require('../public/js/mouse-input-class').isPureMouseReportInput;

  // sessionId -> { recvAt, reportsInBatch, lastSampleAt }
  const pending = new Map();
  const lastSampleAt = new Map();

  function evictOldestIfOverCap() {
    if (pending.size <= maxPending) return;
    const oldestKey = pending.keys().next().value;
    if (oldestKey !== undefined) pending.delete(oldestKey);
  }

  function onInput(sessionId, data) {
    const id = String(sessionId || '');
    if (!id) return;
    if (!isPureMouseReportInputFn(data)) return;
    if (pending.has(id)) return; // a sample is already in flight for this session
    const last = lastSampleAt.has(id) ? lastSampleAt.get(id) : -Infinity;
    const nowMs = nowFn();
    if (nowMs - last < minIntervalMs) return;
    pending.set(id, { recvAt: nowMs, reportsInBatch: _countReports(data) });
    lastSampleAt.set(id, nowMs);
    evictOldestIfOverCap();
  }

  function onOutput(sessionId) {
    const id = String(sessionId || '');
    if (!id) return;
    const sample = pending.get(id);
    if (!sample) return;
    pending.delete(id);
    const recvToFirstOutputMs = Math.max(0, nowFn() - sample.recvAt);
    recordFn(id, 'wheel-rtt-split', {
      recvToFirstOutputMs,
      reportsInBatch: sample.reportsInBatch,
    });
  }

  function _countReports(data) {
    // isPureMouseReportInput already proved `data` is one-or-more full reports of a single
    // encoding; count them the same cheap way mouse-input-class's countMouseReports does.
    const matches = String(data || '').match(/\x1b\[(?:<\d+;\d+;\d+[Mm]|\d+;\d+;\d+M|M[\s\S]{3})/g);
    return matches ? matches.length : 0;
  }

  return { onInput, onOutput };
}

module.exports = { createWheelRttSampler };
