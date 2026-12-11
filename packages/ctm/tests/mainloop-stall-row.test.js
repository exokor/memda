'use strict';

// The main-loop stall ROW.
//
// Before this, a main-thread stall reached disk only as a per-minute summary on a typing
// rollup (fact: a stall in a minute with no keystroke left no row at all), and the
// watchdog thread's own JSONL line held the gap at record time rather than the stall's true
// length (every one of 6,778 rows on one Linux box sat between 2,000 and 2,119 ms). Now the row is
// built by lib/mainloop-stall-row.js and written when the stall ENDS, so `blockedMs` is the
// stall itself, and it carries a cause class plus the Linux evidence behind it.
//
// Everything here is pure: an injected clock, fixture /proc text and an injected `readFile`
// spy. Nothing is spawned, nothing waits on a real duration, and no test writes
// process.env -- `stallInstance`/`stallPort` take the env object as an argument.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  STALL_SCHEMA,
  DEFAULT_ROWS_PER_HOUR,
  STALL_LOG_FILE,
  classifyStall,
  buildStallRow,
  createHourlyCap,
  stallInstance,
  stallLogPath,
  stallPort,
} = require('../lib/mainloop-stall-row');
const { createWatchdogTicker, linuxMainEvidence, linuxStallEvidence } = require('../workers/watchdog-worker');

const T0 = 1_800_000_000_000; // fixed fake epoch, and exactly an hour boundary (see the cap tests)
const PID = 4242;

// ------------------------------------------------------------------------------------------
// Fixture seam: `fs.readFileSync` over a fixed path -> contents map. An unlisted path throws
// ENOENT, exactly like a kernel without that file. Every call is recorded so a test can assert
// that a non-Linux platform reads nothing at all.
// ------------------------------------------------------------------------------------------
function fakeProc(files = {}) {
  const calls = [];
  const readFile = (file) => {
    calls.push(file);
    if (Object.prototype.hasOwnProperty.call(files, file)) return files[file];
    const err = new Error(`ENOENT: no such file or directory, open '${file}'`);
    err.code = 'ENOENT';
    throw err;
  };
  return { readFile, calls };
}

// `/proc/<pid>/task/<tid>/stat` (proc(5) numbering): field 3 is the state and field 12 the major
// fault count. `_parseThreadStat` counts the fields after the LAST ')', so fields[0] is field 3
// and fields[9] is field 12.
function statLine({ pid = PID, state = 'S', majflt = 0 } = {}) {
  return `${pid} (node) ${state} 1 4242 4242 0 -1 4194560 1000 0 ${majflt} 0 0 0 0 0 20 0 1 0 12345 0 0 0`;
}

// `/proc/<pid>/task/<tid>/schedstat`: field 2 (index 1) is the run-queue wait, in ns.
function schedstatLine({ cpuNs = 1_000_000, runDelayNs = 0, slices = 5 } = {}) {
  return `${cpuNs} ${runDelayNs} ${slices}\n`;
}

const PSI_CPU = 'some avg10=1.25 avg60=0.50 avg300=0.10 total=12345\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
const PSI_IO = 'some avg10=0.10 avg60=0.05 avg300=0.01 total=100\nfull avg10=0.42 avg60=0.20 avg300=0.05 total=42\n';

function taskPath(suffix) {
  return `/proc/${PID}/task/${PID}/${suffix}`;
}

// A full, healthy /proc snapshot: the main thread runnable, no faults, no run-queue delay.
function procFixtures(overrides = {}) {
  return {
    [taskPath('stat')]: statLine(),
    [taskPath('schedstat')]: schedstatLine(),
    '/proc/pressure/cpu': PSI_CPU,
    '/proc/pressure/io': PSI_IO,
    ...overrides,
  };
}

