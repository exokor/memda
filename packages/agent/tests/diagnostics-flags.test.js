'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const flags = require('../lib/diagnostics-flags');
const { startConfiguredRotatingCpuProfiler } = require('../lib/rotating-cpu-profiler');

test('forensic event-loop monitoring is on even when verbose diagnostics are off', () => {
  assert.equal(flags.runtimeDiagnosticsEnabled({}), false);
  assert.deepEqual(flags.flagSnapshot({}), {
    runtime_diagnostics: false,
    event_loop_monitor: true,
    runtime_event_ledger: false,
    boot_profile: false,
    perf_logs: false,
    process_inventory: false,
  });
});

test('runtime diagnostics bundle enables sub-monitors by default', () => {
  const env = { MEMDA_RUNTIME_DIAGNOSTICS: '1' };
  assert.deepEqual(flags.flagSnapshot(env), {
    runtime_diagnostics: true,
    event_loop_monitor: true,
    runtime_event_ledger: true,
    boot_profile: true,
    perf_logs: true,
    process_inventory: false,
  });
});

test('sub-monitor flags can disable individual collectors', () => {
  const env = {
    MEMDA_RUNTIME_DIAGNOSTICS: '1',
    MEMDA_EVENT_LOOP_MONITOR: '0',
    MEMDA_RUNTIME_EVENT_LEDGER: 'false',
    MEMDA_BOOT_PROFILE: 'off',
    MEMDA_PERF_LOGS: 'no',
  };
  assert.equal(flags.runtimeDiagnosticsEnabled(env), true);
  assert.equal(flags.eventLoopMonitorEnabled(env), false);
  assert.equal(flags.runtimeEventLedgerEnabled(env), false);
  assert.equal(flags.bootProfileEnabled(env), false);
  assert.equal(flags.perfLogsEnabled(env), false);
});

test('process inventory requires explicit opt-in on top of runtime diagnostics', () => {
  assert.equal(flags.processInventoryEnabled({ MEMDA_RUNTIME_DIAGNOSTICS: '1' }), false);
  assert.equal(flags.processInventoryEnabled({
    MEMDA_RUNTIME_DIAGNOSTICS: '1',
    MEMDA_PROCESS_INVENTORY: '1',
  }), true);
});

test('configured CPU profiler does not construct an inspector session when runtime diagnostics are off', async () => {
  let constructed = 0;
  const profiler = await startConfiguredRotatingCpuProfiler({
    env: {},
    createProfiler: () => { constructed += 1; return { start: async () => {} }; },
  });
  assert.equal(profiler, null);
  assert.equal(constructed, 0);
});
