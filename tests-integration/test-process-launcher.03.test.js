'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, getEventListeners } = require('node:events');
const { execFile, spawn } = require('node:child_process');
const { TestProcessLauncher, ChildProcessRegistry, spawnDetachedWithSignalForwarding, parseTapRecords, classifyAttempt } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { fileTimeoutMsFor, tierForFile } = require('../tools/lib-test-env');
const { waitFor, hangGuardMsFor } = require('../tools/wait-for');
// The EXISTING test-only native control carrier (tests/helpers/native-control-pipes.js). This owner
// consumes it for its own explicitly owned `node --test` file programs: it never rewrites a
// production command, and the marker-bearing `node -e` form that file also supports is not used here.
const { controlSource, createNativeControlSession } = require('../tests/helpers/native-control-pipes');
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
// Starvation-attributed verdicts. A fake child
// that never exits on its own -- always killed at the launcher's own ceiling --
// paired with an injected execFileImpl standing in for `ps`, so cpuSecondsAtKill
// is fully controlled without any real process/CPU timing.
function makeHangingChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let closed = false;
  child.kill = (signal) => {
    if (!closed) {
      closed = true;
      process.nextTick(() => { child.signalCode = signal; child.emit('close', null, signal); });
    }
    return true;
  };
  return child;
}
// The launcher takes THREE kinds of idle
// sample now -- one per LEASE GRANT (sampleMs 200, memoised per launcher),
// one at the KILL (sampleMs 500 -- the corroborating half of the starved test:
// a low-CPU kill only counts as starvation if the host really was too busy),
// and one per iteration of the starved-rerun WAIT loop (sampleMs 500). This
// double splits them by argument and call order: every 200ms sample is a grant
// sample, the FIRST 500ms sample is the kill sample, and every later 500ms
// sample is answered from `waitSequence`. (A second killed attempt's kill
// sample therefore also reads from `waitSequence` -- noted where it matters.)
function makeIdleSampler({ grant = 9, atKill = 0.5, waitSequence = [99] } = {}) {
  const calls = { grant: 0, kill: 0, wait: 0 };
  const impl = async ({ sampleMs } = {}) => {
    if (sampleMs !== 500) { calls.grant += 1; return grant; }
    if (calls.kill === 0) { calls.kill += 1; return atKill; }
    const value = waitSequence[Math.min(calls.wait, waitSequence.length - 1)];
    calls.wait += 1;
    return value;
  };
  impl.calls = calls;
  return impl;
}
function makeCpuExecFile(cpuSecondsByPgid) {
  return (file, args, options, callback) => {
    const rows = Object.entries(cpuSecondsByPgid).map(([pgid, seconds]) => {
      const mins = Math.floor(seconds / 60);
      const secs = seconds - mins * 60;
      const time = `${mins}:${secs.toFixed(2).padStart(5, '0')}`;
      return `${pgid}  1  ${pgid}  ${time}  fake starved child`;
    });
    const table = ['PID  PPID PGID TIME     COMMAND', ...rows].join('\n');
    setImmediate(() => callback(null, table));
    return { on: () => {} };
  };
}
// ---------------------------------------------------------------------------
// The successful-loan closure contract: the existing
// `_runAttempt` must OWN its actual
// returned child until that child's real native close, and every lease release
// must be observed only AFTER that close. These cells drive the REAL
// `_runAttempt` against a REAL spawned `node --test` child whose lifetime is
// held open by a private GO control, and they observe that child INDEPENDENTLY:
// the observation is attached inside `spawnImpl`, immediately BEFORE the child
// is returned, so it fires first for the one real close and can never be a
// wrapper around the launcher's own fence. A real TestResourceScheduler with an
// in-memory broker keeps the lease accounting real -- no fake PID, no fabricated
// `held()` count. No port bind, socket, server, DB or primary job is created
// outside os.tmpdir(); every child below belongs to the cell that spawned it.
// ---------------------------------------------------------------------------

