'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  MAINLOOP_DIAG_LOG_EVENTS,
  createMainloopDiagLogger,
} = require('../lib/kernel');

// Allowlist exact-membership pinned; dedupe verified under a 500-event storm. Clock is always
// injected — no sleeps, no process.env mutation at module scope (repo test rule).

function makeClock(startMs) {
  let now = startMs;
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
  };
}

test('MAINLOOP_DIAG_LOG_EVENTS pins its exact membership', () => {
  const expected = [
    'client-input-stall',
    'client-loaf-burst',
    'client-wake-first-tick',
    'eventloop-block-named',
    'eventloop-block-unattributed',
    'sync-io-span',
  ];
  assert.deepEqual([...MAINLOOP_DIAG_LOG_EVENTS].sort(), expected);
});

test('a >=2s named block emits one [mainloop-diag] line with event/op/ms', () => {
  const lines = [];
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    now: () => 1000,
  });

  maybeLog('eventloop-block-named', { op: 'fs-watcher:scan', ms: 2400, signal: 'main_sync_wait' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[mainloop-diag\] event=eventloop-block-named op=fs-watcher:scan /);
  assert.match(lines[0], /ms=2400/);
  assert.match(lines[0], /signal=main_sync_wait/);
});

test('an unattributed block uses op=(unknown) and the unattributed event', () => {
  const lines = [];
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    now: () => 1000,
  });

  maybeLog('eventloop-block-unattributed', { ms: 5700, signal: 'off-cpu' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[mainloop-diag\] event=eventloop-block-unattributed op=\(unknown\) /);
});

test('un-allowlisted events are silently ignored, even with the flag on', () => {
  const lines = [];
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    now: () => 1000,
  });

  maybeLog('some-unrelated-diagnostic', { anything: true });
  assert.equal(lines.length, 0);
});

test('flag=off (boolFlagFn returns false) silences all lines', () => {
  const lines = [];
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => false, // simulates CTM_MAINLOOP_DIAG_LOG=0
    now: () => 1000,
  });

  maybeLog('eventloop-block-named', { op: 'fs-watcher:scan', ms: 3000 });
  assert.equal(lines.length, 0);
});

test('bounded kv: scalar-only fields, whole tail truncated to 400 chars', () => {
  const lines = [];
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    now: () => 1000,
  });

  const longValue = 'x'.repeat(1000);
  maybeLog('sync-io-span', {
    op: 'sync-io:readdirSync',
    reason: longValue,
    nested: { shouldBeDropped: true },
    fn: () => {},
    ok: 1,
  });

  assert.equal(lines.length, 1);
  const [, kvTail] = lines[0].split('op=sync-io:readdirSync ');
  assert.ok(kvTail.length <= 400, `kv tail must be <= 400 chars, was ${kvTail.length}`);
  assert.doesNotMatch(lines[0], /nested=/);
  assert.doesNotMatch(lines[0], /fn=/);
});

test('meta-test: 500-event storm across mixed events/ops stays bounded per (event,op) per window', () => {
  const lines = [];
  const clock = makeClock(2_000_000);
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    windowMs: 600_000,
    now: clock.now,
  });

  const ops = ['fs-watcher:scan', 'session-jobs:startup-scan', '(unknown)'];
  const events = ['eventloop-block-named', 'eventloop-block-named', 'eventloop-block-unattributed'];

  for (let i = 0; i < 500; i += 1) {
    const op = ops[i % ops.length];
    const event = events[i % events.length];
    maybeLog(event, { op, ms: 2000 + i });
    clock.advance(50); // storm compressed well inside one 600s window
  }

  const perKeyCounts = new Map();
  for (const line of lines) {
    const eventMatch = line.match(/event=(\S+)/);
    const opMatch = line.match(/op=(\S+)/);
    const key = `${eventMatch[1]} ${opMatch[1]}`;
    perKeyCounts.set(key, (perKeyCounts.get(key) || 0) + 1);
  }

  for (const [key, count] of perKeyCounts) {
    assert.ok(count <= 2, `(event,op) ${key} produced ${count} lines in one window, expected <= 2`);
  }
});

test('flush() drains any open in-window summary', () => {
  const lines = [];
  const clock = makeClock(3_000_000);
  const { maybeLog, flush } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    windowMs: 600_000,
    now: clock.now,
  });

  maybeLog('eventloop-block-named', { op: 'fs-watcher:scan', ms: 2100 });
  maybeLog('eventloop-block-named', { op: 'fs-watcher:scan', ms: 2200 }); // repeat, in-window, counted only
  assert.equal(lines.length, 1);

  flush();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^\[mainloop-diag\] summary event=eventloop-block-named op=fs-watcher:scan count=2 windowMs=600000$/);

  flush();
  assert.equal(lines.length, 2, 'a second flush with nothing pending must not re-emit');
});


test('log-injection guard: control bytes in op and kv values collapse to spaces (single line out)', () => {
  const lines = [];
  const clock = makeClock(4_000_000);
  const { maybeLog } = createMainloopDiagLogger({
    logFn: (line) => lines.push(line),
    boolFlagFn: () => true,
    windowMs: 600_000,
    now: clock.now,
  });

  const hostileOp = 'evil\n[net-guard] forged=1\u001b[31m';
  maybeLog('eventloop-block-named', { op: hostileOp, ms: 2100, why: 'a\rb\u0000c' });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('\n'), 'no newline may survive into the log line');
  assert.ok(!lines[0].includes('\r'), 'no CR may survive');
  assert.ok(!lines[0].includes('\u001b'), 'no ESC may survive');
  assert.ok(!lines[0].includes('\u0000'), 'no NUL may survive');
  assert.match(lines[0], /^\[mainloop-diag\] event=eventloop-block-named op=evil \[net-guard\] forged=1 \[31m /);
});
