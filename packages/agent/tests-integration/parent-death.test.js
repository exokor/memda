'use strict';

// Shared parent-death watch for forked memda workers.
//
// Unit-level coverage exercises `installParentDeathWatch` with injected
// fakes (ppid, timers, exit) so it never needs real process.exit() or real
// wall-clock waits. The two `describe('real process...')` blocks below spawn
// actual OS processes to prove the disconnect path and the ppid===1 SIGKILL
// backstop work end-to-end on real macOS/Linux process semantics — that
// mechanism cannot be faked.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');

const {
  installParentDeathWatch,
  clampPollMs,
  DEFAULT_POLL_MS,
  MIN_POLL_MS,
  MAX_POLL_MS,
} = require('../lib/parent-death');

const PARENT_DEATH_PATH = path.resolve(__dirname, '..', 'lib', 'parent-death.js');

function fakeProc() {
  const handlers = {};
  return {
    on(event, handler) {
      (handlers[event] = handlers[event] || []).push(handler);
    },
    removeListener(event, handler) {
      const list = handlers[event] || [];
      const idx = list.indexOf(handler);
      if (idx !== -1) list.splice(idx, 1);
    },
    listenerCount(event) {
      return (handlers[event] || []).length;
    },
    emit(event, ...args) {
      for (const handler of [...(handlers[event] || [])]) handler(...args);
    },
  };
}

function fakeTimers() {
  const intervals = [];
  const timeouts = [];
  return {
    intervals,
    timeouts,
    setIntervalImpl(fn, ms) {
      const handle = { fn, ms, unref() { this._unrefed = true; } };
      intervals.push(handle);
      return handle;
    },
    clearIntervalImpl(handle) {
      handle.cleared = true;
    },
    setTimeoutImpl(fn, ms) {
      const handle = { fn, ms, unref() { this._unrefed = true; } };
      timeouts.push(handle);
      return handle;
    },
    clearTimeoutImpl(handle) {
      handle.cleared = true;
    },
  };
}

async function flushMicrotasks(times = 4) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

