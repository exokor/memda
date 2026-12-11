'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  ProcessErrorReporter, normalizeFrame, messageShape, crashTelemetryFields,
} = require('../lib/process-error-reporter');

test('emits one full process error and bounded rollups while preserving exact counts', () => {
  const events = [];
  const incidentLog = {
    recordDeduplicated(event, options) { events.push({ event, options }); },
  };
  const reporter = new ProcessErrorReporter({ incidentLog, rollupEvery: 100 });
  const error = new Error('request failed for jane@example.com?token=private Authorization: Bearer private-bearer-value sk-proj-abcdefghijklmnopqrstuvwxyz');
  error.code = 'MEMDA_FOREGROUND_CONTRACT';
  error.kind = 'sync_io';
  error.operation = 'fs.realpathSync';

  const reports = [];
  for (let index = 0; index < 10000; index += 1) {
    reports.push(reporter.report('UNHANDLED REJECTION', error));
  }

  assert.equal(reporter.snapshot().total, 10000);
  assert.equal(events.length, 10000, 'incident log retains the exact aggregate count');
  assert.equal(reports.filter((report) => report.shouldLog).length, 101);
  assert.equal(reports[0].full, true);
  assert.equal(reports[99].full, false);
  assert.equal(reports[99].count, 100);
  const privatePattern = /jane@example\.com|token=private|private-bearer-value|sk-proj-abcdefghijklmnopqrstuvwxyz/;
  assert.doesNotMatch(JSON.stringify(events), privatePattern);
  assert.doesNotMatch(reports.map((report) => report.text).join('\n'), privatePattern);
});

test('bounds unique process fingerprints and carries evicted counts into overflow', () => {
  const incidentLog = { recordDeduplicated() {} };
  const reporter = new ProcessErrorReporter({ incidentLog, maxFingerprints: 2 });

  for (const code of ['A', 'B', 'C', 'D']) {
    const error = new Error(code);
    error.code = code;
    reporter.report('UNHANDLED REJECTION', error);
  }

  const snapshot = reporter.snapshot();
  assert.equal(snapshot.total, 4);
  assert.equal(snapshot.unique, 2);
  assert.equal(snapshot.counts.reduce((sum, entry) => sum + entry.count, 0), 4);
  assert.deepEqual(snapshot.counts.find((entry) => entry.fingerprint === 'overflow'), {
    fingerprint: 'overflow',
    count: 3,
  });
});

// Crash
// telemetry carries normalized fields only — name, top_frame/frame2 (basename:function:line),
// msg_shape (literals -> placeholders), role, thread, uptime_s.
const FRAME_CHARSET = /^[A-Za-z0-9_.$<>-]+:[A-Za-z0-9_.$<>-]+:\d+$/;

// A representative TypeError stack with a Linux home path (the shape reported rows carry).
function observedTypeError() {
  const err = new TypeError("Cannot read properties of null (reading 'destroy')");
  err.stack = [
    "TypeError: Cannot read properties of null (reading 'destroy')",
    '    at signal.addEventListener.once (/home/someone/app/src/llm/ca-trust-fetch.js:226:52)',
    '    at [nodejs.internal.kHybridDispatch] (node:internal/event_target:845:20)',
    '    at AbortSignal.dispatchEvent (node:internal/event_target:778:26)',
    '    at runAbort (node:internal/abort_controller:488:10)',
    '    at abortController (/home/someone/app/src/llm/client/parts/01-functions.js:77:9)',
  ].join('\n');
  return err;
}

