'use strict';

// The agent-silence detector's
// unit tests. The clock and the timers are injected, so nothing here sleeps: `advance(ms)` fires
// every timer that came due, in time order.
//
// Paths are built from __dirname (layout-literal-lint): this file names no repository layout.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

const {
  createAgentSilenceTracker,
  classifyInputClasses,
  SILENCE_MS,
  RESOLVE_MS,
  ROW_COOLDOWN_MS,
  EVENT_SILENT,
  EVENT_RESOLVED,
} = require(path.join(__dirname, '..', 'lib', 'agent-silence.js'));

const START = 1_700_000_000_000;

function makeSession(overrides = {}) {
  return {
    id: 'session-1',
    _ptyCols: 177,
    _ptyRows: 47,
    _flowPaused: false,
    _lastRawPtyOutputAt: START - 500,
    ptyProcess: { pid: 4242, cols: 177, rows: 47, _hostId: 'host-9', _adopted: true },
    ...overrides,
  };
}

function createHarness(options = {}) {
  let clock = START;
  let nextTimerId = 1;
  const timers = new Map();
  const rows = [];
  const tracker = createAgentSilenceTracker({
    now: () => clock,
    setTimer(callback, delayMs) {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.set(id, { at: clock + Math.max(0, Number(delayMs) || 0), callback });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle);
    },
    record(sessionId, event, details) {
      rows.push({ sessionId, event, details });
    },
    readAgentState: options.readAgentState || (async () => ({ stat: 'R', cpuPct: 1.5 })),
  });
  return {
    tracker,
    rows,
    get now() { return clock; },
    get pendingTimers() { return timers.size; },
    silentRows() { return rows.filter(row => row.event === EVENT_SILENT); },
    resolvedRows() { return rows.filter(row => row.event === EVENT_RESOLVED); },
    advance(ms) {
      const target = clock + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (!due || timer.at < due.timer.at)) due = { id, timer };
        }
        if (!due) break;
        timers.delete(due.id);
        clock = due.timer.at;
        due.timer.callback();
      }
      clock = target;
    },
  };
}

const flush = async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

// --- ---------------------------------------------------------------------------------------

test('a typing write with no output for 3 s writes exactly one agent-silent-after-input row', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  assert.equal(h.silentRows().length, 0, 'nothing is written before the deadline');

  h.advance(SILENCE_MS);
  await flush();

  const rows = h.silentRows();
  assert.equal(rows.length, 1);
  const { details } = rows[0];
  assert.equal(rows[0].sessionId, session.id);
  assert.deepEqual(details, {
    keys: 1,
    firstKeyAgeMs: SILENCE_MS,
    inputClasses: ['printable'],
    handedOff: true,
    hostGeneration: 'host-9',
    flowPaused: false,
    ptySocketPaused: false,
    agentPid: 4242,
    agentStat: 'R',
    agentCpuPct: 1.5,
    lastOutputAgeMs: SILENCE_MS + 500,
    cols: 177,
    rows: 47,
  });
});

test('output at 2.9 s writes no row at all', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });

  h.advance(2900);
  h.tracker.noteOutput(session.id, h.now);
  h.advance(2000);
  await flush();

  assert.equal(h.rows.length, 0, 'the late-but-present output cancels the episode, silent AND resolved');
  assert.equal(h.pendingTimers, 0, 'the cancelled episode leaves no timer behind');
});

test('meta: with noteOutput stubbed out, the 2.9 s case FAILS', async () => {
  // The control: the real detector cancels the episode.
  const control = createHarness();
  const controlSession = makeSession();
  control.tracker.noteInputWritten(controlSession.id, controlSession, { at: control.now, classes: ['printable'], typing: true });
  control.advance(2900);
  control.tracker.noteOutput(controlSession.id, control.now);
  control.advance(2000);
  await flush();
  assert.equal(control.silentRows().length, 0);

  // The stub: noteOutput is the ONLY thing that can cancel an armed episode, so a no-op version
  // must make the "no row" expectation false.
  const stubbed = createHarness();
  const stubbedSession = makeSession();
  stubbed.tracker.noteOutput = () => {};
  stubbed.tracker.noteInputWritten(stubbedSession.id, stubbedSession, { at: stubbed.now, classes: ['printable'], typing: true });
  stubbed.advance(2900);
  stubbed.tracker.noteOutput(stubbedSession.id, stubbed.now);
  stubbed.advance(2000);
  await flush();

  assert.equal(stubbed.silentRows().length, 1, 'the stub cannot cancel, so a row is written');
  assert.throws(
    () => assert.equal(stubbed.silentRows().length, 0),
    /Expected values to be strictly equal/,
    'the assertion fails once noteOutput is a no-op',
  );
});

