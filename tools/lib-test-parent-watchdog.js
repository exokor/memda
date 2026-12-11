'use strict';

// Shared parent-death watchdog for
// both projects' top-level test RUNNER processes
// (packages/ctm/bin/run-test-suite.js, packages/agent/tests/run-hermetic.js).
//
// tests/env-guard.js already installs an analogous watchdog, but only inside
// individual test-FILE children (it rides NODE_OPTIONS --require into every
// spawned test process) -- it protects a test file from spinning as an orphan
// when its parent (the RUNNER) dies. The RUNNER itself had no equivalent
// protection: if whatever spawned the runner (an agent's tool-call wrapper, a CI
// step, a shell that got SIGKILLed) died, the runner -- and everything it goes on
// to spawn -- could outlive it and spin at 100% CPU indefinitely.
//
// Skips arming when stdin is a TTY: an interactive `node bin/run-test-suite.js`
// invocation from a real terminal has a real shell as its parent and is a normal,
// long-lived dev workflow this watchdog must never interrupt -- it exists for
// unattended/tool-spawned runs, where a dead parent really does mean "nobody is
// coming back for this process".
//
// intervalMsEnvVar defaults to the SAME seam env-guard.js already uses
// (CTM_TEST_PARENT_WATCHDOG_MS) -- one override value governs the whole process
// hierarchy (runner + every child it spawns) consistently, rather than each layer
// inventing its own knob.
//
// unref (default true, matching env-guard.js's own leaf-process watchdog): an
// unref'd timer never by itself keeps the event loop alive, which is exactly right
// for a process with NOTHING else scheduled. It is WRONG for a RUNNER: libuv's
// poll phase computes its wait timeout from REF'd handles only, so while the
// runner is doing async child-process I/O (spawn + pipe reads, the runner's
// normal steady state), an unref'd interval can go many multiples of its nominal
// period without firing at all -- measured empirically: zero ticks of a 300ms
// unref'd interval over a 2s run that was otherwise busy piping a child's output,
// versus reliable ~300ms ticks once ref'd. A caller installing this on a RUNNER
// (as opposed to an idle leaf watching a lone test file) MUST pass
// `unref: false` and take responsibility for calling `process.exit()` explicitly
// at its own normal-completion path -- otherwise a ref'd timer that never gets
// cleared prevents the process from ever exiting via the event loop draining
// naturally.
//
// onParentGone:
// an OPTIONAL callback for a caller that must react to a dead parent without exiting.
// `process.exit(75)` is right for a runner (nothing else to clean up) but wrong for
// tools/bounded.js, which owns a child process GROUP and has to run its signal escalation
// before it may end. When given, the timer is cleared and `onParentGone({ initialPpid, ppid })`
// is called once INSTEAD of writing the message and exiting; with no callback the behaviour
// is byte-identical to before (both existing callers keep it).
//
// Orphaned at START: a parent that dies
// before this child even loads leaves `initialPpid` already pointing at the reaper, so "ppid
// changed" never fires. macOS hid this -- the reaper is launchd (pid 1), caught by `ppid === 1`
// -- but a Linux orphan goes to the nearest subreaper (`systemd --user`), never pid 1: the
// parent-death tests left their grandchild running for minutes.
// Every armed process therefore names itself in CTM_TEST_SPAWNER_PID before it spawns
// anything; a child whose recorded spawner is already gone, and is not its parent, was
// orphaned before it could watch. A non-guarded intermediate (a /bin/sh) keeps the variable
// of the guarded process above it, which is alive, so it never false-fires.
// An exited spawner its own parent has not reaped yet is a zombie, and kill(pid, 0) succeeds on
// a zombie: under load (50 concurrent spawners, the meta test) that window outlived the
// child's load, so a zombie counts as gone (Linux /proc state Z), and the check repeats on every
// tick so a spawner reaped later is still caught.
const SPAWNER_PID_ENV = 'CTM_TEST_SPAWNER_PID';

function isZombie(pid, readFileSync) {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').startsWith('Z'); } catch { /* expected: no /proc (macOS) or the pid is gone -- kill() decides */ return false; }
}

function orphanedAtStart({ env = process.env, ppid = process.ppid, kill = process.kill, readFileSync = require('node:fs').readFileSync } = {}) {
  const spawner = Number(env[SPAWNER_PID_ENV]);
  if (!Number.isSafeInteger(spawner) || spawner <= 1 || spawner === ppid) return false;
  try {
    kill(spawner, 0);
  } catch (error) {
    return Boolean(error && error.code === 'ESRCH');
  }
  return isZombie(spawner, readFileSync);
}

function exitOrphan(label, initialPpid, ppid) {
  try {
    process.stderr.write(
      `[${label}] parent ${initialPpid} is gone (ppid now ${ppid}); exiting so this runner cannot spin as an orphan\n`,
    );
  } catch { /* expected: stderr may already be a closed pipe -- exit still happens below */ }
  process.exit(75);
}

function installParentDeathWatchdog({ intervalMsEnvVar = 'CTM_TEST_PARENT_WATCHDOG_MS', label = 'test-runner', unref = true, skipTty = true, onParentGone } = {}) {
  if (skipTty && process.stdin && process.stdin.isTTY) return null;

  const initialPpid = process.ppid;
  const spawnerEnv = { [SPAWNER_PID_ENV]: process.env[SPAWNER_PID_ENV] };
  const parentGone = (from, to) => {
    if (typeof onParentGone === 'function') onParentGone({ initialPpid: from, ppid: to });
    else exitOrphan(label, from, to);
  };
  if (orphanedAtStart({ env: spawnerEnv, ppid: initialPpid })) {
    parentGone(Number(spawnerEnv[SPAWNER_PID_ENV]), initialPpid);
    return null;
  }
  process.env[SPAWNER_PID_ENV] = String(process.pid);
  const intervalMs = Math.max(50, Number(process.env[intervalMsEnvVar]) || 2000);
  const timer = setInterval(() => {
    const ppid = process.ppid;
    if (ppid === 1 || ppid !== initialPpid || orphanedAtStart({ env: spawnerEnv, ppid })) {
      clearInterval(timer);
      parentGone(initialPpid, ppid);
    }
  }, intervalMs);
  if (unref && typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { installParentDeathWatchdog, orphanedAtStart, SPAWNER_PID_ENV };
