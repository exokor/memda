'use strict';

// Design: the box relay's early-verdict wake contract. A box run used to be invisible locally
// until its own EXIT= landed; these two cases pin the early relay and completed.json on
// every exit path.
//
// Integration tier on purpose: each case waits out a REAL 15 s client poll step of
// tools/box-gate.sh (`sleep 15`, the detached-run poll) by design -- the first case stops a run
// MID-FLIGHT after one poll step (spawn + BOX_GATE_TEST_SSH_NO_WAIT) and the second walks
// five exit paths in one blocking run each. Together they are ~30 s on an idle host,
// which is what pushed the unit-tier file tests/box-gate.test.js past its 60 s per-file
// ceiling on a loaded host (EXIT-HANG with every record so far passing; AGENTS.md's tier table
// gives this file 300 s). Nothing here changed from
// the unit-tier cases: same assertions, same seams, same fake world.
//
// The world itself -- the fake ssh, the stub "gate" hook, the box-gate env builder and
// the run-dir readers -- is tests/helpers/box-gate-world.js, shared with
// tests/box-gate.test.js, which keeps every other box-gate case. The three seams these
// two cases use are FAKE-side only (tools/box-gate.sh neither knows nor branches on them;
// they are implemented in that shared fixture):
//   BOX_GATE_TEST_SSH_NO_WAIT=1        the fake ssh returns as soon as the remote command
//                                      is dispatched instead of waiting for its background
//                                      jobs, so the first case can observe the box MID-RUN.
//   BOX_GATE_TEST_EARLY_FAIL_PHASE/RC  the stub hook prints the remote gate's
//                                      `[test-gate] failing: phase=<p> rc=<n> at=…` line
//                                      and holds BOX_GATE_TEST_EARLY_HOLD seconds -- the
//                                      exact window the first case asserts on.
//   BOX_GATE_TEST_SSH_FAIL_TRANSFER=1  the fake ssh refuses the bundle transfer, so
//                                      box-gate's `die` AFTER it started the run record
//                                      (the second case's last exit path) is reachable.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { waitFor } = require('../tools/wait-for.js');
const {
  BOX_GATE, COMMIT_ENV, boxGateEnv, boxRunDirs, git, localRunDirs, makeWorld, readJson,
  runBoxGate, setupBox, stage, stageMessage, yieldToReporter,
} = require('../tests/helpers/box-gate-world.js');

// Disk-leak fix: the child -- and the box-side run it detaches through the fake ssh --
// writes its `box-gate.*` scratch under the WORLD root, so makeWorld's t.after removes it with
// everything else. Before this, the child inherited the test process's host TMPDIR, and
// SIGKILLs its whole process group on purpose, which skips tools/box-gate.sh's own EXIT trap (the
// trap is what removes that dir). Measured: one `box-gate.*` dir left in the host TMPDIR per file
// run. `setupBox` needs no override: `box-gate.sh setup` allocates no run temp dir.
function worldTmpDir(world) {
  const dir = path.join(world.root, 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The remote gate's FIRST `[test-gate] failing:` line reaches a local
// failing.json within one poll step, while EXIT= is still absent from the remote log.
// The child is observed MID-RUN (spawn + BOX_GATE_TEST_SSH_NO_WAIT), because the
// blocking fake ssh hides the whole run inside the start ssh.
test('the remote failing: line is relayed locally before the remote EXIT= lands', async (t) => {
  const world = makeWorld(t);
  setupBox(world);
  git(world.laptop, ['checkout', '-q', '-b', 'work']);
  stage(world, 'relay.txt', 'relay\n');
  const message = stageMessage(world, 'Relay run\n');

  // Its own process group: this case stops the run MID-FLIGHT, and the run is more than the
  // client -- the fake ssh's `nohup … &` remote run (git commit -> hook -> `sleep 20`) and the
  // client's `sleep 15` poll step stay in that group (non-interactive bash has no job control).
  // Killing only the client orphaned them for ~20 s past this file; under a loaded landing gate
  // that held the file open after its last record (EXIT-HANG).
  const child = spawn('bash', [BOX_GATE, 'commit', '--host', 'box-test', '-F', message], {
    detached: true,
    cwd: world.laptop,
    env: boxGateEnv(world, {
      ...COMMIT_ENV,
      TMPDIR: worldTmpDir(world),
      BOX_GATE_TEST_SSH_NO_WAIT: '1',
      BOX_GATE_TEST_EARLY_FAIL_PHASE: 'x',
      BOX_GATE_TEST_EARLY_FAIL_RC: '1',
      // Longer than one 15 s poll step, so the relay is observed while the remote hook
      // is still holding the run open (no EXIT= yet) -- and short enough that the
      // client's next poll finishes the run normally.
      BOX_GATE_TEST_EARLY_HOLD: '20',
    }),
  });
  const groupGone = () => {
    try {
      process.kill(-child.pid, 0);
      return false;
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
  };
  const killGroup = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error; /* expected: ESRCH -- the whole group already exited */
    }
  };
  t.after(killGroup); // a failed assertion below must not leave the run behind either
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });

  // The shared waitFor's default deadline is the file's hang guard; it rejects (naming
  // the label) if the relay never lands.
  const localRunDir = await waitFor(
    () => localRunDirs(world).find((dir) => fs.existsSync(path.join(dir, 'failing.json'))),
    { intervalMs: 250, label: `a local failing.json relayed from the box\n${stdout}` },
  );

  // The claim the first case makes: this happened BEFORE the remote gate exited.
  const boxDirs = boxRunDirs(world);
  assert.equal(boxDirs.length, 1, `expected one remote run dir, got: ${boxDirs.join(', ')}`);
  const remoteLog = fs.readFileSync(path.join(boxDirs[0], 'run.log'), 'utf8');
  assert.doesNotMatch(remoteLog, /^EXIT=/m, `EXIT= was already in the remote run.log:\n${remoteLog}`);

  const failing = readJson(path.join(localRunDir, 'failing.json'));
  assert.equal(failing.phase, 'x');
  assert.equal(failing.rc, 1);
  assert.equal(failing.logPath, `box-test:${boxDirs[0]}/run.log`, 'the woken agent must be told which log to read');

  // Stop here on purpose: this case is about the MID-RUN state, and it already proved
  // it. Waiting for the client's next 15 s poll would only re-test the exit path
  // covered there, at the cost of a third of the unit-tier file's 60 s budget.
  const exited = once(child, 'exit');
  killGroup();
  await exited;
  await waitFor(groupGone, { intervalMs: 50, label: 'every process of the stopped box-gate run is gone' });
  child.stdout.destroy();
  child.stderr.destroy();
  assert.ok(stdout.includes('box-gate: run '), `the client never got started:\n${stdout}`);
});

