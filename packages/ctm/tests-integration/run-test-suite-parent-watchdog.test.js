'use strict';

// (incident): mirrors tests-integration/
// env-guard-parent-watchdog.test.js one process boundary UP -- that test proved a
// test-file CHILD exits when its parent (the runner) dies; this proves the RUNNER
// itself exits when ITS OWN parent dies. Before this fix, two `ctm-test` runner
// processes spun at 100% CPU for 1h50m after their tool-call wrapper was killed,
// driving host 5-min load to 76 before being reaped by hand.
//
// RESIDUAL GAP RESOLVED: this test originally gave the
// runner TWO fixture files specifically to dodge a single-file `spawnSync`
// special case in the old captured-spawn execution path that blocked the entire
// thread (including every timer) until that one child exited -- no setInterval-
// based watchdog could fire while blocked there. That legacy path (and its
// `spawnSync`-for-a-lone-file special case) was removed entirely: the shared
// explicit launcher (tools/test-process-launcher.js) always uses an async,
// non-blocking `spawn` per file regardless of how many files are requested, so
// a single-file invocation is now covered by this watchdog too. The two-file
// setup below is kept for coverage breadth, not to route around a gap.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { performance } = require('node:perf_hooks');
const { waitFor } = require('../../../tools/wait-for');
const {
  CTM_ENV_GUARD_PATH,
  NETWORK_GUARD_PATH,
  CTM_AGENT_GUARD_PRELOAD_PATH,
  TIER_FILE_TIMEOUT_MS,
} = require('../../../tools/lib-test-env');

const RUNNER = path.join(__dirname, '..', 'bin', 'run-test-suite.js');
const WAIT_FOR_PATH = path.resolve(__dirname, '..', '..', '..', 'tools', 'wait-for.js');
const FIXTURE_HANG_GUARD_MS = 30_000;
const FIXTURE_SETUP_GUARD_MS = 30_000;
const FIXTURE_CLEANUP_GUARD_MS = 30_000;
const OUTPUT_TAIL_LIMIT = 2048;
const WATCHDOG_DIAGNOSTIC_PREFIX = '[ctm-test-suite] parent ';
const INVALID_RUNNER_NODE_OPTIONS = 'runner watchdog fixture: invalid env-guard option authority';

function parentLossEvidenceReady(presence, receipt, targetSeen) {
  return presence.state === 'absent' && receipt?.code === 75 && targetSeen === true;
}

// One file-wide monotonic deadline is derived from the
// integration tier's existing hang guard. Parent-side setup, observation, and cleanup waits each
// allocate from that same deadline, with time reserved for both cleanup phases; no individual
// phase receives a fresh copy of the full file budget or a host-speed verdict.
const RUNNER_EXIT_HANG_GUARD_MS = Math.floor(TIER_FILE_TIMEOUT_MS.integration * 0.9);
const RUNNER_FILE_DEADLINE_MS = performance.now() + RUNNER_EXIT_HANG_GUARD_MS;

function remainingFixtureHangGuardMs({ deadlineMs, nowMs, capMs, reserveMs = 0 }) {
  return Math.max(0, Math.min(capMs, deadlineMs - nowMs - reserveMs));
}

function fixtureWaitBudget(capMs, reserveMs = 0) {
  return remainingFixtureHangGuardMs({
    deadlineMs: RUNNER_FILE_DEADLINE_MS,
    nowMs: performance.now(),
    capMs,
    reserveMs,
  });
}

function stripOneRunnerEnvGuardRequire(nodeOptions) {
  // Node 25.2.1 NODE_OPTIONS tokenization uses ASCII spaces outside quotes and
  // backslash escaping inside quotes; preserve every raw byte except the one span.
  // https://nodejs.org/download/release/v25.2.1/docs/api/cli.html#node_optionsoptions
  // https://github.com/nodejs/node/blob/v25.2.1/src/node_options.cc#L1973
  const raw = String(nodeOptions || '');
  const expectedToken = `--require=${CTM_ENV_GUARD_PATH}`;
  const spans = [];
  let spanStart = 0;
  let inQuotes = false;

  for (let index = 0; index <= raw.length; index += 1) {
    const char = raw[index];
    if (index === raw.length || (!inQuotes && char === ' ')) {
      if (spanStart < index) spans.push({ start: spanStart, end: index });
      spanStart = index + 1;
      continue;
    }
    if (inQuotes && char === '\\') {
      if (index + 1 >= raw.length) throw new Error(INVALID_RUNNER_NODE_OPTIONS);
      index += 1;
      continue;
    }
    if (char === '"') inQuotes = !inQuotes;
  }

  if (inQuotes) throw new Error(INVALID_RUNNER_NODE_OPTIONS);
  const matches = spans.filter(({ start, end }) => raw.slice(start, end) === expectedToken);
  if (matches.length !== 1) throw new Error(INVALID_RUNNER_NODE_OPTIONS);
  const [{ start, end }] = matches;
  return raw.slice(0, start) + raw.slice(end);
}

