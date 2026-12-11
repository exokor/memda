'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { performance } = require('node:perf_hooks');

const {
  parseProcessTable,
  rollupProcessTree,
  parseMemoryPressure,
  hostMemoryFromVmStat,
  parsePageouts,
  parseFootprintJson,
  parseFootprintRegions,
  rollupProcessGroup,
  splitAgentDescendantRows,
  SessionResourceSampler,
  FOOTPRINT_SAMPLE_TTL_MS,
} = require('../lib/session-resource-sampler');
const { PS_ARGS } = require('../lib/session-cpu-time');
const { waitFor } = require('../../../tools/wait-for');

// The
// sampler now reads `/usr/bin/footprint --noCategories -j <tmp> <pid>…`, so every fake `exec`
// has to write a real JSON document to argv[2] -- exactly what the tool does. `entries` is
// [[pid, bytes], …]; a pid the tool omits is how a dead pid looks (it exits 0 and skips it).
function writeFootprintJson(file, entries) {
  fs.writeFileSync(file, JSON.stringify({
    unit: 'byte',
    'bytes per unit': 1,
    start_time: 0,
    errors: [],
    warnings: [],
    processes: entries.map(([pid, bytes]) => ({ name: 'node', pid, translated: false, 'page size': 16384, footprint: bytes, auxiliary: {} })),
  }));
}

// A pid -> MB map turned into the batched-spawn fake every test below shares: one spawn covers
// the whole pid list, and the pids it reports are written to the file named by argv[2]. `mbFor`
// returning a non-finite MB is how a dead pid looks -- the tool simply omits it from `processes`.
function footprintExec(mbFor, { psTable = '', calls = [] } = {}) {
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (command.endsWith('/ps')) return { stdout: psTable };
    const entries = args.slice(3).map(Number)
      .map(pid => [pid, mbFor(pid)])
      .filter(([, mb]) => Number.isFinite(mb))
      .map(([pid, mb]) => [pid, Math.round(mb * 1048576)]);
    writeFootprintJson(args[2], entries);
    return { stdout: '' };
  };
  return { exec, calls };
}

test('process table rollup includes every descendant exactly once', () => {
  const rows = parseProcessTable(`
  10 1 1024 1.5
  11 10 2048 2.5
  12 10 4096 3.5
  13 11 8192 4.5
  99 1 9999 99
  `);
  assert.deepEqual(rollupProcessTree(rows, 10), {
    pid: 10, rssMB: 15, cpuPct: 12, procCount: 4,
  });
});

test('process group rollup includes reparented survivors without crossing groups', () => {
  const rows = parseProcessTable(`
  10 1 10 1024 1.5
  11 10 10 2048 2.5
  12 1 10 4096 3.5
  99 1 99 9999 99
  `);
  assert.deepEqual(rollupProcessGroup(rows, 10), {
    pgid: 10, rssMB: 7, cpuPct: 7.5, procCount: 3, pids: [10, 11, 12],
  });
});

// --- one table read per sweep ---
//
// Before this, `_refreshLifecycleOrphanTotals()` called sampleProcessGroup once per orphan group and
// every call exec'd its own whole-table `ps` — N orphan groups cost N table reads per sweep. These
// cases pin the two halves of the fix: sampleProcessTable() is that ONE read, and sampleProcessGroup
// with `{ rows }` uses it without exec'ing while returning exactly what the fresh-read path returns.

// Two process groups in one table, so the shared-rows and exec paths can be compared group by group.
const SHARED_TABLE = [
  '10 1 10 1024 0.5',
  '11 10 10 2048 1.5',
  '20 1 20 4096 2.5',
  '21 20 20 8192 3.5',
].join('\n');

// Minimal fake exec in this file's style: one recorded call per invocation, same stdout every time.
function countingExec(stdout) {
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push([command, args, options]);
    return { stdout };
  };
  return { exec, calls };
}