describe('installParentDeathWatch (unit, fakes)', () => {
  it('clampPollMs enforces the [1000, 60000] bound and falls back on garbage input', () => {
    assert.equal(clampPollMs(1), MIN_POLL_MS);
    assert.equal(clampPollMs(999999), MAX_POLL_MS);
    assert.equal(clampPollMs(5000), 5000);
    assert.equal(clampPollMs('not-a-number'), DEFAULT_POLL_MS);
    assert.equal(clampPollMs(undefined), DEFAULT_POLL_MS);
  });

  it('is a no-op when the process has no IPC channel (main/daemon safety)', () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const result = installParentDeathWatch({
      hasIpc: false,
      proc,
      ...timers,
    });
    assert.equal(result.installed, false);
    assert.equal(timers.intervals.length, 0);
    assert.doesNotThrow(() => result.stop());
  });

  it('is a no-op when MEMDA_PARENT_DEATH_WATCH=0, even with an IPC channel', () => {
    const timers = fakeTimers();
    const result = installParentDeathWatch({
      hasIpc: true,
      env: { MEMDA_PARENT_DEATH_WATCH: '0' },
      ...timers,
    });
    assert.equal(result.installed, false);
    assert.equal(timers.intervals.length, 0);
  });

  it('clamps the poll interval read from MEMDA_PARENT_DEATH_POLL_MS', () => {
    const timers = fakeTimers();
    installParentDeathWatch({
      hasIpc: true,
      env: { MEMDA_PARENT_DEATH_POLL_MS: '250' },
      proc: fakeProc(),
      ...timers,
    });
    assert.equal(timers.intervals.length, 1);
    assert.equal(timers.intervals[0].ms, MIN_POLL_MS);
  });

  it('an explicit pollMs option overrides the env var', () => {
    const timers = fakeTimers();
    installParentDeathWatch({
      hasIpc: true,
      env: { MEMDA_PARENT_DEATH_POLL_MS: '30000' },
      pollMs: 2000,
      proc: fakeProc(),
      ...timers,
    });
    assert.equal(timers.intervals[0].ms, 2000);
  });

  it('unrefs both the poll interval and (once armed) the shutdown deadline timer', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 1,
      onShutdown: () => {},
      exit: () => {},
      ...timers,
    });
    assert.equal(timers.intervals[0]._unrefed, true);
    timers.intervals[0].fn();
    await flushMicrotasks();
    assert.equal(timers.timeouts[0]._unrefed, true);
  });

  it('ppid reparented to 1 runs onShutdown then exits 0, and clears the poll interval', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    let shutdownCalls = 0;
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 1,
      onShutdown: (reason) => { shutdownCalls += 1; assert.equal(reason, 'ppid-reparented'); },
      exit: (code) => exits.push(code),
      ...timers,
    });

    timers.intervals[0].fn();
    await flushMicrotasks();

    assert.equal(shutdownCalls, 1);
    assert.deepEqual(exits, [0]);
    assert.equal(timers.intervals[0].cleared, true);
    assert.equal(timers.timeouts[0].cleared, true, 'the force-exit deadline must be cancelled once onShutdown finishes in time');
  });

  it('the disconnect handler runs onShutdown then exits 0', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    let shutdownCalls = 0;
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 500,
      onShutdown: (reason) => { shutdownCalls += 1; assert.equal(reason, 'disconnect'); },
      exit: (code) => exits.push(code),
      ...timers,
    });

    proc.emit('disconnect');
    await flushMicrotasks();

    assert.equal(shutdownCalls, 1);
    assert.deepEqual(exits, [0]);
  });

  it('a healthy ppid never triggers shutdown', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 4242,
      onShutdown: () => { throw new Error('must not run'); },
      exit: (code) => exits.push(code),
      ...timers,
    });

    timers.intervals[0].fn();
    timers.intervals[0].fn();
    await flushMicrotasks();

    assert.deepEqual(exits, []);
  });

  it('ppid reparented to a non-1 subreaper (Linux systemd --user) also runs onShutdown', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    let ppid = 500;
    let reasons = [];
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => ppid,
      onShutdown: (reason) => { reasons.push(reason); },
      exit: (code) => exits.push(code),
      ...timers,
    });

    timers.intervals[0].fn();
    await flushMicrotasks();
    assert.deepEqual(exits, [], 'unchanged ppid is healthy');
    ppid = 2177;
    timers.intervals[0].fn();
    await flushMicrotasks();
    assert.deepEqual(reasons, ['ppid-reparented']);
    assert.deepEqual(exits, [0]);
  });

  it('a throwing getPpid is swallowed and does not trip the watch', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => { throw new Error('boom'); },
      onShutdown: () => { throw new Error('must not run'); },
      exit: (code) => exits.push(code),
      ...timers,
    });

    assert.doesNotThrow(() => timers.intervals[0].fn());
    await flushMicrotasks();
    assert.deepEqual(exits, []);
  });

  it('shutdown is idempotent: disconnect + a stale ppid tick only run onShutdown once', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    let shutdownCalls = 0;
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 1,
      onShutdown: () => { shutdownCalls += 1; },
      exit: (code) => exits.push(code),
      ...timers,
    });

    proc.emit('disconnect');
    timers.intervals[0].fn();
    proc.emit('disconnect');
    await flushMicrotasks();

    assert.equal(shutdownCalls, 1);
    assert.deepEqual(exits, [0]);
  });

  it('onShutdown throwing synchronously still reaches exit(0)', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 1,
      onShutdown: () => { throw new Error('sync boom'); },
      exit: (code) => exits.push(code),
      logger: { error() {} },
      ...timers,
    });

    timers.intervals[0].fn();
    await flushMicrotasks();

    assert.deepEqual(exits, [0]);
  });

  it('a hung onShutdown forces exit(1) once the shutdown deadline elapses', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    // No shutdownDeadlineMs override: the production default
    // (lib/parent-death.js:50 DEFAULT_SHUTDOWN_DEADLINE_MS = 3000) is the same
    // value, and with the timer functions injected nothing here races a clock.
    installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 1,
      onShutdown: () => new Promise(() => {}), // never resolves
      exit: (code) => exits.push(code),
      logger: { error() {} },
      ...timers,
    });

    timers.intervals[0].fn();
    await flushMicrotasks();

    assert.equal(timers.timeouts.length, 1);
    assert.equal(timers.timeouts[0].ms, 3000);
    assert.deepEqual(exits, [], 'must not exit before the deadline fires');

    timers.timeouts[0].fn();
    assert.deepEqual(exits, [1]);
  });

  it('stop() clears the poll interval without exiting', () => {
    const timers = fakeTimers();
    const watch = installParentDeathWatch({
      hasIpc: true,
      proc: fakeProc(),
      getPpid: () => 500,
      ...timers,
    });
    watch.stop();
    assert.equal(timers.intervals[0].cleared, true);
  });

  it('stop() fully disarms: a later self-inflicted disconnect neither runs onShutdown nor exits', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    let shutdownRuns = 0;
    const watch = installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => 500,
      onShutdown: () => { shutdownRuns += 1; },
      exit: (code) => exits.push(code),
      ...timers,
    });

    watch.stop();
    proc.emit('disconnect');
    await flushMicrotasks();

    assert.equal(shutdownRuns, 0, 'onShutdown must not fire after stop()');
    assert.deepEqual(exits, [], 'watch must not exit the process after stop()');
    assert.equal(proc.listenerCount('disconnect'), 0, 'disconnect listener must be removed');
  });

  it('stop() also suppresses a ppid tick that races the stop', async () => {
    const timers = fakeTimers();
    const proc = fakeProc();
    const exits = [];
    let shutdownRuns = 0;
    let ppid = 500;
    const watch = installParentDeathWatch({
      hasIpc: true,
      proc,
      getPpid: () => ppid,
      onShutdown: () => { shutdownRuns += 1; },
      exit: (code) => exits.push(code),
      ...timers,
    });

    watch.stop();
    ppid = 1;
    // The interval was cleared, but simulate a queued tick firing anyway.
    timers.intervals[0].fn();
    await flushMicrotasks();

    assert.equal(shutdownRuns, 0);
    assert.deepEqual(exits, []);
  });
});

