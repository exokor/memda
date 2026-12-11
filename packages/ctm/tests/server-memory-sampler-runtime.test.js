'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  serverProcessList,
  startServerMemorySamplerRuntime,
} = require('../lib/server-memory-sampler-runtime');
const { startServer } = require('./helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');

// Stale-worktree re-mint: a CTM server booted by a TEST must arm NO landing writer.
// Its repoRoot is the checkout itself, so `<git common dir>/landing` is the REAL shared store — a stale
// worktree's fixture-booted server re-minted real `quarantine_fix` requests from its own stale ledger.
// The fix: `configure` resolves the INSTANCE role once (`test` for a fixture boot) and refuses every
// landing writer, logging one line per refusal. Asserted on the child's own stdout, never on the real
// landing directory's mtimes (the primary writes it concurrently).
test('a fixture-booted CTM server arms no landing writer, and says so', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-writer-gate-'));
  let server = null;
  try {
    server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor() });
    // The arming lines are printed during boot, before readiness; a short poll makes the read race-free.
    await waitFor(() => /red fixer tick not armed: instance role test/.test(server.getLog()), {
      timeoutMs: hangGuardMsFor(), label: 'the red-fixer writer-gate line',
    }).catch(() => {});
    const log = server.getLog();
    assert.match(log, /red fixer tick not armed: instance role test is not a landing writer/, 'the fixer tick is refused');
    assert.match(log, /stranded-work alarm not armed: instance role test is not a landing writer/, 'the stranded-work alarm is refused');
    assert.match(log, /one-off reaper not armed: instance role test is not a landing writer/, 'the one-off reaper is refused');
    // ...and NOTHING took a writer path: no mirror sweep, no dev-instance shortcut.
    assert.doesNotMatch(log, /this box is a mirror \(landing\.integrator/, 'the mirror close never ran on a test server');
    assert.doesNotMatch(log, /a dev instance shares the primary/, 'and no writer shortcut was taken');
  } finally {
    if (server) await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('serverProcessList keeps real child processes and reports probe failures', () => {
  const failures = [];
  assert.deepEqual(serverProcessList({
    mainPid: 10,
    sessionHostManager: { _poolPid: () => 11 },
    desktopIndex: { status: () => ({ pid: 12 }) },
  }), [
    { role: 'main', pid: 10 },
    { role: 'session-host-pool', pid: 11 },
    { role: 'desktop-index', pid: 12 },
  ]);

  assert.deepEqual(serverProcessList({
    mainPid: 20,
    sessionHostManager: { _poolPid: () => { throw new Error('pool unavailable'); } },
    desktopIndex: { status: () => { throw new Error('desktop unavailable'); } },
    errorSink: { report: (stage) => failures.push(stage) },
  }), [{ role: 'main', pid: 20 }]);
  assert.deepEqual(failures, [
    'server-memory-sampler-session-host-pid',
    'server-memory-sampler-desktop-index-pid',
  ]);
});

test('runtime sampler reads cache and pool sources at sample time', async () => {
  let cacheReads = 0;
  let poolReads = 0;
  const records = [];
  const sampler = startServerMemorySamplerRuntime({
    record: (event, sample) => records.push({ event, sample }),
    cacheSources: {
      messages: () => ({ status: () => { cacheReads += 1; return { bytes: 4096 }; } }),
    },
    poolSources: { sessions: () => { poolReads += 1; return 7; } },
    samplerOptions: {
      enabled: false,
      exec: async () => ({ stdout: `${process.pid} 1024\n` }),
      platform: 'linux',
    },
  });

  assert.equal(cacheReads, 0, 'constructing the runtime must not resolve late-bound caches');
  assert.equal(poolReads, 0, 'constructing the runtime must not resolve late-bound pools');
  const sample = await sampler.sampleOnce();
  assert.equal(cacheReads, 1);
  assert.equal(poolReads, 1);
  assert.equal(sample.ledger.pools.sessions, 7);
  assert.equal(sample.ledger.caches.messages.bytes, 4096);
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'server-memory');
});

