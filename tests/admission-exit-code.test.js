'use strict';

// Every runner/wrapper entry point that
// can call HostSlotBroker#acquire() must exit ADMISSION_EXIT_CODE (3) -- not an
// anonymous exit 1 -- when acquire() throws a coded admission error, and print
// exactly one stderr line via the ONE shared tools/test-slot-broker.js
// formatAdmissionFailure(label, error) helper. Table-driven over the five
// entry points under test, plus packages/agent/tests/run-hermetic.js (that one
// which only forwards its child's exit code -- not edited here).
//
// Admission error injection: each entry point's own HostSlotBroker resolves its
// broker directory from CTM_TEST_BROKER_DIR (tools/test-broker-context.js DIR_ENV
// fallback) when no explicit brokerDir/--slot-dir override is given. Pointing
// that env var at a private temp dir whose .admission-queue.json is corrupt
// (invalid JSON) makes tools/test-admission-queue.js's readQueue() throw
// TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT on the very first registration attempt
// inside acquire() -- before any real host contention, and without touching
// the real host broker dir. This error has no `.details` (only acquire()'s own
// TIMEOUT throw attaches that), so it also exercises the "no details" branch
// of formatAdmissionFailure for every entry point (the regex allows
// either "expired after ...s: usedCpu" or "aborted: ").

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure,
} = require('../tools/test-slot-broker.js');

const REPO_ROOT = path.resolve(__dirname, '..');

// Every scratch dir is registered here and removed by the file-level `after()` hook below: the host
// TMPDIR has no sweep, and this file allocates several dirs per case (fixture roots plus the default
// broker/xdg-cache arguments). Children are spawned synchronously and have exited by then.
const scratchDirs = [];

test.after(() => {
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `admission-exit-code-${prefix}-`));
  scratchDirs.push(dir);
  return dir;
}

// Note: under the real gate this file is itself spawned by
// tools/with-test-slots.js (`--phase root-selected -- node --test
// tests/admission-exit-code.test.js`), which exports an inherited broker
// CONTEXT/PROTOCOL_VERSION/descriptor into THIS process's own env (see
// tools/test-broker-context.js CONTEXT_ENV/PROTOCOL_ENV and
// tools/test-slot-delegation.js DESCRIPTOR_ENV). If a spawn below just adds
// CTM_TEST_BROKER_DIR on top of process.env, resolveBrokerContext() sees a
// mismatched inherited CONTEXT for the new DIR and throws "invalid inherited
// broker context" (a plain, non-admission Error) before acquire() ever runs.
// Every child below must start from process.env with these four broker-
// identity vars stripped (same set tests-integration/test-gate-summary.test.js
// gateFixtureEnv strips, plus the descriptor var), then set only what it needs.
function strippedTestEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.CTM_TEST_BROKER_CONTEXT;
  delete env.CTM_TEST_BROKER_DIR;
  delete env.CTM_TEST_BROKER_PROTOCOL_VERSION;
  delete env.CTM_TEST_SLOT_RESERVATION;
  return { ...env, ...overrides };
}

// A runner served from the machine-level
// result cache never runs its fixture at all, so a test of runner behaviour
// that a cache hit can satisfy asserts nothing. The cache resolves its
// directory from the RUNNER process's own env -- `$XDG_CACHE_HOME/
// ctm-memda-test-results`, else `~/.cache/ctm-memda-test-results`
// (tools/test-result-cache.js#defaultCacheDir) -- never from the adapter's
// baseEnv, so XDG_CACHE_HOME pointed at a fresh private dir is the only seam
// that keeps this machine's store out of the child: the child can neither read
// a warm entry for the fixture nor write one back to the shared store.
// A warm cache entry also lets the runner return BEFORE admission runs, so the
// corrupt queue these fixtures set up would never be reached: the cache is
// consulted before admission.
function privateCacheEnv(overrides = {}) {
  return strippedTestEnv({ XDG_CACHE_HOME: makeTmpDir('xdg-cache'), ...overrides });
}

// The runners print `[<label>] cached: N` only when N > 0 (tools/test-runner-adapter.js
// suppresses the line at 0), so "cached: 0" is the absence of that line: assert
// exactly that, over the child's whole output (run-hermetic.js hands the adapter's
// streams through unedited, so a cache hit would be visible here). The bracket is
// part of the pattern so the unrelated `[<label>] uncached: <reason>` line, which
// carries no count, can never be mistaken for a hit.
const CACHE_HIT_RE = /\[[^\]\n]+\] cached: [1-9]\d*/;

function assertNoCacheHit(result, label) {
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  assert.doesNotMatch(output, CACHE_HIT_RE, `${label}: the runner served a cached result instead of running the fixture:\n${output}`);
}

// A broker dir whose queue file exists but fails tools/test-admission-queue.js's
// own schema check -- readQueue() throws TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT,
// which isAdmissionError() recognizes and which carries no `.details` (only the
// acquire() TIMEOUT throw attaches that).
function makeCorruptBrokerDir() {
  const dir = makeTmpDir('broker');
  fs.writeFileSync(path.join(dir, '.admission-queue.json'), 'not json');
  return dir;
}

const ADMISSION_LINE_RE = /admission (expired after \d+s: usedCpu|aborted: )/;