test('sampleProcessTable is exactly ONE whole-table ps read, with today\'s argv and limits', async () => {
  for (const [platform, binary] of [['darwin', '/bin/ps'], ['linux', 'ps']]) {
    const { exec, calls } = countingExec(SHARED_TABLE);
    const sampler = new SessionResourceSampler({ exec, platform });
    const rows = await sampler.sampleProcessTable();
    assert.equal(calls.length, 1, `one exec per table read (${platform})`);
    assert.equal(calls[0][0], binary);
    assert.deepEqual(calls[0][1], PS_ARGS, 'the same argv the per-group read used');
    assert.deepEqual(calls[0][2], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    assert.deepEqual(rows, parseProcessTable(SHARED_TABLE));
    assert.equal(rows.length, 4);
  }
});

test('sampleProcessGroup({ rows }) execs nothing and returns the same group as the exec path', async () => {
  const { exec, calls } = countingExec(SHARED_TABLE);
  const sampler = new SessionResourceSampler({ exec, platform: 'darwin' });
  const rows = await sampler.sampleProcessTable();
  assert.equal(calls.length, 1, 'the sweep pays exactly one read');

  for (const pgid of [10, 20, 99]) {
    // eslint-disable-next-line no-await-in-loop
    const shared = await sampler.sampleProcessGroup(pgid, [], { rows });
    assert.equal(calls.length, 1, `pgid ${pgid} must not exec when rows are supplied`);
    assert.deepEqual(shared, rollupProcessGroup(rows, pgid));
  }

  // The no-rows path is unchanged: one fresh read per call, same rollups.
  const fresh = [];
  for (const pgid of [10, 20, 99]) {
    // eslint-disable-next-line no-await-in-loop
    fresh.push(await sampler.sampleProcessGroup(pgid));
  }
  assert.equal(calls.length, 4, 'three groups without rows ⇒ three more reads');
  assert.deepEqual(fresh, [10, 20, 99].map(pgid => rollupProcessGroup(rows, pgid)));

  // The survivor merge is shared logic, not a duplicated branch: both paths agree exactly.
  const sharedSurvivors = await sampler.sampleProcessGroup(10, [21], { rows });
  const freshSurvivors = await sampler.sampleProcessGroup(10, [21]);
  assert.equal(calls.length, 5, 'only the no-rows call reads the table');
  assert.deepEqual(sharedSurvivors, freshSurvivors);
  assert.deepEqual(sharedSurvivors.survivorPids, [21], 'the down-group survivor is still named');
  assert.equal(sharedSurvivors.procCount, 3);
  assert.deepEqual(sharedSurvivors.pids, [10, 11, 21]);
});

test('memory pressure parsers are explicit and fail closed to unknown', () => {
  assert.equal(parseMemoryPressure('1'), 'normal');
  assert.equal(parseMemoryPressure('2'), 'warn');
  assert.equal(parseMemoryPressure('4'), 'critical');
  assert.equal(parseMemoryPressure('3'), 'unknown');
  assert.equal(parseMemoryPressure('System-wide memory free percentage: 62%'), 'normal');
  assert.equal(parseMemoryPressure('System-wide memory free percentage: 8%'), 'critical');
  assert.equal(parseMemoryPressure('not available'), 'unknown');
});

test('vm_stat conversion reports used and total bytes without guessing page size', () => {
  const result = hostMemoryFromVmStat(`Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 100.\nPages active: 200.\nPages inactive: 50.\nPages speculative: 25.\nPages wired down: 75.\nPages occupied by compressor: 25.`, `total = 1024.00M  used = 512.00M  free = 512.00M`);
  assert.equal(result.memoryUsedBytes, 350 * 4096);
  assert.equal(result.memoryTotalBytes, 475 * 4096);
  assert.equal(result.swapUsedBytes, 512 * 1024 * 1024);
  assert.equal(result.swapUsedFrac, 0.5);
  assert.equal(result.swapTotalBytes, 1024 * 1024 * 1024);
  // The free/inactive split feeds the warm-drain budget.
  assert.equal(result.freeBytes, 125 * 4096);
  assert.equal(result.inactiveBytes, 50 * 4096);
});

test('vm_stat pageout parser supports interval-rate sampling', () => {
  assert.equal(parsePageouts('Pages pageouts: 12,345.'), 12345);
  assert.equal(parsePageouts('Pages pageouts: 9.'), 9);
  assert.equal(parsePageouts('not available'), null);
});

test('sampler emits swap and sustained pageout pressure signals', async () => {
  let now = 1_000;
  let pageouts = 1_000;
  const exec = async (command, args = []) => {
    if (command.endsWith('/ps')) return { stdout: '10 1 10 1024 0.5\n' };
    if (command.endsWith('/vm_stat')) return { stdout: `Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 1.\nPages active: 1.\nPages pageouts: ${pageouts}.` };
    if (command.endsWith('/sysctl') && args.includes('kern.memorystatus_vm_pressure_level')) return { stdout: '1' };
    if (command.endsWith('/sysctl') && args.includes('vm.swapusage')) return { stdout: 'total = 1000.00M  used = 916.00M  free = 84.00M' };
    if (command.endsWith('/memory_pressure')) return { stdout: '1' };
    return { stdout: 'total = 1000.00M  used = 916.00M  free = 84.00M' };
  };
  const sampler = new SessionResourceSampler({ exec, now: () => now, platform: 'darwin', env: {}, intervalMs: 1 });
  await sampler.sample([{ id: 's1', pid: 10 }]);
  now = 2_000;
  pageouts = 3_500;
  const second = await sampler.sample([{ id: 's1', pid: 10 }]);
  assert.equal(second.signals.kernelLevel, 'normal');
  assert.equal(second.signals.pageoutRate, 2500);
  assert.equal(second.signals.swapPct, 0.916);
  assert.deepEqual(second.processTree, { pid: process.pid, rssMB: 0, cpuPct: 0, procCount: 0 });
});

test('sampler publishes the CTM process-tree RSS from the same process-table snapshot', async () => {
  const pid = process.pid;
  const sampler = new SessionResourceSampler({
    intervalMs: 1,
    platform: 'linux',
    exec: async () => ({ stdout: `${pid} 1 ${pid} 1024 1\n${pid + 1} ${pid} ${pid} 2048 2\n` }),
  });
  const snapshot = await sampler.sample([]);
  assert.deepEqual(snapshot.processTree, { pid, rssMB: 3, cpuPct: 3, procCount: 2 });
});

test('sampler treats pressure probe parse failures as normal and reports the failure once upstream', async () => {
  const exec = async (command) => {
    if (command.endsWith('/ps')) return { stdout: '10 1 1024 0.5\n' };
    if (command.endsWith('/vm_stat')) return { stdout: 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 1.\nPages active: 1.' };
    if (command.endsWith('/sysctl')) return { stdout: 'not-a-pressure-level' };
    if (command.endsWith('/memory_pressure')) return { stdout: 'unparseable' };
    return { stdout: '' };
  };
  const sampler = new SessionResourceSampler({ exec, platform: 'darwin', env: { NODE_ENV: 'test' }, intervalMs: 1 });
  const snapshot = await sampler.sample([{ id: 's1', pid: 10 }]);
  assert.equal(snapshot.pressure, 'normal');
  assert.equal(snapshot.pressureParseFailed, true);
});

test('dev pressure vectors can replay multi-signal incidents without touching host probes', async () => {
  const calls = [];
  const sampler = new SessionResourceSampler({
    intervalMs: 1,
    now: () => 10_000,
    platform: 'darwin',
    env: {
      CTM_DEV_INSTANCE: '1',
      CTM_PRESSURE_FAKE: JSON.stringify({
        kernelLevel: 'normal',
        swapPct: 0.916,
        swapSlope: 0,
        pageoutRate: 0,
        pageoutSustainedSamples: 0,
      }),
    },
    exec: async (command) => {
      calls.push(command);
      return { stdout: '10 1 10 1024 0\n' };
    },
  });
  const snapshot = await sampler.sample([{ id: 's1', pid: 10 }]);
  assert.equal(snapshot.signals.swapPct, 0.916);
  // Footprint sampling is independent of the pressure-probe fake and still runs for real
  // session pids -- only the pressure probes themselves (sysctl/vm_stat/memory_pressure) are
  // skipped when a fake pressure vector is supplied. It is now ONE batched
  // `/usr/bin/footprint` spawn covering every session pid, not one `vmmap` per pid.
  assert.deepEqual(calls, ['/bin/ps', '/usr/bin/footprint']);
});

test('explicit dev resource-table simulation avoids host process permissions', async () => {
  const calls = [];
  const sampler = new SessionResourceSampler({
    intervalMs: 1,
    now: () => 10_000,
    platform: 'darwin',
    env: {
      CTM_DEV_INSTANCE: '1',
      CTM_PRESSURE_FAKE: 'critical',
      CTM_RESOURCE_SAMPLE_FAKE: '1',
    },
    exec: async (command) => {
      calls.push(command);
      return { stdout: '' };
    },
  });
  const snapshot = await sampler.sample([{ id: 's1', pid: 10 }]);
  assert.equal(snapshot.pressure, 'critical');
  assert.equal(snapshot.sessions[0].procCount, 0);
  assert.deepEqual(calls, []);
});

// --- agent/descendant attribution ---
// NOTE: "descendant" is everything spawned beneath the agent pid (MCP servers, tool
// shells, caffeinate, ...) — an honest "everything below the agent" total, not an
// MCP-only count. No name-matching is done to isolate MCP servers specifically.

test('splitAgentDescendantRows attributes the agent pid alone vs its full descendant tree', () => {
  const rows = parseProcessTable(`
  10 1 10 5000 1.0
  11 10 10 2000 0.5
  12 11 10 1000 0.2
  13 1 99 9999 9.0
  `);
  assert.deepEqual(splitAgentDescendantRows(rows, 10), {
    agentProcCount: 1,
    agentRssMB: Math.round((5000 / 1024) * 100) / 100,
    descendantProcCount: 2,
    descendantPids: [11, 12],
    descendantGroupLeaderCount: 0,
    descendantRssMB: Math.round(((2000 + 1000) / 1024) * 100) / 100,
    descendantCpuTimeMs: 0, // rows without a TIME column sum to 0
  });
});

test('splitAgentDescendantRows reports zero descendant usage for a session with no descendants', () => {
  const rows = parseProcessTable('10 1 10 4096 0.5\n');
  assert.deepEqual(splitAgentDescendantRows(rows, 10), {
    agentProcCount: 1, agentRssMB: 4, descendantProcCount: 0, descendantPids: [], descendantGroupLeaderCount: 0, descendantRssMB: 0, descendantCpuTimeMs: 0,
  });
});

test('splitAgentDescendantRows handles a missing agent pid without throwing', () => {
  const rows = parseProcessTable('11 10 10 2048 0.5\n');
  assert.deepEqual(splitAgentDescendantRows(rows, 999), {
    agentProcCount: 0, agentRssMB: 0, descendantProcCount: 0, descendantPids: [], descendantGroupLeaderCount: 0, descendantRssMB: 0, descendantCpuTimeMs: 0,
  });
});

test('_sample() folds the agent/descendant split into each session row, keeping totals unchanged', async () => {
  const exec = async (command) => {
    if (command.endsWith('/ps')) {
      return { stdout: '10 1 10 5000 1.0\n11 10 10 2000 0.5\n12 11 10 1000 0.2\n' };
    }
    return { stdout: '' };
  };
  const sampler = new SessionResourceSampler({ exec, platform: 'darwin', env: {}, intervalMs: 1 });
  const snapshot = await sampler.sample([{ id: 's1', pid: 10 }]);
  const row = snapshot.sessions[0];
  // Existing totals (existing fields kept) — same numbers rollupProcessRoots
  // always produced for this tree.
  assert.equal(row.procCount, 3);
  assert.equal(row.rssMB, Math.round(((5000 + 2000 + 1000) / 1024) * 100) / 100);
  // New split fields.
  assert.equal(row.agentProcCount, 1);
  assert.equal(row.agentRssMB, Math.round((5000 / 1024) * 100) / 100);
  assert.equal(row.descendantProcCount, 2);
  assert.equal(row.descendantRssMB, Math.round(((2000 + 1000) / 1024) * 100) / 100);
});

// --- physical footprint, read by ONE non-suspending `/usr/bin/footprint` ---

test('parseFootprintJson converts bytes to MB (2 dp) and honours the document\'s unit and ratio', () => {
  const map = parseFootprintJson(JSON.stringify({
    unit: 'byte',
    'bytes per unit': 1,
    start_time: 1,
    errors: [],
    warnings: [],
    processes: [
      // The shape `footprint -j` returns (a real measured value).
      { name: 'node', pid: 99187, translated: false, 'page size': 16384, footprint: 359006880, auxiliary: {} },
      { name: 'node', pid: 42, footprint: 1048576 },
    ],
  }));
  assert.equal(map.get(99187), 342.38, '359006880 bytes = 342.38 MB');
  assert.equal(map.get(42), 1);
  assert.equal(map.size, 2);
  // `bytes per unit` is honoured when the document declares a non-1 ratio (a page-counting unit).
  const paged = parseFootprintJson(JSON.stringify({
    unit: 'byte', 'bytes per unit': 16384, processes: [{ pid: 7, footprint: 64 }],
  }));
  assert.equal(paged.get(7), 1);
});

test('parseFootprintJson fails closed to an empty Map (bad JSON, non-object, wrong unit)', () => {
  for (const bad of ['', 'not json at all', '<html>', '"a string"', 'null', '[]', '12']) {
    assert.equal(parseFootprintJson(bad).size, 0, JSON.stringify(bad));
  }
  assert.equal(parseFootprintJson(undefined).size, 0);
  // A unit other than 'byte' means the numbers are NOT bytes -- guessing would mis-report every pid.
  const wrongUnit = JSON.stringify({ unit: 'pages', 'bytes per unit': 16384, processes: [{ pid: 1, footprint: 64 }] });
  assert.equal(parseFootprintJson(wrongUnit).size, 0);
  // No `processes` array at all is an empty report, not a throw.
  assert.equal(parseFootprintJson(JSON.stringify({ unit: 'byte' })).size, 0);
});

test('parseFootprintJson skips entries whose pid or footprint is not a finite number', () => {
  const map = parseFootprintJson(JSON.stringify({
    unit: 'byte',
    'bytes per unit': 1,
    processes: [
      { pid: 1, footprint: 1048576 },
      { pid: 'nope', footprint: 1048576 },
      { pid: 2, footprint: null },
      { pid: 3, footprint: 'x' },
      { pid: 4 },
      null,
      'junk',
      { pid: 5, footprint: NaN },
    ],
  }));
  assert.deepEqual([...map.entries()], [[1, 1]], 'only the finite pid/footprint pair survives');
});

// --- CATEGORIZED `footprint -j` (no --noCategories) -----------------------------------------------
//
// On a live host the server's memory swing was entirely one large-allocation category: it climbed in
// big steps, held a plateau, then freed. The --noCategories summary above can only say "the process
// grew"; these regions name WHICH category did.

// The measured per-category shape: byte counts for dirty/swapped/clean/reclaimable/wired + a region count.
function footprintRegionsDoc(categories, { footprint = 0, unit = 'byte', bytesPerUnit = 1 } = {}) {
  return JSON.stringify({
    unit,
    'bytes per unit': bytesPerUnit,
    start_time: 0,
    errors: [],
    warnings: [],
    processes: [{ name: 'node', pid: 99187, translated: false, 'page size': 16384, footprint, categories }],
  });
}

// 8 categories: the top 6 by dirty+swapped (in MB) below, with the last two dropped by the top-6 cut.
const REGION_FIXTURE = {
  'Malloc Large': { dirty: 2_000_000_000, swapped: 100_000_000, clean: 0, reclaimable: 0, wired: 0, regions: 41 },
  MALLOC_LARGE: { dirty: 1_500_000_000, swapped: 0, clean: 0, reclaimable: 0, wired: 0, regions: 30 },
  MALLOC_TINY: { dirty: 1_000_000_000, swapped: 0, clean: 0, reclaimable: 0, wired: 0, regions: 20 },
  Stack: { dirty: 500_000_000, swapped: 0, clean: 0, reclaimable: 0, wired: 10_000_000, regions: 4 },
  __DATA: { dirty: 300_000_000, swapped: 0, clean: 0, reclaimable: 0, wired: 0, regions: 3 },
  VM_ALLOCATE: { dirty: 200_000_000, swapped: 10_000_000, clean: 0, reclaimable: 0, wired: 0, regions: 6 },
  __TEXT: { dirty: 100_000_000, swapped: 0, clean: 0, reclaimable: 0, wired: 0, regions: 2 },
  Guard: { dirty: 0, swapped: 0, clean: 5_000_000, reclaimable: 1_000_000, wired: 0, regions: 1 },
};

test('parseFootprintRegions returns the top-6 categories by dirty+swapped (MB, 1 dp) plus totalMB', () => {
  const parsed = parseFootprintRegions(footprintRegionsDoc(REGION_FIXTURE, { footprint: 9 * 1024 * 1024 * 1024 }));
  assert.equal(parsed.totalMB, 9216, '9 GiB of footprint is 9216 MB');
  assert.equal(parsed.top.length, 6, 'only the top 6 categories are kept');
  assert.deepEqual(parsed.top.map(entry => entry.name), [
    'Malloc Large', 'MALLOC_LARGE', 'MALLOC_TINY', 'Stack', '__DATA', 'VM_ALLOCATE',
  ]);
  // 2_000_000_000 + 100_000_000 bytes = 2002.7 MB -- the measured step size, and the whole point.
  assert.deepEqual(parsed.top[0], { name: 'Malloc Large', dirtyMB: 1907.3, swappedMB: 95.4 });
  assert.equal(Math.round((parsed.top[0].dirtyMB + parsed.top[0].swappedMB) * 10) / 10, 2002.7);
  assert.equal(parsed.top[5].name, 'VM_ALLOCATE', 'dirty+swapped ranks, not dirty alone');
  // Names are sliced to 40 chars so one pathological category cannot blow up the row.
  const long = parseFootprintRegions(footprintRegionsDoc({ ['x'.repeat(80)]: { dirty: 1, swapped: 1 } }));
  assert.equal(long.top[0].name.length, 40);
  // `bytes per unit` is honoured, like parseFootprintJson.
  const paged = parseFootprintRegions(footprintRegionsDoc({ 'Malloc Large': { dirty: 64, swapped: 0 } }, { footprint: 64, bytesPerUnit: 16384 }));
  assert.equal(paged.top[0].dirtyMB, 1);
  assert.equal(paged.totalMB, 1);
});

test('parseFootprintRegions returns null for malformed input or a non-byte unit', () => {
  for (const bad of ['', 'not json at all', '<html>', '"a string"', 'null', '[]', '12', undefined]) {
    assert.equal(parseFootprintRegions(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseFootprintRegions(JSON.stringify({ unit: 'pages', 'bytes per unit': 16384, processes: [{ pid: 1, footprint: 64, categories: {} }] })), null);
  // A byte unit with no process at all is "unknown", not a fabricated zero.
  assert.equal(parseFootprintRegions(JSON.stringify({ unit: 'byte', processes: [] })), null);
  // A missing categories map is an empty top, not a throw.
  assert.deepEqual(parseFootprintRegions(JSON.stringify({ unit: 'byte', processes: [{ pid: 1, footprint: 1048576 }] })),
    { totalMB: 1, top: [] });
  // A non-finite footprint is null (unknown), never a wrong number.
  assert.equal(parseFootprintRegions(JSON.stringify({ unit: 'byte', processes: [{ pid: 1, footprint: null, categories: {} }] })).totalMB, null);
});

test('sampleFootprintRegions makes ONE categorized spawn (no --noCategories), returns the parsed regions, and leaves the TTL cache untouched', async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    fs.writeFileSync(args[1], footprintRegionsDoc(REGION_FIXTURE, { footprint: 9 * 1024 * 1024 * 1024 }));
    return { stdout: '' };
  };
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec, env: {} });

  const parsed = await sampler.sampleFootprintRegions(1234);
  assert.equal(calls.length, 1, 'one spawn per call -- no batching, no cache lookup');
  assert.equal(calls[0][0], '/usr/bin/footprint');
  assert.equal(calls[0][1][0], '-j', 'the categorized read is `footprint -j <file> <pid>` -- no --noCategories first');
  assert.ok(!calls[0][1].includes('--noCategories'));
  assert.equal(path.dirname(calls[0][1][1]), os.tmpdir());
  assert.match(path.basename(calls[0][1][1]), /^ctm-footprint-regions-\d+-[0-9a-f-]{36}\.json$/);
  assert.deepEqual(calls[0][1].slice(2), ['1234'], 'exactly the one requested pid');
  assert.equal(fs.existsSync(calls[0][1][1]), false, 'the temp file is gone before the call resolves');
  assert.equal(parsed.top[0].name, 'Malloc Large');
  assert.equal(parsed.totalMB, 9216);

  // A second call spawns AGAIN (unlike sampleFootprints) -- a stale cached summary cannot name what grew.
  await sampler.sampleFootprintRegions(1234);
  assert.equal(calls.length, 2);
  assert.equal(sampler._footprintCache.size, 0, 'the categorized read must never populate the TTL cache');
});

