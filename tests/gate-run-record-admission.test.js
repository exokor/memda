'use strict';

// The gate-run record carries WHAT each phase waited for a host slot
// and WHETHER it ever got one.
//
// WHY. tools/test-gate.sh exports CTM_GATE_ADMISSION_LOG under its own $GATE_TMP, which gate_cleanup
// deletes -- so the per-phase admission data dies with the run. The record is the thing that outlives
// it, so the gate stages a COPY of the log into the run dir before cleanup and tools/gate-run-record.js
// folds it into completed.json as `admission: { phases: [{ phase, waitedMs, expired, reason }] }`.
//
// WHAT THIS PINS.
//   (a) a real admission expiry (temp broker, admissionTimeoutMs ~200 ms, via the real
//           tools/with-test-slots.js wrapper) is written to the log as `expired:true,
//           reason:'admission-budget'` and folded into the run record unchanged;
//   plus the shapes around it: one O_APPEND line per expiry, inert without the env var, grouping by
//           phase, a mixed/unknown reason, and -- the record's own rule -- every failure stays
//           ADVISORY (a missing or unreadable log never changes a verdict or an exit code).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const admissionLog = require('../tools/test-slot-broker/admission-log.js');
const siblingFamily = require('../tools/test-slot-broker/sibling-family.js');
const gateRunRecord = require('../tools/gate-run-record.js');

const { binScript } = require('../packages/shared/repo-root');
const REPO_ROOT = path.resolve(__dirname, '..');
const RECORD_CLI = binScript('gate-run-record.js', __dirname);
const WRAPPER = binScript('with-test-slots.js', __dirname);
const BROKER_MODULE = binScript('test-slot-broker.js', __dirname);

