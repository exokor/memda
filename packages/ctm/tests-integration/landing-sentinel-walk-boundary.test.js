'use strict';
// The sentinel gate's runner-pid walk
// must stop at the test process that OWNS the world.
//
// `tests-integration/fixtures/landing/gate-sentinel.sh` records "the runner" by walking up to 10
// ancestors from $PPID and appending the first one whose `ps -o command=` contains `land.js`.
// `tests/land-gate.test.js` drives `batchRunner.runTrain` IN-PROCESS, so no `land.js` belongs to its
// world: when that file runs under a REAL landing runner (the landing gate spawns `tools/test-gate.sh`
// from `node .../bin/land.js run`), the walk climbed out of the world, recorded the real runner's
// pid, and `tests/helpers/landing-world.js` cleanup() then waited for that process to die -- while it
// was waiting on this very gate. All 9 tests passed, the after() hook never returned, and the
// launcher killed the file at its post-test stall: the "(3/0)" EXIT-HANG.
//
// The fix is file-based, like every other sentinel input: the fixture writes `<sentinelDir>/stop-pid`
// (the test process that owns the world) and the walk breaks on it BEFORE testing the command, so
// only a `land.js` BELOW the test process -- a runner the world itself spawned -- can be recorded.
// These cases pin both directions of that boundary with small shim scripts; nothing here drives the
// product, so no `bin` path of this repository is spelled (layout-literal-lint).

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { createWorldRegistry } = require('../tests/helpers/landing-world');

const owned = createWorldRegistry();
const { mkTmp, readSentinel, gateCount, SENTINEL } = owned;

// Every child in this file is a trivial shim; the sentinel itself is the unit under test.
const SENTINEL_INPUTS = {
  LAND_JOB: 'job-1',
  LAND_TRAIN: 'train-1',
  LAND_BASE: '00000000',
  LAND_TIP: '11111111',
};

// A tiny `land.js`: it records its own pid, then spawns either an intermediate shim (a process
// BETWEEN it and the sentinel, so the sentinel's stop-pid sits BELOW the land.js ancestor) or the
// sentinel directly (the CLI-runner shape: `land.js` is the sentinel's own parent).
const LAND_JS = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const { spawnSync } = require('node:child_process');",
  "fs.writeFileSync(process.env.SELF_PID_FILE, `${process.pid}\\n`);",
  "const viaIntermediate = Boolean(process.env.INTERMEDIATE);",
  "const result = spawnSync(viaIntermediate ? process.execPath : '/bin/sh',",
  "  [viaIntermediate ? process.env.INTERMEDIATE : process.env.SENTINEL], { stdio: 'ignore' });",
  "process.exit(result.status === null ? 1 : result.status);",
  '',
].join('\n');

// The sentinel's direct parent in the chain. When the case asks for it (INTERMEDIATE_STOP_PID_FILE)
// it writes ITS OWN pid as the world's stop-pid -- the world owner is the process closest to the gate
// -- and it always records the command line of its own parent, the positive control proving that an
// ancestor ABOVE stop-pid really is a `land.js` process.
const INTERMEDIATE_JS = [
  "'use strict';",
  "const fs = require('node:fs');",
  "const { spawnSync } = require('node:child_process');",
  "if (process.env.INTERMEDIATE_STOP_PID_FILE) fs.writeFileSync(process.env.INTERMEDIATE_STOP_PID_FILE, `${process.pid}\\n`);",
  "const ps = spawnSync('ps', ['-o', 'command=', '-p', String(process.ppid)], { encoding: 'utf8' });",
  "fs.writeFileSync(process.env.ANCESTOR_FILE, ps.stdout || '');",
  "const result = spawnSync('/bin/sh', [process.env.SENTINEL], { stdio: 'ignore' });",
  "process.exit(result.status === null ? 1 : result.status);",
  '',
].join('\n');

// One scratch root: the shim scripts, and one `<case>/sentinel` world per case.
const root = mkTmp('landing-sentinel-walk-');
const landScript = path.join(root, 'land.js');
fs.writeFileSync(landScript, LAND_JS);
const intermediateScript = path.join(root, 'intermediate.js');
fs.writeFileSync(intermediateScript, INTERMEDIATE_JS);