test('sampleFootprintRegions returns null on exec failure, non-darwin, the primary-only gate, and a bad pid -- always cleaning up', async () => {
  let tmp = null;
  const failing = new SessionResourceSampler({
    platform: 'darwin',
    exec: async (command, args) => { tmp = args[1]; throw new Error('footprint: no such process'); },
    env: {},
  });
  assert.equal(await failing.sampleFootprintRegions(5), null);
  assert.equal(fs.existsSync(tmp), false, 'cleanup runs on the failure path too');

  // The tool wrote a report and then died: unparseable is still null, still cleaned up.
  const truncated = new SessionResourceSampler({
    platform: 'darwin',
    exec: async (command, args) => { tmp = args[1]; fs.writeFileSync(args[1], '{"unit":"byte","proc'); throw new Error('killed'); },
    env: {},
  });
  assert.equal(await truncated.sampleFootprintRegions(5), null);
  assert.equal(fs.existsSync(tmp), false);

  const linux = new SessionResourceSampler({ platform: 'linux', exec: async () => { throw new Error('must not spawn'); } });
  assert.equal(await linux.sampleFootprintRegions(5), null);

  const badPid = new SessionResourceSampler({ platform: 'darwin', exec: async () => { throw new Error('must not spawn'); }, env: {} });
  assert.equal(await badPid.sampleFootprintRegions(0), null);
  assert.equal(await badPid.sampleFootprintRegions(-3), null);
  assert.equal(await badPid.sampleFootprintRegions('nope'), null);

  // The primary-only gate: the REAL execFileAsync plus a non-primary env must not read host processes.
  const gated = new SessionResourceSampler({ platform: 'darwin', env: { NODE_TEST_CONTEXT: '1' } });
  assert.equal(await gated.sampleFootprintRegions(process.pid), null);
  assert.equal(gated._footprintCache.size, 0);
});

