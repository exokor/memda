'use strict';

// Characterization: lib/kernel/diag-log.js must produce
// BYTE-IDENTICAL output to the five diag writers it replaced. tests/fixtures/diag-log-golden.json
// holds the bytes/tuples the ORIGINAL modules (lib/reconnect-diag-log.js, lib/mainloop-diag-log.js,
// lib/session-diagnostics.js, lib/session-diagnostic-coalescer.js, lib/session-diagnostics-batch.js
// -- the predecessors of that module) emitted for tests/fixtures/diag-log-scenarios.js; this test replays the same
// scenarios through the kernel module. The scenarios cross every rotation/flush boundary: dedupe
// window rollover + summary, maxKeys eviction, storm window, ring cap, coalescer window close and
// stale-window flush, batcher batchMax / maxBuffer overflow / degraded re-arm / exit flush.
//
// Regenerating the golden is a deliberate format change, never a "fix": if this test fails, the
// kernel writer changed a byte of a ctm.log line or a persisted row shape.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const scenarios = require('./fixtures/diag-log-scenarios');
const kernel = require('../lib/kernel');

const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'diag-log-golden.json'), 'utf8'));
// JSON round-trip so `undefined` details / array holes compare the way the golden stored them.
const roundTrip = (value) => JSON.parse(JSON.stringify(value));

test('reconnect-diag channel: every ctm.log line is byte-identical to lib/reconnect-diag-log.js', () => {
  const out = roundTrip(scenarios.reconnectScenario(kernel));
  assert.deepEqual(out.lines, golden.reconnect.lines);
  assert.deepEqual(out.flags, golden.reconnect.flags, 'flag name + default read through boolFlagFn');
  assert.equal(golden.reconnect.lines.length, 21, 'the scenario exercises 21 distinct line emissions');
  assert.ok(golden.reconnect.lines.some((l) => l.startsWith('[reconnect-diag] summary ')), 'window rollover summary covered');
  assert.ok(golden.reconnect.lines.some((l) => l.includes('event=overlay-flap-storm')), 'storm line covered');
  assert.ok(golden.reconnect.lines.every((l) => !l.startsWith('OFF:')), 'flag-off path emits nothing');
});

test('mainloop-diag channel: lines + routing helpers are byte-identical to lib/mainloop-diag-log.js', () => {
  const out = roundTrip(scenarios.mainloopScenario(kernel));
  assert.deepEqual(out, golden.mainloop);
  assert.ok(golden.mainloop.lines.some((l) => l.startsWith('[mainloop-diag] summary ')), 'window rollover summary covered');
  assert.ok(golden.mainloop.lines.some((l) => l.includes('op=(unknown)')), 'missing-op path covered');
});

test('session ring: record/get/clear/size + sanitizeDetails match lib/session-diagnostics.js', () => {
  const out = roundTrip(scenarios.ringScenario(kernel));
  assert.deepEqual(out, golden.ring);
  assert.equal(golden.ring.s1.length, 3, 'ring cap eviction covered');
  assert.equal(golden.ring.capClampHigh, 500, 'limit clamps to 500');
});

test('coalescer: emitted tuples, return values and timer traffic match lib/session-diagnostic-coalescer.js', () => {
  const out = roundTrip(scenarios.coalescerScenario(kernel));
  assert.deepEqual(out, golden.coalescer);
  // c2's 'zzz' window is deliberately never flushed, so exactly one timer stays armed — pinned so a
  // future "helpful" auto-flush would show up as a behavior change, not a silent improvement.
  assert.equal(golden.coalescer.armed, 1, 'one deliberately-open window stays armed');
  assert.ok(golden.coalescer.timerLog.some(([kind]) => kind === 'clear'), 'window close clears its timer');
});

test('batcher: flush batches, drops, errors, exit path and timer traffic match lib/session-diagnostics-batch.js', () => {
  const out = roundTrip(scenarios.batcherScenario(kernel));
  assert.deepEqual(out, golden.batcher);
  assert.equal(golden.batcher.tsShape, true, 'default timestamp keeps the "YYYY-MM-DD HH:MM:SS" created_at shape');
});

