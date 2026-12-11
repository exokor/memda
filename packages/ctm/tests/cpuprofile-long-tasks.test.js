'use strict';
// The CPU-profile long-task analyzer. Unit tier: pure JSON
// in / data out — no spawn, no network, no DB. The CLI's stdout is asserted through
// formatReport (the same function main writes), because a test that spawns a process
// belongs in tests-integration/ (tools/tier-placement-lint.js classifies a require of
// child_process as integration).
const { test, describe } = require('node:test');
const assert = require('node:assert');

const { analyzeCpuProfile, formatReport } = require('../bin/cpuprofile-long-tasks');

// Synthetic profile (see the fixture for the raw samples/deltas). Its whole arithmetic, with
// d_i = samples[i+1].t - samples[i].t and t_i = startTime + sum(timeDeltas[0..i]):
//   i   node              d (ms)
//   0   (idle)             3      -> not busy
//   1   (idle)             7      -> not busy
//   2   (program)          2      -> not busy (but it still extends a run)
//   3   (garbage collector) 5     -> busy + gc
//   4   formatRow         60      -> busy
//   5   formatRow         70      -> busy
//   6   busyLoop          15      -> busy
//   7   (idle)             4      -> not busy
//   8   busyLoop           9      -> busy
//   9   (program)         11      -> not busy (extends the run)
//   10  (idle)             2      -> not busy
// busy = 5 + 60 + 70 + 15 + 9 = 159 ms, gc = 5 ms, duration = (189000 - 0) / 1000 = 189 ms.
// Runs (broken only by "(idle)"): i2..i6 = 152 ms starting at +11 ms, i8..i9 = 20 ms at +167 ms.
// require() (not a text read) so the impact graph links the fixture to this test.
const profile = require('./fixtures/cpuprofile-long-tasks.json');
const result = analyzeCpuProfile(profile, { minMs: 50 });

describe('cpuprofile-long-tasks.analyzeCpuProfile', () => {
  test('duration, busy and gc ms come from the per-sample deltas', () => {
    assert.equal(result.durationMs, 189);
    assert.equal(result.busyMs, 159);
    assert.equal(result.gcMs, 5);
  });

  test('the histogram buckets every run, not only the ones >= minMs', () => {
    assert.deepEqual(result.histogram, { 16: 2, 50: 1, 100: 1, 200: 0, 500: 0, 1000: 0 });
  });

  test('one long task >= 100 ms, and its top frame names the app function', () => {
    assert.equal(result.longTasks.length, 1);
    const [task] = result.longTasks;
    assert.equal(task.ms, 152);
    assert.equal(task.startOffsetMs, 11);
    assert.ok(task.frames.length <= 3, 'at most three stack keys per long task');
    // Stack keys are outermost-to-innermost; the normalizer keeps the tail from the last
    // project boundary, and "+1" is the reference's 1-based line number.
    assert.match(task.frames[0][0], /^busyLoop@.*lib\/hot-path\.js:10 > formatRow@.*lib\/hot-path\.js:42$/);
    assert.equal(task.frames[0][1], 130); // samples 4+5 are inside formatRow
    assert.match(task.frames[1][0], /^busyLoop@.*lib\/hot-path\.js:10$/);
    assert.equal(task.frames[1][1], 15); // sample 6 is in busyLoop itself
    assert.deepEqual(task.frames[2], ['', 7]); // (program) + (garbage collector) carry no app frame
  });

  test('top self and top inclusive app frames', () => {
    assert.match(result.topSelf[0][0], /^formatRow@.*lib\/hot-path\.js:42$/);
    assert.equal(result.topSelf[0][1], 130);
    assert.match(result.topSelf[1][0], /^busyLoop@.*lib\/hot-path\.js:10$/);
    assert.equal(result.topSelf[1][1], 24); // 15 + 9
    assert.match(result.topInclusive[0][0], /^busyLoop@/);
    assert.equal(result.topInclusive[0][1], 154); // 60 + 70 + 15 + 9
    assert.match(result.topInclusive[1][0], /^formatRow@/);
    assert.equal(result.topInclusive[1][1], 130);
  });

  test('minMs selects which runs become long tasks', () => {
    assert.equal(analyzeCpuProfile(profile, { minMs: 20 }).longTasks.length, 2);
    assert.equal(analyzeCpuProfile(profile).longTasks.length, 1); // default 50
    assert.equal(analyzeCpuProfile(profile, { minMs: 1000 }).longTasks.length, 0);
  });

  test('an empty/odd profile degrades to zeros instead of throwing', () => {
    const empty = analyzeCpuProfile({});
    assert.equal(empty.durationMs, 0);
    assert.equal(empty.busyMs, 0);
    assert.deepEqual(empty.topSelf, []);
    assert.deepEqual(empty.longTasks, []);
    assert.deepEqual(empty.histogram, { 16: 0, 50: 0, 100: 0, 200: 0, 500: 0, 1000: 0 });
  });
});

describe('cpuprofile-long-tasks.formatReport', () => {
  test('the long-task header calls each value an upper bound across macrotasks', () => {
    const text = formatReport(result, { minMs: 50 });
    assert.match(text, /upper bound/);
    assert.match(text, /may span several macrotasks/);
    assert.match(text, /task histogram 16\+:2 50\+:1 100\+:1 200\+:0 500\+:0 1000\+:0/);
  });

  test('the summary line carries duration, busy % and gc', () => {
    const text = formatReport(result, { minMs: 50 });
    assert.match(text, /^duration 189 ms, busy 159 ms \(84\.1%\), gc 5 ms$/m);
    assert.match(text, /^--- long tasks >= 50 ms: 1 \(sum 152 ms\); by duration$/m);
    assert.ok(text.endsWith('\n'), 'the report is newline-terminated');
  });
});