// A COMPLETE in-memory slot broker for the real scheduler: every member the
// actual caller reads is implemented -- `excludedPorts` (read by the scheduler
// constructor), `acquire`, the per-lease `ports`/`resource`/`release`, and
// `held()` returning the broker's OWN live claim count (never a fabricated 0,
// which would silently turn a real ownership fact into a constant).
function l2CompleteBroker() {
  const state = {
    held: 0,
    acquireCalls: 0,
    releaseCalls: 0,
    behavior: 'success',
    behaviorFor: null,
    onRelease: null,
    cleanupError: Object.assign(new Error('l2 synthetic raw cleanup refusal'), { code: 'L2_RAW_CLEANUP' }),
  };
  const broker = {
    excludedPorts: [],
    async acquire(request = {}) {
      state.acquireCalls += 1;
      const index = state.acquireCalls;
      const blockStart = 46000 + index * 64;
      let claimed = true;
      state.held += 1;
      return {
        slot: index,
        ports: { start: blockStart, end: blockStart + 63 },
        resource: { synthetic: true, index, id: request.phase || null, ports: false },
        exclusive: null,
        descriptor: null,
        release: () => {
          state.releaseCalls += 1;
          if (typeof state.onRelease === 'function') state.onRelease({ releaseCalls: state.releaseCalls });
          const behavior = typeof state.behaviorFor === 'function'
            ? state.behaviorFor(state.releaseCalls)
            : state.behavior;
          if (behavior === 'throw') throw state.cleanupError;
          if (behavior === 'refuse') return false;
          if (claimed) { claimed = false; state.held -= 1; }
          return true;
        },
      };
    },
    held: () => state.held,
  };
  return { broker, state };
}
// The INDEPENDENT native observation: attached inside spawnImpl, before the child
// is handed to the launcher, so it is neither the launcher's own fence nor a
// detached-helper API. Every actual child also gets its OWN close Promise,
// RETained in `closeTasks`, so a cell can positively join the exact children it
// started during teardown instead of trusting a global side effect.
//
// `directControl` is a FIXTURE-ONLY control: Node 25.2.1's DEFAULT `--test`
// isolation runs the test FILE in a child process of the runner the launcher
// returns, so `process.pid` inside the fixture file is NOT the returned child's
// pid (the default returned child differs from the fixture file's own pid, because the
// fixture file runs in an isolated child). Cells that need the
// ONE returned child to own READY/TERM/GO therefore prepend Node's existing
// `--test-isolation=none` flag HERE, in the fixture only. Production arguments,
// the launcher's default isolation and every production option are untouched;
// natural/control/wrapped-body cells keep the default (`directControl: false`).
//
// `controlledFiles` names the EXACT absolute program paths THIS driver just wrote
// whose generated program owns an extra-stdio control channel (fd 3). It is an
// explicit allow-list of this driver's own files, never a command-path probe: a
// spawn whose last argv value is not in the set is handed to production with the
// caller's own options object, untouched (no extra pipes, no carrier reader). For a
// matched spawn the caller's own stdio0..2 are preserved EXACTLY and the two owned
// pipes are APPENDED; a stdio declaration this fixture cannot extend safely is
// REFUSED (thrown, never truncated or clobbered). Controlled files are
// `node --test` file programs -- deliberately NOT the carrier's marker-bearing
// `node -e` form -- so `prepareSpawn` is not used and no fake marker command is
// constructed here.
//
// ONE session per driver (`observed.controls`, also returned), attached to the
// actual child the moment it exists: before this fixture's own native close
// observers and before the child is handed to production.
function l2ControlledStdio(stdio) {
  // The caller's own first three entries, or null when this fixture must not rewrite it. Only the
  // three-entry forms the launcher itself uses are supported: `undefined` (Node's default), a bare
  // mode string, or an array of EXACTLY three entries. In particular an array that already carries
  // extra ipc/fd entries is never truncated and never overwritten.
  if (stdio === undefined) return ['pipe', 'pipe', 'pipe'];
  if (typeof stdio === 'string') return [stdio, stdio, stdio];
  if (Array.isArray(stdio) && stdio.length === 3) return stdio.slice(0, 3);
  return null;
}
function l2DescribeStdio(stdio) {
  return Array.isArray(stdio) ? `array(length=${stdio.length})` : typeof stdio;
}
function l2ObservedSpawn({ directControl = false, controlledFiles = [] } = {}) {
  // A controlled program needs the RETURNED child to be the process that owns fd 3, which is exactly
  // what `directControl` buys; asking for one without the other is a fixture error, not a silent
  // fallback to default isolation.
  if (controlledFiles.length > 0 && !directControl) {
    throw new Error('l2ObservedSpawn: controlledFiles requires directControl:true (the returned child must own its control fd)');
  }
  const controlled = new Set(controlledFiles);
  const controls = createNativeControlSession();
  const observed = {
    directControl, controlledFiles: [...controlled], controls,
    spawns: 0, children: [], closeEvents: [], closeTasks: [], closed: false, refusedStdio: [],
  };
  return {
    observed,
    controls,
    spawnImpl(command, args, options) {
      const lastArg = Array.isArray(args) && args.length > 0 ? args[args.length - 1] : null;
      const isControlled = controlled.size > 0 && lastArg !== null && controlled.has(lastArg);
      let spawnOptions = options;
      if (isControlled) {
        const declared = options ? options.stdio : undefined;
        const stdio = l2ControlledStdio(declared);
        if (!stdio) {
          observed.refusedStdio.push({ command, file: lastArg, stdio: l2DescribeStdio(declared) });
          throw new Error(`l2ObservedSpawn: refusing to rewrite an unsupported stdio shape (${l2DescribeStdio(declared)}) `
            + 'for a controlled native file program; declare undefined, a mode string, or exactly three entries');
        }
        spawnOptions = { ...(options || {}), stdio: [...stdio, 'pipe', 'pipe'] };
      }
      const spawnArgs = directControl ? ['--test-isolation=none', ...args] : args;
      const child = spawn(command, spawnArgs, spawnOptions);
      // Attached FIRST: the carrier's own readers exist before the launcher's fence is installed on the
      // same child and before its extra stdio is joined by the native ChildProcess close below.
      if (isControlled) controls.attach(child);
      observed.spawns += 1;
      observed.children.push(child);
      observed.closeTasks.push(new Promise((resolve) => {
        child.once('close', (code, signal) => {
          observed.closed = true;
          observed.closeEvents.push({ pid: child.pid, code, signal });
          resolve({ pid: child.pid, code, signal });
        });
      }));
      return child;
    },
  };
}
// Join EVERY actual child this fixture started. Bounded and LOUD: a close that
// never arrives throws out of here, so the caller records it as a failed
// teardown instead of deleting the world as if the child had really retired.
async function l2JoinActualChildren(observed, label) {
  for (let index = 0; index < observed.closeTasks.length; index += 1) {
    const state = { done: false };
    observed.closeTasks[index].then(() => { state.done = true; }, () => { state.done = true; });
    await waitFor(() => state.done, { intervalMs: 10, label: `${label} actual child #${index + 1} close` });
  }
  // Strict drained observation, AFTER every actual child is positively joined: the native
  // ChildProcess close above already joined its extra stdio, so this is a pure read of observed facts
  // (every attached channel reported its OWN close, no protocol error) -- it waits for nothing, closes
  // nothing and claims no death. An unjoined/undrained control channel is reported as a failed join,
  // never swallowed.
  observed.controls.assertDrained();
}
// This registration REPLACES the obsolete
// `post-spawn release failure records startedIncomplete as a harness failure`,
// whose expectation (the release failure ESCAPES `_runAttempt` as a harness
// failure, attributing the file as `startedIncomplete`) is not the approved L2
// behaviour. A post-spawn release failure is NORMALIZED into the scheduler's
// existing negative receipt (`{ ok: false, retryable: true, leaseId }`): the
// release no longer escapes, so the COMPLETED native body row is retained,
// `cleanup.ok === false` qualifies as INCONCLUSIVE/3 -- or keeps a genuine
// native FAIL/1 -- and nothing is misattributed as `harnessFailure`,
// `startedIncomplete` or `neverStarted`. The wrapper still calls the REAL
// release first, so the native body and the underlying scheduler accounting
// remain the real ones.
test('L2 launcher fence: an unsuccessful post-spawn release keeps the completed native row', async (t) => {
  // `releaseShape`:
  //   'throw' -> the real release completes, then the wrapper throws EIO
  //   'falsy' -> the real release completes, then the wrapper returns undefined
  //              (the pre-L2 `finally` read that falsy receipt as "never
  //              released" and requested the SAME handle a second time)
  async function runWrappedRelease({ nativeFailing, releaseShape }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-launcher-post-spawn-'));
    const runRoot = path.join(root, 'run');
    fs.mkdirSync(runRoot);
    const file = writeFixture(root, 'post-spawn.test.js', nativeFailing
      ? "require('node:test')('l2 native body', () => { require('node:assert/strict').fail('l2 controlled native failure'); });\n"
      : "require('node:test')('l2 native body', () => {});\n");
    const { broker } = l2CompleteBroker();
    const baseScheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
    const attemptsSeen = { release: 0 };
    const scheduler = {
      slotBroker: baseScheduler.slotBroker,
      async acquire(...args) {
        const lease = await baseScheduler.acquire(...args);
        return {
          ...lease,
          release() {
            attemptsSeen.release += 1;
            const receipt = lease.release();
            if (releaseShape === 'throw') {
              const error = new Error('post-release EIO');
              error.code = 'EIO';
              throw error;
            }
            return releaseShape === 'falsy' ? undefined : receipt;
          },
        };
      },
      snapshot: () => baseScheduler.snapshot(),
      inFlightCount: () => baseScheduler.inFlightCount(),
      retryFailedAdmissions: () => baseScheduler.retryFailedAdmissions(),
      retryFailedReleases: () => baseScheduler.retryFailedReleases(),
    };
    const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
    // Default isolation is preserved for this wrapped native BODY; the wrapper only
    // adds the independent close observation and its per-child close task, so the
    // positive teardown below can join the exact child this cell started.
    const { spawnImpl, observed } = l2ObservedSpawn();
    const launcher = new TestProcessLauncher({ scheduler, registry, spawnImpl });
    let primaryFailure = null;
    let payload = null;
    try {
      const result = await launcher.runSuite({
        project: 'ctm', rootDir: root, runRoot, lane: 'unit',
        files: [{ file, resources: ['pure'] }],
        baseEnv: { PATH: process.env.PATH }, tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
      });
      const row = result.tests[0];
      const attempt = row.attempts[0];
      // Capture the REAL persisted native artifact text HERE, before this helper's
      // teardown deletes the world: the caller must never read a path this helper
      // has already removed (guaranteed ENOENT on the correct source).
      const capturedNativeOutput = attempt.outputPath && fs.existsSync(attempt.outputPath)
        ? fs.readFileSync(attempt.outputPath, 'utf8')
        : null;
      payload = {
        result,
        row,
        attempt,
        capturedNativeOutput,
        attemptsSeen,
        snapshot: baseScheduler.snapshot(),
        brokerHeld: broker.held(),
        registryRow: registry.snapshot().children[0],
        spawns: observed.spawns,
        nativeClosed: observed.closed,
      };
    } catch (error) {
      primaryFailure = error;
    }
    // Teardown, LOUD: join the actual child first, then heal a claim this cell
    // deliberately failed to release (so no process-exit backstop outlives it),
    // retry both real collections, prove the accounting is empty, and only then
    // remove the world. A failed join is reported -- never swallowed -- and the
    // primary reason (if the attempt itself rejected) is kept in the message.
    const teardown = [];
    try { await l2JoinActualChildren(observed, 'L2 fence wrapped release'); } catch (error) { teardown.push(error.message); }
    if (teardown.length) throw new Error(`native join failed; world retained at ${root}: ${teardown.join(' | ')}`);
    try { baseScheduler.retryFailedReleases(); baseScheduler.retryFailedAdmissions(); } catch (error) { teardown.push(`recovery retry threw: ${error.message}`); }
    try {
      assert.equal(broker.held(), 0, 'teardown: the host claim is back');
      assert.deepEqual(baseScheduler.snapshot().active, []);
      assert.equal(baseScheduler.snapshot().queued.length, 0);
      assert.equal(baseScheduler.snapshot().failedReleases, undefined, 'teardown: no release debt may stay pending');
    } catch (error) {
      teardown.push(`teardown accounting: ${error.message}`);
    }
    if (teardown.length) {
      throw new Error([
        primaryFailure ? `primary: ${primaryFailure.message}` : null,
        `teardown: ${teardown.join(' | ')}`,
      ].filter(Boolean).join(' :: '));
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (primaryFailure) {
      const terminal = observed.closeEvents[0];
      t.diagnostic(`L2 wrapped-body witness ${JSON.stringify({ nativeFailing, releaseShape, spawns: observed.spawns, nativeCode: terminal?.code, nativeSignal: terminal?.signal, releaseCalls: attemptsSeen.release })}`);
      assert.equal(observed.spawns, 1, 'the cleanup failure follows one actual native body');
      assert.equal(terminal?.code, nativeFailing ? 1 : 0, 'the intended native body really completed before the cleanup error');
      throw primaryFailure;
    }
    return payload;
  }

  await t.test('L2 launcher fence: a completed native PASS body survives a wrapped cleanup throw', async () => {
    const { result, row, attempt, capturedNativeOutput, attemptsSeen, snapshot, brokerHeld, registryRow, spawns, nativeClosed } = await runWrappedRelease({ nativeFailing: false, releaseShape: 'throw' });
    // The completed native body is retained, in full, with its REAL artifact text
    // (captured before the helper removed the world -- never re-read from a
    // deleted path, never reconstructed).
    assert.equal(attempt.verdict, 'PASS');
    assert.equal(attempt.exitCode, 0);
    assert.equal(attempt.terminalSummaryComplete, true);
    assert.equal(typeof capturedNativeOutput, 'string', 'the real native artifact text was captured');
    assert.match(capturedNativeOutput, /^# fail 0$/m);
    assert.match(capturedNativeOutput, /^# tests 1$/m);
    assert.equal(registryRow.state, 'finished');
    assert.equal(spawns, 1, 'exactly one actual native child');
    assert.equal(nativeClosed, true, 'the actual native child really closed before teardown');
    // It is a cleanup receipt, not an escaped harness error.
    assert.equal(attempt.cleanup.terminal, true);
    assert.equal(attempt.cleanup.ok, false);
    assert.equal(attempt.cleanup.lease.ok, false, 'the escaped cleanup failure is normalized to the existing negative receipt');
    assert.equal(attempt.cleanup.lease.retryable, true);
    assert.equal(typeof attempt.cleanup.lease.leaseId, 'string');
    assert.equal(attempt.cleanup.fixture.ok, true, 'the fixture cleanup is still performed and truthful');
    assert.equal(row.qualification.ok, false);
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.exitCode, 3);
    assert.equal(result.verdict, 'INCONCLUSIVE');
    // This test owns the native row, the negative cleanup receipt and the absence
    // of a WRONG attribution -- not the absence of every later-approved, safe
    // suite-level field (B2b may legitimately add fixed safe cleanup evidence).
    assert.notEqual(result.harnessFailure?.code, 'EIO', 'the wrapped cleanup failure is never attributed as a harness failure');
    assert.equal((result.startedIncomplete || []).some((name) => String(name).endsWith('post-spawn.test.js')), false, 'a completed file is never reported as started-but-incomplete');
    assert.equal((result.neverStarted || []).some((name) => String(name).endsWith('post-spawn.test.js')), false, 'a completed file is never reported as never started');
    assert.equal(attemptsSeen.release, 1, 'the normal path requests the release exactly once');
    assert.deepEqual(snapshot.active, []);
    assert.equal(brokerHeld, 0, 'the real scheduler accounting released the host claim');
  });

  await t.test('L2 launcher fence: a completed native FAIL body keeps its own verdict, never EIO', async () => {
    const { result, row, attempt, capturedNativeOutput, attemptsSeen, snapshot, nativeClosed } = await runWrappedRelease({ nativeFailing: true, releaseShape: 'throw' });
    assert.equal(attempt.verdict, 'FAIL', 'a genuine native FAIL is retained');
    assert.equal(attempt.exitCode, 1);
    assert.deepEqual(attempt.failed.map((entry) => entry.test), ['l2 native body']);
    assert.equal(typeof capturedNativeOutput, 'string', 'the real native artifact text was captured');
    assert.match(capturedNativeOutput, /^# fail 1$/m);
    assert.match(capturedNativeOutput, /l2 controlled native failure/);
    assert.equal(nativeClosed, true, 'the actual native child really closed before teardown');
    assert.equal(attempt.cleanup.ok, false);
    assert.equal(row.qualification.ok, false);
    assert.equal(row.verdict, 'FAIL', 'the native FAIL is never replaced by the cleanup error');
    assert.equal(row.exitCode, 1);
    assert.equal(result.verdict, 'FAIL');
    assert.notEqual(result.harnessFailure?.code, 'EIO', 'the wrapped cleanup failure is never attributed as a harness failure');
    assert.equal((result.startedIncomplete || []).some((name) => String(name).endsWith('post-spawn.test.js')), false, 'a completed file is never reported as started-but-incomplete');
    assert.equal(attemptsSeen.release, 1);
    assert.deepEqual(snapshot.active, []);
  });

  await t.test('L2 launcher fence: a falsy release receipt is never released a second time', async () => {
    const { row, attempt, capturedNativeOutput, attemptsSeen, snapshot, nativeClosed } = await runWrappedRelease({ nativeFailing: false, releaseShape: 'falsy' });
    assert.equal(attempt.verdict, 'PASS');
    assert.equal(typeof capturedNativeOutput, 'string');
    assert.match(capturedNativeOutput, /^# fail 0$/m);
    assert.equal(nativeClosed, true);
    assert.equal(attempt.cleanup.ok, false, 'a malformed/falsy receipt is the existing negative receipt, never a success');
    assert.equal(attempt.cleanup.lease.ok, false);
    assert.equal(attempt.cleanup.lease.retryable, true);
    assert.equal(row.verdict, 'INCONCLUSIVE');
    assert.equal(row.exitCode, 3);
    assert.equal(attemptsSeen.release, 1, 'the release-attempt fact is explicit, never the receipt\'s truthiness');
    assert.deepEqual(snapshot.active, []);
  });
});
test('per-file --test-timeout is tier-derived, and CTM_TEST_FILE_TIMEOUT_MS overrides every tier', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-tiered-timeout-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const passSource = "require('node:test')('passes', () => {});\n";
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests-e2e'), { recursive: true });
  const unitFile = writeFixture(root, 'tests/unit.test.js', passSource);
  const integrationFile = writeFixture(root, 'tests-integration/integration.test.js', passSource);
  const e2eFile = writeFixture(root, 'tests-e2e/e2e.test.js', passSource);

  const files = [
    { file: unitFile, resources: ['pure'] },
    { file: integrationFile, resources: ['pure'] },
    { file: e2eFile, resources: ['pure'] },
  ];

  const runTiered = (env) => {
    const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 3 }) });
    return launcher.runSuite({
      project: 'ctm',
      rootDir: root,
      runRoot: fs.mkdtempSync(path.join(runRoot, 'run-')),
      lane: 'mixed',
      mode: 'development',
      files,
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: (relFile) => fileTimeoutMsFor(relFile, { env, envKey: 'CTM_TEST_FILE_TIMEOUT_MS' }),
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
    });
  };

  try {
    const result = await runTiered({});
    const byFile = new Map(result.tests.map((row) => [row.file, row.attempts[0].fileTimeoutMs]));
    assert.equal(byFile.get('tests/unit.test.js'), 60_000);
    assert.equal(byFile.get('tests-integration/integration.test.js'), 300_000);
    assert.equal(byFile.get('tests-e2e/e2e.test.js'), 900_000);

    const overridden = await runTiered({ CTM_TEST_FILE_TIMEOUT_MS: '1234' });
    for (const row of overridden.tests) {
      assert.equal(row.attempts[0].fileTimeoutMs, 1234, row.file);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('Actual single-child arguments preserve Node isolation and natural exit for every tier', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-unit-exit-policy-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const source = `
    const assert = require('node:assert/strict');
    const test = require('node:test');
    test('Node-managed test child marker remains present', () => {
      assert.ok(process.env.NODE_TEST_CONTEXT, 'Node must keep its process-isolated child marker');
    });
  `;
  const paths = [
    ['tests/unit.test.js', 'unit'],
    ['tests-integration/integration.test.js', 'integration'],
    ['tests-e2e/e2e.test.js', 'e2e'],
    ['tests-slow/slow.test.js', 'slow'],
    ['tests/rendering/rendering.test.js', 'e2e'],
  ];
  for (const [rel] of paths) fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  const files = paths.map(([rel]) => ({ file: writeFixture(root, rel, source), resources: ['pure'], attempts: 1 }));
  const seenArgs = new Map();
  const realSpawn = require('node:child_process').spawn;
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    noCache: true,
    spawnImpl(command, args, options) {
      seenArgs.set(path.relative(root, args.at(-1)), args);
      return realSpawn(command, args, options);
    },
  });
  try {
    const result = await launcher.runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'mixed', mode: 'development', files,
      baseEnv: { PATH: process.env.PATH },
      // This deliberately differs from every production tier budget: classification
      // must come from tierForFile(), not from the resolved timeout value.
      fileTimeoutMs: 600_000, processTimeoutMs: 600_250,
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
    });
    assert.equal(result.verdict, 'PASS', JSON.stringify(result.tests, null, 2));
    for (const [rel, expectedTier] of paths) {
      const args = seenArgs.get(rel);
      assert.ok(args, `launcher must really spawn ${rel}`);
      assert.equal(tierForFile(rel), expectedTier, `canonical tier for ${rel}`);
      assert.equal(args.includes('--test-isolation=none'), false, `default Node isolation stays enabled for ${rel}`);
      assert.equal(args.includes('--test-force-exit'), false, `natural exit policy for ${rel}: ${args.join(' ')}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('A high-event unit file reports every declared nested leaf and complete TAP plans in one natural attempt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-unit-high-event-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const inventory = Array.from({ length: 122 }, (_, index) => `declared leaf ${String(index + 1).padStart(3, '0')}`);
  const finalLeaf = 'final UTF-8 leaf — 完了';
  inventory.push(finalLeaf);
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  const file = writeFixture(root, 'tests/high-event.test.js', `
    const { describe, test } = require('node:test');
    const inventory = ${JSON.stringify(inventory)};
    describe('declared high-event suite', async () => {
      await Promise.all(inventory.map((name) => test(name, () => {})));
    });
  `);
  try {
    const result = await new TestProcessLauncher({
      scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
      noCache: true,
    }).runSuite({
      project: 'ctm', rootDir: root, runRoot, lane: 'unit', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 1 }], baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64),
    });
    const row = result.tests[0];
    const attempt = row.attempts[0];
    const output = fs.readFileSync(attempt.outputPath, 'utf8');
    assert.equal(result.verdict, 'PASS', output);
    assert.equal(row.attempts.length, 1, 'no retry-to-green is permitted');
    assert.notEqual(row.verdict, 'CACHED');
    assert.equal(row.cached, undefined);
    assert.equal(attempt.cached, undefined);
    const nestedLeaves = [...output.matchAll(/^ {4}ok \d+ - (.*?)\r?$/gm)].map((match) => match[1]);
    assert.deepEqual(nestedLeaves, inventory, 'every declared leaf is reported exactly once and in order');
    assert.match(output, /^ {4}1\.\.123$/m, 'nested suite plan');
    assert.match(output, /^ok 1 - declared high-event suite$/m, 'root suite result');
    assert.match(output, /^1\.\.1$/m, 'root plan');
    assert.match(output, /^# tests 123$/m, 'all declared leaves count');
    assert.match(output, /^# suites 1$/m, 'one declared suite');
    assert.match(output, /^# pass 123$/m, 'all leaves pass');
    assert.match(output, /^# fail 0$/m, 'zero failures');
    assert.match(output, /^# skipped 0$/m, 'no skipped leaves');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('longest-first: start order is descending recorded duration, unknown files at the tier median', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-longest-first-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const passSource = "require('node:test')('passes', () => {});\n";
  const shortFile = writeFixture(root, 'short.test.js', passSource);
  const longFile = writeFixture(root, 'long.test.js', passSource);
  const mediumFile = writeFixture(root, 'medium.test.js', passSource);
  const unknownFile = writeFixture(root, 'unknown.test.js', passSource);

  const startOrder = [];
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    spawnImpl(command, args, options) {
      startOrder.push(args[args.length - 1]);
      return require('node:child_process').spawn(command, args, options);
    },
  });
  try {
    await launcher.runSuite({
      project: 'ctm',
      rootDir: root,
      runRoot,
      lane: 'unit',
      mode: 'development',
      files: [
        { file: shortFile, resources: ['pure'] },
        { file: longFile, resources: ['pure'] },
        { file: mediumFile, resources: ['pure'] },
        { file: unknownFile, resources: ['pure'] },
      ],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
      durationsByFile: {
        'short.test.js': { durationMs: 10 },
        'long.test.js': { durationMs: 300 },
        'medium.test.js': { durationMs: 50 },
        // unknown.test.js has no entry -- sorts at the median of the recorded durations
        // (50 ms here), tying with medium.test.js; ties fall back to alphabetical, so
        // medium precedes unknown. An earlier round put unknowns at +Infinity; this change (20 new files
        // preempting the 211 s file) changed that.
      },
    });
    assert.deepEqual(
      startOrder.map((file) => path.basename(file)),
      ['long.test.js', 'medium.test.js', 'unknown.test.js', 'short.test.js'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('longest-first: alphabetical fallback when durationsByFile is absent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-longest-first-fallback-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const passSource = "require('node:test')('passes', () => {});\n";
  const bFile = writeFixture(root, 'b.test.js', passSource);
  const aFile = writeFixture(root, 'a.test.js', passSource);
  const cFile = writeFixture(root, 'c.test.js', passSource);

  const startOrder = [];
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    spawnImpl(command, args, options) {
      startOrder.push(args[args.length - 1]);
      return require('node:child_process').spawn(command, args, options);
    },
  });
  try {
    await launcher.runSuite({
      project: 'ctm',
      rootDir: root,
      runRoot,
      lane: 'unit',
      mode: 'development',
      files: [
        { file: bFile, resources: ['pure'] },
        { file: aFile, resources: ['pure'] },
        { file: cFile, resources: ['pure'] },
      ],
      baseEnv: { PATH: process.env.PATH },
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
    });
    assert.deepEqual(
      startOrder.map((file) => path.basename(file)),
      ['a.test.js', 'b.test.js', 'c.test.js'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('fixture setup failure releases its scheduler lease', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-setup-failure-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'never-starts.test.js', "require('node:test')('never starts', () => {});\n");
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1 });
  const launcher = new TestProcessLauncher({ scheduler });
  try {
    await assert.rejects(
      launcher.runSuite({
        project: 'ctm', rootDir: root, runRoot, lane: 'integration',
        files: [{ file, resources: ['filesystem'], networkClass: 'invalid-network-class' }],
        baseEnv: { PATH: process.env.PATH }, tree: 'e'.repeat(40), artifactDigest: 'f'.repeat(64),
      }),
      /unknown test network class/,
    );
    assert.equal(scheduler.snapshot().active.length, 0);
    assert.deepEqual(scheduler.snapshot().resourceCounts, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// foreignTestProcs must come
// from the non-blocking execFile-based sampler, memoised per launcher instance
// for 5s -- not one execSync `ps` scan per lease grant (which would stall
// every other in-flight attempt's I/O/timers/stall-detection). Proven here by
// injecting execFileImpl and counting its calls across two concurrent lease
// grants that both land well inside the 5s cache window.
test('foreignTestProcs is one memoised ps scan shared across lease grants within 5s', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-foreign-cache-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const fileA = writeFixture(root, 'a.test.js', "require('node:test')('a passes', () => {});\n");
  const fileB = writeFixture(root, 'b.test.js', "require('node:test')('b passes', () => {});\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let execFileCalls = 0;
  let rssCalls = 0;
  const fakeExecFile = (file, args, options, callback) => {
    assert.equal(file, 'ps');
    // The launcher's OWN usage sampler now rides this injected seam
    // (sampleProcessTree via execFileImpl), so its RSS query is answered here and
    // counted SEPARATELY. It must never consume the CPU census's exact call count,
    // which is what this case's memoisation proof is about.
    if (Array.isArray(args) && args.join(' ') === '-axo pid=,ppid=,rss=') {
      rssCalls += 1;
      setImmediate(() => callback(null, `PID PPID RSS\n${process.pid} 1 1024\n`));
      return { on: () => {} };
    }
    execFileCalls += 1;
    assert.deepEqual(args, ['-axo', 'pid,ppid,pgid,time,command']);
    setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n1    0    1    0:00.05  /sbin/launchd\n'));
    return { on: () => {} };
  };
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 2 }),
    registry,
    heartbeatIntervalMs: 5,
    execFileImpl: fakeExecFile,
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'unit', mode: 'release',
      files: [{ file: fileA, resources: ['pure'] }, { file: fileB, resources: ['pure'] }],
      baseEnv: { PATH: process.env.PATH },
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    assert.equal(result.verdict, 'PASS');
    assert.equal(result.tests.length, 2);
    // Two lease grants (one per file, concurrently) both land inside the 5s
    // cache window -- exactly one foreign-census `ps` scan, not one per attempt.
    // The other two calls are the grace-arm CPU samples (one per attempt, taken
    // when the terminal-exit grace is armed); an un-memoised census would make
    // this 4, not 3.
    assert.equal(execFileCalls, 3);
    assert.ok(rssCalls >= 1, `the injected seam also served the usage sampler's RSS read, counted on its own: ${rssCalls}`);
    // The modelled 1024 KiB row is the ONLY RSS fact declared here, so the public
    // receipt must show it parsed to bytes -- another model fact, not a hardware read.
    assert.equal(result.resources.usage.peakRssBytes, 1024 * 1024);
    assert.equal(result.resources.usage.peakProcesses, 1);
    assert.equal(result.resources.usage.missingSamples, 0);
    for (const row of result.tests) {
      assert.equal(row.attempts[0].foreignTestProcs, 0);
      assert.equal(row.attempts[0].brokerSlots, null);
      assert.equal(typeof row.attempts[0].hostIdleCores, 'number');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('a child killed at a 1,000ms budget with cputime 0.1s classifies starved:true', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-starved-true-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: () => makeHangingChild(777_001),
    execFileImpl: makeCpuExecFile({ 777001: 0.1 }),
    // 0.5 idle cores at the kill -- the host WAS starved of CPU, which is
    // what turns a low-CPU kill into an attributed starvation (see the starvation test
    // below for the same CPU reading on an idle host).
    sampleIdleCoresImpl: async () => 0.5,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
      files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 1_000, /* timing-keep: one-sided; the fake child hangs forever, so this kill budget is the subject */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    const attempt = result.tests[0].attempts[0];
    assert.equal(attempt.timedOut, true, 'still a timeout classification, as today');
    assert.equal(attempt.starved, true, '0.1s of 1,000ms budget < starvedCpuShare (0.25) -> starved');
    assert.equal(attempt.cpuSecondsAtKill, 0.1);
    assert.equal(attempt.idleCoresAtKill, 0.5, 'the corroborating idle sample rides on the row');
    assert.equal(attempt.budgetMs, 1_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// Host load is the second way a host can be busy.
// 6 idle cores alone read as "an idle host" (a hang), but load1 130 on this host's
// cores says the child's 3 % CPU share was taken from it, not spent hanging.
for (const [loadavg1, expectStarved] of [[130, true], [0, false]]) {
  test(`CPU share 0.03, 6 idle cores, load1 ${loadavg1} -> starved ${expectStarved}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-starved-load-'));
    const runRoot = path.join(root, 'run');
    fs.mkdirSync(runRoot);
    const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
    const launcher = new TestProcessLauncher({
      scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
      registry: new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') }),
      heartbeatIntervalMs: 5,
      spawnImpl: () => makeHangingChild(777_031),
      execFileImpl: makeCpuExecFile({ 777031: 0.03 }),
      sampleIdleCoresImpl: async () => 6,
      loadavgImpl: () => [loadavg1, loadavg1, loadavg1],
    });
    try {
      const result = await launcher.runSuite({
        project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
        files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
        processTimeoutMs: 1_000, /* timing-keep: one-sided; the fake child hangs forever, so this kill budget is the subject */
        tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
      });
      const attempt = result.tests[0].attempts[0];
      assert.equal(attempt.starved, expectStarved);
      assert.equal(attempt.cause, expectStarved ? 'starved' : 'timeout');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
test('a child killed at a 1,000ms budget with cputime 0.5s classifies starved:false (timeout as today)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-starved-false-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: () => makeHangingChild(777_002),
    execFileImpl: makeCpuExecFile({ 777002: 0.5 }),
    sampleIdleCoresImpl: async () => 99,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'release',
      files: [{ file, resources: ['pure'] }], baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 1_000, /* timing-keep: one-sided; the fake child hangs forever, so this kill budget is the subject */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    const attempt = result.tests[0].attempts[0];
    assert.equal(attempt.timedOut, true);
    assert.equal(attempt.starved, false, '0.5s of 1,000ms budget >= starvedCpuShare (0.25) -> not starved');
    assert.equal(attempt.cpuSecondsAtKill, 0.5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// Bundles attribute starvation
// too. The BUNDLE process (one `node --test` child covering every member) is
// what gets killed at its own ceiling -- its starved classification must reach
// every member's synthetic attempt-1 row, and the idle wait must happen ONCE
// for the whole bundle, never once per member.
test('a starved bundle attributes to every member and waits ONCE before reruns', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-starved-bundle-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  const idleSampler = makeIdleSampler({ atKill: 0.5, waitSequence: [99] });
  let rerunCount = 0;
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 2 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: (command, args) => {
      const last = args[args.length - 1];
      if (typeof last === 'string' && last.includes('bundle-entry.js')) {
        // The bundle child itself: never emits anything, killed at its own
        // processTimeoutMs ceiling (reason 'timeout').
        return makeHangingChild(666_000);
      }
      // A member's isolated rerun (attempt 2, run through the ordinary
      // _runAttempt path): a clean, quick PASS.
      rerunCount += 1;
      const child = new EventEmitter();
      child.pid = 666_100 + rerunCount;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from([
          'TAP version 13', 'ok 1 - a', '1..1', '# tests 1', '# suites 0', '# pass 1',
          '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', '',
        ].join('\n')));
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    },
    execFileImpl: makeCpuExecFile({ 666000: 0.01 }), // low CPU -> the bundle is starved
    sampleIdleCoresImpl: idleSampler, // 0.5 idle at the kill, then granted immediately
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
    starvedRerunWaitMs: 5_000,
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'unit', mode: 'development',
      files: [{ bundle: { id: 'b1', files: ['member1.test.js', 'member2.test.js'] } }],
      baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 200, /* timing-keep: one-sided; the fake first child hangs forever and every fake rerun closes on nextTick, before any timer */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    assert.equal(idleSampler.calls.wait, 1, 'ONE idle wait for the whole starved bundle, never one per member');
    assert.equal(idleSampler.calls.kill, 1, 'and exactly one kill-time corroboration sample (the bundle process)');
    assert.equal(result.tests.length, 2, 'bundle(2 members) expands to 2 result rows');
    for (const row of result.tests) {
      assert.equal(row.attempts[0].starved, true, `${row.file}: synthetic attempt-1 must carry the bundle's own starved classification`);
      assert.equal(row.attempts[0].bundle, 'b1');
      assert.equal(typeof row.attempts[0].cpuSecondsAtKill, 'number');
      assert.equal(typeof row.attempts[0].budgetMs, 'number');
      assert.equal(row.attempts.length, 2, `${row.file}: synthetic attempt 1 FAIL (bundle killed) -> a real attempt 2 rerun`);
      assert.equal(row.attempts[1].verdict, 'PASS');
      assert.equal(row.verdict, 'FLAKY', 'raw launcher verdict -- the adapter is what converts a starved recovery to PASS with a bundle-tagged starved ledger row');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('the starved rerun waits for a later idle sample (0.5 then 3.0 cores -> proceeds on the second sample)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-launcher-starved-wait-idle-'));
  const runRoot = path.join(root, 'run');
  fs.mkdirSync(runRoot);
  const file = writeFixture(root, 'hang.test.js', "require('node:test')('hangs', async () => { await new Promise(() => {}); });\n");
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let attempt = 0;
  // 0.5 idle at the kill (so the low-CPU kill IS attributed as starvation),
  // then the wait loop sees 0.5 and 3.0 -- it proceeds on the second sample.
  const idleSampler = makeIdleSampler({ atKill: 0.5, waitSequence: [0.5, 3.0] });
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    registry,
    heartbeatIntervalMs: 5,
    spawnImpl: () => {
      attempt += 1;
      if (attempt === 1) return makeHangingChild(777_003);
      // Attempt 2 (the rerun): a clean, quick PASS.
      const child = new EventEmitter();
      child.pid = 777_004;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from([
          'TAP version 13', 'ok 1 - a', '1..1', '# tests 1', '# suites 0', '# pass 1',
          '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', '',
        ].join('\n')));
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
      return child;
    },
    execFileImpl: makeCpuExecFile({ 777003: 0.01 }),
    sampleIdleCoresImpl: idleSampler,
    loadavgImpl: () => [0, 0, 0], // The host load half of the starved test is injected too
    starvedRerunWaitMs: 5_000,
    starvedRerunPollMs: 5, // fast poll -- this test asserts call count, not real wait time
  });
  try {
    const result = await launcher.runSuite({
      project: 'memda', rootDir: root, runRoot, lane: 'integration', mode: 'development',
      files: [{ file, resources: ['pure'], attempts: 2 }], baseEnv: { PATH: process.env.PATH },
      processTimeoutMs: 200, /* timing-keep: one-sided; the fake first child hangs forever and every fake rerun closes on nextTick, before any timer */
      tree: 'c'.repeat(40), artifactDigest: 'd'.repeat(64),
    });
    assert.equal(idleSampler.calls.wait, 2, 'proceeded on the second idle sample of the wait loop, not the first');
    assert.equal(result.tests[0].attempts.length, 2);
    assert.equal(result.tests[0].attempts[0].starved, true);
    assert.equal(result.tests[0].verdict, 'FLAKY', 'raw launcher verdict -- the adapter is what converts a starved recovery to PASS');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
