'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const {
  CRASH_CAP_THRESHOLD,
  CRASH_CAP_WINDOW_MS,
  pruneDeaths,
  isCrashCapTripped,
} = require('../lib/host-crash-cap');

describe('host-crash-cap pruneDeaths', () => {
  it('drops entries outside the trailing window', () => {
    const now = 1_000_000;
    const deaths = [now - CRASH_CAP_WINDOW_MS - 1, now - 1000, now - 500];
    assert.deepStrictEqual(pruneDeaths(deaths, now), [now - 1000, now - 500]);
  });

  it('drops non-finite garbage without throwing', () => {
    const now = 1_000_000;
    assert.deepStrictEqual(pruneDeaths([now, null, undefined, NaN, 'x'], now - 1), [now]);
  });

  it('returns [] for a non-array input', () => {
    assert.deepStrictEqual(pruneDeaths(null, Date.now()), []);
  });
});

describe('host-crash-cap isCrashCapTripped', () => {
  it('is NOT tripped below the threshold (red side)', () => {
    const now = 1_000_000;
    const deaths = [now - 9000, now - 5000];
    assert.strictEqual(deaths.length < CRASH_CAP_THRESHOLD, true);
    assert.strictEqual(isCrashCapTripped(deaths, now), false);
  });

  it('trips at exactly the threshold within the window (3 deaths/10min)', () => {
    const now = 1_000_000;
    const deaths = [now - 9 * 60_000, now - 5 * 60_000, now - 1000];
    assert.strictEqual(isCrashCapTripped(deaths, now), true);
  });

  it('does not trip when the same count is spread outside the window', () => {
    const now = 1_000_000;
    const deaths = [now - CRASH_CAP_WINDOW_MS - 60_000, now - 5 * 60_000, now - 1000];
    assert.strictEqual(isCrashCapTripped(deaths, now), false);
  });

  it('honors a custom threshold/window', () => {
    const now = 1_000_000;
    const deaths = [now - 100, now - 200];
    assert.strictEqual(isCrashCapTripped(deaths, now, { threshold: 2, windowMs: 1000 }), true);
    assert.strictEqual(isCrashCapTripped(deaths, now, { threshold: 5, windowMs: 1000 }), false);
  });
});