test('formatAdmissionFailure: with details -- one line, the exact documented shape', () => {
  const error = new Error('HostSlotBroker: admission exceeded 1000ms waiting for CPU, memory, or capacity');
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  Object.defineProperty(error, 'details', {
    value: {
      waitedMs: 5432, admissionMs: 5432, polls: 12, lockMisses: 3, tenantCapDeferrals: 2, idleGated: 1,
      capacity: 8, usedCpu: 6, rows: 10, tenantRows: 4, stalePids: 0,
      lastWhy: 'last attempt: no head fits; usedCpu 6, rows 10, stale pids 0',
    },
  });
  const line = formatAdmissionFailure('some-label', error);
  assert.equal(
    line,
    '[some-label] admission expired after 5s: usedCpu 6/8, rows 10 (4 of this worktree), lock misses 3, tenant-cap deferrals 2, last: last attempt: no head fits; usedCpu 6, rows 10, stale pids 0',
  );
  assert.match(line, ADMISSION_LINE_RE);
});

test('formatAdmissionFailure: with details but usedCpu/rows/tenantRows null -- falls back to "?"', () => {
  const error = new Error('timeout');
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  Object.defineProperty(error, 'details', {
    value: {
      waitedMs: 1999, admissionMs: 1999, polls: 1, lockMisses: 0, tenantCapDeferrals: 0, idleGated: 0,
      capacity: 4, usedCpu: null, rows: null, tenantRows: null, stalePids: null,
      lastWhy: 'no attempt reached selection yet',
    },
  });
  const line = formatAdmissionFailure('lbl', error);
  assert.equal(
    line,
    '[lbl] admission expired after 2s: usedCpu ?/4, rows ? (? of this worktree), lock misses 0, tenant-cap deferrals 0, last: no attempt reached selection yet',
  );
});

test('formatAdmissionFailure: no details (e.g. QUEUE_CORRUPT/QUEUE_FULL) -- one shorter line', () => {
  const error = new Error('HostSlotBroker: admission queue is full');
  error.code = 'TEST_RESOURCE_ADMISSION_QUEUE_FULL';
  const line = formatAdmissionFailure('lbl', error);
  assert.equal(line, '[lbl] admission aborted: HostSlotBroker: admission queue is full');
  assert.match(line, ADMISSION_LINE_RE);
});

test('isAdmissionError/ADMISSION_EXIT_CODE: sanity (re-exported from tools/test-slot-broker.js)', () => {
  assert.equal(ADMISSION_EXIT_CODE, 3);
  assert.equal(isAdmissionError({ code: 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT' }), true);
  assert.equal(isAdmissionError(new Error('plain')), false);
  assert.equal(isAdmissionError(null), false);
});

// ---------------------------------------------------------------------------
// Each of the five entry points, spawned as a real child process.
// ---------------------------------------------------------------------------

// Every spawn below gets its OWN private broker dir -- never the real
// host-wide default ($TMPDIR/ctm-memda-test-slots) -- even for the
// (non-admission) cases, which have no reason to contend with the real host
// broker or with sibling test files running concurrently in this same suite.
function runWithTestSlots({ brokerDir = makeTmpDir('with-test-slots-neg'), command }) {
  return spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'tools', 'with-test-slots.js'),
    '--phase', 'admission-exit-code', '--max', '1', '--', ...command,
  ], { encoding: 'utf8', cwd: REPO_ROOT, env: privateCacheEnv({ CTM_TEST_BROKER_DIR: brokerDir }) });
}

function runLintParallel({ brokerDir = makeTmpDir('lint-parallel-neg'), configPath }) {
  return spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'tools', 'lint-parallel.js'),
    '--config', configPath, '--workers', '1',
  ], { encoding: 'utf8', cwd: REPO_ROOT, env: privateCacheEnv({ CTM_TEST_BROKER_DIR: brokerDir }) });
}

function runLintThenTest({ brokerDir = makeTmpDir('lint-then-test-neg'), lintCommand, testCommand }) {
  const args = ['--phase', 'admission-exit-code', ...lintCommand, '--', ...testCommand];
  return spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'tools', 'lint-then-test.js'), ...args,
  ], { encoding: 'utf8', cwd: REPO_ROOT, env: privateCacheEnv({ CTM_TEST_BROKER_DIR: brokerDir }) });
}

function runTestRunnerAdapter({ brokerDir = makeTmpDir('test-runner-adapter-neg'), configPath }) {
  return spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'tools', 'test-runner-adapter.js'),
    '--config', configPath,
  ], { encoding: 'utf8', cwd: REPO_ROOT, env: privateCacheEnv({ CTM_TEST_BROKER_DIR: brokerDir }) });
}

function makeAdapterConfig(tmpRoot) {
 // Points at a real, tiny, already-existing memda test file; admission is
 // denied before this file is ever spawned, so its content/behaviour does
 // not matter.
  const runRoot = path.join(tmpRoot, 'runroot');
  const configPath = path.join(tmpRoot, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    project: 'memda',
    projectRoot: path.join(REPO_ROOT, 'packages/agent'),
    repoRoot: REPO_ROOT,
    files: ['tests/action-memory-exemplar.test.js'],
    concurrency: 1,
    mode: 'development',
    runRoot,
    noCache: true,
  }));
  return configPath;
}

function runRunTestSuite({ brokerDir = makeTmpDir('run-test-suite-neg'), unitRootOverride, fileArg }) {
  return spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'packages', 'ctm', 'bin', 'run-test-suite.js'),
    fileArg,
  ], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    env: privateCacheEnv({
      CTM_TEST_BROKER_DIR: brokerDir,
      ...(unitRootOverride ? { CTM_TEST_UNIT_ROOT_OVERRIDE: unitRootOverride } : {}),
    }),
  });
}