// Every client exit path writes completed.json exactly once, with the verdict
// that matches what box-gate returned to its caller.
test('every client exit path leaves a local completed.json with the right verdict', async (t) => {
  const cases = [
    { label: 'EXIT=0 (committed)', exit: 0, verdict: 'PASS', reasons: [] },
    { label: 'EXIT=1 (box gate FAILed)', exit: 1, verdict: 'FAIL', reasons: [], failMarker: true },
    { label: 'EXIT=3 (laptop moved)', exit: 3, verdict: 'INCONCLUSIVE', reasons: [], mutateLaptop: true },
    { label: 'timeout (exit 2)', exit: 2, verdict: 'INCONCLUSIVE', reasons: ['box-timeout'], forceTimeout: true },
    // `die` AFTER the record was started: the transport dies before the box ever runs
    // (all 3 transfer attempts refused), so the record must still be closed out.
    { label: 'die after start (transfer refused)', exit: 2, verdict: 'FAIL', reasons: [], failTransfer: true },
  ];

  for (const c of cases) {
    await yieldToReporter();
    const world = makeWorld(t);
    setupBox(world);
    git(world.laptop, ['checkout', '-q', '-b', 'work']);
    stage(world, 'case.txt', `${c.label}\n`);
    const message = stageMessage(world, `${c.label}\n`);
    const env = { ...COMMIT_ENV, TMPDIR: worldTmpDir(world) };
    if (c.failMarker) {
      const marker = path.join(world.boxHome, 'gate-fails');
      fs.writeFileSync(marker, 'fail\n');
      env.BOX_GATE_TEST_FAIL_MARKER = marker;
    }
    if (c.mutateLaptop) env.BOX_GATE_TEST_MUTATE_LAPTOP = world.laptop;
    if (c.forceTimeout) env.BOX_GATE_TEST_FORCE_TIMEOUT = '1';
    if (c.failTransfer) env.BOX_GATE_TEST_SSH_FAIL_TRANSFER = '1';

    const r = runBoxGate(world, ['commit', '--host', 'box-test', '-F', message], env);
    assert.equal(r.status, c.exit, `${c.label}: exited ${r.status}\n${r.stdout}\n${r.stderr}`);

    const dirs = localRunDirs(world);
    assert.equal(dirs.length, 1, `${c.label}: expected exactly one run record, got ${dirs.join(', ')}`);
    const completed = readJson(path.join(dirs[0], 'completed.json'));
    assert.equal(completed.verdict, c.verdict, `${c.label}: verdict`);
    assert.equal(completed.exitCode, c.exit, `${c.label}: exitCode`);
    assert.deepEqual(completed.reasons, c.reasons, `${c.label}: reasons`);
  }
});
