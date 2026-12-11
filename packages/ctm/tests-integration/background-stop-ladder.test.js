'use strict';

// A real process: the operator stop's TERM → grace → KILL ladder against a REAL detached
// process group, read through the real `ps` and signalled with the real `process.kill`. The seam
// tests of the same module are tests/background-stop.test.js; this file exists because spawning and
// signalling a process group places it in the integration tier.

const assert = require('node:assert/strict');
const test = require('node:test');
const { spawn } = require('node:child_process');

const { waitFor } = require('../../../tools/wait-for');

const { stopBackgroundTask, defaultReadRows } = require('../lib/background-stop');

// The one real-process test: its own detached group, TERM ignored by the shell AND by the `sleep`
// it inherits SIG_IGN from, so only the ladder's SIGKILL can end it.
const victim = { pid: 0, settled: false };

test.after(() => {
  // Cleanup only for the failure path: a passing run has already proven the group is gone.
  if (victim.pid && !victim.settled) {
    try {
      process.kill(-victim.pid, 'SIGKILL');
    } catch {
      /* expected: cleanup must never mask the assertion failure that left the group behind */
    }
  }
});

test('a real TERM-ignoring group takes the full ladder and leaves no survivors', async () => {
  const child = spawn('/bin/sh', ['-c', "trap '' TERM; eval 'sleep 30'"], { detached: true, stdio: 'ignore' });
  child.unref();
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 1, 'the victim group leader has a pid');
  victim.pid = child.pid;

  await waitFor(async () => {
    const rows = await defaultReadRows();
    return rows.some((entry) => entry.pid === victim.pid && entry.pgid === victim.pid);
  }, { label: 'the spawned /bin/sh leads its own group in the process table' });

  const result = await stopBackgroundTask({
    readRows: defaultReadRows,
    agentPid: process.pid,
    label: 'sleep 30',
    graceMs: 300,
  });
  assert.equal(result.target.pid, victim.pid, 'the resolved target is the group we spawned');
  assert.equal(result.target.pgid, victim.pid);
  assert.deepEqual(result.signalled, ['SIGTERM', 'SIGKILL'], 'the shell ignores TERM, so the ladder escalates');
  assert.deepEqual(result.survivors, []);
  assert.equal(result.absent, false);

  await waitFor(async () => {
    const rows = await defaultReadRows();
    return !rows.some((entry) => entry.pgid === victim.pid);
  }, { label: 'the stopped group left the process table' });
  victim.settled = true;
});
