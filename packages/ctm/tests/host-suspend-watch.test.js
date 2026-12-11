'use strict';

// The host resume detector.
//
// No wall clock and no real sleep: `createSuspendWatch` is driven by an injected clock and an
// injected interval, so every case below is CAUSAL (a gap value in, a resume out) rather than a
// timing bound — tools/test-timing-lint.js TM-2 forbids a duration claim in tests/, and a measured
// duration would be a load verdict anyway.

// @test-inputs: ../lib/host-suspend-watch.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const suspendWatch = require('../lib/host-suspend-watch');

const T0 = 1_700_000_000_000;

// Every recording case
// injects a TEMP data dir (never ~/.memda) and the AC/keep-awake seams, so no real pmset runs and no
// live data dir is touched. The dirs are the file's own and are removed in after().
const tempDirs = [];
function mkTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-suspend-watch-'));
  tempDirs.push(dir);
  return dir;
}
test.after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function eventsPath(dir) {
  return path.join(dir, suspendWatch.SUSPEND_EVENTS_FILE);
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
}

/**
 * The hand-driven detector: one mutable wall clock, one recorded interval, one recorded log.
 * recording is injected to a temp data dir (plus a fixed AC/keep-awake answer) by default, so the
 * original cases below stay hermetic; `extraDeps` overrides any seam for a specific case.
 */
function harness(extraDeps = {}) {
  const state = { wall: T0, lines: [], intervals: [], cleared: [] };
  const dataDir = 'dataDir' in extraDeps ? extraDeps.dataDir : mkTempDir();
  const watch = suspendWatch.createSuspendWatch({
    now: () => state.wall,
    setInterval: (fn, ms) => { const handle = { fn, ms, unrefCalls: 0, unref() { handle.unrefCalls += 1; } }; state.intervals.push(handle); return handle; },
    clearInterval: (handle) => { state.cleared.push(handle); },
    log: { log: (line) => state.lines.push(line) },
    readOnAc: () => null,
    keepAwakeHeld: () => false,
    ...extraDeps,
    dataDir,
  });
  return {
    watch,
    state,
    dataDir,
    advance: (ms) => { state.wall += ms; },
    jumpTo: (wall) => { state.wall = wall; },
  };
}

test.beforeEach(() => suspendWatch._resetForTests()); // the process singleton is shared state
test.afterEach(() => suspendWatch._resetForTests());

test('ticks at the period with no gap never report a resume', () => {
  const h = harness();
  const resumes = [];
  h.watch.onResume((event) => resumes.push(event));
  h.watch.start();

  assert.equal(h.state.intervals.length, 1, 'exactly one interval is armed');
  assert.equal(h.state.intervals[0].ms, suspendWatch.TICK_MS, 'at TICK_MS');
  assert.equal(h.state.intervals[0].unrefCalls, 1, 'and it is unref\'d (never holds the loop open)');

  for (let i = 0; i < 30; i += 1) {
    h.advance(suspendWatch.TICK_MS);
    h.watch.tick();
  }

  assert.deepEqual(resumes, [], 'a 60 s of steady ticks is not a suspension');
  assert.equal(h.watch.lastResumeAt(), 0, 'no resume has ever been seen');
  assert.deepEqual(h.state.lines, [], 'and no line is logged');
});

test('a 30 s gap reports exactly ONE resume with suspendedMs = 28000', () => {
  const h = harness();
  const resumes = [];
  h.watch.onResume((event) => resumes.push(event));
  h.watch.start();

  h.advance(suspendWatch.TICK_MS);
  h.watch.tick(); // an ordinary tick first, so the gap is measured from a TICK, not from start()

  const resumedAt = h.state.wall + 30000;
  h.advance(30000);
  h.watch.tick(); // the first tick after the host woke

  assert.deepEqual(resumes, [{ resumedAt, suspendedMs: 28000 }], 'one resume: the gap minus the period that ran');
  assert.equal(h.watch.lastResumeAt(), resumedAt, 'the resume stamp is the detecting wall clock');
  assert.deepEqual(h.state.lines, [`[suspend-watch] resume suspendedMs=28000`], 'exactly one line');

  // The NEXT tick is measured from the resume, so one suspension is one resume — never a stream of
  // them (the whole point: the hub must not re-dial/refresh on every following tick).
  h.advance(suspendWatch.TICK_MS);
  h.watch.tick();
  assert.equal(resumes.length, 1, 'the tick after a resume is an ordinary tick');
});

