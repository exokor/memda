'use strict';

// The shared graceful Chrome stop ladder. Pure unit tests — every
// process primitive is a fake (an injected signalTree / isAlive / sleep / now and a fake child), so
// no browser and no real process is ever launched. What is proven is the ORDER (graceful request →
// wait → SIGKILL only if still alive) and the "no SIGKILL when the child exits within the grace"
// guarantee, which is the behaviour the launchers depend on.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  stopChromeGracefully,
  CHROME_STOP_GRACE_MS,
  CHROME_STOP_POLL_MS,
} = require('../chrome-graceful-stop');

// A counter that advances by `step` on every read — a deterministic fake clock.
function fakeClock(step = 1000) {
  let t = 0;
  return () => { t += step; return t; };
}

// A recorder for an injected seam: keeps every (args) call and can be made to throw.
function recorder(impl = () => undefined) {
  const calls = [];
  const fn = (...args) => { calls.push(args); return impl(...args); };
  fn.calls = calls;
  return fn;
}

test('a child that exits within the grace gets SIGTERM only — no SIGKILL', async () => {
  const child = { pid: 4242, exitCode: null };
  const signalTree = recorder(() => ({ ok: true }));
  const sleep = async () => { child.exitCode = 0; }; // "exits" as soon as we wait
  const result = await stopChromeGracefully({
    child,
    signalTree,
    isAlive: () => true,
    sleep,
    now: fakeClock(),
  });
  assert.deepEqual(signalTree.calls, [[4242, 'SIGTERM', process.platform]]);
  assert.deepEqual(result.signalled, ['SIGTERM']);
  assert.equal(result.escalated, false);
  assert.equal(result.exited, true);
});

test('a child still alive after the grace gets SIGTERM then SIGKILL, in order', async () => {
  const child = { pid: 777, exitCode: null, signalCode: null };
  const seen = [];
  const signalTree = recorder((_pid, signal) => { seen.push(signal); return { ok: true }; });
  const result = await stopChromeGracefully({
    child,
    signalTree,
    isAlive: () => true, // never dies on its own
    sleep: async () => {},
    now: fakeClock(1000),
    graceMs: CHROME_STOP_GRACE_MS,
  });
  assert.deepEqual(seen, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(result.signalled, ['SIGTERM', 'SIGKILL']);
  assert.equal(result.escalated, true);
});

test('a CDP Browser.close replaces SIGTERM; SIGKILL still escalates if Chrome ignores it', async () => {
  const child = { pid: 9001, exitCode: null };
  const signalTree = recorder(() => ({ ok: true }));
  let closed = 0;
  const result = await stopChromeGracefully({
    child,
    closeBrowser: async () => { closed += 1; },
    signalTree,
    isAlive: () => true,
    sleep: async () => {},
    now: fakeClock(1000),
    graceMs: CHROME_STOP_GRACE_MS,
  });
  assert.equal(closed, 1, 'Browser.close was asked for exactly once');
  assert.deepEqual(result.signalled, ['Browser.close', 'SIGKILL']);
  assert.deepEqual(signalTree.calls.filter(([, signal]) => signal === 'SIGTERM'), [], 'no SIGTERM after Browser.close');
});

test('Browser.close that ends Chrome within the grace sends no signal at all', async () => {
  const child = { pid: 5, exitCode: null };
  const signalTree = recorder(() => ({ ok: true }));
  const result = await stopChromeGracefully({
    child,
    closeBrowser: async () => { child.exitCode = 0; },
    signalTree,
    isAlive: () => true,
    sleep: async () => {},
    now: fakeClock(),
  });
  assert.deepEqual(signalTree.calls, []);
  assert.deepEqual(result.signalled, ['Browser.close']);
  assert.equal(result.escalated, false);
  assert.equal(result.exited, true);
});

test('a Browser.close that rejects is swallowed; the ladder still escalates', async () => {
  const child = { pid: 6, exitCode: null };
  const signalTree = recorder(() => ({ ok: true }));
  const result = await stopChromeGracefully({
    child,
    closeBrowser: async () => { throw new Error('CDP pipe already closed'); },
    signalTree,
    isAlive: () => true,
    sleep: async () => {},
    now: fakeClock(1000),
    graceMs: CHROME_STOP_GRACE_MS,
  });
  // A rejected Browser.close was never delivered, so only the escalation is recorded.
  assert.deepEqual(result.signalled, ['SIGKILL']);
  assert.equal(result.escalated, true);
});

test('a refused SIGTERM (already gone) is not recorded, and the wait sees it exited', async () => {
  const child = { pid: 8 };
  const signalTree = recorder(() => ({ ok: false, code: 'ESRCH' }));
  const result = await stopChromeGracefully({
    child,
    signalTree,
    isAlive: () => false, // the process is already gone
    sleep: async () => { throw new Error('must not wait for a process that is already gone'); },
    now: fakeClock(),
  });
  assert.deepEqual(signalTree.calls, [[8, 'SIGTERM', process.platform]]);
  assert.deepEqual(result.signalled, []);
  assert.equal(result.exited, true);
  assert.equal(result.escalated, false);
});

test('a signalTree that throws never propagates out of the ladder', async () => {
  const child = { pid: 9 };
  const signalTree = recorder(() => { throw new Error('kill refused'); });
  const result = await stopChromeGracefully({
    child,
    signalTree,
    isAlive: () => false,
    sleep: async () => {},
    now: fakeClock(),
  });
  assert.deepEqual(result.signalled, []);
  assert.equal(result.exited, true);
});

test('only the pid it was handed is ever signalled; an unusable pid signals nothing', async () => {
  const signalTree = recorder(() => ({ ok: true }));
  for (const target of [{}, { pid: undefined }, { pid: -1 }, { pid: 0 }, { pid: 1.5 }]) {
    const result = await stopChromeGracefully({ child: target, signalTree, isAlive: () => false, now: fakeClock() });
    assert.equal(result.pid, null, JSON.stringify(target));
    assert.deepEqual(result.signalled, []);
  }
  assert.deepEqual(signalTree.calls, [], 'a bad/missing pid never reaches the signal seam');
});

test('the named grace and poll constants are a few seconds and a small poll', () => {
  assert.equal(CHROME_STOP_GRACE_MS, 3000);
  assert.ok(CHROME_STOP_POLL_MS > 0 && CHROME_STOP_POLL_MS < CHROME_STOP_GRACE_MS);
});