test('runner option isolation removes only one canonical env-guard span', () => {
  const envGuardToken = `--require=${CTM_ENV_GUARD_PATH}`;
  assert.equal(stripOneRunnerEnvGuardRequire(envGuardToken), '');
  const quotedOption = `--inspect="value with \\"quote\\" and ${envGuardToken}"`;
  const surrounded = `--trace-warnings ${envGuardToken} ${quotedOption}  --other=tail`;
  assert.equal(stripOneRunnerEnvGuardRequire(surrounded), `--trace-warnings  ${quotedOption}  --other=tail`);

  const invalidOptions = [
    'missing',
    `${envGuardToken} ${envGuardToken}`,
    `"${envGuardToken}"`,
    '--inspect="unclosed',
    '--inspect="trailing\\',
  ];
  for (const [index, raw] of invalidOptions.entries()) {
    assert.throws(() => stripOneRunnerEnvGuardRequire(raw),
      (error) => error instanceof Error && error.message === INVALID_RUNNER_NODE_OPTIONS,
      `invalid runner options case ${index} must fail with fixed authority text`);
  }
});

test('parent-loss evidence distinguishes PID absence from complete target proof', () => {
  const absent = { state: 'absent' };
  const present = { state: 'present' };
  const watchdogReceipt = { code: 75 };

  assert.equal(parentLossEvidenceReady(present, watchdogReceipt, true), false,
    'present PID remains incomplete even with complete exit and target proof');
  assert.equal(parentLossEvidenceReady(absent, null, false), false,
    'absent PID without an exit receipt remains incomplete');
  assert.equal(parentLossEvidenceReady(absent, watchdogReceipt, false), false,
    'exit 75 without the target diagnostic remains incomplete');
  assert.equal(parentLossEvidenceReady(absent, { code: 0 }, true), false,
    'target diagnostic with normal exit code remains incomplete');
  assert.equal(parentLossEvidenceReady(absent, watchdogReceipt, true), true,
    'absent PID with exit 75 and target diagnostic is complete');
});

test('watchdog fixture reserves cleanup within one shared file hang budget', () => {
  const deadlineMs = 270_000;
  assert.equal(remainingFixtureHangGuardMs({ deadlineMs, nowMs: 0, capMs: 270_000, reserveMs: 60_000 }), 210_000);
  assert.equal(remainingFixtureHangGuardMs({ deadlineMs, nowMs: 50_000, capMs: 270_000, reserveMs: 60_000 }), 160_000,
    'setup/normal-control cost consumes the shared budget instead of opening a fresh parent-loss pool');
  assert.equal(remainingFixtureHangGuardMs({ deadlineMs, nowMs: 0, capMs: 30_000, reserveMs: 60_000 }), 30_000,
    'the setup cap remains the tighter bound');
  assert.equal(remainingFixtureHangGuardMs({ deadlineMs, nowMs: 220_000, capMs: 30_000, reserveMs: 30_000 }), 20_000,
    'cleanup reserve remains inside the same deadline');
  assert.equal(remainingFixtureHangGuardMs({ deadlineMs, nowMs: 265_000, capMs: 30_000 }), 5_000,
    'reserve defaults to zero without resetting the file deadline');
  assert.equal(remainingFixtureHangGuardMs({ deadlineMs, nowMs: 280_000, capMs: 30_000 }), 0,
    'an exhausted shared budget allocates no fresh timeout');
});

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function safeCode(error) {
  return String(error && (error.code || error.name) || 'unknown').slice(0, 80);
}

