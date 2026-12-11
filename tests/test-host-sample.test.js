'use strict';

// Unit tests for tools/test-host-sample.js's
// pure/injectable core -- no real `ps`/timers, everything is fed synthetic
// snapshots so the arithmetic and pid-tree exclusion are exercised
// deterministically.

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  samplePageouts, sampleIdleCores, foreignTestProcesses, foreignTestProcessesAsync, parseCpuTime, processGroupCpuSeconds,
} = require('../tools/test-host-sample.js');

function cpuSnapshot(idle, total) {
  // Single-type ticks (all in `idle`) keep the total-delta math simple: user=0,
  // nice=0, sys=total-idle, irq=0.
  return { times: { user: 0, nice: 0, sys: total - idle, idle, irq: 0 } };
}

test('sampleIdleCores: 4 cpus, 50% idle delta -> 2.0 idle cores', async () => {
  let call = 0;
  const before = [
    cpuSnapshot(1000, 2000),
    cpuSnapshot(1000, 2000),
    cpuSnapshot(1000, 2000),
    cpuSnapshot(1000, 2000),
  ];
  const after = [
    cpuSnapshot(1500, 3000), // idle delta 500, total delta 1000 -> 50%
    cpuSnapshot(1500, 3000),
    cpuSnapshot(1500, 3000),
    cpuSnapshot(1500, 3000),
  ];
  const cpus = () => (call++ === 0 ? before : after);
  const idleCores = await sampleIdleCores({ sampleMs: 5, cpus, sleep: async () => {} });
  assert.equal(idleCores, 2.0);
});

test('sampleIdleCores: fully idle window -> idle cores equals cpu count', async () => {
  let call = 0;
  const before = [cpuSnapshot(0, 0), cpuSnapshot(0, 0)];
  const after = [cpuSnapshot(1000, 1000), cpuSnapshot(1000, 1000)];
  const cpus = () => (call++ === 0 ? before : after);
  const idleCores = await sampleIdleCores({ sampleMs: 5, cpus, sleep: async () => {} });
  assert.equal(idleCores, 2);
});

test('sampleIdleCores: zero total delta -> 0, never throws', async () => {
  const snap = [cpuSnapshot(0, 0)];
  const cpus = () => snap;
  const idleCores = await sampleIdleCores({ sampleMs: 5, cpus, sleep: async () => {} });
  assert.equal(idleCores, 0);
});

test('sampleIdleCores: a throwing cpus() never throws, resolves to 0', async () => {
  const cpus = () => { throw new Error('boom'); };
  const idleCores = await sampleIdleCores({ sampleMs: 5, cpus, sleep: async () => {} });
  assert.equal(idleCores, 0);
});

// The shared ps scan now carries pgid+time columns; every row
// below is 5-column (pid, ppid, pgid, time, command), matching the single
// `ps -axo pid,ppid,pgid,time,command` format every caller in the module uses.
const PS_TABLE = [
  'PID  PPID PGID TIME     COMMAND',
  '1    0    1    0:00.05  /sbin/launchd',
  '100  1    100  0:00.02  /usr/bin/some-other-daemon',
  '200  1    200  0:01.00  node --test tests/foo.test.js',
  '201  200  200  0:00.10  /bin/sh -c something',
  '300  1    300  0:00.30  /usr/local/bin/node node_modules/.bin/playwright/lib/cli.js test',
  '400  1    400  0:02.00  node --test tests/excluded.test.js',
  '401  400  400  0:00.50  node --test tests/excluded-child.test.js',
  '500  1    500  0:00.00  /usr/bin/vim',
].join('\n');

test('foreignTestProcesses: counts node --test and playwright rows, excludes own tree', () => {
  const execSync = () => PS_TABLE;
  const result = foreignTestProcesses({ execSync, exclude: new Set([400]) });
  // pid 200 (node --test) and pid 300 (playwright) count; pid 400 is excluded
  // directly, pid 401 excluded via its ppid chain reaching 400.
  assert.equal(result.count, 2);
  assert.deepEqual(result.pids.sort((a, b) => a - b), [200, 300]);
});

test('foreignTestProcesses: no exclusions still counts all test-shaped rows', () => {
  const execSync = () => PS_TABLE;
  const result = foreignTestProcesses({ execSync });
  assert.equal(result.count, 4);
  assert.deepEqual(result.pids.sort((a, b) => a - b), [200, 300, 400, 401]);
});

test('foreignTestProcesses: error path returns count -1 with error, never throws', () => {
  const execSync = () => { throw new Error('ps not found'); };
  const result = foreignTestProcesses({ execSync });
  assert.equal(result.count, -1);
  assert.ok(result.error);
});

// foreignTestProcessesAsync
// is the non-blocking (execFile, no shell) sibling of foreignTestProcesses --
// tools/test-process-launcher.js uses it so a `ps` scan never stalls the event
// loop other in-flight attempts depend on. Same computation, same
// never-rejects contract; only the transport (execFile callback vs execSync)
// differs, so these tests focus on that transport boundary.

test('foreignTestProcessesAsync: resolves the same count/pids as the sync variant, via an injected execFile callback', async () => {
  let calls = 0;
  const execFile = (file, args, options, callback) => {
    calls += 1;
    assert.equal(file, 'ps');
    assert.deepEqual(args, ['-axo', 'pid,ppid,pgid,time,command']);
    setImmediate(() => callback(null, PS_TABLE));
    return { on: () => {} };
  };
  const result = await foreignTestProcessesAsync({ execFile, exclude: new Set([400]) });
  assert.equal(calls, 1);
  assert.equal(result.count, 2);
  assert.deepEqual(result.pids.sort((a, b) => a - b), [200, 300]);
});

