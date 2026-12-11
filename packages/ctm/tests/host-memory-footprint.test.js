'use strict';

// Two pure contracts:
//
//   * the vm_stat -> host memory mapping (a synthetic sample as the golden fixture, plus the
//     missing-compressor case that must report null, never the legacy number), and
//   * the deduped CTM footprint the sampler rolls up over the server pid, the session resource roots
//     and the platform roles.
//
// Everything here is pure: no clock, no /proc, no ps, no footprint spawn. The sampler's process
// table and (for the record() half) host-stats' readers are injected fixtures.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  SessionResourceSampler,
  hostMemoryFromVmStat,
  parseProcessTable,
  rollupProcessRoots,
} = require('../lib/session-resource-sampler');
const { createHostStats } = require('../lib/host-stats');

const PAGE_SIZE = 16384;
const GIB = 1024 ** 3;

// A synthetic macOS `vm_stat` sample (page size 16384). The used sum is active + wired down +
// occupied by compressor; inactive is the reclaimable pool.
const VM_STAT_FIXTURE = [
  'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
  'Pages free:                               200000.',
  'Pages active:                            1000000.',
  'Pages inactive:                           500000.',
  'Pages speculative:                         40000.',
  'Pages throttled:                               0.',
  'Pages wired down:                         300000.',
  'Pages purgeable:                           50000.',
  'File-backed pages:                        800000.',
  'Anonymous pages:                          900000.',
  'Pages stored in compressor:               700000.',
  'Pages occupied by compressor:             400000.',
].join('\n');

// The same sample with the compressor line dropped: a partial read must degrade to null, never to a
// plausible-but-wrong headline (that overlap warning is why a "used" number here would be a lie).
const VM_STAT_NO_COMPRESSOR = VM_STAT_FIXTURE.split('\n')
  .filter(line => !/occupied by compressor/.test(line))
  .join('\n');

describe('vm_stat host memory (/b/f)', () => {
  test('memoryInUseBytes is active + wired + compressor, memoryReclaimableBytes is inactive', () => {
    const host = hostMemoryFromVmStat(VM_STAT_FIXTURE, '');
    assert.strictEqual(host.memoryInUseBytes, (1_000_000 + 300_000 + 400_000) * PAGE_SIZE);
    assert.strictEqual(host.memoryInUseBytes, 1_700_000 * PAGE_SIZE);
    assert.strictEqual(host.memoryReclaimableBytes, 500_000 * PAGE_SIZE);
  });

  test('every legacy field keeps today\'s exact value (freeze, golden)', () => {
    // Computed once from an earlier implementation of hostMemoryFromVmStat and hard-coded:
    // resident = active + inactive + wired + compressor + (free + speculative) = 2,440,000 pages.
    const host = hostMemoryFromVmStat(VM_STAT_FIXTURE, '');
    assert.deepStrictEqual(host, {
      memoryUsedBytes: 36_044_800_000,   // active + inactive + wired + compressor pages
      memoryTotalBytes: 39_976_960_000,  // resident pages
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      swapUsedFrac: 0,
      freeBytes: 3_932_160_000,          // free + speculative pages
      inactiveBytes: 8_192_000_000,      // inactive pages
      memoryInUseBytes: 27_852_800_000,
      memoryReclaimableBytes: 8_192_000_000,
    });
  });

  test('a missing bucket is null, never 0 — for each of the three lines needs', () => {
    for (const missing of ['Pages active:', 'Pages wired down:', 'Pages occupied by compressor:']) {
      assert.ok(VM_STAT_FIXTURE.includes(missing), `sanity: ${missing} is in the fixture`);
      const text = VM_STAT_FIXTURE.split('\n').filter(line => !line.startsWith(missing)).join('\n');
      assert.strictEqual(hostMemoryFromVmStat(text, '').memoryInUseBytes, null, missing);
    }
    // inactive missing ⇒ reclaimable is null; the rest of the object is unaffected.
    const noInactive = VM_STAT_FIXTURE.split('\n').filter(line => !line.startsWith('Pages inactive:')).join('\n');
    const host = hostMemoryFromVmStat(noInactive, '');
    assert.strictEqual(host.memoryReclaimableBytes, null);
    assert.strictEqual(host.memoryInUseBytes, 1_700_000 * PAGE_SIZE);
  });

  test('a vm_stat missing the compressor line gives a darwin sample memUsedBytes === null', async () => {
    const host = hostMemoryFromVmStat(VM_STAT_NO_COMPRESSOR, '');
    assert.strictEqual(host.memoryInUseBytes, null, 'sanity: the parser reports the gap');
    assert.notStrictEqual(host.memoryUsedBytes, null, 'the legacy number is still computed — it is simply not the headline');
    const hostStats = createHostStats({
      platform: 'darwin',
      now: () => 1_700_000_000_000,
      totalmem: () => 64 * GIB,
      readFile: async () => { throw new Error('no /proc on darwin'); },
      execFile: async () => { throw new Error('no nvidia-smi on darwin'); },
      runPs: async () => { throw new Error('no ps on darwin'); },
    });
    const sample = await hostStats.record({ pressure: 'normal', host });
    assert.strictEqual(sample.memUsedBytes, null, 'never a fallback to the legacy reclaimable-inclusive number');
    assert.strictEqual(sample.memTotalBytes, 64 * GIB);
    assert.strictEqual(sample.memReclaimableBytes, 500_000 * PAGE_SIZE);
    assert.strictEqual(sample.memPressure, 'normal');
  });
});