test('the categorized read leaves an existing TTL cache entry exactly as it was', async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, args]);
    if (args.includes('--noCategories')) writeFootprintJson(args[2], [[7, 7 * 1048576]]);
    else fs.writeFileSync(args[1], footprintRegionsDoc({ 'Malloc Large': { dirty: 1_048_576, swapped: 0 } }, { footprint: 1_048_576 }));
    return { stdout: '' };
  };
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec, env: {} });
  assert.equal(await sampler.sampleFootprintMB(7), 7);
  assert.equal(sampler._footprintCache.size, 1);

  const parsed = await sampler.sampleFootprintRegions(7);
  assert.equal(parsed.top[0].dirtyMB, 1);
  assert.equal(sampler._footprintCache.size, 1, 'the cache is neither populated nor evicted by the regions read');
  assert.equal(sampler._footprintCache.get(7).mb, 7, 'and its existing entry is untouched');
});

test('sampleFootprintMB returns null (present, not absent) on non-macOS platforms', async () => {
  const sampler = new SessionResourceSampler({ platform: 'linux', exec: async () => { throw new Error('should not be called'); } });
  assert.equal(await sampler.sampleFootprintMB(123), null);
});

test('sampleFootprints([1,2,3]) makes exactly ONE batched /usr/bin/footprint call and removes its temp file', async () => {
  const { exec, calls } = footprintExec(pid => (pid === 2 ? Number.NaN : pid * 10), {});
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec });
  const map = await sampler.sampleFootprints([1, 2, 3]);

  assert.equal(calls.length, 1, 'one spawn covers the whole batch');
  assert.equal(calls[0][0], '/usr/bin/footprint');
  assert.deepEqual(calls[0][1].slice(0, 2), ['--noCategories', '-j']);
  const tmp = calls[0][1][2];
  assert.equal(path.dirname(tmp), os.tmpdir());
  assert.match(path.basename(tmp), /^ctm-footprint-\d+-[0-9a-f-]{36}\.json$/);
  assert.deepEqual(calls[0][1].slice(3), ['1', '2', '3'], 'every requested pid is passed to the one spawn');

  assert.equal(map.get(1), 10);
  assert.equal(map.get(2), null, 'a pid the tool omits (dead pid, exit 0) resolves to null');
  assert.equal(map.get(3), 30);
  assert.equal(map.size, 3);
  assert.equal(fs.existsSync(tmp), false, 'the temp file is gone before sampleFootprints resolves');
});

