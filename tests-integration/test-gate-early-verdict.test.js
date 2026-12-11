'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/gate-run-record.js
// The wiring meta-test.
//
// These cases drive the REAL tools/test-gate.sh inside
// tests/helpers/gate-native-counter-fixture.js's private Git world (the same
// world tests-integration/test-gate-selection-out.test.js and
// tests/test-gate-fail-fast.test.js use: real fixture files, real runners,
// non-node phases stubbed through --phases-file). Nothing here touches this
// checkout's own gate, its queue, or ports 3456/3457.
//
// The run root is redirected per case with XDG_STATE_HOME, and the gate inherits it because the fixture helper's child env
// is `{...sanitizedGitEnv(), ...}`. The gate process is spawned here rather than
// through world.runGate so a case can SIGTERM it mid-run and read its
// stdout while a sibling phase is still sleeping.
//
// The record and signal fixture: G0 is `doc-lint ∥ ctm-lint ∥ memda-lint`; doc-lint exits 1
// at once and ctm-lint sleeps, so the record must name doc-lint while ctm-lint has
// no .rc at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');

const { makeGateNativeCounterFixture } = require('../tests/helpers/gate-native-counter-fixture');
const { gitEnvFor } = require('../tests/helpers/deflake-fixture');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { RUN_ID_RE } = require('../tools/gate-run-record.js');
const { binScript } = require('../packages/shared/repo-root');
// The shared poller (tools/wait-for.js): its setTimeout is an injected parameter, so
// waiting here is not a TM-1 sleep and its default deadline is this file's own hang
// guard. Never hand-roll a poll loop around setTimeout in a test file.
const { waitFor } = require('../tools/wait-for.js');

// The fixture's own child-env recipe, reproduced so these cases can choose the run
// root and the owner session id; the two isolation rules (drop the invocation-owned
// artifact destinations, drop NODE_TEST_CONTEXT) are the fixture's.
const DROPPED_ARTIFACT_KEYS = [];
for (const prefix of ['CTM', 'MEMDA', 'ROOT']) {
  for (const suffix of ['_TEST_RESULT_PATH', '_TEST_TIMING_PATH', '_TEST_FLAKY_LEDGER_PATH', '_TEST_QUARANTINE_STREAKS_PATH']) {
    DROPPED_ARTIFACT_KEYS.push(`${prefix}${suffix}`);
  }
}
const PASSED_THROUGH_KEYS = [
  'CTM_TEST_BROKER_CONTEXT', 'CTM_TEST_BROKER_DIR', 'CTM_TEST_BROKER_PROTOCOL_VERSION',
  'CTM_TEST_SLOT_RESERVATION', 'CTM_TEST_PARENT_PROCESS_REGISTRY',
];

function gateEnv(world, { stateHome, sessionId } = {}) {
  const env = {
    ...sanitizedGitEnv(),
    ...gitEnvFor(world.repoRoot),
    TMPDIR: world.tempRoot,
    XDG_CACHE_HOME: path.join(world.root, 'xdg-cache'),
    PATH: [path.dirname(process.execPath), process.env.PATH || ''].filter(Boolean).join(path.delimiter),
  };
  if (stateHome === undefined) delete env.XDG_STATE_HOME;
  else env.XDG_STATE_HOME = stateHome;
  if (sessionId === undefined) delete env.CLAUDE_CODE_SESSION_ID;
  else env.CLAUDE_CODE_SESSION_ID = sessionId;
  for (const key of PASSED_THROUGH_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  for (const key of DROPPED_ARTIFACT_KEYS) delete env[key];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// Spawn the real gate; resolve when it is joined (a child killed by a signal is
// reported as {status: null, signal}). stdout/stderr go to files, like the
// fixture helper, so a case can read them while the gate is still running.
// `{ boundedDeadlineMs }` drives it through the real tools/bounded.js instead (the supervisor-deadline case), which is
// how an agent's background shell runs the gate: the wrapper SIGTERMs the whole group at the
// deadline and SIGKILLs it 1 s later (DEFAULT_GRACE_MS), so a record written after that grace
// never exists. bounded inherits its child's stdout/stderr, so both transcripts -- bounded's two
// `[bounded] ` lines and the gate's own -- land in the same two files. The wrapper is taken from
// the fixture repo beside the gate script, never from a literal join on this checkout's root.
//
// `{ stopSupervisorFirst }` (boundedDeadlineMs only; the supervisor-deadline case) makes the FIRST process bounded
// spawns into its group stop bounded itself and only then exec the gate. bounded arms its deadline
// timer at spawn, and a stopped process runs no timer, so the deadline can never fire before the
// caller sends SIGCONT -- which is what turns "the record predates the deadline" from a race into
// an ordering fact. `exec` keeps the pid, so bounded's printed pgid is still the gate's group
// leader, and bounded's own stdio is 'inherit', so a stopped bounded never blocks the gate's
// writes. Every other caller must be byte-for-byte unchanged.
function startGate(t, world, label, args, env, { boundedDeadlineMs, stopSupervisorFirst = false } = {}) {
  assert.equal(stopSupervisorFirst && boundedDeadlineMs === undefined, false,
    'stopSupervisorFirst only makes sense when the gate runs under tools/bounded.js');
  const stdoutPath = path.join(world.outputRoot, `${label}.stdout.log`);
  const stderrPath = path.join(world.outputRoot, `${label}.stderr.log`);
  const stdoutFd = fs.openSync(stdoutPath, 'wx', 0o600);
  const stderrFd = fs.openSync(stderrPath, 'wx', 0o600);
  const command = [world.gateScript, ...args, '--phases-file', world.phasesFile];
  const [file, argv] = boundedDeadlineMs === undefined
    ? ['/bin/bash', command]
    : [process.execPath, [
      path.join(path.dirname(world.gateScript), 'bounded.js'),
      '--deadline-ms', String(boundedDeadlineMs), '--label', label,
      '--', ...(stopSupervisorFirst
        ? ['/bin/bash', '-c', 'kill -STOP "$PPID" && exec /bin/bash "$0" "$@"', ...command]
        : ['/bin/bash', ...command]),
    ]];
  const child = spawn(file, argv, {
    cwd: world.repoRoot,
    env,
    stdio: ['ignore', stdoutFd, stderrFd],
  });
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);

  const done = new Promise((resolve) => {
    child.once('close', (status, signal) => resolve({ status, signal: signal || null }));
    child.once('error', (error) => resolve({ status: null, signal: null, errorCode: String(error?.code || error?.name || 'unknown') }));
  });
  const gate = {
    child,
    done,
    readStdout: () => (fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, 'utf8') : ''),
    readStderr: () => (fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : ''),
    // Bounded is stopped by the wrapper's first act, so its deadline timer -- armed at
    // spawn -- cannot run; resuming it is the ONLY way the deadline reaches the gate, and the case
    // calls this only after failing.json exists. Whether the timer is already overdue or still in
    // the future, the SIGTERM therefore lands after the caller observed its precondition. A no-op
    // if bounded is already gone, so a failing case cannot throw ESRCH out of its own teardown.
    resumeSupervisor: () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      process.kill(child.pid, 'SIGCONT');
    },
    terminate: async () => {
      // bash 5.2.x defect (bash 5.2 trap.c save_parser_state does not reset `shell_eof_token`;
      // parse.y:6288 then reports "unexpected EOF while looking for matching `)'"): a trapped
      // signal whose action runs while the shell is parsing or expanding a `$( ... )` gets its
      // trap string parsed with the command substitution's `)` EOF token still set, so bash
      // reports the EOF error, DISCARDS the trap action and carries on -- the SIGTERM is silently
      // lost. Redeliver EXACTLY on a NEW occurrence of that diagnostic (capped), never for any
      // other reason: a second TERM after on_signal ran would kill the gate by the default
      // disposition (on_signal itself does `trap - EXIT INT TERM`), making this test flaky the
      // other way. A real supervisor (tools/bounded.js) escalates to SIGKILL, so the product
      // contract stays "exit 143 when the trap runs".
      child.kill('SIGTERM');
      const DROP_RE = /: trap: line \d+: unexpected EOF while looking for matching/g;
      const dropCount = () => (gate.readStderr().match(DROP_RE) || []).length;
      let answeredDrops = dropCount();
      let redeliveries = 0;
      await waitFor(() => {
        if (child.exitCode !== null || child.signalCode !== null) return true;
        const seen = dropCount();
        if (seen > answeredDrops && redeliveries < 5) {
          answeredDrops = seen;
          redeliveries += 1;
          child.kill('SIGTERM');
        }
        return false;
      }, { intervalMs: 100, label: 'gate exit after SIGTERM' });
      return done;
    },
  };
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      // `stopSupervisorFirst` is the only shape that stops the supervisor, so it is the only one
      // with a stopped bounded to rescue; every other caller keeps this teardown exactly as it was.
      if (stopSupervisorFirst) {
        // Never leave a STOPPED supervisor behind (a failing supervisor-deadline assertion before its own SIGCONT):
        // a stopped bounded neither runs its own group teardown nor is reached by the group SIGKILL
        // below, and SIGKILLing bounded alone would orphan the detached gate group it created. Resume
        // it first -- bounded's first resumed act is to publish the group pgid on its start line, and
        // a bounded stopped before that line was written has none yet -- so wait for the line (a hang
        // guard, not a verdict), then SIGKILL the whole group AND bounded.
        try { child.kill('SIGCONT'); } catch { /* expected: the child may already be gone */ }
        const pgid = await waitFor(() => {
          const match = /^\[bounded\] start .* pgid=(\d+)$/m.exec(gate.readStderr());
          return match ? Number(match[1]) : null;
        }, { intervalMs: 25, label: 'bounded start line before teardown' }).catch(() => null);
        if (pgid) {
          try { process.kill(-pgid, 'SIGKILL'); } catch { /* expected: ESRCH once the group has exited */ }
        }
      }
      child.kill('SIGKILL');
      await done;
    }
  });
  return gate;
}

