'use strict';

// The one sink a feature registry's
// drift counter publishes to. Same idiom as packages/agent/lib/kernel/diag-retry.js's
// `memda.retry` channel — Node's built-in `diagnostics_channel` (no
// OpenTelemetry / bundler dependency) plus a small
// bounded in-memory ring so tests and diagnostics endpoints can read recent
// drift back without wiring a subscriber first.
//
// A "drift" is a non-removed registry entry whose resolved effective value
// differs from its declared default (`entry.defaultOn` / `entry.default`) —
// i.e. an operator has overridden a flag away from its shipped polarity.
// registry.emitDrift(reporter) (tools/lib-feature-registry-core.js) calls
// `reporter.count('feature.drift', { env, value })` once per drifted entry;
// this module's `driftReporter` is the sanctioned reporter to pass it.

const diagnostics_channel = require('diagnostics_channel');

const CHANNEL_NAME = 'feature.drift';
const RING_CAP = 500;

const channel = diagnostics_channel.channel(CHANNEL_NAME);
const ring = [];

function recordDrift(fields = {}) {
  const record = {
    env: fields.env ? String(fields.env) : 'unknown',
    value: fields.value,
    ts: Date.now(),
  };
  ring.push(record);
  if (ring.length > RING_CAP) ring.shift();
  if (channel.hasSubscribers) channel.publish(record);
  return record;
}

// Adapter matching the { count(name, fields) } shape registry.emitDrift()
// expects — `name` is always 'feature.drift' for this sink (registerFeature
// only calls emitDrift with drift events), kept as a parameter for parity
// with other counters/reporters in the codebase rather than assumed.
const driftReporter = {
  count(name, fields) {
    if (name !== 'feature.drift') return;
    recordDrift(fields);
  },
};

function getDriftRecords() {
  return ring.slice();
}

// Test-only: clear the ring between test files so counts don't bleed across
// tests sharing this process-level singleton.
function __clearDriftRecords() {
  ring.length = 0;
}

module.exports = {
  CHANNEL_NAME,
  channel,
  recordDrift,
  driftReporter,
  getDriftRecords,
  __clearDriftRecords,
};