// The row's `linux` object, exactly as the worker builds it: a start snapshot and an end snapshot
// collapsed by linuxStallEvidence. A null start or end is the "that whole read failed" case.
function linuxFor(startFiles, endFiles) {
  const start = startFiles ? linuxMainEvidence(PID, fakeProc(startFiles).readFile) : null;
  const end = endFiles ? linuxMainEvidence(PID, fakeProc(endFiles).readFile) : null;
  if (start === null && end === null) return null;
  return linuxStallEvidence(start, end);
}

// The flat sample classifyStall() takes. It is exactly the projection buildStallRow() makes off
// the row's `linux` object, written out here so the table drives classifyStall directly.
function sampleOf({ linux = null, blockedMs = 400, cpuFraction = 0, suspended = false } = {}) {
  return {
    suspended,
    state: linux ? linux.state : undefined,
    wchan: linux ? linux.wchan : undefined,
    majflt: linux ? linux.majflt : undefined,
    runDelayMs: linux ? linux.runDelayMs : undefined,
    blockedMs,
    cpuFraction,
  };
}

function blockedRow({ linux = null, blockedMs = 450, cpuFraction = 0, suspended = false } = {}) {
  return buildStallRow({
    role: 'ctm-server',
    instance: 'primary',
    port: 3456,
    pid: PID,
    startedAt: T0,
    endedAt: T0 + blockedMs,
    cpuFraction,
    linux,
    suspended,
  });
}

// ------------------------------------------------------------------------------------------
// The ticker seam: createWatchdogTicker() with a fake clock. `writeRecord` now receives the whole
// Row (it used to receive a duration), so `state.rows` is the row list.
// ------------------------------------------------------------------------------------------
function makeTicker(overrides = {}) {
  const state = { t: T0, wallMs: T0, cpuMs: 0, messages: [], rows: [] };
  const ticker = createWatchdogTicker({
    now: () => state.t,
    readHeartbeat: () => ({ wallMs: state.wallMs, cpuMs: state.cpuMs }),
    readOpStamp: () => ({ op: 'none', sessionId8: 'none', opStartedAtMs: 0 }),
    cpuMs: () => state.cpuMs,
    post: (msg) => state.messages.push(msg),
    writeRecord: (row) => state.rows.push(row),
    logPath: '/tmp/ctm-mainloop-stall-row/stalls.jsonl',
    platform: 'linux',
    pid: PID,
    intervalMs: 50,
    thresholdMs: 500,
    recordMs: 200,
    role: 'ctm-server',
    instance: 'primary',
    port: 3456,
    rowsPerHour: DEFAULT_ROWS_PER_HOUR,
    ...overrides,
  });
  return { state, ticker, of: (type) => state.messages.filter((msg) => msg.type === type) };
}

// One stall of `stallMs`, driven through the ticker: a healthy tick, the tick that first sees the
// stale heartbeat (the window opens), then the tick at which the main thread has caught up (the
// window closes and the row is written). The main thread is last alive at `startT` and resumes at
// `startT + stallMs`, so the row's blockedMs is exactly `stallMs`.
function runStall(h, startT, stallMs = 450) {
  h.state.wallMs = startT;
  h.state.t = startT;
  h.ticker.tick();
  h.state.t = startT + stallMs;
  h.ticker.tick();
  h.state.wallMs = startT + stallMs;
  h.state.t = startT + stallMs + 50;
  h.ticker.tick();
}

// ==========================================================================================
// Threshold and duration
// ==========================================================================================

