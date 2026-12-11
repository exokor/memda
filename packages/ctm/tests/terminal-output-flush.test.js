'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readServerWithSessionCreate } = require('./helpers/session-create-source');
const {
  CODEX_BULK_INPUT_REDRAW_COALESCE_MS,
  OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES,
  OUTPUT_FLUSH_MAX_BYTES,
  bulkOutputFastPathDecision,
  createBoundedFlushScheduler,
  createCompletedSyncFrameCoalescer,
  headlessFeedFlushDelay,
  flushByteCapEnabled,
  planCappedOutputAppend,
  terminalOutputFlushDelay,
} = require('../lib/terminal-output-flush');

test('headless mirror feed bounds background batching and releases input-correlated output immediately', () => {
  const frame = '\x1b[?2026h\x1b[2J\x1b[Hscreen\x1b[?2026l';
  assert.equal(headlessFeedFlushDelay(frame, { recentInput: false }), 8);
  assert.equal(headlessFeedFlushDelay(frame, { recentInput: true }), 1);
  assert.equal(headlessFeedFlushDelay('plain output', { recentInput: false }), 8);
});
const { createOutputGapWatchdog } = require('../lib/output-gap-watchdog');

test('The capped flush scheduler preserves order and runs at most two batches per turn', () => {
  const turns = [];
  const scheduled = [];
  const scheduler = createBoundedFlushScheduler({
    flush(batch) {
      if (!turns.length) turns.push([]);
      turns[turns.length - 1].push(batch);
    },
    schedule(task) {
      scheduled.push(task);
    },
  });

  scheduler.enqueue(['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(turns, [], 'capped batches must not synchronously monopolize PTY onData');
  assert.equal(scheduled.length, 1);
  while (scheduled.length) {
    turns.push([]);
    scheduled.shift()();
  }

  assert.deepEqual(turns.filter(turn => turn.length), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.deepEqual(turns.flat(), ['a', 'b', 'c', 'd', 'e']);
});

test('The capped flush scheduler appends arrivals behind already queued batches', () => {
  const flushed = [];
  const scheduled = [];
  const scheduler = createBoundedFlushScheduler({
    flush: batch => flushed.push(batch),
    schedule: task => scheduled.push(task),
  });
  scheduler.enqueue(['a', 'b', 'c']);
  scheduler.enqueue(['d', 'e']);
  assert.equal(scheduled.length, 1);
  while (scheduled.length) scheduled.shift()();
  assert.deepEqual(flushed, ['a', 'b', 'c', 'd', 'e']);
});

test('The bulk fast path is reachable at 64KB and preserves Codex redraw verdicts', () => {
  const plain = bulkOutputFastPathDecision({
    batchBytes: 65 * 1024,
    agentType: 'shell',
    controlMarkers: {},
    codexRedraw: false,
  });
  assert.deepEqual(plain, { fast: true, codexRedraw: false });

  const redraw = bulkOutputFastPathDecision({
    batchBytes: 65 * 1024,
    agentType: 'codex',
    controlMarkers: { syncOn: true, syncOff: true, erase2J: true },
    codexRedraw: true,
  });
  assert.deepEqual(redraw, { fast: true, codexRedraw: true });

  const interactiveButUnknown = bulkOutputFastPathDecision({
    batchBytes: 65 * 1024,
    agentType: 'codex',
    controlMarkers: { syncOn: true, syncOff: true },
    codexRedraw: false,
  });
  assert.deepEqual(interactiveButUnknown, { fast: false, codexRedraw: false });
});

test('The completed-frame coalescer releases first two frames and latest storm frame', () => {
  let now = 1000;
  const coalescer = createCompletedSyncFrameCoalescer({ now: () => now });
  const frame = label => `\x1b[?2026h\x1b[2J\x1b[H${label}\x1b[?2026l`;

  assert.deepEqual(coalescer.offer(frame('one'), 'codex'), { action: 'pass', batch: frame('one') });
  now += 20;
  assert.deepEqual(coalescer.offer(frame('two'), 'codex'), { action: 'pass', batch: frame('two') });
  now += 20;
  assert.deepEqual(coalescer.offer(frame('three'), 'codex'), { action: 'hold', batch: '' });
  now += 10;
  assert.deepEqual(coalescer.offer(frame('four'), 'codex'), { action: 'hold', batch: '' });
  assert.equal(coalescer.takePending(), frame('four'));
  assert.equal(coalescer.takePending(), '');
});

test('The completed-frame coalescer never drops partial or non-redraw output', () => {
  const coalescer = createCompletedSyncFrameCoalescer();
  assert.deepEqual(coalescer.offer('\x1b[?2026hpartial', 'codex'), {
    action: 'pass', batch: '\x1b[?2026hpartial',
  });
  assert.deepEqual(coalescer.offer('plain output', 'codex'), {
    action: 'pass', batch: 'plain output',
  });
  assert.deepEqual(coalescer.offer('\x1b[?2026h\x1b[2Jx\x1b[?2026l', 'claude'), {
    action: 'pass', batch: '\x1b[?2026h\x1b[2Jx\x1b[?2026l',
  });
});

test('output-gap watchdog reports PTY bytes with no delivered frame after one second', () => {
  let now = 1000;
  let scheduled = null;
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: () => now,
    schedule(fn, delay) { scheduled = { fn, delay }; return 1; },
    clear() { scheduled = null; },
    report(event) { reports.push(event); },
    thresholdMs: 1000,
  });

  watchdog.notePtyOutput(1000, 128);
  assert.equal(scheduled.delay, 1000);
  now = 2001;
  scheduled.fn();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].gapMs, 1001);
  assert.equal(reports[0].bytes, 128);
});

