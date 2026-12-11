'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const pwaitFor = require('../parts/03-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const CODE_NATIVE_FAILURE_INCOMPLETE = 'TEST_LINT_NATIVE_FAILURE_INCOMPLETE';
const NATIVE_INCOMPLETE_MESSAGE_PAIR = 'lint-then-test: native command failed; sibling results incomplete during cleanup';
const NATIVE_INCOMPLETE_MESSAGE_POOL = 'lint-parallel: native command failed; sibling results incomplete during cleanup';
const CODE_LOGICAL_RELEASE_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
const LOGICAL_RELEASE_MESSAGE_PAIR = 'lint-then-test: logical reservation cleanup is unverified';
const LOGICAL_RELEASE_MESSAGE_POOL = 'lint-parallel: logical reservation cleanup is unverified';




test('L1 lint pair: guard-only uncertainty with two successful commands is the typed admission failure', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  let facts = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const lintStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-lint-guard', 0);
    const testStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-test-guard', 0);
    // Armed only AFTER the real retry returned its own summary: both releases were positive, and the
    // close is then the one call that cannot prove itself.
    facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: 'retry' });
    await assert.rejects(
      S.runLintThenTests({
        lintCommand: lintStub.argv,
        testCommand: testStub.argv,
        cwd: tmpRoot,
        env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
        stdio: 'pipe',
        createDelegatedBroker: facts.create,
      }),
      (error) => {
        assert.equal(error.code, CODE_GUARD_CLEANUP, `the typed shared admission code (observed ${error.code}: ${error.message})`);
        assert.equal(error.message, 'lint-then-test: the logical reservation guard could not prove its rollback');
        assert.equal(error.details, undefined, 'no recovery object may masquerade as timeout details');
        assert.equal(error.cause, undefined, 'no raw guard internals in a cause chain');
        return true;
      },
    );
    assert.equal(facts.releases.length, 2, 'both loans were still released positively through the owner');
    assert.ok(facts.releases.every((heldWhileReleased) => heldWhileReleased >= 1), 'neither release was skipped');
    assert.equal(facts.closes.length, 1, 'close ran exactly once');
    assert.equal(facts.closes[0].held, 0, 'with no live loan left');
    assert.equal(facts.owner.held(), 0, 'no successful loan is released implicitly by the guard path');
  } finally {
    pwaitFor.drainLintOwner(facts, state);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('L1 lint pair: a genuine independent nonzero command keeps the existing aggregate even with guard doubt', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const state = { pending: false, healed: false, faultArmed: false };
  const records = [];
  let facts = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1] });
    const lintStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-lint-exit3', 3);
    const testStub = pwaitFor.lintStubCommand(tmpRoot, 'pair-test-exit3', 0);
    facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: 'retry' });
    const result = await S.runLintThenTests({
      lintCommand: lintStub.argv,
      testCommand: testStub.argv,
      cwd: tmpRoot,
      env: killedBundle.wrapperEnv(tmpRoot, S.encodeDescriptor(world.descriptor)),
      stdio: 'pipe',
      createDelegatedBroker: facts.create,
    });
    assert.equal(result.exitCode, 1, 'a PROVEN independent native failure keeps the existing aggregate exit 1, never the child code');
    assert.equal(result.lintFailed, true);
    assert.equal(result.testsFailed, false);
    assert.equal(facts.factoryCalls.length, 1);

    // GEN14 extension of THIS registration: the broker-AWARE branch. The production lint runner is
    // spawned through the pair's own broker-aware path (no owner borrow at all), and its REAL native
    // exit -- produced by its own usage guard, before any broker or workload -- must not be masked by a
    // close-only guard uncertainty that is only observed after the join.
    {
      const dir = path.join(tmpRoot, 'broker-aware-runner');
      const brokerAwareState = { pending: false, healed: false, faultArmed: false };
      const world = killedBundle.wrapperWorld(dir, { slots: [0, 1] });
      const injected = pwaitFor.freshLintThenTestObservingSpawn();
      const observations = injected.observations;
      const brokerAwareFacts = pwaitFor.instrumentedLintOwner({
        world,
        state: brokerAwareState,
        armAt: 'retry',
        aliveChildren: () => S.openChildCount(observations),
      });
      records.push({ facts: brokerAwareFacts, state: brokerAwareState, dir });
      const knownRunner = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lint-parallel.js');
      // NO args on purpose: the runner's own `!opts.config` guard prints usage and exits 1 before it
      // touches any broker or workload.
      const lintCommand = [process.execPath, knownRunner];
      assert.equal(S.isBrokerAwareCommand(lintCommand, dir), true,
        'the production lint runner must be recognised as a broker-aware command');
      let pair = null;
      let outcome = null;
      try {
        pair = injected.module.runLintThenTests({
          lintCommand,
          testCommand: [process.execPath, '-e', '0'],
          cwd: dir,
          env: killedBundle.wrapperEnv(dir, S.encodeDescriptor(world.descriptor)),
          stdio: 'pipe',
          createDelegatedBroker: brokerAwareFacts.create,
        });
        outcome = pwaitFor.retainSettlement(pair);
      } finally {
        // Every cooperative hold is already released by the commands themselves; the pair and every
        // real child close are ALWAYS joined before anything is asserted or drained.
        if (pair) await pair.catch(() => {});
        await Promise.allSettled(observations.map((observation) => observation.close));
      }
      // NATIVE facts FIRST: a RED here proves the real child fact rather than an API expectation.
      const spawnargsOf = (observation) => {
        const child = observation.child;
        if (Array.isArray(child.spawnargs)) return child.spawnargs;
        return typeof child.spawnfile === 'string' ? [child.spawnfile] : [];
      };
      const knownChild = observations.find((observation) => spawnargsOf(observation).some((value) => typeof value === 'string' && value === knownRunner));
      assert.ok(knownChild,
        `the known production runner really spawned (spawnargs: ${JSON.stringify(observations.map(spawnargsOf))})`);
      assert.equal(knownChild.exited, true, 'its own real native exit was observed');
      assert.equal(knownChild.exitCode, 1, 'and it exited 1 from its own usage guard');
      assert.equal(knownChild.closed, true, 'with its real close joined');
      assert.equal(observations.length, 2, 'both real children were spawned');
      assert.equal(S.openChildCount(observations), 0, 'and both really closed');
      // The broker-aware command never borrows; the opaque one borrows exactly once, through the owner.
      assert.equal(brokerAwareFacts.factoryCalls.length, 1, 'exactly ONE owner was constructed');
      assert.equal(brokerAwareFacts.acquires.length, 1, 'only the opaque command borrowed from it');
      assert.equal(brokerAwareFacts.releases.length, 1, 'and that loan was released through its own handle');
      assert.equal(brokerAwareFacts.retries.length, 1, 'the failed-only retry ran exactly once');
      assert.equal(brokerAwareFacts.retries[0].aliveChildren, 0, 'after every real child had closed');
      assert.equal(brokerAwareFacts.closes.length, 1, 'and close ran exactly once');
      assert.equal(brokerAwareFacts.closes[0].aliveChildren, 0, 'with every real child already closed');
      // API: a genuine native failure keeps the UNCHANGED fulfilled aggregate, never the typed guard 3.
      assert.equal(outcome.status, 'fulfilled',
        `close-only guard doubt must not mask the real native failure (observed ${outcome.status}: ${outcome.value && (outcome.value.code || outcome.value.message)})`);
      assert.equal(outcome.value && outcome.value.exitCode, 1, 'the existing aggregate exit code');
      assert.equal(outcome.value && outcome.value.lintFailed, true, 'with the lint lane failed');
      assert.equal(outcome.value && outcome.value.testsFailed, false, 'and the test lane passed');
    }
  } finally {
    pwaitFor.drainLintOwner(facts, state);
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`GEN14 cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('L1 lint pool: a native exit observed before the abort stays genuine even when the stdio close arrives after it', async () => {
  const observed = await pwaitFor.runScriptOrderingCase({ terminalExitBeforeAbort: true });
  assert.equal(observed.heldExited, true, "the HELD child's own native exit was observed");
  assert.equal(observed.quickExited, true, "and the quick child's too");
  assert.equal(observed.heldExitCode, 3, 'the held child exited with its own code');
});


test('L1 lint pool: a nonzero status whose terminal exit was only observed after the abort is not an independent failure', async () => {
  const observed = await pwaitFor.runScriptOrderingCase({ terminalExitBeforeAbort: false });
  assert.equal(observed.heldExited, true, "the HELD child's own native exit was observed");
  assert.equal(observed.quickExited, true, "and the quick child's too");
  assert.equal(observed.heldExitCode, 3, 'the held child exited with its own code');
});


// ===========================================================================
// The carrier itself (tests/helpers/native-control-pipes.js). These are the
// focused controls: a fixture whose directory-notification
// API is deliberately unusable, a GO published BEFORE its waiter registers, an
// unexpected EOF before GO, and startWrapper's reporter-capture boundary.
// ===========================================================================
test('native control carrier: a fixture whose fs.watch throws still completes over its owned pipes', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const session = S.createNativeControlSession();
  const pidFile = path.join(tmpRoot, 'carrier-pid.json');
  const readyFile = path.join(tmpRoot, 'carrier-ready.json');
  const goFile = path.join(tmpRoot, 'carrier-go');
  let observation = null;
  try {
    const body = [
      "const fs = require('node:fs');",
      S.WATCH_CONTROL_SOURCE,
      // A deliberately unusable directory-notification API: the fixture must not depend on it at all.
      "fs.watch = () => { throw new Error('fs.watch is deliberately unusable'); };",
      "fs.watchFile = () => { throw new Error('fs.watchFile is deliberately unusable'); };",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid }));`,
      `function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true })); }`,
      `watchControl(${JSON.stringify(goFile)}, () => process.exit(0), ready);`,
    ].join('\n');
    const argv = [process.execPath, '-e', body];
    const child = S.spawn(argv[0], argv.slice(1), session.prepareSpawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }));
    session.attach(child);
    observation = pwaitFor.observeChild(child);
    assert.equal(session.facts.prepared.length, 1, 'the carrier really prepared this marker-bearing command');
    assert.deepEqual(session.facts.prepared[0].stdio, ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      "the caller's own first three stdio entries are preserved and the two owned pipes are appended");
    assert.equal(session.facts.prepared[0].args[1].includes(S.CONTROL_MARKER), true,
      'and the command it prepared is the exact private marker-bearing fixture code');
    await S.waitFor(() => fs.existsSync(readyFile), { label: 'the fixture to report READY after preparing its control channel' });
    assert.equal(pwaitFor.readReportedPid(pidFile), observation.pid, 'the fixture reported its OWN pid');
    assert.equal(observation.closed, false, 'the fixture is still running at its GO');
    session.signal(goFile);
    await observation.close;
    assert.equal(observation.exitCode, 0,
      `the pipe-controlled release really ran the callback, with no directory notification (stderr: ${observation.stderrTail})`);
    assert.equal(observation.exitSignal, null, 'no signal was involved');
    await pwaitFor.waitForControlDrain(session, 'fs.watch-refusing fixture');
  } finally {
    try { session.signal(goFile); } catch { /* the private world may already be gone */ }
    if (observation) await observation.close.catch(() => { /* the rescue above already released it */ });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('native control carrier: a GO latched before registration is delivered exactly once to the late waiter', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const session = S.createNativeControlSession();
  const readyFile = path.join(tmpRoot, 'late-ready.json');
  const countFile = path.join(tmpRoot, 'late-count.json');
  const goFile = path.join(tmpRoot, 'late-go');
  let observation = null;
  try {
    const body = [
      "const fs = require('node:fs');",
      S.WATCH_CONTROL_SOURCE,
      'let releases = 0;',
      `function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, signalledBeforeRegistration: fs.existsSync(${JSON.stringify(goFile)}) })); }`,
      `watchControl(${JSON.stringify(goFile)}, () => { releases += 1; fs.writeFileSync(${JSON.stringify(countFile)}, JSON.stringify({ releases })); process.exit(releases === 1 ? 0 : 9); }, ready);`,
    ].join('\n');
    const argv = [process.execPath, '-e', body];
    const prepared = session.prepareSpawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    // The GO is published TWICE before the child process even exists, so "this registration arrived
    // after the latch" is a fact of the test's own ordering rather than an assumption about OS
    // scheduling -- the second publication must be idempotent and the late registrant must still be
    // served exactly once.
    assert.equal(session.signal(goFile), true, 'the first publication latches the file');
    assert.equal(session.signal(goFile), false, 'the duplicate publication writes the same marker but never re-delivers');
    assert.equal(session.facts.deliveries.length, 0, 'nothing was delivered: no peer existed yet');
    const child = S.spawn(argv[0], argv.slice(1), prepared);
    session.attach(child);
    observation = pwaitFor.observeChild(child);
    await observation.close;
    assert.equal(observation.exitCode, 0,
      `the late registrant still ran its release callback exactly once (stderr: ${observation.stderrTail})`);
    assert.deepEqual(JSON.parse(fs.readFileSync(countFile, 'utf8')), { releases: 1 }, 'the callback really ran exactly once');
    assert.equal(JSON.parse(fs.readFileSync(readyFile, 'utf8')).signalledBeforeRegistration, true,
      'the fixture itself observed that the GO was already published when it registered');
    const waits = session.facts.channels.flatMap((channel) => channel.waits).filter((wait) => wait.file === goFile);
    assert.equal(waits.length, 1, 'exactly ONE channel registered for this control file');
    assert.equal(waits[0].arrivedAfterLatch, true, 'and its registration really arrived AFTER the GO was latched');
    assert.equal(session.facts.deliveries.filter((delivery) => delivery.file === goFile).length, 1,
      'TWO signal() calls wrote exactly ONE release frame');
    await pwaitFor.waitForControlDrain(session, 'late registration');
  } finally {
    try { session.signal(goFile); } catch { /* the private world may already be gone */ }
    if (observation) await observation.close.catch(() => { /* the rescue above already released it */ });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('native control carrier: an unexpected EOF before GO is a fixed fixture failure, never a faked PASS', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const session = S.createNativeControlSession();
  const readyFile = path.join(tmpRoot, 'eof-ready.json');
  const goFile = path.join(tmpRoot, 'eof-go');
  let observation = null;
  try {
    const body = [
      "const fs = require('node:fs');",
      S.WATCH_CONTROL_SOURCE,
      `function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true })); }`,
      `watchControl(${JSON.stringify(goFile)}, () => process.exit(0), ready);`,
    ].join('\n');
    const argv = [process.execPath, '-e', body];
    const child = S.spawn(argv[0], argv.slice(1), session.prepareSpawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }));
    session.attach(child);
    observation = pwaitFor.observeChild(child);
    await S.waitFor(() => fs.existsSync(readyFile), { label: 'the fixture to report READY after preparing its control channel' });
    assert.equal(observation.closed, false, 'the fixture is still running before its peer goes away');
    // The parent end is closed WITHOUT ever releasing: the fixture must never invent a passing outcome.
    child.stdio[3].end();
    await observation.close;
    assert.equal(observation.exitCode, 1,
      `an unexpected EOF is the fixture's own fixed failure (stderr: ${observation.stderrTail})`);
    assert.match(observation.stderrTail, /native-control:eof-before-release/, 'with ONE fixed reason line on stderr');
    assert.notEqual(observation.exitCode, 0, 'and never a fabricated PASS');
    await pwaitFor.waitForControlDrain(session, 'EOF-before-GO fixture');
  } finally {
    try { session.signal(goFile); } catch { /* the private world may already be gone */ }
    if (observation) await observation.close.catch(() => { /* the failed fixture already exited */ });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('native control carrier: an ordinary command with extra pipes is never read or decoded by the carrier', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  // The EXACT production spawn seam, captured from this file's own driver: `load()` runs while the
  // wrapper is installed, so `injected.module.spawn` IS that wrapper.
  const injected = pwaitFor.freshModuleWithObservedSpawn(S.__require.resolve('../tools/lint-parallel.js'), () => ({ spawn: require('node:child_process').spawn }));
  const controls = injected.controls;
  const plaintext = 'this is not a frame\nneither is this\n';
  const body = `require('node:fs').writeSync(3, ${JSON.stringify(plaintext)});`;
  try {
    // An ORDINARY command (no carrier marker) that declares its OWN extra pipes: the carrier must not
    // prepare it, and it must not read, line-frame or UTF-8-decode that channel.
    const child = injected.module.spawn(process.execPath, ['-e', body], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
    let received = '';
    let channelClosed = false;
    // THIS test's own consumer, installed immediately -- nothing about the channel is the carrier's.
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', (chunk) => { received += chunk; });
    child.stdio[3].on('error', () => { /* the child owns its own channel */ });
    child.stdio[3].on('close', () => { channelClosed = true; });
    assert.equal(injected.observations.length, 1, 'the passive observation harness still saw the child');
    const observation = injected.observations[0];
    assert.equal(controls.facts.prepared.length, 0, 'an ordinary command is never prepared by the carrier');
    assert.equal(controls.facts.channels.length, 0, 'and its extra pipes are never attached (so never read or decoded)');
    await observation.close;
    await S.waitFor(() => channelClosed, { label: "the ordinary child's own fd-3 channel to reach its close" });
    assert.equal(observation.exitCode, 0, `the ordinary child exited on its own (stderr: ${observation.stderrTail})`);
    assert.equal(observation.closed, true, 'and its real close was observed');
    assert.equal(received, plaintext, 'the bytes on fd 3 are EXACTLY the plaintext the child wrote, untouched');
    assert.deepEqual(controls.facts.protocolErrors, [], 'the carrier recorded no protocol traffic for it');
    assert.equal(controls.facts.deliveries.length, 0, 'and no release frame was ever addressed to it');
  } finally {
    // Join this test's own quick-exiting child before the world goes. No signal is ever sent to it.
    await Promise.allSettled(injected.observations.map((observation) => observation.close));
    assert.equal(injected.observations.every((observation) => observation.closed === true), true,
      'every child this driver spawned really reached its own close before cleanup');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('native control carrier: a failed marker write propagates unchanged and never latches or releases', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const session = S.createNativeControlSession();
  // The control directory does not exist yet, so the marker write is a REAL ENOENT -- exactly the
  // failure the original bare `fs.writeFileSync(path, 'go')` call sites could produce.
  const goDir = path.join(tmpRoot, 'not-yet');
  const goFile = path.join(goDir, 'carrier-go');
  const readyFile = path.join(tmpRoot, 'marker-ready.json');
  let observation = null;
  try {
    const body = [
      "const fs = require('node:fs');",
      S.WATCH_CONTROL_SOURCE,
      `function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true })); }`,
      `watchControl(${JSON.stringify(goFile)}, () => process.exit(0), ready);`,
    ].join('\n');
    const argv = [process.execPath, '-e', body];
    const child = S.spawn(argv[0], argv.slice(1), session.prepareSpawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }));
    session.attach(child);
    observation = pwaitFor.observeChild(child);
    assert.throws(() => session.signal(goFile), (error) => {
      assert.equal(error.code, 'ENOENT', `the ORIGINAL write error propagates unchanged (observed ${error.code})`);
      return true;
    });
    assert.equal(session.facts.markerWrites.at(-1).ok, false, 'the failed write is recorded as an I/O fact');
    assert.deepEqual(session.latchedFiles(), [], 'a failed marker write takes NO latch');
    assert.equal(session.facts.deliveries.length, 0, 'and delivers no release frame');
    // A later successful publication still behaves like a FIRST one: the failure was not latched.
    fs.mkdirSync(goDir, { recursive: true });
    assert.equal(session.signal(goFile), true, 'the retried publication latches normally');
    await observation.close;
    assert.equal(observation.exitCode, 0,
      `the release really ran the fixture callback (stderr: ${observation.stderrTail})`);
    assert.equal(session.facts.deliveries.length, 1, 'exactly ONE release frame was ever delivered');
    await pwaitFor.waitForControlDrain(session, 'marker-write failure');
  } finally {
    try { session.signal(goFile); } catch { /* the private world may already be gone */ }
    if (observation) await observation.close.catch(() => { /* the rescue above already released it */ });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('native control carrier: an extended or ordinary stdio declaration is never rewritten', async () => {
  const session = S.createNativeControlSession();
  const marked = [process.execPath, '-e', `/* ${S.CONTROL_MARKER} */ 0;`];
  const ordinary = [process.execPath, '-e', '0'];
  // 1. an ORDINARY command keeps its ORIGINAL options object, whatever it declares.
  const extended = { stdio: ['pipe', 'pipe', 'pipe', 'ipc', 4] };
  assert.equal(session.prepareSpawn(ordinary[0], ordinary.slice(1), extended), extended,
    'an ordinary command keeps its original options object by identity');
  assert.deepEqual(extended.stdio, ['pipe', 'pipe', 'pipe', 'ipc', 4], 'and its declared entries are untouched');
  // 2. a MARKER-bearing command with an extended declaration is refused explicitly -- never truncated.
  assert.throws(() => session.prepareSpawn(marked[0], marked.slice(1), extended), /unsupported stdio shape/);
  assert.deepEqual(extended.stdio, ['pipe', 'pipe', 'pipe', 'ipc', 4],
    'the refused declaration is left EXACTLY as the caller wrote it');
  assert.deepEqual(session.facts.preparedRefusals.map((refusal) => refusal.stdio), ['array(length=5)']);
  assert.equal(session.facts.prepared.length, 0, 'and nothing was prepared for it');
  // 3. every SUPPORTED three-entry form is appended to, never overwritten or mutated.
  const three = { stdio: ['ignore', 'pipe', 'pipe'] };
  assert.deepEqual(session.prepareSpawn(marked[0], marked.slice(1), three).stdio, ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']);
  assert.deepEqual(three.stdio, ['ignore', 'pipe', 'pipe'], "the caller's own array is not mutated");
  assert.deepEqual(session.prepareSpawn(marked[0], marked.slice(1), { stdio: 'inherit' }).stdio, ['inherit', 'inherit', 'inherit', 'pipe', 'pipe']);
  assert.deepEqual(session.prepareSpawn(marked[0], marked.slice(1), undefined).stdio, ['pipe', 'pipe', 'pipe', 'pipe', 'pipe']);
  assert.deepEqual(session.prepareSpawn(marked[0], marked.slice(1), {}).stdio, ['pipe', 'pipe', 'pipe', 'pipe', 'pipe']);
  // 4. a short array is refused for the same reason: this carrier never guesses at a caller's stdio.
  assert.throws(() => session.prepareSpawn(marked[0], marked.slice(1), { stdio: ['pipe'] }), /unsupported stdio shape/);
});


// The RECEIVER's negative contract, driven through an explicitly attached real child (not the fresh
// module seam): whatever a peer writes, the carrier either records the EXACT protocol error or reports
// nothing at all -- it never turns malformed or oversized traffic into a passing observation.
test('native control carrier: malformed and oversized frames are recorded as protocol failures, never a pass', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const cases = [
    { name: 'malformed JSON', frame: '{"type":\n', reason: 'malformed-frame' },
    { name: 'an array instead of an object', frame: '[]\n', reason: 'malformed-frame-shape' },
    { name: 'an unknown frame type', frame: '{"type":"ready","file":"x"}\n', reason: 'unexpected-frame:ready' },
    { name: 'an empty wait file', frame: '{"type":"wait","file":""}\n', reason: 'invalid-wait-file' },
    // Deliberately UNTERMINATED and above the private bound: the buffer is dropped as a protocol
    // failure instead of being grown without limit.
    { name: 'an oversized unterminated frame', frame: `{"type":"wait","file":"${'a'.repeat(S.FRAME_BUFFER_LIMIT + 1024)}`, reason: 'frame-oversize' },
  ];
  for (const negative of cases) {
    const session = S.createNativeControlSession();
    const payload = Buffer.from(negative.frame, 'utf8');
    const body = [
      "const fs = require('node:fs');",
      `const payload = Buffer.from(${JSON.stringify(payload.toString('base64'))}, 'base64');`,
      // Loop until EVERY byte is written: a child must never be assumed to complete one write.
      'let offset = 0;',
      'while (offset < payload.length) offset += fs.writeSync(3, payload, offset, payload.length - offset);',
    ].join('\n');
    let observation = null;
    try {
      // This test drives the RECEIVER directly: the child is an arbitrary program with its own five-entry
      // stdio, attached explicitly. It is NOT spawned through the fresh driver seam.
      const child = S.spawn(process.execPath, ['-e', body], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
      session.attach(child);
      observation = pwaitFor.observeChild(child);
      // The OPEN state is pinned SYNCHRONOUSLY here: no carrier callback can have run yet, because none
      // can run until this synchronous stack yields. So this is the deterministic "before any join"
      // refusal -- and it is asserted on the CARRIER's own close state, never on the overall child close
      // (a control-pipe close and the ChildProcess close are different events).
      assert.equal(session.channelsClosed(), false, `${negative.name}: the channel is still open before any await`);
      assert.throws(() => session.assertDrained(), /must be CLOSED/,
        `${negative.name}: an open channel is refused before any await`);
      await S.waitFor(() => session.facts.protocolErrors.length >= 1 || observation.closed,
        { label: `${negative.name}: the carrier to record the protocol failure` });
      assert.ok(session.facts.protocolErrors.some((error) => error.reason === negative.reason),
        `${negative.name}: the EXACT protocol error is recorded (observed ${JSON.stringify(session.facts.protocolErrors.map((error) => error.reason))})`);
      await observation.close;
      assert.equal(observation.exitCode, 0,
        `${negative.name}: the fixture child itself exited normally -- the failure is the PROTOCOL (stderr: ${observation.stderrTail})`);
      await S.waitFor(() => session.channelsClosed(), { label: `${negative.name}: the channel to reach its own close` });
      // After the real join the strict assertion still REFUSES: a protocol error is never a carrier PASS.
      assert.throws(() => session.assertDrained(), /protocol must be clean/,
        `${negative.name}: the recorded protocol error is never a passing drain`);
      assert.equal(observation.closed, true, `${negative.name}: and the child's own close was observed`);
    } finally {
      if (observation) await observation.close.catch(() => { /* the quick-exiting child owns its exit */ });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});


test('native control carrier: an oversized release frame makes the fixture fail, never a faked PASS', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const session = S.createNativeControlSession();
  const readyFile = path.join(tmpRoot, 'oversize-ready.json');
  const goFile = path.join(tmpRoot, 'oversize-go');
  let observation = null;
  try {
    const body = [
      "const fs = require('node:fs');",
      S.WATCH_CONTROL_SOURCE,
      `function ready() { fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: process.pid, ready: true })); }`,
      `watchControl(${JSON.stringify(goFile)}, () => process.exit(0), ready);`,
    ].join('\n');
    const argv = [process.execPath, '-e', body];
    const child = S.spawn(argv[0], argv.slice(1), session.prepareSpawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] }));
    session.attach(child);
    observation = pwaitFor.observeChild(child);
    await S.waitFor(() => fs.existsSync(readyFile), { label: 'the fixture to report READY after preparing its control channel' });
    assert.equal(observation.closed, false, 'the fixture is still waiting at its GO');
    // A RELEASE frame far above the private protocol bound, and unterminated: the fixture must refuse it
    // as a protocol failure rather than treat it as the release.
    child.stdio[3].write(`{"type":"release","file":"${'a'.repeat(S.FRAME_BUFFER_LIMIT + 1024)}`);
    await S.waitFor(() => observation.closed, { label: "the fixture to reach its own terminal state" });
    assert.equal(observation.exitCode, 1,
      `an oversized release frame is the fixture's own fixed failure (stderr: ${observation.stderrTail})`);
    assert.match(observation.stderrTail, /native-control:frame-oversize/, 'with the fixed frame-oversize reason line');
    assert.notEqual(observation.exitCode, 0, 'and never a fabricated PASS');
    await pwaitFor.waitForControlDrain(session, 'oversized release frame');
  } finally {
    try { session.signal(goFile); } catch { /* the private world may already be gone */ }
    if (observation) await observation.close.catch(() => { /* the failed fixture already exited */ });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('L1 lint pool: a markSpawned refusal after the real child exists keeps its exact primary and still joins that child', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const run = pwaitFor.runScriptRegistryEdgeDriver({ mode: 'mark', modulePath: path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lint-parallel.js'), workDir: tmpRoot });
    assert.equal(run.status, 0, `the isolated driver must report cleanly (stdout: ${run.stdout}; stderr: ${run.stderr})`);
    const report = JSON.parse(run.stdout || '{}');
    assert.equal(report.settled, 'rejected', `a post-spawn registry refusal is this promise's failure outcome (report: ${run.stdout})`);
    assert.equal(report.identityMatches, true, 'the EXACT primary thrown after the child existed is preserved');
    assert.equal(report.childCount, 1, 'exactly ONE real child was created');
    assert.equal(report.closedAtSettlement, true, 'and the rejection happens only after that real child reached its close');
    assert.equal(report.childrenClosed, true, 'the real child is joined, never orphaned');
    assert.equal(report.uncaught, null, 'no registry callback escape reaches the driver');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('L1 lint pool: a registry.finish refusal at close settles the failure after the real close instead of stranding it', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const run = pwaitFor.runScriptRegistryEdgeDriver({ mode: 'finish', modulePath: path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lint-parallel.js'), workDir: tmpRoot });
    assert.equal(run.status, 0, `the isolated driver must settle rather than hang or escape (stdout: ${run.stdout}; stderr: ${run.stderr})`);
    const report = JSON.parse(run.stdout || '{}');
    assert.equal(report.settled, 'rejected', `a throwing registry.finish becomes the failure outcome instead of stranding resolution (report: ${run.stdout})`);
    assert.equal(report.identityMatches, true, 'the EXACT thrown value is preserved');
    assert.equal(report.childCount, 1, 'exactly ONE real child was created');
    assert.equal(report.closedAtSettlement, true, 'the failure is settled after the real close, never before it');
    assert.equal(report.childrenClosed, true, 'and the real child was joined, never released live');
    assert.equal(report.uncaught, null, 'no registry callback escape reaches the driver');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// ===========================================================================
// GEN8 pair controls (SPEC gaps the 14 controls above do not cover). Both drive the ACTUAL owner
// over a private canonical world and the reviewed pure guard. The first isolates the exported
// runCommand's own finalization; the second runs REAL isolated commands through the fresh-real-spawn
// pair helper so "the native exit was observed before its own abort" is a real observation.
// ===========================================================================


test('L1 lint pair: an exact start/setup primary survives a NEW guard-only release-cleanup failure (runCommand, explicit owner)', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const records = [];
  try {
    const frozen = Object.freeze(Object.assign(new Error('start refused'), { code: 'TEST_RESOURCE_GEN8_START_REFUSAL' }));
    for (const scenario of [
      { label: 'frozen-error-identity', thrown: frozen },
      { label: 'falsy-thrown-flag', thrown: 0 },
    ]) {
      const dir = path.join(tmpRoot, scenario.label);
      const state = { pending: false, healed: false, faultArmed: false };
      const world = killedBundle.wrapperWorld(dir, { slots: [0, 1] });
      const facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: { release: 1 } });
      records.push({ facts, state, dir });
      // This case calls the EXPORTED runCommand directly, so there is no entry-point factory: the one
      // owner is created here, explicitly, and retained for the verified teardown below.
      facts.create({ descriptor: world.descriptor, owner: { pid: process.pid, ppid: process.ppid } });
      let caught = null;
      let startRan = false;
      try {
        await S.runCommand([process.execPath, '-e', '0'], {
          cwd: dir,
          env: {},
          start: async () => { startRan = true; throw scenario.thrown; },
          broker: null,
          inherited: world.descriptor,
          phase: `gen8-${scenario.label}`,
          signal: undefined,
          registry: null,
          owner: facts.owner,
        });
      } catch (error) { caught = error; }
      assert.equal(startRan, true, `${scenario.label}: the start hook really ran`);
      assert.equal(caught, scenario.thrown,
        `${scenario.label}: the operation primary must survive the NEW guard-only cleanup failure (observed ${caught && (caught.code || caught.message)})`);
      assert.equal(state.faultArmed, true, `${scenario.label}: the guard fault really armed at the loan release`);
      assert.equal(facts.refusals.length, 1, `${scenario.label}: the SAME loan release really refused`);
      assert.equal(facts.originReleases.length, 1, `${scenario.label}: through the one handle the owner handed out`);
      assert.equal(facts.acquires.length, 1, `${scenario.label}: exactly one loan was borrowed`);
    }

    // GEN12 extension of THIS registration: the FULL-PAIR collector variant. The two variants above
    // call the exported `runCommand` directly; this one keeps that same falsy-primary contract at the
    // entry-point collector, which currently uses an `undefined` return as its "not found" sentinel --
    // so a command that really rejects with `undefined` is lost and the guard precedence fabricates a
    // typed failure instead.
    {
      const dir = path.join(tmpRoot, 'collector-falsy-primary');
      const state = { pending: false, healed: false, faultArmed: false };
      const world = killedBundle.wrapperWorld(dir, { slots: [0, 1] });
      const injected = pwaitFor.freshLintThenTestObservingSpawn();
      const observations = injected.observations;
      // A GENUINE close-only guard unknown: the fault arms only AFTER the real failed-only retry
      // returned its own summary, i.e. after the collector has already joined both commands.
      const facts = pwaitFor.instrumentedLintOwner({ world, state, armAt: 'retry', aliveChildren: () => S.openChildCount(observations) });
      records.push({ facts, state, dir });
      // The pinned executable, and a local arming flag flipped by the WRAPPED factory -- the REAL one
      // runs first, so exactly one actual owner exists; nothing here is a fake owner.
      const pinnedNode = process.execPath;
      let armed = false;
      let getterThrew = false;
      const createDelegatedBroker = (options) => {
        const created = facts.create(options);
        armed = true;
        return created;
      };
      // A valid ordinary command array whose index 0 is an accessor: it answers the pre-factory
      // logging joins with the pinned node, and only throws once the actual owner exists.
      const lintCommand = [pinnedNode, '-e', '0'];
      Object.defineProperty(lintCommand, 0, {
        configurable: true,
        enumerable: true,
        get() {
          if (!armed) return pinnedNode;
          getterThrew = true;
          throw undefined;
        },
      });
      let pair = null;
      let outcome = null;
      try {
        pair = injected.module.runLintThenTests({
          lintCommand,
          testCommand: [process.execPath, '-e', '0'],
          cwd: dir,
          env: killedBundle.wrapperEnv(dir, S.encodeDescriptor(world.descriptor)),
          stdio: 'pipe',
          createDelegatedBroker,
        });
        // Captured IMMEDIATELY: a rejection reason of `undefined` is only distinguishable by the
        // explicit status, never by the value alone.
        outcome = pwaitFor.retainSettlement(pair);
      } finally {
        if (pair) await pair.catch(() => {});
        await Promise.allSettled(observations.map((observation) => observation.close));
      }
      assert.equal(getterThrew, true, 'the lint command index-0 getter really threw after the actual owner existed');
      assert.equal(facts.factoryCalls.length, 1, 'exactly ONE actual owner was constructed by the first factory call');
      assert.ok(facts.owner, 'the actual owner exists');
      assert.equal(state.faultArmed, true, 'the genuine close-only guard unknown armed at the final retry');
      assert.equal(outcome.status, 'rejected',
        `the collector must REJECT with the exact falsy primary (observed ${outcome.status})`);
      assert.equal(outcome.value, undefined,
        `the EXACT thrown undefined must survive as the rejection reason (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
      assert.equal(facts.retries.length, 1, 'the final failed-only retry ran exactly once');
      assert.equal(facts.retries[0].aliveChildren, 0, 'every real child was already closed when the retry ran');
      assert.equal(facts.closes.length, 1, 'and close ran exactly once');
      assert.equal(facts.closes[0].aliveChildren, 0, 'with every real child already closed');
      assert.equal(observations.length, 1, 'only the real test command was ever spawned');
      assert.equal(S.openChildCount(observations), 0, 'and it really closed');
    }
  } finally {
    // GEN9 cleanup: positively verified drain of EVERY captured owner, then -- only then -- the world.
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`GEN9 cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


test('L2 callers: lint pair keeps the unchanged complete aggregate for a real native failure beside a failed logical release', async (t) => {
  const tmpRoot = killedBundle.makeTmpDir();
  const records = [];
  try {
    // (a) SAME-COMMAND: the failing command reaches its OWN real native exit 7, and its OWN release --
    //     the first loan -- is the faulted one. The other command is cooperatively held, so nothing
    //     here assumes an ordinary cancellable command necessarily passed.
    // (b) SIBLING: the held, SUCCESSFUL first command's release is the faulted one, and the native
    //     failure lands on the second command. A signature produced by the pool's own guard
    //     cancellation is never counted as an independent failure.
    for (const scenario of [{ label: 'same-command', nativeFailure: 'lint' }, { label: 'sibling', nativeFailure: 'test' }]) {
      await t.test(scenario.label, async () => {
      const dir = path.join(tmpRoot, scenario.label);
      const state = { pending: false, healed: false, faultArmed: false };
      const world = killedBundle.wrapperWorld(dir, { slots: [0, 1] });
      const lintIsFailing = scenario.nativeFailure === 'lint';
      const lintReady = path.join(dir, 'gen9-lint-ready.json');
      const lintRelease = path.join(dir, 'gen9-lint-release');
      const testReady = path.join(dir, 'gen9-test-ready.json');
      const testRelease = path.join(dir, 'gen9-test-release');
      // The FIRST loan (acquire index 1) is always the faulted one. The native failure is on whichever
      // command this scenario names, and the OTHER command is cooperatively held and drained.
      const lintStub = lintIsFailing
        ? pwaitFor.lintStubCommand(dir, 'gen9-lint', 7)
        : pwaitFor.lintStubCommand(dir, 'gen9-lint', 0, { longLived: true, readyFile: lintReady, releaseFile: lintRelease });
      const testStub = lintIsFailing
        ? pwaitFor.lintStubCommand(dir, 'gen9-test', 0, { longLived: true, readyFile: testReady, releaseFile: testRelease })
        : pwaitFor.lintStubCommand(dir, 'gen9-test', 7);
      const injected = pwaitFor.freshLintThenTestObservingSpawn();
      const observations = injected.observations;
      const controls = injected.controls;
      const facts = pwaitFor.instrumentedLintOwner({
        world,
        state,
        armAt: { release: 1 },
        healAtRetry: true,
        aliveChildren: () => S.openChildCount(observations),
        // Real-time ORDER witness: evaluated INSIDE the faulted release, before the guard is consulted,
        // so "the native exit 7 was already observed when this release ran" is a recorded fact rather
        // than a late poll asserting a past negative.
        orderProbe: () => observations.map((observation) => (observation.exited ? `exited:${observation.exitCode}` : 'running')),
      });
      records.push({ facts, state, dir });
      const heldRelease = lintIsFailing ? testRelease : lintRelease;
      let pair = null;
      let outcome = null;
      try {
        // The entry point owns the factory: it is NOT pre-invoked, so exactly ONE owner is constructed.
        pair = injected.module.runLintThenTests({
          lintCommand: lintStub.argv,
          testCommand: testStub.argv,
          cwd: dir,
          env: killedBundle.wrapperEnv(dir, S.encodeDescriptor(world.descriptor)),
          stdio: 'pipe',
          createDelegatedBroker: facts.create,
        });
        outcome = pwaitFor.retainSettlement(pair);
        // GATE (not the ordering proof): the failing command's OWN real native exit 7.
        await S.waitFor(() => observations.some((observation) => observation.exited && observation.exitCode === 7),
          { label: `${scenario.label}: the real native exit 7` });
        // Only the SIBLING scenario needs the held command to still be alive: its release is the faulted
        // one. There the held command is the first loan, which nothing has cancelled.
        if (!lintIsFailing) {
          await S.waitFor(() => fs.existsSync(lintReady), { label: `${scenario.label}: the held command reported itself ready` });
        }
        // Release the cooperatively held command (harmless if the pool already cancelled it).
        controls.signal(heldRelease);
        // The fault lives on the FIRST loan, but once the guard is unprovable a LATER release of the
        // other (held or cancelled) command may genuinely refuse too, so this waits for the first one
        // rather than demanding an exact count that the guard state does not guarantee.
        await S.waitFor(() => facts.refusals.length >= 1, { label: `${scenario.label}: the actual guard release refusal` });
        await pair.catch(() => {});
      } catch (error) {
        // OBSERVATION ONLY, on the failure path: the same fixed-prefix stderr line as the ordering
        // case, emitted with THIS scenario's label and its own facts BEFORE the cleanup below. It
        // chooses nothing, writes no control file, and the EXACT original error is rethrown untouched.
        pwaitFor.emitSpawnOrderingDiagnostic({
          label: `L2 pair callers: ${scenario.label}`,
          outcome,
          state,
          facts,
          observations,
          files: [lintReady, testReady, lintRelease, testRelease],
        });
        throw error;
      } finally {
        // EVERY cooperative hold is written BEFORE anything is awaited, then the pair and every real
        // close are joined -- no native child is ever left blocked on the fixture.
        for (const hold of [lintRelease, testRelease]) { try { controls.signal(hold); } catch { /* world may be gone */ } }
        if (pair) await pair.catch(() => {});
        await Promise.allSettled(observations.map((observation) => observation.close));
      }
      // Row 2 (this replaces the earlier generic-cleanup rejection expectation): a release that
      // ACTUALLY failed next to a PROVEN independent native failure, with every requested result
      // available, keeps this entry point's unchanged COMPLETE aggregate. The cleanup failure is
      // recorded privately; it is neither an admission 3 (row 4), nor a native-incomplete 1 (row 3,
      // which needs a MISSING result), nor a sparse/partial object.
      //
      // The lane flags are asserted against EACH CHILD'S OWN REAL OBSERVED TERMINAL FACT, never against
      // the stub's intended exit code: under the preserved cancellation policy the cooperatively held
      // ordinary sibling may legitimately be cancelled once this pair's cleanup notification fires, so
      // "the other lane passed" is not a safe assumption.
      const laneOf = (observation) => {
        const args = Array.isArray(observation.child.spawnargs) ? observation.child.spawnargs : [];
        if (args.some((value) => typeof value === 'string' && value.includes('gen9-lint'))) return 'lint';
        if (args.some((value) => typeof value === 'string' && value.includes('gen9-test'))) return 'test';
        return null;
      };
      const laneObservations = new Map();
      for (const observation of observations) {
        const lane = laneOf(observation);
        if (lane) laneObservations.set(lane, observation);
      }
      assert.deepEqual([...laneObservations.keys()].sort(), ['lint', 'test'],
        `${scenario.label}: both commands were identified by their OWN spawnargv`);
      const reallyFailed = (lane) => {
        const observation = laneObservations.get(lane);
        assert.equal(observation.closed, true, `${scenario.label}: the ${lane} child's real close was joined`);
        return observation.exitCode !== 0 || observation.exitSignal != null;
      };
      const lintReallyFailed = reallyFailed('lint');
      const testReallyFailed = reallyFailed('test');
      // The named independent failing child must be the genuine one, and it must have exited 7 BEFORE
      // this pair's refusal/cancellation fired (the orderProbe above recorded that fact).
      assert.equal(lintIsFailing ? lintReallyFailed : testReallyFailed, true,
        `${scenario.label}: the named independent failing child really reached a nonzero/signal terminal state`);
      assert.equal(laneObservations.get(scenario.nativeFailure).exitCode, 7,
        `${scenario.label}: the named independent failing child kept its own real native code`);
      assert.equal(S.openChildCount(observations), 0, `${scenario.label}: every real child close resolved before the aggregate`);
      assert.equal(outcome.status, 'fulfilled',
        `${scenario.label}: a proven native failure with complete results returns the aggregate (observed ${outcome.status}: ${outcome.value && (outcome.value.code || outcome.value.message)})`);
      const aggregate = outcome.value;
      assert.equal(aggregate.lintFailed, lintReallyFailed,
        `${scenario.label}: the lint lane reports ITS OWN real terminal fact`);
      assert.equal(aggregate.testsFailed, testReallyFailed,
        `${scenario.label}: and so does the test lane -- never an assumed pass`);
      assert.equal(aggregate.exitCode, (lintReallyFailed || testReallyFailed) ? 1 : 0,
        `${scenario.label}: the existing aggregate exit code follows the real facts`);
      assert.equal(typeof aggregate.lintStdout, 'string', `${scenario.label}: the complete public aggregate shape is preserved for lint`);
      assert.equal(typeof aggregate.testStdout, 'string', `${scenario.label}: and for tests`);
      // The fault, the refusal and the ORDER are all real observed facts.
      assert.equal(state.faultArmed, true, `${scenario.label}: the guard fault really armed at the first loan release`);
      // The bound is PROOF-LINKED to the real loan count, not a loose
      // constant. Each of the two real loans may refuse its initial call AND its one bounded post-join
      // same-handle retry, so the legitimate ceiling is 2 x (real loans) -- never an unconditional pass.
      assert.equal(facts.originReleases.length, 2, `${scenario.label}: exactly two real loans were handed out`);
      assert.ok(facts.refusals.length >= 1 && facts.refusals.length <= 2 * facts.originReleases.length,
        `${scenario.label}: the guard refusal really happened, at most initial + one bounded retry per real loan (observed ${facts.refusals.length})`);
      assert.equal(facts.releaseProbes.length, 1, `${scenario.label}: the faulted release was observed exactly once`);
      assert.ok(facts.releaseProbes[0].includes('exited:7'),
        `${scenario.label}: the native exit 7 was ALREADY observed when that release ran (probe: ${JSON.stringify(facts.releaseProbes[0])})`);
      assert.equal(observations.length, 2, `${scenario.label}: both real commands ran`);
      assert.equal(S.openChildCount(observations), 0, `${scenario.label}: and both really closed`);
      await pwaitFor.waitForControlDrain(controls, `L2 pair callers ${scenario.label}`);
      assert.equal(facts.factoryCalls.length, 1, `${scenario.label}: exactly ONE owner for the whole pair`);
      assert.equal(facts.owners.length, 1, `${scenario.label}: and only one owner was ever constructed`);
      assert.equal(facts.retries.length, 1, `${scenario.label}: exactly one final failed-only retry`);
      assert.equal(facts.retries[0].aliveChildren, 0, `${scenario.label}: every real child was closed before the retry`);
      assert.equal(facts.closes.length, 1, `${scenario.label}: and exactly one close`);
      assert.equal(facts.closes[0].aliveChildren, 0, `${scenario.label}: with every real child already closed`);
      });
    }
  } finally {
    // GEN9 cleanup: positively verified drain of EVERY captured owner, then -- only then -- the world.
    const { unverified } = pwaitFor.drainOwnersVerified(records);
    if (unverified.length > 0) {
      throw new Error(`GEN9 cleanup: ${unverified.length} delegated owner(s) could not be positively drained; world retained: ${unverified.map((entry) => entry.dir).join(', ')}`);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// ===========================================================================
// L2 callers (the caller-outcome table). REAL native children, REAL stdout close ordering, and the
// reviewed private-world owner. These are the pool/pair registrations only; the wrapper and adapter
// sections are untouched.
// ===========================================================================









test('L2 callers: lint pair cancels its queued sibling before a second child starts (native-FAIL and native-PASS cells)', async (t) => {
  await t.test('native-FAIL (real exit 7) is the fixed ordinary incomplete-1 cell', async () => {
    const { state, facts, observations, outcome } = await pwaitFor.queuedSiblingCase({ kind: 'pair', firstExitCode: 7 });

    // NATIVE facts first: the real child fact, never an API expectation.
    assert.equal(state.faultArmed, true, 'the guard fault really armed at that release');
    assert.equal(facts.releaseProbes.length, 1, 'the faulted release was observed exactly once');
    assert.ok(facts.releaseProbes[0].includes('exited:7'),
      `the native exit 7 was latched BEFORE this pair's own cancellation (probe: ${JSON.stringify(facts.releaseProbes[0])})`);
    assert.equal(observations.length, 1, 'the queued sibling was cancelled BEFORE it ever spawned a child');
    assert.equal(S.openChildCount(observations), 0, 'and the one real child really closed');
    assert.equal(facts.acquires.length, 2, 'both commands really reached the owner for a loan');
    assert.equal(facts.acquireErrors.length, 1, 'the queued acquisition was really rejected');
    assert.equal(facts.acquireErrors[0].aborted, true, 'with the caller signal already aborted');
    assert.equal(facts.acquireErrors[0].error && facts.acquireErrors[0].error.name, 'AbortError',
      "as the owner's own standard queued-cancellation rejection");
    assert.equal(facts.factoryCalls.length, 1, 'exactly ONE owner serves the whole pair');
    assert.equal(facts.retries.length, 1, 'the bounded finalization ran exactly once');
    assert.equal(facts.closes.length, 1, 'and the owner was closed exactly once');
    assert.equal(facts.closes[0].aliveChildren, 0, 'with every real child already closed');

    assert.equal(outcome.status, 'rejected',
      `a native failure with a MISSING sibling result must reject, never return a sparse aggregate (observed ${outcome.status})`);
    assert.equal(outcome.value && outcome.value.code, CODE_NATIVE_FAILURE_INCOMPLETE,
      `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
    assert.equal(outcome.value && outcome.value.message, NATIVE_INCOMPLETE_MESSAGE_PAIR, 'ONE fixed, detail-free message');
    assert.equal(outcome.value && outcome.value.cause, undefined, 'no raw secondary value is carried');
    assert.equal(S.isAdmissionError(outcome.value), false, 'this is a fixed ORDINARY Error (CLI1), never admission 3');
    assert.notEqual(outcome.value && outcome.value.code, CODE_GUARD_CLEANUP, 'and never the guard-uncertainty code');
  });

  await t.test('native-PASS (real exit 0) is the sticky logical-release-cleanup admission-3 cell', async () => {
    const { state, facts, observations, outcome } = await pwaitFor.queuedSiblingCase({ kind: 'pair', firstExitCode: 0, healOnRetry: true });

    assert.equal(state.faultArmed, true, 'the guard fault really armed at that release');
    assert.ok(facts.releaseProbes[0].includes('exited:0'),
      `the passing child's own exit was latched BEFORE this pair's own cancellation (probe: ${JSON.stringify(facts.releaseProbes[0])})`);
    assert.equal(observations.length, 1, 'the queued sibling was cancelled BEFORE it ever spawned a child');
    assert.equal(S.openChildCount(observations), 0, 'and the one real child really closed');
    assert.equal(facts.acquires.length, 2, 'both commands really reached the owner for a loan');
    assert.equal(facts.acquireErrors.length, 1, 'the queued acquisition was really rejected');
    assert.equal(facts.acquireErrors[0].aborted, true, 'with the caller signal already aborted');
    assert.equal(facts.closes.length, 1, 'the owner was closed exactly once');
    assert.equal(facts.closes[0].held, 0,
      'the bounded same-handle retry really completed, so that close is strictly positive -- never an accepted active-loans refusal');
    assert.equal(facts.closes[0].aliveChildren, 0, 'and every real child was already closed');

    assert.equal(outcome.status, 'rejected',
      `an unverified logical cleanup with no native failure must never be a green pair (observed ${outcome.status})`);
    assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
      `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
    assert.equal(outcome.value && outcome.value.message, LOGICAL_RELEASE_MESSAGE_PAIR, 'ONE fixed, detail-free message');
    assert.equal(outcome.value && outcome.value.cause, undefined, 'the raw secondary cleanup value stays private');
    assert.equal(S.isAdmissionError(outcome.value), true, 'this is an admission failure');
    assert.equal(S.ADMISSION_EXIT_CODE, 3, 'and the shared admission exit code is 3');
    assert.notEqual(outcome.value && outcome.value.code, CODE_NATIVE_FAILURE_INCOMPLETE,
      'with no independent native failure this is never the native-incomplete 1 cell');
  });
});


test('L2 callers: lint pool cancels its queued sibling before a second child starts (native-FAIL and native-PASS cells)', async (t) => {
  await t.test('native-FAIL (real exit 7) is the fixed ordinary incomplete-1 cell', async () => {
    const { state, facts, observations, outcome } = await pwaitFor.queuedSiblingCase({ kind: 'pool', firstExitCode: 7 });

    assert.equal(state.faultArmed, true, 'the guard fault really armed at that release');
    assert.equal(facts.releaseProbes.length, 1, 'the faulted release was observed exactly once');
    assert.ok(facts.releaseProbes[0].includes('exited:7'),
      `the native exit 7 was latched BEFORE the pool's own cancellation (probe: ${JSON.stringify(facts.releaseProbes[0])})`);
    assert.equal(observations.length, 1, 'the queued sibling was cancelled BEFORE it ever spawned a child');
    assert.equal(S.openChildCount(observations), 0, 'and the one real child really closed');
    assert.equal(facts.acquires.length, 2, 'both scripts really reached the owner for a loan');
    assert.equal(facts.acquireErrors.length, 1, 'the queued acquisition was really rejected');
    assert.equal(facts.acquireErrors[0].aborted, true, 'with the caller signal already aborted');
    assert.equal(facts.retries.length, 1, 'the bounded finalization ran exactly once');
    assert.equal(facts.closes.length, 1, 'and the owner was closed exactly once');
    assert.equal(facts.closes[0].aliveChildren, 0, 'with every real child already closed');

    assert.equal(outcome.status, 'rejected',
      `a native failure with a MISSING queued result must reject, never return a sparse array (observed ${outcome.status})`);
    assert.equal(outcome.value && outcome.value.code, CODE_NATIVE_FAILURE_INCOMPLETE,
      `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
    assert.equal(outcome.value && outcome.value.message, NATIVE_INCOMPLETE_MESSAGE_POOL, 'ONE fixed, detail-free message');
    assert.equal(outcome.value && outcome.value.cause, undefined, 'no raw secondary value is carried');
    assert.equal(S.isAdmissionError(outcome.value), false, 'this is a fixed ORDINARY Error (CLI1), never admission 3');
  });

  await t.test('native-PASS (real exit 0) is the sticky logical-release-cleanup admission-3 cell', async () => {
    const { state, facts, observations, outcome } = await pwaitFor.queuedSiblingCase({ kind: 'pool', firstExitCode: 0, healOnRetry: true });

    assert.equal(state.faultArmed, true, 'the guard fault really armed at that release');
    assert.ok(facts.releaseProbes[0].includes('exited:0'),
      `the passing child's own exit was latched BEFORE the pool's own cancellation (probe: ${JSON.stringify(facts.releaseProbes[0])})`);
    assert.equal(observations.length, 1, 'the queued sibling was cancelled BEFORE it ever spawned a child');
    assert.equal(S.openChildCount(observations), 0, 'and the one real child really closed');
    assert.equal(facts.acquires.length, 2, 'both scripts really reached the owner for a loan');
    assert.equal(facts.acquireErrors.length, 1, 'the queued acquisition was really rejected');
    assert.equal(facts.acquireErrors[0].aborted, true, 'with the caller signal already aborted');
    assert.equal(facts.closes.length, 1, 'the owner was closed exactly once');
    assert.equal(facts.closes[0].held, 0,
      'the bounded same-handle retry really completed, so that close is strictly positive -- never an accepted active-loans refusal');
    assert.equal(facts.closes[0].aliveChildren, 0, 'and every real child was already closed');

    assert.equal(outcome.status, 'rejected',
      `unverified logical cleanup must never become a green pool (observed ${outcome.status})`);
    assert.equal(outcome.value && outcome.value.code, CODE_LOGICAL_RELEASE_CLEANUP,
      `the fixed caller-specific code (observed ${outcome.value && (outcome.value.code || outcome.value.message)})`);
    assert.equal(outcome.value && outcome.value.message, LOGICAL_RELEASE_MESSAGE_POOL, 'ONE fixed, detail-free message');
    assert.equal(outcome.value && outcome.value.cause, undefined, 'the raw secondary cleanup value stays private');
    assert.equal(S.isAdmissionError(outcome.value), true, 'this is an admission failure');
    assert.equal(S.ADMISSION_EXIT_CODE, 3, 'and the shared admission exit code is 3');
    assert.notEqual(outcome.value && outcome.value.code, CODE_NATIVE_FAILURE_INCOMPLETE,
      'with no independent native failure this is never the native-incomplete 1 cell');
  });
});