// --- ---------------------------------------------------------------------------------------

test('a pty-resize-applied before the first output makes the resolved row read by: resize', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  assert.equal(h.silentRows().length, 1);

  h.tracker.noteResize(session.id, h.now);
  h.advance(1000);
  h.tracker.noteOutput(session.id, h.now);
  await flush();

  const resolved = h.resolvedRows();
  assert.equal(resolved.length, 1);
  assert.deepEqual(resolved[0], { sessionId: session.id, event: EVENT_RESOLVED, details: { by: 'resize', afterMs: 4000 } });
});

test('output with no preceding resize makes the resolved row read by: output', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS + 1500);
  await flush();
  h.tracker.noteOutput(session.id, h.now);
  await flush();

  assert.deepEqual(h.resolvedRows()[0].details, { by: 'output', afterMs: 4500 });
});

test('no output and no resize writes by: none after 120 s, and writes it once', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  assert.equal(h.silentRows().length, 1);
  assert.equal(h.resolvedRows().length, 0, 'the resolution is still pending');

  h.advance(RESOLVE_MS);
  await flush();
  assert.deepEqual(h.resolvedRows()[0].details, { by: 'none', afterMs: SILENCE_MS + RESOLVE_MS });

  h.tracker.noteOutput(session.id, h.now);
  h.advance(RESOLVE_MS);
  await flush();
  assert.equal(h.resolvedRows().length, 1, 'a resolved episode never resolves twice');
});

// --- ---------------------------------------------------------------------------------------

test('at most one agent-silent-after-input row per session per 60 s', async () => {
  const h = createHarness();
  const session = makeSession();

  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  assert.equal(h.silentRows().length, 1);
  h.tracker.noteOutput(session.id, h.now);
  await flush();

  // A second episode 5 s later is inside the 60 s cooldown: no second row.
  h.advance(2000);
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  assert.equal(h.silentRows().length, 1, 'inside the cooldown');

  // A third episode after the cooldown writes again.
  h.advance(ROW_COOLDOWN_MS);
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  assert.equal(h.silentRows().length, 2, 'after the cooldown');
});

// --- ---------------------------------------------------------------------------------------

test('inputClasses never contains a printable character', () => {
  const typed = 'hi there 123!';
  const classes = classifyInputClasses(typed);
  assert.deepEqual(classes, ['printable']);
  // The closed vocabulary: a class is one of these, or an escape-sequence name. Nothing else can
  // ever appear, so no class can carry key text.
  const vocabulary = new Set(['printable', 'del', 'cr', 'ctrl', 'esc', 'focus', 'paste-start', 'paste-end', 'mouse-sgr', 'mouse-x10']);
  for (const name of classes) {
    assert.ok(vocabulary.has(name) || /^esc-seq:csi-[\x20-\x7e]$/.test(name), `${name} is outside the class vocabulary`);
    assert.ok(!/^[\x20-\x7e]$/.test(name), `${name} must not be a bare printable character`);
    assert.ok(!name.includes(typed), `${name} must not carry the typed text`);
  }
});

test('a mixed frame yields classes only, capped at 12 distinct entries', () => {
  const classes = classifyInputClasses('x\x7f\r\x03\x1b\x1b[A\x1b[200~\x1b[201~\x1b[I\x1b[<0;3;4M\x1b[M\x20\x21\x22');
  assert.deepEqual(classes, [
    'printable', 'del', 'cr', 'ctrl', 'esc', 'esc-seq:csi-A',
    'paste-start', 'paste-end', 'focus', 'mouse-sgr', 'mouse-x10',
  ]);

  const capped = classifyInputClasses('x\x7f\r\x03\x1b\x1b[A\x1b[B\x1b[C\x1b[D\x1b[E\x1b[F\x1b[G\x1b[200~');
  assert.equal(capped.length, 12);
});

// --- input-class classifier ----------------------------------------------------------------------