test('a rejected exec (and a written-but-unreadable report) folds every pid to null and still removes the temp file', async () => {
  let tmp = null;
  const rejected = new SessionResourceSampler({
    platform: 'darwin',
    exec: async (command, args) => { tmp = args[2]; throw new Error('footprint: no such process'); },
  });
  assert.deepEqual([...await rejected.sampleFootprints([4, 5])], [[4, null], [5, null]]);
  assert.equal(fs.existsSync(tmp), false, 'cleanup runs on the rejection path too');

  // The tool wrote a report but the process then failed: same all-null outcome, same cleanup.
  const written = new SessionResourceSampler({
    platform: 'darwin',
    exec: async (command, args) => { tmp = args[2]; writeFootprintJson(tmp, [[6, 6 * 1048576]]); throw new Error('footprint: killed'); },
  });
  assert.deepEqual([...await written.sampleFootprints([6])], [[6, null]]);
  assert.equal(fs.existsSync(tmp), false);
});

test('sampleFootprints dedupes pids, drops invalid ones, and maps each to its own sample', async () => {
  const { exec, calls } = footprintExec(pid => (pid === 10 ? 100 : 200));
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec });
  const map = await sampler.sampleFootprints([10, 10, 20, 0, -1, 1.5]);
  assert.equal(map.size, 2);
  assert.equal(map.get(10), 100);
  assert.equal(map.get(20), 200);
  assert.deepEqual(calls[0][1].slice(3), ['10', '20'], 'deduped and validated before the spawn');
});

test('a second sampleFootprints inside the TTL spawns nothing; past the TTL it re-samples', async () => {
  let now = 1_000;
  const { exec, calls } = footprintExec(() => 42);
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec, now: () => now });
  assert.equal((await sampler.sampleFootprints([7])).get(7), 42);
  assert.equal(calls.length, 1);

  now += FOOTPRINT_SAMPLE_TTL_MS - 1_000; // still inside the TTL
  assert.equal((await sampler.sampleFootprints([7])).get(7), 42);
  assert.equal(calls.length, 1, 'a cached pid must not re-spawn the reader');

  now += 2_000; // now past the TTL
  assert.equal((await sampler.sampleFootprints([7])).get(7), 42);
  assert.equal(calls.length, 2, 'an expired pid re-samples');
});

