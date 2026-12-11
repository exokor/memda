'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { MicrosoftTunnelWorkerClient } = require('../lib/microsoft-tunnel-worker-client');
const { createTunnelRecoveryLogLatch } = require('../lib/devtunnel-edge-limit');

test('Microsoft tunnel watchdog delegates recovery off the server thread', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _runMicrosoftTunnelRecovery');
  const end = source.indexOf('\nfunction _startMicrosoftTunnelWatchdog', start);
  assert.ok(start >= 0 && end > start);
  const block = source.slice(start, end);
  assert.match(block, /microsoftTunnelWorkerClient\.request\(/);
  assert.doesNotMatch(block, /checkMicrosoftDevTunnelAvailability\s*\(/);
});

test('tunnel worker returns recovery status without running on the caller thread', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tunnel-worker-'));
  const client = new MicrosoftTunnelWorkerClient({ timeoutMs: 5000 });
  try {
    const result = await client.request({ configDir, port: 3456 });
    assert.equal(result.ok, true);
    assert.equal(result.reason, 'not_configured');
  } finally {
    if (client.worker) await client.worker.terminate();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The dedup latch lives in
// lib/devtunnel-edge-limit.js (createTunnelRecoveryLogLatch); server.js only constructs it and
// routes results through it. These unit tests exercise the real shipped latch directly.

test('recovery latch logs a repeated failure once, a changed failure again, and resets on healthy', () => {
  const lines = [];
  const latch = createTunnelRecoveryLogLatch((line) => lines.push(line));
  const failure = { reason: 'public_probe_failed', error: 'tunnel unreachable' };
  // 10 identical failures → exactly ONE log line, labelled with the WATCHDOG reason argument.
  for (let i = 0; i < 10; i += 1) latch.onFailure(failure, 'watchdog');
  assert.deepEqual(lines, ['  Microsoft dev tunnel recovery failed (watchdog): tunnel unreachable']);
  // Same tuple, different watchdog reason label → still silent (dedup is on the result tuple).
  latch.onFailure({ ...failure }, 'startup');
  assert.equal(lines.length, 1, 'the label is not part of the dedup tuple');
  // After onHealthy the same failure is spoken again — now with the new label.
  latch.onHealthy();
  latch.onFailure({ ...failure }, 'startup');
  assert.equal(lines.length, 2, 'after onHealthy the same failure is spoken again');
  assert.equal(lines[1], '  Microsoft dev tunnel recovery failed (startup): tunnel unreachable');
  // A changed error is a new tuple → spoken, with the watchdog reason label.
  latch.onFailure({ reason: 'public_probe_failed', error: 'tunnel unreachable twice' }, 'watchdog');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '  Microsoft dev tunnel recovery failed (watchdog): tunnel unreachable twice');
  // A changed result.reason is a new tuple → spoken too.
  latch.onFailure({ reason: 'restore_failed', error: 'tunnel unreachable twice' }, 'watchdog');
  assert.equal(lines.length, 4);
  assert.equal(lines[3], '  Microsoft dev tunnel recovery failed (watchdog): tunnel unreachable twice');
});

test('recovery latch announces a management backoff or edge block once per condition, not per tick', () => {
  const lines = [];
  const latch = createTunnelRecoveryLogLatch((line) => lines.push(line));
  const retryAt = '2026-10-12T01:00:00.000Z';
  for (let i = 0; i < 10; i += 1) latch.onFailure({ reason: 'management_backoff', retry_at: retryAt }, 'watchdog');
  assert.deepEqual(lines, [`  Microsoft dev tunnel management API rate-limited; backing off until ${retryAt}`]);
  // A moved backoff window (retry_at changed) is a NEW condition and is announced again.
  latch.onFailure({ reason: 'management_backoff', retry_at: '2026-10-12T02:00:00.000Z' }, 'watchdog');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '  Microsoft dev tunnel management API rate-limited; backing off until 2026-10-12T02:00:00.000Z');
  // onHealthy forgets the announced condition.
  latch.onHealthy();
  latch.onFailure({ reason: 'management_backoff', retry_at: retryAt }, 'watchdog');
  assert.equal(lines.length, 3);

  const blockedLines = [];
  const blocked = createTunnelRecoveryLogLatch((line) => blockedLines.push(line));
  for (let i = 0; i < 10; i += 1) {
    blocked.onFailure({ reason: 'tunnel_quota_blocked', edge_block: { kind: 'account_quota', blocked_until: '2026-10-16T03:37:58.000Z' } }, 'watchdog');
  }
  assert.deepEqual(blockedLines, ['  Microsoft dev tunnel blocked by the Dev Tunnels edge (HTTP 429, account_quota) until 2026-10-16T03:37:58.000Z']);
  // A standing-condition announcement does not need result.error; a different condition after
  // it (a generic failure) is a different tuple and is spoken.
  blocked.onFailure({ reason: 'public_probe_failed', error: 'still down' }, 'watchdog');
  assert.equal(blockedLines.length, 2);
  assert.equal(blockedLines[1], '  Microsoft dev tunnel recovery failed (watchdog): still down');
});

test('server recovery routes every result through the latch with the watchdog reason argument', () => {
  // The failure line keeps the ORIGINAL label — the watchdog reason argument
  // ('watchdog'/'startup'/'manual'/'wake-drift') — never result.reason. Guard the wiring.
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _runMicrosoftTunnelRecovery');
  const end = source.indexOf('\nfunction _startMicrosoftTunnelWatchdog', start);
  const block = source.slice(start, end);
  assert.match(block, /microsoftTunnelLogLatch\.onFailure\(result, reason\)/, 'failures pass the watchdog reason argument');
  assert.match(block, /microsoftTunnelLogLatch\.onHealthy\(\)/, 'ok results reset the latch');
});