test('classifyInputClasses names each vocabulary entry, and never the bytes', () => {
  assert.deepEqual(classifyInputClasses('a'), ['printable']);
  assert.deepEqual(classifyInputClasses('\x7f'), ['del']);
  assert.deepEqual(classifyInputClasses('\x08'), ['del']);
  assert.deepEqual(classifyInputClasses('\r'), ['cr']);
  assert.deepEqual(classifyInputClasses('\x03'), ['ctrl']);
  assert.deepEqual(classifyInputClasses('\x1b'), ['esc']);
  assert.deepEqual(classifyInputClasses('\x1b['), ['esc'], 'a truncated CSI is an escape');
  assert.deepEqual(classifyInputClasses('\x1b]0;title\x07'), ['esc'], 'an OSC payload is one escape, never printable keystrokes');
  assert.deepEqual(classifyInputClasses('\x1b]0;title\x1b\\'), ['esc'], 'ST terminates an OSC too');
  assert.deepEqual(classifyInputClasses('\x1b[~'), ['esc-seq:csi-~']);
  assert.deepEqual(classifyInputClasses('\x1b[A'), ['esc-seq:csi-A']);
  assert.deepEqual(classifyInputClasses('\x1b[1;2C'), ['esc-seq:csi-C']);
  assert.deepEqual(classifyInputClasses('\x1b[200~'), ['paste-start']);
  assert.deepEqual(classifyInputClasses('\x1b[201~'), ['paste-end']);
  assert.deepEqual(classifyInputClasses('\x1b[I'), ['focus']);
  assert.deepEqual(classifyInputClasses('\x1b[O'), ['focus']);
  assert.deepEqual(classifyInputClasses('\x1b[<0;3;4M'), ['mouse-sgr']);
  assert.deepEqual(classifyInputClasses('\x1b[<0;3;4m'), ['mouse-sgr']);
  assert.deepEqual(classifyInputClasses('\x1b[M\x20\x21\x22'), ['mouse-x10']);
  assert.deepEqual(classifyInputClasses(Buffer.from('ab')), ['printable']);
  assert.deepEqual(classifyInputClasses(undefined), []);
});

// --- non-typing frames, dispose, agent state -----------------------------------------------------

test('a mouse/image frame is tracked but never arms an episode', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['mouse-sgr'], typing: false });
  h.advance(SILENCE_MS + 1000);
  await flush();
  assert.equal(h.rows.length, 0, 'only a typing write arms the 3 s episode');
  assert.equal(h.pendingTimers, 0);

  // ... and while a typing episode is open, its classes join the row.
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['mouse-sgr'], typing: false });
  h.advance(SILENCE_MS);
  await flush();
  assert.deepEqual(h.silentRows()[0].details.inputClasses, ['printable', 'mouse-sgr']);
});

test('dispose clears an armed episode: no row, no timer', async () => {
  const h = createHarness();
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.tracker.dispose(session.id);
  h.advance(SILENCE_MS * 4);
  await flush();
  assert.equal(h.rows.length, 0);
  assert.equal(h.pendingTimers, 0);
});

test('a failed agent-state read still writes the row (with the unknown-state defaults)', async () => {
  const h = createHarness({ readAgentState: async () => { throw new Error('gone'); } });
  const session = makeSession();
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  assert.equal(h.silentRows().length, 1);
  assert.equal(h.silentRows()[0].details.agentStat, '');
  assert.equal(h.silentRows()[0].details.agentCpuPct, 0);
});

test('a session with no ptyProcess still writes a row (path facts degrade, never throw)', async () => {
  const h = createHarness();
  const session = makeSession({ ptyProcess: null, _ptyCols: 0, _ptyRows: 0 });
  h.tracker.noteInputWritten(session.id, session, { at: h.now, classes: ['printable'], typing: true });
  h.advance(SILENCE_MS);
  await flush();
  const { details } = h.silentRows()[0];
  assert.equal(details.agentPid, 0);
  assert.equal(details.handedOff, false);
  assert.equal(details.hostGeneration, '');
  assert.equal(details.cols, 0);
});

// The per-process reading itself (and its platform dispatch) lives at the platform seam now:
// packages/shared/platform/proc-info.js `processState`. Its cases are here, next to the tracker that consumes
// it (the seam's own test file, tests/platform/proc-info.test.js, is outside this package's scope).
const procInfo = require('@memda/shared/platform/proc-info.js');