test('normalizeFrame: basename:function:line, skipping node: internals and node_modules', () => {
  assert.equal(normalizeFrame('    at onAbort (/home/u/app/llm/ca-trust-fetch.js:226:52)'), 'ca-trust-fetch.js:onAbort:226');
  assert.equal(normalizeFrame('    at onAbort (C:\\Users\\u\\app\\llm\\ca-trust-fetch.js:226:52)'), 'ca-trust-fetch.js:onAbort:226');
  assert.equal(normalizeFrame('    at /Users/u/a/b.js:1:2'), 'b.js:<anonymous>:1');
  assert.equal(normalizeFrame('    at async Foo.bar (file:///home/u/a/c.mjs:10:2)'), 'c.mjs:Foo.bar:10');
  assert.equal(normalizeFrame('    at Object.<anonymous> (/a/b c/d.js:3:4)'), 'd.js:Object.<anonymous>:3');
  assert.equal(normalizeFrame('    at runAbort (node:internal/abort_controller:488:10)'), null);
  assert.equal(normalizeFrame('    at x (/app/node_modules/openai/client.js:1:1)'), null);
  assert.equal(normalizeFrame('    at new Promise (<anonymous>)'), null);
  assert.equal(normalizeFrame('TypeError: boom'), null);
  assert.match(normalizeFrame('    at we!rd`name (/a/x.js:9:1)'), FRAME_CHARSET, 'out-of-charset characters are replaced');
});

test('messageShape: literals become placeholders, at most 80 chars', () => {
  assert.equal(messageShape("Cannot read properties of null (reading 'destroy')"), 'Cannot read properties of null (reading <s>)');
  assert.equal(
    messageShape('ENOENT: open /home/example-bob/x/y.json id 11111111-2222-3333-4444-555555555555 hash deadbeef1234 after 1500ms'),
    'ENOENT: open <path> id <id> hash <id> after <n>ms',
  );
  assert.equal(messageShape('read 42 rows from C:\\Users\\example-bob\\a.db'), 'read <n> rows from <path>');
  assert.equal(messageShape('connect ECONNREFUSED 127.0.0.1:11434 http://localhost:11434/api/tags'), 'connect ECONNREFUSED <n>:<n> <url>');
  assert.ok(messageShape('x'.repeat(500)).length <= 80);
  assert.doesNotMatch(messageShape('mail jane@example.com sk-proj-abcdefghijklmnopqrstuvwxyz'), /jane@example\.com|sk-proj-abcdef/);
});

test('an uncaught TypeError row carries name, top_frame, frame2 and msg_shape, with no path', () => {
  const reporter = new ProcessErrorReporter({ incidentLog: { recordDeduplicated() {} } });
  const report = reporter.report('UNCAUGHT EXCEPTION', observedTypeError());
  const row = { type: 'uncaught', fingerprint: report.fingerprint, count: report.count, ...crashTelemetryFields(report, { role: 'memda-daemon' }) };
  assert.equal(row.name, 'TypeError');
  assert.equal(row.top_frame, 'ca-trust-fetch.js:signal.addEventListener.once:226');
  assert.equal(row.frame2, '01-functions.js:abortController:77', 'node: internal frames are skipped');
  assert.equal(row.msg_shape, 'Cannot read properties of null (reading <s>)');
  assert.equal(row.role, 'memda-daemon');
  assert.equal(row.thread, 'main');
  assert.ok(Number.isInteger(row.uptime_s) && row.uptime_s >= 0);
  assert.doesNotMatch(JSON.stringify(row), /\//, 'no path separator anywhere in the row');
});

test('top_frame is part of the fingerprint signature', () => {
  const reporter = new ProcessErrorReporter({ incidentLog: { recordDeduplicated() {} } });
  const a = observedTypeError();
  const b = observedTypeError();
  b.stack = b.stack.replace('ca-trust-fetch.js:226:52', 'other-module.js:10:1');
  assert.notEqual(reporter.report('UNCAUGHT EXCEPTION', a).fingerprint, reporter.report('UNCAUGHT EXCEPTION', b).fingerprint);
  assert.equal(reporter.report('UNCAUGHT EXCEPTION', observedTypeError()).count, 2, 'the same top frame groups together');
});

test('a non-Error rejection reason still yields bounded fields', () => {
  const reporter = new ProcessErrorReporter({ incidentLog: { recordDeduplicated() {} } });
  const fields = crashTelemetryFields(reporter.report('UNHANDLED REJECTION', 'failed at /home/u/x.js 3 times'), {});
  assert.equal(fields.name, 'string');
  assert.equal(fields.top_frame, null);
  assert.equal(fields.msg_shape, 'failed at <path> <n> times');
  assert.equal(fields.role, 'unknown');
});
