'use strict';

// A `(file)` ledger row for the
// file must excuse EVERY file-level FAIL class classifyAttempt can reach -- a timeout
// kill, an exit-hang, a crash/spawn error, zero TAP records, an unattributable stream,
// or a nonzero exit with all-ok records -- not just a named `not ok` record. `(exit-hang)`
// is the NARROWER sentinel: it excuses only an exit-hang attempt. Release mode forbids
// quarantine acceptance for both. Before this fix, the `(file)` sentinel was applied only
// to individual records (classifyRecordFacts), so a ledger row for a file killed by the
// launcher's own ceiling was ignored and the run stayed FAIL.
//
// This file is deliberately separate from tests/test-process-launcher.test.js (a split
// entry already at its cap): one focused, process-free file for the classifyAttempt
// whole-file excuse. No spawn happens here -- every case injects its output facts.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { classifyAttempt } = require('../tools/test-process-launcher');
const { runProjectTestFiles } = require('../tools/test-runner-adapter');
const quarantineLib = require('../tools/quarantine-lib');

const FILE = 'tests/honour-file.test.js';

// All-ok TAP WITH a complete plan + footer: the attempt declared its whole plan, so
// `exitHang` is false even when the launcher still had to kill it at a ceiling.
function okTapWithSummary(count) {
  const body = Array.from({ length: count }, (_, i) => `ok ${i + 1} - case ${i + 1}`).join('\n');
  return ['TAP version 13', body, `1..${count}`, `# tests ${count}`, '# suites 0', `# pass ${count}`, '# fail 0',
    '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', ''].join('\n');
}

// All-ok TAP with NO plan and NO footer: the exit-hang shape (every record passed, the
// process never finished its own plan).
function okTapNoPlan(count) {
  const body = Array.from({ length: count }, (_, i) => `ok ${i + 1} - case ${i + 1}`).join('\n');
  return ['TAP version 13', body, ''].join('\n');
}

const entry = (file = FILE, name = '(file)') => ({
  file, test: name, owner: 'maintainer', evidence: 'wp-b2 fixture', created: '2026-11-24', expires: '2026-12-08',
});
const index = (...entries) => quarantineLib.buildQuarantineIndex(entries);

test('a `(file)` row excuses a TIMEOUT kill of a file whose records all passed -- QUARANTINED (dev)', () => {
  const result = classifyAttempt({
    mode: 'development',
    output: okTapWithSummary(3),
    exitCode: null,
    error: null,
    timedOut: true,
    file: FILE,
    rootDir: '.',
    quarantineIndex: index(entry()),
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.exitHang, false, 'a complete plan + footer is not an exit-hang');
  assert.equal(result.quarantined.length, 1);
  assert.deepEqual(
    { file: result.quarantined[0].file, test: result.quarantined[0].test, excusedBy: result.quarantined[0].excusedBy, failureClass: result.quarantined[0].failureClass },
    { file: FILE, test: '(file)', excusedBy: '(file)', failureClass: 'timeout' },
  );
 // Evidence is never suppressed: the records and the (empty) failed set are returned.
  assert.equal(result.records.length, 3);
  assert.deepEqual(result.failed, []);
});

test('a `(file)` row excuses an EXIT-HANG kill (all records ok, no plan) -- QUARANTINED', () => {
  const result = classifyAttempt({
    mode: 'development',
    output: okTapNoPlan(9),
    exitCode: null,
    error: null,
    timedOut: false,
    postTestStall: true,
    file: FILE,
    rootDir: '.',
    quarantineIndex: index(entry()),
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.exitHang, true, 'no plan + all-ok records => exitHang is still reported');
  assert.equal(result.records.length, 9);
  assert.equal(result.quarantined[0].test, '(file)');
  assert.equal(result.quarantined[0].excusedBy, '(file)');
  assert.equal(result.quarantined[0].failureClass, 'exit-hang');
});

test('release mode keeps both the timeout and the exit-hang a FAIL (`(file)` acceptance is dev-only)', () => {
  const timeout = classifyAttempt({
    mode: 'release', output: okTapWithSummary(2), exitCode: null, error: null, timedOut: true,
    file: FILE, rootDir: '.', quarantineIndex: index(entry()),
  });
  assert.equal(timeout.verdict, 'FAIL');
  assert.deepEqual(timeout.quarantined, []);

  const exitHang = classifyAttempt({
    mode: 'release', output: okTapNoPlan(2), exitCode: null, error: null, timedOut: false, postTestStall: true,
    file: FILE, rootDir: '.', quarantineIndex: index(entry()),
  });
  assert.equal(exitHang.verdict, 'FAIL');
  assert.deepEqual(exitHang.quarantined, []);
});

test('an `(exit-hang)` row does NOT excuse a zero-record timeout -- the sentinel is narrower', () => {
  const result = classifyAttempt({
    mode: 'development',
    output: 'TAP version 13\n',
    exitCode: null,
    error: null,
    timedOut: true,
    file: FILE,
    rootDir: '.',
    quarantineIndex: index(entry(FILE, '(exit-hang)')),
  });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.exitHang, false, 'zero records is not an exit-hang');
  assert.deepEqual(result.quarantined, []);
});

test('an `(exit-hang)` row does NOT excuse a timed-out file that HAD finished its own plan', () => {
  const result = classifyAttempt({
    mode: 'development',
    output: okTapWithSummary(2),
    exitCode: null,
    error: null,
    timedOut: true,
    file: FILE,
    rootDir: '.',
    quarantineIndex: index(entry(FILE, '(exit-hang)')),
  });
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.quarantined, []);
});

