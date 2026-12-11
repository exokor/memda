'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createServerMemorySampler,
  computeServerMemoryDelayMs,
  parsePsRssOutput,
  compactLedgerSubset,
} = require('../lib/server-memory-sampler');

test('computeServerMemoryDelayMs stays within [min, max] across the random range', () => {
  const mean = 300_000;
  const min = 60_000;
  const max = 900_000;
  for (const r of [0, 0.1, 0.5, 0.9, 0.999999999, 1]) {
    const delay = computeServerMemoryDelayMs(mean, min, max, r);
    assert.ok(delay >= min && delay <= max, `delay ${delay} out of clamp range for r=${r}`);
  }
});

test('parsePsRssOutput parses "<pid> <rssKB>" lines into pid -> rssMB', () => {
  const map = parsePsRssOutput(`  ${process.pid} 20480\n  999999 1024\n`);
  assert.equal(map.get(process.pid), 20);
  assert.equal(map.get(999999), 1);
});

test('compactLedgerSubset keeps only numeric byte/count fields, drops nested objects', () => {
  const compact = compactLedgerSubset({
    caches: {
      messageResponses: { bytes: 100, highWaterBytes: 120, extra: { deep: 1 } },
    },
    pools: {
      archivePending: { rows: 3, bytes: 900, dropped: 0 },
      mcpGateway: { reachable: true, totalRssBytes: 500, servers: { a: { pid: 1 } } },
      sessionDiagnosticsSessions: 4,
    },
  });
  assert.deepEqual(compact.caches.messageResponses, { bytes: 100, highWaterBytes: 120 });
  assert.deepEqual(compact.pools.archivePending, { rows: 3, bytes: 900, dropped: 0 });
  assert.deepEqual(compact.pools.mcpGateway, { reachable: true, totalRssBytes: 500 });
  assert.equal(compact.pools.sessionDiagnosticsSessions, 4);
});

test('sampleOnce() returns the documented shape, sampled rssMB, ledger subset, and a row < 4KB', async () => {
  const records = [];
  const execCalls = [];
  const sampler = createServerMemorySampler({
    record: (event, sample) => records.push({ event, sample }),
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async (...args) => {
      execCalls.push(args);
      return { stdout: `  ${process.pid} 20480\n`, stderr: '' };
    },
    buildLedgerInput: () => ({
      processMemory: process.memoryUsage(),
      caches: { messageResponses: { bytes: 100, highWaterBytes: 120 } },
      pools: { sessionDiagnosticsSessions: 2, terminalTailSessions: 0 },
    }),
  });

  const sample = await sampler.sampleOnce();

  assert.equal(sample.schemaVersion, 1);
  assert.ok(Array.isArray(sample.procs) && sample.procs.length === 1);
  const proc = sample.procs[0];
  assert.equal(proc.role, 'main');
  assert.equal(proc.pid, process.pid);
  assert.equal(proc.rssMB, 20);
  assert.equal(execCalls.length, 1);
  assert.deepEqual(execCalls[0][1], ['-o', 'pid=,rss=', '-p', String(process.pid)]);
  assert.deepEqual(execCalls[0][2], { timeout: 5_000, maxBuffer: 1024 * 1024 });
  // No footprintSampler injected -> physFootprintMB stays null, never faked.
  assert.equal(proc.physFootprintMB, null);

  assert.ok(Number.isFinite(sample.main.heapUsedMB) && sample.main.heapUsedMB > 0);
  assert.ok(Number.isFinite(sample.main.externalMB));
  assert.ok(Number.isFinite(sample.main.arrayBuffersMB));

  assert.ok(sample.ledger && typeof sample.ledger === 'object');
  assert.ok(sample.ledger.caches && typeof sample.ledger.caches === 'object');
  assert.ok(sample.ledger.pools && typeof sample.ledger.pools === 'object');
  assert.deepEqual(sample.ledger.caches.messageResponses, { bytes: 100, highWaterBytes: 120 });
  assert.equal(sample.ledger.pools.sessionDiagnosticsSessions, 2);

  const rowBytes = Buffer.byteLength(JSON.stringify(sample), 'utf8');
  assert.ok(rowBytes < 4096, `row is ${rowBytes} bytes, expected < 4096`);

  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'server-memory');
  assert.deepEqual(records[0].sample, sample);
});