function pidPresence(pid) {
  if (!validPid(pid)) return { state: 'unknown', code: 'invalid-pid' };
  try {
    process.kill(pid, 0);
    return { state: 'present' };
  } catch (error) {
    if (error && error.code === 'ESRCH') return { state: 'absent' };
    return { state: 'unknown', code: safeCode(error) };
  }
}

function readReceipt(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function fixtureSource(name, readyPath, releasePath) {
  return `'use strict';
const fs = require('node:fs');
const test = require('node:test');
const { waitFor } = require(${JSON.stringify(WAIT_FOR_PATH)});
const readyPath = ${JSON.stringify(readyPath)};
const releasePath = ${JSON.stringify(releasePath)};
test('waits for the owned runner fixture release marker', async () => {
  const temporary = readyPath + '.tmp-' + process.pid;
  fs.writeFileSync(temporary, JSON.stringify({ fixture: ${JSON.stringify(name)}, pid: process.pid }), { mode: 0o600 });
  fs.renameSync(temporary, readyPath);
  await waitFor(() => fs.existsSync(releasePath), {
    timeoutMs: ${FIXTURE_HANG_GUARD_MS}, intervalMs: 25, label: ${JSON.stringify(`${name} release marker`)},
  });
});
`;
}

function exitObserverSource(exitReceiptPath) {
  return `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const runnerPath = path.resolve(${JSON.stringify(RUNNER)});
const receiptPath = ${JSON.stringify(exitReceiptPath)};
const guardKeys = {
  env: require.resolve(${JSON.stringify(CTM_ENV_GUARD_PATH)}),
  network: require.resolve(${JSON.stringify(NETWORK_GUARD_PATH)}),
  agent: require.resolve(${JSON.stringify(CTM_AGENT_GUARD_PRELOAD_PATH)}),
};
if (typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === runnerPath) {
  process.once('exit', (code) => {
    try {
      const temporary = receiptPath + '.tmp-' + process.pid;
      const guards = {
        env: Boolean(require.cache[guardKeys.env]),
        network: Boolean(require.cache[guardKeys.network]),
        agent: Boolean(require.cache[guardKeys.agent]),
      };
      fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, code, guards }), { mode: 0o600 });
      fs.renameSync(temporary, receiptPath);
    }
    catch { /* the runner's exit must not be changed by diagnostic receipt failure */ }
  });
}
`;
}

function createRunnerWatchdogFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runner-watchdog-'));
  const paths = {
    fixtureA: path.join(root, 'slow-fixture-a.test.js'),
    fixtureB: path.join(root, 'slow-fixture-b.test.js'),
    readyA: path.join(root, 'fixture-a-ready.json'),
    readyB: path.join(root, 'fixture-b-ready.json'),
    release: path.join(root, 'release-fixtures'),
    runnerExit: path.join(root, 'runner-exit.json'),
    observer: path.join(root, 'runner-exit-observer.cjs'),
  };
  const runnerPidMarker = `RUNNER_PID_${crypto.randomUUID()}=`;
  const facts = {
    wrapperPid: null,
    wrapperStatusAtRelease: null,
    runnerPid: null,
    runnerStatusBeforeParentLoss: null,
    runnerStatusAtDeadline: null,
    parentLossBoundary: null,
    runnerExitReceipt: null,
    fixtureReady: { a: null, b: null },
    pidDisappearance: { runner: null, fixtureA: null, fixtureB: null },
    wrapperKillAccepted: null,
    parentErrorCode: null,
    parentExit: null,
    parentClose: null,
    parentClosed: false,
    stdoutClosed: false,
    stderrClosed: false,
    releaseWritten: false,
    rootRemoved: false,
    parentDeathDiagnosticSeen: false,
    stdoutTail: '',
    stderrTail: '',
    runnerPidMarkerError: null,
  };
  let parent = null;
  let cleanupPromise = null;
  let stdoutLineTail = '';

  const appendTail = (key, chunk) => {
    const text = String(chunk || '');
    const combined = facts[key] + text;
    facts[key] = combined.length > OUTPUT_TAIL_LIMIT ? combined.slice(-OUTPUT_TAIL_LIMIT) : combined;
  };

  const observeStderr = (chunk) => {
    const text = String(chunk || '');
    const overlap = facts.stderrTail.slice(-(WATCHDOG_DIAGNOSTIC_PREFIX.length - 1));
    if (`${overlap}${text}`.includes(WATCHDOG_DIAGNOSTIC_PREFIX)) facts.parentDeathDiagnosticSeen = true;
    appendTail('stderrTail', text);
  };

  const consumeRunnerPidMarker = (chunk) => {
    const lines = `${stdoutLineTail}${String(chunk || '')}`.split(/\r?\n/);
    stdoutLineTail = lines.pop().slice(-256);
    for (const line of lines) {
      if (!line.startsWith(runnerPidMarker)) continue;
      const rawPid = line.slice(runnerPidMarker.length);
      if (!/^[1-9]\d*$/.test(rawPid) || !validPid(Number(rawPid))) {
        facts.runnerPidMarkerError = 'invalid-runner-pid-marker';
        continue;
      }
      const parsed = Number(rawPid);
      if (facts.runnerPid && facts.runnerPid !== parsed) facts.runnerPidMarkerError = 'conflicting-runner-pid-markers';
      else facts.runnerPid = parsed;
    }
  };

  function writeReleaseMarker() {
    if (facts.releaseWritten) return;
    const temporary = `${paths.release}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, 'release\n', { mode: 0o600 });
    fs.renameSync(temporary, paths.release);
    facts.releaseWritten = true;
  }

  function attachParentObservers() {
    parent.stdout?.on('data', (chunk) => {
      appendTail('stdoutTail', chunk);
      consumeRunnerPidMarker(chunk);
    });
    parent.stderr?.on('data', observeStderr);
    parent.stdout?.on('close', () => { facts.stdoutClosed = true; });
    parent.stderr?.on('close', () => { facts.stderrClosed = true; });
    parent.on('error', (error) => { facts.parentErrorCode = safeCode(error); });
    parent.on('exit', (code, signal) => { facts.parentExit = { code, signal: signal || null }; });
    parent.on('close', (code, signal) => {
      facts.parentClosed = true;
      facts.parentClose = { code, signal: signal || null };
    });
  }

  function spawnWrapper() {
    const fixturePaths = [paths.fixtureA, paths.fixtureB];
    // Keep the wrapper guarded; isolate only the synthetic runner so its own target
    // watchdog, not the inherited env-guard watchdog, owns the parent-loss observation.
    const runnerNodeOptions = stripOneRunnerEnvGuardRequire(process.env.NODE_OPTIONS || '');
    const preloadOption = `--require ${JSON.stringify(paths.observer)}`;
    const parentScript = `
      const { spawn } = require('node:child_process');
      const runner = ${JSON.stringify(RUNNER)};
      const fixtures = ${JSON.stringify(fixturePaths)};
      const runnerPidMarker = ${JSON.stringify(runnerPidMarker)};
      const runnerEnv = {
        ...process.env,
        NODE_OPTIONS: [${JSON.stringify(runnerNodeOptions)}, ${JSON.stringify(preloadOption)}].filter(Boolean).join(' '),
        CTM_TEST_PARENT_WATCHDOG_MS: '200',
      };
      const child = spawn(process.execPath, [runner, ...fixtures], {
        stdio: ['ignore', 1, 2],
        env: runnerEnv,
      });
      let completed = false;
      const keepAlive = setInterval(() => {}, 1000);
      const finish = (code) => {
        if (completed) return;
        completed = true;
        clearInterval(keepAlive);
        process.exitCode = code;
      };
      child.once('error', (error) => {
        try { process.stderr.write('RUNNER_SPAWN_ERROR:' + (error && error.code || 'unknown') + '\\n'); } catch {}
        finish(1);
      });
      child.once('exit', (code) => finish(Number.isInteger(code) ? code : 1));
      if (child.pid) process.stdout.write(runnerPidMarker + String(child.pid) + '\\n');
      else finish(1);
    `;
    const wrapperEnv = { ...process.env };
    delete wrapperEnv.NODE_TEST_CONTEXT;
    parent = spawn(process.execPath, ['-e', parentScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: wrapperEnv,
    });
    facts.wrapperPid = parent.pid || null;
    attachParentObservers();
  }

  function writeOwnedFiles() {
    fs.writeFileSync(paths.fixtureA, fixtureSource('fixture-a', paths.readyA, paths.release), { mode: 0o600 });
    fs.writeFileSync(paths.fixtureB, fixtureSource('fixture-b', paths.readyB, paths.release), { mode: 0o600 });
    fs.writeFileSync(paths.observer, exitObserverSource(paths.runnerExit), { mode: 0o600 });
  }

  async function waitForRunnerPid() {
    return waitFor(() => {
      if (facts.runnerPidMarkerError) throw new Error(facts.runnerPidMarkerError);
      if (facts.runnerPid) return facts.runnerPid;
      if (facts.parentErrorCode) throw new Error(`wrapper spawn error: ${facts.parentErrorCode}`);
      if (facts.parentClosed) throw new Error('wrapper closed before strict runner PID marker');
      return false;
    }, {
      timeoutMs: fixtureWaitBudget(FIXTURE_SETUP_GUARD_MS, 2 * FIXTURE_CLEANUP_GUARD_MS),
      intervalMs: 25,
      label: 'strict runner PID marker',
    });
  }

  function readReadyReceipt(filePath, expectedFixture) {
    const receipt = readReceipt(filePath);
    if (!receipt) return null;
    if (receipt.fixture !== expectedFixture || !validPid(receipt.pid)) {
      throw new Error(`invalid ${expectedFixture} readiness receipt`);
    }
    return { fixture: expectedFixture, pid: receipt.pid };
  }

  function parseRunnerExitReceipt(receipt) {
    if (!receipt) return null;
    const guards = receipt.guards;
    if (!validPid(receipt.pid) || !Number.isInteger(receipt.code)
        || !guards || typeof guards.env !== 'boolean'
        || typeof guards.network !== 'boolean' || typeof guards.agent !== 'boolean') {
      throw new Error('invalid runner exit receipt');
    }
    if (facts.runnerPid && receipt.pid !== facts.runnerPid) {
      throw new Error('runner exit receipt PID did not match the strict PID marker');
    }
    return {
      pid: receipt.pid,
      code: receipt.code,
      guards: { env: guards.env, network: guards.network, agent: guards.agent },
    };
  }

  async function waitForFixtureReadiness() {
    const ready = await waitFor(() => {
      const a = readReadyReceipt(paths.readyA, 'fixture-a');
      const b = readReadyReceipt(paths.readyB, 'fixture-b');
      return a && b ? { a, b } : false;
    }, {
      timeoutMs: fixtureWaitBudget(FIXTURE_SETUP_GUARD_MS, 2 * FIXTURE_CLEANUP_GUARD_MS),
      intervalMs: 25,
      label: 'both child fixture readiness receipts',
    });
    facts.fixtureReady = ready;
    for (const [name, receipt] of [['fixture-a', ready.a], ['fixture-b', ready.b]]) {
      const presence = pidPresence(receipt.pid);
      if (presence.state !== 'present') throw new Error(`${name} was ready but PID state was ${presence.state}${presence.code ? `:${presence.code}` : ''}`);
    }
    return ready;
  }

  async function start() {
    writeOwnedFiles();
    spawnWrapper();
    await waitForRunnerPid();
    facts.runnerStatusBeforeParentLoss = pidPresence(facts.runnerPid);
    if (facts.runnerStatusBeforeParentLoss.state !== 'present') {
      throw new Error(`runner PID was not present after its marker: ${facts.runnerStatusBeforeParentLoss.state}`);
    }
    await waitForFixtureReadiness();
  }

  async function waitForRunnerExitReceipt() {
    const receipt = await waitFor(() => {
      const result = parseRunnerExitReceipt(readReceipt(paths.runnerExit));
      if (!result) return false;
      return result;
    }, {
      timeoutMs: fixtureWaitBudget(FIXTURE_CLEANUP_GUARD_MS, 2 * FIXTURE_CLEANUP_GUARD_MS),
      intervalMs: 25,
      label: 'runner exit receipt',
    });
    facts.runnerExitReceipt = receipt;
    return receipt;
  }

  function readRunnerExitReceipt() {
    return parseRunnerExitReceipt(readReceipt(paths.runnerExit));
  }

  async function waitForPidAbsence(pid, label) {
    return waitFor(() => {
      const presence = pidPresence(pid);
      if (presence.state === 'absent') return presence;
      if (presence.state === 'unknown') throw new Error(`${label} PID state unknown: ${presence.code}`);
      return false;
    }, {
      timeoutMs: fixtureWaitBudget(FIXTURE_CLEANUP_GUARD_MS),
      intervalMs: 50,
      label: `${label} disappearance`,
    });
  }

  function refreshCleanupReceipts(errors) {
    try {
      const a = readReadyReceipt(paths.readyA, 'fixture-a');
      if (a) facts.fixtureReady.a = a;
    } catch (error) { errors.push(error); }
    try {
      const b = readReadyReceipt(paths.readyB, 'fixture-b');
      if (b) facts.fixtureReady.b = b;
    } catch (error) { errors.push(error); }
    try {
      const receipt = parseRunnerExitReceipt(readReceipt(paths.runnerExit));
      if (receipt) {
        facts.runnerExitReceipt = receipt;
        if (!facts.runnerPid) facts.runnerPid = receipt.pid;
      }
    } catch (error) { errors.push(error); }
  }

  function diagnostics() {
    return {
      runnerPid: facts.runnerPid,
      runnerStatusBeforeParentLoss: facts.runnerStatusBeforeParentLoss,
      runnerStatusAtDeadline: facts.runnerStatusAtDeadline,
      parentLossBoundary: facts.parentLossBoundary,
      runnerExitReceipt: facts.runnerExitReceipt,
      fixtureReady: facts.fixtureReady,
      pidDisappearance: facts.pidDisappearance,
      wrapper: {
        pid: facts.wrapperPid,
        statusAtRelease: facts.wrapperStatusAtRelease,
        killAccepted: facts.wrapperKillAccepted,
        errorCode: facts.parentErrorCode,
        exit: facts.parentExit,
        close: facts.parentClose,
        closed: facts.parentClosed,
        stdoutClosed: facts.stdoutClosed,
        stderrClosed: facts.stderrClosed,
      },
      releaseWritten: facts.releaseWritten,
      rootRemoved: facts.rootRemoved,
      parentDeathDiagnosticSeen: facts.parentDeathDiagnosticSeen,
      outputTails: { stdout: facts.stdoutTail, stderr: facts.stderrTail },
    };
  }

  function captureParentLossBoundary() {
    let runnerExitReceipt = null;
    let runnerExitReceiptErrorCode = null;
    try {
      runnerExitReceipt = parseRunnerExitReceipt(readReceipt(paths.runnerExit));
    } catch (error) {
      runnerExitReceiptErrorCode = safeCode(error);
    }
    facts.parentLossBoundary = {
      runnerPidStatus: facts.runnerStatusAtDeadline,
      runnerExitReceipt,
      runnerExitReceiptErrorCode,
      wrapperExit: facts.parentExit,
      wrapperClose: facts.parentClose,
      wrapperClosed: facts.parentClosed,
      stdoutClosed: facts.stdoutClosed,
      stderrClosed: facts.stderrClosed,
      parentDeathDiagnosticSeen: facts.parentDeathDiagnosticSeen,
      outputTails: { stdout: facts.stdoutTail, stderr: facts.stderrTail },
    };
  }

  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const errors = [];
      try { writeReleaseMarker(); } catch (error) { errors.push(error); }

      if (parent) {
        try {
          await waitFor(() => facts.parentClosed ? facts.parentClose : false, {
            timeoutMs: fixtureWaitBudget(FIXTURE_CLEANUP_GUARD_MS, FIXTURE_CLEANUP_GUARD_MS),
            intervalMs: 25,
            label: 'wrapper close including inherited runner output FDs',
          });
        } catch (error) { errors.push(error); }
        if (!facts.parentClosed || !facts.stdoutClosed || !facts.stderrClosed) {
          errors.push(new Error('wrapper close did not prove both inherited output streams closed'));
        }
      }

      refreshCleanupReceipts(errors);
      if (parent && (!facts.runnerPid || !facts.fixtureReady.a || !facts.fixtureReady.b)) {
        errors.push(new Error('wrapper was created but runner identity or fixture readiness is unproved; child closure is incomplete'));
      }
      const pids = {
        runner: facts.runnerPid,
        fixtureA: facts.fixtureReady.a && facts.fixtureReady.a.pid,
        fixtureB: facts.fixtureReady.b && facts.fixtureReady.b.pid,
      };
      const checks = await Promise.allSettled(Object.entries(pids)
        .filter(([, pid]) => pid !== null && pid !== undefined)
        .map(async ([name, pid]) => {
          if (!validPid(pid)) throw new Error(`invalid known ${name} PID`);
          facts.pidDisappearance[name] = await waitForPidAbsence(pid, name);
        }));
      for (const result of checks) if (result.status === 'rejected') errors.push(result.reason);

      if (errors.length) {
        if (errors.length === 1) throw errors[0];
        throw new AggregateError(errors, 'runner watchdog fixture cleanup could not prove closure');
      }
      await fs.promises.rm(root, { recursive: true, force: false });
      facts.rootRemoved = true;
    })();
    return cleanupPromise;
  }

  return {
    facts,
    start,
    release: writeReleaseMarker,
    waitForRunnerExitReceipt,
    readRunnerExitReceipt,
    captureParentLossBoundary,
    killWrapper: () => {
      facts.wrapperKillAccepted = parent ? parent.kill('SIGKILL') : false;
      return facts.wrapperKillAccepted;
    },
    cleanup,
    diagnostics,
    retainedRootPath: () => facts.rootRemoved ? null : root,
  };
}

async function runRunnerWatchdogScenario({ loseParent, onErrorDiagnostic }) {
  const fixture = createRunnerWatchdogFixture();
  let hasPrimaryError = false;
  let primaryError;
  try {
    await fixture.start();
    if (loseParent) {
      const parent = fixture.facts;
      // Only the existing intentional wrapper SIGKILL is used in this scenario.
      fixture.killWrapper();
      const runnerPid = parent.runnerPid;
      const waitLabel = 'runner disappearance under shared integration-tier watchdog hang guard';
      try {
        parent.runnerStatusAtDeadline = await waitFor(() => {
          const presence = pidPresence(runnerPid);
          if (presence.state === 'unknown') throw new Error(`runner PID state unknown: ${presence.code}`);
          const receipt = fixture.readRunnerExitReceipt();
          return parentLossEvidenceReady(presence, receipt, parent.parentDeathDiagnosticSeen) ? presence : false;
        }, { timeoutMs: fixtureWaitBudget(RUNNER_EXIT_HANG_GUARD_MS, 2 * FIXTURE_CLEANUP_GUARD_MS), intervalMs: 50, label: waitLabel });
      } catch (error) {
        parent.runnerStatusAtDeadline = pidPresence(runnerPid);
        fixture.captureParentLossBoundary();
        throw error;
      }
      fixture.captureParentLossBoundary();
    } else {
      fixture.facts.wrapperStatusAtRelease = pidPresence(fixture.facts.wrapperPid);
      if (fixture.facts.wrapperStatusAtRelease.state !== 'present' || fixture.facts.parentExit || fixture.facts.parentClosed) {
        throw new Error(`wrapper was not live at normal-control release: ${fixture.facts.wrapperStatusAtRelease.state}`);
      }
      fixture.release();
      await fixture.waitForRunnerExitReceipt();
    }
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  }

  let hasCleanupError = false;
  let cleanupError = null;
  try { await fixture.cleanup(); } catch (error) { hasCleanupError = true; cleanupError = error; }
  let hasDiagnosticError = false;
  let diagnosticError;
  if (hasPrimaryError || hasCleanupError) {
    const errorFacts = fixture.diagnostics();
    const retainedRootPath = fixture.retainedRootPath();
    if (retainedRootPath) errorFacts.retainedRootPath = retainedRootPath;
    try { onErrorDiagnostic?.(`runner watchdog fixture error facts: ${JSON.stringify(errorFacts)}`); }
    catch (error) { hasDiagnosticError = true; diagnosticError = error; }
  }
  const errors = [
    ...(hasPrimaryError ? [primaryError] : []),
    ...(hasCleanupError ? [cleanupError] : []),
    ...(hasDiagnosticError ? [diagnosticError] : []),
  ];
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    const cause = hasPrimaryError ? primaryError : (hasCleanupError ? cleanupError : diagnosticError);
    throw new AggregateError(errors, 'runner watchdog fixture failed and cleanup/reporting was incomplete', { cause });
  }
  return fixture.diagnostics();
}

// Both scenarios share inherited broker authority: run ordinary completion before
// intentionally interrupting a borrower. Dead-borrower physical recovery remains unproved.
test('normal completion control: held runner fixtures finish after explicit release while parent lives', async (t) => {
  const facts = await runRunnerWatchdogScenario({ loseParent: false, onErrorDiagnostic: (message) => t.diagnostic(message) });
  t.diagnostic(`bounded runner facts: ${JSON.stringify(facts)}`);
  const diagnostic = `bounded runner facts: ${JSON.stringify(facts)}`;
  assert.equal(facts.runnerExitReceipt && facts.runnerExitReceipt.code, 0, `runner should complete with exit code 0; ${diagnostic}`);
  const guards = facts.runnerExitReceipt && facts.runnerExitReceipt.guards;
  assert.equal(guards && guards.env, false, `synthetic runner must not load env-guard; ${diagnostic}`);
  assert.equal(guards && guards.network, true, `synthetic runner must retain network guard; ${diagnostic}`);
  assert.equal(guards && guards.agent, true, `synthetic runner must retain agent guard; ${diagnostic}`);
  assert.equal(facts.wrapper.exit && facts.wrapper.exit.code, 0, `wrapper should exit naturally with code 0; ${diagnostic}`);
  assert.equal(facts.wrapper.exit && facts.wrapper.exit.signal, null, `wrapper should not be signaled; ${diagnostic}`);
  assert.equal(facts.wrapper.closed, true, `wrapper close should join inherited runner output; ${diagnostic}`);
  assert.equal(facts.wrapper.stdoutClosed && facts.wrapper.stderrClosed, true, `both output streams should close; ${diagnostic}`);
  assert.equal(facts.parentDeathDiagnosticSeen, false,
    `normal completion must not report parent death; ${diagnostic}`);
  assert.equal(facts.pidDisappearance.runner && facts.pidDisappearance.runner.state, 'absent', `runner PID must be gone; ${diagnostic}`);
  assert.equal(facts.pidDisappearance.fixtureA && facts.pidDisappearance.fixtureA.state, 'absent', `fixture A PID must be gone; ${diagnostic}`);
  assert.equal(facts.pidDisappearance.fixtureB && facts.pidDisappearance.fixtureB.state, 'absent', `fixture B PID must be gone; ${diagnostic}`);
});

test('the runner itself exits when its own parent process dies (parent-death watchdog, core-async path)', async (t) => {
  const facts = await runRunnerWatchdogScenario({ loseParent: true, onErrorDiagnostic: (message) => t.diagnostic(message) });
  t.diagnostic(`bounded runner facts: ${JSON.stringify(facts)}`);
  const diagnostic = `bounded runner facts: ${JSON.stringify(facts)}`;
  assert.equal(facts.wrapper.killAccepted, true, `the wrapper SIGKILL must be accepted; ${diagnostic}`);
  assert.equal(facts.wrapper.exit && facts.wrapper.exit.signal, 'SIGKILL', `the wrapper must exit from the intentional SIGKILL; ${diagnostic}`);
  assert.equal(facts.runnerStatusAtDeadline && facts.runnerStatusAtDeadline.state, 'absent',
    `the runner PID must disappear before the integration-tier hang guard; ${diagnostic}`);
  assert.equal(facts.parentLossBoundary && facts.parentLossBoundary.runnerExitReceipt
    && facts.parentLossBoundary.runnerExitReceipt.code, 75,
  `the exact runner must exit with watchdog code 75 before release; ${diagnostic}`);
  const guards = facts.parentLossBoundary && facts.parentLossBoundary.runnerExitReceipt
    && facts.parentLossBoundary.runnerExitReceipt.guards;
  assert.equal(guards && guards.env, false, `synthetic runner must not load env-guard; ${diagnostic}`);
  assert.equal(guards && guards.network, true, `synthetic runner must retain network guard; ${diagnostic}`);
  assert.equal(guards && guards.agent, true, `synthetic runner must retain agent guard; ${diagnostic}`);
  assert.equal(facts.parentLossBoundary && facts.parentLossBoundary.runnerExitReceiptErrorCode, null,
    `the pre-release runner exit receipt must parse without error; ${diagnostic}`);
  assert.equal(facts.parentLossBoundary && facts.parentLossBoundary.parentDeathDiagnosticSeen, true,
    `the exact runner must emit the target parent-death diagnostic before release; ${diagnostic}`);
});