test('kernel index re-exports the diag-log surface; the five zero-requirer legacy paths are gone', () => {
  const index = require('../lib/kernel');
  for (const name of ['createReconnectDiagLogger', 'createMainloopDiagLogger', 'createSessionDiagnostics',
    'createSessionDiagnosticCoalescer', 'createSessionDiagnosticBatcher', 'createDiagLogChannel']) {
    assert.equal(index[name], kernel[name], `kernel index exports ${name}`);
  }
  for (const legacy of ['mainloop-diag-log', 'session-diagnostics', 'session-diagnostic-coalescer', 'session-diagnostics-batch', 'reconnect-diag-log']) {
    assert.throws(() => require(`../lib/${legacy}`), { code: 'MODULE_NOT_FOUND' }, `lib/${legacy}.js must fail loudly`);
  }
});

test('DIAG_LOG_CHANNELS names the two ctm.log channels with their flags and allowlists', () => {
  assert.deepEqual(Object.keys(kernel.DIAG_LOG_CHANNELS), ['reconnect-diag', 'mainloop-diag']);
  assert.equal(kernel.DIAG_LOG_CHANNELS['reconnect-diag'].flag, 'CTM_RECONNECT_DIAG_LOG');
  assert.equal(kernel.DIAG_LOG_CHANNELS['mainloop-diag'].flag, 'CTM_MAINLOOP_DIAG_LOG');
  assert.equal(kernel.DIAG_LOG_CHANNELS['reconnect-diag'].create, kernel.createReconnectDiagLogger);
});

// Four ADDITIVE keys join the
// loaf-burst allow-list. They are emitted only when the beacon carried them, so every legacy row
// above keeps its exact byte shape; a hostile/garbage value is clamped to a non-negative safe int.

const TRUE_COUNT_KEYS = ['scriptsAllCount', 'scriptsAllSumMs', 'dominantRepeat', 'styleLayoutStartMs'];

test('the four true-count keys survive the sanitizer as non-negative safe ints', () => {
  const [entry] = kernel.sanitizeLoafBurstEntries([{
    fn: 'runTick', src: 'stream-view.js', dur: 23_439, forcedLayoutMs: 0,
    scriptsAllCount: 20, scriptsAllSumMs: 75, dominantRepeat: 10, styleLayoutStartMs: 13,
  }]);
  assert.equal(entry.scriptsAllCount, 20);
  assert.equal(entry.scriptsAllSumMs, 75);
  assert.equal(entry.dominantRepeat, 10);
  assert.equal(entry.styleLayoutStartMs, 13);
  assert.equal(entry.dur, 23_439, 'the pre-existing fields are untouched');
});

test('garbage in a true-count key is coerced to 0, never NaN/negative/float', () => {
  const [garbage] = kernel.sanitizeLoafBurstEntries([{
    scriptsAllCount: 'x', scriptsAllSumMs: -5, dominantRepeat: 1.5, styleLayoutStartMs: NaN,
  }]);
  for (const key of TRUE_COUNT_KEYS) assert.equal(garbage[key], 0, `${key} must clamp to 0`);
  const [negative] = kernel.sanitizeLoafBurstEntries([{
    scriptsAllCount: -1, scriptsAllSumMs: -0.4, dominantRepeat: Number.MAX_SAFE_INTEGER + 2, styleLayoutStartMs: Infinity,
  }]);
  for (const key of TRUE_COUNT_KEYS) assert.equal(negative[key], 0, `${key} rejects unsafe/negative values`);
});

test('a legacy loaf-burst entry (no true-count keys) keeps its exact row shape', () => {
  const [legacy] = kernel.sanitizeLoafBurstEntries([{ fn: 'runTick', src: 'sweep-registry.js', dur: 27_871, forcedLayoutMs: 11 }]);
  assert.deepEqual(Object.keys(legacy).sort(), ['dur', 'fn', 'forcedLayoutMs', 'src']);
  for (const key of TRUE_COUNT_KEYS) assert.equal(key in legacy, false, `${key} must not be invented`);
});

