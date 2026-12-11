'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_BUDGET,
  DEFAULT_INPUT_QUIET_MS,
  createWebglSteward,
  isSoftwareWebglRenderer,
  shouldDeferWebglUpgrade,
} = require('../public/js/webgl-steward');

test('software WebGL renderer names are rejected from the hardware lane', () => {
  assert.equal(isSoftwareWebglRenderer('ANGLE (Google, Vulkan 1.3 (SwiftShader Device))'), true);
  assert.equal(isSoftwareWebglRenderer('llvmpipe (LLVM 17.0.6, 256 bits)'), true);
  assert.equal(isSoftwareWebglRenderer('Mesa lavapipe'), true);
  assert.equal(isSoftwareWebglRenderer('Microsoft Basic Render Driver'), true);
  assert.equal(isSoftwareWebglRenderer('ANGLE Metal Renderer: Apple M3 Max'), false);
  assert.equal(isSoftwareWebglRenderer('AMD Radeon Pro 5500M OpenGL Engine'), false);
  assert.equal(isSoftwareWebglRenderer(''), false, 'unknown renderer preserves the existing capability fallback');
});

test('the hardware capability probe releases its temporary WebGL context', () => {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const start = html.indexOf('function _hasHardwareTerminalWebgl()');
  const end = html.indexOf('function _canUseHardwareTerminalWebgl()', start);
  assert.ok(start >= 0 && end > start);
  assert.match(html.slice(start, end), /WEBGL_lose_context[^]{0,80}?loseContext\(\)/);
});

test('uses a default WebGL holder budget of four', () => {
  const steward = createWebglSteward();

  assert.equal(DEFAULT_BUDGET, 4);
  assert.deepEqual(steward.getState(), {
    budget: 4,
    active: 0,
    holders: 0,
    evictions: 0,
    focused: null,
    pendingReacquire: [],
  });
});

test('automatic WebGL upgrades wait for input and terminal-write quiet', () => {
  assert.equal(DEFAULT_INPUT_QUIET_MS, 1500);
  assert.equal(shouldDeferWebglUpgrade({ inputPending: true, inputAgeMs: Infinity, writerIdle: true }), true);
  assert.equal(shouldDeferWebglUpgrade({ inputPending: false, inputAgeMs: 100, writerIdle: true }), true);
  assert.equal(shouldDeferWebglUpgrade({ inputPending: false, inputAgeMs: Infinity, writerIdle: false }), true);
  assert.equal(shouldDeferWebglUpgrade({ inputPending: false, inputAgeMs: 1501, writerIdle: true }), false);
  assert.equal(shouldDeferWebglUpgrade({ inputPending: false, inputAgeMs: 1, inputQuietMs: 0, writerIdle: true }), false);
});

test('automatic WebGL upgrade deferral has a five-second ceiling', () => {
  assert.equal(shouldDeferWebglUpgrade({
    writerIdle: false,
    deferStartedAt: 1000,
    now: 5999,
  }), true);
  assert.equal(shouldDeferWebglUpgrade({
    writerIdle: false,
    deferStartedAt: 1000,
    now: 6000,
  }), false);
});

test('evicts the least recently used holder when the budget is full', () => {
  const disposed = [];
  const steward = createWebglSteward({ budget: 2 });
  const createAddon = (id) => ({
    id,
    dispose() {
      disposed.push(id);
    },
  });

  const addonA = steward.acquire('a', () => createAddon('a'));
  steward.acquire('b', () => createAddon('b'));
  assert.strictEqual(steward.acquire('a', () => {
    throw new Error('an existing holder must not be recreated');
  }), addonA);

  steward.acquire('c', () => createAddon('c'));

  assert.equal(steward.has('a'), true);
  assert.equal(steward.has('b'), false);
  assert.equal(steward.has('c'), true);
  assert.deepEqual(disposed, ['b']);
  assert.equal(steward.getState().holders, 2);
  assert.equal(steward.getState().evictions, 1);
});

test('protects the focused holder from LRU eviction', () => {
  const disposed = [];
  const steward = createWebglSteward({ budget: 2 });
  const createAddon = (id) => ({
    dispose() {
      disposed.push(id);
    },
  });

  steward.focus('focused', () => createAddon('focused'));
  steward.acquire('parked', () => createAddon('parked'));
  steward.acquire('incoming', () => createAddon('incoming'));

  assert.equal(steward.has('focused'), true);
  assert.equal(steward.has('parked'), false);
  assert.equal(steward.has('incoming'), true);
  assert.deepEqual(disposed, ['parked']);
  assert.equal(steward.getState().active, 1);
  assert.equal(steward.getState().focused, 'focused');
});

test('release is idempotent and does not count as an eviction', () => {
  let disposeCount = 0;
  const steward = createWebglSteward();
  steward.focus('session', () => ({
    dispose() {
      disposeCount += 1;
    },
  }));

  assert.equal(steward.release('session'), true);
  assert.equal(steward.release('session'), false);

  assert.equal(disposeCount, 1);
  assert.deepEqual(steward.getState(), {
    budget: 4,
    active: 0,
    holders: 0,
    evictions: 0,
    focused: null,
    pendingReacquire: [],
  });
});

test('context loss releases once and reacquires on the next focus', () => {
  const disposed = [];
  let generation = 0;
  const steward = createWebglSteward();
  const acquireAddon = () => {
    generation += 1;
    const current = generation;
    return {
      generation: current,
      dispose() {
        disposed.push(current);
      },
    };
  };

  const first = steward.focus('session', acquireAddon);
  assert.equal(first.generation, 1);
  assert.equal(steward.contextLost('session'), true);
  assert.equal(steward.contextLost('session'), false);
  assert.deepEqual(disposed, [1]);
  assert.deepEqual(steward.getState(), {
    budget: 4,
    active: 0,
    holders: 0,
    evictions: 0,
    focused: 'session',
    pendingReacquire: ['session'],
  });

  const replacement = steward.focus('session', acquireAddon);
  assert.equal(replacement.generation, 2);
  assert.deepEqual(steward.getState(), {
    budget: 4,
    active: 1,
    holders: 1,
    evictions: 0,
    focused: 'session',
    pendingReacquire: [],
  });
});

// drainPendingReacquire
// — nothing ever read pendingReacquire back out before this. index.html's activation path now
// drains it on every switch as the backstop for a context loss that never made it through the
// normal xterm-onContextLoss disposal path.
test('drainPendingReacquire empties the set and returns exactly what was pending', () => {
  const steward = createWebglSteward();
  assert.deepEqual(steward.drainPendingReacquire(), [], 'draining an empty set is a no-op');

  steward.focus('a', () => ({ dispose() {} }));
  steward.focus('b', () => ({ dispose() {} }));
  // Only 'a' is focused when it loses its context, so only 'a' should end up pending.
  steward.contextLost('a');
  assert.deepEqual(steward.getState().pendingReacquire, ['a']);

  const drained = steward.drainPendingReacquire();
  assert.deepEqual(drained, ['a']);
  assert.deepEqual(steward.getState().pendingReacquire, [], 'the set must be empty immediately after draining');

  // A second drain with nothing new pending must not resurrect the same id.
  assert.deepEqual(steward.drainPendingReacquire(), []);
});