test('a simulated 450 ms stall yields exactly one row, with blockedMs 450, written at stall end', () => {
  const h = makeTicker();

  h.ticker.tick(); // healthy: heartbeat T0, lastTickAt T0
  h.state.t = T0 + 450; // the main thread has not stamped since T0
  h.ticker.tick(); // gap 450 >= 200: the window opens — nothing is written yet
  assert.equal(h.state.rows.length, 0, 'evidence is captured at the threshold; the ROW waits for the stall to end');

  h.state.wallMs = T0 + 450; // the main thread resumed at T0 + 450
  h.state.t = T0 + 500;
  h.ticker.tick(); // gap 50 < 200: the window closes and the row is written

  assert.equal(h.state.rows.length, 1, 'exactly one row for the stall');
  const row = h.state.rows[0];
  assert.equal(row.blockedMs, 450, 'blockedMs is the stall itself, not the gap at record time');
  assert.equal(row.startedAt, T0, 'startedAt is the last main-thread stamp before the stall');
  assert.equal(row.endedAt, T0 + 450, 'endedAt is the main thread resume stamp');
  assert.equal(row.pid, PID);
  assert.equal(row.role, 'ctm-server');
  assert.equal(row.instance, 'primary');
  assert.equal(row.port, 3456);

  const posted = h.of('stall-row');
  assert.equal(posted.length, 1, 'the row is posted to the main thread for the diagnostic write');
  assert.deepEqual(posted[0].row, row);
  assert.equal(h.of('stall-end').length, 0, 'a 450 ms gap never reaches the 500 ms stall latch');
});

test('a simulated 150 ms stall yields no row', () => {
  const h = makeTicker();
  h.ticker.tick();
  h.state.t = T0 + 150;
  h.ticker.tick(); // gap 150 < 200: below the record threshold
  h.state.wallMs = T0 + 150;
  h.state.t = T0 + 200;
  h.ticker.tick();

  assert.equal(h.state.rows.length, 0, 'nothing under recordMs is rowed');
  assert.equal(h.of('stall-row').length, 0);
});

test('a stall that jumps straight past the 500 ms latch is still rowed (once)', () => {
  const h = makeTicker();
  h.ticker.tick();
  h.state.t = T0 + 900; // past BOTH thresholds in one tick
  h.ticker.tick();
  assert.equal(h.of('stall-start').length, 1, 'the 500 ms stall latch fires as before');
  h.state.wallMs = T0 + 900;
  h.state.t = T0 + 950;
  h.ticker.tick();

  assert.equal(h.state.rows.length, 1, 'the row is not skipped just because the latch fired');
  assert.equal(h.state.rows[0].blockedMs, 900);
  assert.equal(h.of('stall-row').length, 1, 'and it is written exactly once');
});

test('the row carries its schema keys, in order, with the fields pinned', () => {
  const row = blockedRow({ linux: linuxFor(procFixtures(), procFixtures()) });
  assert.deepEqual(Object.keys(row), [
    'schema', 'role', 'instance', 'port', 'pid', 'startedAt', 'endedAt', 'blockedMs', 'cpuFraction',
    'op', 'class', 'stack', 'captureLagMs', 'lateCapture', 'linux', 'suppressed', 'suppressedMs',
  ]);
  assert.equal(row.schema, STALL_SCHEMA);
  assert.equal(row.stack, null, 'stack capture is out of scope here');
  assert.equal(row.captureLagMs, null);
  assert.equal(row.lateCapture, false);
  assert.equal(row.suppressed, 0);
  assert.equal(row.suppressedMs, 0, 'no suppressed rows -> no suppressed blocked time');
  assert.equal(row.op, '', 'no op table is passed to the server watchdog (see the report)');
});

// ==========================================================================================
// The hourly cap
// ==========================================================================================

test('500 stalls inside one hour yield 120 rows; the next hour\'s first row has suppressed 380', () => {
  const cap = createHourlyCap({ limit: 120 });
  let admitted = 0;
  for (let i = 0; i < 500; i += 1) {
    if (cap.admit(T0 + i * 1000).ok) admitted += 1;
  }
  assert.equal(admitted, 120, 'at most 120 rows per process per hour');
  assert.deepEqual(cap.state(), { hourStart: T0, admitted: 120, skipped: 380, skippedMs: 0, limit: 120 });

  const first = cap.admit(T0 + 3_600_000, 250);
  assert.equal(first.ok, true, 'the budget resets in the new hour');
  assert.equal(first.suppressed, 380, 'the first row after suppression carries how many the cap swallowed');
  assert.equal(first.suppressedMs, 0, 'no blockedMs was passed on those dropped rows, so their sum is 0');
  assert.equal(cap.admit(T0 + 3_600_001, 250).suppressed, 0, 'only the first row of the hour reports the skip count');
});