// The frame-stall probe keys join under the same additive-only rule. Counts/epochs are
// non-negative safe ints, the three -1-sentinel fields allow a negative int, and the visibility
// state is a sliced string. A beacon that carries none of them leaves the legacy row above intact.

const NON_NEGATIVE_KEYS = ['startMs', 'heartbeatTicks', 'wallStartAt', 'visibilityChangedInFrame'];
const NEGATIVE_ALLOWED_KEYS = ['renderDelayMs', 'firstUIEventMs', 'heartbeatMaxGapMs'];

test('the frame-stall probe keys survive the sanitizer with their own int rules', () => {
  const [entry] = kernel.sanitizeLoafBurstEntries([{
    fn: 'handleActiveSessionListPointerDown', src: 'index.html', dur: 35_142, forcedLayoutMs: 12,
    startMs: 1_000, renderDelayMs: 35_000, firstUIEventMs: 12_345, wallStartAt: 10_637_255,
    heartbeatTicks: 70, heartbeatMaxGapMs: 520, visibilityChangedInFrame: 1, visibilityAtStart: 'hidden',
  }]);
  assert.equal(entry.startMs, 1_000);
  assert.equal(entry.renderDelayMs, 35_000);
  assert.equal(entry.firstUIEventMs, 12_345);
  assert.equal(entry.wallStartAt, 10_637_255);
  assert.equal(entry.heartbeatTicks, 70);
  assert.equal(entry.heartbeatMaxGapMs, 520);
  assert.equal(entry.visibilityChangedInFrame, 1);
  assert.equal(entry.visibilityAtStart, 'hidden');
  assert.equal(entry.dur, 35_142, 'the pre-existing fields are untouched');
});

test('garbage in a probe key is coerced to its own fallback, never NaN/float/unsafe', () => {
  const [garbage] = kernel.sanitizeLoafBurstEntries([{
    startMs: 'x', heartbeatTicks: 1.5, wallStartAt: NaN, visibilityChangedInFrame: -1,
    renderDelayMs: 3.5, firstUIEventMs: Number.MAX_SAFE_INTEGER + 2, heartbeatMaxGapMs: Infinity,
    visibilityAtStart: 7,
  }]);
  for (const key of NON_NEGATIVE_KEYS) assert.equal(garbage[key], 0, `${key} must clamp to 0`);
  for (const key of NEGATIVE_ALLOWED_KEYS) assert.equal(garbage[key], -1, `${key} must fall back to -1`);
  assert.equal(garbage.visibilityAtStart, '', 'a non-string visibility never reaches the row');
});

test('a -1 sentinel is preserved on the negative-allowed keys and a long string is sliced', () => {
  const [entry] = kernel.sanitizeLoafBurstEntries([{
    renderDelayMs: -1, firstUIEventMs: -1, heartbeatMaxGapMs: -1,
    visibilityAtStart: 'v'.repeat(40), heartbeatTicks: 0, visibilityChangedInFrame: 0,
  }]);
  for (const key of NEGATIVE_ALLOWED_KEYS) assert.equal(entry[key], -1, `${key} keeps "not measured"`);
  assert.equal(entry.visibilityAtStart, 'v'.repeat(16));
  assert.equal(entry.heartbeatTicks, 0, 'a measured zero is a real reading, not an invented key');
  assert.equal(entry.visibilityChangedInFrame, 0);
});

test('an entry carrying no probe keys invents none of them', () => {
  const [legacy] = kernel.sanitizeLoafBurstEntries([{ fn: 'runTick', src: 'stream-view.js', dur: 23_439, forcedLayoutMs: 0 }]);
  for (const key of [...NON_NEGATIVE_KEYS, ...NEGATIVE_ALLOWED_KEYS, 'visibilityAtStart']) {
    assert.equal(key in legacy, false, `${key} must not be invented`);
  }
});
