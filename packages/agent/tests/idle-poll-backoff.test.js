'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { createIdlePollTracker } = require('../channels/idle-poll-backoff');

describe('idle-poll-backoff (Item F)', () => {
  it('returns base interval at zero empty polls', () => {
    const t = createIdlePollTracker({ channel: 'telegram', baseIntervalMs: 5000 });
    assert.strictEqual(t.getNextInterval(), 5000);
  });

  it('escalates on consecutive empty polls', () => {
    const t = createIdlePollTracker({ channel: 'telegram', baseIntervalMs: 5000 });
    t.recordPoll(false); // 1 empty
    assert.strictEqual(t.getNextInterval(), 10_000); // 5*2
    t.recordPoll(false); // 2 empty
    assert.strictEqual(t.getNextInterval(), 20_000); // 5*4
    t.recordPoll(false); // 3 empty
    assert.strictEqual(t.getNextInterval(), 30_000); // 5*6
    t.recordPoll(false); // 4 empty → table cap (5*12=60)
    assert.strictEqual(t.getNextInterval(), 60_000);
  });

  it('caps at maxBackoffMs', () => {
    const t = createIdlePollTracker({
      channel: 'imessage',
      baseIntervalMs: 10_000,
    });
    for (let i = 0; i < 10; i++) t.recordPoll(false);
    assert.strictEqual(t.getNextInterval(), 60_000); // cap
  });

  it('resets on first new message', () => {
    const t = createIdlePollTracker({ channel: 'telegram', baseIntervalMs: 5000 });
    for (let i = 0; i < 5; i++) t.recordPoll(false);
    assert.strictEqual(t.getNextInterval(), 60_000);
    t.recordPoll(true); // new message arrived
    assert.strictEqual(t.getNextInterval(), 5000);
  });

  it('honors custom escalation multipliers', () => {
    const t = createIdlePollTracker({
      channel: 'custom',
      baseIntervalMs: 1000,
      escalationMultipliers: [1, 5, 10],
      maxBackoffMs: 100_000,
    });
    assert.strictEqual(t.getNextInterval(), 1000);
    t.recordPoll(false);
    assert.strictEqual(t.getNextInterval(), 5000);
    t.recordPoll(false);
    assert.strictEqual(t.getNextInterval(), 10_000);
    t.recordPoll(false); // beyond multipliers, stay at last
    assert.strictEqual(t.getNextInterval(), 10_000);
  });

  it('honors custom maxBackoffMs', () => {
    const t = createIdlePollTracker({
      channel: 'limited',
      baseIntervalMs: 5000,
      maxBackoffMs: 25_000, // tighter cap than default
    });
    for (let i = 0; i < 5; i++) t.recordPoll(false);
    assert.strictEqual(t.getNextInterval(), 25_000);
  });

  it('reset() returns to base immediately', () => {
    const t = createIdlePollTracker({ channel: 'x', baseIntervalMs: 5000 });
    for (let i = 0; i < 5; i++) t.recordPoll(false);
    t.reset();
    assert.strictEqual(t.getNextInterval(), 5000);
    const status = t.getStatus();
    assert.strictEqual(status.consecutive_empty, 0);
  });

  it('getStatus exposes current state', () => {
    const t = createIdlePollTracker({ channel: 'tg', baseIntervalMs: 5000 });
    t.recordPoll(false);
    t.recordPoll(false);
    const status = t.getStatus();
    assert.strictEqual(status.channel, 'tg');
    assert.strictEqual(status.consecutive_empty, 2);
    assert.strictEqual(status.base_interval_ms, 5000);
  });

  it('rejects bad inputs', () => {
    assert.throws(() => createIdlePollTracker({ channel: '', baseIntervalMs: 5000 }));
    assert.throws(() => createIdlePollTracker({ channel: 'x' }));
    assert.throws(() => createIdlePollTracker({ channel: 'x', baseIntervalMs: 0 }));
    assert.throws(() => createIdlePollTracker({ channel: 'x', baseIntervalMs: -1 }));
    assert.throws(() => createIdlePollTracker({ channel: 'x', baseIntervalMs: NaN }));
  });
});