// The cap drops ROWS; the count alone hides how much blocked time they held.
test('dropping rows of 400, 500 and 600 ms leaves the next admitted row suppressedMs 1500', () => {
  const cap = createHourlyCap({ limit: 1 });
  assert.equal(cap.admit(T0, 300).ok, true, 'the first row of the hour is admitted');
  assert.equal(cap.admit(T0 + 1000, 400).ok, false); // dropped, 400 ms
  assert.equal(cap.admit(T0 + 2000, 500).ok, false); // dropped, 500 ms
  assert.equal(cap.admit(T0 + 3000, 600).ok, false); // dropped, 600 ms
  assert.deepEqual(cap.state(), { hourStart: T0, admitted: 1, skipped: 3, skippedMs: 1500, limit: 1 });

  const next = cap.admit(T0 + 3_600_000, 200);
  assert.equal(next.ok, true);
  assert.equal(next.suppressed, 3, 'the count of dropped rows is unchanged');
  assert.equal(next.suppressedMs, 1500, 'and the summed blockedMs of those dropped rows rides beside it');
  assert.equal(cap.admit(T0 + 3_600_001, 200).suppressedMs, 0, 'only the first row of the hour reports it');

  // A dropped row with no blockedMs contributes nothing to the sum (never NaN).
  const bare = createHourlyCap({ limit: 1 });
  bare.admit(T0, 100);
  bare.admit(T0 + 1000);
  assert.equal(bare.admit(T0 + 3_600_000, 100).suppressedMs, 0);
});

test('the cap drops the over-limit stall and the next hour\'s first row records it', () => {
  const h = makeTicker({ rowsPerHour: 2 });

  runStall(h, T0, 450);
  runStall(h, T0 + 1000, 450);
  assert.equal(h.state.rows.length, 2, 'two rows fit in the hour');
  runStall(h, T0 + 2000, 450); // over the cap: dropped, and counted
  assert.equal(h.state.rows.length, 2, 'a row over the cap is dropped, never rewritten');
  assert.equal(h.of('stall-row').length, 2);

  // Walk to the next hour in sub-suspension steps, so no tick reads the walk itself as a freeze.
  h.state.wallMs = T0 + 3_600_000;
  h.state.t = T0 + 3_600_000;
  h.ticker.tick();
  runStall(h, T0 + 3_600_050, 450);

  assert.equal(h.state.rows.length, 3, 'the new hour admits again');
  assert.equal(h.state.rows[2].suppressed, 1, 'and its first row says what the cap swallowed');
  assert.equal(h.state.rows[2].suppressedMs, 450, 'and the blockedMs of the dropped 450 ms stall');
});

// ==========================================================================================
// Instance separation
// ==========================================================================================

