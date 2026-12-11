'use strict';

// The Windows service entry. The per-user Task Scheduler action runs
// `<node.exe> <root>\bin\memda-supervise.js
// --label <label>`; THIS process is the supervisor: it reads the launch record at every spawn, runs
// the CTM server under it, respawns the server on exit (immediately on exit code 42, after
// RESTART_DELAY_MS on any other exit), and serves `status`, `restart` and `stop` on the record's
// control endpoint (mutual handshake).
//
// POSIX is unchanged: start.sh's bash loop still owns a POSIX box and nothing here is reached there.
// Node core only, plus two platform seam modules (local-endpoint.js, process-tree.js), so no POSIX
// primitive is spelled here — attachedGroupOptions/requestShutdown/killTree are the seam's, and the
// home directory comes from fs-path.js rather than a HOME read.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn: spawnChild } = require('node:child_process');

const { homeDir } = require('../packages/shared/platform/fs-path.js');
const {
  attachedGroupOptions,
  killTree: killTreeSeam,
  requestShutdown: requestShutdownSeam,
} = require('../packages/shared/platform/process-tree.js');
const {
  createFrameDecoder,
  encodeFrame,
  listenEndpoint,
  serverHandshake,
  HANDOFF_DEADLINE_MS,
} = require('../packages/shared/platform/local-endpoint.js');

// Exit code 42 means "respawn me now" (start.sh's own contract); any other exit waits the same
// 1,000 ms start.sh waits. `stop` gives the server STOP_GRACE_MS to flush before it is force-killed.
const RESPAWN_NOW_CODE = 42;
const RESTART_DELAY_MS = 1000;
const STOP_GRACE_MS = HANDOFF_DEADLINE_MS;

// <home>\.memda\service\<label>\launch.json — the installer writes it, the supervisor reads it at
// every spawn. The home directory comes from the seam (fs-path.js), never a HOME/POSIX read here.
function launchPathFor(label, options = {}) {
  const home = options.home || homeDir();
  return path.join(home, '.memda', 'service', label, 'launch.json');
}

function defaultReadLaunch(label) {
  return JSON.parse(fs.readFileSync(launchPathFor(label), 'utf8'));
}

function defaultSpawn(file, args, options) {
  return spawnChild(file, args, options);
}

function defaultOpenLog(logPath) {
  return fs.openSync(logPath, 'a');
}

function defaultCloseLog(fd) {
  fs.closeSync(fd);
}

// The control endpoint is the launch record's `endpoint` (a win32 named pipe), served with
// the mutual handshake, exactly as a session host serves its own endpoint
// (workers/secure-control-listener.js). Every accepted connection answers the challenge first; only
// an authenticated peer's control frames reach `onFrame`.
async function defaultListen(endpoint, onFrame) {
  const server = net.createServer();
  server.on('connection', (conn) => {
    const open = () => {
      const decoder = createFrameDecoder({
        onFrame: (frame) => onFrame(frame, (reply) => conn.write(encodeFrame(reply))),
        onError: () => conn.destroy(),
      });
      conn.on('data', (chunk) => decoder.push(chunk));
      conn.on('error', () => { /* expected: the control peer may go away first */ });
    };
    if (endpoint && endpoint.kind === 'pipe') {
      serverHandshake(conn, endpoint.secretHex).then(open, () => {
        // expected: the seam already destroyed an unauthenticated or stalled peer
      });
      return;
    }
    open();
  });
  server.on('error', () => { /* expected: teardown races when the endpoint closes */ });
  await listenEndpoint(server, endpoint);
  return { close: () => new Promise((resolve) => server.close(resolve)) };
}

