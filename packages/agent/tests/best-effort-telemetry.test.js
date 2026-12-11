'use strict';
// Red-first guard for lib/best-effort-telemetry.js — the ONE place the
// "telemetry is best-effort" rationale lives. A failure is never swallowed
// silently: it is counted per label and warned ONCE per label per process.
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  bestEffortTelemetry,
  getBestEffortTelemetryFailures,
} = require('../lib/best-effort-telemetry');

describe('bestEffortTelemetry', () => {
  let warnings;
  const originalWarn = console.warn;
  beforeEach(() => {
    warnings = [];
    console.warn = (...args) => { warnings.push(args.join(' ')); };
  });
  afterEach(() => { console.warn = originalWarn; });

  test('sync success returns fn() value, counts nothing, warns nothing', () => {
    const value = bestEffortTelemetry('test.sync.ok', () => 42);
    assert.equal(value, 42);
    assert.equal(getBestEffortTelemetryFailures()['test.sync.ok'], undefined);
    assert.deepEqual(warnings, []);
  });

  test('sync throw is reported: counter increments, warn once per label, returns undefined', () => {
    const boom = () => { throw new Error('boom-sync'); };
    assert.equal(bestEffortTelemetry('test.sync.fail', boom), undefined);
    assert.equal(bestEffortTelemetry('test.sync.fail', boom), undefined);
    assert.equal(bestEffortTelemetry('test.sync.fail', boom), undefined);
    assert.equal(getBestEffortTelemetryFailures()['test.sync.fail'], 3);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[telemetry\] test\.sync\.fail failed: boom-sync$/);
  });

  test('async rejection is reported and resolves to undefined (never rejects)', async () => {
    const reject = () => Promise.reject(new Error('boom-async'));
    const first = bestEffortTelemetry('test.async.fail', reject);
    assert.equal(typeof first.then, 'function');
    assert.equal(await first, undefined);
    assert.equal(await bestEffortTelemetry('test.async.fail', reject), undefined);
    assert.equal(getBestEffortTelemetryFailures()['test.async.fail'], 2);
    assert.equal(warnings.filter((w) => w.includes('test.async.fail')).length, 1);
    assert.match(warnings.find((w) => w.includes('test.async.fail')), /boom-async/);
  });

  test('async success resolves to the fn value', async () => {
    assert.equal(await bestEffortTelemetry('test.async.ok', async () => 'done'), 'done');
    assert.equal(getBestEffortTelemetryFailures()['test.async.ok'], undefined);
  });

  test('non-Error throwables are stringified in the warning', () => {
    bestEffortTelemetry('test.string.fail', () => { throw 'raw-string'; }); // eslint-disable-line no-throw-literal
    assert.equal(getBestEffortTelemetryFailures()['test.string.fail'], 1);
    assert.match(warnings.at(-1), /test\.string\.fail failed: raw-string/);
  });

  test('labels are independent and the snapshot is a plain copy', () => {
    bestEffortTelemetry('test.iso.a', () => { throw new Error('a'); });
    bestEffortTelemetry('test.iso.b', () => { throw new Error('b'); });
    const snap = getBestEffortTelemetryFailures();
    assert.equal(snap['test.iso.a'], 1);
    assert.equal(snap['test.iso.b'], 1);
    snap['test.iso.a'] = 99;
    assert.equal(getBestEffortTelemetryFailures()['test.iso.a'], 1);
  });
});
