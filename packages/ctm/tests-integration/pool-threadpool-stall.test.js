'use strict';

// Spawns the
// REAL session-host-pool-process.js with tests/helpers/hang-threadpool.js preloaded
// (fs.access/fs.write/fs.promises.readFile patched to never settle -- see that file),
// and proves:
//   A state:'stalled' host-threadpool frame arrives within 10s of boot, using
//          the stock defaults (5s probe / 3s deadline) -- no override
//          plumbing needed to hit the bound.
//   The pool process is never killed/respawned/migrated because of the stall --
//          same pid, still alive, still connected, well past the stall.
//
// The whole-system reading is SUPERSEDED for the SUPERVISOR only.
// The host process itself stays
// exactly as report-only as the assertions below say -- what changed is that the
// supervisor now acts on the frame: server.js feeds it to the readiness ledger, which returns
// one evacuate verdict per stall episode and hands the host off to a successor. That path is
// the subject of tests-integration/pool-threadpool-evacuation.test.js, against a
// real stalled pool, not this file's raw host contract.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { fork } = require('node:child_process');

const { resolveRealNode } = require('../lib/real-node');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

const HANG_HELPER = path.join(__dirname, '..', 'tests', 'helpers', 'hang-threadpool.js');

function tmpDataDir(prefix) {
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

function waitForMessage(child, predicate, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for a matching message`));
    }, timeoutMs);
    function onMessage(msg) {
      if (!predicate(msg)) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(msg);
    }
    child.on('message', onMessage);
  });
}

test('a wedged threadpool produces a stalled host-threadpool frame within 10s and the pool is never killed/respawned', async (t) => {
  const dataDir = tmpDataDir('ctm-threadpool-stall-test-');
  const child = fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    execArgv: ['--require', HANG_HELPER],
    env: {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host-pool',
      CTM_DATA_DIR: dataDir,
      // No control socket needed for this test -- host-threadpool frames are
      // broadcast over IPC (process.send) unconditionally, same as every other
      // frame this worker sends (see its send() function).
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let exited = false;
  child.on('exit', () => { exited = true; });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready', 5000);
  const readyPid = child.pid;

  // waitForMessage's own timeoutMs IS the acceptance bound -- if the stalled
  // frame had not arrived within it, the awaited promise below would reject and fail
  // this test, so there is no need for (and no wall-clock-delta assertion computing)
  // a separate elapsed-time check.
  const AC_0B_BOUND_MS = 10_000;
  const stalledFrame = await waitForMessage(
    child,
    (msg) => msg?.type === 'host-threadpool' && msg.state === 'stalled',
    AC_0B_BOUND_MS,
  );

  assert.equal(stalledFrame.pid, readyPid);
  assert.equal(typeof stalledFrame.pendingRequests, 'number');
  assert.equal(typeof stalledFrame.oldestPendingMs, 'number');
  assert.equal(typeof stalledFrame.requestsPerMin, 'number');
  assert.ok(stalledFrame.byType && typeof stalledFrame.byType === 'object');

  // Give it a few more seconds -- the pool must still be exactly the same
  // process, alive and connected, never killed/respawned/migrated because it is
  // stalled. Report-only, by construction: grep the diff for any kill/respawn/
  // terminate reachable from the 'stalled' path if this ever regresses. Named
  // constant (not a bare literal) so the intent -- "outlive the stall, don't time
  // anything" -- is explicit rather than a magic number.
  const AC_0C_SURVIVAL_WINDOW_MS = 3_000;
  await new Promise((resolve) => setTimeout(resolve, AC_0C_SURVIVAL_WINDOW_MS));
  assert.equal(exited, false, 'the pool process must not have exited');
  assert.equal(child.pid, readyPid, 'the pool process pid must be unchanged');
  assert.equal(child.connected, true, 'the pool process must still be IPC-connected (not killed/respawned)');
});