function caseDir(name) {
  const dir = path.join(root, name);
  const sentinelDir = path.join(dir, 'sentinel');
  fs.mkdirSync(sentinelDir, { recursive: true });
  return { dir, sentinelDir, world: { sentinelDir } };
}

// Runs the shim `land.js` under one case world. `intermediate` adds the shim between land.js and the
// sentinel; `intermediateOwnsWorld` lets that shim write its own pid as the world's stop-pid (the
// the same shape -- otherwise the case has already written the test process's pid there).
function runLandShim({ dir, sentinelDir }, { intermediate, intermediateOwnsWorld } = {}) {
  return spawnSync(process.execPath, [landScript], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      ...SENTINEL_INPUTS,
      SENTINEL,
      LAND_SENTINEL_DIR: sentinelDir,
      SELF_PID_FILE: path.join(dir, 'land-pid'),
      ...(intermediate ? { INTERMEDIATE: intermediateScript, ANCESTOR_FILE: path.join(dir, 'ancestor-cmd') } : {}),
      ...(intermediateOwnsWorld ? { INTERMEDIATE_STOP_PID_FILE: path.join(sentinelDir, 'stop-pid') } : {}),
    },
  });
}

function writeStopPid(sentinelDir, value) {
  fs.writeFileSync(path.join(sentinelDir, 'stop-pid'), `${value}\n`);
}

function landPidOf(dir) {
  return Number(fs.readFileSync(path.join(dir, 'land-pid'), 'utf8').trim());
}

function recordedRunnerPids(world) {
  return readSentinel(world, 'runner-pids.txt').split('\n').filter(Boolean);
}

describe('the sentinel runner-pid walk stops at the world', () => {
  after(() => owned.cleanup());

  test('a land.js ancestor above stop-pid is never recorded', () => {
    const ac = caseDir('above-stop');
    // No stop-pid is pre-written: the intermediate shim -- the sentinel's direct parent -- writes its
    // own pid there, exactly the shape of a test process that owns the world it spawned.
    const result = runLandShim(ac, { intermediate: true, intermediateOwnsWorld: true });
    assert.strictEqual(result.status, 0, `the shim chain must exit 0: ${result.stderr}`);

    // The sentinel really ran the walk ...
    assert.ok(gateCount(ac.world) >= 1, 'the sentinel gate must have run');
    assert.ok(readSentinel(ac.world, 'gate-pids.txt').trim(), 'the sentinel kept its own pid');

    // ... and recorded nothing: the first pid it met was the world's stop-pid.
    assert.deepStrictEqual(
      recordedRunnerPids(ac.world), [],
      'the walk crossed the world owner and recorded a runner from outside it',
    );

    // Positive control: an ancestor ABOVE stop-pid really is a `land.js` process, so the empty result
    // above is the stop rule at work and not an absent ancestor.
    const ancestorCommand = fs.readFileSync(path.join(ac.dir, 'ancestor-cmd'), 'utf8');
    assert.match(ancestorCommand, /land\.js/, `the control ancestor must be a land.js process, got ${JSON.stringify(ancestorCommand)}`);
    assert.notStrictEqual(landPidOf(ac.dir), process.pid, 'the control ancestor is a different process than this test');
  });

  test('control: the same chain DOES record that ancestor when nothing stops the walk', () => {
    const ac = caseDir('control');
    // stop-pid is THIS test process -- above the shim land.js -- so the walk would pass it only after
    // recording land.js. This is the pre-fix behaviour the world owner's stop-pid must prevent.
    writeStopPid(ac.sentinelDir, process.pid);
    const result = runLandShim(ac, { intermediate: true });
    assert.strictEqual(result.status, 0, `the shim chain must exit 0: ${result.stderr}`);

    assert.deepStrictEqual(
      recordedRunnerPids(ac.world), [String(landPidOf(ac.dir))],
      'the walk must reach the land.js ancestor in this exact harness',
    );
  });

  test('a land.js the world itself spawned is still recorded (the CLI-runner shape)', () => {
    const ac = caseDir('direct');
    writeStopPid(ac.sentinelDir, process.pid);
    const result = runLandShim(ac);
    assert.strictEqual(result.status, 0, `the shim chain must exit 0: ${result.stderr}`);

    assert.deepStrictEqual(
      recordedRunnerPids(ac.world), [String(landPidOf(ac.dir))],
      'a land.js between stop-pid and the gate must still be recorded',
    );
  });
});