test('output-gap watchdog cancels when a frame is delivered', () => {
  let scheduled = null;
  const reports = [];
  const watchdog = createOutputGapWatchdog({
    now: () => 1000,
    schedule(fn, delay) { scheduled = { fn, delay }; return 1; },
    clear() { scheduled = null; },
    report(event) { reports.push(event); },
  });

  watchdog.notePtyOutput(1000, 64);
  watchdog.noteFrameDelivered(1050);
  assert.equal(scheduled, null);
  assert.deepEqual(reports, []);
});

test('terminalOutputFlushDelay keeps plain keystroke echoes near-instant', () => {
  const now = 1000;
  assert.equal(terminalOutputFlushDelay('a', { _lastInputTs: now - 5 }, now), 1);
  assert.equal(terminalOutputFlushDelay('hello', { _lastInputTs: now - 5 }, now), 1);
});

test('terminalOutputFlushDelay coalesces recent ANSI redraws instead of flushing every packet', () => {
  const now = 1000;
  const redraw = '\x1b[?2026h\r\x1b[2K› hello\x1b[?2026l';
  assert.equal(terminalOutputFlushDelay(redraw, { _lastInputTs: now - 5 }, now), 8);
});

test('terminalOutputFlushDelay keeps small Codex semantic composer redraws immediate', () => {
  const now = 1000;
  const redraw = '\x1b[?2026h\r\x1b[2K› refactor the parser module [Image #1] inspect this\x1b[?2026l';
  assert.equal(terminalOutputFlushDelay(redraw, { cmd: '/opt/homebrew/bin/codex', _lastInputTs: now - 5 }, now), 1);
});

test('terminalOutputFlushDelay batches ordinary and bulk output at stable tiers', () => {
  const now = 1000;
  assert.equal(terminalOutputFlushDelay('short line', {}, now), 8);
  assert.equal(terminalOutputFlushDelay('x'.repeat(256), {}, now), 32);
  assert.equal(terminalOutputFlushDelay('x'.repeat(512), { _lastInputTs: now - 5 }, now), 32);
});

test('terminalOutputFlushDelay holds Codex bulk paste redraws briefly for server-side coalescing', () => {
  const now = 1000;
  const redraw = '\x1b[?2026h\x1b[2J\x1b[3J\x1b[H› refactor the parser module: pasted text\x1b[?2026l';
  assert.equal(
    terminalOutputFlushDelay(redraw, { _lastInputTs: now - 5, _codexComposerBulkInputUntil: now + 275 }, now),
    275
  );
  assert.equal(
    terminalOutputFlushDelay(redraw, { _lastInputTs: now - 5, _codexComposerBulkInputUntil: now + 1000 }, now),
    CODEX_BULK_INPUT_REDRAW_COALESCE_MS
  );
});

