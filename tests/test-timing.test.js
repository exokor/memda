'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cpuMsOf, cpuMsOfAsync } = require('../tools/test-timing');

// Spin until this process has used `ms` of CPU, so the measured value is CPU time, not wall time.
// Returns the CPU ms the burn itself measured.
function burnCpu(ms) {
  const start = process.cpuUsage();
  let sink = 0;
  for (;;) {
    for (let i = 0; i < 10000; i += 1) sink += Math.sqrt(i);
    const used = process.cpuUsage(start);
    const usedMs = (used.user + used.system) / 1000;
    if (usedMs >= ms && sink >= 0) return usedMs;
  }
}

// cpuMsOf's window starts before and ends after the burn's own process.cpuUsage window, so it reports
// at least what the burn measured. That containment holds on any host; an upper bound would not.
test('cpuMsOf reports at least the CPU time its function used and returns the result', () => {
  let burned = 0;
  const { result, cpuMs } = cpuMsOf(() => {
    burned = burnCpu(50);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.ok(cpuMs >= burned, `cpuMs ${cpuMs} < burned ${burned}`);
});

test('cpuMsOfAsync awaits the function and reports at least its CPU time', async () => {
  let burned = 0;
  const { result, cpuMs } = await cpuMsOfAsync(async () => {
    await Promise.resolve();
    burned = burnCpu(50);
    return 7;
  });
  assert.equal(result, 7);
  assert.ok(cpuMs >= burned, `cpuMs ${cpuMs} < burned ${burned}`);
});