// Collect-all verification: the
// generated peer script is the REAL command the gate runs as its ctm-lint phase. It connects to a
// loopback TCP listener THIS TEST owns, announces itself, and then blocks until the test writes the
// release word -- so "the first failure is visible while an independent peer is still running" is a
// causal ordering fact, never a sleep and never a time budget. The script lives under the fixture's
// temp root, outside its Git world, so no real repository state is involved. The transport is
// loopback TCP rather than a named Unix socket because the fixture's own temp root is deep enough
// that the socket path exceeded the platform's sun_path limit (123 bytes here -> `listen EINVAL`);
// the barrier contract is the held peer, not the filesystem name of the socket.
const BARRIER_RELEASE = 'RELEASE';
const BARRIER_PEER_SOURCE = `'use strict';
const net = require('node:net');
const port = Number(process.argv[2]);
const RELEASE = '${BARRIER_RELEASE}';
let seen = '';
const client = net.connect({ host: '127.0.0.1', port });
client.on('connect', () => client.write('held\\n'));
client.on('data', (chunk) => {
  seen += String(chunk);
  if (!seen.includes(RELEASE)) return;
  client.end();
  process.exit(1);
});
client.on('error', () => process.exit(1));
client.on('close', () => { if (!seen.includes(RELEASE)) process.exit(1); });
`;

// startCtmLintBarrier(t, world) -> { state, listening, scriptPath, port, release() }.
// `listening` must be awaited before the gate is spawned: the peer's very first act is to connect,
// and the port only exists once the listener has bound it.
function startCtmLintBarrier(t, world) {
  const scriptPath = path.join(world.outputRoot, 'ctm-lint-barrier-peer.js');
  const state = { connected: false, released: false, sockets: new Set() };
  fs.writeFileSync(scriptPath, BARRIER_PEER_SOURCE, { mode: 0o600 });
  const server = net.createServer((socket) => {
    state.connected = true;
    state.sockets.add(socket);
    // A peer that dies first, or a teardown that destroys the socket, must never surface as an
    // unhandled 'error' event in the test process.
    socket.on('error', () => state.sockets.delete(socket));
    socket.on('close', () => state.sockets.delete(socket));
    if (state.released) socket.end(`${BARRIER_RELEASE}\n`);
  });
  const listening = new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  // ONE bind, on the loopback interface, with the OS choosing the port: this test never probes,
  // closes or rebinds it, and the live listener owns that port until t.after.
  server.listen(0, '127.0.0.1');
  // Closure on the FAILURE path too: a held peer blocks on this socket, so destroying the server
  // (and every accepted socket) makes the peer exit instead of outliving its test. The success path
  // releases it above and joins the gate, whose group wait covers that same child.
  t.after(async () => {
    for (const socket of state.sockets) socket.destroy();
    state.sockets.clear();
    if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
  });
  return {
    state,
    listening,
    scriptPath,
    // Read after `listening`: the OS-assigned port of the one live listener.
    get port() {
      return server.address().port;
    },
    release: () => {
      state.released = true;
      for (const socket of state.sockets) socket.end(`${BARRIER_RELEASE}\n`);
      // Keep released peers owned until 'close': unread peer data can delay readable EOF, so
      // teardown must still be able to destroy them before awaiting the listener's closure.
    },
  };
}