test('foreignTestProcessesAsync: error path resolves count -1 with error, never rejects', async () => {
  const execFile = (file, args, options, callback) => {
    setImmediate(() => callback(new Error('ps not found')));
    return { on: () => {} };
  };
  const result = await foreignTestProcessesAsync({ execFile });
  assert.equal(result.count, -1);
  assert.ok(result.error);
});

test('foreignTestProcessesAsync: a throwing execFile never rejects the promise', async () => {
  const execFile = () => { throw new Error('spawn EMFILE'); };
  const result = await foreignTestProcessesAsync({ execFile });
  assert.equal(result.count, -1);
  assert.ok(result.error);
});

test('foreignTestProcessesAsync: an emitted child "error" event resolves count -1, never rejects', async () => {
  const listeners = {};
  const execFile = () => ({
    on: (name, handler) => { listeners[name] = handler; },
  });
  const promise = foreignTestProcessesAsync({ execFile });
  // Simulate the child emitting 'error' asynchronously (no callback invocation
  // at all -- this is the execFile "spawn itself failed" shape).
  setImmediate(() => listeners.error(new Error('ENOENT')));
  const result = await promise;
  assert.equal(result.count, -1);
  assert.ok(result.error);
});

// Starvation attribution needs the CPU time a
// killed process group actually received -- parseCpuTime and
// processGroupCpuSeconds are the pure/injectable pieces that make that testable
// without a real `ps`.

test('parseCpuTime: mm:ss.ff', () => {
  assert.equal(parseCpuTime('0:03.21'), 3.21);
});

test('parseCpuTime: hh:mm:ss', () => {
  assert.equal(parseCpuTime('1:02:03'), 3723);
});

test('parseCpuTime: dd-hh:mm:ss', () => {
  assert.equal(parseCpuTime('2-03:04:05'), 2 * 86400 + 3 * 3600 + 4 * 60 + 5);
});

test('parseCpuTime: unparseable input returns null, never throws', () => {
  assert.equal(parseCpuTime('not-a-time'), null);
  assert.equal(parseCpuTime(''), null);
  assert.equal(parseCpuTime(undefined), null);
});

test('processGroupCpuSeconds: sums TIME over every row sharing the target pgid', async () => {
  const table = [
    'PID  PPID PGID TIME     COMMAND',
    '200  1    200  0:01.00  node --test tests/foo.test.js',
    '201  200  200  0:02.50  node --test tests/foo.test.js (worker)',
    '300  1    300  0:00.30  some-other-group',
  ].join('\n');
  const execFile = (file, args, options, callback) => {
    assert.equal(file, 'ps');
    assert.deepEqual(args, ['-axo', 'pid,ppid,pgid,time,command']);
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };
  const seconds = await processGroupCpuSeconds(200, { execFile });
  assert.equal(seconds, 3.5);
});

test('processGroupCpuSeconds: no rows for the pgid -> 0, not an error', async () => {
  const table = ['PID  PPID PGID TIME     COMMAND', '300  1    300  0:00.30  unrelated'].join('\n');
  const execFile = (file, args, options, callback) => {
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };
  const seconds = await processGroupCpuSeconds(999, { execFile });
  assert.equal(seconds, 0);
});

test('processGroupCpuSeconds: execFile error resolves -1, never rejects', async () => {
  const execFile = (file, args, options, callback) => {
    setImmediate(() => callback(new Error('ps not found')));
    return { on: () => {} };
  };
  const seconds = await processGroupCpuSeconds(200, { execFile });
  assert.equal(seconds, -1);
});

test('processGroupCpuSeconds: a throwing execFile never rejects the promise', async () => {
  const execFile = () => { throw new Error('spawn EMFILE'); };
  const seconds = await processGroupCpuSeconds(200, { execFile });
  assert.equal(seconds, -1);
});


test('owned RSS counts each process once and excludes an unrelated live service', () => {
  const { resourceTreeFromPs } = require('../tools/test-host-sample');
  const sample = resourceTreeFromPs('10 1 100\n11 10 200\n12 11 300\n99 1 999999\n', 10);
  assert.deepEqual(sample, { rssBytes: 600 * 1024, processCount: 3 });
  assert.equal(resourceTreeFromPs('99 1 999999\n', 10).rssBytes, null);
});

test('sampler exposes missing data as unknown and drains its one pending sample', async () => {
  const { startProcessTreeSampler } = require('../tools/test-host-sample');
  let complete;
  const observed = new Promise((resolve) => { complete = resolve; });
  const sampler = startProcessTreeSampler(10, { sample: () => observed });
  complete({ rssBytes: null, processCount: null });
  const result = await sampler.stop();
  assert.equal(result.samples, 0);
  assert.equal(result.missingSamples, 1);
  assert.equal(result.peakRssBytes, null);
});

test('samplePageouts: exec failure, non-darwin, and Darwin 27 vm_stat text', () => {
  assert.equal(samplePageouts({ platform: 'darwin', exec: () => { throw new Error('x'); } }), '?');
  assert.equal(samplePageouts({ platform: 'linux', exec: () => { throw new Error('must not exec'); } }), '?');
  assert.equal(samplePageouts({ platform: 'darwin', exec: () => 'Pages free:  10.\nPageouts:                     404754.\n' }), '404754');
  assert.equal(samplePageouts({ platform: 'darwin', exec: () => 'nothing' }), '?');
});
