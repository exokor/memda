'use strict';

// The two exit sites
// that are NOT on the frame path -- the pool-death loop and a dedicated host's own process exit --
// must state the same host-loss fact the frame path does.
//
// Why these cases live HERE and not in tests/host-exit-cause.test.js: both closures are registered
// on a FORKED child, so driving them needs a stubbed `child_process.fork`, and a `tests/` file that
// requires `node:child_process` is classified integration-tier by tools/tier-placement-lint.js
// (lint/test-tier.config.json, unitRoot "tests"). The unit file keeps the pure helper.
//
// Nothing is spawned: `fork` is replaced by an EventEmitter that answers the handful of calls both
// host parents make. Same harness shape as tests-integration/session-host-manager.test.js:1735-1786.
// The manager is re-required per test so the module-level `fork` binding it captured is the mock.

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { describe, it } = require('node:test');

const QUIET = { log() {}, warn() {}, error() {} };

// Replaces child_process.fork with a stub factory and re-requires the manager against it. Callers
// MUST drain every manager built from `fresh` and call restore() in a finally block.
function stubFork(t) {
  const childProcess = require('node:child_process');
  const managerModulePath = require.resolve('../lib/session-host-manager');
  const originalModule = require.cache[managerModulePath];
  const children = [];
  const forkMock = t.mock.method(childProcess, 'fork', () => {
    const child = new EventEmitter();
    child.pid = 4242 + children.length;
    child.connected = true;
    child.unref = () => {};
    child.channel = { unref() {} };
    child.send = () => true;
    child.kill = () => true;
    children.push(child);
    return child;
  });
  delete require.cache[managerModulePath];
  const fresh = require('../lib/session-host-manager');
  return {
    fresh,
    children,
    restore() {
      forkMock.mock.restore();
      if (originalModule) require.cache[managerModulePath] = originalModule;
      else delete require.cache[managerModulePath];
    },
  };
}

async function withManager(t, options, body) {
  const harness = stubFork(t);
  let manager = null;
  try {
    manager = harness.fresh.createSessionHostManager({ dataDir: '', logger: QUIET, ...options });
    await body(manager, harness);
  } finally {
    if (manager) {
      // No real host exists in this fixture: keep terminateAll from signalling the stub.
      manager._poolChild = null;
      manager._poolClosed = true;
      await manager.terminateAll();
    }
    harness.restore();
  }
}

function exitEvents(adapter) {
  const seen = [];
  adapter.onExit((event) => seen.push(event));
  return seen;
}

describe('the pool-death loop', () => {
  it('every session on an exiting pool is told hostClosed/host-shutdown when the host was ordered down', async (t) => {
    await withManager(t, { usePool: true }, async (manager) => {
      const adapters = ['pool-a', 'pool-b'].map((sessionId) => manager.createPty({ sessionId }));
      const child = manager._poolChild;
      assert.ok(child, 'the pool child is the stub');
      const exits = adapters.map(exitEvents);

      manager.expectHostExit(manager._poolHostId); // server/parts/57-pid-command.js:45, before shutdown-all
      child.emit('exit', 1, null);

      for (const [i, events] of exits.entries()) {
        assert.deepEqual(events, [
          { exitCode: 1, signal: null, hostClosed: true, reason: 'host-shutdown' },
        ], `pooled session ${adapters[i].sessionId}: the pool died under a host CTM ordered down`);
      }
    });
  });

  it('the same pool death with NO expectHostExit is still attributed, as pool-exited', async (t) => {
    await withManager(t, { usePool: true }, async (manager) => {
      const adapter = manager.createPty({ sessionId: 'pool-c' });
      const events = exitEvents(adapter);

      manager._poolChild.emit('exit', 1, null);

      assert.deepEqual(events, [
        { exitCode: 1, signal: null, hostClosed: true, reason: 'pool-exited' },
      ], 'the host is gone whatever the cause -- only the reason distinguishes an ordered shutdown');
    });
  });

  it('an adapter re-pointed away from the exiting pool is not claimed by it', async (t) => {
    await withManager(t, { usePool: true }, async (manager) => {
      const moved = manager.createPty({ sessionId: 'pool-moved' });
      const events = exitEvents(moved);
      moved._hostId = 'pool-9999'; // mid-handoff: this adapter now belongs to another host (guard at :1786)

      manager._poolChild.emit('exit', 1, null);

      assert.deepEqual(events, [], 'a re-pointed adapter keeps its own host\'s fate, not this pool\'s');
    });
  });
});

describe('a dedicated host process exits without a PTY exit frame', () => {
  it('the adapter says hostClosed/host-exited', async (t) => {
    await withManager(t, { usePool: false }, async (manager) => {
      const adapter = manager.createPty({ sessionId: 'solo-1' });
      const events = exitEvents(adapter);
      const child = adapter._child;
      assert.equal(adapter._hostId, 'solo-1', '_startDedicated: a dedicated hostId IS the sessionId (:231)');

      child.emit('exit', 1, null);

      assert.deepEqual(events, [
        { exitCode: 1, signal: null, hostClosed: true, reason: 'host-exited' },
      ], 'the host process is gone and no exit frame explained it');
    });
  });

  it('the child-exit path unregisters BEFORE it emits, so the widened lookup needs its _hostId fallback', async (t) => {
    await withManager(t, { usePool: false }, async (manager) => {
      const adapter = manager.createPty({ sessionId: 'solo-2' });
      const events = exitEvents(adapter);
      manager.expectHostExit('solo-2'); // the same id, marked as CTM-ordered

      let registeredAtEmit = null;
      adapter.onExit(() => { registeredAtEmit = manager.hosts.has('solo-2'); });
      adapter._child.emit('exit', 1, null);

      assert.equal(registeredAtEmit, false,
        'lib/session-host-manager.js:312 unregisters before the emit at :323, so hostIdForSession resolves to null here');
      assert.deepEqual(events, [
        { exitCode: 1, signal: null, hostClosed: true, reason: 'host-exited' },
      ], 'the event is right anyway: the cause is stated once, and withHostExitCause never rewrites one');
    });
  });
});
