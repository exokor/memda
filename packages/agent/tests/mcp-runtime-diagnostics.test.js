'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { McpRuntimeDiagnostics } = require('../lib/mcp-runtime-diagnostics');

test('records startup phases with bounded dimensions and exact aggregate counts', () => {
  let now = 100;
  const diagnostics = new McpRuntimeDiagnostics({ now: () => now });
  now = 108;
  diagnostics.recordPhase('stdin_ready', { durationMs: 8, outcome: 'success' });
  now = 112;
  diagnostics.recordPhase('initialize_received', {
    durationMs: 12,
    method: 'initialize',
    outcome: 'success',
    protocol: '2025-06-18',
  });
  diagnostics.recordPhase('proxy_connect', {
    durationMs: 3,
    method: 'tools/call',
    outcome: 'success',
    breakerState: 'closed',
  });
  diagnostics.recordPhase('proxy_connect', {
    durationMs: 9,
    method: 'secret-user-query',
    outcome: 'invented-outcome',
    protocol: 'private-protocol',
    breakerState: 'invented-state',
  });

  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.phases.process_spawn.count, 1);
  assert.equal(snapshot.phases.proxy_connect.count, 2);
  assert.equal(snapshot.phases.proxy_connect.total_ms, 12);
  assert.equal(snapshot.phases.proxy_connect.max_ms, 9);
  assert.equal(snapshot.phases.proxy_connect.by_outcome.success, 1);
  assert.equal(snapshot.phases.proxy_connect.by_outcome.other, 1);
  assert.equal(snapshot.last.method_class, 'other');
  assert.equal(snapshot.last.protocol, 'other');
  assert.equal(snapshot.last.breaker_state, 'unknown');
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-user-query|private-protocol|invented/);
});

test('unknown phases collapse into one bounded bucket', () => {
  const diagnostics = new McpRuntimeDiagnostics();
  for (let index = 0; index < 1000; index += 1) {
    diagnostics.recordPhase(`private-${index}`, { method: `private-${index}` });
  }
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.phases.other.count, 1000);
  assert.ok(Object.keys(snapshot.phases).length <= 2);
});

test('aggregate duration remains exact after the per-event duration ceiling', () => {
  let now = 0;
  const diagnostics = new McpRuntimeDiagnostics({ now: () => now });
  now = 60 * 60 * 1000;
  diagnostics.recordPhase('completion', { durationMs: 15 * 60 * 1000, outcome: 'success' });
  diagnostics.recordPhase('completion', { durationMs: 15 * 60 * 1000, outcome: 'success' });

  const snapshot = diagnostics.snapshot();
  const completion = snapshot.phases.completion;
  assert.equal(completion.count, 2);
  assert.equal(completion.max_ms, 15 * 60 * 1000);
  assert.equal(completion.total_ms, 30 * 60 * 1000);
  assert.equal(snapshot.uptime_ms, 60 * 60 * 1000);
});
