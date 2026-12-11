'use strict';

// B2 (dns-sd advertiser orphaned when CTM's process group is SIGKILLed): the parent-death
// supervisor for the long-lived mDNS advertiser (lib/pool-discovery.js `startAdvertising`).
//
// WHY. lib/process-launch.js ships launches to workers/spawn-broker-process.js, which spawns each
// child DETACHED -- its own process group (`attachedGroupOptions`, @memda/shared/platform/process-tree.js)
// -- and SIGKILLs every live child group from its own `disconnect` handler. That covers a CTM that
// exits or is SIGKILLed ALONE, because the broker is `fork`ed and sees the channel close. It does
// NOT cover a SIGKILL of CTM's WHOLE process group: the broker dies on the same signal before its
// handler runs, and the DETACHED advertiser survives, re-parented to launchd, advertising a
// `_ctm-join._tcp` service for a CTM that is gone.
//
// WHAT. The advertiser is launched as `node pool-advertiser-supervisor.js <daemon> ...` instead of
// `<daemon> ...`. THIS process is what the broker detaches; the real daemon is started as its own
// NON-detached child, i.e. inside this process's group, so `killTree(-pgid)` still reaches both.
// The watch below notices the owner's death -- including a SIGKILL that runs no cleanup -- and takes
// the daemon down with it.
//
// NOT stdin EOF: the broker always spawns with `stdio:['pipe','pipe','pipe']` and ENDS the child's
// stdin as soon as it spawns (workers/spawn-broker-process.js `child.stdin.end(...)`), so an EOF
// watch would fire instantly on every brokered advertiser. The owner's pid is the only reliable
// signal, and it is the one used.
//
// Node built-ins only. It kills ONLY the child it spawned itself, never a pid read from elsewhere.

const { spawn } = require('node:child_process');

// How often the owner is re-checked. `process.ppid` is a cheap getter; the daemon dies within one
// tick of the owner being seen to be gone.
const OWNER_POLL_MS = 250;

function main(argv) {
  const cmd = argv[0];
  if (!cmd) {
    process.stderr.write('[pool-advertiser-supervisor] no command given\n');
    process.exit(2);
  }
  const owner = process.ppid;
  // The owner was already gone before we started (we were re-parented at spawn): never advertise for
  // a CTM that no longer exists, and never start a daemon that would immediately be an orphan.
  if (owner <= 1) process.exit(0);
  let child = null;
  let timer = null;
  let stopping = false;

  function killChild() {
    if (child && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        child.kill('SIGKILL');
      } catch {
        // expected: the daemon already exited -- there is nothing left to stop.
      }
    }
  }

  function stop(code) {
    if (stopping) return;
    stopping = true;
    if (timer) clearInterval(timer);
    killChild();
    process.exit(code);
  }

  try {
    child = spawn(cmd, argv.slice(1), { stdio: ['ignore', 'inherit', 'inherit'], detached: false });
  } catch (error) {
    process.stderr.write(`[pool-advertiser-supervisor] could not start ${cmd}: ${(error && error.message) || error}\n`);
    process.exit(1);
    return;
  }

  child.on('error', (error) => {
    process.stderr.write(`[pool-advertiser-supervisor] ${cmd} failed: ${(error && error.message) || error}\n`);
    stop(1);
  });
  // The daemon went away on its own: mirror it (a signal is a failure) and leave nothing behind.
  child.on('exit', (code, signal) => {
    if (stopping) return;
    stopping = true;
    if (timer) clearInterval(timer);
    process.exit(signal ? 1 : (Number.isInteger(code) ? code : 0));
  });

  // Forward the launcher's own stop signal to the daemon (on the native fallback path `child.kill()`
  // reaches only this process). On the brokered path the group signal already reached the daemon.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => stop(0));
  process.on('exit', killChild);

  // The owner watch. We are spawned detached, so whoever spawned us (the spawn broker, or CTM on the
  // native path) is the only owner; when it dies -- even by a SIGKILL that runs no handler -- we are
  // re-parented and `process.ppid` changes (a direct child of a dead parent reports 1, launchd).
  timer = setInterval(() => {
    if (process.ppid !== owner) stop(0);
  }, OWNER_POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

main(process.argv.slice(2));
