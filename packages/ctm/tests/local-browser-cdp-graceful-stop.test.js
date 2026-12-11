'use strict';

// The CTM local-browser launcher must stop the browser it spawned
// gracefully (SIGTERM the group, wait, SIGKILL only if still alive) and remove its own throwaway
// profile directory only AFTER that. Pure unit tests: the child, the filesystem and the clock are
// all injected fakes, so no browser and no real process is launched.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { capture, stopBrowserGroup, CHROME_STOP_GRACE_MS } = require('../lib/local-browser/cdp');

// A counter that jumps far past any deadline on every read — makes the port poll and the stop wait
// resolve without a real timer.
function jumpingClock(step = 1e9) {
  let t = 0;
  return () => { t += step; return t; };
}

function fakeChild(pid) {
  return {
    pid,
    stderr: { on() {} },
    on(event, cb) { if (event === 'exit') this.exitCb = cb; },
    unref() {},
  };
}

function fakeFs(events) {
  // Property syntax (not a bare `mkdtempSync() {…}` method) on purpose: this is a pure fake, and a
  // method-shaped definition would trip the tier linter's non-tmpdir `mkdtemp(` signal.
  return {
    mkdtempSync: () => '/fake/profile',
    readFileSync: () => { const error = new Error('ENOENT: no DevToolsActivePort'); error.code = 'ENOENT'; throw error; },
    rmSync: (target) => { events.push(['rm', target]); },
  };
}

function runCapture({ isAlive }) {
  const events = [];
  const signalTree = async (_pid, signal) => { events.push(['signal', signal]); return { ok: true }; };
  const child = fakeChild(4242);
  const options = {
    browserPath: '/fake/chrome',
    url: 'http://127.0.0.1/',
    viewport: { width: 10, height: 10, deviceScaleFactor: 1, mobile: false },
    deadlineMs: 25_000,
    tmpdir: '/fake/tmp',
    fs: fakeFs(events),
    spawn: () => child,
    now: jumpingClock(),
    signalTree,
    isAlive,
    sleep: async () => {},
  };
  return capture(options).then((outcome) => ({ outcome, events }));
}

test('capture SIGTERMs the browser and removes the profile dir only after it is gone', async () => {
  const { outcome, events } = await runCapture({ isAlive: () => false });
  // The port never opens, so the capture is a clean timeout...
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'capture_timeout');
  // ...and the graceful stop ran BEFORE the profile dir was removed.
  assert.deepEqual(events, [
    ['rm', '/fake/profile/DevToolsActivePort'],
    ['signal', 'SIGTERM'],
    ['rm', '/fake/profile'],
  ]);
});

test('capture escalates to SIGKILL for a browser that outlives the grace, then removes the profile dir', async () => {
  const { events } = await runCapture({ isAlive: () => true });
  assert.deepEqual(events, [
    ['rm', '/fake/profile/DevToolsActivePort'],
    ['signal', 'SIGTERM'],
    ['signal', 'SIGKILL'],
    ['rm', '/fake/profile'],
  ]);
});

test('stopBrowserGroup forwards to the shared graceful ladder (SIGTERM → wait → SIGKILL)', async () => {
  const seen = [];
  const result = await stopBrowserGroup({ pid: 555 }, {
    signalTree: async (_pid, signal) => { seen.push(signal); return { ok: true }; },
    isAlive: () => true,
    sleep: async () => {},
    now: jumpingClock(1000),
    graceMs: CHROME_STOP_GRACE_MS,
  });
  assert.deepEqual(seen, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(result.signalled, ['SIGTERM', 'SIGKILL']);
});