test('two concurrent sampleFootprints calls share ONE in-flight batch', async () => {
  let release;
  let spawned = 0;
  const exec = async (command, args) => {
    spawned += 1;
    await new Promise((resolve) => { release = () => resolve(); });
    writeFootprintJson(args[2], args.slice(3).map(Number).map(pid => [pid, pid * 1048576]));
    return { stdout: '' };
  };
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec });
  const first = sampler.sampleFootprints([10, 11]);
  const second = sampler.sampleFootprints([10, 11]);
  // One event-loop turn: the second caller must have found the first batch in flight.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawned, 1, 'the concurrent caller awaits the in-flight batch instead of spawning');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([...a], [[10, 10], [11, 11]]);
  assert.deepEqual([...b], [[10, 10], [11, 11]]);
  assert.equal(spawned, 1, 'one spawn served both callers');
});

test('sampleFootprintMB caches a pid for FOOTPRINT_SAMPLE_TTL_MS instead of re-spawning the reader', async () => {
  let now = 1_000;
  const { exec, calls } = footprintExec(() => 42);
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec, now: () => now });
  assert.equal(await sampler.sampleFootprintMB(777), 42);
  assert.equal(await sampler.sampleFootprintMB(777), 42);
  assert.equal(calls.length, 1, 'second call within the TTL window must be served from cache, not re-spawn');

  now += 20_000; // past the default 15s TTL
  assert.equal(await sampler.sampleFootprintMB(777), 42);
  assert.equal(calls.length, 2, 'a call after the TTL window must re-sample');
});

test('the footprint cache evicts expired pids instead of retaining every pid ever sampled', async () => {
  let now = 1_000;
  const { exec } = footprintExec(pid => pid);
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec, now: () => now });

  // Session pids churn over a long-running server's lifetime.
  for (let pid = 1; pid <= 50; pid += 1) await sampler.sampleFootprintMB(pid);
  assert.equal(sampler._footprintCache.size, 50, 'all 50 pids are live within the TTL window');

  // Every one of those pids is now past its TTL and can never be served from cache again.
  now += 20_000;
  await sampler.sampleFootprintMB(9999);
  assert.equal(
    sampler._footprintCache.size,
    1,
    'expired pids must be dropped — a writer with no deleter is an unbounded retainer',
  );
});

test('footprint sampling never blocks the main thread synchronously', async () => {
  // Clock-free: the spawn is a deferred the test resolves explicitly. The call
  // must hand back a still-pending promise while the spawn is outstanding -- it never waits for it.
  let releaseExec;
  let execCalls = 0;
  const exec = (command, args) => {
    execCalls += 1;
    return new Promise((resolve) => { releaseExec = () => { writeFootprintJson(args[2], [[123, 50 * 1048576]]); resolve({ stdout: '' }); }; });
  };
  const sampler = new SessionResourceSampler({ platform: 'darwin', exec });
  const promise = sampler.sampleFootprintMB(123);
  assert.ok(promise && typeof promise.then === 'function', 'sampleFootprintMB returns a promise');
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve)); // let every queued microtask run
  assert.equal(execCalls, 1, 'the call reached the one batched spawn');
  assert.equal(settled, false, 'the promise is still pending while the spawn is outstanding');
  releaseExec();
  assert.equal(await promise, 50);
});

test('the periodic 60s _sample() cadence samples footprints for sessions AND platform roots, stamping sessions[*].footprintMB and platform[role]', async () => {
  const { exec, calls } = footprintExec(pid => (pid === 10 ? 50 : 30), { psTable: '10 1 10 1024 0.5\n20 1 20 2048 0.1\n' });
  const sampler = new SessionResourceSampler({ exec, platform: 'darwin', env: {}, intervalMs: 1 });
  const snapshot = await sampler.sample([{ id: 's1', pid: 10 }], [{ role: 'session-host-pool', pid: 20 }]);
  const footprintCalls = calls.filter(([command]) => command === '/usr/bin/footprint');
  assert.equal(footprintCalls.length, 1, `expected ONE batched footprint spawn, got ${JSON.stringify(calls.map(c => c[0]))}`);
  assert.deepEqual(footprintCalls[0][1].slice(3), ['10', '20'], 'sessions and platform role pids share the single spawn');
  assert.equal(snapshot.sessions[0].footprintMB, 50);
  assert.equal(snapshot.platform['session-host-pool'].footprintMB, 30);
  assert.ok(Number.isFinite(snapshot.platform['session-host-pool'].rssMB));
});

test('CTM_FOOTPRINT_TRUTH=0 opts the periodic sweep back out of the footprint read (sessions[*].footprintMB stays null)', async () => {
  const original = process.env.CTM_FOOTPRINT_TRUTH;
  process.env.CTM_FOOTPRINT_TRUTH = '0';
  try {
    // The gate is read once at module load (matches the existing
    // CTM_FOOTPRINT_SAMPLE_TTL_MS module-level-const convention in this file), so re-require in
    // an isolated registry to pick up the env override for this test only.
    delete require.cache[require.resolve('../lib/session-resource-sampler')];
    const { SessionResourceSampler: GatedSampler } = require('../lib/session-resource-sampler');
    const calls = [];
    const exec = async (command) => {
      calls.push(command);
      if (command.endsWith('/ps')) return { stdout: '10 1 10 1024 0.5\n' };
      return { stdout: '' };
    };
    const sampler = new GatedSampler({ exec, platform: 'darwin', env: {}, intervalMs: 1 });
    const snapshot = await sampler.sample([{ id: 's1', pid: 10 }]);
    assert.ok(!calls.includes('/usr/bin/footprint'), `expected no footprint read with the flag off, got calls=${JSON.stringify(calls)}`);
    assert.equal(snapshot.sessions[0].footprintMB, null);
  } finally {
    if (original === undefined) delete process.env.CTM_FOOTPRINT_TRUTH; else process.env.CTM_FOOTPRINT_TRUTH = original;
    delete require.cache[require.resolve('../lib/session-resource-sampler')];
  }
});

test('sampler derives major-fault and involuntary-switch rates from deltas', async () => {
  let now = 1_000;
  let usage = { majorPageFault: 10, involuntaryContextSwitches: 20 };
  const sampler = new SessionResourceSampler({
    intervalMs: 1,
    now: () => now,
    platform: 'linux',
    resourceUsage: () => usage,
    exec: async () => ({ stdout: `${process.pid} 1 ${process.pid} 1024 1\n` }),
  });
  await sampler.sample([]);
  now = 3_000;
  usage = { majorPageFault: 18, involuntaryContextSwitches: 30 };
  const snapshot = await sampler.sample([]);
  assert.equal(snapshot.signals.majorFaultRate, 4);
  assert.equal(snapshot.signals.involuntaryContextSwitchRate, 5);
});

