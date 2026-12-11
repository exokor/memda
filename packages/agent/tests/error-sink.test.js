'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const errorSinkModule = require('../lib/error-sink');

test('Memda facade delegates deduplication and writes bounded recovery records', () => {
  const labels = [];
  const recovery = [];
  const counts = new Map();
  const reporter = {
    report(label, error) {
      labels.push({ label, error });
      const count = (counts.get(label) || 0) + 1;
      counts.set(label, count);
      return {
        shouldLog: count === 1 || count % 100 === 0,
        full: count === 1,
        count,
        fingerprint: `fp-${label}`,
      };
    },
  };
  const sink = errorSinkModule.createErrorSink({
    reporter,
    recoveryLogger: { error(...args) { recovery.push(args); } },
  });
  const error = Object.assign(new Error('database failed'), { code: 'SQLITE_BUSY' });

  for (let index = 0; index < 1000; index += 1) sink.report('brain', 'write', error);

  assert.equal(labels.length, 1000);
  assert.equal(labels[0].label, 'brain:write');
  assert.equal(recovery.length, 11);
  assert.equal(recovery[0][0], 'brain');
  assert.equal(recovery[0][1], 'write');
  assert.deepEqual(recovery[0][2], {
    code: 'SQLITE_BUSY',
    message: 'database failed',
    fingerprint: 'fp-brain:write',
    count: 1,
    details: {
      code: 'SQLITE_BUSY',
      message: 'database failed',
      fingerprint: 'fp-brain:write',
      count: 1,
    },
  });
  assert.equal(sink.snapshot().total, 1000);
  assert.equal(sink.snapshot().unique, 1);
  assert.equal(sink.snapshot().top[0].count, 1000);
});

test('Memda facade never throws when reporter and recovery logger fail', () => {
  const sink = errorSinkModule.createErrorSink({
    reporter: { report() { throw new Error('reporter failed'); } },
    recoveryLogger: { error() { throw new Error('logger failed'); } },
    fallbackConsole: { error() {} },
    fallbackStderr: { write() {} },
  });
  const hostile = {};
  Object.defineProperties(hostile, {
    code: { get() { throw new Error('code getter'); } },
    message: { get() { throw new Error('message getter'); } },
    [Symbol.toPrimitive]: { value() { throw new Error('coercion failed'); } },
  });

  assert.doesNotThrow(() => sink.report(hostile, hostile, hostile, hostile));
  assert.doesNotThrow(() => sink.expected(hostile, hostile));
  assert.equal(sink.probe('health', 'fallback', () => { throw hostile; }), 'fallback');
  assert.doesNotThrow(() => sink.tail('runtime', 'promise')(hostile));
  assert.doesNotThrow(() => sink.snapshot());
  assert.equal(sink.snapshot().total, 4);
});

test('Memda facade falls back from the recovery logger to console and stderr', () => {
  const consoleLines = [];
  const stderrLines = [];
  const sink = errorSinkModule.createErrorSink({
    reporter: {
      report() {
        return { shouldLog: true, count: 1, fingerprint: 'fp-fallback' };
      },
    },
    recoveryLogger: { error() { throw new Error('recovery logger failed'); } },
    fallbackConsole: { error(line) { consoleLines.push(line); } },
    fallbackStderr: { write(line) { stderrLines.push(line); } },
  });

  assert.doesNotThrow(() => sink.report(
    'event-loop-monitor',
    'stall-incident-record',
    Object.assign(new Error('disk unavailable'), { code: 'ENOSPC' }),
  ));
  assert.equal(consoleLines.length, 1);
  assert.match(consoleLines[0], /event-loop-monitor:stall-incident-record/);
  assert.match(consoleLines[0], /ENOSPC/);
  assert.equal(stderrLines.length, 0);

  const stderrSink = errorSinkModule.createErrorSink({
    reporter: {
      report() {
        return { shouldLog: true, count: 1, fingerprint: 'fp-stderr' };
      },
    },
    recoveryLogger: { error() { throw new Error('recovery logger failed'); } },
    fallbackConsole: { error() { throw new Error('console failed'); } },
    fallbackStderr: { write(line) { stderrLines.push(line); } },
  });
  assert.doesNotThrow(() => stderrSink.report('event-loop-monitor', 'stall', new Error('failed')));
  assert.equal(stderrLines.length, 1);
  assert.match(stderrLines[0], /event-loop-monitor:stall/);
});

test('Memda facade falls back to the recovery logger when the incident reporter fails', () => {
  const recovery = [];
  const sink = errorSinkModule.createErrorSink({
    reporter: { report() { throw new Error('incident log unavailable'); } },
    recoveryLogger: { error(...args) { recovery.push(args); } },
  });

  const result = sink.report(
    'event-loop-monitor',
    'stall-incident-record',
    Object.assign(new Error('incident log unavailable'), { code: 'INCIDENT_LOG_DOWN' }),
  );

  assert.equal(result.shouldLog, true);
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0][0], 'event-loop-monitor');
  assert.equal(recovery[0][1], 'stall-incident-record');
  assert.equal(recovery[0][2].code, 'INCIDENT_LOG_DOWN');
});

test('Memda kill switch silences incident and recovery logs while local counters continue', () => {
  const previous = process.env.MEMDA_ERROR_SINK;
  let reporterCalls = 0;
  let loggerCalls = 0;
  const sink = errorSinkModule.createErrorSink({
    reporter: {
      report() {
        reporterCalls += 1;
        return { shouldLog: true, count: reporterCalls, fingerprint: 'fp' };
      },
    },
    recoveryLogger: { error() { loggerCalls += 1; } },
  });
  try {
    process.env.MEMDA_ERROR_SINK = '0';
    sink.report('brain', 'read', new Error('disabled'));
    assert.equal(reporterCalls, 0);
    assert.equal(loggerCalls, 0);
    assert.equal(sink.snapshot().total, 1);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_ERROR_SINK;
    else process.env.MEMDA_ERROR_SINK = previous;
  }
});

test('Memda facade bounds local snapshot metadata and folds evictions into overflow', () => {
  const sink = errorSinkModule.createErrorSink({
    maxFingerprints: 2,
    reporter: {
      report(label) {
        return { shouldLog: false, count: 1, fingerprint: `fp-${label}` };
      },
    },
    recoveryLogger: { error() {} },
  });

  sink.report('a', 'event', Object.assign(new Error('a'), { code: 'A' }));
  sink.report('b', 'event', Object.assign(new Error('b'), { code: 'B' }));
  sink.report('a', 'event', Object.assign(new Error('a'), { code: 'A' }));
  sink.report('c', 'event', Object.assign(new Error('c'), { code: 'C' }));

  const snapshot = sink.snapshot();
  assert.equal(snapshot.total, 4);
  assert.equal(snapshot.unique, 2);
  assert.equal(snapshot.top.reduce((sum, row) => sum + row.count, 0), 4);
  assert.equal(snapshot.top.find(row => row.component === 'overflow').count, 2);
});

test('Memda module exports the default facade and health exposes its snapshot', () => {
  for (const name of ['report', 'expected', 'probe', 'tail', 'snapshot']) {
    assert.equal(typeof errorSinkModule[name], 'function');
  }
  const api = fs.readFileSync(path.join(__dirname, '..', 'api-memda.js'), 'utf8');
  assert.match(api, /require\(['"]\.\/lib\/error-sink['"]\)/);
  assert.match(api, /error_sink:\s*errorSinkSnapshot/);
});