test('DEV_CTM_PORT names the instance dev and moves the JSONL under the data directory', () => {
  const env = { DEV_CTM_PORT: '3458' };
  assert.equal(stallInstance(env), 'dev');
  assert.equal(stallInstance({ NODE_TEST_CONTEXT: '1' }), 'test');
  assert.equal(stallInstance({ CTM_TEST_HERMETIC: '1' }), 'test');
  assert.equal(stallInstance({}), 'primary');
  assert.equal(stallInstance({ DEV_CTM_PORT: '3458', NODE_TEST_CONTEXT: '1' }), 'dev', 'dev wins over the runner');

  const logDir = '/home/someone/.memda/logs';
  const dataDir = '/home/someone/.memda/data/ctm-dev';
  const devPath = stallLogPath({ instance: stallInstance(env), dataDir, logDir });
  assert.equal(devPath, `${dataDir}/logs/${STALL_LOG_FILE}`);
  assert.ok(devPath.startsWith(dataDir), 'a dev instance keeps its rows under its own data directory');
  assert.equal(stallLogPath({ instance: 'test', dataDir, logDir }), `${dataDir}/logs/${STALL_LOG_FILE}`);
  assert.equal(
    stallLogPath({ instance: 'primary', dataDir, logDir }),
    `${logDir}/${STALL_LOG_FILE}`,
    'only the primary instance writes the shared log directory',
  );

  const row = buildStallRow({ instance: stallInstance(env), port: stallPort(env), startedAt: T0, endedAt: T0 + 300 });
  assert.equal(row.instance, 'dev');
  assert.equal(row.port, 3458, 'the port comes from the environment too');
  assert.equal(stallPort({}), 3456, 'with no port in the environment the default CTM port is named');
});

test('a row started with an unknown instance name degrades to primary', () => {
  assert.equal(buildStallRow({ instance: 'staging' }).instance, 'primary');
  assert.equal(buildStallRow({}).instance, 'primary');
});

// ==========================================================================================
// classifyStall, every class, from fixture /proc text
// ==========================================================================================

test('classifyStall resolves every class from fixture /proc text, first match wins', () => {
  const steady = (overrides) => {
    const files = procFixtures(overrides);
    return linuxFor(files, files);
  };
  const cases = [
    {
      name: 'suspended',
      sample: sampleOf({ blockedMs: 117_000, cpuFraction: 0.01, suspended: true }),
      want: 'suspended',
    },
    {
      name: 'stopped',
      sample: sampleOf({ linux: steady({ [taskPath('stat')]: statLine({ state: 'T' }) }), blockedMs: 400 }),
      want: 'stopped',
    },
    {
      name: 'page-in (major fault delta)',
      sample: sampleOf({
        linux: linuxFor(
          procFixtures({ [taskPath('stat')]: statLine({ majflt: 4 }) }),
          procFixtures({ [taskPath('stat')]: statLine({ majflt: 9 }) }),
        ),
        blockedMs: 400,
      }),
      want: 'page-in',
    },
    {
      name: 'page-in (folio wait channel)',
      sample: sampleOf({ linux: steady({ [taskPath('wchan')]: 'folio_wait_bit_common' }), blockedMs: 400 }),
      want: 'page-in',
    },
    {
      name: 'io-wait',
      sample: sampleOf({ linux: steady({ [taskPath('stat')]: statLine({ state: 'D' }) }), blockedMs: 400 }),
      want: 'io-wait',
    },
    {
      name: 'runqueue',
      sample: sampleOf({
        linux: linuxFor(
          procFixtures({ [taskPath('schedstat')]: schedstatLine({ runDelayNs: 1_000_000_000 }) }),
          procFixtures({ [taskPath('schedstat')]: schedstatLine({ runDelayNs: 1_500_000_000 }) }),
        ),
        blockedMs: 700, // 500 ms of run-queue wait >= 0.5 * 700
      }),
      want: 'runqueue',
    },
    {
      name: 'js-sync',
      sample: sampleOf({ linux: steady({}), blockedMs: 400, cpuFraction: 0.9 }),
      want: 'js-sync',
    },
    {
      name: 'syscall-other',
      sample: sampleOf({ linux: steady({ [taskPath('wchan')]: 'anon_pipe_read' }), blockedMs: 400 }),
      want: 'syscall-other',
    },
    {
      name: 'unknown (nothing readable)',
      sample: sampleOf({ linux: null, blockedMs: 400 }),
      want: 'unknown',
    },
    {
      name: 'unknown (no wait channel named)',
      sample: sampleOf({ linux: steady({ [taskPath('wchan')]: '0' }), blockedMs: 400 }),
      want: 'unknown',
    },
    {
      name: 'unknown (runnable with no run-queue delay and no CPU)',
      sample: sampleOf({ linux: steady({ [taskPath('wchan')]: '0' }), blockedMs: 400, cpuFraction: 0.05 }),
      want: 'unknown',
    },
  ];

  for (const testCase of cases) {
    assert.equal(
      classifyStall(testCase.sample),
      testCase.want,
      `class for ${testCase.name}`,
    );
  }

  // The rules are ordered, so a later rule never overrides an earlier one: a stopped thread that
  // is also off-CPU is 'stopped', not 'js-sync', and a folio wait beats a low CPU fraction.
  assert.equal(
    classifyStall(sampleOf({ linux: steady({ [taskPath('stat')]: statLine({ state: 'T' }) }), blockedMs: 400, cpuFraction: 0.99 })),
    'stopped',
  );
  assert.equal(
    classifyStall(sampleOf({ linux: steady({ [taskPath('wchan')]: 'folio_wait_bit_common' }), blockedMs: 400, cpuFraction: 0.99 })),
    'page-in',
  );

  // ...and buildStallRow is what feeds classifyStall, so the class lands on the row too.
  assert.equal(blockedRow({ linux: steady({ [taskPath('wchan')]: '0' }), cpuFraction: 0.95 }).class, 'js-sync');
  assert.equal(blockedRow({ linux: steady({ [taskPath('wchan')]: 'wait_woken' }) }).class, 'syscall-other');
});