test('sampleOnce() tolerates a dead pid: rssMB and physFootprintMB fall back to null, not a throw', async () => {
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'ghost', pid: 999999 }],
  });
  const sample = await sampler.sampleOnce();
  assert.equal(sample.procs.length, 1);
  assert.equal(sample.procs[0].rssMB, null);
  assert.equal(sample.procs[0].physFootprintMB, null);
});

test('sampleOnce() uses the injected footprintSampler mechanism (reused, not invented)', async () => {
  const calls = [];
  const footprintSampler = {
    async sampleFootprints(pids) {
      calls.push(pids);
      const map = new Map();
      for (const pid of pids) map.set(pid, 42.5);
      return map;
    },
  };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    footprintSampler,
  });
  const sample = await sampler.sampleOnce();
  assert.equal(sample.procs[0].physFootprintMB, 42.5);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [process.pid]);
});

test('sample.main carries the same rss/footprint sample.procs already computed for role=main', async () => {
  const footprintSampler = {
    async sampleFootprints(pids) {
      const map = new Map();
      for (const pid of pids) map.set(pid, 77);
      return map;
    },
  };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 20480\n` }),
    footprintSampler,
  });
  const sample = await sampler.sampleOnce();
  assert.equal(sample.main.rssMB, 20);
  assert.equal(sample.main.footprintMB, 77);
});

test('sample.poolHost carries rss/footprint for role=session-host-pool, null when absent', async () => {
  const footprintSampler = {
    async sampleFootprints(pids) {
      const map = new Map();
      for (const pid of pids) map.set(pid, pid === process.pid ? 10 : 33);
      return map;
    },
  };
  const withPool = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }, { role: 'session-host-pool', pid: 999999 }],
    exec: async (cmd, args) => (args.includes(String(999999))
      ? { stdout: `999999 8192\n` }
      : { stdout: `${process.pid} 4096\n999999 8192\n` }),
    footprintSampler,
  });
  const sample = await withPool.sampleOnce();
  // No mirrorsSampler injected here -> attributedMB/baseMB stay null
  // (unknown), never a fabricated 0/number.
  assert.deepEqual(sample.poolHost, { rssMB: 8, footprintMB: 33, attributedMB: null, baseMB: null });

  const withoutPool = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    footprintSampler,
  });
  const sampleNoPool = await withoutPool.sampleOnce();
  assert.equal(sampleNoPool.poolHost, null);
});

// poolHost.attributedMB sums every mirror's
// estBytes+revisionStoreBytes+recentFramesBytes+liveEvidenceBytes (the same four fields
// getMirrorsReport() now reports); baseMB isolates the pool host's own process weight.
test('poolHost.attributedMB/baseMB are computed from an injected mirrorsSampler, footprintMB minus attribution', async () => {
  const footprintSampler = {
    async sampleFootprints(pids) {
      const map = new Map();
      for (const pid of pids) map.set(pid, pid === process.pid ? 10 : 233);
      return map;
    },
  };
  const mirrorsSampler = {
    async sampleMirrors() {
      return [
        { sessionId: 'a', estBytes: 1_000_000, revisionStoreBytes: 500_000, recentFramesBytes: 10_000, liveEvidenceBytes: 20_000 },
        { sessionId: 'b', estBytes: 2_000_000, revisionStoreBytes: 0, recentFramesBytes: 0, liveEvidenceBytes: 0 },
      ];
    },
  };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }, { role: 'session-host-pool', pid: 999999 }],
    exec: async () => ({ stdout: `${process.pid} 4096\n999999 8192\n` }),
    footprintSampler,
    mirrorsSampler,
    logger: { log: () => {}, warn: () => {} },
  });
  const sample = await sampler.sampleOnce();
  const expectedAttributedMB = Math.round((3_530_000 / (1024 * 1024)) * 10) / 10;
  assert.equal(sample.poolHost.footprintMB, 233);
  assert.equal(sample.poolHost.attributedMB, expectedAttributedMB);
  assert.equal(sample.poolHost.baseMB, Math.round((233 - expectedAttributedMB) * 10) / 10);
});

test('a failing mirrorsSampler leaves attributedMB/baseMB null rather than throwing the tick', async () => {
  const footprintSampler = { async sampleFootprints(pids) {
    const map = new Map(); for (const pid of pids) map.set(pid, 50); return map;
  } };
  const mirrorsSampler = { async sampleMirrors() { throw new Error('pool unreachable'); } };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'session-host-pool', pid: 999999 }],
    exec: async () => ({ stdout: `999999 8192\n` }),
    footprintSampler,
    mirrorsSampler,
  });
  const sample = await sampler.sampleOnce();
  assert.equal(sample.poolHost.attributedMB, null);
  assert.equal(sample.poolHost.baseMB, null);
});

// The pool-host base line logs once an hour, not once a sweep.
test('the pool-host base log line is gated to once per hour, driven by the injected clock', async () => {
  const logs = [];
  let t = 1_000_000;
  const footprintSampler = { async sampleFootprints(pids) {
    const map = new Map(); for (const pid of pids) map.set(pid, 100); return map;
  } };
  const mirrorsSampler = { async sampleMirrors() {
    return [{ sessionId: 'a', estBytes: 1_000, revisionStoreBytes: 0, recentFramesBytes: 0, liveEvidenceBytes: 0 }];
  } };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'session-host-pool', pid: 999999 }],
    exec: async () => ({ stdout: `999999 8192\n` }),
    footprintSampler,
    mirrorsSampler,
    now: () => t,
    logger: { log: (...args) => logs.push(args.join(' ')), warn: () => {} },
  });

  await sampler.sampleOnce();
  const firstLogCount = logs.filter((l) => l.includes('[memory] pool-host base')).length;
  assert.equal(firstLogCount, 1, 'first sample must log');

  t += 5_000; // well under an hour later
  await sampler.sampleOnce();
  assert.equal(logs.filter((l) => l.includes('[memory] pool-host base')).length, 1, 'a second sample within the hour must not log again');

  t += 3_600_000; // an hour later
  await sampler.sampleOnce();
  assert.equal(logs.filter((l) => l.includes('[memory] pool-host base')).length, 2, 'a sample an hour later must log again');
});

// Per-worker heap/external/
// arrayBuffers + liveDecoders land in the same row, summed into workersTotal; main carries its own
// liveDecoders; lastMainFootprintMB()/lastExtras() are null before the first row, never fabricated.
test('sampleOnce() attributes workers[] with MB rounding, workersTotal sums, and main.liveDecoders', async () => {
  const MiB = 1024 * 1024;
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }), // 40960 KB = 40 MB
    footprintSampler: { sampleFootprints: async (pids) => new Map(pids.map((pid) => [pid, 123.4])) },
    workersSource: () => [
      { owner: 'read-pool:0', memory: { heapUsed: 8 * MiB, external: 2 * MiB, arrayBuffers: 1 * MiB, liveDecoders: 2, rss: 9 } },
      // No liveDecoders reported -> must read as 0, not undefined/NaN.
      { owner: 'db-owner:base', memory: { heapUsed: 4 * MiB, external: 6 * MiB, arrayBuffers: 3 * MiB } },
    ],
  });

  assert.equal(sampler.lastMainFootprintMB(), null, 'null before the first sample, never a fabricated 0');
  assert.equal(sampler.lastMainRssMB(), null);
  assert.deepEqual(sampler.lastExtras(), {
    workerHeapMB: null, workerExternalMB: null, workerArrayBuffersMB: null, liveDecoders: null, footprintMB: null,
  });

  const sample = await sampler.sampleOnce();

  assert.equal(sample.reason, 'poisson');
  assert.equal(sample.workers.length, 2);
  assert.deepEqual(sample.workers[0], { owner: 'read-pool:0', heapUsedMB: 8, externalMB: 2, arrayBuffersMB: 1, liveDecoders: 2 });
  assert.deepEqual(sample.workers[1], { owner: 'db-owner:base', heapUsedMB: 4, externalMB: 6, arrayBuffersMB: 3, liveDecoders: 0 });
  assert.deepEqual(sample.workersTotal, { heapUsedMB: 12, externalMB: 8, arrayBuffersMB: 4, liveDecoders: 2 });
  assert.equal(typeof sample.main.liveDecoders, 'number');
  assert.ok(sample.main.liveDecoders >= 0);
  assert.equal(sample.main.rssMB, 40);

  assert.equal(sampler.lastMainFootprintMB(), 123.4);
  assert.equal(sampler.lastMainRssMB(), 40);
  assert.deepEqual(sampler.lastExtras(), {
    workerHeapMB: 12,
    workerExternalMB: 8,
    workerArrayBuffersMB: 4,
    liveDecoders: 2 + sample.main.liveDecoders,
    footprintMB: 123.4,
  });
});

// sampleIfStep() adds a row only when main RSS moved >= minStepMB
// since the last row, never with no prior row, and never double-records when two calls overlap.
test('sampleIfStep records a reason:rss-step row only on a >= minStepMB move, and never double-records', async () => {
  const records = [];
  let rssKB = 100 * 1024; // 100 MB
  const logs = [];
  const sampler = createServerMemorySampler({
    record: (event, sample) => records.push({ event, sample }),
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} ${rssKB}\n` }),
    logger: { log: (...args) => logs.push(args.join(' ')), warn: () => {} },
  });

  // No prior sample -> nothing to compare against -> no row.
  assert.equal(await sampler.sampleIfStep({ rssMB: 4000 }), null);
  assert.equal(records.length, 0);

  await sampler.sampleOnce(); // lastMainRssMB := 100
  assert.equal(records.length, 1);
  assert.equal(sampler.lastMainRssMB(), 100);

  // The default threshold is 768 MB (the live steps are ~970 MB, the old 2048 skipped them).
  // A 700 MB move is below it -> no row.
  assert.equal(await sampler.sampleIfStep({ rssMB: 800 }), null);
  assert.equal(records.length, 1);

  // An 800 MB move triggers an early row, tagged rss-step (and logged once).
  const stepped = await sampler.sampleIfStep({ rssMB: 900 });
  assert.ok(stepped, 'an 800 MB step must produce a row');
  assert.equal(stepped.reason, 'rss-step');
  assert.equal(records.length, 2);
  assert.equal(records[1].sample.reason, 'rss-step');
  assert.equal(logs.filter((l) => l.includes('main rss-step')).length, 1);

  // Two concurrent calls during one in-flight sample: exactly one row, one non-null result.
  rssKB = 5000 * 1024;
  const [a, b] = await Promise.all([
    sampler.sampleIfStep({ rssMB: 9000 }),
    sampler.sampleIfStep({ rssMB: 9000 }),
  ]);
  assert.equal(records.length, 3, 'a concurrent call during an in-flight sample must not double-record');
  assert.equal([a, b].filter(Boolean).length, 1);
});