// ---------------------------------------------------------------------------
// Real-process integration: the mechanisms above (disconnect, ppid===1) are
// OS-level facts that fakes cannot prove. These spawn genuine child
// processes to exercise them for real.
// ---------------------------------------------------------------------------

function writeFixture(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

function killIfAlive(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

// Race a promise against a timeout WITHOUT leaving the timer dangling when
// the promise settles first (a bare `Promise.race` + `setTimeout` leaks the
// timer until it fires).
function raceWithTimeout(promise, ms, message) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

describe('real process: disconnect path', () => {
  it('a forked worker exits cleanly and runs onShutdown when its IPC channel disconnects', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-death-disconnect-'));
    const markerPath = path.join(dir, 'marker.txt');
    const workerPath = writeFixture(dir, 'worker.js', `
      'use strict';
      const fs = require('fs');
      const { installParentDeathWatch } = require(${JSON.stringify(PARENT_DEATH_PATH)});
      installParentDeathWatch({
        label: 'fixture-disconnect',
        pollMs: 60000,
        onShutdown: () => { fs.writeFileSync(${JSON.stringify(markerPath)}, 'shutdown'); },
      });
      setInterval(() => {}, 1000);
      process.send({ type: 'ready' });
    `);

    let child = null;
    try {
      child = fork(workerPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      await new Promise((resolve, reject) => {
        child.once('message', (msg) => { if (msg && msg.type === 'ready') resolve(); });
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`worker exited (${code}) before reporting ready`)));
      });

      const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
      child.disconnect();
      const { code } = await raceWithTimeout(exitPromise, 3000, 'worker did not exit after disconnect');

      assert.equal(code, 0);
      assert.equal(fs.readFileSync(markerPath, 'utf8'), 'shutdown');
    } finally {
      // Only SIGKILL on the failure path: killing a pid whose exit we already
      // observed risks hitting an unrelated process that recycled the pid.
      if (child && child.exitCode === null && child.signalCode === null) killIfAlive(child.pid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a hung onShutdown is force-exited with code 1 once the shutdown deadline elapses', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-death-hung-'));
    const startedMarker = path.join(dir, 'started.txt');
    const workerPath = writeFixture(dir, 'worker.js', `
      'use strict';
      const fs = require('fs');
      const { installParentDeathWatch } = require(${JSON.stringify(PARENT_DEATH_PATH)});
      installParentDeathWatch({
        label: 'fixture-hung',
        pollMs: 60000,
        shutdownDeadlineMs: 300,
        onShutdown: () => {
          fs.writeFileSync(${JSON.stringify(startedMarker)}, 'started');
          return new Promise(() => {}); // never resolves
        },
      });
      setInterval(() => {}, 1000);
      process.send({ type: 'ready' });
    `);

    let child = null;
    try {
      child = fork(workerPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      await new Promise((resolve, reject) => {
        child.once('message', (msg) => { if (msg && msg.type === 'ready') resolve(); });
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error(`worker exited (${code}) before reporting ready`)));
      });

      const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
      child.disconnect();
      const code = await raceWithTimeout(exitPromise, 3000, 'worker did not force-exit after hung onShutdown');

      assert.equal(code, 1);
      assert.equal(fs.readFileSync(startedMarker, 'utf8'), 'started');
    } finally {
      // Only SIGKILL on the failure path (see disconnect test above).
      if (child && child.exitCode === null && child.signalCode === null) killIfAlive(child.pid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('real process: SIGKILL parent backstop (ppid===1)', () => {
  it('a grandchild worker self-terminates within ~2s of its direct parent being SIGKILLed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-parent-death-sigkill-'));
    const markerPath = path.join(dir, 'marker.txt');

    const grandchildPath = writeFixture(dir, 'grandchild.js', `
      'use strict';
      const fs = require('fs');
      const { installParentDeathWatch } = require(${JSON.stringify(PARENT_DEATH_PATH)});
      installParentDeathWatch({
        label: 'fixture-grandchild',
        pollMs: 150,
        onShutdown: () => { fs.writeFileSync(${JSON.stringify(markerPath)}, String(process.pid)); },
      });
      setInterval(() => {}, 1000);
      process.send({ type: 'ready' });
    `);
    const fixtureParentPath = writeFixture(dir, 'fixture-parent.js', `
      'use strict';
      const { fork } = require('child_process');
      const grandchild = fork(${JSON.stringify(grandchildPath)}, [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      grandchild.on('message', (msg) => {
        if (msg && msg.type === 'ready') {
          process.send({ type: 'grandchild-ready', pid: grandchild.pid });
        }
      });
      setInterval(() => {}, 1000);
    `);

    let fixtureParent = null;
    let grandchildPid = null;
    try {
      fixtureParent = fork(fixtureParentPath, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      grandchildPid = await new Promise((resolve, reject) => {
        fixtureParent.on('message', (msg) => { if (msg && msg.type === 'grandchild-ready') resolve(msg.pid); });
        fixtureParent.once('error', reject);
        fixtureParent.once('exit', (code) => reject(new Error(`fixture parent exited (${code}) before the grandchild reported ready`)));
      });

      const fixtureParentExit = new Promise((resolve) => fixtureParent.once('exit', resolve));
      process.kill(fixtureParent.pid, 'SIGKILL');
      await fixtureParentExit;

      // The grandchild is now reparented to launchd/init (ppid === 1). Its
      // 150ms poll must notice and self-terminate after running onShutdown
      // (which writes the marker file). Both waits end on their condition
      // (the pid is gone, the marker exists); tools/wait-for.js's hang guard
      // bounds them, so neither reads the clock.
      await waitFor(() => {
        try {
          process.kill(grandchildPid, 0);
          return false;
        } catch (err) {
          if (err.code === 'ESRCH') return true;
          throw err;
        }
      }, { label: `grandchild ${grandchildPid} exit` });
      const exitedGrandchildPid = grandchildPid;
      grandchildPid = null; // exit confirmed — do not SIGKILL a possibly recycled pid
      const marker = await waitFor(() => {
        if (!fs.existsSync(markerPath)) return false;
        return fs.readFileSync(markerPath, 'utf8') || false;
      }, { label: `shutdown marker ${markerPath}` });
      assert.equal(marker, String(exitedGrandchildPid));
    } finally {
      killIfAlive(grandchildPid);
      if (fixtureParent && fixtureParent.exitCode === null && fixtureParent.signalCode === null) killIfAlive(fixtureParent.pid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
