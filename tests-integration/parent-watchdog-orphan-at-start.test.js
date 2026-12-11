'use strict';

// Design: the nightly Linux-host portability contract and the meta test.
// A child whose parent died before the child loaded its watchdog starts with `ppid` already
// pointing at the reaper: launchd (pid 1) on macOS, the nearest subreaper (`systemd --user`) on
// Linux. `ppid === 1` caught only the first. The watchdog now also reads the spawner pid every
// armed process exports (CTM_TEST_SPAWNER_PID) and exits when that spawner is already gone.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { waitFor } = require('../tools/wait-for');
const { orphanedAtStart, SPAWNER_PID_ENV } = require('../tools/lib-test-parent-watchdog');

const WATCHDOG = path.join(__dirname, '..', 'tools', 'lib-test-parent-watchdog.js');
const esrch = () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };

test('orphanedAtStart: a gone spawner that is not the parent means orphaned before load', () => {
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 2177, kill: esrch }), true);
});

test('orphanedAtStart: a live spawner (an intermediate /bin/sh between them) never fires', () => {
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 5151, kill: () => true }), false);
});

test('orphanedAtStart: no spawner, the spawner as parent, pid 1, or EPERM never fire', () => {
  assert.equal(orphanedAtStart({ env: {}, ppid: 2177, kill: esrch }), false);
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: 'x' }, ppid: 2177, kill: esrch }), false);
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 4242, kill: esrch }), false);
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '1' }, ppid: 2177, kill: esrch }), false);
  const eperm = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 2177, kill: eperm, readFileSync: () => { throw new Error('no /proc'); } }), false, 'EPERM means alive');
});

test('orphanedAtStart: an exited spawner its parent has not reaped (a zombie) counts as gone', () => {
  const stat = (state) => () => `4242 (node) ${state} 1 4242 4242 0 -1`;
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 2177, kill: () => true, readFileSync: stat('Z') }), true);
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 2177, kill: () => true, readFileSync: stat('S') }), false);
  const odd = () => '4242 (a) Z b) S 1 4242';
  assert.equal(orphanedAtStart({ env: { [SPAWNER_PID_ENV]: '4242' }, ppid: 2177, kill: () => true, readFileSync: odd }), false, 'comm is parsed up to its LAST ")"');
});

// Meta (abuse): 50 spawners each start a watched child and die at once, before any child has
// loaded the watchdog -- the exact orphan-at-start race, fifty times concurrently. Every child
// must exit by itself; a survivor is the bug this design fixes.
test('meta: 50 concurrent orphan-at-start children all exit, zero survivors', async (t) => {
  const spawnerScript = `
    const { spawn } = require('node:child_process');
    process.env.${SPAWNER_PID_ENV} = String(process.pid);
    const child = spawn(process.execPath, ['-e', 'require(${JSON.stringify(WATCHDOG)}).installParentDeathWatchdog({ label: "leaf", skipTty: false }); setInterval(() => {}, 1000)'],
      { stdio: 'ignore', env: { ...process.env, CTM_TEST_PARENT_WATCHDOG_MS: '200' } });
    process.stdout.write(String(child.pid) + '\\n');
    process.exit(0);
  `;
  const leaves = await Promise.all(Array.from({ length: 50 }, () => new Promise((resolve, reject) => {
    const spawner = spawn(process.execPath, ['-e', spawnerScript], { stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    spawner.stdout.on('data', (d) => { buf += d; });
    spawner.on('error', reject);
    spawner.on('close', () => { const pid = Number(buf.trim()); if (pid > 0) resolve(pid); else reject(new Error(`no leaf pid: ${buf}`)); });
  })));
  const alive = (pid) => {
    if (process.platform === 'linux') {
      try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ')[2] !== 'Z'; } catch { return false; }
    }
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  t.after(() => { for (const pid of leaves) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already exited */ } } });
  await waitFor(() => leaves.every((pid) => !alive(pid)), { label: 'all 50 orphaned-at-start leaves exit' });
  assert.deepEqual(leaves.filter(alive), []);
});