describe('the deduped CTM footprint', () => {
  test('a session root that is not under process.pid still counts, and a descendant is not double-counted', () => {
    // pid 100 = the server stand-in; 200 is a session root NOT under it; 300 IS its child (and also a
    // session root). 301 hangs below 300. 400 is a platform role. Each rssKB appears exactly once.
    const rows = parseProcessTable([
      '100 1 100 4096 0.0 0:01.00',
      '200 1 200 2048 0.0 0:00.00',
      '300 100 300 1024 0.0 0:00.00',
      '301 300 300 512 0.0 0:00.00',
      '400 1 400 256 0.0 0:00.00',
    ].join('\n'));
    const roots = [100, 200, 300, 300, 400]; // 300 listed twice on purpose: the walk de-dupes
    const footprint = rollupProcessRoots(rows, roots);
    assert.strictEqual(footprint.rssMB, (4096 + 2048 + 1024 + 512 + 256) / 1024);
    assert.strictEqual(footprint.procCount, 5, 'five distinct pids, counted once each');
    // The server-only roll-up (the legacy ctmRssBytes view) misses 200 entirely — that is the gap.
    assert.strictEqual(rollupProcessRoots(rows, [100]).rssMB, (4096 + 1024 + 512) / 1024);
  });

  test('_sample carries ctmFootprint built from the server pid, the session roots and the platform roles', async () => {
    const SERVER = process.pid; // _sample reads process.pid directly, so the fixture must name the real one
    const table = [
      `${SERVER} 1 ${SERVER} 4096 0.0 0:01.00`,   // the CTM server itself
      '700100 1 700100 2048 0.0 0:00.00',         // session A: NOT under the server
      `700200 ${SERVER} 700200 1024 0.0 0:00.00`, // session B: a server descendant
      '700201 700200 700200 512 0.0 0:00.00',     // ... with a child of its own
      '700300 1 700300 256 0.0 0:00.00',          // a platform role (desktop-index)
    ].join('\n');
    const sampler = new SessionResourceSampler({
      platform: 'linux',
      env: { CTM_DEV_INSTANCE: '0' },
      now: () => 1_700_000_000_000,
      resourceUsage: () => ({}),
      exec: async (cmd) => { if (cmd === 'ps') return { stdout: table }; throw new Error('no probe'); },
    });
    assert.strictEqual(sampler.snapshot.ctmFootprint, null, 'present-but-null before the first sweep, never omitted');
    const snapshot = await sampler.sample(
      [{ id: 'a', pid: 700100, pids: [700100] }, { id: 'b', pid: 700200, pids: [700200] }],
      // server.js hands in serverProcessList()'s {role, pid} entries (lib/server-memory-sampler-runtime.js:9).
      [{ role: 'desktop-index', pid: 700300 }],
    );
    assert.strictEqual(snapshot.ctmFootprint.rssMB, (4096 + 2048 + 1024 + 512 + 256) / 1024);
    assert.strictEqual(snapshot.ctmFootprint.procCount, 5, 'session B is both a session root and a server child — one count');
    assert.ok(Number.isFinite(snapshot.ctmFootprint.cpuPct) && Number.isFinite(snapshot.ctmFootprint.cpuTimeMs));
  });

  test('_sample tolerates a platform entry that carries a pids array instead of a single pid', async () => {
    const SERVER = process.pid;
    const table = [
      `${SERVER} 1 ${SERVER} 1024 0.0 0:00.00`,
      '800100 1 800100 1024 0.0 0:00.00',
      '800200 1 800200 1024 0.0 0:00.00',
    ].join('\n');
    const sampler = new SessionResourceSampler({
      platform: 'linux',
      env: { CTM_DEV_INSTANCE: '0' },
      resourceUsage: () => ({}),
      exec: async (cmd) => { if (cmd === 'ps') return { stdout: table }; throw new Error('no probe'); },
    });
    const snapshot = await sampler.sample([], [{ role: 'session-host-pool', pid: 800100, pids: [800100, 800200] }]);
    assert.strictEqual(snapshot.ctmFootprint.rssMB, 3, 'three distinct trees, no double count');
    assert.strictEqual(snapshot.ctmFootprint.procCount, 3);
  });
});