function runRootFor(stateHome) {
  return path.join(stateHome, 'ctm-memda', 'gate-runs');
}

function runDirsUnder(stateHome) {
  const root = runRootFor(stateHome);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => RUN_ID_RE.test(name))
    .map((name) => path.join(root, name));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// null instead of a throw: every caller reports the gate's own transcript on a miss.
function waitOrNull(predicate, label) {
  return waitFor(predicate, { label }).catch(() => null);
}

// Exactly the line the gate is contracted to print, counted.
function failingLines(stdout) {
  return stdout.split('\n').filter((line) => /^\[test-gate\] failing: /.test(line));
}

function runLines(stdout) {
  return stdout.split('\n').filter((line) => /^\[test-gate\] run /.test(line));
}

function verdictLine(text) {
  const match = /^\[test-gate\] VERDICT: .*$/m.exec(text);
  return match ? match[0] : null;
}

// The record names the failing phase WHILE the sleeper is still running.
test('failing.json names the first terminal FAIL while the sleeper has no .rc yet', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, "PHASE_CMD_doc_lint='exit 1'\nPHASE_CMD_ctm_lint='sleep 30'\n");
  const stateHome = path.join(world.root, 'run-state');
  const gate = startGate(t, world, 'early-record', ['--fast', '--no-cache'], gateEnv(world, { stateHome, sessionId: 'early-record' }));

  const runDir = await waitOrNull(() => runDirsUnder(stateHome)[0] || null, 'gate run dir');
  assert.ok(runDir, `the gate must publish a run dir before its first phase:\n${gate.readStdout().slice(-2000)}`);
  const failingFile = path.join(runDir, 'failing.json');
  const appeared = await waitOrNull(() => fs.existsSync(failingFile), 'failing.json');
  assert.ok(appeared, `failing.json must appear while the gate keeps running:\n${gate.readStdout().slice(-2000)}`);

  const started = readJson(path.join(runDir, 'started.json'));
  const failing = readJson(failingFile);
  assert.equal(started.mode, 'fast');
  assert.equal(started.ownerSessionId, 'early-record');
  assert.equal(started.gateTmp.startsWith(world.tempRoot), true, 'the scratch dir is the gate private tmp');
  assert.equal(failing.phase, 'doc-lint');
  assert.equal(failing.rc, 1);
  assert.equal(failing.runId, started.runId);
  assert.match(failing.logPath, /doc-lint\.log$/);
  assert.match(failing.atMs ? String(failing.atMs) : '', /^\d+$/);

  // The sleeper is still running: no rc receipt for it, and the gate has not exited.
  assert.equal(fs.existsSync(path.join(started.gateTmp, 'ctm-lint.rc')), false, 'the sleeper must not have finished');
  assert.equal(gate.child.exitCode, null, 'the gate must still be running when the failure is visible');

  // The CLI publishes failing.json, then the shell echoes the line: wait for the
  // second half of the contract instead of sampling stdout inside that window.
  await waitOrNull(() => failingLines(gate.readStdout())[0] || null, 'early-failure line');
  const stdout = gate.readStdout();
  const lines = failingLines(stdout);
  assert.equal(lines.length, 1, `exactly one early-failure line:\n${stdout.slice(-2000)}`);
  assert.match(lines[0], /^\[test-gate\] failing: phase=doc-lint rc=1 at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(runLines(stdout).length, 1, 'exactly one run line');

  const closed = await gate.terminate();
  assert.equal(closed.status, 143, gate.readStderr().slice(-2000));
  world.cleanupSafe = true;
});

// The signal verdict names what already failed, and the run still completes.
test('SIGTERM prints the already-failed list, exits 143 and completes the record', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, "PHASE_CMD_doc_lint='exit 1'\nPHASE_CMD_ctm_lint='sleep 30'\n");
  const stateHome = path.join(world.root, 'run-state');
  const gate = startGate(t, world, 'sigterm-record', ['--fast', '--no-cache'], gateEnv(world, { stateHome, sessionId: 'sigterm-record' }));

  const runDir = await waitOrNull(() => runDirsUnder(stateHome)[0] || null, 'gate run dir');
  assert.ok(runDir, `the gate must publish a run dir before its first phase:\n${gate.readStdout().slice(-2000)}`);
  const appeared = await waitOrNull(() => fs.existsSync(path.join(runDir, 'failing.json')), 'failing.json');
  assert.ok(appeared, `failing.json must appear before the signal:\n${gate.readStdout().slice(-2000)}`);

  const closed = await gate.terminate();
  assert.equal(closed.signal, null, 'the trap exits, it does not die by the signal');
  assert.equal(closed.status, 143, gate.readStderr().slice(-2000));
  assert.match(gate.readStderr(), /^\[test-gate\] VERDICT: FAIL \(interrupted by SIGTERM; already failed: doc-lint\)$/m);

  const completed = readJson(path.join(runDir, 'completed.json'));
  assert.equal(completed.verdict, 'FAIL');
  assert.equal(completed.exitCode, 143);
  assert.deepEqual(completed.reasons, ['interrupted by SIGTERM', 'doc-lint']);
  assert.equal(completed.runId, readJson(path.join(runDir, 'started.json')).runId);
  world.cleanupSafe = true;
});

// (a) The PASS path records the run and writes no failure.
// One gate run per fixture world: the fixture's own counter bodies trip if a
// world runs the same phase twice ("native gate counter observed a repeated body").
test('a PASS run records itself and writes no failing.json', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const stateHome = path.join(world.root, 'run-state');

  const gate = startGate(t, world, 'pass-record', ['--fast', '--no-cache'], gateEnv(world, { stateHome, sessionId: 'pass-record' }));
  const closed = await gate.done;
  assert.equal(closed.status, 0, gate.readStdout().slice(-3000));
  const runDir = runDirsUnder(stateHome)[0];
  assert.ok(runDir, 'a PASS run is recorded too');
  assert.equal(fs.existsSync(path.join(runDir, 'failing.json')), false, 'no phase failed, so no failing.json');
  const completed = readJson(path.join(runDir, 'completed.json'));
  assert.equal(completed.verdict, 'PASS');
  assert.equal(completed.exitCode, 0);
  assert.deepEqual(completed.reasons, []);
  const runLine = runLines(gate.readStdout());
  assert.equal(runLine.length, 1, gate.readStdout().slice(-2000));
  assert.equal(JSON.parse(runLine[0].slice('[test-gate] run '.length)).runDir, runDir);
  assert.equal(verdictLine(gate.readStdout()), '[test-gate] VERDICT: PASS');

  world.cleanupSafe = true;
});

