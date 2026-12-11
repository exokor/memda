'use strict';

// The one sink every kernel retry emits to. Uses
// Node's built-in `diagnostics_channel` (no OpenTelemetry / bundler dependency, per
// anti-goals) plus a small bounded in-memory ring so tests and /healthz-style introspection can
// read recent retries back without wiring a subscriber.
//
// recordRetry({ layer, operation, attempt, delayMs, kind }) is called once per retry (not once
// per attempt — the FIRST attempt is not a retry) by lib/kernel/retry-policy.js's run() loop, and
// by the three delayForAttempt-only engines (job-breaker.js, scheduler.js's two backoff curves,
// idle-poll-backoff.js) at their own retry-scheduling call site, since those three borrow only the
// delay curve and never call run().

const diagnostics_channel = require('diagnostics_channel');

const CHANNEL_NAME = 'memda.retry';
const RING_CAP = 200;

const channel = diagnostics_channel.channel(CHANNEL_NAME);
const ring = [];

function recordRetry({
  layer, operation, attempt, delayMs, kind,
} = {}) {
  const record = {
    layer: layer ? String(layer) : 'unknown',
    operation: operation ? String(operation) : 'unknown',
    attempt: Number.isFinite(Number(attempt)) ? Number(attempt) : 0,
    delayMs: Number.isFinite(Number(delayMs)) ? Number(delayMs) : 0,
    kind: kind ? String(kind) : 'FATAL',
    ts: Date.now(),
  };
  ring.push(record);
  if (ring.length > RING_CAP) ring.shift();
  if (channel.hasSubscribers) channel.publish(record);
  return record;
}

function getRetryRecords() {
  return ring.slice();
}

// Test-only: clear the ring between test files so counts don't bleed across tests sharing this
// process-level singleton.
function __clearRetryRecords() {
  ring.length = 0;
}

module.exports = {
  CHANNEL_NAME,
  channel,
  recordRetry,
  getRetryRecords,
  __clearRetryRecords,
};