// The supervisor, injected end to end so every branch is reachable from a Linux unit test with no
// real child process and no real clock. Production callers pass nothing (or just `label`).
function createSupervisor(deps = {}) {
  const label = deps.label;
  const readLaunch = deps.readLaunch || defaultReadLaunch;
  const spawn = deps.spawn || defaultSpawn;
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const listen = deps.listen || defaultListen;
  const killTree = deps.killTree || killTreeSeam;
  const requestShutdown = deps.requestShutdown || requestShutdownSeam;
  const openLog = deps.openLog || defaultOpenLog;
  const closeLog = deps.closeLog || defaultCloseLog;
  const now = deps.now || Date.now;
  const platform = deps.platform || process.platform;
  const exit = deps.exit || ((code) => process.exit(code));

  const state = {
    child: null,
    childExited: true,
    serverPid: null,
    startedAt: null,
    restarts: 0,
    lastExitCode: null,
    stopping: false,
    logFd: null,
    timer: null,
    listener: null,
  };

  function status() {
    return {
      serverPid: state.serverPid,
      startedAt: state.startedAt,
      restarts: state.restarts,
      lastExitCode: state.lastExitCode,
    };
  }

  function clearRestartTimer() {
    if (state.timer) {
      clearTimer(state.timer);
      state.timer = null;
    }
  }

  function closeLogFd() {
    if (state.logFd === null) return;
    try {
      closeLog(state.logFd);
    } catch {
      // expected: the log descriptor is already closed
    }
    state.logFd = null;
  }

  function onServerExit(code) {
    state.childExited = true;
    state.lastExitCode = code;
    state.serverPid = null;
    if (state.stopping) return; // the loop is being torn down: no respawn
    if (code === RESPAWN_NOW_CODE) {
      state.restarts += 1;
      spawnServer();
      return;
    }
    state.timer = setTimer(() => {
      state.timer = null;
      state.restarts += 1;
      spawnServer();
    }, RESTART_DELAY_MS);
  }

  function spawnServer(launch = readLaunch(label)) {
    // Re-read the launch record at EVERY spawn, so an installer edit (a new endpoint, cwd or
    // log) takes effect on the next restart without re-registering the scheduled task.
    state.launch = launch;
    closeLogFd();
    state.logFd = openLog(launch.log);
    const child = spawn(launch.node, [launch.entry], {
      cwd: launch.cwd,
      // launch.json names only the overrides (CTM_PORT, CTM_HOST); Node on win32 needs the inherited
      // SystemRoot, PATH and USERPROFILE, so the record layers over the supervisor's own environment.
      env: { ...(deps.baseEnv || process.env), ...(launch.env || {}) },
      stdio: ['ignore', state.logFd, state.logFd, 'ipc'],
      ...attachedGroupOptions({ platform }),
    });
    state.child = child;
    state.childExited = false;
    state.serverPid = child.pid;
    state.startedAt = now();
    child.on('exit', onServerExit);
    return child;
  }

  // Restart and stop ask the server to flush (requestShutdown reaches the shutdown
  // request the server wires at its own boot), wait STOP_GRACE_MS, then force the tree.
  async function terminateServer() {
    const child = state.child;
    if (!child || state.childExited) return;
    requestShutdown(child, { platform, reason: state.stopping ? 'stop' : 'restart' });
    await new Promise((resolve) => { setTimer(resolve, STOP_GRACE_MS); });
    if (!state.childExited) await killTree(child.pid, { platform });
  }

  async function handleFrame(frame, reply) {
    const op = frame && frame.op;
    if (op === 'status') {
      reply({ ok: true, ...status() });
      return;
    }
    if (op === 'restart') {
      await terminateServer();
      reply({ ok: true });
      return;
    }
    if (op === 'stop') {
      state.stopping = true;
      clearRestartTimer();
      await terminateServer();
      reply({ ok: true });
      exit(0);
      return;
    }
    reply({ ok: false, error: `unknown supervisor op: ${String(op)}` });
  }

  async function start() {
    const launch = readLaunch(label);
    state.launch = launch;
    state.listener = await listen(launch.endpoint, handleFrame);
    spawnServer(launch);
  }

  return { start, handleFrame, status };
}

function parseLabel(argv = []) {
  const index = argv.indexOf('--label');
  if (index === -1) return '';
  return typeof argv[index + 1] === 'string' ? argv[index + 1] : '';
}

// Thin entry: `--label <label>` is required; everything else is createSupervisor's defaults.
function main(argv = process.argv.slice(2)) {
  const label = parseLabel(argv);
  if (!label) {
    process.stderr.write('memda-supervise: --label <label> is required\n');
    process.exitCode = 2;
    return 2;
  }
  const supervisor = createSupervisor({ label });
  supervisor.start().catch((error) => {
    process.stderr.write(`memda-supervise: ${error && error.message ? error.message : error}\n`);
    process.exit(1);
  });
  return 0;
}

if (require.main === module) main();

module.exports = {
  RESPAWN_NOW_CODE,
  RESTART_DELAY_MS,
  STOP_GRACE_MS,
  launchPathFor,
  createSupervisor,
  main,
};