test('with-test-slots.js: admission error under a corrupt broker dir exits 3, one stderr line', () => {
  const brokerDir = makeCorruptBrokerDir();
  const result = runWithTestSlots({ brokerDir, command: [process.execPath, '-e', 'process.exit(0)'] });
  assert.equal(result.status, ADMISSION_EXIT_CODE, result.stdout + result.stderr);
  const stderrLines = result.stderr.trim().split('\n').filter((l) => l.startsWith('[with-test-slots]'));
  const admissionLines = stderrLines.filter((l) => ADMISSION_LINE_RE.test(l));
  assert.equal(admissionLines.length, 1, `expected exactly one admission line, got:\n${result.stderr}`);
});

test('with-test-slots.js: a non-admission spawn error still exits 1', () => {
  const result = runWithTestSlots({ command: ['/no/such/binary-missing', '-e', 'x'] });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, ADMISSION_LINE_RE);
});

test('lint-parallel.js: admission error under a corrupt broker dir exits 3, one stderr line', () => {
  const tmpRoot = makeTmpDir('lint-parallel');
  const brokerDir = makeCorruptBrokerDir();
  const configPath = path.join(tmpRoot, 'chain.json');
  fs.writeFileSync(configPath, JSON.stringify({ scripts: [[process.execPath, '-e', 'process.exit(0)']] }));
  const result = runLintParallel({ brokerDir, configPath });
  assert.equal(result.status, ADMISSION_EXIT_CODE, result.stdout + result.stderr);
  const admissionLines = result.stderr.trim().split('\n').filter((l) => ADMISSION_LINE_RE.test(l));
  assert.equal(admissionLines.length, 1, `expected exactly one admission line, got:\n${result.stderr}`);
  assert.ok(admissionLines[0].startsWith('[lint-parallel]'));
});