test('an `(exit-hang)` row DOES excuse an exit-hang attempt -- excusedBy names the narrower sentinel', () => {
  const result = classifyAttempt({
    mode: 'development',
    output: okTapNoPlan(4),
    exitCode: null,
    error: null,
    timedOut: false,
    postTestStall: true,
    file: FILE,
    rootDir: '.',
    quarantineIndex: index(entry(FILE, '(exit-hang)')),
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.exitHang, true);
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.quarantined[0].test, '(exit-hang)');
  assert.equal(result.quarantined[0].excusedBy, '(exit-hang)');
  assert.equal(result.quarantined[0].failureClass, 'exit-hang');
});

test('no quarantine row at all -- a timeout stays FAIL (unchanged)', () => {
  const result = classifyAttempt({
    mode: 'development', output: okTapWithSummary(2), exitCode: null, error: null, timedOut: true,
    file: FILE, rootDir: '.', quarantineIndex: index(),
  });
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.quarantined, []);
});

test('a `(file)` row for a DIFFERENT file does not excuse a timeout', () => {
  const result = classifyAttempt({
    mode: 'development', output: okTapWithSummary(2), exitCode: null, error: null, timedOut: true,
    file: FILE, rootDir: '.', quarantineIndex: index(entry('tests/other.test.js')),
  });
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.quarantined, []);
});