test('a NEGATIVE gap (a backward clock step) only re-bases — no resume, no throw', () => {
  const h = harness();
  const resumes = [];
  h.watch.onResume((event) => resumes.push(event));
  h.watch.start();

  h.jumpTo(T0 - 60000);
  h.watch.tick();

  assert.deepEqual(resumes, [], 'a clock that moved backwards is not a suspension');
  assert.equal(h.watch.lastResumeAt(), 0);
  assert.deepEqual(h.state.lines, []);

  // ... and the detector is still measuring from the re-based tick: a real 30 s gap after it reports.
  h.advance(30000);
  h.watch.tick();
  assert.deepEqual(resumes, [{ resumedAt: T0 - 30000, suspendedMs: 28000 }], 'the negative step re-based without disarming the detector');
});

test('start() is idempotent and stop() clears the interval; honouring a late clock step needs no second timer', () => {
  const h = harness();
  h.watch.start();
  h.watch.start();
  assert.equal(h.state.intervals.length, 1, 'one interval per watch, never one per start()');

  h.watch.stop();
  assert.equal(h.state.cleared.length, 1, 'stop() clears it');
  assert.equal(h.state.cleared[0], h.state.intervals[0], 'the interval it armed');
});

test('a throwing listener is REPORTed, never rethrown, and the other listeners still run', () => {
  const h = harness();
  const seen = [];
  h.watch.onResume(() => { throw new Error('subscriber fault'); });
  h.watch.onResume((event) => seen.push(event));
  h.watch.start();

  h.advance(30000);
  assert.doesNotThrow(() => h.watch.tick(), 'a resume is the recovery moment: one bad subscriber must not stop the rest');
  assert.equal(seen.length, 1, 'the healthy listener was still called');
  assert.equal(seen[0].suspendedMs, 28000);
});

test('a synchronous tick at the sweep end sees a gap the 2 s interval never ran for', () => {
  // A wake fires the in-flight probe's overdue abort timer, whose rejection can settle
  // a sweep BEFORE the 2 s interval has run a tick. The interval is not the only observer: running the
  // gap check by hand at that moment sees the same 30 s gap, so the resume is stamped in time —
  // `checkNow()` is exactly `start(); tick(); lastResumeAt()`, the mechanism the sweep asks for.
  const h = harness();
  h.watch.start();
  h.advance(30000); // the host slept 30 s; the interval never fired in that window
  h.watch.tick(); // ... the caller runs the check itself
  assert.equal(h.watch.lastResumeAt(), T0 + 30000, 'the synchronous tick stamps the resume the interval missed');
});

test('checkNow: the singleton runs the gap check on demand and never invents a resume', () => {
  // The singleton is driven by the REAL clock here (it is the production seam), so the deterministic
  // claim is the negative one: the very first call arms the watch and re-bases, so its own tick sees a
  // ~0 gap — a check that can never turn "the hub is running" into a fabricated suspension.
  suspendWatch._resetForTests();
  assert.equal(suspendWatch.checkNow(), 0, 'a fresh singleton has seen no resume');
  assert.equal(suspendWatch.checkNow(), 0, 'and a second call right after re-bases — still no resume');
  suspendWatch._resetForTests();
});