// The runtime must wire requestPoolMirrorsReport() into
// the sampler's mirrorsSampler slot -- the SAME round trip perf-summary drives, not a
// second mirrors path -- so poolHost.attributedMB is populated end to end.
test('startServerMemorySamplerRuntime wires sessionHostManager.requestPoolMirrorsReport() as mirrorsSampler', async () => {
  let mirrorsCalls = 0;
  const sampler = startServerMemorySamplerRuntime({
    record: () => {},
    sessionHostManager: {
      _poolPid: () => 999999,
      requestPoolMirrorsReport: async () => {
        mirrorsCalls += 1;
        return [{ sessionId: 'a', estBytes: 1_000, revisionStoreBytes: 0, recentFramesBytes: 0, liveEvidenceBytes: 0 }];
      },
    },
    samplerOptions: {
      enabled: false,
      listProcesses: () => [{ role: 'session-host-pool', pid: 999999 }],
      exec: async () => ({ stdout: `999999 8192\n` }),
      footprintSampler: { sampleFootprints: async (pids) => new Map(pids.map((pid) => [pid, 100])) },
      logger: { log: () => {}, warn: () => {} },
    },
  });
  const sample = await sampler.sampleOnce();
  assert.equal(mirrorsCalls, 1);
  assert.ok(sample.poolHost.attributedMB != null, 'attributedMB must be populated, not left null, once the real RPC is wired');
});

// Freeze probes: the runtime forwards the two new probes the same way it forwards
// workersSource/footprintSampler, so server.js's ONE call site wires all of them.
test('startServerMemorySamplerRuntime forwards inFlightSource and regionSampler into the row', async () => {
  const regions = { totalMB: 8740.2, top: [{ name: 'Malloc Large', dirtyMB: 3000, swappedMB: 12.3 }] };
  const inFlight = { readPool: [{ w: 0, op: 'loadMessages', ageMs: 40, n: 1 }], dbOwner: { base: [{ op: 'writeMessage', ageMs: 12, started: true }], maintenance: [] }, mainSpans: [{ name: 'db.query', ms: 220 }] };
  const sampler = startServerMemorySamplerRuntime({
    record: () => {},
    inFlightSource: () => inFlight,
    regionSampler: { sampleFootprintRegions: async () => regions },
    samplerOptions: {
      enabled: false,
      platform: 'linux',
      exec: async () => ({ stdout: `${process.pid} 2048\n` }),
    },
  });
  const sample = await sampler.sampleOnce();
  assert.deepEqual(sample.inFlight, inFlight);
  assert.deepEqual(sample.main.regions, regions);
});

test('the runtime leaves inFlight/main.regions null when neither probe is wired', async () => {
  const sampler = startServerMemorySamplerRuntime({
    record: () => {},
    samplerOptions: {
      enabled: false,
      platform: 'linux',
      exec: async () => ({ stdout: `${process.pid} 2048\n` }),
    },
  });
  const sample = await sampler.sampleOnce();
  assert.equal(sample.inFlight, null);
  assert.equal(sample.main.regions, null);
});

test('a sessionHostManager without requestPoolMirrorsReport() wires no mirrorsSampler, poolHost.attributedMB stays null', async () => {
  const sampler = startServerMemorySamplerRuntime({
    record: () => {},
    // No requestPoolMirrorsReport method -- the runtime must not assume it exists.
    sessionHostManager: { _poolPid: () => 999999 },
    samplerOptions: {
      enabled: false,
      exec: async () => ({ stdout: `999999 8192\n` }),
      footprintSampler: { sampleFootprints: async (pids) => new Map(pids.map((pid) => [pid, 100])) },
    },
  });
  const sample = await sampler.sampleOnce();
  assert.ok(sample.poolHost, 'the session-host-pool role process must still be reported');
  assert.equal(sample.poolHost.attributedMB, null);
});