// (b) An unwritable run root changes neither the exit code nor the VERDICT
// line -- the record is advisory (tools/gate-run-record.js). XDG_STATE_HOME
// points at a regular file, so creating <it>/ctm-memda/gate-runs fails ENOTDIR.
test('an unwritable run root changes neither the exit code nor the VERDICT line', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const notADir = path.join(world.root, 'state-home-is-a-file');
  fs.writeFileSync(notADir, 'not a directory\n');

  const gate = startGate(t, world, 'unwritable-root', ['--fast', '--no-cache'], gateEnv(world, { stateHome: notADir, sessionId: 'unwritable-root' }));
  const closed = await gate.done;
  assert.equal(closed.status, 0, gate.readStdout().slice(-3000));
  assert.equal(verdictLine(gate.readStdout()), '[test-gate] VERDICT: PASS');
  assert.match(gate.readStderr(), /^\[test-gate\] run-record: [A-Z_]+$/m);
  assert.equal(runLines(gate.readStdout()).length, 0, 'no run dir, so no run line');
  assert.equal(runDirsUnder(notADir).length, 0);

  world.cleanupSafe = true;
});

// A fail-fast cut never rewrites the record.
test('--fail-fast kills the siblings without overwriting failing.json', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, [
    "PHASE_CMD_doc_lint='sleep 1; exit 1'",
    `PHASE_CMD_ctm_lint=${world.shQuote('sleep 60; : fail-fast-b')}`,
    `PHASE_CMD_memda_lint=${world.shQuote('sleep 60; : fail-fast-c')}`,
    '',
  ].join('\n'));
  const stateHome = path.join(world.root, 'run-state');
  const gate = startGate(t, world, 'fail-fast-cut', ['--fast', '--no-cache', '--fail-fast'], gateEnv(world, { stateHome, sessionId: 'fail-fast-cut' }));

  const closed = await gate.done;
  assert.equal(closed.status, 1, gate.readStdout().slice(-3000));
  const runDir = runDirsUnder(stateHome)[0];
  assert.ok(runDir, 'the cut run is recorded');
  const failing = readJson(path.join(runDir, 'failing.json'));
  assert.equal(failing.phase, 'doc-lint', 'the phase that tripped the cut, never a killed sibling');
  assert.equal(failing.rc, 1);

  const lines = failingLines(gate.readStdout());
  assert.equal(lines.length, 1, `exactly one early-failure line:\n${gate.readStdout().slice(-2000)}`);
  assert.match(lines[0], /^\[test-gate\] failing: phase=doc-lint rc=1 at=/);
  // The killed siblings and every later group are NOT-RUN, so nothing else may
  // claim a failure either.
  assert.match(gate.readStdout(), /^\[test-gate\] fail-fast: doc-lint FAILED; stopping 2 running phase\(s\)$/m, gate.readStdout().slice(-2000));
  assert.equal(readJson(path.join(runDir, 'completed.json')).verdict, 'FAIL');
  world.cleanupSafe = true;
});

