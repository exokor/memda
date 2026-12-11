'use strict';

// dns-sd advertiser orphaned when CTM's process group is SIGKILLed: the REAL-process half of
// the fix — workers/pool-advertiser-supervisor.js. It lives in tests-integration/ because it spawns
// real `process.execPath` children, kills one with a real process-group signal and waits for the
// other to die: exactly the tier-placement signals (a child process, no port, no db).
//
// A fake long-lived daemon stands in for `dns-sd`; NOTHING here touches mDNS or the real dns-sd.
//
//   * case 1 — the bug: a fake "broker" spawns the supervisor detached (as the spawn broker does),
//     the supervisor spawns the fake daemon non-detached, and the fake broker is then SIGKILLed with
//     its WHOLE GROUP — the kill a spawn broker cannot survive. The supervisor's owner is gone, so
//     the supervisor must take the daemon down. A decoy child of this test (which the supervisor did
//     not spawn) must survive: the supervisor never kills what it did not spawn.
//   * case 2 — the normal stop: a signal to the supervisor (the native fallback path's `child.kill`)
//     is forwarded to the daemon.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { after, describe, it } = require('node:test');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');

const SUPERVISOR = path.join(__dirname, '..', 'workers', 'pool-advertiser-supervisor.js');

// Stands in for `dns-sd -R …`: it records its own pid where the test can read it and then lives until
// it is killed. `node -e <src> <pidFile>` puts the file at process.argv[1].
const FAKE_DAEMON = [
  "require('node:fs').writeFileSync(process.argv[1], String(process.pid));",
  'setInterval(() => {}, 1000);',
].join('\n');

// Stands in for the spawn broker: it spawns the supervisor DETACHED (its own process group, exactly
// `attachedGroupOptions` in the broker) and then stays alive until the test kills it.
function fakeBrokerSource(pidFile) {
  return [
    "const { spawn } = require('node:child_process');",
    `const pidFile = ${JSON.stringify(pidFile)};`,
    `const fake = ${JSON.stringify(FAKE_DAEMON)};`,
    `spawn(process.execPath, [${JSON.stringify(SUPERVISOR)}, process.execPath, '-e', fake, pidFile], { detached: true, stdio: 'ignore' }).unref();`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
}

const OPEN = [];

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

function killQuietly(pid, signal = 'SIGKILL') {
  try {
    process.kill(pid, signal);
  } catch {
    // expected: the process already exited — nothing left to reap.
  }
}

function killGroupQuietly(pid, signal = 'SIGKILL') {
  try {
    process.kill(-pid, signal);
  } catch {
    // expected: the group is already empty — nothing left to reap.
  }
}

function tempPidFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-advertiser-orphan-'));
  return path.join(dir, 'daemon.pid');
}

async function readPid(pidFile) {
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', {
    // A hang guard, never a load verdict: the daemon writes its pid in milliseconds.
    timeoutMs: hangGuardMsFor(__filename),
    intervalMs: 25,
    label: `the supervised fake daemon wrote its pid to ${pidFile}`,
  });
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `the fake daemon reported a pid, got ${pid}`);
  return pid;
}

after(() => {
  for (const entry of OPEN.splice(0)) {
    killGroupQuietly(entry.pid);
    killQuietly(entry.pid);
  }
});

describe('pool-advertiser-supervisor', () => {
  it('reaps the daemon after its owner is SIGKILLed with its whole process group', async () => {
    const pidFile = tempPidFile();
    // A decoy this test owns: the supervisor did not spawn it and must never touch it.
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    OPEN.push({ pid: decoy.pid });
    const broker = spawn(process.execPath, ['-e', fakeBrokerSource(pidFile)], { detached: true, stdio: 'ignore' });
    OPEN.push({ pid: broker.pid });
    broker.unref();

    const daemonPid = await readPid(pidFile);
    OPEN.push({ pid: daemonPid });
    assert.equal(isAlive(daemonPid), true, 'the supervised daemon is alive while its owner is alive');

    // The kill the bug is about: the WHOLE group of the owner goes away by SIGKILL, so the owner
    // runs no cleanup at all. The supervisor (its own group) survives it.
    killGroupQuietly(broker.pid);

    await waitFor(() => !isAlive(daemonPid), {
      timeoutMs: hangGuardMsFor(__filename),
      intervalMs: 50,
      label: `the supervised daemon ${daemonPid} is reaped once its owner is gone`,
    });
    assert.equal(isAlive(daemonPid), false, 'no supervised daemon outlives its owner');
    assert.equal(isAlive(decoy.pid), true, 'the supervisor kills only the child it spawned itself');
  });

  it('forwards a stop signal to the daemon (the native fallback path: child.kill reaches only the supervisor)', async () => {
    const pidFile = tempPidFile();
    const supervisor = spawn(process.execPath, [SUPERVISOR, process.execPath, '-e', FAKE_DAEMON, pidFile], { stdio: 'ignore' });
    OPEN.push({ pid: supervisor.pid });

    const daemonPid = await readPid(pidFile);
    OPEN.push({ pid: daemonPid });

    supervisor.kill('SIGTERM');

    await waitFor(() => !isAlive(daemonPid), {
      timeoutMs: hangGuardMsFor(__filename),
      intervalMs: 25,
      label: `the daemon ${daemonPid} dies when the supervisor is signalled`,
    });
    assert.equal(isAlive(daemonPid), false);
    await waitFor(() => supervisor.exitCode !== null || supervisor.signalCode !== null, {
      timeoutMs: hangGuardMsFor(__filename),
      intervalMs: 25,
      label: 'the supervisor exits once its daemon is gone',
    });
  });

  it('exits non-zero and starts nothing when it is given no command', async () => {
    const supervisor = spawn(process.execPath, [SUPERVISOR], { stdio: 'ignore' });
    const exit = await new Promise((resolve) => supervisor.once('exit', (code) => resolve(code)));
    assert.equal(exit, 2);
  });
});