const STAT_LINE = '4242 (claude code) S 1 4242 4242 0 -1 4194560 100 0 0 0 12 34 0 0 20 0 1 0 987654 0\n';

test('parseLinuxStat reads state, utime+stime and starttime from field 3 onward', () => {
  assert.deepEqual(procInfo.parseLinuxStat(STAT_LINE), { stat: 'S', cpuTicks: 46, startTicks: 987654 });
  assert.equal(procInfo.parseLinuxStat('not a stat line'), null);
  assert.equal(procInfo.parseLinuxStat(''), null);
});

test('processState reads linux state from one file read and never forks', async () => {
  const reads = [];
  const readFile = async (file, encoding) => {
    reads.push({ file, encoding });
    return STAT_LINE;
  };
  const state = await procInfo.processState(4242, { platform: 'linux', readFile, run: async () => { throw new Error('no child process on linux'); } });
  assert.deepEqual(reads, [{ file: '/proc/4242/stat', encoding: 'utf8' }], 'one read, no child process');
  assert.equal(state.stat, 'S');
  assert.ok(state.cpuPct >= 0 && state.cpuPct < 100, `a lifetime-average share, not a raw counter: ${state.cpuPct}`);
});

test('processState asks ps once with the 2000 ms deadline on darwin', async () => {
  const seen = [];
  const state = await procInfo.processState(4242, {
    platform: 'darwin',
    run: async (file, args, options) => {
      seen.push({ file, args, options });
      return { stdout: 'S+\t12.5\n' };
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].file, 'ps');
  assert.deepEqual(seen[0].args, ['-o', 'stat=,pcpu=', '-p', '4242']);
  assert.equal(seen[0].options.timeout, 2000);
  assert.equal(seen[0].options.encoding, 'utf8');
  assert.deepEqual(state, { stat: 'S+', cpuPct: 12.5 });
});

test('processState never throws: a collected pid, an unsupported platform or a failed read is an empty reading', async () => {
  const gone = async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
  assert.deepEqual(await procInfo.processState(0, { platform: 'linux', readFile: gone }), { stat: '', cpuPct: 0 }, 'no pid');
  assert.deepEqual(await procInfo.processState(-1, { platform: 'linux', readFile: gone }), { stat: '', cpuPct: 0 }, 'no pid');
  assert.deepEqual(await procInfo.processState(1.5, { platform: 'linux', readFile: gone }), { stat: '', cpuPct: 0 }, 'no pid');
  assert.deepEqual(await procInfo.processState(999_999_999, { platform: 'linux', readFile: gone }), { stat: '', cpuPct: 0 }, 'a collected pid is "no reading"');
  assert.deepEqual(await procInfo.processState(1, { platform: 'linux', readFile: async () => 'garbage' }), { stat: '', cpuPct: 0 }, 'an unparseable entry is "no reading"');
  assert.deepEqual(await procInfo.processState(1, { platform: 'win32' }), { stat: '', cpuPct: 0 }, 'no probe on an unsupported platform');
  assert.deepEqual(await procInfo.processState(1, { platform: 'darwin', run: async () => { throw new Error('ps: no such process'); } }), { stat: '', cpuPct: 0 });
});

test('a tracker with no injected read decorates its row from the platform seam', async () => {
  if (process.platform !== 'linux') return; // this case reads /proc; the darwin ps arm is covered above
  let clock = START;
  const rows = [];
  const armed = [];
  const tracker = createAgentSilenceTracker({
    now: () => clock,
    setTimer(callback) { armed.push(callback); return armed.length; },
    clearTimer() {},
    record: (sessionId, event, details) => rows.push({ sessionId, event, details }),
  });
  const session = makeSession({ ptyProcess: { pid: process.pid, cols: 177, rows: 47 } });
  tracker.noteInputWritten(session.id, session, { at: clock, classes: ['printable'], typing: true });
  clock += SILENCE_MS;
  armed.shift()(); // fire the 3000 ms arm
  // waitFor's own hang guard, never a shorter deadline: a slow host must not turn a wait into
  // a verdict.
  await waitFor(() => rows.length === 1, { label: "the row's process read lands" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, EVENT_SILENT);
  assert.equal(rows[0].details.agentPid, process.pid);
  assert.match(rows[0].details.agentStat, /^[A-Z]/, "the row carries this process's real state letter");
  assert.ok(rows[0].details.agentCpuPct >= 0);
  tracker.dispose(session.id);
});