test('linuxStallEvidence turns the start/end snapshots into deltas and carries the moment', () => {
  const linux = linuxFor(
    procFixtures({
      [taskPath('stat')]: statLine({ state: 'D', majflt: 3 }),
      [taskPath('schedstat')]: schedstatLine({ runDelayNs: 2_000_000 }),
      [taskPath('wchan')]: 'rpc_wait_bit_killable',
    }),
    procFixtures({
      [taskPath('stat')]: statLine({ state: 'S', majflt: 7 }),
      [taskPath('schedstat')]: schedstatLine({ runDelayNs: 52_000_000 }),
      [taskPath('wchan')]: 'rpc_wait_bit_killable',
    }),
  );

  assert.equal(linux.state, 'D', 'the state describes the moment the stall opened');
  assert.equal(linux.wchan, 'rpc_wait_bit_killable');
  assert.equal(linux.majflt, 4, 'counts are deltas over the stall');
  assert.equal(linux.runDelayMs, 50, 'run-queue wait is reported in ms');
  assert.deepEqual(linux.psi, { cpuSome10: 1.25, ioFull10: 0.42 }, 'pressure is carried as read');
});

// ==========================================================================================
// swap-in: the class a heap swap-in used to hide inside
// ==========================================================================================

// /proc/<pid>/status: the process's swapped-out memory, in kB.
const STATUS_SWAPPY = 'Name:\tnode\nVmPeak:\t 4327576 kB\nVmSwap:\t  476444 kB\n';

test('a major fault while the process holds swapped pages classifies as swap-in', () => {
  assert.equal(
    classifyStall({ blockedMs: 500, majflt: 3, vmSwapKb: 1024, wchan: 'folio_wait_bit_common' }),
    'swap-in',
  );
  assert.equal(
    classifyStall({ blockedMs: 500, majflt: 3, vmSwapKb: 0, wchan: 'folio_wait_bit_common' }),
    'page-in',
  );
  assert.equal(classifyStall({ blockedMs: 500, majflt: 2, vmSwapKb: 512, cpuFraction: 0.9 }), 'swap-in');
  assert.equal(classifyStall({ blockedMs: 500, majflt: 0, vmSwapKb: 512, cpuFraction: 0.9 }), 'js-sync');

  // swap-in needs BOTH halves: swapped pages with no fault are unchanged, and a fault with no
  // vmSwapKb at all keeps the old page-in answer.
  assert.equal(classifyStall({ blockedMs: 500, majflt: 0, vmSwapKb: 512, wchan: 'wait_woken' }), 'syscall-other');
  assert.equal(classifyStall({ blockedMs: 500, majflt: 3, wchan: 'folio_wait_bit_common' }), 'page-in');

  // The suspension and stop rules still outrank swap-in (rule order is preserved).
  assert.equal(classifyStall({ blockedMs: 500, majflt: 3, vmSwapKb: 1024, suspended: true }), 'suspended');
  assert.equal(classifyStall({ blockedMs: 500, majflt: 3, vmSwapKb: 1024, state: 'T' }), 'stopped');
});