// Collect-all by default: with
// NO flag the gate collects. Two independent ordinary (rc 1) G0 failures are both named, no later group
// is cancelled or recorded NOT-RUN, a real later `node --test` phase still runs to its own end, and
// the run still exits nonzero. `--fast` is NOT the landing invocation `.ctm.json` declares: this case
// pins the common flag-free collect-all DEFAULT ("two ordinary failures, later independent
// sentinel") run through the fixture's plan-less world, so no required-lint obligation is enforced at
// G0 and nothing here judges the `--commit`/obligation boundary (another case owns that; the repository
// policy itself is pinned by packages/ctm/tests-integration/landing-config.test.js and by the
// `landing-gate-fail-fast` source pin). The fail-fast case right above is its diagnostic counterpart: the same
// fixture shape, but with --fail-fast cutting the siblings.
//
// This case is sharpened with an explicit CAUSAL
// BARRIER: ctm-lint is a real child process this test holds open on its own loopback listener, so
// "the first failure wakes before the peer is released" is an ordering fact about a peer
// that is provably still running -- never a sleep, a poll-for-a-while or a time budget.
// The released peer finishes with its own terminal FAIL and every later group still runs.
// The end of the run carries the complete failure set -- both FAIL rows and ONE verdict
// naming both. It also requires joined children: the gate is joined at gate.done and the peer
// through the rc receipt its FAIL row is printed from (a phase that never exited could not have
// written one).
test('collect-all: two independent G0 FAILs are both named and a later Node group still runs', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // doc-lint fails at once; ctm-lint is the barrier peer and cannot finish until released.
  const barrier = startCtmLintBarrier(t, world);
  await barrier.listening;
  fs.appendFileSync(world.phasesFile, [
    "PHASE_CMD_doc_lint='exit 1'",
    `PHASE_CMD_ctm_lint=${world.shQuote(`node ${world.shQuote(barrier.scriptPath)} ${String(barrier.port)}`)}`,
    '',
  ].join('\n'));

  const stateHome = path.join(world.root, 'run-state');
  const gate = startGate(t, world, 'collect-all', ['--fast', '--no-cache'], gateEnv(world, { stateHome, sessionId: 'collect-all' }));

  // The peer is connected -- the barrier is standing BEFORE anything is asserted about it.
  await waitFor(() => barrier.state.connected, { label: 'ctm-lint barrier peer connection' });
  const runDir = await waitOrNull(() => runDirsUnder(stateHome)[0] || null, 'gate run dir');
  assert.ok(runDir, `the gate must publish a run dir before its first phase:\n${gate.readStdout().slice(-2000)}`);
  const failingPath = path.join(runDir, 'failing.json');
  // The record AND the line that mirrors it, while the peer is still held. Waiting on the line first
  // is what makes the read race-free: tools/test-gate.sh echoes it only after gate-run-record.js
  // reported written:true, so the record is complete by then.
  const firstFailure = await waitFor(() => {
    const named = failingLines(gate.readStdout()).some((line) => /phase=doc-lint rc=1 at=/.test(line));
    return named && fs.existsSync(failingPath) ? readJson(failingPath) : null;
  }, { label: 'failing.json naming doc-lint while the peer is held' });
  assert.equal(firstFailure.phase, 'doc-lint', 'the first terminal FAIL is the phase that failed first');
  assert.equal(firstFailure.rc, 1);
  // The peer is provably still running: no rc receipt, no gate exit.
  const started = readJson(path.join(runDir, 'started.json'));
  assert.equal(fs.existsSync(path.join(started.gateTmp, 'ctm-lint.rc')), false, 'the held peer must have no rc receipt yet');
  assert.equal(gate.child.exitCode, null, 'the gate must still be running while its peer is held');
  const firstRecordBytes = fs.readFileSync(failingPath);

  // Releasing the peer lets it finish on its own (rc 1) and lets every later group run.
  const releasedPeers = [...barrier.state.sockets];
  barrier.release();
  assert.ok(releasedPeers.every((socket) => socket.destroyed || barrier.state.sockets.has(socket)),
    'released peers remain owned until closed so teardown can join the listener');
  const closed = await gate.done;
  const stdout = gate.readStdout();
  assert.equal(closed.errorCode, undefined, `gate could not be spawned: ${closed.errorCode}`);
  assert.equal(closed.signal, null, 'the gate process must be joined (no signal)');
  assert.equal(closed.status, 1, `two G0 FAILs must still exit 1:\n${stdout.slice(-3000)}`);

  // Both independent failures keep their own FAIL row -- one is not a cut, the other is not
  // lost. The peer's row is also the join proof for it: the rc it prints is written only after the
  // phase process exited.
  for (const phase of ['doc-lint', 'ctm-lint']) {
    assert.match(
      stdout,
      new RegExp(`^\\[test-gate\\] FAIL {2}${phase} \\(exit 1, `, 'm'),
      `${phase} must keep its own FAIL row:\n${stdout.slice(-3000)}`,
    );
  }
  // Nothing was cut, and no member was recorded as an unavailable producer (the NOT-RUN row a
  // fail-fast cut writes for every later phase).
  assert.doesNotMatch(stdout, /fail-fast:/, `a flag-free run must never cut:\n${stdout.slice(-3000)}`);
  assert.doesNotMatch(stdout, /producer-result-missing/, `no phase may be recorded NOT-RUN:\n${stdout.slice(-3000)}`);
  // Unchanged by the release: the first terminal FAIL wrote the record once and no later
  // failure -- this run's own released peer included -- rewrote it.
  const lines = failingLines(stdout);
  assert.equal(lines.length, 1, `exactly one early-failure record:\n${stdout.slice(-2000)}`);
  assert.match(lines[0], /^\[test-gate\] failing: phase=doc-lint rc=1 at=/);
  assert.equal(fs.readFileSync(failingPath).equals(firstRecordBytes), true, 'the first failure record is never rewritten');
  assert.equal(readJson(failingPath).phase, 'doc-lint');

  // The complete failure set at the end -- one verdict line, naming BOTH collected failures.
  const verdicts = stdout.split('\n').filter((line) => /^\[test-gate\] VERDICT: /.test(line));
  assert.equal(verdicts.length, 1, `exactly one final verdict:\n${stdout.slice(-2000)}`);
  assert.match(verdicts[0], /^\[test-gate\] VERDICT: FAIL \(/);
  assert.match(verdicts[0], /doc-lint/);
  assert.match(verdicts[0], /ctm-lint/);

  // A later group ran for real after the release -- these counters are written by the
  // fixture's own `node --test` bodies, so a nonzero read is execution, not a claim. G1's
  // release-contracts and G2's ctm-unit are both downstream of G0.
  const counters = world.readCounters();
  assert.equal(counters.rootRelease, 1, `release-contracts (G1) must have run: ${JSON.stringify(counters)}`);
  assert.equal(counters.ctmUnit, 1, `ctm-unit (G2) must have run: ${JSON.stringify(counters)}`);

  world.cleanupSafe = true;
});

// The record must survive the SUPERVISOR, not just the signal. tools/bounded.js gives the
// group exactly 1 s between its deadline SIGTERM and its SIGKILL, so anything the signal trap has
// not already written is lost -- the gate then prints
// `VERDICT: FAIL (interrupted by SIGTERM; already failed: ctm-lint)` while its run dir holds no
// completed.json. The deadline is "small", but the ORDER is now enforced rather than left to the
// clock (see startGate's stopSupervisorFirst): the wrapper bounded spawns stops bounded before the
// gate starts, so bounded's deadline timer cannot run until THIS case resumes it -- and it resumes
// it only after failing.json exists. The reason list therefore always names the failing phase: the
// assertion below is an ordering verdict, never a load-dependent coin flip. The ctm-lint sleeper is
// far longer than any wait in this file, so the gate can never finish on its own before the deadline
// fires; the deadline kills it, so the sleeper's length costs no wall time.
test('a bounded deadline still leaves completed.json naming the signal and the failed phase', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, "PHASE_CMD_doc_lint='exit 1'\nPHASE_CMD_ctm_lint='sleep 600'\n");
  const stateHome = path.join(world.root, 'run-state');
  const deadlineMs = 15000;
  const gate = startGate(t, world, 'supervisor-deadline', ['--fast', '--no-cache'], gateEnv(world, { stateHome, sessionId: 'supervisor-deadline' }), { boundedDeadlineMs: deadlineMs, stopSupervisorFirst: true });

  const runDir = await waitOrNull(() => runDirsUnder(stateHome)[0] || null, 'gate run dir');
  assert.ok(runDir, `the gate must publish a run dir before its first phase:\n${gate.readStdout().slice(-2000)}`);
  const appeared = await waitOrNull(() => fs.existsSync(path.join(runDir, 'failing.json')), 'failing.json');
  assert.ok(appeared, `failing.json must appear before the bounded deadline fires:\n${gate.readStdout().slice(-2000)}`);

  // The precondition now HOLDS before the deadline can fire. bounded armed its deadline timer at
  // spawn (before the wrapper could stop it), and a stopped process runs no timer, so the deadline
  // cannot have fired while it was stopped. Resuming it is the only thing that can deliver the
  // SIGTERM, and this is the first resume -- so the signal always lands after failing.json exists.
  gate.resumeSupervisor();

  const closed = await gate.done;
  // The deadline path: 124 when the gate reached its own trap inside the grace, 137 when the
  // SIGKILL had to land. Both are this case's premise; the record is what is under test.
  assert.ok(closed.status === 124 || closed.status === 137, `bounded must exit on its deadline, got ${JSON.stringify(closed)}:\n${gate.readStderr().slice(-2000)}`);
  assert.match(gate.readStderr(), /^\[bounded\] end .* outcome=(deadline|killed) code=(124|137) /m, gate.readStderr().slice(-2000));

  const completedPath = path.join(runDir, 'completed.json');
  assert.equal(fs.existsSync(completedPath), true, `the killed run must still hold completed.json:\n${gate.readStdout().slice(-2000)}`);
  const completed = readJson(completedPath);
  assert.equal(completed.verdict, 'FAIL');
  assert.equal(completed.exitCode, 143);
  assert.equal(completed.runId, readJson(path.join(runDir, 'started.json')).runId);
  assert.equal(completed.reasons[0], 'interrupted by SIGTERM');
  assert.ok(completed.reasons.includes('doc-lint'), `the already-failed phase is named: ${JSON.stringify(completed.reasons)}`);
  // The record and the line an agent reads must agree.
  assert.match(gate.readStderr(), /^\[test-gate\] VERDICT: FAIL \(interrupted by SIGTERM; already failed: doc-lint\)$/m, gate.readStderr().slice(-2000));
  // Process closure before cleanup (the fixture's cleanupSafe contract). On the 124 path the gate
  // exits inside bounded's grace while its per-phase signal witnesses (tools/signal-witness.pl) are
  // still recording into the fixture's gate tmp, so bounded can return with members of its group
  // alive (a perl witness and a ps child), and removing the root under them failed with ENOTEMPTY.
  // Wait for the group to be empty.
  const pgid = Number((/^\[bounded\] start .* pgid=(\d+)$/m.exec(gate.readStderr()) || [])[1]);
  assert.ok(Number.isInteger(pgid) && pgid > 0, `bounded must print its pgid:\n${gate.readStderr().slice(-2000)}`);
  const groupGone = () => {
    try {
      process.kill(-pgid, 0);
      return false;
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
  };
  await waitFor(groupGone, { intervalMs: 50, label: `every process of the bounded gate group ${pgid} has exited` });
  world.cleanupSafe = true;
});

