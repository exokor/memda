'use strict';

// The peak sampler must (a) see a real
// allocation, so the bounded-memory assertion measures something live rather than a constant, and
// (b) fail loudly -- never fall back to RSS -- when a Darwin footprint sample cannot be parsed.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPeakMemorySampler, measureInFreshProcess } = require('./helpers/process-footprint');

const MIB = 1 << 20;
const isDarwin = process.platform === 'darwin';
// Non-Darwin hosts have no /usr/bin/footprint, so the failure-path case is skipped with its reason.
const darwinOnly = isDarwin ? undefined : 'darwin only: exercises the macOS footprint sampler';

let tmpDir;
before(async () => {
  tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'process-footprint-test-'));
});
after(async () => {
  await fs.promises.rm(tmpDir, { recursive: true, force: true });
});

test('metric and default interval follow the platform', () => {
  assert.equal(createPeakMemorySampler({ platform: 'darwin' }).metric, 'phys_footprint');
  assert.equal(createPeakMemorySampler({ platform: 'darwin' }).intervalMs, 250);
  assert.equal(createPeakMemorySampler({ platform: 'linux' }).metric, 'rss');
  assert.equal(createPeakMemorySampler({ platform: 'linux' }).intervalMs, 50);
  assert.equal(createPeakMemorySampler({ platform: 'linux', intervalMs: 7 }).intervalMs, 7);
});

// Measured in a FRESH child process (measureInFreshProcess, tests/helpers/process-footprint.js): inside a
// long-lived test bundle a reused allocator cache under-reads growth.
test('a 64 MiB held allocation raises growthBytes by at least 48 MiB', async () => {
  const result = await measureInFreshProcess(64 * MIB, { intervalMs: isDarwin ? 100 : 25 });
  const growthMiB = result.growthBytes / MIB;
  console.log(`footprint metric=${result.metric} growthMiB=${growthMiB.toFixed(1)} samples=${result.samples}`);
  assert.ok(result.samples >= 2, `expected the baseline plus a final sample, got ${result.samples}`);
  assert.ok(result.peakBytes >= result.baselineBytes, 'peak must never be below the baseline');
  assert.ok(growthMiB >= 48, `${result.metric} growth ${growthMiB.toFixed(1)} MiB, expected >= 48 MiB`);
});

// Fresh process too: measured in-process inside a unit bundle, the same held allocation reads far
// less rss growth than the fresh-process case -- the allocation reused pages an earlier bundle
// member left resident, exactly the signature that moved the test above.
test('a non-darwin platform keeps the rss metric and still sees the allocation', async () => {
  const result = await measureInFreshProcess(64 * MIB, { platform: 'linux', intervalMs: 25 });
  assert.equal(result.metric, 'rss');
  assert.ok(result.samples >= 2, `expected the baseline plus a final sample, got ${result.samples}`);
  assert.ok(result.growthBytes / MIB >= 32, `rss growth ${(result.growthBytes / MIB).toFixed(1)} MiB, expected >= 32 MiB`);
});

test('a Darwin footprint sample that does not parse rejects with "footprint unavailable"', { skip: darwinOnly }, async () => {
  const fakeBin = path.join(tmpDir, 'fake-footprint-nonjson');
  // The sampler invokes `[--noCategories, -j, <file>, -p, <pid>]`, so $3 is the -j target file.
  await fs.promises.writeFile(fakeBin, '#!/bin/sh\nprintf "not json" > "$3"\n');
  await fs.promises.chmod(fakeBin, 0o755);
  const sampler = createPeakMemorySampler({ footprintBin: fakeBin, intervalMs: 20 });
  await sampler.start();
  await assert.rejects(sampler.stop(), /footprint unavailable/);
});

test('a Darwin footprint binary that cannot run rejects with "footprint unavailable"', { skip: darwinOnly }, async () => {
  const sampler = createPeakMemorySampler({ footprintBin: path.join(tmpDir, 'no-such-footprint-bin'), intervalMs: 20 });
  await sampler.start();
  await assert.rejects(sampler.stop(), /footprint unavailable/);
});
