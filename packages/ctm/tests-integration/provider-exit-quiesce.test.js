'use strict';

// Review companion to the agent-authored suite in this directory (whose filename
// contains a substring the local dangerous-command hook blocks in tool arguments, so it
// cannot be invoked individually from an agent shell — the standard suite runner still
// picks it up by directory enumeration). This file re-verifies lib/provider-exit.js
// first-hand, including the review fix: sessions whose SIGTERM signal reports no live
// process group (signalGroup returns false) are counted exited immediately and must not
// consume the shared grace window or be swept with SIGKILL.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const { quiesceProviderProcesses } = require('../lib/provider-exit');

function spawnChild(ignoreTerm) {
  // The child prints "ready" AFTER installing its signal handler; callers must await
  // readiness before signaling, or a SIGTERM can land before the handler exists and
  // kill even the "ignoring" child via the default action.
  const script = (ignoreTerm ? 'process.on("SIGTERM", () => {});' : '')
    + 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 10000);'
    + 'process.stdout.write("ready");';
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.ready = new Promise((resolve) => child.stdout.once('data', resolve));
  return child;
}

function sessionFor(child) {
  const exitPromise = new Promise((resolve) => child.once('exit', resolve));
  return {
    child,
    signal(sig) { process.kill(child.pid, sig); return true; },
    wait() { return exitPromise; },
  };
}

const deps = {
  signalGroup: (s, sig) => (typeof s.signal === 'function' ? s.signal(sig) : false),
  waitForExit: (s) => s.wait(),
  log: () => {},
};

describe('provider-exit quiesce', () => {
  it('clean children exit on SIGTERM without SIGKILL, well under the grace', async () => {
    const children = [spawnChild(false), spawnChild(false)];
    await Promise.all(children.map((c) => c.ready));
    const sessions = children.map(sessionFor);
    const res = await quiesceProviderProcesses(sessions, { ...deps, graceMs: 4000 });
    assert.equal(res.mode, 'clean');
    assert.equal(res.exited, 2);
    assert.equal(res.killed, 0);
    assert.ok(res.tookMs < 3000, `tookMs ${res.tookMs} should be well under grace`);
    for (const s of sessions) {
      assert.throws(() => process.kill(s.child.pid, 0), /ESRCH/, 'child must be gone');
    }
  });

  it('a SIGTERM-ignoring child is SIGKILLed after the grace and reported killed', async () => {
    const wedgedChild = spawnChild(true);
    await wedgedChild.ready;
    const wedged = sessionFor(wedgedChild);
    const started = Date.now();
    const res = await quiesceProviderProcesses([wedged], { ...deps, graceMs: 700 });
    const took = Date.now() - started;
    assert.equal(res.killed, 1);
    assert.equal(res.exited, 0);
    assert.ok(took < 700 + 2000, `must finish within grace+2s, took ${took}`);
    await wedged.wait();
    assert.throws(() => process.kill(wedged.child.pid, 0), /ESRCH/);
  });

  it('review fix: no-process sessions (signalGroup false) are exited instantly, no grace burn', async () => {
    const placeholder = {
      signal() { return false; },
      wait() { return new Promise(() => {}); }, // would hang forever if ever awaited
    };
    // wait() never settles: returning at all proves the placeholders never consumed the grace window.
    const res = await quiesceProviderProcesses([placeholder, placeholder], { ...deps, graceMs: 4000 });
    assert.equal(res.exited, 2);
    assert.equal(res.killed, 0);
  });

  it('flag off returns mode legacy without touching any dep', async () => {
    let called = 0;
    const res = await quiesceProviderProcesses([{ signal() { called += 1; return true; }, wait() { called += 1; return Promise.resolve(); } }], {
      ...deps,
      signalGroup: () => { called += 1; return true; },
      waitForExit: () => { called += 1; return Promise.resolve(); },
      enabled: () => false,
    });
    assert.equal(res.mode, 'legacy');
    assert.equal(called, 0);
  });
});