// ─── the gate honours phase quarantine entries ──────────────────────────────────────────────
//
// The landing responder (packages/ctm/lib/landing/auto-quarantine.js) writes phase entries into
// the ROOT ledger tests/quarantine.json under a fixed spelling; tools/phase-quarantine.js owns the
// runner side of that contract, called at the ONE seam where tools/test-gate.sh turns a phase's exit
// status into the run's verdict (run_phase_member). The fixture world carries no root ledger, so each
// case writes one and COMMITS it -- an untracked ledger would otherwise be an extra `status: 'A'`
// input in the gate's own worktree plan (tools/test-plan.js:214), which is not what these cases test.

// The root ledger relative to the fixture repo, plus the canonical six-field entry shape.
const ROOT_LEDGER_REL = 'tests/quarantine.json';

function phaseEntry(overrides = {}) {
  return {
    file: 'phase:ctm-lint',
    test: '(phase)',
    evidence: 'verify tip deadbeef, gate log ctm-lint',
    owner: 'land-verifier',
    created: '2026-11-20',
    expires: '2099-01-01',
    ...overrides,
  };
}

// Write the ROOT ledger and commit it, so the gate's worktree plan sees no new input.
function writeRootLedger(world, entries) {
  fs.writeFileSync(path.join(world.repoRoot, ROOT_LEDGER_REL), JSON.stringify({ entries }, null, 2));
  const env = gitEnvFor(world.repoRoot);
  for (const args of [['add', ROOT_LEDGER_REL], ['commit', '-qm', 'fixture root quarantine ledger']]) {
    const r = spawnSync('git', args, { cwd: world.repoRoot, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  }
}

const quarantineLines = (stdout) => stdout.split('\n').filter((line) => line.startsWith('[test-gate] QUARANTINED '));

// A lint phase that exits non-zero with an unexpired `(phase)` entry is QUARANTINED, its output
// is kept, it is never named `failing:`, and the gate exits 0 when nothing else failed.
test('phase quarantine: a lint phase with a whole-phase quarantine entry is QUARANTINED and the gate passes', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, "PHASE_CMD_ctm_lint='echo CTM-LINT-QUAR-OUTPUT; exit 1'\n");
  writeRootLedger(world, [phaseEntry()]);

  const result = await world.runGate('quarantine-quarantined', ['--fast', '--no-cache']);
  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.equal(result.status, 0, result.stdout.slice(-2000));
  assert.deepEqual(
    quarantineLines(result.stdout),
    ['[test-gate] QUARANTINED phase=ctm-lint exit=1 (verify tip deadbeef, gate log ctm-lint)'],
    result.stdout,
  );
  // The phase's own output stays visible, and the phase is never named as a failure.
  assert.match(result.stdout, /^CTM-LINT-QUAR-OUTPUT$/m, result.stdout);
  assert.doesNotMatch(result.stdout, /^\[test-gate\] failing: phase=ctm-lint/m, result.stdout);
  assert.doesNotMatch(result.stdout, /^\[test-gate\] FAIL {2}ctm-lint \(/m, result.stdout);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: PASS/m, result.stdout);
  world.cleanupSafe = true;
});

// No entry, an expired entry and a test-phase entry in ONE gate run: every phase still runs (no --fail-fast).
//   * doc-lint has no entry                      -> FAIL, named `failing: phase=doc-lint`;
//   * ctm-lint's entry is EXPIRED                -> not excused, the EXPIRED line is printed;
//   * ctm-unit is a TEST phase with a `(phase)` entry -> never honoured, the ignored line is printed.
test('phase quarantine: no entry FAILs, an expired entry FAILs, and a test phase entry is ignored', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, "PHASE_CMD_doc_lint='exit 1'\nPHASE_CMD_ctm_lint='exit 1'\nPHASE_CMD_ctm_unit='exit 1'\n");
  writeRootLedger(world, [
    phaseEntry({ file: 'phase:ctm-lint', test: '(phase)', evidence: 'lapsed entry', expires: '2020-01-01' }),
    phaseEntry({ file: 'phase:ctm-unit', test: '(phase)', evidence: 'mis-authored test-phase entry' }),
  ]);

  const result = await world.runGate('quarantine-refusals', ['--fast', '--no-cache']);
  assert.equal(result.status, 1, result.stdout.slice(-2000));
  assert.deepEqual(quarantineLines(result.stdout), [], `no phase may be quarantined here:\n${result.stdout}`);

  // No entry: doc-lint keeps today's FAIL and is named as the failing phase.
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}doc-lint \(exit 1, /m, result.stdout);
  // The gate prints ONE `failing: phase=` line, for whichever failing phase finished first (doc-lint and
  // ctm-lint run in parallel), so the line names one of the unexcused phases -- never an excused one.
  assert.ok(failingLines(result.stdout).some((l) => /^\[test-gate\] failing: phase=(doc-lint|ctm-lint|ctm-unit) rc=1 /.test(l)), result.stdout);

  // ctm-lint's expired entry does not excuse it, and the lapse is printed loudly.
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-lint \(exit 1, /m, result.stdout);
  assert.ok(result.stdout.includes('[quarantine] EXPIRED phase:ctm-lint :: (phase) (expired 2020-01-01)'), result.stdout);

  // The test phase keeps its FAIL, and the entry is reported as ignored.
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-unit \(exit 1, /m, result.stdout);
  assert.ok(result.stdout.includes('[test-gate] quarantine entry ignored for test phase ctm-unit'), result.stdout);
  world.cleanupSafe = true;
});

