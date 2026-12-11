'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const ActivityTime = require('../lib/activity-time');

describe('activity-time observed timestamp normalization', () => {
  it('clamps small clock skew and rejects impossible future activity', () => {
    const now = Date.parse('2026-05-13T16:35:09.000Z');

    assert.equal(ActivityTime.normalizeObservedTimeMs(now + 5000, now), now);
    assert.equal(ActivityTime.normalizeObservedTimeMs(now + 2 * 60 * 60_000, now), 0);
  });

  it('selects the latest valid observed timestamp only', () => {
    const now = Date.parse('2026-05-13T16:35:09.000Z');
    const old = now - 30 * 60_000;
    const future = now + 4 * 60 * 60_000;

    assert.equal(ActivityTime.latestObservedTimeMs([old, future], now), old);
  });
});
