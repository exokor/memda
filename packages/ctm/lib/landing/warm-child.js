'use strict';
// The RUNNER side of the warm sweep — one pass, one CHILD process.
//
// WHY. `warm.sweepOnce` plans every selected file of every predicted tree synchronously
// (`plan -> cacheGraphFor -> loadOrBuildGraph`, an acorn parse and a body hash per file) and, while it
// never delays the queue sweep, un-awaited synchronous work still holds the event loop. In the runner
// that froze the lease heartbeat for 30+ minutes and ended in a V8 heap OOM. Here the same work runs
// on the CHILD's loop, and the runner only reads its stdout.
//
// MEMORY BOUND — the point of the shape: ONE child per sweep pass means the test-impact graph cache
// (the object that OOMed) is built and dropped inside that pass's process. The runner keeps none of it,
// and a pass can never inherit the previous pass's cache.
//
// The child is `bin/land-warm-sweep.js`; the runner reads only its stdout lines and its exit code —
// the job records are written by the child through `queue` (`writeWarm`), exactly as before.
//
// `sweepInChild(ctx, workdir, config, deps)` is deliberately the SAME signature `warm.sweep` has, so
// `lib/landing/queue-holds.js` (`sweepDeps.warm?.(ctx, workdir, config, sweepDeps)`) needs no change:
// `bin/land.js` hands this function in as `sweepDeps.warm`. A non-zero exit, a spawn error or an
// unreadable child script is ONE progress line (REPORT) — never a throw into the runner.
//
// `abortWarmChild()` / `warmChildSettled()` are the second half of `bin/land.js`'s "no exit leaves a
// live warm child" invariant (its drain loop's `finally`, and a hand-off), because the abort must reach
// a process the runner does not own.

const path = require('path');
const { spawn } = require('child_process');
const { killTree, attachedGroupOptions } = require('@memda/shared/platform/process-tree.js');

const git = require('./git');
const train = require('./train');
const warm = require('./warm');

// The one-pass child entry, spawned by `process.execPath` (never through a shell).
const CHILD_SCRIPT = path.join(__dirname, '..', '..', 'bin', 'land-warm-sweep.js');

// Single flight, the `warm.sweep` model (`warm.js`): a call that arrives while a child runs records
// "run again" with its own (newest) arguments; when the child exits, EXACTLY ONE more child runs for
// the latest call. Two children never overlap.
let current = null;
let pendingArgs = null;
let settled = Promise.resolve();

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

// Signal the child's whole process GROUP (`detached: true` made it the group leader), falling back to
// the child itself when the group is already gone — the same two steps as `train.js#killGroup`.
// The two steps are the platform seam's (POSIX group then pid; win32 `taskkill /T /F`).
function signalGroup(child, signal, platform = process.platform) {
  const pid = Number(child && child.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  killTree(pid, { signal, platform });
  return true;
}

// One `deps.progress` line per COMPLETE line of the child's stdout — the only channel the pass reports
// on — and nothing else: the partial tail is the only thing held, so a chatty pass can never grow the
// runner's heap, and stderr is discarded rather than piped (an unread pipe would block the child, and a
// forwarded trace would turn "one line per unsuccessful pass" into two).
function lineReader(stream, emit) {
  if (!stream) return;
  let tail = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const lines = `${tail}${chunk}`.split('\n');
    tail = lines.pop();
    for (const line of lines) if (line.trim()) emit(line);
  });
  stream.on('end', () => {
    if (tail.trim()) emit(tail);
    tail = '';
  });
}

// One child, resolved when it is GONE (never rejected). The `config` the caller handed in is not sent:
// the child re-loads it from the worktree, because a config function cannot cross a process boundary.
function spawnOnce(ctx, workdir, deps) {
  const progress = typeof deps.progress === 'function' ? deps.progress : () => {};
  const script = deps.childScript || CHILD_SCRIPT;
  const payload = JSON.stringify({ root: ctx.root, cwd: ctx.cwd, workdir });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [script, payload], {
        env: git.childEnv(),
        ...attachedGroupOptions({ platform: deps.platform }),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (error) {
      /* REPORT: the warm pass is advisory — a sweep that cannot start writes nothing, and the next
         landing's pass retries with the queue state of that moment */
      progress(`warm child: cannot start (${messageOf(error)})`);
      resolve();
      return;
    }
    const record = { child, killTimer: null, platform: deps.platform };
    current = record;
    lineReader(child.stdout, progress);
    let spawnError = null;
    child.on('error', (error) => { spawnError = error; });
    child.on('close', (status, signal) => {
      if (record.killTimer) clearTimeout(record.killTimer);
      if (current === record) current = null;
      // ONE line per unsuccessful pass. An abort is not one of them: it asks the child for a clean
      // `exit 0`, so a line here means the child crashed, was killed at the grace bound, or could not
      // be started at all.
      if (spawnError) progress(`warm child: cannot start (${messageOf(spawnError)})`);
      else if (status !== 0) progress(`warm child: exited ${status === null ? `(${signal})` : status}`);
      resolve();
    });
  });
}

// The `sweepDeps.warm` contract. `LAND_WARM=0` writes nothing and starts nothing.
function sweepInChild(ctx, workdir, config, deps = {}) {
  if (!warm.enabled(deps.env || process.env)) return Promise.resolve(0);
  if (current) {
    pendingArgs = [ctx, workdir, deps];
    return Promise.resolve(0);
  }
  const run = async (args) => {
    let next = args;
    while (next) {
      pendingArgs = null;
      await spawnOnce(...next);
      next = pendingArgs;
    }
    return 0;
  };
  settled = run([ctx, workdir, deps]).finally(() => { current = null; pendingArgs = null; });
  return settled;
}

// The runner's abort: the child's whole group gets SIGTERM, then SIGKILL after the SAME grace a gate
// gets (`train.js#GATE_KILL_GRACE_MS` — reused, never re-invented). The child's own SIGTERM handler
// aborts the warm run and the warm lint it started, so this one signal covers both.
function abortWarmChild() {
  // An abort ends the PASS, not just this child: a call coalesced while it ran must not start a fresh
  // child the moment this one exits (the drain loop awaits `warmChildSettled()` on its way out).
  pendingArgs = null;
  const record = current;
  if (!record) return;
  signalGroup(record.child, 'SIGTERM', record.platform);
  record.killTimer = setTimeout(() => signalGroup(record.child, 'SIGKILL', record.platform), train.GATE_KILL_GRACE_MS);
}

// Resolves when no child of this module is left running (the current pass's coalesced follow-up
// included). `bin/land.js` awaits it before the runner leaves.
function warmChildSettled() {
  return settled;
}

module.exports = {
  CHILD_SCRIPT,
  sweepInChild,
  abortWarmChild,
  warmChildSettled,
};