test('a `(file)` row excuses a spawn/CRASH error -- failureClass `error`', () => {
  const result = classifyAttempt({
    mode: 'development', output: '', exitCode: null, error: new Error('spawn ENOENT'),
    timedOut: false, file: FILE, rootDir: '.', quarantineIndex: index(entry()),
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.quarantined[0].failureClass, 'error');
});

test('a `(file)` row excuses a nonzero exit with all-ok records -- failureClass `exit-code`', () => {
  const result = classifyAttempt({
    mode: 'development', output: okTapWithSummary(2), exitCode: 1, error: null, timedOut: false,
    file: FILE, rootDir: '.', quarantineIndex: index(entry()),
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.quarantined[0].failureClass, 'exit-code');
});

test('a `(file)` row excuses zero TAP records -- failureClass `no-records`', () => {
  const result = classifyAttempt({
    mode: 'development', output: 'TAP version 13\n', exitCode: 1, error: null, timedOut: false,
    file: FILE, rootDir: '.', quarantineIndex: index(entry()),
  });
  assert.equal(result.verdict, 'QUARANTINED');
  assert.equal(result.quarantined[0].failureClass, 'no-records');
});

// ─── End-to-end through the REAL adapter + launcher (no real process spawned) ──────
// Same synthetic stall/close fixtures tests/test-runner-adapter.test.js uses: the child
// emits TAP records, never closes on its own, and the mock `kill` closes it on SIGTERM.
// `pid` 999999999 is outside any real process id space, so `safeKillTree` falls back to
// the mock's own `.kill()` -- no real process is ever signaled.
function makeStalledChildFactory({ onAttempt }) {
  let attempt = 0;
  return function spawnImpl(execPath, args, options) {
    attempt += 1;
    const child = new EventEmitter();
    child.pid = 999999999;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const behavior = onAttempt(attempt, options);
    child.kill = (signal) => { behavior.onSignal?.(signal, child, options); return true; };
    process.nextTick(() => { if (child.exitCode === null && child.signalCode === null) behavior.onSpawned?.(child); });
    return child;
  };
}

async function runThroughAdapter({ entries, emitRecords, mode = 'development', fileTimeoutMs = 20_000, processTimeoutMs = 20_250 }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-file-q-'));
  const testsDir = path.join(root, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(path.join(testsDir, 'hangs.test.js'), "const test = require('node:test');\ntest('leaves a live handle', () => {});\n");
  fs.writeFileSync(path.join(testsDir, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  fs.writeFileSync(path.join(testsDir, 'quarantine.json'), JSON.stringify({ entries }));
  const spawnImpl = makeStalledChildFactory({
    onAttempt: () => ({
      onSpawned(child) { if (emitRecords) child.stdout.emit('data', Buffer.from('TAP version 13\nok 1 - a\nok 2 - b\n')); },
      onSignal(signal, child, options) {
        if (signal === 'SIGUSR2') {
          const match = /--report-directory=(\S+)/.exec(options.env.NODE_OPTIONS || '');
          if (match) { fs.mkdirSync(match[1], { recursive: true }); fs.writeFileSync(path.join(match[1], 'report.json'), JSON.stringify({ libuv: [] })); }
        } else if (signal === 'SIGTERM' || signal === 'SIGKILL') {
          process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
        }
      },
    }),
  });
  try {
    return await runProjectTestFiles({
      noBroker: true, project: 'ctm', projectRoot: root, repoRoot: root, files: ['tests/hangs.test.js'],
      concurrency: 1, mode, runRoot: path.join(root, 'run'), resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'), flakyLedgerPath: path.join(root, 'flaky-ledger.jsonl'),
      streaksPath: path.join(root, 'streaks.json'), attempts: 2, tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH }, fileTimeoutMs, processTimeoutMs,
      postTestStallGraceMs: 100, reportGraceMs: 100, cancelGraceMs: 100, spawnImpl,
      execFileImpl: (file, args, options, callback) => {
        const tree = args.includes('pid=,ppid=,pgid=,stat=,etime=,command=');
        setImmediate(() => callback(null, tree
          ? '999999999 1 999999999 S 01:00 node --test hangs.test.js\n'
          : 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 1:00:00.00 fake\n'));
        return { on: () => {} };
      },
      sampleIdleCoresImpl: async () => 8, loadavgImpl: () => [0, 0, 0], quiet: true,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// This row is written to a real tests/quarantine.json and read by runProjectTestFiles, whose
// ledger load (tools/test-runner-adapter/parts/02-read-delegated.js:334 `loadQuarantine`) defaults
// `now` to the wall clock and takes no `now` argument -- so anchor the dates on the wall clock
// (created yesterday, expires in six days) rather than a literal that goes stale.
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

const adapterEntry = (name = '(file)') => ({
  file: 'tests/hangs.test.js', test: name, owner: 'example', evidence: 'wp-b2 e2e', created: day(-1), expires: day(+6),
});

test('e2e: an exit-hang file with a `(file)` row ends QUARANTINED at attempt 1 (no rerun, suite verdict not FAIL)', async () => {
  const receipt = await runThroughAdapter({ entries: [adapterEntry()], emitRecords: true });
  const row = receipt.result.tests[0];
  assert.equal(row.attempts[0].exitHang, true, 'attempt 1 is the exit-hang, judged on the decision-time text');
  assert.equal(row.attempts.length, 1, 'a quarantined attempt is terminal -- the `(file)` row is honoured at attempt 1');
  assert.equal(row.verdict, 'QUARANTINED', `expected QUARANTINED, got ${row.verdict} (${(row.reasons || []).join('; ')})`);
  assert.notEqual(receipt.result.verdict, 'FAIL');
  assert.equal(receipt.exitCode, 0);
  assert.ok(receipt.result.quarantined.some((r) => r.test === '(file)' && r.excusedBy === '(file)'));
});

test('e2e: a timed-out file with a `(file)` row ends QUARANTINED (no rerun, suite verdict not FAIL)', async () => {
  const receipt = await runThroughAdapter({ entries: [adapterEntry()], emitRecords: false, fileTimeoutMs: 600, processTimeoutMs: 900 });
  const row = receipt.result.tests[0];
  assert.equal(row.attempts[0].timedOut || row.attempts[0].postTestStall, true, 'attempt 1 was killed at a ceiling');
  assert.equal(row.attempts.length, 1);
  assert.equal(row.verdict, 'QUARANTINED');
  assert.notEqual(receipt.result.verdict, 'FAIL');
  assert.equal(receipt.exitCode, 0);
});