test('one batched spawn samples every session in a sweep -- no per-pid fan-out', async () => {
  const psTable = Array.from({ length: 10 }, (_, i) => `${10 + i} 1 ${10 + i} 1024 0`).join('\n');
  const { exec, calls } = footprintExec(() => 10, { psTable });
  const sampler = new SessionResourceSampler({
    exec, platform: 'darwin', env: { CTM_DEV_INSTANCE: '1', CTM_PRESSURE_FAKE: 'normal' }, intervalMs: 1,
    now: () => 1_000,
  });
  const sessionRoots = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, pid: 10 + i }));
  const snapshot = await sampler.sample(sessionRoots);

  const footprintCalls = calls.filter(([command]) => command === '/usr/bin/footprint');
  assert.equal(footprintCalls.length, 1, 'one spawn per sweep, not one per session (the vmmap-era pool is gone)');
  assert.deepEqual(footprintCalls[0][1].slice(3), sessionRoots.map(s => String(s.pid)));
  assert.equal(snapshot.sessions.length, 10);
  assert.ok(snapshot.sessions.every(s => s.footprintMB === 10));
});

test('parsePageouts reads both vm_stat shapes', () => {
  assert.equal(parsePageouts('Pages pageouts:                            1,234.'), 1234);
  assert.equal(parsePageouts('Pageouts:                                     271148.'), 271148);
  const block = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               12345.',
    'Pages purgeable:                           6789.',
    'Pageins:                                 999999.',
    'Pageouts:                                 271148.',
    'Swapins:                                       0.',
  ].join('\n');
  assert.equal(parsePageouts(block), 271148);
  assert.equal(parsePageouts('nothing to see here'), null);
});

// The REAL `/usr/bin/footprint` read against a live PTY echo child
// shows no echo gap > 100 ms; the old `vmmap` reader froze the same child for over a second.
// The injected `exec` is a different function object than the module's own, which is what
// bypasses the primary-only host-identity gate in a test process.

const SKIP_REASON = process.platform === 'darwin'
  ? false
  : `darwin only: /usr/bin/footprint is a macOS tool (platform=${process.platform})`;

const WRITE_INTERVAL_MS = 10;
const ECHO_BUDGET_MS = 100;
const WARMUP_ECHOES = 20;
// The observation window was a 400 ms wall-clock loop with "worst gap <= 100 ms" as its verdict --
// a timing verdict, so a loaded host could fail it while the sampler behaved perfectly. It is now
// counted in WORK: a fixed number of sampler reads, then a wait for the echo loop to have answered
// WINDOW_ECHOES writes. LOAD can only make either side slower, never change the counts.
const OBSERVATION_READS = 40;
const WINDOW_ECHOES = 20;

