'use strict';

// The host-stats
// primitive. Pure wherever it can be — every reader is injected, so there is no wall clock, no real
// /proc, no real nvidia-smi and no sleeping. Covered here:
//
//   The linux fixture (meminfo + GB10 nvidia-smi) — fake readFile/execFile
//   Darwin memory comes from the sampler snapshot, never os.freemem
//   lastUsedAt is the injected newest create
//   plus the cpu delta contract (a real number from the FIRST tick, because the baseline is
//   taken eagerly at construction; null survives only for a failed/non-advancing read) and
//   "record() never rejects".
//
// The one case that is NOT here: the 24 h purge is a SQL DELETE inside db.js's
// recordHostSample, so pinning "leaves 1 row" against a fake would only pin the fake. It opens a real
// database (tests/helpers/temp-db.js), and requiring db.js from a tests/ file reclassifies that file
// as integration (tools/classify-test-tier.js HEAVY_REQUIRE_RE — the same rule tests/domain-tagging-gate.test.js
// documents), so it lives in tests-integration/host-stats-route.test.js with the other DB-backed
// host-stats coverage. This file stays pure: no handle, no clock, no /proc, no process launch.
const { test, describe } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const {
  createHostStats, parseMeminfo, parseNvidiaSmi, cpuTimes, NVIDIA_SMI_ARGS,
  parseSysctlTimeval, parseSleepWake, parsePmsetPs, POWER_PROBE_TIMEOUT_MS, SYSCTL_SLEEP_ARGS, PMSET_PS_ARGS,
} = require('../lib/host-stats');
// The frozen ps launch contract host-stats re-exports nothing of — read it from its owner.
const { PS_ARGS, PS_TIMEOUT_MS } = require('../lib/host-cpu-categories');
// The CTM project directory from the ONE layout table, never a literal spelling
// (tools/lib-repo-layout.js; layout-literal-lint).
const { projectDirs } = require('../../../tools/lib-repo-layout');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// A fixed instant: nothing in this file reads the wall clock (the clock-free rule;
// the ONLY Date.now() in host-stats.js is the injectable default).
const T = 1_700_000_000_000;

/** A fully-stubbed deps bag: every reader answers, nothing touches the host. */
function fakeDeps(overrides = {}) {
  return {
    platform: 'linux',
    now: () => T,
    cpus: () => [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }],
    loadavg: () => [1.5, 1.25, 1],
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 250, bfree: 300 }),
    readFile: async () => 'MemTotal:       131072000 kB\nMemAvailable:    65536000 kB\nMemFree:         33536000 kB\nSwapTotal:        8388608 kB\nSwapFree:         8000000 kB\n',
    // The nvidia-smi presence probe uses the REAL fs (fs.promises.access), so a linux fixture must
    // point at a path that exists: node's own executable, with the runner itself faked below.
    execFile: async () => ({ stdout: '' }),
    // The ps snapshot is its OWN runner (never the shared execFile — see the test that
    // counts nvidia-smi launches), so a pure fixture stubs it too. An empty snapshot ⇒ no rows.
    runPs: async () => ({ stdout: '' }),
    nvidiaSmiPath: process.execPath,
    countTasks: () => ({ running: 2, needsYou: 1, idle: 3, workers: 4 }),
    lastCreateAt: () => 1234,
    ...overrides,
  };
}

