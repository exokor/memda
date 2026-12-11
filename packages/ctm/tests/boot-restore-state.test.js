'use strict';

// @test-inputs: ../lib/boot-restore-state.js ../lib/env-flags.js

// The boot-restore window primitive. The window closes on the FIRST of the head's report or
// BOOT_RESTORE_SETTLE_MAX_MS since boot; the guard flag turns the whole window off.
//
//   bootRestoreSettled() turns true at BOOT_RESTORE_SETTLE_MAX_MS even if the head never
//          reports (injected clock).
//   The head's own report closes it early (immediately, at t=0).
//   flag   CTM_BOOT_RESTORE_GUARD=0 makes every read answer "settled" — today's behaviour.
//
// TIER: unit. Pure module memory with an injected clock; no I/O, no port, no db.

const assert = require('node:assert/strict');
const test = require('node:test');

const bootRestore = require('../lib/boot-restore-state');

const {
  BOOT_RESTORE_SETTLE_MAX_MS, bootRestoreSettled, markBootRestoreStarted, markBootRestoreHeadDone,
  _resetForTest,
} = bootRestore;

// The flag is read through lib/env-flags.js on every call, so a test can turn it on and off in place;
// restore the environment even on a thrown assertion.
function withFlag(value, fn) {
  const previous = process.env.CTM_BOOT_RESTORE_GUARD;
  if (value === undefined) delete process.env.CTM_BOOT_RESTORE_GUARD;
  else process.env.CTM_BOOT_RESTORE_GUARD = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_BOOT_RESTORE_GUARD;
    else process.env.CTM_BOOT_RESTORE_GUARD = previous;
  }
}

test('the module exports its surface (constant, the state readers, one test seam)', () => {
  assert.equal(BOOT_RESTORE_SETTLE_MAX_MS, 120_000);
  assert.equal(typeof bootRestoreSettled, 'function');
  assert.equal(typeof markBootRestoreStarted, 'function');
  assert.equal(typeof markBootRestoreHeadDone, 'function');
  assert.equal(typeof _resetForTest, 'function');
});

test('a process that never booted a CTM server has no window — every read is settled', () => {
  // This is what keeps unit tests and one-off scripts on today's behaviour: the window opens only when
  // the server's restore module loads (markBootRestoreStarted), never merely by requiring this file.
  _resetForTest({ now: () => 0, started: false });
  assert.equal(bootRestoreSettled(), true, 'no boot => settled');
  markBootRestoreStarted(); // now a boot is running
  assert.equal(bootRestoreSettled(), false, 'the boot opened the window');
});

test('bootRestoreSettled() stays false for the window and turns true at BOOT_RESTORE_SETTLE_MAX_MS', () => {
  let t = 0;
  _resetForTest({ now: () => t });

  assert.equal(bootRestoreSettled(), false, 'start of the window (elapsed 0): not settled');
  t = BOOT_RESTORE_SETTLE_MAX_MS - 1;
  assert.equal(bootRestoreSettled(), false, 'one ms before the ceiling: still not settled');
  t = BOOT_RESTORE_SETTLE_MAX_MS;
  assert.equal(bootRestoreSettled(), true, 'at the ceiling: settled even though the head never reported');
  t = BOOT_RESTORE_SETTLE_MAX_MS + 60_000;
  assert.equal(bootRestoreSettled(), true, 'past the ceiling: stays settled');
});

test('the head report closes the window early, at any instant', () => {
  let t = 5_000;
  _resetForTest({ now: () => t });
  assert.equal(bootRestoreSettled(), false);
  markBootRestoreHeadDone();
  assert.equal(bootRestoreSettled(), true, 'head done => settled without waiting out the ceiling');
  t = 5_000 + BOOT_RESTORE_SETTLE_MAX_MS * 10; // irrelevant once done
  assert.equal(bootRestoreSettled(), true);
});

test('_resetForTest() clears a prior head report and re-anchors (no boot state leaks between tests)', () => {
  _resetForTest({ now: () => 0 });
  markBootRestoreHeadDone();
  assert.equal(bootRestoreSettled(), true);

  _resetForTest({ now: () => 0 }); // re-anchor at t=0, head report forgotten
  assert.equal(bootRestoreSettled(), false, 'a fresh window is open again');
});

test('flag: CTM_BOOT_RESTORE_GUARD=0 restores today\'s behaviour (every read answers settled)', () => {
  withFlag('0', () => {
    let t = 0;
    _resetForTest({ now: () => t });
    assert.equal(bootRestoreSettled(), true, 'flag off => the window does not exist, even at t=0 with no head report');
    t = 10;
    assert.equal(bootRestoreSettled(), true);
  });
});

test('flag: the guard is ON by default in source and by an explicit truthy value', () => {
  withFlag(undefined, () => {
    _resetForTest({ now: () => 0 });
    assert.equal(bootRestoreSettled(), false, 'default (unset) is ON: the window is open at t=0');
  });
  withFlag('1', () => {
    _resetForTest({ now: () => 0 });
    assert.equal(bootRestoreSettled(), false, 'explicit 1 is ON');
  });
});