test('buildStallRow carries linux.vmSwapKb and the row classifies as swap-in', () => {
  const swappy = linuxFor(
    procFixtures({ [taskPath('stat')]: statLine({ majflt: 0 }) }),
    procFixtures({ [taskPath('stat')]: statLine({ majflt: 2 }), [`/proc/${PID}/status`]: STATUS_SWAPPY }),
  );
  assert.equal(swappy.vmSwapKb, 476444, 'the evidence carries the process VmSwap');
  const row = blockedRow({ linux: swappy, blockedMs: 500 });
  assert.equal(row.linux.vmSwapKb, 476444, 'the row carries it on its linux object');
  assert.equal(row.class, 'swap-in');

  // Without a readable status the field is absent and the fault is booked page-in, exactly as before.
  const plain = linuxFor(
    procFixtures({ [taskPath('stat')]: statLine({ majflt: 0 }) }),
    procFixtures({ [taskPath('stat')]: statLine({ majflt: 2 }) }),
  );
  assert.ok(!('vmSwapKb' in plain), 'no status read means no vmSwapKb');
  assert.equal(blockedRow({ linux: plain, blockedMs: 500 }).class, 'page-in');
});

// ==========================================================================================
// A failed /proc read omits its own field and never throws
// ==========================================================================================

test('every single /proc read failure omits that field and still classifies; nothing throws', () => {
  const full = procFixtures({ [taskPath('wchan')]: 'anon_pipe_read' });
  // Path -> the linux fields that read feeds. A field whose only source failed must be absent,
  // never present-and-guessed; every other field survives.
  const fields = {
    [taskPath('stat')]: ['state', 'majflt'],
    [taskPath('schedstat')]: ['runDelayMs'],
    [taskPath('wchan')]: ['wchan'],
    '/proc/pressure/cpu': [],
    '/proc/pressure/io': [],
  };

  for (const missing of Object.keys(full)) {
    const files = { ...full };
    delete files[missing];
    const linux = linuxFor(files, files);
    assert.ok(linux, `linux evidence survives the loss of ${missing}`);

    for (const field of fields[missing]) {
      assert.ok(!(field in linux), `${field} is omitted when ${missing} is unreadable`);
    }
    // The pressure files contribute one psi key each; losing one drops only that key.
    if (missing === '/proc/pressure/cpu') assert.deepEqual(linux.psi, { ioFull10: 0.42 });
    if (missing === '/proc/pressure/io') assert.deepEqual(linux.psi, { cpuSome10: 1.25 });

    let row;
    assert.doesNotThrow(() => {
      row = blockedRow({ linux, blockedMs: 400 });
    }, `a row is still built without ${missing}`);
    // With the wait channel gone there is nothing left to name, so the class is unknown; every
    // other single failure still classifies from what is left.
    const want = missing === taskPath('wchan') ? 'unknown' : 'syscall-other';
    assert.equal(row.class, want, `the class comes from what is left (${missing} missing)`);
  }

  // The stat file carries TWO fields: losing it drops state and majflt together, and the class
  // then falls back to the wait channel rather than throwing.
  const noStat = { ...full };
  delete noStat[taskPath('stat')];
  const isoLinux = linuxFor(noStat, noStat);
  assert.equal(isoLinux.state, undefined);
  assert.equal(isoLinux.majflt, undefined);
  assert.equal(isoLinux.wchan, 'anon_pipe_read');
  assert.equal(blockedRow({ linux: isoLinux, blockedMs: 400 }).class, 'syscall-other');
});