const scratchDirs = [];
test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});
function scratch(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gate-run-admission-${prefix}-`));
  scratchDirs.push(dir);
  return dir;
}
function lines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
}

// The broker-identity vars a nested spawn must not inherit (same set tests/admission-exit-code.test.js
// strips), plus a private result cache so no warm entry can short-circuit the wrapper.
function isolatedEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of ['CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_DIR', 'CTM_TEST_BROKER_PROTOCOL_VERSION', 'CTM_TEST_SLOT_RESERVATION']) {
    delete env[key];
  }
  env.XDG_CACHE_HOME = scratch('xdg-cache');
  return { ...env, ...overrides };
}

// ---------------------------------------------------------------------------
// the expiry writer: one O_APPEND line, inert without the env var
// ---------------------------------------------------------------------------

test('recordAdmissionExpiry appends ONE expiry line and is inert when the env var is unset', (t) => {
  const dir = scratch('expiry');
  const file = path.join(dir, 'admission-wait.jsonl');
  const env = { [admissionLog.ADMISSION_LOG_ENV]: file, [admissionLog.ADMISSION_PHASE_ENV]: 'ctm-unit' };

  assert.equal(admissionLog.recordAdmissionExpiry({ waitedMs: 120000, reason: 'admission-budget', env }), true);
  assert.equal(admissionLog.recordAdmissionExpiry({ phase: 'memda-unit', waitedMs: 500, reason: 'host-saturated-ceiling', env }), true);
  assert.deepEqual(lines(file).map((line) => JSON.parse(line)), [
    { phase: 'ctm-unit', waitedMs: 120000, expired: true, reason: 'admission-budget' },
    { phase: 'memda-unit', waitedMs: 500, expired: true, reason: 'host-saturated-ceiling' },
  ]);

  // No env var: nothing is written, nowhere.
  assert.equal(admissionLog.recordAdmissionExpiry({ waitedMs: 5, reason: 'admission-budget', env: {} }), false);
  assert.equal(admissionLog.recordAdmissionExpiry({ waitedMs: 5, reason: 'admission-budget', env: { [admissionLog.ADMISSION_LOG_ENV]: '' } }), false);
  // An unmeasurable wait is refused, never recorded as 0.
  assert.equal(admissionLog.recordAdmissionExpiry({ waitedMs: -1, reason: 'admission-budget', env }), false);
  assert.equal(admissionLog.recordAdmissionExpiry({ waitedMs: Number.NaN, reason: 'admission-budget', env }), false);
  // An unknown reason is stored as null, never smuggled through the closed vocabulary.
  assert.equal(admissionLog.recordAdmissionExpiry({ phase: 'privacy', waitedMs: 10, reason: 'made-up', env }), true);
  assert.deepEqual(JSON.parse(lines(file)[2]), { phase: 'privacy', waitedMs: 10, expired: true, reason: null });
});

test('recordAdmissionExpiry swallows every write failure and still closes the descriptor', () => {
  const dir = scratch('expiry-fail');
  const file = path.join(dir, 'admission-wait.jsonl');
  const env = { [admissionLog.ADMISSION_LOG_ENV]: file };

  // openSync throws (the gate tmp dir was removed mid-run): false, never a throw.
  const openThrows = {
    openSync() { throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' }); },
    writeSync() { throw new Error('must not be reached'); },
    closeSync() { throw new Error('must not be reached'); },
  };
  assert.equal(admissionLog.recordAdmissionExpiry({ phase: 'ctm-unit', waitedMs: 5, reason: 'admission-budget', env, fsImpl: openThrows }), false);

  // writeSync throws (a full disk / closed descriptor): false, and the descriptor is still closed.
  let closed = 0;
  const writeThrows = {
    openSync() { return 7; },
    writeSync() { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); },
    closeSync(fd) { closed += 1; assert.equal(fd, 7); },
  };
  assert.equal(admissionLog.recordAdmissionExpiry({ phase: 'ctm-unit', waitedMs: 5, reason: 'admission-budget', env, fsImpl: writeThrows }), false);
  assert.equal(closed, 1, 'the descriptor is closed even when the write failed');

  // closeSync itself throwing is also swallowed.
  let reached = false;
  const closeThrows = {
    openSync() { return 9; },
    writeSync() { reached = true; return 1; },
    closeSync() { throw new Error('EBADF'); },
  };
  assert.equal(admissionLog.recordAdmissionExpiry({ phase: 'ctm-unit', waitedMs: 5, reason: 'admission-budget', env, fsImpl: closeThrows }), true);
  assert.equal(reached, true);
});

test('admissionTimeoutError records the expiry at the throw site and never throws itself', () => {
  const dir = scratch('throw-site');
  const file = path.join(dir, 'admission-wait.jsonl');
  const savedLog = process.env.CTM_GATE_ADMISSION_LOG;
  const savedPhase = process.env.CTM_GATE_ADMISSION_PHASE;
  process.env.CTM_GATE_ADMISSION_LOG = file;
  process.env.CTM_GATE_ADMISSION_PHASE = 'ctm-unit';
  try {
    const error = siblingFamily.admissionTimeoutError({
      message: 'synthetic timeout', now: 120500, acquireStartedAt: 500, started: 500,
      polls: 3, lockMisses: 0, tenantCapDeferrals: 0, siblingDeferrals: 0, idleGated: 0,
      capacity: 4, lastWhyInfo: { usedCpu: 4, rows: 1, tenantRows: 1, stalePids: 0, why: 'no head fits' },
      reason: 'admission-budget',
    });
    assert.equal(error.code, 'TEST_RESOURCE_ADMISSION_TIMEOUT');
    assert.equal(error.details.reason, 'admission-budget');
  } finally {
    if (savedLog === undefined) delete process.env.CTM_GATE_ADMISSION_LOG; else process.env.CTM_GATE_ADMISSION_LOG = savedLog;
    if (savedPhase === undefined) delete process.env.CTM_GATE_ADMISSION_PHASE; else process.env.CTM_GATE_ADMISSION_PHASE = savedPhase;
  }
  assert.deepEqual(lines(file).map((line) => JSON.parse(line)), [
    { phase: 'ctm-unit', waitedMs: 120000, expired: true, reason: 'admission-budget' },
  ]);
});

// ---------------------------------------------------------------------------
// readAdmissionPhases: the grouping the run record consumes
// ---------------------------------------------------------------------------

test('readAdmissionPhases sums waits per phase, ORs the expiry flag, and keeps one unambiguous reason', (t) => {
  const dir = scratch('group');
  const file = path.join(dir, 'admission-wait.jsonl');
  fs.writeFileSync(file, [
    '{"phase":"memda-unit","waitedMs":900}',
    '{"phase":"ctm-unit","waitedMs":700}',
    '{"phase":"ctm-unit","waitedMs":900,"expired":true,"reason":"admission-budget"}',
    'not json',
    '{"phase":"ctm-unit","waitedMs":"5"}',
    '',
  ].join('\n'));

  assert.deepEqual(admissionLog.readAdmissionPhases(file), [
    { phase: 'ctm-unit', waitedMs: 1600, expired: true, reason: 'admission-budget' },
    { phase: 'memda-unit', waitedMs: 900, expired: false, reason: null },
  ]);
  // A missing file is an empty list, never an error.
  assert.deepEqual(admissionLog.readAdmissionPhases(path.join(dir, 'absent.jsonl')), []);
});

test('readAdmissionPhases reports a mixed or unknown phase reason as null rather than picking one', (t) => {
  const dir = scratch('mixed');
  const file = path.join(dir, 'admission-wait.jsonl');
  fs.writeFileSync(file, [
    '{"phase":"ctm-unit","waitedMs":100,"expired":true,"reason":"admission-budget"}',
    '{"phase":"ctm-unit","waitedMs":100,"expired":true,"reason":"host-saturated-ceiling"}',
    '{"phase":"privacy","waitedMs":100,"expired":true,"reason":"invented"}',
    '{"phase":"","waitedMs":100,"expired":true,"reason":"admission-budget"}',
  ].join('\n'));

  const phases = admissionLog.readAdmissionPhases(file);
  assert.deepEqual(phases, [
    { phase: 'ctm-unit', waitedMs: 200, expired: true, reason: null },
    { phase: 'privacy', waitedMs: 100, expired: true, reason: null },
  ], 'the empty phase name is dropped; two reasons collapse to a null reason');
});

// ---------------------------------------------------------------------------
// the run record folds the log in, and normalizes a record written before the field
// ---------------------------------------------------------------------------

function startRunCli(stateHome) {
  const started = spawnSync(process.execPath, [RECORD_CLI, 'start', '--mode', 'commit'], {
    encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, XDG_STATE_HOME: stateHome },
  });
  assert.equal(started.status, 0, started.stderr);
  return JSON.parse(started.stdout);
}

test('finishRun folds the admission log into completed.json.admission', (t) => {
  const stateHome = scratch('state');
  const { runId, runDir } = startRunCli(stateHome);
  const log = path.join(runDir, 'admission-wait.jsonl');
  fs.writeFileSync(log, [
    '{"phase":"ctm-unit","waitedMs":910,"expired":true,"reason":"admission-budget"}',
    '{"phase":"memda-unit","waitedMs":40}',
  ].join('\n'));

  const result = gateRunRecord.finishRun({
    runDir, runId, exitCode: 3, verdict: 'INCONCLUSIVE', admissionJson: log,
  });
  assert.equal(result.published, true);

  const completed = JSON.parse(fs.readFileSync(path.join(runDir, 'completed.json'), 'utf8'));
  assert.deepEqual(completed.admission, {
    phases: [
      { phase: 'ctm-unit', waitedMs: 910, expired: true, reason: 'admission-budget' },
      { phase: 'memda-unit', waitedMs: 40, expired: false, reason: null },
    ],
  });
});

test('the CLI finish --admission-json writes the same record, and an absent log is an empty phase list', (t) => {
  const stateHome = scratch('state-cli');
  const { runId, runDir } = startRunCli(stateHome);
  const log = path.join(runDir, 'admission-wait.jsonl');
  fs.writeFileSync(log, '{"phase":"ctm-unit","waitedMs":500,"expired":true,"reason":"admission-budget"}\n');

  const done = spawnSync(process.execPath, [
    RECORD_CLI, 'finish', '--run-dir', runDir, '--run-id', runId, '--exit', '3',
    '--verdict', 'INCONCLUSIVE', '--admission-json', log,
  ], { encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, XDG_STATE_HOME: stateHome } });
  assert.equal(done.status, 0, done.stderr);
  const completed = JSON.parse(fs.readFileSync(path.join(runDir, 'completed.json'), 'utf8'));
  assert.equal(completed.admission.phases[0].expired, true);

  // A run that never passed the flag (or whose log is gone) reads as "no phase waited" -- advisory.
  assert.deepEqual(gateRunRecord.readAdmission(''), { phases: [] });
  assert.deepEqual(gateRunRecord.readAdmission(path.join(runDir, 'never-written.jsonl')), { phases: [] });
});

test('a run with no admission log keeps the earlier record shape, and an older record normalizes harmlessly', (t) => {
  const stateHome = scratch('state-old');
  const { runId, runDir } = startRunCli(stateHome);
  // No --admission-json: the field must not appear, so an admission-less record stays byte-compatible
  // with the golden in tests/gate-run-record.test.js.
  gateRunRecord.finishRun({ runDir, runId, exitCode: 0, verdict: 'PASS' });
  const written = JSON.parse(fs.readFileSync(path.join(runDir, 'completed.json'), 'utf8'));
  assert.equal('admission' in written, false, 'an admission-less run writes no admission field');
  assert.equal(gateRunRecord.readRun({ runDir, runId }).completed.admission, undefined);

  // A hand-written older record with a malformed field degrades to "absent", never to a non-array.
  const withJunk = { ...written, admission: { phases: 'nope' } };
  fs.writeFileSync(path.join(runDir, 'completed.json'), `${JSON.stringify(withJunk)}\n`);
  assert.equal(gateRunRecord.readRun({ runDir, runId }).completed.admission, undefined);
});

// ---------------------------------------------------------------------------
// End to end: a REAL expiry through the wrapper, then folded into the record
// ---------------------------------------------------------------------------

// A holder that fills the temp broker's port-less ceiling and stays alive, so the wrapper's own
// request cannot fit and its ~200 ms admission budget runs out. Written into the scratch dir and run
// as a CHILD process (the wrapper is a different process, so the claims must be live on disk).
const HOLDER_SOURCE = `'use strict';
const os = require('node:os');
const { HostSlotBroker } = require(process.argv[2]);
const dir = process.argv[3];
const cores = os.availableParallelism();
const broker = new HostSlotBroker({
  dir,
  capacity: Math.max(2, cores - 2),
  availableParallelism: () => cores,
  memoryBudgetBytes: 1024 ** 3,
  defaultMemoryBytes: 1024,
  pollMs: 1,
  sampleMs: 1,
  kill: () => true,
  owner: { pid: process.pid, ppid: 1, worktree: '/holder' },
});
const wanted = broker.capacityFor({ ports: false });
const held = [];
for (let i = 0; i < wanted; i += 1) {
  const lease = broker._tryAcquireVector('hold', broker._resourceRequest({ cpuSlots: 1, ports: false }));
  if (!lease) break;
  held.push(lease);
}
process.stdout.write('HOLDER_READY ' + held.length + '\\n');
const stop = () => { for (const lease of held) lease.release(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
setInterval(() => {}, 1000);
`;

function startHolder(brokerDir, dir) {
  const script = path.join(dir, 'holder.js');
  fs.writeFileSync(script, HOLDER_SOURCE);
  const child = spawn(process.execPath, [script, BROKER_MODULE, brokerDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`holder never became ready: ${out}`)), 20000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('HOLDER_READY')) { clearTimeout(timer); resolve(); }
    });
    child.once('error', reject);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`holder exited ${code}: ${out}`)); });
  });
  return { child, ready };
}

test('a real admission expiry is logged with reason admission-budget and folded into the record', async (t) => {
  const world = scratch('e2e');
  const brokerDir = path.join(world, 'broker');
  const stateHome = path.join(world, 'state');
  const logFile = path.join(world, 'gate-admission-wait.jsonl');
  const phase = 'expiry-phase';

  const holder = startHolder(brokerDir, world);
  t.after(() => { try { holder.child.kill('SIGKILL'); } catch { /* expected: the holder may already be gone */ } });
  await holder.ready;

  const env = isolatedEnv({
    CTM_TEST_BROKER_DIR: brokerDir,
    CTM_GATE_ADMISSION_LOG: logFile,
    CTM_GATE_ADMISSION_PHASE: phase,
  });
  const run = spawnSync(process.execPath, [
    WRAPPER, '--phase', phase, '--admission-ms', '200', '--max', '1', '--', process.execPath, '-e', 'process.exit(0)',
  ], { encoding: 'utf8', cwd: REPO_ROOT, env });

  assert.equal(run.status, 3, `the wrapper must exit with ADMISSION_EXIT_CODE (3):\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stderr, /admission expired after \d+s/);

  const expiryRows = lines(logFile).map((line) => JSON.parse(line)).filter((row) => row.expired === true);
  assert.equal(expiryRows.length, 1, `expected exactly one expiry row, got: ${JSON.stringify(expiryRows)}`);
  assert.equal(expiryRows[0].phase, phase);
  assert.equal(expiryRows[0].reason, 'admission-budget');
  assert.ok(expiryRows[0].waitedMs >= 200, `the recorded wait (${expiryRows[0].waitedMs}) must cover the 200 ms budget`);

  // Fold the log into a run record exactly as tools/test-gate.sh does before gate_cleanup.
  const { runId, runDir } = startRunCli(stateHome);
  const staged = path.join(runDir, 'admission-wait.jsonl');
  fs.copyFileSync(logFile, staged);
  gateRunRecord.finishRun({ runDir, runId, exitCode: run.status, verdict: 'INCONCLUSIVE', admissionJson: staged });

  const completed = JSON.parse(fs.readFileSync(path.join(runDir, 'completed.json'), 'utf8'));
  const entry = completed.admission.phases.find((row) => row.phase === phase);
  assert.ok(entry, `the record must carry the phase: ${JSON.stringify(completed.admission)}`);
  assert.equal(entry.expired, true);
  assert.equal(entry.reason, 'admission-budget');
});