test('the module singleton: onResume subscribes, lastResumeAt() reads it, _resetForTests() drops it', () => {
  const seen = [];
  const unsubscribe = suspendWatch.onResume((event) => seen.push(event));
  assert.equal(typeof unsubscribe, 'function', 'onResume returns its unsubscribe fn');

  // A process that has never seen a resume reads 0 — and the read STARTS the watch (the lazy rule),
  // which is what lets the registry read a resume stamp without owning a timer.
  assert.equal(suspendWatch.lastResumeAt(), 0);

  unsubscribe();
  suspendWatch._resetForTests();
  assert.equal(suspendWatch.lastResumeAt(), 0, 'a fresh singleton starts at 0');
});

// ============================================================
// The row, the census shape and the aggregation (temp dir, no real pmset).

test('a detected resume appends exactly ONE row to the events file', async () => {
  const h = harness({ readOnAc: () => true, keepAwakeHeld: () => true });
  h.watch.start();

  h.advance(suspendWatch.TICK_MS);
  h.watch.tick(); // an ordinary tick first, so the gap is measured from a TICK

  const resumedAt = h.state.wall + 30000;
  h.advance(30000);
  await h.watch.tick(); // the first tick after the host woke — its returned promise is the write

  const lines = readLines(eventsPath(h.dataDir));
  assert.equal(lines.length, 1, 'exactly one row for one resume');
  assert.deepEqual(JSON.parse(lines[0]), { at: resumedAt, gapMs: 28000, onAc: true, keepAwakeHeld: true },
    'the row: at, gapMs (= the existing suspendedMs), onAc and keepAwakeHeld');

  // A later ordinary tick writes nothing more.
  h.advance(suspendWatch.TICK_MS);
  assert.equal(await h.watch.tick(), null, 'a non-resume tick returns no record promise');
  assert.equal(readLines(eventsPath(h.dataDir)).length, 1, 'still one row');
});

test('a non-darwin / unknown AC read records onAc: null (never a fabricated boolean)', async () => {
  const h = harness({ readOnAc: () => null, keepAwakeHeld: () => false });
  h.watch.start();
  h.advance(30000);
  await h.watch.tick();

  const row = JSON.parse(readLines(eventsPath(h.dataDir))[0]);
  assert.equal(row.onAc, null, 'null — the AC source is unknown on linux');
  assert.equal(row.keepAwakeHeld, false);
});

test('recording never throws out of tick() — a faulting AC probe is REPORTed, the resume still lands', async () => {
  const h = harness({ readOnAc: () => { throw new Error('pmset exploded'); } });
  h.watch.start();
  h.advance(30000);
  await assert.doesNotReject(() => h.watch.tick(), 'a recording fault never escapes tick()');
  assert.equal(h.watch.lastResumeAt(), T0 + 30000, 'the resume itself is still detected');
});

test('cap: the events file never exceeds SUSPEND_EVENTS_MAX_LINES — the newest rows are kept', async () => {
  const h = harness();
  const file = eventsPath(h.dataDir);
  const cap = suspendWatch.SUSPEND_EVENTS_MAX_LINES;

  // Pre-fill with cap-1 well-formed rows whose `at` marks their order, then two real resumes push it
  // over the cap: the oldest two pre-existing rows must be dropped, the two new rows kept.
  const seeded = [];
  for (let i = 0; i < cap - 1; i += 1) {
    seeded.push(JSON.stringify({ at: T0 + i, gapMs: 1000 + i, onAc: null, keepAwakeHeld: false }));
  }
  fs.writeFileSync(file, `${seeded.join('\n')}\n`);

  h.watch.start();
  h.advance(30000);
  await h.watch.tick();
  h.advance(suspendWatch.TICK_MS);
  h.watch.tick(); // re-base
  h.advance(30000);
  await h.watch.tick();

  const lines = readLines(file);
  assert.equal(lines.length, cap, `capped at ${cap} lines`);
  // 1999 seeds + 2 resumes = 2001 rows -> the single oldest seed (at T0) is trimmed; the newest is the
  // last resume.
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.gapMs, 28000, 'the newest resume is the last row');
  assert.equal(JSON.parse(lines[0]).at, T0 + 1, 'the oldest seeded row was trimmed (newest wins)');
});

