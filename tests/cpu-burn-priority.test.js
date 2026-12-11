'use strict';

// One sanctioned load generator.
//
// 1. tools/cpu-burn.js lowers its OWN OS priority through tools/background-priority.js
// `lowerOwnPriority()` (nice 10, the same priority as the tests it loads). `runBurner` takes
// its priority helper and its parent probe as injected seams, so a case here proves the call
// happens FIRST, before a single CPU slice, without renicing this test process or spinning a
// core.
// 2. `node tools/host-load.js <burners> [--deadline-ms N]` runs standalone with a bounded
// lifetime: `parseArgs` resolves the grammar (and nothing else -- no spawn, no exit), and
// `installTimers` proves the `--deadline-ms` bound ends the campaign through `onStop`, which
// is the same `stop()` path a signal takes (SIGTERM the burners, then releaseLease).
//
// This file spawns NOTHING (no child_process) and waits for nothing: every case is a pure function
// call over injected seams.

const assert = require('node:assert/strict');
const test = require('node:test');

const { runBurner } = require('../tools/cpu-burn');
const { parseArgs, installTimers, USAGE } = require('../tools/host-load');

// ── tools/cpu-burn.js ─────────────────────────────────────────────────────────────────────

test('runBurner lowers its own priority before it burns anything', () => {
  const applied = [];
  const exits = [];
  const result = runBurner({
    priority: () => { applied.push('priority'); return { applied: true, reason: 'lowered' }; },
 // Already reparented to init: the burner exits on its first line, so this case consumes no CPU.
    ppid: () => 1,
    exit: (code) => exits.push(code),
  });
  assert.deepEqual(applied, ['priority'], 'the priority hint is applied before the orphan check');
  assert.deepEqual(exits, [0], 'an orphaned burner stops instead of burning');
  assert.deepEqual(result, { applied: true, reason: 'lowered' }, 'the helper result is surfaced');
});

test('the priority helper is the real lowerOwnPriority (CTM_BACKGROUND_NICE=0 disables it)', () => {
 // With the opt-out set, tools/background-priority lowerOwnPriority() returns reason 'disabled'
 // WITHOUT touching this process's nice -- so calling runBurner's default is safe here, and the
 // 'disabled' verdict proves the default really is that helper (nothing else resolves the env).
  const saved = process.env.CTM_BACKGROUND_NICE;
  process.env.CTM_BACKGROUND_NICE = '0';
  try {
    const result = runBurner({ ppid: () => 1, exit: () => {} });
    assert.equal(result.reason, 'disabled');
  } finally {
    if (saved === undefined) delete process.env.CTM_BACKGROUND_NICE;
    else process.env.CTM_BACKGROUND_NICE = saved;
  }
});

test('a burner whose parent changes stops (the parent-liveness contract survives the refactor)', () => {
  const exits = [];
  const parents = [100, 100, 200];
  let index = 0;
  let clock = 0;
  runBurner({
    priority: () => ({ applied: false, reason: 'already-lower' }),
    ppid: () => parents[Math.min(index++, parents.length - 1)],
    exit: (code) => exits.push(code),
    now: () => { clock += 1000; return clock; },
    sliceMs: 0,
  });
  assert.deepEqual(exits, [0], 'a reparented burner exits instead of holding a core');
});

// ── tools/host-load.js ────────────────────────────────────────────────────────────────────

test('parseArgs resolves `<burners>` with no bound', () => {
  assert.deepEqual(parseArgs(['4']), { burners: 4, deadlineMs: null });
});

test('parseArgs resolves `--deadline-ms N` in either position', () => {
  assert.deepEqual(parseArgs(['4', '--deadline-ms', '200']), { burners: 4, deadlineMs: 200 });
  assert.deepEqual(parseArgs(['--deadline-ms', '200', '4']), { burners: 4, deadlineMs: 200 });
});

test('parseArgs rejects a missing/zero/non-integer/degenerate argument list', () => {
  for (const argv of [[], ['0'], ['abc'], ['4', 'extra'], ['--deadline-ms'], ['--deadline-ms', '0'], ['--deadline-ms', 'abc'], ['4', '--deadline-ms', '-1'], ['--nope', '4'], ['--deadline-ms', '200']]) {
    const parsed = parseArgs(argv);
    assert.ok(parsed.error, `expected an error for ${JSON.stringify(argv)}`);
    assert.equal(parsed.burners, undefined);
  }
  assert.match(USAGE, /--deadline-ms/);
});

// The timer globals installTimers would really use, replaced by a recorder: no timer is created and
// nothing is waited for. The handles it returns are what a case fires by hand.
function fakeTimers() {
  const armed = { interval: [], timeout: [] };
  const cleared = [];
  return {
    armed,
    cleared,
    setInterval(fn, ms) { const handle = { fn, ms }; armed.interval.push(handle); return handle; },
    setTimeout(fn, ms) { const handle = { fn, ms }; armed.timeout.push(handle); return handle; },
    clearInterval(handle) { cleared.push(handle); },
    clearTimeout(handle) { cleared.push(handle); },
  };
}

test('without --deadline-ms only the 1 Hz parent watch is armed', () => {
  const timers = fakeTimers();
  const stops = [];
  const installed = installTimers({ deadlineMs: null, onStop: (code) => stops.push(code), parentPpid: 7, ppid: () => 7, timers });
  assert.equal(installed.deadlineWatch, null, 'no bound is armed when the operator gave none');
  assert.deepEqual(timers.armed.timeout, []);
  assert.equal(timers.armed.interval.length, 1);
  assert.equal(timers.armed.interval[0].ms, 1000);
  installed.parentWatch.fn();
  assert.deepEqual(stops, [], 'a living parent never ends the campaign');
});

test('--deadline-ms ends the campaign through onStop, and clear() releases both timers', () => {
  const timers = fakeTimers();
  const stops = [];
  const installed = installTimers({ deadlineMs: 200, onStop: (code) => stops.push(code), parentPpid: 7, ppid: () => 7, timers });
  assert.equal(installed.deadlineWatch.ms, 200, 'the operator bound is what is armed');
  installed.deadlineWatch.fn();
  assert.deepEqual(stops, [0], 'expiry stops the campaign (SIGTERM burners, then releaseLease)');
  installed.clear();
  assert.deepEqual(timers.cleared, [installed.parentWatch, installed.deadlineWatch]);
});

test('a lost parent stops the campaign through the same onStop', () => {
  const timers = fakeTimers();
  const stops = [];
  const installed = installTimers({ deadlineMs: null, onStop: (code) => stops.push(code), parentPpid: 7, ppid: () => 9, timers });
  installed.parentWatch.fn();
  assert.deepEqual(stops, [0], 'the parent watch and the deadline share one stop path');
});