describe('host-stats: memory', () => {
  test('the darwin headline is the sampler in-use set + injected totalmem, never os.freemem', async () => {
    // os.freemem() is the tempting one-liner, and it is WRONG here: it has no total and no swap, and
    // on macOS it disagrees with the vm_stat accounting the resource sampler already did. Poison it so
    // any call at all fails loudly instead of silently returning a plausible number.
    const realFreemem = os.freemem;
    os.freemem = () => { throw new Error('os.freemem() must never be consulted by host-stats'); };
    try {
      const hostStats = createHostStats(fakeDeps({
        platform: 'darwin',
        // The total is the kernel's physical memory, read through the injected dep (its default
        // is os.totalmem()), so this fixture never depends on the box it runs on.
        totalmem: () => 68_719_476_736,
        // A darwin fixture must NOT be able to reach /proc/meminfo: make it explode.
        readFile: async () => { throw new Error('no /proc on darwin'); },
        execFile: async () => { throw new Error('no nvidia-smi on darwin'); },
      }));
      const sample = await hostStats.record({
        pressure: 'warn',
        host: {
          memoryInUseBytes: 41_270_329_344,          // Active + wired + compressor
          memoryReclaimableBytes: 23_086_645_248,    // Inactive
          memoryUsedBytes: 64_356_974_592,           // the LEGACY number — must not be the headline
          swapUsedBytes: 512, swapTotalBytes: 2048,
        },
      });
      assert.strictEqual(sample.memUsedBytes, 41_270_329_344, 'the in-use basis, never the legacy reclaimable-inclusive number');
      assert.strictEqual(sample.memTotalBytes, 68_719_476_736, 'os.totalmem() through the injected dep, not the resident sum');
      assert.strictEqual(sample.memReclaimableBytes, 23_086_645_248);
      assert.strictEqual(sample.memPressure, 'warn', 'the sampler already ran the probe — reuse it, never spawn again');
      assert.strictEqual(sample.memBasis, 'in-use-v2', 'the basis tag a reader gaps across');
      assert.strictEqual(sample.swapUsedBytes, 512);
      assert.strictEqual(sample.gpu, null, 'the GPU probe is linux-only');
    } finally {
      os.freemem = realFreemem;
    }
  });

  test('a throwing totalmem dep is null, never a rejection (record() still resolves)', async () => {
    const hostStats = createHostStats(fakeDeps({
      platform: 'darwin', totalmem: () => { throw new Error('no os.totalmem here'); },
      readFile: async () => { throw new Error('no /proc'); },
    }));
    const sample = await hostStats.record({ pressure: 'normal', host: { memoryInUseBytes: 11_000 } });
    assert.strictEqual(sample.memTotalBytes, null);
    assert.strictEqual(sample.memUsedBytes, 11_000, 'the rest of the memory block survives');
  });

  test('a failed pressure parse is null, never a fabricated level; a bad level is null too', async () => {
    const hostStats = createHostStats(fakeDeps({
      platform: 'darwin', totalmem: () => 64_000,
      readFile: async () => { throw new Error('no /proc'); },
    }));
    assert.strictEqual((await hostStats.record({ pressure: 'warn', pressureParseFailed: true })).memPressure, null);
    assert.strictEqual((await hostStats.record({ pressure: 'unknown' })).memPressure, null);
    assert.strictEqual((await hostStats.record({ pressure: 'critical' })).memPressure, 'critical');
  });

  test('a darwin snapshot with no host block yields nulls, not zeros', async () => {
    const hostStats = createHostStats(fakeDeps({
      platform: 'darwin', totalmem: () => 64_000, readFile: async () => { throw new Error('no /proc'); },
    }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.memUsedBytes, null, 'no memoryInUseBytes ⇒ null, never a fallback to the legacy number');
    assert.strictEqual(sample.memTotalBytes, 64_000, 'the total is the machine size, independent of the vm_stat read');
    assert.strictEqual(sample.memReclaimableBytes, null);
    assert.strictEqual(sample.memPressure, null);
    assert.strictEqual(sample.swapUsedBytes, null);
  });

  test('linux memory is MemTotal - MemAvailable plus swap, plus the reclaimable pool', async () => {
    const hostStats = createHostStats(fakeDeps());
    const sample = await hostStats.record({});
    assert.strictEqual(sample.memTotalBytes, 131_072_000 * 1024);
    assert.strictEqual(sample.memUsedBytes, (131_072_000 - 65_536_000) * 1024, 'linux memUsedBytes is unchanged');
    assert.strictEqual(sample.swapUsedBytes, (8_388_608 - 8_000_000) * 1024);
    assert.strictEqual(sample.memReclaimableBytes, (65_536_000 - 33_536_000) * 1024, 'available − free, the page cache');
    assert.strictEqual(sample.memPressure, null, 'linux pressure needs PSI; null, never a fabricated normal');
    assert.strictEqual(sample.memBasis, 'in-use-v2');
    // The raw parser is the same contract, exercised directly.
    assert.deepStrictEqual(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 40 kB\nMemFree: 25 kB\n'), {
      memTotalBytes: 100 * 1024, memUsedBytes: 60 * 1024, swapUsedBytes: null, memReclaimableBytes: 15 * 1024,
    });
    assert.deepStrictEqual(parseMeminfo('MemTotal: 100 kB\nMemAvailable: 40 kB\n'), {
      // MemFree absent ⇒ the reclaimable figure is null, never 40 kB (which would count free as reclaimable).
      memTotalBytes: 100 * 1024, memUsedBytes: 60 * 1024, swapUsedBytes: null, memReclaimableBytes: null,
    });
    assert.deepStrictEqual(parseMeminfo('not a meminfo at all'), {
      memTotalBytes: null, memUsedBytes: null, swapUsedBytes: null, memReclaimableBytes: null,
    });
  });

  test('a linux box with no readable /proc/meminfo reports nulls (never a throw)', async () => {
    const hostStats = createHostStats(fakeDeps({ readFile: async () => { throw new Error('ENOENT'); } }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.memUsedBytes, null);
    assert.strictEqual(sample.memTotalBytes, null);
    assert.strictEqual(sample.memReclaimableBytes, null);
    assert.strictEqual(sample.memPressure, null);
  });
});

describe('host-stats: gpu (linux only)', () => {
  test('the GB10 fixture — util 0, [N/A] memory ⇒ unifiedMemory true', async () => {
    const calls = [];
    const hostStats = createHostStats(fakeDeps({
      execFile: async (file, args, opts) => {
        calls.push({ file, args, opts });
        return { stdout: 'NVIDIA GB10, 0, [N/A], [N/A], 38, 10.38\n' };
      },
    }));
    const sample = await hostStats.record({});
    assert.deepStrictEqual(sample.gpu, {
      name: 'NVIDIA GB10',
      utilPct: 0,
      tempC: 38,
      powerW: 10.38,
      memUsedBytes: null,
      memTotalBytes: null,
      unifiedMemory: true,
    });
    assert.strictEqual(calls.length, 1, 'exactly one nvidia-smi launch per tick');
    assert.deepStrictEqual(calls[0].args, [...NVIDIA_SMI_ARGS]);
    assert.strictEqual(calls[0].opts.timeout, 3000);
  });

  test('a discrete GPU reports its memory split and unifiedMemory false', async () => {
    const hostStats = createHostStats(fakeDeps({
      execFile: async () => ({ stdout: 'NVIDIA RTX 4090, 41, 2048, 24564, 55, 120.5\n' }),
    }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.gpu.unifiedMemory, false);
    assert.strictEqual(sample.gpu.memUsedBytes, 2048 * 1024 * 1024);
    assert.strictEqual(sample.gpu.memTotalBytes, 24564 * 1024 * 1024);
    assert.strictEqual(sample.gpu.utilPct, 41);
    assert.strictEqual(sample.gpu.powerW, 120.5);
  });

  test('only the FIRST line is read (a multi-GPU box still yields one object)', async () => {
    const hostStats = createHostStats(fakeDeps({
      execFile: async () => ({ stdout: '\nNVIDIA GB10, 0, [N/A], [N/A], 38, 10.38\nNVIDIA GB10, 0, [N/A], [N/A], 39, 11\n' }),
    }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.gpu.tempC, 38);
    // An empty / all-blank stdout is "no GPU reading", not a crash and not a zero-filled object.
    assert.strictEqual(parseNvidiaSmi(''), null);
    assert.strictEqual(parseNvidiaSmi('   \n  \n'), null);
  });

  test('a missing nvidia-smi is a normal null, and the probe is cached (one access, zero launches)', async () => {
    let launches = 0;
    const hostStats = createHostStats(fakeDeps({
      // A path that cannot exist: the real fs access fails and no execFile is ever attempted.
      nvidiaSmiPath: path.join(os.tmpdir(), 'host-stats-test-absent-nvidia-smi'),
      execFile: async () => { launches += 1; return { stdout: '' }; },
    }));
    const first = await hostStats.record({});
    const second = await hostStats.record({});
    assert.strictEqual(first.gpu, null);
    assert.strictEqual(second.gpu, null);
    assert.strictEqual(launches, 0);
  });
});

describe('host-stats: cpu delta, load, disk', () => {
  test('the construction baseline makes the FIRST tick a real delta; a stalled counter is null', async () => {
    let tick = 0;
    const cpuSamples = [
      [{ times: { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 } }],
      // +1000 total, +850 idle ⇒ 15% busy.
      [{ times: { user: 200, nice: 0, sys: 100, idle: 1700, irq: 0 } }],
    ];
    // The fixture clamps at its last reading, so every read after the first is the SAME cumulative
    // sample: construction consumes reading0 (the eager baseline, lib/host-stats.js), the
    // first record() subtracts it and reports 15, and the second record() sees totalDelta 0 ⇒ null.
    const hostStats = createHostStats(fakeDeps({ cpus: () => cpuSamples[Math.min(tick++, 1)] }));
    const first = await hostStats.record({});
    const second = await hostStats.record({});
    assert.strictEqual(first.cpuPct, 15, 'the construction-time baseline makes the first tick a real delta, not null');
    assert.strictEqual(second.cpuPct, null, 'a non-advancing counter (totalDelta 0) is null, never a fabricated 0');
    assert.strictEqual(second.cores, 1);
    assert.deepStrictEqual([second.load1, second.load5, second.load15], [1.5, 1.25, 1]);
    // bavail (not bfree) is the number a user can act on.
    assert.strictEqual(second.diskFreeBytes, 250 * 4096);
    assert.strictEqual(second.diskTotalBytes, 1000 * 4096);
    assert.deepStrictEqual(cpuTimes([{ times: { user: 1, nice: 2, sys: 3, idle: 4, irq: 5 } }]), { idle: 4, total: 15 });
  });

  test('cpus() throwing at construction AND at the tick stays null — never 0, never a throw', async () => {
    let calls = 0;
    const hostStats = createHostStats(fakeDeps({
      cpus: () => { calls += 1; throw new Error('os.cpus() unavailable'); },
    }));
    assert.ok(calls >= 1, 'construction took the eager baseline read');
    const sample = await hostStats.record({});
    assert.strictEqual(sample.cpuPct, null, 'a failed read is null, never a fabricated 0');
    assert.strictEqual(sample.cores, 1, 'the cores reader degrades too, without rejecting');
  });

  test('loadavg/cpus are summed over cores and a cpus() failure degrades to 1 core', async () => {
    const hostStats = createHostStats(fakeDeps({
      cpus: () => [{ times: { idle: 1 } }, { times: { idle: 1 } }],
      loadavg: () => { throw new Error('no load average here'); },
    }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.cores, 2);
    assert.deepStrictEqual([sample.load1, sample.load5, sample.load15], [0, 0, 0]);
  });
});

describe('host-stats: tasks and last-used', () => {
  test('lastUsedAt is the injected newest create, surfaced verbatim', async () => {
    // The fixture mirrors server.js's own reader: newest createdAt over the live sessions.
    const liveSessions = [{ createdAt: 5 }, { createdAt: 900 }, { createdAt: T - 10_000 }, { createdAt: 7 }];
    const hostStats = createHostStats(fakeDeps({
      lastCreateAt: () => {
        let newest = 0;
        for (const session of liveSessions) newest = Math.max(newest, Number(session.createdAt) || 0);
        return newest;
      },
      countTasks: () => ({ running: 1, needsYou: 2, idle: 3, workers: 4 }),
    }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.lastUsedAt, T - 10_000);
    assert.deepStrictEqual(sample.tasks, { running: 1, needsYou: 2, idle: 3, workers: 4 });
  });

  test('a machine with no sessions reports lastUsedAt 0 and an all-zero task bucket', async () => {
    const hostStats = createHostStats(fakeDeps({
      lastCreateAt: () => 0,
      countTasks: () => ({ running: 0, needsYou: 0, idle: 0, workers: 0 }),
    }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.lastUsedAt, 0);
    assert.deepStrictEqual(sample.tasks, { running: 0, needsYou: 0, idle: 0, workers: 0 });
  });

  test('a throwing counter loses its bucket, not the sample', async () => {
    const hostStats = createHostStats(fakeDeps({
      countTasks: () => { throw new Error('ledger unavailable'); },
      lastCreateAt: () => { throw new Error('session map gone'); },
    }));
    const sample = await hostStats.record({});
    assert.deepStrictEqual(sample.tasks, { running: 0, needsYou: 0, idle: 0, workers: 0 });
    assert.strictEqual(sample.lastUsedAt, 0);
    assert.strictEqual(sample.at, T, 'the rest of the sample is intact');
  });

  test('ctmRssBytes is the sampler process-tree rss in bytes, null when unsampled', async () => {
    const hostStats = createHostStats(fakeDeps());
    const sampled = await hostStats.record({ processTree: { rssMB: 12.5 } });
    const unsampled = await hostStats.record({});
    assert.strictEqual(sampled.ctmRssBytes, 12.5 * 1024 * 1024);
    assert.strictEqual(unsampled.ctmRssBytes, null);
  });
});

describe('host-stats: record() never rejects', () => {
  test('every reader throwing still produces a complete, all-null sample', async () => {
    const boom = () => { throw new Error('nope'); };
    const hostStats = createHostStats({
      db: { recordHostSample: async () => { throw new Error('db closed'); } },
      platform: 'linux',
      now: () => T,
      cpus: boom,
      loadavg: boom,
      statfs: async () => { throw new Error('statfs unsupported'); },
      readFile: async () => { throw new Error('ENOENT /proc/meminfo'); },
      execFile: async () => { throw new Error('nvidia-smi wedged'); },
      runPs: async () => { throw new Error('ps wedged'); },
      countTasks: boom,
      lastCreateAt: boom,
    });
    const sample = await hostStats.record(null);
    assert.strictEqual(sample.at, T);
    assert.strictEqual(sample.cpuPct, null, 'the eager baseline read failed too, so null — never a throw');
    assert.strictEqual(sample.load1, 0);
    assert.strictEqual(sample.cores, 1);
    assert.strictEqual(sample.memUsedBytes, null);
    assert.strictEqual(sample.memTotalBytes, null);
    assert.strictEqual(sample.swapUsedBytes, null);
    assert.strictEqual(sample.memReclaimableBytes, null);
    assert.strictEqual(sample.memPressure, null);
    assert.strictEqual(sample.memBasis, 'in-use-v2', 'the basis tag is a constant, present even when every read failed');
    assert.strictEqual(sample.diskFreeBytes, null);
    assert.strictEqual(sample.diskTotalBytes, null);
    assert.strictEqual(sample.gpu, null);
    assert.strictEqual(sample.ctmRssBytes, null);
    assert.strictEqual(sample.cpuByCategory, null, 'a wedged ps is null, never a throw');
    // No snapshot footprint in (record(null)) ⇒ null readings, and no cores without attribution.
    assert.deepStrictEqual(sample.ctm, { rssBytes: null, procCount: null, cores: null, coresBy: null });
    assert.deepStrictEqual(sample.tasks, { running: 0, needsYou: 0, idle: 0, workers: 0 });
    assert.strictEqual(sample.lastUsedAt, 0);
    // A failed DB write costs the time series, never the live read: the sample is still returned and
    // still held in memory for latest().
    assert.strictEqual(hostStats.latest(), sample);
    // Every field of the wire shape is present — a consumer never has to distinguish "absent" from
    // "unread", because the contract is "null".
    assert.deepStrictEqual(Object.keys(sample).sort(), [
      'at', 'cores', 'cpuByCategory', 'cpuPct', 'ctm', 'ctmRssBytes', 'diskFreeBytes', 'diskTotalBytes',
      'gpu', 'lastUsedAt', 'load1', 'load15', 'load5', 'memBasis', 'memPressure', 'memReclaimableBytes',
      'memTotalBytes', 'memUsedBytes', 'power', 'swapUsedBytes', 'tasks',
    ]);
  });

  test('latest() is null before the first tick and the most recent sample after', async () => {
    const hostStats = createHostStats(fakeDeps());
    assert.strictEqual(hostStats.latest(), null);
    const first = await hostStats.record({});
    const second = await hostStats.record({});
    assert.strictEqual(hostStats.latest(), second);
    assert.notStrictEqual(hostStats.latest(), first);
  });

  test('a db handle with no recordHostSample is simply skipped (pre-boot / foreign handle)', async () => {
    const hostStats = createHostStats(fakeDeps({ db: {} }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.at, T);
    assert.deepStrictEqual(await hostStats.history({ sinceMs: 0 }), []);
  });

  test('the in-memory sample lands BEFORE the row is written (latest is never behind a stored row)', async () => {
    // The order inside record() is the contract both the route and the picker rely on:
    // lib/api/host-stats.js sends `latest` beside `samples`, so a reader must never see a stored row
    // newer than the sample next to it. Hold the write open and read latest() from under it.
    let releaseWrite;
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    let writeStarted;
    const started = new Promise((resolve) => { writeStarted = resolve; });
    const hostStats = createHostStats(fakeDeps({
      db: { recordHostSample: async () => { writeStarted(); await writeGate; return 0; } },
    }));
    const pending = hostStats.record({});
    await started;
    assert.ok(hostStats.latest(), 'the tick is readable while its row is still in flight');
    assert.strictEqual(hostStats.latest().at, T);
    releaseWrite();
    await pending;
    assert.strictEqual(hostStats.latest().at, T);
  });
});

describe('host-stats: history', () => {
  test('oldest first, JSON-decoded, and a garbled row is skipped rather than fatal', async () => {
    const rows = [
      { at: 1, sample_json: JSON.stringify({ at: 1, cpuPct: null }) },
      { at: 2, sample_json: '{ this is not json' },
      { at: 3, sample_json: JSON.stringify({ at: 3, cpuPct: 12 }) },
    ];
    const seen = [];
    const hostStats = createHostStats(fakeDeps({
      db: { listHostSamples: async (query) => { seen.push(query); return rows; } },
    }));
    const samples = await hostStats.history({ sinceMs: 1, limit: 10 });
    assert.deepStrictEqual(samples.map(s => s.at), [1, 3]);
    assert.deepStrictEqual(seen, [{ sinceMs: 1, limit: 10 }]);
  });

  test('defaults to the retention window and the 1440-row cap', async () => {
    const seen = [];
    const hostStats = createHostStats(fakeDeps({
      db: { listHostSamples: async (query) => { seen.push(query); return []; } },
    }));
    await hostStats.history();
    assert.deepStrictEqual(seen, [{ sinceMs: T - DAY_MS, limit: 1440 }]);
  });
});

describe('host-stats: /proc and nvidia-smi fixtures are parsed, not executed', () => {
  test('a real /proc/meminfo on this host parses to finite bytes (skipped off linux)', { skip: process.platform !== 'linux' }, async () => {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const parsed = parseMeminfo(text);
    assert.ok(parsed.memTotalBytes > 0);
    assert.ok(parsed.memUsedBytes > 0);
  });
});

// ── The Power fact — kernel sleep/wake + power source ─────────────────────────────────────
// Pure parsers first,
// then the record() integration: darwin reads, linux spawns nothing, and 50 hostile probes never
// produce a wrong power number.
const SLEEP_LINE = '{ sec = 1792970037, usec = 158373 } Sun Oct 25 16:13:57 2026';
const WAKE_LINE = '{ sec = 1792970037, usec = 378000 } Sun Oct 25 16:13:57 2026';

/** An execFile dispatcher keyed by the binary path, recording every (file, args) launch. */
function powerExec({ sysctl, pmset, calls, onCall }) {
  return async (file, args, options) => {
    calls.push({ file, args, options });
    if (onCall) onCall(file, args);
    const answer = file === '/usr/sbin/sysctl' ? sysctl : file === '/usr/bin/pmset' ? pmset : null;
    if (typeof answer === 'function') return answer();
    return answer;
  };
}

describe('host-stats: power parsers', () => {
  test('parseSysctlTimeval reads the timeval, sec=0 and garbage are null', () => {
    assert.strictEqual(parseSysctlTimeval(SLEEP_LINE), 1792970037158);
    assert.strictEqual(parseSysctlTimeval('{ sec = 1792970037, usec = 0 } Sun Oct 25 16:13:57 2026'), 1792970037000);
    // The kernel's "never slept since boot" is NOT the epoch — it is null.
    assert.strictEqual(parseSysctlTimeval('{ sec = 0, usec = 0 } Thu Jan  1 00:00:00 1970'), null);
    assert.strictEqual(parseSysctlTimeval('garbage'), null);
    assert.strictEqual(parseSysctlTimeval(''), null);
    assert.strictEqual(parseSysctlTimeval(null), null);
    assert.strictEqual(parseSysctlTimeval(undefined), null);
  });

  test('parseSleepWake reads two lines; a missing/blank line and non-string are null', () => {
    assert.deepStrictEqual(
      parseSleepWake(SLEEP_LINE + '\n' + WAKE_LINE + '\n'),
      { lastSleepAt: 1792970037158, lastWakeAt: 1792970037378 },
    );
    assert.deepStrictEqual(
      parseSleepWake('{ sec = 0, usec = 0 } Thu Jan  1 00:00:00 1970\n' + WAKE_LINE),
      { lastSleepAt: null, lastWakeAt: 1792970037378 },
    );
    assert.deepStrictEqual(parseSleepWake(''), { lastSleepAt: null, lastWakeAt: null });
    assert.deepStrictEqual(parseSleepWake('garbage'), { lastSleepAt: null, lastWakeAt: null });
    assert.deepStrictEqual(parseSleepWake(null), { lastSleepAt: null, lastWakeAt: null });
    assert.deepStrictEqual(parseSleepWake(42), { lastSleepAt: null, lastWakeAt: null });
  });

  test('parsePmsetPs reads the first line — AC true, Battery false, else null', () => {
    assert.strictEqual(parsePmsetPs("Now drawing from 'AC Power'\n -InternalBattery-0 100%; charged; 0:00 remaining present: true"), true);
    assert.strictEqual(parsePmsetPs("Now drawing from 'Battery Power'"), false);
    assert.strictEqual(parsePmsetPs(''), null);
    assert.strictEqual(parsePmsetPs(null), null);
  });

  test('the new argv/constants are frozen and exported (no bare string drift)', () => {
    assert.deepStrictEqual(SYSCTL_SLEEP_ARGS, ['-n', 'kern.sleeptime', 'kern.waketime']);
    assert.deepStrictEqual(PMSET_PS_ARGS, ['-g', 'ps']);
    assert.ok(Object.isFrozen(SYSCTL_SLEEP_ARGS) && Object.isFrozen(PMSET_PS_ARGS));
    assert.strictEqual(POWER_PROBE_TIMEOUT_MS, 3000);
  });
});

describe('host-stats: power facts on record()', () => {
  test('linux spawns no power probe and reports power: null', async () => {
    const calls = [];
    const hostStats = createHostStats(fakeDeps({ platform: 'linux', execFile: powerExec({ sysctl: { stdout: '' }, pmset: { stdout: '' }, calls }) }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.power, null);
    assert.strictEqual(calls.filter((c) => c.file === '/usr/sbin/sysctl' || c.file === '/usr/bin/pmset').length, 0,
      'no sysctl/pmset launch on linux (the nvidia-smi probe is the only launch)');
  });

  test('a darwin box where both probes reject still keeps cpu/mem/disk/tasks and a null power', async () => {
    const hostStats = createHostStats(fakeDeps({
      platform: 'darwin',
      execFile: async () => { throw new Error('probe failed'); },
    }));
    const sample = await hostStats.record({ host: { memoryUsedBytes: 100, memoryTotalBytes: 200, swapUsedBytes: 0 } });
    assert.deepStrictEqual(sample.power, { onAC: null, lastSleepAt: null, lastWakeAt: null });
    for (const key of ['cpuPct', 'memUsedBytes', 'memTotalBytes', 'diskFreeBytes', 'diskTotalBytes', 'tasks']) {
      assert.ok(key in sample, 'sample still carries ' + key);
    }
  });

  test('a pmset-only failure is guarded per-read — the sysctl numbers survive', async () => {
    const calls = [];
    const hostStats = createHostStats(fakeDeps({
      platform: 'darwin',
      execFile: powerExec({
        calls,
        sysctl: () => ({ stdout: SLEEP_LINE + '\n' + WAKE_LINE + '\n' }),
        pmset: () => { throw new Error('pmset timeout'); },
      }),
    }));
    const sample = await hostStats.record({});
    assert.deepStrictEqual(sample.power, { onAC: null, lastSleepAt: 1792970037158, lastWakeAt: 1792970037378 });
  });

  test('happy path — both probes answer, all three fields populated', async () => {
    const calls = [];
    const hostStats = createHostStats(fakeDeps({
      platform: 'darwin',
      execFile: powerExec({
        calls,
        sysctl: () => ({ stdout: SLEEP_LINE + '\n' + WAKE_LINE + '\n' }),
        pmset: () => ({ stdout: "Now drawing from 'AC Power'\n" }),
      }),
    }));
    const sample = await hostStats.record({});
    assert.deepStrictEqual(sample.power, { onAC: true, lastSleepAt: 1792970037158, lastWakeAt: 1792970037378 });
    assert.deepStrictEqual(calls.map((c) => c.file).sort(), ['/usr/bin/pmset', '/usr/sbin/sysctl']);
    assert.strictEqual(calls[0].options.timeout, 3000, 'probes are 3 s-bounded');
  });

  test('abuse: 50 hostile probes — every call resolves, no key is lost, no power number is ever wrong', async () => {
    const junk = 'x'.repeat(1024 * 1024); // 1 MiB of junk stdout
    let n = 0;
    const execFile = (file, args, options) => {
      const mode = n % 3;
      n += 1;
      if (mode === 0) {
        // How a real timeout looks: execFile's own error, killed by signal.
        const err = new Error('Command failed: ETIMEDOUT');
        err.killed = true;
        err.signal = 'SIGTERM';
        return Promise.reject(err);
      }
      if (mode === 1) throw new Error('synchronous launch failure');
      return Promise.resolve({ stdout: junk });
    };
    const hostStats = createHostStats(fakeDeps({ platform: 'darwin', execFile }));
    for (let i = 0; i < 50; i += 1) {
      const sample = await hostStats.record({});
      assert.deepStrictEqual(sample.power, { onAC: null, lastSleepAt: null, lastWakeAt: null }, 'call ' + i);
      for (const key of ['cpuPct', 'memUsedBytes', 'diskFreeBytes', 'tasks']) {
        assert.ok(key in sample, 'call ' + i + ' still carries ' + key);
      }
    }
  });
});

// ── cpuByCategory ──
// One async ps snapshot per tick, turned into cores per process category over the interval since the
// previous sample. The classification arithmetic is lib/host-cpu-categories.js's own test file; here
// it is the record() wiring: the launch contract, selfPid/ancestry reaching the sampler, the
// first-sample null, the never-throws contract, and the CTM_PERF_ATTRIBUTION gate.
describe('host-stats: cpu by category', () => {
  const TEN_MIN_MS = 600_000;
  const SELF_PID = process.pid;
  const psLine = (pid, ppid, time, command) => `  ${pid}  ${ppid}  ${time} ${command}`;

  test('the first sample is null and the second carries cores per category', async () => {
    let tick = -1;
    const snapshots = [
      `${psLine(SELF_PID, 1, '0:00.00', `node /x/${projectDirs().ctm}/server.js`)}\n${psLine(4242, SELF_PID, '0:00.00', 'node bin/run-test-suite.js tests/x.test.js')}\n`,
      `${psLine(SELF_PID, 1, '5:00.00', `node /x/${projectDirs().ctm}/server.js`)}\n${psLine(4242, SELF_PID, '3:00.00', 'node bin/run-test-suite.js tests/x.test.js')}\n`,
    ];
    const launches = [];
    const hostStats = createHostStats(fakeDeps({
      now: () => { tick += 1; return T + tick * TEN_MIN_MS; },
      runPs: async (file, args, opts) => {
        launches.push({ file, args, opts });
        return { stdout: snapshots[Math.min(tick, snapshots.length - 1)] };
      },
    }));
    const first = await hostStats.record({});
    const second = await hostStats.record({});
    assert.strictEqual(first.cpuByCategory, null, 'no previous snapshot ⇒ null, never a fabricated 0');
    // +300_000 ms on the sampler itself over 600 s = 0.5 cores; +180_000 ms on its test descendant = 0.3.
    assert.deepStrictEqual(second.cpuByCategory, { ctmPrimary: 0.5, tests: 0.3 });
    assert.strictEqual(launches.length, 2, 'exactly one ps launch per tick');
    assert.strictEqual(launches[0].file, 'ps');
    assert.deepStrictEqual(launches[0].args, [...PS_ARGS]);
    assert.strictEqual(launches[0].opts.timeout, PS_TIMEOUT_MS);
  });

  test('a failing ps is null, never a rejection — and the next success spans both intervals', async () => {
    let tick = -1;
    const answers = [
      psLine(11, 1, '0:00.00', '/usr/bin/worker'),
      null, // the probe fails on this tick
      psLine(11, 1, '10:00.00', '/usr/bin/worker'),
    ];
    const hostStats = createHostStats(fakeDeps({
      now: () => { tick += 1; return T + tick * TEN_MIN_MS; },
      runPs: async () => {
        const answer = answers[Math.min(tick, answers.length - 1)];
        if (answer == null) throw new Error('ps wedged');
        return { stdout: answer };
      },
    }));
    assert.strictEqual((await hostStats.record({})).cpuByCategory, null); // first tick: no previous
    assert.strictEqual((await hostStats.record({})).cpuByCategory, null); // probe failed: null, no throw
    // 600_000 ms of cpu measured over 1_200 s (two intervals) = 0.5 cores — the failed tick is
    // spanned, not silently zeroed.
    assert.deepStrictEqual((await hostStats.record({})).cpuByCategory, { other: 0.5 });
  });

  test('a synchronous launch failure is caught too (record() still resolves)', async () => {
    const hostStats = createHostStats(fakeDeps({ runPs: () => { throw new Error('spawn ENOENT'); } }));
    const sample = await hostStats.record({});
    assert.strictEqual(sample.cpuByCategory, null);
    assert.strictEqual(sample.at, T, 'the rest of the sample is intact');
  });

  test("CTM_PERF_ATTRIBUTION='0' launches no ps and omits the field entirely", async () => {
    const previous = process.env.CTM_PERF_ATTRIBUTION;
    process.env.CTM_PERF_ATTRIBUTION = '0';
    try {
      let launches = 0;
      const hostStats = createHostStats(fakeDeps({
        runPs: async () => { launches += 1; return { stdout: psLine(1, 0, '0:01.00', '/usr/bin/x') }; },
      }));
      const sample = await hostStats.record({});
      assert.strictEqual(launches, 0, 'the column is off: no process is launched at all');
      assert.ok(!('cpuByCategory' in sample), 'and the FIELD is absent, not null');
      assert.strictEqual(sample.at, T);
    } finally {
      if (previous === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
      else process.env.CTM_PERF_ATTRIBUTION = previous;
    }
  });
});

// ── The CTM footprint / share.
// The dedup arithmetic itself is the sampler's own test file;
// here it is the record() wiring: bytes from the snapshot footprint, cores from the five buckets.
describe('host-stats: ctm footprint', () => {
  const TEN_MIN_MS = 600_000;

  /** A ps fixture that classifies as ctmPrimary (self) + tests (its descendant), as above. */
  function categoryRunPs() {
    let tick = -1;
    const line = (pid, ppid, time, command) => `  ${pid}  ${ppid}  ${time} ${command}`;
    const selfLine = (time) => line(process.pid, 1, time, `node /x/${projectDirs().ctm}/server.js`);
    const testLine = (time) => line(4242, process.pid, time, 'node bin/run-test-suite.js tests/x.test.js');
    return {
      now: () => { tick += 1; return T + tick * TEN_MIN_MS; },
      runPs: async () => ({
        stdout: tick === 0
          ? `${selfLine('0:00.00')}\n${testLine('0:00.00')}\n`
          : `${selfLine('5:00.00')}\n${testLine('3:00.00')}\n`,
      }),
    };
  }

  test('rssBytes/procCount come from the snapshot footprint; cores sums the five mapped buckets', async () => {
    const hostStats = createHostStats(fakeDeps(categoryRunPs()));
    const footprint = { rssMB: 123.45, procCount: 7 };
    await hostStats.record({ ctmFootprint: footprint }); // first tick: no interval yet
    const sample = await hostStats.record({ ctmFootprint: footprint });
    assert.strictEqual(sample.ctm.rssBytes, Math.round(123.45 * 1048576), 'MB → bytes, rounded');
    assert.strictEqual(sample.ctm.procCount, 7);
    assert.deepStrictEqual(sample.ctm.coresBy, { agents: 0, tests: 0.3, dev: 0, server: 0.5 });
    assert.strictEqual(sample.ctm.cores, 0.8, 'the sum of the five mapped buckets, to 2 dp');
    assert.strictEqual(sample.ctmRssBytes, null, 'the legacy field is untouched (its own reader, its own pid tree)');
  });

  test('attribution off ⇒ cores/coresBy null, rssBytes still a number', async () => {
    const previous = process.env.CTM_PERF_ATTRIBUTION;
    process.env.CTM_PERF_ATTRIBUTION = '0';
    try {
      const hostStats = createHostStats(fakeDeps());
      const sample = await hostStats.record({ ctmFootprint: { rssMB: 10, procCount: 3 } });
      assert.ok(!('cpuByCategory' in sample), 'the column itself is absent');
      assert.strictEqual(sample.ctm.cores, null, 'no attribution ⇒ no core split, never a fabricated 0');
      assert.strictEqual(sample.ctm.coresBy, null);
      assert.strictEqual(sample.ctm.rssBytes, 10 * 1048576, 'the footprint read is independent of the flag');
      assert.strictEqual(sample.ctm.procCount, 3);
    } finally {
      if (previous === undefined) delete process.env.CTM_PERF_ATTRIBUTION;
      else process.env.CTM_PERF_ATTRIBUTION = previous;
    }
  });
});

// ── The fsevents-health read surface.
// The handler's OWN contract is asserted here — the monitor
// itself is covered in tests/host-fseventsd-sampler.test.js, and the peer leg's reach row lives in
// lib/auth-rules.js (a non-loopback caller without a rule is 403 auth_rule_missing by design).
describe('host-stats: the fsevents-health route', () => {
  const api = require('../lib/api/host-stats');
  // NOTE: the ROUTE-INVENTORY half (this route sits in the host-stats group, behind the
  // ?machine= wrapper) is NOT asserted here. `require('../lib/api-router')` classifies this
  // unit-tier file as integration (tools/classify-test-tier.js's HEAVY_REQUIRE_API_RE matches
  // `lib/api-<name>`), and the inventory is a registration surface, not a handler contract.
  // That half is covered where it belongs: lint/route-golden.json + tests-integration/
  // api-router-parity.test.js (they diff the whole registered set), so a route that is registered
  // but not in host-stats' group — or missing — fails there, on the golden scan.

  /** configure() with a recording sendJsonResponse; returns the calls it saw. */
  function configureWith(fseventsMonitor) {
    const sent = [];
    api.configure({
      fseventsMonitor,
      sendJsonResponse: (res, status, payload) => {
        sent.push({ status, payload });
        res.writeHead(status);
        res.end(JSON.stringify(payload));
      },
    });
    return sent;
  }

  const recorder = () => ({ status: 0, writeHead(status) { this.status = status; }, end() {} });

  test('404 fsevents_monitor_off with no monitor, {state:"unknown"} before the first tick, the row otherwise', async () => {
    let sent = configureWith(null);
    let res = recorder();
    await api.handleFsEventsHealth({ method: 'GET' }, res, new URL('http://localhost/api/host/fsevents-health'));
    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(sent[0], { status: 404, payload: { error: 'fsevents_monitor_off' } });

    // A configured monitor that has not ticked yet: "unknown", never a 200-with-null the caller
    // has to interpret, and never a fabricated "healthy".
    sent = configureWith({ snapshot: () => null });
    res = recorder();
    await api.handleFsEventsHealth({ method: 'GET' }, res, new URL('http://localhost/api/host/fsevents-health'));
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(sent[0].payload, { state: 'unknown' });

    // A row is served VERBATIM: the state machine is the monitor's, not this file's.
    const row = {
      kind: 'health', at: T, state: 'degraded', reason: 'probe',
      probe: { verdict: 'degraded', attempts: [{ deliveredMs: null }] },
      footprintBytes: 2 * 1024 ** 3, fseventsdPid: 29548, overflowLines: [],
    };
    sent = configureWith({ snapshot: () => row });
    res = recorder();
    await api.handleFsEventsHealth({ method: 'GET' }, res, new URL('http://localhost/api/host/fsevents-health'));
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(sent[0].payload, row);
  });

  test('the route is on the box-routed inventory, so a hub can read a box\'s health', () => {
    const { PROXIED_ROUTES } = require('../lib/remote-machine-proxy');
    assert.ok(PROXIED_ROUTES.includes('GET /api/host/fsevents-health'), `not in ${JSON.stringify(PROXIED_ROUTES)}`);
  });

  test('an unconfigured module (no configure() at all) answers 404, never a throw', async () => {
    // The fresh-process shape: server.js configures before handleApi is reachable, but a route
    // reached through a stray dispatch must still be an answer, not an exception.
    api.configure({});
    const res = recorder();
    await api.handleFsEventsHealth({ method: 'GET' }, res, new URL('http://localhost/api/host/fsevents-health'));
    assert.strictEqual(res.status, 404);
  });
});

// History policy runs against asynchronous owner-operation seams; SQL is exercised in the integration tier.
{
  const { refreshMachineHistory } = require('../lib/machine-host-history');
  const T = 1800000000000;
  const WINDOW = 86400000;
  function makeDb() {
    const rows = new Map();
    let writes = 0;
    return {
      writes: () => writes,
      row: id => rows.get(id) || null,
      async readPeerHostHistory({ machineId }) {
        const row = rows.get(machineId);
        return row ? { samples: row.samples.map(sample => ({ ...sample })), checkedAt: row.checkedAt } : { samples: [], checkedAt: 0 };
      },
      async recordPeerHostSamples({ machineId, samples, checkedAt }) {
        writes++;
        const merged = new Map((rows.get(machineId)?.samples || []).map(sample => [sample.at, sample]));
        samples.forEach(sample => merged.set(sample.at, sample));
        rows.set(machineId, { samples: [...merged.values()].sort((a, b) => a.at - b.at), checkedAt });
      },
    };
  }
  const okBody = (instanceId, samples, latest) => ({ ok: true, status: 200, body: { instanceId, samples, latest } });

  test('peer history backfills 24h then resumes from the newest stored sample inclusively', async () => {
    const db = makeDb();
    const cursors = [];
    const machine = { instanceId: 'peer-a' };
    const readRemote = async since => {
      cursors.push(since);
      return okBody('peer-a', [{ at: T - 3600000, cpuPct: 1 }, { at: T - 1800000, cpuPct: 2 }], { at: T - 900000, cpuPct: 3 });
    };
    const first = await refreshMachineHistory(machine, { db, now: T, readRemote });
    assert.deepStrictEqual(cursors, [T - WINDOW]);
    assert.deepStrictEqual(first.samples.map(sample => sample.at), [T - 3600000, T - 1800000, T - 900000]);
    assert.strictEqual(first.latest.at, T - 900000);
    assert.strictEqual(first.checkedAt, T);
    const second = await refreshMachineHistory(machine, { db, now: T, readRemote });
    assert.deepStrictEqual(cursors, [T - WINDOW, T - 900000]);
    assert.strictEqual(second.samples.length, 3);
  });

  test('peer history identity mismatch writes nothing', async () => {
    const db = makeDb();
    await assert.rejects(refreshMachineHistory({ instanceId: 'peer-b' }, { db, now: T,
      readRemote: async () => okBody('other-peer', [{ at: T - 1000 }]) }),
    error => error.code === 'machine_identity_mismatch' && error.status === 502);
    assert.strictEqual(db.writes(), 0);
  });

  test('peer history coalesces one machine refresh and releases the flight after failure', async () => {
    const db = makeDb();
    let dials = 0, release, started;
    const gate = new Promise(resolve => { release = resolve; });
    const dialing = new Promise(resolve => { started = resolve; });
    const readRemote = async () => { dials++; started(); await gate; return okBody('peer-c', [{ at: T - 5000 }]); };
    const pending = Array.from({ length: 12 }, () => refreshMachineHistory({ instanceId: 'peer-c' }, { db, now: T, readRemote }));
    await dialing;
    assert.strictEqual(dials, 1);
    release();
    const results = await Promise.all(pending);
    assert.strictEqual(results.length, 12);
    assert.strictEqual(db.writes(), 1);
    await assert.rejects(refreshMachineHistory({ instanceId: 'peer-c' }, { db, now: T,
      readRemote: async () => ({ ok: false, status: 503 }) }), error => error.status === 503);
    const recovered = await refreshMachineHistory({ instanceId: 'peer-c' }, { db, now: T, readRemote });
    assert.strictEqual(recovered.samples.length, 1);
    assert.strictEqual(dials, 2);
  });

  test('peer history flights are isolated by database and machine id', async () => {
    const dbA = makeDb(), dbB = makeDb();
    let dials = 0;
    const call = (db, id) => refreshMachineHistory({ instanceId: id }, { db, now: T,
      readRemote: async () => { dials++; return okBody(id, [{ at: T - 1000 }]); } });
    await Promise.all([call(dbA, 'peer-e'), call(dbB, 'peer-e'), call(dbA, 'peer-f')]);
    assert.strictEqual(dials, 3);
    assert.strictEqual(dbA.writes(), 2);
    assert.strictEqual(dbB.writes(), 1);
  });
}

{
  const { handleRemoteHistory, probeHostStats } = require('../lib/machine-host-history');
  const T = 1800000000000, PEER = 'history-peer';
  function makeDb(seed) {
    let row = seed || { samples: [], checkedAt: 0 }, writes = 0;
    return {
      writes: () => writes,
      row: () => row,
      async readPeerHostHistory() { return { samples: row.samples.slice(), checkedAt: row.checkedAt }; },
      async recordPeerHostSamples({ samples, checkedAt }) {
        writes++;
        const merged = new Map(row.samples.map(sample => [sample.at, sample]));
        samples.forEach(sample => merged.set(sample.at, sample));
        row = { samples: [...merged.values()].sort((a, b) => a.at - b.at), checkedAt };
      },
    };
  }
  function harness({ db = makeDb(), health = 'restarting', machines, credentials = true, forward } = {}) {
    const sent = [], dials = [];
    return { sent, dials, options: {
      db, registry: { listMachines: () => ({ machines: machines || [{ instanceId: PEER, health }] }) },
      localInstanceId: 'hub-local', now: T,
      forwardedByOf: req => req.headers['x-ctm-forwarded-by'] || '',
      buildPeerControlHeaders: () => credentials ? { Authorization: 'Bearer fixture' } : null,
      sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
      forwardMachineHttp: async request => { dials.push(request); return forward ? forward(request) : { ok: false, status: 503 }; },
    } };
  }
  const url = id => new URL('http://localhost/api/host/stats?since=0&machine=' + (id || PEER));
  const body = extra => ({ ok: true, status: 200, text: JSON.stringify({ instanceId: PEER, samples: [], latest: null, ...extra }) });
  const run = (h, u = url(), headers = {}) => handleRemoteHistory({ headers }, {}, u, h.options);

  test('retained history is served immediately during restart and when its refresh is delayed', async () => {
    for (const health of ['restarting', 'unreachable', 'reachable']) {
      const row = { samples: [{ at: T - 120000, cpuPct: 1 }], checkedAt: T - 90000 };
      const h = harness({ health, db: makeDb(row) });
      await run(h);
      assert.strictEqual(h.sent[0].status, 200);
      assert.strictEqual(h.sent[0].payload.history.state, 'cached');
      assert.deepStrictEqual(h.sent[0].payload.samples, row.samples);
      assert.strictEqual(h.dials.length, 0);
    }
    const live = harness({ health: 'reachable', db: makeDb({ samples: [{ at: T - 1000 }], checkedAt: T - 1000 }) });
    await run(live);
    assert.strictEqual(live.sent[0].payload.history.state, 'live');
    assert.strictEqual(live.dials.length, 0);
  });

  test('remote history keeps local/latest-only handling and refuses loop, unknown and missing credentials', async () => {
    const h = harness();
    assert.strictEqual(await run(h, new URL('http://localhost/api/host/stats?machine=' + PEER)), false);
    assert.strictEqual(await run(h, url('hub-local')), false);
    assert.strictEqual(await run(h, new URL('http://localhost/api/host/stats?since=0')), false);
    await run(h, url(), { 'x-ctm-forwarded-by': 'other-hub' });
    assert.strictEqual(h.sent[0].status, 400);
    const unknown = harness({ machines: [] });
    await run(unknown);
    assert.strictEqual(unknown.sent[0].status, 404);
    const missing = harness({ credentials: false });
    await run(missing);
    assert.strictEqual(missing.sent[0].status, 503);
    assert.strictEqual(missing.sent[0].payload.code, 'peer_credential_missing');
    assert.strictEqual(h.dials.length + unknown.dials.length + missing.dials.length, 0);
  });

  test('remote history honors the machine header and query precedence', async () => {
    const h = harness();
    await run(h, new URL('http://localhost/api/host/stats?since=0'), { 'x-ctm-machine': PEER });
    assert.strictEqual(h.sent[0].payload.instanceId, PEER);
    const query = harness();
    await run(query, url(), { 'x-ctm-machine': 'unknown-header' });
    assert.strictEqual(query.sent[0].payload.instanceId, PEER);
    const padded = harness();
    await run(padded, url(encodeURIComponent(' ' + PEER + ' ')));
    assert.strictEqual(padded.sent[0].payload.instanceId, PEER);
    const blankQuery = harness();
    await run(blankQuery, url('%20%20'), { 'X-CTM-Machine': ' ' + PEER + ' ' });
    assert.strictEqual(blankQuery.sent[0].payload.instanceId, PEER);
    assert.strictEqual(await run(harness(), url(encodeURIComponent(' hub-local '))), false);
  });

  test('cold unavailable, successfully empty and populated history are different read states', async () => {
    const offline = harness();
    await run(offline);
    assert.strictEqual(offline.sent[0].payload.history.state, 'unavailable');
    assert.strictEqual(offline.dials.length, 0);
    const failed = harness({ health: 'reachable' });
    await run(failed);
    assert.strictEqual(failed.sent[0].payload.history.state, 'unavailable');
    assert.strictEqual(failed.dials.length, 1);
    const empty = harness({ health: 'reachable', forward: () => body() });
    await run(empty);
    assert.strictEqual(empty.sent[0].payload.history.state, 'empty');
    assert.strictEqual(empty.options.db.writes(), 1);
    const samples = [{ at: T - 2000, cpuPct: 8 }, { at: T - 1000, cpuPct: 9 }];
    const populated = harness({ health: 'reachable', forward: () => body({ samples, latest: samples[1] }) });
    await run(populated, new URL('http://localhost/api/host/stats?since=' + (T - 1500) + '&machine=' + PEER));
    const result = populated.sent[0].payload;
    assert.strictEqual(result.history.state, 'live');
    assert.strictEqual(result.history.checkedAt, T);
    assert.strictEqual(result.history.lastSampleAt, T - 1000);
    assert.deepStrictEqual(result.samples, [samples[1]]);
    assert.strictEqual(populated.options.db.row().samples.length, 2);
  });

  test('auth and identity refusals do not become empty history or write to the cache', async () => {
    for (const status of [401, 403]) {
      const h = harness({ health: 'reachable', forward: () => ({ ok: true, status, text: '{}' }) });
      await run(h);
      assert.strictEqual(h.sent[0].status, status);
      assert.strictEqual(h.options.db.writes(), 0);
    }
    const wrong = harness({ health: 'reachable', forward: () => body({ instanceId: 'other-peer' }) });
    await run(wrong);
    assert.strictEqual(wrong.sent[0].status, 502);
    assert.strictEqual(wrong.sent[0].payload.code, 'machine_identity_mismatch');
    assert.strictEqual(wrong.options.db.writes(), 0);
    const broken = harness({ db: { async readPeerHostHistory() { throw new Error('fixture db down'); } } });
    await run(broken);
    assert.strictEqual(broken.sent[0].status, 500);
    assert.strictEqual(broken.dials.length, 0);
  });

  test('registry history probe returns only the fresh member sample and never promotes a failed read', async () => {
    const db = makeDb(), paths = [], sample = { at: T - 1000, cpuPct: 5 };
    const latest = await probeHostStats('http://peer', { db, instanceId: PEER, now: T,
      readJson: async (target, path) => { paths.push(path); return { ok: true, status: 200, body: { instanceId: PEER, samples: [sample], latest: sample } }; } });
    assert.deepStrictEqual(latest, sample);
    assert.deepStrictEqual(paths, ['/api/host/stats?since=' + (T - 86400000)]);
    assert.strictEqual(db.row().samples.length, 1);
    assert.strictEqual(await probeHostStats('http://peer', { db, instanceId: PEER, now: T,
      readJson: async () => ({ ok: false, status: 502 }) }), null);
    assert.deepStrictEqual(db.row().samples, [sample]);
    assert.strictEqual(await probeHostStats('http://peer', { db, instanceId: PEER, now: T,
      readJson: async () => ({ ok: true, body: { instanceId: PEER, samples: [] } }) }), null);
    const legacyPaths = [];
    const legacy = await probeHostStats('http://peer', { db: null,
      readJson: async (target, path) => { legacyPaths.push(path); return { ok: true, body: { latest: sample } }; } });
    assert.deepStrictEqual(legacy, sample);
    assert.deepStrictEqual(legacyPaths, ['/api/host/stats?latest=1']);
  });
}
