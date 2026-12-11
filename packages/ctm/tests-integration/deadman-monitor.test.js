'use strict';

// Characterization test for lib/deadman-monitor.js (watchdog quintet). This module
// owns NO timer of its own — buildDeadManStatus() is a pure function of env + an on-disk status
// file, polled externally (there is no setInterval/setTimeout here to migrate onto
// lib/kernel/deadline-registry). This test pins that pure behavior so any future change that
// tries to fold timer logic in here doesn't silently change the status verdicts below.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildDeadManStatus, deadManStatusFile, readDeadManLastCheck } = require('../lib/deadman-monitor');

test('deadman-monitor: disabled when no URL/webhook configured -> status "planned", ok true', () => {
  const status = buildDeadManStatus({ env: {}, lastCheck: null });
  assert.equal(status.enabled, false);
  assert.equal(status.status, 'planned');
  assert.equal(status.ok, true);
});

test('deadman-monitor: enabled with no prior check -> status "warning"', () => {
  const status = buildDeadManStatus({ env: { CTM_DEADMAN_ENABLED: '1' }, lastCheck: null });
  assert.equal(status.enabled, true);
  assert.equal(status.status, 'warning');
  assert.equal(status.ok, false);
});

test('deadman-monitor: enabled with a fresh ok check -> status "ready"', () => {
  const status = buildDeadManStatus({
    env: { CTM_DEADMAN_ENABLED: '1', CTM_DEADMAN_INTERVAL_SECONDS: '300' },
    lastCheck: { ok: true, checkedAt: new Date().toISOString() },
  });
  assert.equal(status.status, 'ready');
  assert.equal(status.ok, true);
  assert.equal(status.stale, false);
});

test('deadman-monitor: a failing lastCheck -> status "alerting" regardless of staleness', () => {
  const status = buildDeadManStatus({
    env: { CTM_DEADMAN_ENABLED: '1' },
    lastCheck: { ok: false, checkedAt: new Date().toISOString(), error: 'boom' },
  });
  assert.equal(status.status, 'alerting');
  assert.equal(status.ok, false);
  assert.equal(status.lastCheck.error, 'boom');
});

test('deadman-monitor: a stale-but-previously-ok check -> status "warning"', () => {
  const staleAt = new Date(Date.now() - 20 * 60 * 1000).toISOString(); // 20min ago
  const status = buildDeadManStatus({
    env: { CTM_DEADMAN_ENABLED: '1', CTM_DEADMAN_INTERVAL_SECONDS: '300' }, // stale past 2*300+60=660s
    lastCheck: { ok: true, checkedAt: staleAt },
  });
  assert.equal(status.stale, true);
  assert.equal(status.status, 'warning');
});

test('deadman-monitor: intervalSeconds is floored at 30', () => {
  const status = buildDeadManStatus({ env: { CTM_DEADMAN_ENABLED: '1', CTM_DEADMAN_INTERVAL_SECONDS: '1' }, lastCheck: null });
  assert.equal(status.intervalSeconds, 30);
});

test('deadman-monitor: readDeadManLastCheck reads a real status file and tolerates a missing one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deadman-monitor-test-'));
  const file = path.join(dir, 'status.json');
  assert.equal(readDeadManLastCheck({ filePath: file }), null, 'missing file -> null, no throw');
  fs.writeFileSync(file, JSON.stringify({ ok: true, checkedAt: '2026-01-01T00:00:00.000Z' }));
  const parsed = readDeadManLastCheck({ filePath: file });
  assert.equal(parsed.ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deadman-monitor: deadManStatusFile honors CTM_DEADMAN_STATUS_FILE override', () => {
  const override = '/tmp/custom-deadman-status.json';
  assert.equal(deadManStatusFile({ CTM_DEADMAN_STATUS_FILE: override }), override);
});