test('a total /proc failure gives a row with linux null, and the metrics still classify', () => {
  const readFile = () => { throw new Error('EACCES: permission denied'); };
  assert.equal(linuxMainEvidence(PID, readFile), null);

  const row = blockedRow({ linux: null, blockedMs: 400, cpuFraction: 0.8 });
  assert.equal(row.linux, null, 'unreadable /proc means no linux object, never a partial guess');
  assert.equal(row.class, 'js-sync', 'the CPU fraction still classifies the stall');
  assert.equal(blockedRow({ linux: null, blockedMs: 400 }).class, 'unknown');
});

test('a /proc read that throws a non-Error is handled the same way', () => {
  assert.doesNotThrow(() => linuxMainEvidence(PID, () => { throw 'not an Error'; }));
  assert.equal(linuxMainEvidence(PID, () => { throw 'not an Error'; }), null);
  assert.equal(linuxMainEvidence(PID, null), null, 'a non-function reader degrades to null');
});

test('the ticker survives a total /proc failure and still writes the row', () => {
  const h = makeTicker({ readFile: () => { throw new Error('EACCES: permission denied'); } });
  assert.doesNotThrow(() => runStall(h, T0, 450));
  assert.equal(h.state.rows.length, 1);
  assert.equal(h.state.rows[0].blockedMs, 450);
  assert.equal(h.state.rows[0].linux, null);
  assert.equal(h.state.rows[0].class, 'unknown');
});

// ==========================================================================================
// Non-Linux reads nothing at all
// ==========================================================================================

test('on a non-Linux platform the row has linux null and no /proc reader is ever called', () => {
  for (const platform of ['darwin', 'win32']) {
    const proc = fakeProc(procFixtures());
    const h = makeTicker({ platform, readFile: proc.readFile });

    runStall(h, T0, 450);

    assert.equal(proc.calls.length, 0, `no /proc path is read on ${platform}`);
    assert.equal(h.state.rows.length, 1);
    assert.equal(h.state.rows[0].linux, null, `linux is null off Linux (${platform})`);
  }

  // Positive control: on linux the same harness DOES read /proc, so the assertion above is not
  // passing because the reader was never wired up.
  const proc = fakeProc(procFixtures());
  const h = makeTicker({ platform: 'linux', readFile: proc.readFile });
  runStall(h, T0, 450);
  assert.ok(proc.calls.length > 0, 'the linux path reads /proc');
  assert.ok(h.state.rows[0].linux, 'and the evidence lands on the row');
});

// ==========================================================================================
// The runtime knobs the worker and the server pass
// ==========================================================================================

test('the record threshold is independent of the stall latch, with a 100 ms floor', () => {
  const h = makeTicker({ recordMs: 100 });
  h.ticker.tick();
  h.state.t = T0 + 120; // under the 500 ms latch, over the 100 ms record threshold
  h.ticker.tick();
  h.state.wallMs = T0 + 120;
  h.state.t = T0 + 170;
  h.ticker.tick();

  assert.equal(h.state.rows.length, 1, 'a 120 ms stall is rowed when recordMs is 100');
  assert.equal(h.state.rows[0].blockedMs, 120);
  assert.equal(h.of('stall-start').length, 0, 'the 500 ms console latch is untouched');
});

test('buildStallRow never reports a negative duration', () => {
  assert.equal(buildStallRow({ startedAt: T0 + 10, endedAt: T0 }).blockedMs, 0);
  assert.equal(buildStallRow({ startedAt: T0, endedAt: T0 }).class, 'unknown');
});