// ---------------------------------------------------------------------------
// the record stays ADVISORY: a broken side input never changes the exit code
// ---------------------------------------------------------------------------

test('a missing or unreadable admission-json path still publishes the record and exits 0', (t) => {
  const stateHome = scratch('state-missing');
  const { runId, runDir } = startRunCli(stateHome);
  const done = spawnSync(process.execPath, [
    RECORD_CLI, 'finish', '--run-dir', runDir, '--run-id', runId, '--exit', '1',
    '--verdict', 'FAIL', '--admission-json', path.join(runDir, 'no-such.jsonl'),
  ], { encoding: 'utf8', cwd: REPO_ROOT, env: { ...process.env, XDG_STATE_HOME: stateHome } });
  assert.equal(done.status, 0, done.stderr);
  const completed = JSON.parse(fs.readFileSync(path.join(runDir, 'completed.json'), 'utf8'));
  assert.deepEqual(completed.admission, { phases: [] });

  // A directory where a file was expected is not a throw either.
  assert.deepEqual(gateRunRecord.readAdmission(runDir), { phases: [] });
});

// ---------------------------------------------------------------------------
// the gate WIRING: it exports the phase, stages the log, and passes the flag
// ---------------------------------------------------------------------------

test('tools/test-gate.sh exports the per-phase name, stages the log, and passes --admission-json', () => {
  const gate = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  assert.match(gate, /export CTM_GATE_ADMISSION_PHASE="\$name"/,
    'run_phase_member must publish the phase name the in-process broker records under');
  assert.match(gate, /GATE_RUN_ADMISSION_FILE="\$GATE_RUN_DIR\/admission-wait\.jsonl"/,
    'the gate must stage the admission log into the run dir before gate_cleanup');
  assert.match(gate, /cp -f "\$CTM_GATE_ADMISSION_LOG" "\$GATE_RUN_ADMISSION_FILE"/,
    'the staging step must be a COPY of the log, never a move or a write into $GATE_TMP');
  assert.match(gate, /side_args\+=\(--admission-json "\$GATE_RUN_ADMISSION_FILE"\)/,
    'gate_finish_run must pass the staged log to the record CLI');
});