test('lint-parallel.js: a non-admission error (missing config file) still exits 1', () => {
  const result = runLintParallel({ configPath: '/no/such/lint-chain.json' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, ADMISSION_LINE_RE);
});

test('lint-then-test.js: admission error under a corrupt broker dir exits 3, one stderr line', () => {
  const brokerDir = makeCorruptBrokerDir();
  const result = runLintThenTest({
    brokerDir,
    lintCommand: [process.execPath, '-e', 'process.exit(0)'],
    testCommand: [process.execPath, '-e', 'process.exit(0)'],
  });
  assert.equal(result.status, ADMISSION_EXIT_CODE, result.stdout + result.stderr);
  const admissionLines = result.stderr.trim().split('\n').filter((l) => ADMISSION_LINE_RE.test(l));
  assert.equal(admissionLines.length, 1, `expected exactly one admission line, got:\n${result.stderr}`);
  assert.ok(admissionLines[0].startsWith('[lint-then-test]'));
});

test('lint-then-test.js: a non-admission error (empty testCommand) still exits 1', () => {
  const result = runLintThenTest({
    lintCommand: [process.execPath, '-e', 'process.exit(0)'],
    testCommand: [],
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, ADMISSION_LINE_RE);
});

test('test-runner-adapter.js CLI: admission error under a corrupt broker dir exits 3, one stderr line', () => {
  const tmpRoot = makeTmpDir('adapter');
  const brokerDir = makeCorruptBrokerDir();
  const configPath = makeAdapterConfig(tmpRoot);
  const result = runTestRunnerAdapter({ brokerDir, configPath });
  assert.equal(result.status, ADMISSION_EXIT_CODE, result.stdout + result.stderr);
  assertNoCacheHit(result, 'test-runner-adapter');
  const admissionLines = result.stderr.trim().split('\n').filter((l) => ADMISSION_LINE_RE.test(l));
  assert.equal(admissionLines.length, 1, `expected exactly one admission line, got:\n${result.stderr}`);
  assert.ok(admissionLines[0].startsWith('[test-runner-adapter]'));
});

test('test-runner-adapter.js CLI: a non-admission error (missing config file) still exits 1', () => {
  const result = runTestRunnerAdapter({ configPath: '/no/such/adapter-config.json' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assertNoCacheHit(result, 'test-runner-adapter');
  assert.doesNotMatch(result.stderr, ADMISSION_LINE_RE);
});

test('run-test-suite.js: admission error under a corrupt broker dir exits 3, one stderr line', () => {
  const unitRootOverride = makeTmpDir('unit-root');
  const testFile = path.join(unitRootOverride, 'trivial.test.js');
  fs.writeFileSync(testFile, "require('node:test')('noop', () => {});\n");
  const brokerDir = makeCorruptBrokerDir();
  const result = runRunTestSuite({ brokerDir, unitRootOverride, fileArg: testFile });
  assert.equal(result.status, ADMISSION_EXIT_CODE, result.stdout + result.stderr);
  assertNoCacheHit(result, 'test-suite');
  const admissionLines = result.stderr.trim().split('\n').filter((l) => ADMISSION_LINE_RE.test(l));
  assert.equal(admissionLines.length, 1, `expected exactly one admission line, got:\n${result.stderr}`);
  assert.ok(admissionLines[0].startsWith('[test-suite]'));
});

test('run-test-suite.js: a non-admission error (unresolved file arg) still exits 1', () => {
  const result = runRunTestSuite({ fileArg: 'no-such-file.test.js' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assertNoCacheHit(result, 'test-suite');
  assert.doesNotMatch(result.stderr, ADMISSION_LINE_RE);
});

// ---------------------------------------------------------------------------
// packages/agent/tests/run-hermetic.js is NOT edited here -- it already
// forwards the adapter child's exit status (`process.exit(result.status ...)`
// at the bottom of that file). This proves 3 passes through unedited.
// ---------------------------------------------------------------------------

test('the Memda hermetic runner forwards the adapter child\'s admission exit 3 unedited', () => {
  const brokerDir = makeCorruptBrokerDir();
  const result = spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'packages', 'agent', 'tests', 'run-hermetic.js'),
    'tests/action-memory-exemplar.test.js',
  ], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    env: privateCacheEnv({ CTM_TEST_BROKER_DIR: brokerDir }),
  });
  assert.equal(result.status, ADMISSION_EXIT_CODE, result.stdout + result.stderr);
 // The fixture is a real in-repo test file, so it IS cache-eligible: without the
 // private XDG_CACHE_HOME above, a warm entry for it in this machine's store would
 // be served before admission and this run would exit 0 (see privateCacheEnv).
  assertNoCacheHit(result, 'run-hermetic');
  const admissionLines = result.stderr.trim().split('\n').filter((l) => ADMISSION_LINE_RE.test(l));
  assert.equal(admissionLines.length, 1, `expected exactly one admission line, got:\n${result.stderr}`);
  assert.ok(admissionLines[0].startsWith('[test-runner-adapter]'), 'the line is printed by the adapter CHILD process, forwarded unedited by run-hermetic.js');
});

// ---------------------------------------------------------------------------
// Bin/test-slot-broker.js: the ONE
// shared classifier must also recognize the native guard's PRIVATE IDENTITY
// BRAND. A guard-branded error can carry any code at all -- branding never
// writes onto the error -- so the existing code-prefix test alone can never
// classify it. The brand is a WeakSet lookup: it must not mutate, serialize or
// re-message the error, and it must not smuggle cleanup text into a report as
// timeout details.
// ---------------------------------------------------------------------------

// The guard brands and rethrows its FIRST boundary failure exactly -- here an injected
// canonicalization failure -- so this is an ACTUAL privately branded frozen Error, and no
// native connection (and therefore no node:sqlite) is ever opened.
function brandedGuardError() {
  const { createLogicalMutationGuard } = require('../tools/test-logical-slot-mutation.js');
  const frozen = Object.freeze(Object.assign(
    new Error('EACCES: open /private/l1-fixture/.logical-mutation.sqlite'),
    { code: 'EACCES' },
  ));
  const keysBefore = Object.getOwnPropertyNames(frozen).sort();
  const guard = createLogicalMutationGuard({
    poolDir: '/tmp/l1-classifier-pool',
    fsImpl: { realpathSync() { throw frozen; } },
  });
  let escaped = null;
  try { guard.tryRun(() => 'never entered'); } catch (error) { escaped = error; }
  return { frozen, escaped, keysBefore };
}

test('isAdmissionError: a privately branded frozen guard error classifies by BRAND, not by its code prefix', () => {
  const { frozen, escaped, keysBefore } = brandedGuardError();
  assert.equal(escaped, frozen, 'the guard rethrows the exact frozen error, never a copy');
  assert.equal(Object.isFrozen(frozen), true, 'branding never unfreezes the error');
  assert.equal(frozen.code, 'EACCES', 'branding never rewrites the original code');
  assert.deepEqual(Object.getOwnPropertyNames(frozen).sort(), keysBefore, 'branding never writes onto the error');
  assert.equal(Object.prototype.hasOwnProperty.call(frozen, 'details'), false, 'no recovery data is smuggled in as timeout details');
 // The discriminating fact: an EACCES code carries no admission PREFIX at all, so the
 // existing prefix fallback cannot be what classifies it.
  assert.doesNotMatch(String(frozen.code), /^TEST_RESOURCE_ADMISSION_/);
  assert.equal(isAdmissionError(frozen), true, 'the private identity brand classifies as admission');
});

test('isAdmissionError: the existing prefix, timeout and non-admission controls are unchanged', () => {
  assert.equal(ADMISSION_EXIT_CODE, 3);
  assert.equal(isAdmissionError({ code: 'TEST_RESOURCE_ADMISSION_QUEUE_CORRUPT' }), true, 'the existing prefix behaviour is retained');
  assert.equal(isAdmissionError(Object.assign(new Error('timeout'), { code: 'TEST_RESOURCE_ADMISSION_TIMEOUT' })), true, 'an ordinary timeout stays an admission error');
  assert.equal(isAdmissionError(Object.freeze(Object.assign(new Error('EACCES'), { code: 'EACCES' }))), false, 'an UNBRANDED frozen error is never admission-classified');
  assert.equal(isAdmissionError(new Error('plain')), false);
  assert.equal(isAdmissionError(null), false);
  assert.equal(isAdmissionError(undefined), false);
  assert.equal(isAdmissionError('TEST_RESOURCE_ADMISSION_TIMEOUT'), false, 'a bare string is not an error object');
});

test('formatAdmissionFailure: a branded error keeps the ONE shared formatter and its no-details line', () => {
  const { frozen, escaped } = brandedGuardError();
  const line = formatAdmissionFailure('with-test-slots', escaped);
  assert.equal(line, `[with-test-slots] admission aborted: ${frozen.message}`);
  assert.doesNotMatch(line, /expired after/, 'a branded error is never rendered as a timeout carrying recovery details');
  assert.match(line, ADMISSION_LINE_RE);
});

test('importing the shared classifier and the guard never loads node:sqlite (the default backend stays lazy)', () => {
  const Module = require('node:module');
 // Both cache entries are saved FIRST and removed TOGETHER before either fresh import: a
 // one-at-a-time bust would leave a re-created broker holding the OLD guard instance, i.e. a
 // mismatched brand pair that could classify differently from the module under test.
  const brokerPath = require.resolve('../tools/test-slot-broker.js');
  const guardPath = require.resolve('../tools/test-logical-slot-mutation.js');
  const savedBroker = require.cache[brokerPath];
  const savedGuard = require.cache[guardPath];
  const loaded = [];
  const originalLoad = Module._load;
  Module._load = function instrumented(request, ...rest) {
    loaded.push(String(request));
    return originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[brokerPath];
    delete require.cache[guardPath];
    require('../tools/test-slot-broker.js');
    require('../tools/test-logical-slot-mutation.js');
    require('node:v8'); // positive control: the instrumentation observes a real builtin load
  } finally {
    Module._load = originalLoad;
 // Restore the ORIGINAL module instances (or their absence) so this probe leaves no
 // re-created module and no poisoned global behind for the rest of the file.
    if (savedBroker === undefined) delete require.cache[brokerPath]; else require.cache[brokerPath] = savedBroker;
    if (savedGuard === undefined) delete require.cache[guardPath]; else require.cache[guardPath] = savedGuard;
  }
  assert.ok(loaded.includes('node:v8'), 'control: the load instrumentation observes builtin loads');
  assert.deepEqual(loaded.filter((request) => request.includes('sqlite')), [], 'neither import may load a sqlite module');
});

// ---------------------------------------------------------------------------
// The terminal LOGICAL admission timeout (a coded admission error with NO `details`) is the ONE
// carrier of a retained, redacted diagnostic, and this ONE shared formatter appends its
// allowlisted version-1 projection to the EXISTING `[label] admission aborted: <message>` line.
// The supplied object is never stringified wholesale -- an unallowlisted field is never even read
// -- and an invalid or throwing diagnostic becomes the fixed token `unavailable` rather than a
// second exception. Host admission lines (a timeout carrying `details`) stay byte-identical.
// ---------------------------------------------------------------------------

const LOGICAL_TIMEOUT_MESSAGE = 'nested slot reservation is exhausted';
const LOGICAL_DIAGNOSTIC_MARKER = '; logical diagnostic ';
const LOGICAL_UNAVAILABLE = 'unavailable';

function logicalTimeoutLine(label) {
  return `[${label}] admission aborted: ${LOGICAL_TIMEOUT_MESSAGE}`;
}

// One ALLOWED version-1 diagnostic, in the contract's declared field order.
function allowedLogicalDiagnostic(overrides = {}) {
  return {
    version: 1,
    waitedMs: 75000,
    polls: 3,
    busyPolls: 0,
    exhaustedPolls: 3,
    lastCode: 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED',
    requestedCpu: 1,
    requestedMemoryBytes: 0,
    ancestorCpu: 2,
    ancestorMemoryBytes: 1024,
    heldLoans: 0,
    failedBorrows: 0,
    retainedClaims: 0,
    guardPending: false,
    observationsAtomic: false,
    omittedSlots: 0,
    slots: [
      { slot: 0, state: 'present', pid: 200, ppid: 100, version: 2 },
      { slot: 1, state: 'absent', pid: null, ppid: null, version: null },
    ],
    ...overrides,
  };
}

function logicalTimeoutError(diagnostic, { define = null } = {}) {
  const error = new Error(LOGICAL_TIMEOUT_MESSAGE);
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  if (define) define(error);
  else Object.defineProperty(error, 'logicalAdmissionDetails', { value: diagnostic });
  return error;
}

function withoutDiagnosticKey(key) {
  const diagnostic = allowedLogicalDiagnostic();
  delete diagnostic[key];
  return diagnostic;
}

test('formatAdmissionFailure: the logical timeout line appends the allowlisted version-1 projection', () => {
  const diagnostic = allowedLogicalDiagnostic();
  const line = formatAdmissionFailure('with-test-slots', logicalTimeoutError(diagnostic));
  assert.equal(line,
    `${logicalTimeoutLine('with-test-slots')}${LOGICAL_DIAGNOSTIC_MARKER}${JSON.stringify(diagnostic)}`);
  assert.match(line, ADMISSION_LINE_RE);
  assert.equal(line.includes('\n'), false, 'the diagnostic never turns the line into a multi-line dump');
});

test('formatAdmissionFailure: extra fields and hostile getters never reach the line', () => {
  let getterReads = 0;
  const secret = 'SYNTHETIC-TOKEN';
  const diagnostic = {
    ...allowedLogicalDiagnostic(),
    secretToken: secret,
    argv: [`--synthetic-secret=${secret}`],
    environment: { SYNTHETIC_SECRET: secret },
    slots: [
      { slot: 0, state: 'present', pid: 200, ppid: 100, version: 2, nonce: 'f'.repeat(32) },
      { slot: 1, state: 'absent', pid: null, ppid: null, version: null },
    ],
    get leakedOwnerRecord() {
      getterReads += 1;
      throw new Error(`SYNTHETIC getter must never be read: ${secret}`);
    },
  };
  const line = formatAdmissionFailure('lbl', logicalTimeoutError(diagnostic));
  assert.equal(line,
    `${logicalTimeoutLine('lbl')}${LOGICAL_DIAGNOSTIC_MARKER}${JSON.stringify(allowedLogicalDiagnostic())}`,
    'only the allowlisted projection is printed');
  assert.equal(getterReads, 0, 'an unallowlisted field is never read, not even to validate it');
  assert.equal(line.includes(secret), false, 'no synthetic secret reaches the line');
  assert.equal(line.includes('f'.repeat(32)), false, 'an unallowlisted slot-row field is dropped too');
});

const INVALID_LOGICAL_DIAGNOSTICS = [
  {
    name: 'a null diagnostic',
    define: (error) => Object.defineProperty(error, 'logicalAdmissionDetails', { value: null }),
  },
  {
    name: 'a string diagnostic',
    define: (error) => Object.defineProperty(error, 'logicalAdmissionDetails', { value: LOGICAL_TIMEOUT_MESSAGE }),
  },
  {
    name: 'a throwing accessor',
    define: (error) => Object.defineProperty(error, 'logicalAdmissionDetails', {
      get() { throw new Error('SYNTHETIC accessor failure'); },
    }),
  },
  { name: 'an unknown version', diagnostic: allowedLogicalDiagnostic({ version: 2 }) },
  { name: 'a missing counter', diagnostic: withoutDiagnosticKey('exhaustedPolls') },
  { name: 'a non-integer counter', diagnostic: allowedLogicalDiagnostic({ polls: 1.5 }) },
  { name: 'a negative counter', diagnostic: allowedLogicalDiagnostic({ waitedMs: -1 }) },
  { name: 'a non-boolean flag', diagnostic: allowedLogicalDiagnostic({ observationsAtomic: 'false' }) },
  { name: 'an unknown last code', diagnostic: allowedLogicalDiagnostic({ lastCode: 'TEST_RESOURCE_ADMISSION_TIMEOUT' }) },
  {
    name: 'an unknown slot state',
    diagnostic: allowedLogicalDiagnostic({ slots: [{ slot: 0, state: 'foreign', pid: 1, ppid: 1, version: 2 }] }),
  },
  {
    name: 'a present row without owner numbers',
    diagnostic: allowedLogicalDiagnostic({ slots: [{ slot: 0, state: 'present', pid: null, ppid: null, version: null }] }),
  },
  {
    name: 'more than 32 slot rows',
    diagnostic: allowedLogicalDiagnostic({
      slots: Array.from({ length: 33 }, (_, slot) => ({ slot, state: 'absent', pid: null, ppid: null, version: null })),
    }),
  },
];

for (const scenario of INVALID_LOGICAL_DIAGNOSTICS) {
  test(`formatAdmissionFailure: ${scenario.name} becomes the fixed "unavailable" token`, () => {
    const error = scenario.define
      ? logicalTimeoutError(null, { define: scenario.define })
      : logicalTimeoutError(scenario.diagnostic);
    const line = formatAdmissionFailure('lbl', error);
    assert.equal(line, `${logicalTimeoutLine('lbl')}${LOGICAL_DIAGNOSTIC_MARKER}${LOGICAL_UNAVAILABLE}`);
    assert.doesNotMatch(line, /SYNTHETIC/, 'no synthetic detail is leaked by the refusal');
  });
}

test('formatAdmissionFailure: a host timeout with details stays byte-identical beside a logical diagnostic', () => {
  const error = new Error('HostSlotBroker: admission exceeded 1000ms waiting for CPU, memory, or capacity');
  error.code = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
  Object.defineProperty(error, 'details', {
    value: {
      waitedMs: 1000, admissionMs: 1000, polls: 1, lockMisses: 0, tenantCapDeferrals: 0, idleGated: 0,
      capacity: 4, usedCpu: 1, rows: 1, tenantRows: 1, stalePids: 0, lastWhy: 'no attempt reached selection yet',
    },
  });
  Object.defineProperty(error, 'logicalAdmissionDetails', { value: allowedLogicalDiagnostic() });
  const line = formatAdmissionFailure('lbl', error);
  assert.equal(line,
    '[lbl] admission expired after 1s: usedCpu 1/4, rows 1 (1 of this worktree), lock misses 0, tenant-cap deferrals 0, last: no attempt reached selection yet');
  assert.equal(line.includes(LOGICAL_DIAGNOSTIC_MARKER), false, 'the host line never grows a diagnostic suffix');
});

test('formatAdmissionFailure: a coded admission error with no logical diagnostic keeps the existing line', () => {
  const error = new Error('HostSlotBroker: admission queue is full');
  error.code = 'TEST_RESOURCE_ADMISSION_QUEUE_FULL';
  assert.equal('logicalAdmissionDetails' in error, false, 'control: the diagnostic really is absent');
  const line = formatAdmissionFailure('lbl', error);
  assert.equal(line, '[lbl] admission aborted: HostSlotBroker: admission queue is full');
  assert.equal(line.includes(LOGICAL_DIAGNOSTIC_MARKER), false);
});

for (const key of ['requestedCpu', 'lastCode', 'guardPending']) {
  test(`formatAdmissionFailure: ${key} is captured once before validation and serialization`, () => {
    const diagnostic = allowedLogicalDiagnostic();
    const initial = diagnostic[key];
    let reads = 0;
    Object.defineProperty(diagnostic, key, {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? initial : 'SYNTHETIC-STATEFUL-GETTER-SECRET';
      },
    });
    const line = formatAdmissionFailure('lbl', logicalTimeoutError(diagnostic));
    assert.equal(reads, 1, 'validation and serialization use the same captured value');
    assert.equal(line, `${logicalTimeoutLine('lbl')}${LOGICAL_DIAGNOSTIC_MARKER}${JSON.stringify(allowedLogicalDiagnostic())}`);
    assert.doesNotMatch(line, /SYNTHETIC/, 'a changing allowed getter cannot leak an unvalidated value');
  });
}

test('formatAdmissionFailure: slot projection never invokes an unlisted iterator', () => {
  const diagnostic = allowedLogicalDiagnostic();
  let iteratorReads = 0;
  Object.defineProperty(diagnostic.slots, Symbol.iterator, {
    get() {
      iteratorReads += 1;
      throw new Error('SYNTHETIC_UNLISTED_ITERATOR');
    },
  });
  const line = formatAdmissionFailure('lbl', logicalTimeoutError(diagnostic));
  assert.equal(iteratorReads, 0, 'only bounded numeric slot indices are read');
  assert.equal(line, `${logicalTimeoutLine('lbl')}${LOGICAL_DIAGNOSTIC_MARKER}${JSON.stringify(allowedLogicalDiagnostic())}`);
});

test('formatAdmissionFailure: slot length is captured once and bounds all index reads', () => {
  const diagnostic = allowedLogicalDiagnostic();
  const indices = [];
  let lengthReads = 0;
  diagnostic.slots = new Proxy(diagnostic.slots, {
    get(target, key, receiver) {
      if (key === 'length') return ++lengthReads === 1 ? 2 : 1000;
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        const index = Number(key);
        indices.push(index);
        if (index >= 2) throw new Error('SYNTHETIC_SLOT_BOUND_EXCEEDED');
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const line = formatAdmissionFailure('lbl', logicalTimeoutError(diagnostic));
  assert.equal(lengthReads, 1, 'the validated bound cannot change during projection');
  assert.deepEqual(indices, [0, 1], 'no slot outside the original bounded view is accessed');
  assert.equal(line, `${logicalTimeoutLine('lbl')}${LOGICAL_DIAGNOSTIC_MARKER}${JSON.stringify(allowedLogicalDiagnostic())}`);
});

// ---------------------------------------------------------------------------
// An admission/infrastructure primary must not hide a RECORDED red. The
// launcher attaches its partial receipt to the rethrown primary (`error.receipt`,
// tools/test-process-launcher.js); before this change every admission primary left as
// ADMISSION_EXIT_CODE (3) and the gate graded the phase INCONCLUSIVE "no test
// failed" even when a genuine FAIL row had already been recorded. The ONE shared
// rule now lives in tools/test-slot-broker.js#failurePrimaryExitCode, and the three
// catch sites that can carry such a receipt (the root launcher, the adapter CLI
// and the ctm project suite runner) all defer to it.
// ---------------------------------------------------------------------------

const {
  failurePrimaryExitCode, receiptRecordedFailRow,
} = require('../tools/test-slot-broker.js');
const { runAdapterCli } = require('../tools/test-runner-adapter.js');
const { reportCtmRunnerError } = require('../tools/test-ctm-gate-context.js');
const { reportWrapperFailure } = require('../tools/with-test-slots.js');

// A coded admission error, optionally carrying the launcher's partial receipt.
function admissionErrorCarrying(receipt) {
  const error = new Error('HostSlotBroker: admission queue is full');
  error.code = 'TEST_RESOURCE_ADMISSION_QUEUE_FULL';
  if (receipt !== undefined) Object.defineProperty(error, 'receipt', { value: receipt });
  return error;
}

// A launcher-shaped partial receipt. `verdicts` is one row verdict per recorded file.
function partialReceipt(verdicts, extra = {}) {
  return {
    verdict: verdicts.includes('FAIL') ? 'FAIL' : 'INCONCLUSIVE',
    tests: verdicts.map((verdict, index) => ({ file: `file-${index}.test.js`, verdict, exitCode: verdict === 'FAIL' ? 1 : 3 })),
    phases: verdicts.map((verdict, index) => ({ id: `file-${index}.test.js`, verdict })),
    ...extra,
  };
}

test('receiptRecordedFailRow: FAIL beats every non-FAIL row, and no/malformed input records nothing', () => {
  assert.equal(receiptRecordedFailRow(partialReceipt(['FAIL', 'PASS'])), true, 'a genuine FAIL row is recorded');
  assert.equal(receiptRecordedFailRow(partialReceipt(['PASS', 'INCONCLUSIVE'])), false, 'PASS/INCONCLUSIVE rows are not a red');
  assert.equal(receiptRecordedFailRow(partialReceipt([])), false, 'an empty row list records nothing');
  assert.equal(receiptRecordedFailRow(null), false);
  assert.equal(receiptRecordedFailRow(undefined), false);
  assert.equal(receiptRecordedFailRow('not a receipt'), false);
  assert.equal(receiptRecordedFailRow({ tests: 'not an array' }), false);
 // `phases` is the fallback projection when `tests` is absent.
  assert.equal(receiptRecordedFailRow({ phases: [{ verdict: 'FAIL' }] }), true);
 // A hostile row projection never manufactures a FAIL.
  const hostile = { tests: [{ get verdict() { throw new Error('SYNTHETIC row getter'); } }] };
  assert.equal(receiptRecordedFailRow(hostile), false, 'a throwing row getter records no FAIL');
});

test('failurePrimaryExitCode: 1 for a recorded FAIL row, ADMISSION_EXIT_CODE (3) otherwise', () => {
  assert.equal(failurePrimaryExitCode(admissionErrorCarrying(partialReceipt(['FAIL']))), 1, 'a recorded FAIL row wins');
  assert.equal(failurePrimaryExitCode(admissionErrorCarrying(partialReceipt(['FAIL', 'PASS']))), 1);
  assert.equal(failurePrimaryExitCode(admissionErrorCarrying(partialReceipt(['PASS']))), ADMISSION_EXIT_CODE, 'PASS-only keeps INCONCLUSIVE');
  assert.equal(failurePrimaryExitCode(admissionErrorCarrying(partialReceipt([]))), ADMISSION_EXIT_CODE, 'a rowless infrastructure primary keeps 3');
  assert.equal(failurePrimaryExitCode(admissionErrorCarrying()), ADMISSION_EXIT_CODE, 'no receipt keeps 3');
  assert.equal(failurePrimaryExitCode(admissionErrorCarrying(null)), ADMISSION_EXIT_CODE);
 // A throwing receipt accessor is contained, never propagated.
  const throwing = Object.defineProperty(admissionErrorCarrying(), 'receipt', { get() { throw new Error('SYNTHETIC accessor'); }, configurable: true });
  assert.equal(failurePrimaryExitCode(throwing), ADMISSION_EXIT_CODE);
  assert.equal(failurePrimaryExitCode(null), ADMISSION_EXIT_CODE);
});

// A fake `proc` for runAdapterCli: captures exitCode writes and the stderr lines,
// and never fires the pre-settle `exit` handler.
function fakeAdapterProc() {
  const writes = [];
  return { exitCode: undefined, writes, stderr: { write: (line) => { writes.push(line); return true; } }, once: () => {} };
}

test('runAdapterCli: a recorded FAIL row leaves as exit 1, still printing one admission line', async () => {
  const proc = fakeAdapterProc();
  await runAdapterCli(() => Promise.reject(admissionErrorCarrying(partialReceipt(['FAIL', 'PASS']))), proc);
  assert.equal(proc.exitCode, 1, 'a recorded FAIL row beats the INCONCLUSIVE admission exit');
  assert.equal(proc.writes.length, 1);
  assert.match(proc.writes[0], ADMISSION_LINE_RE, 'the truthful admission diagnostic is still printed');
});

test('runAdapterCli: PASS-only rows after an admission expiry still exit 3 (INCONCLUSIVE)', async () => {
  const proc = fakeAdapterProc();
  await runAdapterCli(() => Promise.reject(admissionErrorCarrying(partialReceipt(['PASS']))), proc);
  assert.equal(proc.exitCode, ADMISSION_EXIT_CODE);
});

test('runAdapterCli: an admission primary with no rows still exits 3', async () => {
  const proc = fakeAdapterProc();
  await runAdapterCli(() => Promise.reject(admissionErrorCarrying(partialReceipt([]))), proc);
  assert.equal(proc.exitCode, ADMISSION_EXIT_CODE);
});

// reportCtmRunnerError writes console.error and sets the real process.exitCode;
// capture both and restore afterwards.
function withCapturedRunnerError(error) {
  const priorExitCode = process.exitCode;
  const priorError = console.error;
  const lines = [];
  console.error = (line) => { lines.push(line); };
  try {
    reportCtmRunnerError(error);
    return { exitCode: process.exitCode, lines };
  } finally {
    console.error = priorError;
    process.exitCode = priorExitCode;
  }
}

test('reportCtmRunnerError (ctm project suite runner): a recorded FAIL row leaves as exit 1', () => {
  const { exitCode, lines } = withCapturedRunnerError(admissionErrorCarrying(partialReceipt(['FAIL'])));
  assert.equal(exitCode, 1, 'the FAIL exit wins over the INCONCLUSIVE admission exit');
  assert.equal(lines.length, 1);
  assert.match(lines[0], ADMISSION_LINE_RE);
});

test('reportCtmRunnerError: PASS-only rows keep exit 3; a rowless infrastructure primary keeps exit 3', () => {
  assert.equal(withCapturedRunnerError(admissionErrorCarrying(partialReceipt(['PASS']))).exitCode, ADMISSION_EXIT_CODE);
  assert.equal(withCapturedRunnerError(admissionErrorCarrying(partialReceipt([]))).exitCode, ADMISSION_EXIT_CODE);
  assert.equal(withCapturedRunnerError(admissionErrorCarrying()).exitCode, ADMISSION_EXIT_CODE);
});

// The with-test-slots wrapper's process-level projection: `write` captures the
// diagnostic so the real stderr is never touched.
function captureWrapperFailure(error) {
  const lines = [];
  const exitCode = reportWrapperFailure(error, { write: (line) => lines.push(line) });
  return { exitCode, lines };
}

test('reportWrapperFailure (root launcher): a recorded FAIL row leaves as exit 1, diagnostic still printed', () => {
  const { exitCode, lines } = captureWrapperFailure(admissionErrorCarrying(partialReceipt(['FAIL', 'PASS'])));
  assert.equal(exitCode, 1, 'a recorded FAIL row beats the INCONCLUSIVE admission exit');
  assert.equal(lines.length, 1);
  assert.match(lines[0], ADMISSION_LINE_RE);
});

test('reportWrapperFailure: PASS-only rows keep exit 3; no receipt keeps exit 3; a non-admission error keeps exit 1', () => {
  assert.equal(captureWrapperFailure(admissionErrorCarrying(partialReceipt(['PASS']))).exitCode, ADMISSION_EXIT_CODE);
  assert.equal(captureWrapperFailure(admissionErrorCarrying()).exitCode, ADMISSION_EXIT_CODE);
  assert.equal(captureWrapperFailure(new Error('plain spawn failure')).exitCode, 1, 'a non-admission error was always exit 1');
});