// The DEFAULT step threshold is 768 MB -- the live server's real
// steps are ~970 MB ("Malloc Large"), which the old 2048 MB default never fired on.
test('sampleIfStep fires at an 800 MB step and stays quiet at 700 MB, with the default threshold', async () => {
  const records = [];
  const sampler = createServerMemorySampler({
    record: (event, sample) => records.push({ event, sample }),
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 102400\n` }), // 100 MB
  });
  await sampler.sampleOnce();
  assert.equal(records.length, 1);

  assert.equal(await sampler.sampleIfStep({ rssMB: 800 }), null, 'a 700 MB step is below the default threshold');
  assert.equal(records.length, 1);

  const stepped = await sampler.sampleIfStep({ rssMB: 900 });
  assert.ok(stepped, 'an 800 MB step must produce a row at the default threshold');
  assert.equal(stepped.reason, 'rss-step');
});

// main.regions carries the categorized footprint the regionSampler
// returned, verbatim; an absent regionSampler (or a throwing one) leaves null, never a fabricated value.
test('sampleOnce() stores regionSampler.main regions on main.regions verbatim, null when unwired or throwing', async () => {
  const calls = [];
  const regions = { totalMB: 6543.2, top: [{ name: 'Malloc Large', dirtyMB: 1907.3, swappedMB: 95.4 }] };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }),
    regionSampler: { sampleFootprintRegions: async (pid) => { calls.push(pid); return regions; } },
  });
  const sample = await sampler.sampleOnce();
  assert.deepEqual(calls, [process.pid], 'the region sampler is asked for the MAIN pid, once');
  assert.deepEqual(sample.main.regions, regions);

  const unwired = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }),
  });
  assert.equal((await unwired.sampleOnce()).main.regions, null);

  const throwing = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }),
    regionSampler: { sampleFootprintRegions: async () => { throw new Error('footprint: permission denied'); } },
  });
  const threwSample = await throwing.sampleOnce();
  assert.equal(threwSample.main.regions, null, 'a failed region read must not fail the row');
});

// The row's `inFlight` is the inFlightSource() value verbatim; a
// throwing source yields null and the row is still recorded; absent -> null with the old fields intact.
test('sampleOnce() carries inFlightSource() verbatim, records the row when it throws, null when absent', async () => {
  const inFlight = { readPool: [{ w: 0, op: 'loadSession', ageMs: 1200, n: 2 }], dbOwner: { base: [], maintenance: [] }, mainSpans: [{ name: 'db.query', ms: 220 }] };
  const records = [];
  const sampler = createServerMemorySampler({
    record: (event, sample) => records.push({ event, sample }),
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }),
    inFlightSource: () => inFlight,
  });
  const sample = await sampler.sampleOnce();
  assert.deepEqual(sample.inFlight, inFlight);
  assert.deepEqual(records[records.length - 1].sample.inFlight, inFlight);

  const throwing = createServerMemorySampler({
    record: (event, sample) => records.push({ event, sample }),
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }),
    inFlightSource: () => { throw new Error('read pool mid-restart'); },
  });
  const threw = await throwing.sampleOnce();
  assert.equal(threw.inFlight, null);
  assert.equal(records[records.length - 1].sample, threw, 'a throwing source still records the row');

  const absent = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [{ role: 'main', pid: process.pid }],
    exec: async () => ({ stdout: `${process.pid} 40960\n` }),
  });
  const plain = await absent.sampleOnce();
  assert.equal(plain.inFlight, null);
  assert.equal(plain.main.regions, null);
  // The pre-existing fields are unchanged by the two new probes.
  assert.equal(plain.schemaVersion, 1);
  assert.equal(plain.reason, 'poisson');
  assert.equal(plain.main.rssMB, 40);
  assert.equal(plain.procs[0].physFootprintMB, null);
  assert.deepEqual(plain.workers, []);
  assert.deepEqual(plain.workersTotal, { heapUsedMB: 0, externalMB: 0, arrayBuffersMB: 0, liveDecoders: 0 });
});

test('enabled defaults to true, and CTM_SERVER_MEMORY_SAMPLER=0 disables start()', (t) => {
  const original = process.env.CTM_SERVER_MEMORY_SAMPLER;
  t.after(() => {
    if (original === undefined) delete process.env.CTM_SERVER_MEMORY_SAMPLER;
    else process.env.CTM_SERVER_MEMORY_SAMPLER = original;
  });

  delete process.env.CTM_SERVER_MEMORY_SAMPLER;
  let scheduledWhenOn = false;
  const defaultOn = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [],
    scheduleTimer: () => { scheduledWhenOn = true; return { unref: () => {} }; },
  });
  defaultOn.start();
  assert.equal(scheduledWhenOn, true, 'default (env unset) must be enabled and schedule a timer');
  defaultOn.stop();

  let scheduled = false;
  process.env.CTM_SERVER_MEMORY_SAMPLER = '0';
  const disabled = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [],
    scheduleTimer: () => { scheduled = true; return null; },
  });
  disabled.start();
  assert.equal(scheduled, false, 'start() must not schedule a timer when disabled');
  disabled.stop();
});

test('start()/stop() leaves no active handles: the scheduled timer is unref()d', (t) => {
  const original = process.env.CTM_SERVER_MEMORY_SAMPLER;
  t.after(() => {
    if (original === undefined) delete process.env.CTM_SERVER_MEMORY_SAMPLER;
    else process.env.CTM_SERVER_MEMORY_SAMPLER = original;
  });
  delete process.env.CTM_SERVER_MEMORY_SAMPLER;

  let unrefCalled = false;
  const fakeTimer = { unref: () => { unrefCalled = true; } };
  const sampler = createServerMemorySampler({
    record: () => {},
    listProcesses: () => [],
    scheduleTimer: () => fakeTimer,
    clearTimer: () => {},
  });
  sampler.start();
  assert.equal(unrefCalled, true);
  sampler.stop();
});
