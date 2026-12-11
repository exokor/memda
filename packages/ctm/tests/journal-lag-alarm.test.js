'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createJournalLagAlarm, DEFAULT_THRESHOLD_MS } = require('../lib/journal-lag-alarm');

test('unknown lag preserves a prior alarm until a known healthy observation', () => {
  const alarm = createJournalLagAlarm({ now: () => 123, thresholdMs: 5000 });
  assert.equal(alarm.evaluate('5001').transition, 'start');
  for (const lag of [null, undefined, NaN, Infinity, -1, false, true, '', ' ', {}, []]) {
    const unknown = alarm.evaluate(lag);
    assert.equal(unknown.transition, 'unknown');
    assert.equal(unknown.active, true);
    assert.equal(unknown.since, 123);
    assert.equal(unknown.journalLagMs, null);
    assert.equal(alarm.getStatus().lastLagMs, null);
  }
  assert.equal(alarm.evaluate('5000').transition, 'clear');
});

test('initial unknown lag leaves the alarm inactive without inventing a breach', () => {
  const alarm = createJournalLagAlarm({ now: () => 123 });
  const result = alarm.evaluate(null);
  assert.equal(result.transition, 'unknown');
  assert.equal(result.active, false);
  assert.equal(result.since, 0);
  assert.equal(alarm.getStatus().lastLagMs, null);
});

test('journal-lag-alarm: default threshold matches the doc SLO (5s)', () => {
  assert.equal(DEFAULT_THRESHOLD_MS, 5000);
});

test('journal-lag-alarm: fires "start" exactly once on crossing, "sustained" while it persists, "clear" once on recovery', () => {
  const alarm = createJournalLagAlarm({ thresholdMs: 5000 });
  assert.deepEqual(alarm.evaluate(1000).transition, 'none');
  assert.deepEqual(alarm.evaluate(5000).transition, 'none'); // exactly at threshold does not breach ('>' not '>=')
  const start = alarm.evaluate(5001);
  assert.equal(start.transition, 'start');
  assert.equal(start.active, true);
  assert.equal(alarm.evaluate(6000).transition, 'sustained', 'deduped -- no repeated start while sustained');
  assert.equal(alarm.evaluate(9000).transition, 'sustained');
  const clear = alarm.evaluate(2000);
  assert.equal(clear.transition, 'clear');
  assert.equal(clear.active, false);
  assert.equal(alarm.evaluate(1000).transition, 'none', 'stays quiet once recovered');
});

test('journal-lag-alarm: a second breach after a clear fires "start" again (not deduped across a full cycle)', () => {
  const alarm = createJournalLagAlarm({ thresholdMs: 5000 });
  assert.equal(alarm.evaluate(6000).transition, 'start');
  assert.equal(alarm.evaluate(0).transition, 'clear');
  assert.equal(alarm.evaluate(7000).transition, 'start');
});

test('journal-lag-alarm: getStatus reflects current state', () => {
  const clock = { t: 0 };
  const alarm = createJournalLagAlarm({ thresholdMs: 5000, now: () => clock.t });
  assert.deepEqual(alarm.getStatus(), { active: false, lastLagMs: 0, thresholdMs: 5000, since: 0, sinceMs: 0 });
  clock.t = 1000;
  alarm.evaluate(6000);
  clock.t = 4000;
  const status = alarm.getStatus();
  assert.equal(status.active, true);
  assert.equal(status.lastLagMs, 6000);
  assert.equal(status.sinceMs, 3000);
});
