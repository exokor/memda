'use strict';

// Unit coverage for
// the tiny client apply-span helper (public/js/apply-span.js). Later work cites this
// helper's beacons as its before/after evidence, so its threshold gating, rate limiting,
// and kill-switch behavior are pinned down here.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'js', 'apply-span.js');

function freshModule() {
  delete require.cache[require.resolve(MODULE_PATH)];
  // The module reads globalThis.CTM_APPLY_SPAN at call time (not require time), so no
  // special reset is needed for the guard flag itself.
  return require(MODULE_PATH);
}

test('below both thresholds: no report, fn still runs and its result is returned', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  let ran = false;
  const result = CTMApplySpan.measure('small-fast', 100, () => {
    ran = true;
    return 'ok';
  });
  assert.equal(ran, true, 'the wrapped fn must always run');
  assert.equal(result, 'ok', 'measure must return whatever fn returns');
  assert.equal(reports.length, 0, 'a fast, small-bytes span must not report');
});

test('bytes threshold alone triggers a report even when fn is fast', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  CTMApplySpan.measure('big-payload', 300000, () => 'x');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].source, 'big-payload');
  assert.equal(reports[0].bytes, 300000);
  assert.ok(reports[0].ms >= 0);
});

test('ms threshold alone triggers a report even when bytes are tiny', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  // The helper's only clock read is faked (public/js/apply-span.js:38-42), so the
  // reported span is exact and no verdict here reads the host's wall clock. A real sleep
  // used to stand in for the elapsed span.
  const realNow = performance.now.bind(performance);
  let fakeMs = 0;
  performance.now = () => fakeMs;
  try {
    const span = CTMApplySpan.span('slow-tiny', 10);
    fakeMs = 60;
    span.end();
  } finally {
    performance.now = realNow;
  }
  assert.equal(reports.length, 1);
  assert.equal(reports[0].source, 'slow-tiny');
  assert.equal(reports[0].ms, 60, 'the faked clock advance is reported verbatim');
});

test('rate limit: at most one beacon per source within the window', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  CTMApplySpan.measure('hot-source', 300000, () => {});
  CTMApplySpan.measure('hot-source', 300000, () => {});
  CTMApplySpan.measure('hot-source', 300000, () => {});
  assert.equal(reports.length, 1, 'repeated big spans on the same source within 5s must coalesce to one beacon');
  // A different source is never rate-limited by another source's window.
  CTMApplySpan.measure('other-source', 300000, () => {});
  assert.equal(reports.length, 2);
});

test('guard flag off: fn still runs, but never reports', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  globalThis.CTM_APPLY_SPAN = false;
  let ran = false;
  const result = CTMApplySpan.measure('flagged-off', 999999, () => {
    ran = true;
    return 42;
  });
  delete globalThis.CTM_APPLY_SPAN;
  assert.equal(ran, true, 'the wrapped fn must still run when the flag is off');
  assert.equal(result, 42);
  assert.equal(reports.length, 0, 'no beacon must be sent when CTM_APPLY_SPAN === false');
});

test('span().end() reports exactly once even if called twice', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  const span = CTMApplySpan.span('double-end', 300000);
  span.end();
  span.end();
  assert.equal(reports.length, 1);
});

test('source is truncated to 40 chars before being handed to the reporter', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  const longSource = 'x'.repeat(80);
  CTMApplySpan.measure(longSource, 300000, () => {});
  assert.equal(reports[0].source.length, 40);
});

test('a reporter that throws never breaks the caller', () => {
  const CTMApplySpan = freshModule();
  CTMApplySpan.setReporter(() => { throw new Error('beacon transport down'); });
  assert.doesNotThrow(() => {
    const result = CTMApplySpan.measure('throwy-reporter', 300000, () => 'still-fine');
    assert.equal(result, 'still-fine');
  });
});

test('measure propagates a thrown error from fn after still reporting', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  assert.throws(() => {
    CTMApplySpan.measure('throwing-fn', 300000, () => { throw new Error('boom'); });
  }, /boom/);
  assert.equal(reports.length, 1, 'the span must still report via finally even when fn throws');
});

// Guard property (mutation guard): temporarily break the wrapper so it swallows fn's
// return value, and show that THIS TEST fails without the fix. See the report for the
// verbatim failing output; the assertion below is the permanent, passing version.
test('GUARD: measure must return whatever fn returns (regression pin)', () => {
  const CTMApplySpan = freshModule();
  CTMApplySpan.setReporter(() => {});
  const sentinel = { marker: 'apply-span-return-value-must-survive' };
  const result = CTMApplySpan.measure('return-value-guard', 1, () => sentinel);
  assert.strictEqual(result, sentinel, 'measure() must return fn()\'s exact return value, not undefined');
});

// The ws-json-parse span is the same `source` for every message type, so 256 KiB+ frames of any kind
// coalesced into one beacon per 5s and the message TYPE was unrecoverable. end()'s third
// argument overrides the reported source AND becomes its own rate-limit key.
test('end() source override names the message type and rate-limits per type', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));

  const frame = CTMApplySpan.span('ws-json-parse', 300000);
  frame.end(300000, 's1', 'ws-json-parse:frame');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].source, 'ws-json-parse:frame');
  assert.equal(reports[0].sessionId, 's1');
  assert.equal(reports[0].bytes, 300000);

  // A DIFFERENT message type is a different rate-limit key: it still reports within the window.
  const sessions = CTMApplySpan.span('ws-json-parse', 300000);
  sessions.end(300000, 's1', 'ws-json-parse:sessions');
  assert.equal(reports.length, 2, 'a different message type must not be swallowed by the first key');
  assert.equal(reports[1].source, 'ws-json-parse:sessions');

  // The SAME message type inside the window is rate-limited.
  const frameAgain = CTMApplySpan.span('ws-json-parse', 300000);
  frameAgain.end(300000, 's1', 'ws-json-parse:frame');
  assert.equal(reports.length, 2, 'a repeat of the same type within 5s is coalesced');
});

test('a missing or non-string source override falls back to the span\'s own source', () => {
  const CTMApplySpan = freshModule();
  const reports = [];
  CTMApplySpan.setReporter((info) => reports.push(info));
  CTMApplySpan.span('fallback-source', 300000).end(300000, 's1');
  CTMApplySpan.span('fallback-source-2', 300000).end(300000, 's1', '');
  CTMApplySpan.span('fallback-source-3', 300000).end(300000, 's1', 42);
  assert.deepEqual(reports.map((r) => r.source), ['fallback-source', 'fallback-source-2', 'fallback-source-3']);
});
