'use strict';

// packages/shared/platform/main-thread-evidence.js -- the Linux /proc readers a watchdog worker uses to say
// WHY the main thread stalled. Every reader takes its `readFile` as an argument, so these cases run
// over an in-memory /proc this test owns and never read the host's.
//
// None of the exports takes a platform: the module is Linux-only by construction (its callers gate on
// the platform), so platform-seam-coverage needs one call per export, which this file provides.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  readProc,
  parseThreadStat,
  parseSchedstat,
  parsePsi,
  linuxMainEvidence,
  linuxStallEvidence,
  readMainThreadEvidence,
} = require('../../packages/shared/platform/main-thread-evidence.js');

const FIXTURE_PID = 4242;
const FIXTURE_CHILD = 4343;
const TASK = `/proc/${FIXTURE_PID}/task/${FIXTURE_PID}`;

// Counted from the LAST ')': the state is proc(5) field 3 and majflt is field 12.
const STAT_ROW = `${FIXTURE_PID} (node (main)) D 1 ${FIXTURE_PID} ${FIXTURE_PID} 0 -1 0 0 0 17 0 0 0 20 0 1 0\n`;
const PSI_CPU = 'some avg10=1.50 avg60=0.40 avg300=0.10 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
const PSI_IO = 'some avg10=9.00 avg60=1.00 avg300=0.20 total=456\nfull avg10=4.25 avg60=0.50 avg300=0.10 total=789\n';
const PSI_MEM = 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.75 avg60=0.00 avg300=0.00 total=1\n';

function fakeProc(files) {
  return (file) => {
    if (Object.prototype.hasOwnProperty.call(files, file)) return files[file];
    const err = new Error(`ENOENT: ${file}`);
    err.code = 'ENOENT';
    throw err;
  };
}

function fullTree() {
  return fakeProc({
    [`${TASK}/wchan`]: 'futex_wait_queue\n',
    [`${TASK}/children`]: `${FIXTURE_CHILD}\n`,
    [`/proc/${FIXTURE_CHILD}/cmdline`]: 'git\0status\0',
    [`${TASK}/stat`]: STAT_ROW,
    [`${TASK}/schedstat`]: '1000 2500000 7\n',
    '/proc/pressure/cpu': PSI_CPU,
    '/proc/pressure/io': PSI_IO,
    '/proc/pressure/memory': PSI_MEM,
  });
}

test('readProc returns the text, or null when the path cannot be read', () => {
  const readFile = fakeProc({ '/proc/x': 'value' });
  assert.equal(readProc(readFile, '/proc/x'), 'value');
  assert.equal(readProc(readFile, '/proc/missing'), null);
});

test('parseThreadStat counts fields from the last ")" so a comm with brackets still parses', () => {
  assert.deepEqual(parseThreadStat(STAT_ROW), { state: 'D', majflt: 17 });
  assert.equal(parseThreadStat(null), null);
  assert.equal(parseThreadStat('no brackets here'), null);
});

test('parseSchedstat reads the run-queue wait (field 2) in nanoseconds', () => {
  assert.equal(parseSchedstat('1000 2500000 7\n'), 2500000);
  assert.equal(parseSchedstat(null), null);
  assert.equal(parseSchedstat('1000\n'), null);
});

test('parsePsi reads avg10 of the named line only', () => {
  assert.equal(parsePsi(PSI_IO, 'some'), 9);
  assert.equal(parsePsi(PSI_IO, 'full'), 4.25);
  assert.equal(parsePsi(null, 'some'), null);
  assert.equal(parsePsi('garbage', 'full'), null);
});

test('linuxMainEvidence names state, wchan, run delay, majflt, pressure and children', () => {
  assert.deepEqual(linuxMainEvidence(FIXTURE_PID, fullTree()), {
    state: 'D',
    wchan: 'futex_wait_queue',
    runDelayNs: 2500000,
    majflt: 17,
    psi: { cpuSome10: 1.5, ioFull10: 4.25, memFull10: 0.75 },
    children: [{ pid: FIXTURE_CHILD, cmd: 'git status' }],
  });
  // Every read failing -- or no reader at all -- yields null, never a throw.
  assert.equal(linuxMainEvidence(FIXTURE_PID, fakeProc({})), null);
  assert.equal(linuxMainEvidence(FIXTURE_PID, null), null);
});