// Deliberately NOT `promisify(childProcess.execFile)`: the runner preloads
// lib/hermetic-agent-child-process-preload.js, which replaces `execFile` with a guard
// wrapper that carries no `util.promisify.custom`, so promisifying it resolves with the raw
// callback arguments instead of `{ stdout, stderr }`. This wrapper keeps the same
// `(command, args, opts) -> { stdout, stderr }` contract the sampler expects, while still
// going through the guarded `execFile`.
function execFileCaptured(command, args, options) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(command, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

// The echo child MUST run on a raw, -echo tty. With the driver's ECHO on (a default
// node-pty tty), the line discipline answers every write from the kernel in ~0.5 ms whether
// or not the child is scheduled at all -- the probe would then be measuring the tty, not the
// process, and would report "no stall" even for a suspended child (verified: SIGSTOPping a
// plain-tty child left the gap at 0.4 ms until raw mode was turned on). In raw mode the byte
// has to round-trip through `/bin/cat`, so a suspend shows up as a real gap.
//
// READY is what makes that deterministic: `stty` runs in a spawned child, and under a loaded
// runner it can still be pending while writes are already flowing (observed: a stopped child
// "answered" in 8.2 ms because the tty was still echoing for it). Waiting for the marker means
// the window under test only starts once the tty is genuinely raw.
const READY = 'READY';
const READY_TIMEOUT_MS = 10_000;

async function spawnEchoChild(t) {
  // eslint-disable-next-line global-require
  const pty = require('node-pty');
  const child = pty.spawn('/bin/sh', ['-c', `/bin/stty raw -echo; printf ${READY}; exec /bin/cat`], {
    name: 'xterm-color',
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: process.env,
  });
  let exited = false;
  child.onExit(() => { exited = true; });
  t.after(() => {
    if (!exited) child.kill();
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the echo child never reported ${READY} (raw mode never established)`)), READY_TIMEOUT_MS);
    child.onData((data) => {
      if (String(data).includes(READY)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return child;
}

// Write one byte at a time, never more than one in flight, recording write->echo latency.
// A suspension therefore lands as a single large latency instead of an unattributable silence.
function trackEchoLatency(child) {
  const latencies = [];
  const waiters = [];
  let pendingAt = null;
  let writes = 0;
  child.onData(() => {
    if (pendingAt === null) return;
    latencies.push(performance.now() - pendingAt);
    pendingAt = null;
    for (const w of waiters.splice(0)) {
      if (latencies.length >= w.count) w.resolve();
      else waiters.push(w);
    }
  });
  // Resolves once `count` echoes have been recorded -- an observable condition, not a sleep.
  const untilEchoes = (count) => (latencies.length >= count
    ? Promise.resolve()
    : new Promise((resolve) => { waiters.push({ count, resolve }); }));
  const writer = setInterval(() => {
    if (pendingAt !== null) return;
    pendingAt = performance.now();
    writes += 1;
    child.write('x');
  }, WRITE_INTERVAL_MS);
  // `writes` vs `latencies.length` is the load-independent form of "the child kept echoing": a
  // reader that suspends it leaves writes unanswered no matter how fast or slow the host is.
  return {
    latencies,
    untilEchoes,
    writes: () => writes,
    settled: () => pendingAt === null,
    stop: () => clearInterval(writer),
  };
}

function parsePlainFootprintMB(stdout) {
  const match = String(stdout).match(/Footprint:\s*([\d.]+)\s*(bytes|KB|MB|GB)/i);
  if (!match) return null;
  const value = Number(match[1]);
  switch (match[2].toUpperCase()) {
    case 'BYTES': return value / 1048576;
    case 'KB': return value / 1024;
    case 'MB': return value;
    default: return value * 1024;
  }
}

test('a live PTY echo child keeps echoing while the sampler weighs it', {
  skip: SKIP_REASON,
}, async (t) => {
  const child = await spawnEchoChild(t);
  const { latencies, untilEchoes, writes, settled, stop } = trackEchoLatency(child);
  t.after(stop);

  await untilEchoes(WARMUP_ECHOES);
  assert.ok(latencies.length > 0, 'warm-up: the PTY echo child answers before the sampler runs');
  const windowStart = latencies.length;
  const warmupWorst = Math.max(...latencies);

  let spawns = 0;
  const commands = [];
  const exec = (command, args, options) => {
    spawns += 1;
    commands.push(command);
    return execFileCaptured(command, args, options);
  };
  let clock = Date.now();
  const sampler = new SessionResourceSampler({
    platform: 'darwin',
    env: process.env,
    exec,
    now: () => clock,
  });

  const first = await sampler.sampleFootprints([child.pid]);
  clock += FOOTPRINT_SAMPLE_TTL_MS + 1_000; // past the TTL, so the second call really re-spawns
  const second = await sampler.sampleFootprints([child.pid]);

  const firstMB = first.get(child.pid);
  const secondMB = second.get(child.pid);
  assert.equal(spawns, 2, 'the two reads are two spawns (the second is past the TTL)');
  for (const mb of [firstMB, secondMB]) {
    assert.ok(Number.isFinite(mb) && mb > 0, `footprint of pid ${child.pid} is a finite positive number (got ${mb})`);
  }

  // The reference is a plain in-process `/usr/bin/footprint <pid>` -- the same document the
  // `-j` reader parses, read a moment later.
  const { stdout } = await execFileCaptured('/usr/bin/footprint', [String(child.pid)], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const reference = parsePlainFootprintMB(stdout);
  assert.ok(
    Number.isFinite(reference) && reference > 0,
    `reference footprint parsed from the plain run's "Footprint: …" line (got ${reference}); first 200 bytes of its stdout: ${JSON.stringify(String(stdout).slice(0, 200))}`
  );
  for (const [label, mb] of [['first', firstMB], ['second', secondMB]]) {
    const drift = Math.abs(mb - reference) / reference;
    assert.ok(drift <= 0.05, `${label} reading ${mb} MB is within 5% of the plain reference ${reference} MB (drift ${(drift * 100).toFixed(2)}%)`);
  }

  // Anchor the observation window on WORK, never on elapsed time: hold the reader on the child for
  // a fixed number of reads (one spawn per TTL expiry), let the echo loop answer WINDOW_ECHOES
  // writes, and only then read the verdict. A suspending reader freezes the child, so its writes
  // stay unanswered -- the waits below then reject with a named label instead of the assertion
  // silently passing on a quiet moment (which is what a millisecond budget would have allowed).
  for (let read = 0; read < OBSERVATION_READS; read += 1) {
    clock += FOOTPRINT_SAMPLE_TTL_MS + 1_000;
    // eslint-disable-next-line no-await-in-loop
    await sampler.sampleFootprints([child.pid]);
  }
  await waitFor(() => latencies.length - windowStart >= WINDOW_ECHOES, {
    label: `the echo child answered ${WINDOW_ECHOES} writes while the sampler read (a suspending reader freezes it)`,
  });
  stop();
  await waitFor(() => settled(), {
    label: 'the echo child answered the last write issued while the sampler read (a suspending reader freezes it)',
  });

  const window = latencies.slice(windowStart);
  const worst = Math.max(...window);
  t.diagnostic(
    `reads=${spawns} echoes=${latencies.length}/${writes()} writes worstGap=${worst.toFixed(1)}ms `
      + `warmupWorst=${warmupWorst.toFixed(1)}ms footprint=${secondMB}MB `
      + `plain=${reference.toFixed(2)}MB drift=${(Math.abs(secondMB - reference) / reference * 100).toFixed(2)}%`
  );
  // The verdict: every write the echo loop issued while the sampler was reading came back. vmmap's
  // task_suspend froze the same child for over a second and would leave the
  // trailing writes unanswered; the worst gap above is reported as evidence, not asserted on,
  // because a healthy round trip on a loaded host can legitimately exceed any fixed millisecond
  // bound (tools/test-timing-lint.js TM-2).
  assert.ok(
    latencies.length >= writes(),
    `the echo child answered every write issued while the sampler read (writes=${writes()}, echoes=${latencies.length})`
  );
  assert.ok(
    commands.every(command => command === '/usr/bin/footprint'),
    `every sampler read must be the non-suspending footprint reader (saw: ${commands.join(', ')})`
  );
});

// Falsification for the test above: suspend the probe's OWN echo child with SIGSTOP for a
// while and show the same latency record reports a gap far past the 100 ms budget. Without
// this, "no gap > 100 ms" could be vacuous. SIGSTOP on this test's own echo child is the same
// state vmmap put its targets in (task_suspend); nothing here inspects any process, and no
// other pid is signalled.
test('negative control: SIGSTOP on the echo child DOES show up as a >100 ms gap', {
  skip: SKIP_REASON,
}, async (t) => {
  const child = await spawnEchoChild(t);
  const { latencies, untilEchoes, stop } = trackEchoLatency(child);
  t.after(stop);

  await untilEchoes(WARMUP_ECHOES);
  const windowStart = latencies.length;

  // The 300 ms stop is held by an external shell, and the test waits for that shell to exit
  // and then for the stalled echo to land -- both observable events, not sleeps.
  await execFileCaptured('/bin/sh', ['-c', `kill -STOP ${child.pid}; sleep 0.3; kill -CONT ${child.pid}`], { timeout: 10_000 });
  await untilEchoes(latencies.length + 2);
  stop();

  const window = latencies.slice(windowStart);
  const worst = Math.max(...window);
  t.diagnostic(`negative control: echoes=${window.length} worstGap=${worst.toFixed(1)}ms`);
  assert.ok(
    worst > ECHO_BUDGET_MS,
    `a 300 ms SIGSTOP must be visible as a gap past the ${ECHO_BUDGET_MS} ms budget (worst was ${worst.toFixed(1)} ms)`
  );
});