test('shape: hostSleep24h returns {suspends, asleepMs, longestMs, keepAwake} from box-keep-awake', async () => {
  const dir = mkTempDir();
  fs.writeFileSync(eventsPath(dir), `${JSON.stringify({ at: T0 - 1000, gapMs: 12000, onAc: true, keepAwakeHeld: true })}\n`);

  const result = await suspendWatch.hostSleep24h({ dataDir: dir, now: () => T0 });
  assert.deepEqual(Object.keys(result).sort(), ['asleepMs', 'keepAwake', 'longestMs', 'suspends'], 'the row keys');
  assert.equal(result.suspends, 1);
  assert.equal(result.asleepMs, 12000);
  assert.equal(result.longestMs, 12000);
  // No keep-awake reader is installed in a unit test (the server installs box-keep-awake.state()), so nothing is held.
  assert.deepEqual(result.keepAwake, { role: null, held: false, pid: null });
});

test('aggregation: three synthetic events — sum, max, count — and rows older than 24 h are dropped', async () => {
  const dir = mkTempDir();
  const now = T0;
  const lines = [
    JSON.stringify({ at: now - 1000, gapMs: 30000, onAc: true, keepAwakeHeld: true }),
    JSON.stringify({ at: now - 2000, gapMs: 10000, onAc: false, keepAwakeHeld: false }),
    JSON.stringify({ at: now - 3 * 60 * 60 * 1000, gapMs: 5000, onAc: null, keepAwakeHeld: false }),
    JSON.stringify({ at: now - 25 * 60 * 60 * 1000, gapMs: 999999, onAc: true, keepAwakeHeld: true }), // > 24 h
    'this is not json', // a malformed line is dropped, never fatal
  ];
  fs.writeFileSync(eventsPath(dir), `${lines.join('\n')}\n`);

  const result = await suspendWatch.hostSleep24h({
    dataDir: dir,
    now: () => now,
    keepAwakeState: () => ({ role: 'hub', held: true, pid: 4242 }),
  });
  assert.deepEqual(result, {
    suspends: 3,
    asleepMs: 45000, // 30000 + 10000 + 5000 — the 25 h row is excluded
    longestMs: 30000,
    keepAwake: { role: 'hub', held: true, pid: 4242 },
  });
});

test('a missing events file is the zero census (a machine that never slept)', async () => {
  const result = await suspendWatch.hostSleep24h({ dataDir: mkTempDir(), now: () => T0 });
  assert.deepEqual(result, {
    suspends: 0,
    asleepMs: 0,
    longestMs: 0,
    keepAwake: { role: null, held: false, pid: null },
  });
});


test('the installed keep-awake reader feeds both the census and a recorded row (no static box-keep-awake edge)', async () => {
  suspendWatch.setKeepAwakeReader(() => ({ role: 'box', held: true, pid: 77 }));
  try {
    const dir = mkTempDir();
    const result = await suspendWatch.hostSleep24h({ dataDir: dir, now: () => T0 });
    assert.deepEqual(result.keepAwake, { role: 'box', held: true, pid: 77 });
    let clock = T0;
    const watch = suspendWatch.createSuspendWatch({
      now: () => clock, setInterval: () => null, clearInterval: () => {}, log: { log() {} },
      dataDir: dir, readOnAc: () => null,
    });
    watch.start();
    clock += 30000;
    await watch.tick();
    const row = JSON.parse(fs.readFileSync(path.join(dir, suspendWatch.SUSPEND_EVENTS_FILE), 'utf8').trim());
    assert.equal(row.keepAwakeHeld, true, 'the default keepAwakeHeld reads the installed reader');
  } finally {
    suspendWatch.setKeepAwakeReader(null);
  }
});
