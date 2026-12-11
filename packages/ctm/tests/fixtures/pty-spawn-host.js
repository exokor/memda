'use strict';

// Fixture. A real host that
// spawns real node-pty sessions and then announces the PTY pids on stdout with a SYNCHRONOUS write,
// so the parent still receives them when the host dies in the same turn.
//
//   self-kill  -- the negative control: spawn COUNT /bin/cat PTYs, announce them, then
//                 SIGKILL this process in the SAME turn. The masters close while the helpers are
//                 still pre-exec, which parks them in XNU's carrier wait as ppid-1 `spawn-helper`
//                 processes. The test observes them and kills exactly those pids.
//   alive      -- the positive control: the same spawns, then keep the event loop alive so
//                 sigkillSessionHost() has a live host to stop/kill.
//   exec-child -- one PTY whose command has already exec'd (a node script that ignores SIGHUP), so
//                 the "exec'd children are not signalled" rule is observable.

const fs = require('node:fs');
const nodePty = require('node-pty');

const COUNT = 10;
const PTY_OPTIONS = { name: 'xterm-256color', cols: 20, rows: 5, cwd: '/tmp', env: process.env };
// Ignores SIGHUP and never exits on its own: the child survives its master closing whichever way
// the kernel reports the hang-up, so "still alive" is a real assertion about who signalled it.
const SIGHUP_IGNORING_SCRIPT = "process.on('SIGHUP', () => {}); process.stdout.write('EXECED\\n'); setInterval(() => {}, 1000);";

function announce(pids) {
  fs.writeSync(1, `${JSON.stringify({ type: 'spawned', pid: process.pid, pids })}\n`);
}

function spawnCats() {
  const pids = [];
  for (let i = 0; i < COUNT; i += 1) {
    pids.push(nodePty.spawn('/bin/cat', [], PTY_OPTIONS).pid);
  }
  return pids;
}

const mode = process.argv[2];
if (mode === 'self-kill') {
  announce(spawnCats());
  // Same turn, deliberately: this is the leak the negative control must reproduce.
  process.kill(process.pid, 'SIGKILL');
} else if (mode === 'alive') {
  announce(spawnCats());
  setInterval(() => {}, 1000);
} else if (mode === 'exec-child') {
  announce([nodePty.spawn(process.execPath, ['-e', SIGHUP_IGNORING_SCRIPT], PTY_OPTIONS).pid]);
  setInterval(() => {}, 1000);
} else {
  process.stderr.write(`pty-spawn-host: unknown mode ${JSON.stringify(mode)} (want self-kill|alive|exec-child)\n`);
  process.exit(2);
}