test('linuxStallEvidence turns the start/end pair into deltas and omits a field it cannot pair', () => {
  const start = { state: 'D', wchan: 'futex_wait_queue', runDelayNs: 1000000, majflt: 5, psi: { cpuSome10: 1 } };
  const end = { runDelayNs: 3500000, majflt: 9 };
  assert.deepEqual(linuxStallEvidence(start, end), {
    state: 'D',
    wchan: 'futex_wait_queue',
    runDelayMs: 2.5,
    majflt: 4,
    psi: { cpuSome10: 1 },
  });
  assert.deepEqual(linuxStallEvidence({ runDelayNs: 1 }, {}), null);
  assert.equal(linuxStallEvidence(null, null), null);
});

test('readMainThreadEvidence reports the run delay in ms and leaves the children out', () => {
  assert.deepEqual(readMainThreadEvidence(FIXTURE_PID, fullTree()), {
    state: 'D',
    wchan: 'futex_wait_queue',
    runDelayMs: 2.5,
    majflt: 17,
    psi: { cpuSome10: 1.5, ioFull10: 4.25, memFull10: 0.75 },
  });
  assert.equal(readMainThreadEvidence(FIXTURE_PID, fakeProc({})), null);
  assert.equal(readMainThreadEvidence(FIXTURE_PID, 'not a function'), null);
});

// The process's VmSwap comes from /proc/<pid>/status, and
// linuxStallEvidence carries the END sample's level (a level, not a count of work during the stall).
const STATUS_SWAPPY = 'Name:\tnode\nVmPeak:\t 4327576 kB\nVmSwap:\t  476444 kB\nVmRSS:\t 100000 kB\n';

test('VmSwap is parsed from /proc/<pid>/status into vmSwapKb, and omitted when unreadable', () => {
  const withStatus = (status) => {
    const files = {
      [`${TASK}/wchan`]: 'futex_wait_queue\n',
      [`${TASK}/stat`]: STAT_ROW,
      [`${TASK}/schedstat`]: '1000 2500000 7\n',
      '/proc/pressure/cpu': PSI_CPU,
      '/proc/pressure/io': PSI_IO,
      '/proc/pressure/memory': PSI_MEM,
    };
    if (status !== undefined) files[`/proc/${FIXTURE_PID}/status`] = status;
    return fakeProc(files);
  };

  assert.equal(linuxMainEvidence(FIXTURE_PID, withStatus(STATUS_SWAPPY)).vmSwapKb, 476444, 'the fixture value');
  assert.equal(readMainThreadEvidence(FIXTURE_PID, withStatus(STATUS_SWAPPY)).vmSwapKb, 476444);

  // A status with no VmSwap line (a kernel that never swapped this process) -- and an unreadable
  // status -- both OMIT the field rather than reporting 0.
  assert.ok(!('vmSwapKb' in linuxMainEvidence(FIXTURE_PID, withStatus('Name:\tnode\n'))), 'no VmSwap line omits it');
  assert.ok(!('vmSwapKb' in linuxMainEvidence(FIXTURE_PID, withStatus(undefined))), 'an unreadable status omits it');

  // linuxStallEvidence carries the END sample's level only; the start sample is never consulted.
  const start = linuxMainEvidence(FIXTURE_PID, withStatus(undefined));
  const end = linuxMainEvidence(FIXTURE_PID, withStatus(STATUS_SWAPPY));
  assert.equal(linuxStallEvidence(start, end).vmSwapKb, 476444, 'the end sample names the process VmSwap');
  assert.ok(!('vmSwapKb' in linuxStallEvidence(end, start)), 'a swap-free end sample omits the field');
});
