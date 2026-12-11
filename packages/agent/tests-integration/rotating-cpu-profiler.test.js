'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RotatingCpuProfiler, startConfiguredRotatingCpuProfiler } = require('../lib/rotating-cpu-profiler');

class FakeSession {
  constructor() { this.calls = []; this.disconnected = false; }
  connect() {}
  disconnect() { this.disconnected = true; }
  post(method, _params, callback) {
    this.calls.push(method);
    callback(null, method === 'Profiler.stop' ? { profile: { nodes: [], samples: [1], timeDeltas: [1000] } } : {});
  }
}

test('rotating profiler is armed before incidents and retains a bounded generation set', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-profiler-'));
  const profiler = new RotatingCpuProfiler({
    directory,
    generation: 'test-generation',
    role: 'test',
    maxFiles: 2,
    minCaptureIntervalMs: 1,
    sessionFactory: () => new FakeSession(),
  });
  try {
    await profiler.start();
    await profiler.rotate('first');
    await profiler.rotate('second');
    await profiler.rotate('third');
    const files = fs.readdirSync(directory).filter((name) => name.endsWith('.cpuprofile'));
    assert.equal(files.length, 2);
    assert.ok(files.every((name) => name.includes('test-generation')));
    assert.equal(profiler.getStatus().written, 3);
  } finally {
    await profiler.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('configured profiler starts only for explicit runtime diagnostics and expires its finite capture session', async () => {
  const timers = { interval: null, expiry: null, cleared: [] };
  let session;
  const profiler = await startConfiguredRotatingCpuProfiler({
    env: { MEMDA_RUNTIME_DIAGNOSTICS: '1' },
    createProfiler: () => new RotatingCpuProfiler({
      sessionFactory: () => (session = new FakeSession()),
      setIntervalFn: (fn) => { timers.interval = fn; return { unref() {} }; },
      clearIntervalFn: (timer) => timers.cleared.push(timer),
      setTimeoutFn: (fn) => { timers.expiry = fn; return { unref() {} }; },
      clearTimeoutFn: (timer) => timers.cleared.push(timer),
      maxSessionMs: 50,
    }),
  });
  assert.ok(profiler);
  assert.ok(session.calls.includes('Profiler.start'));
  await timers.expiry();
  assert.equal(profiler.getStatus().enabled, false);
  assert.equal(profiler.getStatus().timer_active, false);
  assert.equal(session.disconnected, true);
  assert.ok(timers.cleared.length >= 2);
});

test('managed retention spans generations without touching unrelated or symlink profile paths', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-profiler-retention-'));
  const managed = [
    'memdacpu-v1-4-test-5-old-a-123-000001-interval.cpuprofile',
    'memdacpu-v1-4-test-5-old-b-123-000002-interval.cpuprofile',
    'memdacpu-v1-4-test-5-old-c-123-000003-interval.cpuprofile',
  ];
  const unrelated = 'memdacpu-v1-10-test-extra-5-old-a-123-000001-interval.cpuprofile';
  const arbitrary = 'notes.cpuprofile';
  try {
    for (const name of managed) fs.writeFileSync(path.join(directory, name), '{}');
    fs.writeFileSync(path.join(directory, unrelated), '{}');
    fs.writeFileSync(path.join(directory, arbitrary), '{}');
    fs.symlinkSync(path.join(directory, arbitrary), path.join(directory, 'test-linked-123-000004-interval.cpuprofile'));
    for (let i = 0; i < managed.length; i++) fs.utimesSync(path.join(directory, managed[i]), new Date(i + 1), new Date(i + 1));
    const profiler = new RotatingCpuProfiler({
      directory,
      generation: 'current',
      role: 'test',
      maxFiles: 4,
      maxManagedFiles: 2,
      sessionFactory: () => new FakeSession(),
    });
    await profiler.start();
    await profiler._prune();
    assert.deepEqual(fs.readdirSync(directory).filter((name) => managed.includes(name)), managed.slice(-2));
    assert.equal(fs.existsSync(path.join(directory, unrelated)), true);
    assert.equal(fs.existsSync(path.join(directory, arbitrary)), true);
    assert.equal(fs.lstatSync(path.join(directory, 'test-linked-123-000004-interval.cpuprofile')).isSymbolicLink(), true);
    await profiler.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('configured startup reports a profiler failure without leaking its inspector session or propagating diagnostic callback errors', async () => {
  const session = new FakeSession();
  session.post = (method, _params, callback) => {
    session.calls.push(method);
    callback(method === 'Profiler.enable' ? new Error('enable failed') : null, {});
  };
  const profiler = await startConfiguredRotatingCpuProfiler({
    env: { MEMDA_RUNTIME_DIAGNOSTICS: '1' },
    createProfiler: () => new RotatingCpuProfiler({ sessionFactory: () => session }),
    onError: () => { throw new Error('diagnostic callback failure'); },
  });
  assert.equal(profiler, null);
  assert.equal(session.disconnected, true);
  assert.ok(session.calls.includes('Profiler.disable'));
});

test('close waits for an in-flight rotation before disabling and disconnecting the inspector session', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-profiler-overlap-'));
  let finishStop;
  const session = new FakeSession();
  session.post = (method, _params, callback) => {
    session.calls.push(method);
    if (method === 'Profiler.stop') finishStop = () => callback(null, { profile: { nodes: [], samples: [], timeDeltas: [] } });
    else callback(null, {});
  };
  const profiler = new RotatingCpuProfiler({ directory, sessionFactory: () => session });
  try {
    await profiler.start();
    const rotation = profiler.rotate('overlap');
    assert.ok(finishStop, 'fake inspector stop is held until close is waiting');
    const closing = profiler.close();
    finishStop();
    await rotation;
    await closing;
    assert.equal(profiler.getStatus().enabled, false);
    assert.equal(session.disconnected, true);
    const stopIndex = session.calls.indexOf('Profiler.stop');
    assert.equal(session.calls.slice(stopIndex + 1).includes('Profiler.start'), false);
  } finally {
    await profiler.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