// ─── step form: a TEST phase's per-STEP quarantine entry ───────────────────────────────────────
//
// A test phase's exit status alone cannot name what failed (a `node --test` red and a lint red both
// exit 1), so tools/test-gate.sh's test-substrate command runs each lint step of its `&&` tail through a
// `run_step` helper that prints ONE `[test-gate] phase-step-failed: test-substrate=<step>` marker
// before the chain stops. The gate then passes `--cmd <step> --step` to tools/phase-quarantine.js ONLY
// when the phase log carries exactly one such marker, and a `{file:"phase:test-substrate",
// test:"<step>"}` entry may excuse the phase -- never a `(phase)` sentinel, and never when the marker
// is absent (a test-tier red).
//
// The runner is LIFTED from tools/test-gate.sh, not copied: these cases exercise the REAL marker
// spelling the gate's phase_log_step parses, so the producer and the reader can never drift apart.
function productionStepRunner() {
  const line = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8')
    .split('\n').find((text) => text.includes('build_node_phase_command test-substrate'));
  assert.ok(line, 'the test-substrate phase command line exists in tools/test-gate.sh');
  // The command is a double-quoted shell string, so its inner quotes/`$` are backslash-escaped;
  // un-escape them back to the command's own value before slicing the helper out of it.
  const cmd = line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'))
    .replace(/\\"/g, '"').replace(/\\\$/g, '$');
  const start = cmd.indexOf('run_step() {');
  const end = cmd.indexOf('}; ', start);
  assert.ok(start >= 0 && end > start, `the test-substrate command defines run_step:\n${cmd}`);
  return cmd.slice(start, end + 3);
}

// The fixture's own default test-substrate command, read back from the phases file so this case can
// never drift from it: the REAL wrapper, over two native counter files, carrying the gate's invocation
// transport (tools/test-gate.sh phase_cmd prepends `set -- <dir> <plan>; ` to a node phase's override and
// the wrapper reads it as "$1"/"$2"). Without that transport the wrapper writes no producer record and
// the gate's node-evidence group goes INCONCLUSIVE -- exactly what the overridden phase must avoid.
function defaultSubstrateCommand(world) {
  const text = fs.readFileSync(world.phasesFile, 'utf8');
  const key = `${world.phaseCommandVar('test-substrate')}=`;
  const open = text.indexOf(key) + key.length;
  assert.ok(text[open] === "'", 'the fixture writes a default test-substrate command');
  // Walk the single-quoted value the way POSIX sh does: an embedded `'` is the four bytes `'\''`.
  let out = '';
  for (let i = open + 1; i < text.length; i += 1) {
    if (text[i] !== "'") { out += text[i]; continue; }
    if (text.slice(i, i + 4) === "'\\''") { out += "'"; i += 3; continue; }
    return out;
  }
  throw new Error('the phases file has no closing quote for test-substrate');
}

// An always-failing file the `failing` variant splices into the wrapper's explicit `node --test` list,
// so the TIER itself fails and the `&&` chain never reaches a tail step (case b).
const FAILING_TIER_FILE = 'tests/r1-failing-tier.test.js';

// A test-substrate command whose `&&` tail fails at exactly STEP (or, with failing, whose node tier
// fails first, so the chain never reaches a step and NO marker is printed).
function substrateCommand(world, { step = null, failing = false } = {}) {
  let base = defaultSubstrateCommand(world);
  if (failing) base = base.split('-- node --test ').join(`-- node --test ${world.shQuote(FAILING_TIER_FILE)} `);
  const tail = step ? ` && run_step ${step} node -e 'process.exit(1)'` : '';
  return `${productionStepRunner()}\n${base}${tail}`;
}

function overrideSubstrate(world, command) {
  fs.appendFileSync(world.phasesFile, `${world.phaseCommandVar('test-substrate')}=${world.shQuote(command)}\n`);
}

// Write AND commit the always-failing tier file, so the gate's worktree plan sees no untracked input
// (the same rule writeRootLedger follows for the root ledger).
function writeFailingTierFile(world) {
  const target = path.join(world.repoRoot, FAILING_TIER_FILE);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "const test = require('node:test');\ntest('r1 failing tier', () => { throw new Error('r1 failing tier'); });\n");
  const env = gitEnvFor(world.repoRoot);
  for (const args of [['add', FAILING_TIER_FILE], ['commit', '-qm', 'fixture failing tier file']]) {
    const r = spawnSync('git', args, { cwd: world.repoRoot, env, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  }
}

const substrateStepEntry = () => phaseEntry({
  file: 'phase:test-substrate', test: 'test-inputs-lint', evidence: 'verify tip deadbeef, gate log test-substrate',
});

// (a) the phase failed ONLY at test-inputs-lint: its one marker names that step, the entry matches it,
// and the phase is excused -- the run passes with ONE step evidence line and no `failing: phase=`.
test('phase quarantine (step): a per-step entry excuses a test phase that failed only at that step', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  overrideSubstrate(world, substrateCommand(world, { step: 'test-inputs-lint' }));
  writeRootLedger(world, [substrateStepEntry()]);

  const result = await world.runGate('quarantine-step-honoured', ['--fast', '--no-cache']);
  assert.equal(result.status, 0, result.stdout.slice(-2000));
  assert.deepEqual(
    quarantineLines(result.stdout),
    ['[test-gate] QUARANTINED phase=test-substrate step=test-inputs-lint exit=1 (verify tip deadbeef, gate log test-substrate)'],
    result.stdout,
  );
  assert.doesNotMatch(result.stdout, /^\[test-gate\] failing: phase=test-substrate/m, result.stdout);
  assert.doesNotMatch(result.stdout, /^\[test-gate\] FAIL {2}test-substrate \(/m, result.stdout);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: PASS/m, result.stdout);
  world.cleanupSafe = true;
});

// (b) the SAME entry, but the phase failed in its test tier: no tail step ran, so no marker exists. A
// missing marker is never read as a step failure, so the entry excuses nothing and the run FAILs.
test('phase quarantine (step): a per-step entry does NOT excuse a test-tier failure (no marker)', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  writeFailingTierFile(world);
  overrideSubstrate(world, substrateCommand(world, { failing: true }));
  writeRootLedger(world, [substrateStepEntry()]);

  const result = await world.runGate('quarantine-step-test-tier', ['--fast', '--no-cache']);
  assert.equal(result.status, 1, result.stdout.slice(-2000));
  assert.deepEqual(quarantineLines(result.stdout), [], result.stdout);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}test-substrate \(exit 1, /m, result.stdout);
  assert.ok(failingLines(result.stdout).some((l) => l.startsWith('[test-gate] failing: phase=test-substrate rc=1 ')), result.stdout);
  world.cleanupSafe = true;
});

