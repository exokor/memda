'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  HostPressureSampler,
  classifyHostPressure,
  parseMemoryPressure,
  parsePageouts,
  parseSwapouts,
  parseSwapUsage,
} = require('../lib/host-pressure');
const { ResourceGovernor } = require('../lib/resource-governor');

test('host pressure maps kernel and sustained pageouts to ordered levels', () => {
  assert.equal(classifyHostPressure({ kernelLevel: 4 }), 'critical');
  assert.equal(classifyHostPressure({ kernelLevel: 2 }), 'hard');
  // Swap used/total alone never raises the level (total is a since-boot high-water mark).
  assert.equal(
    classifyHostPressure({ kernelLevel: 1, swapUsedPct: 99, pageoutSustainedSamples: 0 }),
    'ok',
  );
  assert.equal(classifyHostPressure({ kernelLevel: 1, pageoutSustainedSamples: 6 }), 'hard');
  assert.equal(classifyHostPressure({ kernelLevel: 1, pageoutSustainedSamples: 3 }), 'soft');
  // kernel level 2 alone suffices for hard, even with swap at 0.
  assert.equal(
    classifyHostPressure({ kernelLevel: 2, pageoutSustainedSamples: 0, swapUsedPct: 0 }),
    'hard',
  );
});

test('host pressure parsers preserve Darwin kernel and swap semantics', () => {
  assert.equal(parseMemoryPressure('4\n'), 4);
  assert.equal(parseMemoryPressure('System-wide memory free percentage: 20%'), 2);
  assert.equal(parseMemoryPressure('System-wide memory free percentage: 55%'), 1);
  assert.deepEqual(
    parseSwapUsage('total = 4096.00M  used = 3072.00M  free = 1024.00M'),
    { totalBytes: 4_294_967_296, usedBytes: 3_221_225_472, usedPct: 75 },
  );
  assert.equal(parsePageouts('Pages pageouts: 1,234.'), 1234);
  assert.equal(parseSwapouts('Swapouts:                                    16137101.'), 16137101);
  assert.equal(parseSwapouts(''), null);
});

test('sampler caches an off-loop Darwin snapshot and tracks pageout/swapout streaks', async () => {
  let now = 1_000;
  let pageouts = 10;
  let swapouts = 100;
  const calls = [];
  const exec = async (command) => {
    calls.push(command);
    if (command.endsWith('sysctl')) {
      if (calls.filter((item) => item.endsWith('sysctl')).length % 2 === 1) return { stdout: '1\n' };
      return { stdout: 'total = 100.00M  used = 70.00M  free = 30.00M' };
    }
    if (command.endsWith('vm_stat')) return { stdout: `Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages pageouts: ${pageouts}.\nSwapouts: ${swapouts}.\n` };
    throw new Error(`unexpected command ${command}`);
  };
  const sampler = new HostPressureSampler({ exec, now: () => now, platform: 'darwin', intervalMs: 15_000 });

  const first = await sampler.sample();
  assert.equal(first.level, 'ok');
  assert.equal(first.swapUsedPct, 70);
  assert.equal(first.swapUsedBytes, 73_400_320);
  assert.equal(first.swapTotalBytes, 104_857_600);
  assert.equal(first.swapouts, 100);
  assert.equal(first.swapoutsDelta, null);
  assert.equal(first.pageoutSustainedSamples, 0);

  now += 15_000;
  pageouts += 5;
  swapouts += 7;
  const second = await sampler.sample();
  assert.equal(second.pageoutSustainedSamples, 1);
  assert.equal(second.swapouts, 107);
  assert.equal(second.swapoutsDelta, 7);
  assert.deepEqual(sampler.getHostPressure(), second);
});

test('governor acquire reads only the cached host snapshot', () => {
  let reads = 0;
  const sampler = {
    getHostPressure() {
      reads += 1;
      return { level: 'ok', sampledAt: 123 };
    },
  };
  const governor = new ResourceGovernor({
    hostPressureProvider: () => sampler.getHostPressure(),
    pressureProvider: () => ({ rssBytes: 100 }),
  });
  const lease = governor.acquire({ criticality: 'interactive', heavy: false, name: 'cached-only' });
  lease.release();
  assert.equal(reads, 1);
});
