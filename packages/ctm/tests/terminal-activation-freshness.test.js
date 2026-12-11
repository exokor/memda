'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hotTerminalReuseDecision } = require('../public/js/state-sync-client');

test('catch-up debt rejects otherwise reusable hot terminal content', () => {
  assert.deepEqual(hotTerminalReuseDecision({
    needsDeltaCatchup: true,
    needsAuthoritativeSnapshot: false,
    serverDroppedOutput: false,
    queueTruncated: false,
  }), { reusable: false, reason: 'delta-catchup-required' });
});

test('healthy hot terminal without freshness debt remains eligible for existing reuse proofs', () => {
  assert.deepEqual(hotTerminalReuseDecision({
    needsDeltaCatchup: false,
    needsAuthoritativeSnapshot: false,
    serverDroppedOutput: false,
    queueTruncated: false,
  }), { reusable: true, reason: 'freshness-clear' });
});

test('hot terminal whose local grid diverged from the authoritative frame grid is not reusable', () => {
  assert.deepEqual(hotTerminalReuseDecision({
    terminalGrid: { cols: 197, rows: 47 },
    authoritativeGrid: { cols: 80, rows: 24 },
  }), { reusable: false, reason: 'authoritative-grid-mismatch' });
});

test('matching or not-yet-known authoritative grids preserve hot reuse', () => {
  assert.deepEqual(hotTerminalReuseDecision({
    terminalGrid: { cols: 80, rows: 24 },
    authoritativeGrid: { cols: 80, rows: 24 },
  }), { reusable: true, reason: 'freshness-clear' });
  assert.deepEqual(hotTerminalReuseDecision({
    terminalGrid: { cols: 197, rows: 47 },
  }), { reusable: true, reason: 'freshness-clear' });
});

test('authoritative recovery and truncated queues remain hard blockers', () => {
  assert.deepEqual(hotTerminalReuseDecision({ needsAuthoritativeSnapshot: true }), {
    reusable: false,
    reason: 'authoritative-snapshot-required',
  });
  assert.deepEqual(hotTerminalReuseDecision({ serverDroppedOutput: true }), {
    reusable: false,
    reason: 'authoritative-snapshot-required',
  });
  assert.deepEqual(hotTerminalReuseDecision({ queueTruncated: true }), {
    reusable: false,
    reason: 'queue-truncated',
  });
});