// (c) the phase failed at a DIFFERENT step (gate-width-lint): the one marker names that step, but the
// entry names test-inputs-lint, so nothing matches and the run still FAILs.
test('phase quarantine (step): a per-step entry does NOT excuse a different step', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  overrideSubstrate(world, substrateCommand(world, { step: 'gate-width-lint' }));
  writeRootLedger(world, [substrateStepEntry()]);

  const result = await world.runGate('quarantine-step-other', ['--fast', '--no-cache']);
  assert.equal(result.status, 1, result.stdout.slice(-2000));
  assert.deepEqual(quarantineLines(result.stdout), [], result.stdout);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}test-substrate \(exit 1, /m, result.stdout);
  assert.ok(failingLines(result.stdout).some((l) => l.startsWith('[test-gate] failing: phase=test-substrate rc=1 ')), result.stdout);
  world.cleanupSafe = true;
});

// Release mode refuses phase quarantine -- the entry is present, the phase still FAILs.
test('phase quarantine: release mode refuses a phase quarantine entry', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  fs.appendFileSync(world.phasesFile, "PHASE_CMD_ctm_lint='exit 1'\n");
  writeRootLedger(world, [phaseEntry()]);

  const result = await world.runGate('quarantine-release', ['--fast', '--no-cache'], { CTM_TEST_RELEASE_MODE: '1' });
  assert.equal(result.status, 1, result.stdout.slice(-2000));
  assert.deepEqual(quarantineLines(result.stdout), [], result.stdout);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-lint \(exit 1, /m, result.stdout);
  assert.ok(failingLines(result.stdout).some((l) => l.startsWith('[test-gate] failing: phase=ctm-lint rc=1 ')), result.stdout);
  world.cleanupSafe = true;
});

// ─── phase_log_step falls back to a coded failure line ────────────────────────────────────────
//
// tools/test-gate.sh#phase_log_step turns a phase log into the ONE step the gate hands to
// tools/phase-quarantine.js (`--cmd <step> --step`). Besides the `[test-gate] phase-step-failed:
// <phase>=<step>` marker it has always read, it now falls back to a single column-0 `[failure-code]
// <CODE>` line (printed by the export tool on a main-verify failure) --
// but ONLY when the code is unambiguous (exactly ONE distinct code) AND the log carries no TAP failure
// row (`not ok N`). The shell function is LIFTED from the gate, not copied, so producer and reader can
// never drift apart.
function liftedPhaseLogStep() {
  const text = fs.readFileSync(binScript('test-gate.sh', __dirname), 'utf8');
  const start = text.indexOf('\nphase_log_step() {');
  const end = text.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, 'tools/test-gate.sh defines phase_log_step');
  return text.slice(start + 1, end + 2);
}

// Run the lifted function over one synthetic log in a real bash and return its stdout (trimmed).
function phaseLogStep(logText, phase = 'export-layout') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-log-step-'));
  try {
    const logFile = path.join(dir, 'phase.log');
    fs.writeFileSync(logFile, logText);
    const res = spawnSync('bash', ['-c', `${liftedPhaseLogStep()}\nphase_log_step "$1" "$2"\n`, 'bash', phase, logFile], { encoding: 'utf8', env: sanitizedGitEnv() });
    return { status: res.status, out: (res.stdout || '').trim() };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('phase_log_step: one column-0 code line with no marker and no TAP row returns `code:<CODE>`', () => {
  const log = [
    '[test-gate] >>> export-layout',
    // This failing line's source plan is `packages/ctm/public/js/message-renderer.js`; only the
    // plan's trailing path is kept here so this file spells no repository layout literal
    // (layout-literal-lint flags a literal, and masks comments). The reader never parses this line.
    'export-layout: export: browser-v2 export proof: noncanonical source plan public/js/message-renderer.js',
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: 'code:OSS_BROWSER_SPLIT_PROOF' });
});

test('phase_log_step: the SAME code twice is still ONE distinct code -- `code:<CODE>` is returned', () => {
  // The producer relays what its child already printed (parity/gate/ev1-core-alone.js reprints the line
  // the child's stderr carried), so the same code legitimately appears twice. The reader de-duplicates
  // (`sort -u`), so the repetition is not ambiguity -- only two DIFFERENT codes are.
  const log = [
    '[test-gate] >>> export-layout',
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: 'code:OSS_BROWSER_SPLIT_PROOF' });
});

test('phase_log_step: TWO distinct code lines are ambiguous -- nothing is returned', () => {
  const log = [
    '[test-gate] >>> export-layout',
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[failure-code] OSS_PATH_RESOLUTION',
    '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: '' });
});

test('phase_log_step: a code line beside a TAP failure row -- nothing is returned', () => {
  const log = [
    '[test-gate] >>> export-layout',
    'not ok 1 - a real failing case',
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: '' });
});

test('phase_log_step: an INDENTED code line is not column 0 -- nothing is returned', () => {
  const log = [
    '[test-gate] >>> export-layout',
    'export-layout: export:   [failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: '' });
});

test('phase_log_step: the explicit `phase-step-failed` marker wins over a code', () => {
  const log = [
    '[test-gate] >>> export-layout',
    '[test-gate] phase-step-failed: export-layout=layout-literal-lint',
    '[failure-code] OSS_BROWSER_SPLIT_PROOF',
    '[test-gate] FAIL  export-layout (exit 1, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: 'layout-literal-lint' });
});

test('phase_log_step: no marker and no code line still returns nothing', () => {
  const log = [
    '[test-gate] >>> export-layout',
    'export-layout: npm ci: package manifest must declare engines.node as a minimum',
    '[test-gate] FAIL  export-layout (exit 78, 301s wall)',
  ].join('\n');
  assert.deepEqual(phaseLogStep(log), { status: 0, out: '' });
});
