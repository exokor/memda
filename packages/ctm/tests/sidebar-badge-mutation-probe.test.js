'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  installSidebarBadgeMutationProbe,
  dispatchSidebarBadgeClick,
  readSidebarBadgeMutationProbe,
  disposeSidebarBadgeMutationProbe,
} = require('./rendering/helpers/sidebar-badge-mutation-probe');

test('pre-click DOM probe retains the mutation instant when the test reads it much later', () => {
  let now = 0;
  let observer;
  let scheduled = 0;
  const status = { textContent: 'Running' };
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observer = this; this.disconnected = false; }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  }
  const sidebar = {};
  let currentRow;
  const row = {
    parentNode: sidebar,
    querySelector: (selector) => selector === '.status-tag' ? status : null,
    dispatchEvent() {
      now = 10;
      currentRow = {
        parentNode: sidebar,
        querySelector: (selector) => selector === '.status-tag' ? { textContent: 'Resuming' } : null,
      };
      observer.callback([{ type: 'characterData' }]);
    },
  };
  currentRow = row;
  const root = {};
  const environment = {
    root,
    document: {
      body: {},
      getElementById: (id) => id === 'session-list' ? sidebar : null,
      querySelector: () => currentRow,
    },
    MutationObserver: FakeMutationObserver,
    PointerEvent: class FakePointerEvent {},
    now: () => now,
    wallNow: () => 1000 + now,
    setTimeout: () => { scheduled += 1; return 1; },
    clearTimeout() {},
  };

  assert.equal(installSidebarBadgeMutationProbe({ sessionId: 'session-1', manualCleanup: true }, environment), true);
  assert.equal(scheduled, 0, 'caller-owned probe must not auto-dispose before the test finishes');
  assert.equal(observer.target, sidebar);
  assert.deepEqual(dispatchSidebarBadgeClick({ sessionId: 'session-1' }, environment), {
    t0: 0, dateNowAtClick: 1000,
  });
  now = 20;
  currentRow = {
    parentNode: sidebar,
    querySelector: (selector) => selector === '.status-tag' ? { textContent: 'Running' } : null,
  };
  observer.callback([{ type: 'characterData' }]);
  // F6/AC-2c: move the injected diagnostic clock far past the probe's own default 15s lifetime
  // BEFORE reading the evidence. A caller-owned probe keeps its entry (and its original
  // timestamps) no matter how late the read is; nothing about disposal is time-driven here.
  now = 30001;
  assert.equal(scheduled, 0, 'no timer is scheduled at all once the lifetime is caller-owned');
  assert.deepEqual(readSidebarBadgeMutationProbe('session-1', environment), {
    firstResumingDeltaMs: 10,
    firstResumingAt: 10,
    firstRunningDeltaMs: 20,
    firstRunningAt: 20,
    samples: [{ atMs: 10, text: 'Resuming' }, { atMs: 20, text: 'Running' }],
  });
  assert.deepEqual(disposeSidebarBadgeMutationProbe('session-1', environment), {
    firstResumingDeltaMs: 10,
    firstResumingAt: 10,
    firstRunningDeltaMs: 20,
    firstRunningAt: 20,
    samples: [{ atMs: 10, text: 'Resuming' }, { atMs: 20, text: 'Running' }],
  });
  assert.equal(observer.disconnected, true);
  assert.equal(readSidebarBadgeMutationProbe('session-1', environment), null);
});

// F6/AC-2d: the cleanup protocol on the failure path. The test above proves a caller-owned probe
// survives a late read; this one proves the caller's `finally` still releases it when an
// assertion throws after the click. Acquisition, click and read all live inside the owned try, so
// the finally is what covers them; assert.throws then observes the very sentinel object, with no
// catch-then-rethrow of its own. It exercises the real install/dispatch/read/dispose helpers (only
// the DOM, the observer and the clock are fakes) and is about the protocol, not timing.
test('failure-path cleanup: a thrown sentinel still disconnects the observer and deletes the entry', () => {
  let now = 0;
  let observer = null;
  const scheduled = [];
  const sidebar = {};
  let currentRow = null;
  const makeRow = (text) => ({
    parentNode: sidebar,
    querySelector: (selector) => selector === '.status-tag' ? { textContent: text } : null,
    dispatchEvent() {
      now = 10;
      currentRow = makeRow('Resuming');
      observer.callback([{ type: 'characterData' }]);
    },
  });
  currentRow = makeRow('Running');
  const environment = {
    root: {},
    document: {
      body: {},
      getElementById: (id) => id === 'session-list' ? sidebar : null,
      querySelector: () => currentRow,
    },
    MutationObserver: class FakeMutationObserver {
      constructor(callback) { this.callback = callback; observer = this; this.disconnected = false; }
      observe(target) { this.target = target; }
      disconnect() { this.disconnected = true; }
    },
    PointerEvent: class FakePointerEvent {},
    now: () => now,
    wallNow: () => 1000 + now,
    setTimeout: (...args) => { scheduled.push(args); return 1; },
    clearTimeout() {},
  };

  const sentinel = new Error('sentinel: the assertion after the click failed');
  let snapshot = null;
  assert.throws(
    () => {
      try {
        // Acquisition, click and read are the caller's own work, so the finally below owns them
        // all -- a throw at any of these points is still cleaned up.
        assert.equal(installSidebarBadgeMutationProbe({ sessionId: 'session-1', manualCleanup: true }, environment), true);
        assert.equal(observer.target, sidebar);
        assert.deepEqual(dispatchSidebarBadgeClick({ sessionId: 'session-1' }, environment), {
          t0: 0, dateNowAtClick: 1000,
        });
        assert.notEqual(readSidebarBadgeMutationProbe('session-1', environment), null,
          'installed and clicked: the entry exists up to the moment the test fails');
        throw sentinel;
      } finally {
        snapshot = disposeSidebarBadgeMutationProbe('session-1', environment);
      }
    },
    (error) => {
      // Exact identity, not a message match. A failure from the setup assertions above is surfaced
      // as itself rather than masked as a sentinel mismatch.
      if (error !== sentinel) throw error;
      return true;
    },
    'the sentinel must propagate unchanged through the owned finally',
  );

  assert.deepEqual(snapshot, {
    firstResumingDeltaMs: 10,
    firstResumingAt: 10,
    firstRunningDeltaMs: null,
    firstRunningAt: null,
    samples: [{ atMs: 10, text: 'Resuming' }],
  }, 'the finally disposal still hands back the evidence the probe collected');
  assert.equal(observer.disconnected, true, 'finally disposal must disconnect the observer');
  assert.equal(readSidebarBadgeMutationProbe('session-1', environment), null, 'finally disposal must delete the entry');
  assert.equal(disposeSidebarBadgeMutationProbe('session-1', environment), null, 'a second disposal is a no-op');
  assert.deepEqual(scheduled, [], 'caller-owned lifecycle means the probe never schedules its own disposal');
});