test('A flush is planned before an append would cross the UTF-8 byte cap', () => {
  const current = 'a'.repeat(OUTPUT_FLUSH_MAX_BYTES - 3);
  const plan = planCappedOutputAppend(current, '🙂z', OUTPUT_FLUSH_MAX_BYTES);
  assert.deepEqual(plan.flushes, [current]);
  assert.equal(plan.pending, '🙂z');
  assert.equal(plan.pendingBytes, 5);
  assert.ok(plan.flushes.every(value => Buffer.byteLength(value) <= OUTPUT_FLUSH_MAX_BYTES));
});

test('An oversized UTF-8 chunk is split safely and keeps byte order under both caps', () => {
  const input = '🙂'.repeat(70_000) + 'tail';
  for (const cap of [OUTPUT_FLUSH_MAX_BYTES, OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES]) {
    const plan = planCappedOutputAppend('', input, cap);
    const ordered = [...plan.flushes, plan.pending].join('');
    assert.equal(ordered, input);
    assert.ok(plan.flushes.length > 0);
    for (const chunk of [...plan.flushes, plan.pending]) {
      assert.ok(Buffer.byteLength(chunk) <= cap, `${Buffer.byteLength(chunk)} exceeded ${cap}`);
      assert.doesNotMatch(chunk, /\uFFFD/, 'a UTF-8 character was split');
    }
  }
});

test('A cap-boundary append flushes synchronously at the exact 128KB and 256KB boundaries', () => {
  for (const cap of [OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES, OUTPUT_FLUSH_MAX_BYTES]) {
    const ascii = planCappedOutputAppend('a'.repeat(cap - 1), 'b', cap, cap - 1);
    assert.deepEqual(ascii.flushes, ['a'.repeat(cap - 1) + 'b']);
    assert.equal(ascii.pending, '');
    assert.equal(ascii.pendingBytes, 0);

    const multibyte = planCappedOutputAppend('a'.repeat(cap - 4), '🙂', cap, cap - 4);
    assert.deepEqual(multibyte.flushes, ['a'.repeat(cap - 4) + '🙂']);
    assert.equal(multibyte.pending, '');
    assert.equal(multibyte.pendingBytes, 0);
  }
});

test('A cap shrink drains oversized pending bytes without reordering UTF-8', () => {
  const pending = `${'a'.repeat(OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES + 3)}🙂`;
  const incoming = `界${'z'.repeat(17)}`;
  const plan = planCappedOutputAppend(
    pending,
    incoming,
    OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES,
    Buffer.byteLength(pending, 'utf8'),
  );

  assert.equal([...plan.flushes, plan.pending].join(''), pending + incoming);
  assert.ok(plan.flushes.length >= 1);
  for (const chunk of [...plan.flushes, plan.pending]) {
    assert.ok(Buffer.byteLength(chunk, 'utf8') < OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES
      || plan.flushes.includes(chunk));
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES);
    assert.doesNotMatch(chunk, /\uFFFD/);
  }
  assert.ok(plan.pendingBytes < OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES);
});

test('CTM_FLUSH_BYTE_CAP defaults on and flag zero selects the legacy append path', () => {
  assert.equal(flushByteCapEnabled({}), true);
  assert.equal(flushByteCapEnabled({ CTM_FLUSH_BYTE_CAP: '1' }), true);
  assert.equal(flushByteCapEnabled({ CTM_FLUSH_BYTE_CAP: '0' }), false);

  const source = readServerWithSessionCreate(path.join(__dirname, '..'));
  assert.match(source, /CTM_FLUSH_BYTE_CAP/);
  assert.match(source, /if \(!runtime\.CTM_FLUSH_BYTE_CAP\)[\s\S]{0,240}runtime\.outputBuf \+= cleanData/);
});
