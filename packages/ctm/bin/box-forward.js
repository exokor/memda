#!/usr/bin/env node
'use strict';

// box-forward.js — supervise this machine's ssh forward to a box so the LAN
// path is re-picked whenever the LAN comes back.
//
// Why: ssh evaluates a `Match ... exec "nc -z ..."` block ONCE, at connect
// time. A forward that is still connected is never re-evaluated, so a forward
// that lost its 1 s LAN probe at start rides the chisel/away relay for the rest
// of its life even after both machines are on the same LAN again.
//
// This supervisor owns the ssh child instead of launchd running bare ssh:
//   Start probes the LAN once; red spawns the away path immediately.
//   While on `away`, re-probe every RECHECK_MS; after UPGRADE_SUCCESSES
//        consecutive successes, recycle onto `lan`. On `lan` it never probes.
//   Recycle = SIGTERM, wait KILL_AFTER_MS, SIGKILL, then spawn. Never two
//        ssh children for the same loopback ports.
//   The probe reads the `SSH-` banner: an open port can be a middlebox.
//   An unexpected exit backs off 2 s doubling to 30 s, reset after 60 s up.
//   The state file (temp + rename) and the ledger record every decision.
//   Same safety rails as the sibling forward helper script: loopback-only forwards,
//        never local port 3456/3457, only `local.ctm-*` labels.
//   A host suspension is detected from a 2 s tick gap on the wall clock;
//        on resume the ssh child that lived through it is recycled
//        onto the LAN once the LAN answers again, ≤ WAKE_LAN_WAIT_MS later.
//
// No flag: the supervisor exists only when installed as a launchd agent. The
// constants below are plain module constants.
//
// The same
// supervisor installs as a systemd --user unit on Linux — `install-unit` /
// `uninstall-unit` write ~/.config/systemd/user/<label>.service and drive
// `systemctl --user` through an injectable launcher. Same run args, same
// safety rails: loopback-only forwards, never local ports 3456/3457, and the
// unit label is `ctm-pool-forward-*` (the pool CLI's own namespace). `run` and
// `install-agent` keep the `local.ctm-*` namespace they have always had.
//
// Usage (see USAGE, printed by `--help`):
//   node bin/box-forward.js run            --label <label> --target <ssh-host> --lan <ipv4> ...
//   node bin/box-forward.js status         --label <label> [--state-dir <dir>]
//   node bin/box-forward.js install-agent  <same args as run> [--launch-agents-dir <dir>] [--node <abs path>]
//   node bin/box-forward.js uninstall-agent --label <label> [--launch-agents-dir <dir>]
//   node bin/box-forward.js install-unit   <same args as run> [--unit-dir <dir>] [--node <abs path>]
//   node bin/box-forward.js uninstall-unit --label <label> [--unit-dir <dir>]

const childProcess = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
// The ssh child's stop and this supervisor's own shutdown hook come from the platform
// seam -- POSIX keeps the group signal/`child.kill('SIGTERM')` pair, win32 gets `taskkill /T /F` and
// a `platform-shutdown` message instead of a signal it cannot deliver.
const { killTree, requestShutdown, onShutdownRequest, attachedGroupOptions, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js');

// --- Constants -----------------------------------------

const SSH_BIN = '/usr/bin/ssh';
const SSH_BANNER_PREFIX = 'SSH-';

const RECHECK_MS = 30000;
const UPGRADE_SUCCESSES = 2;
const PROBE_TIMEOUT_MS = 1500;
const KILL_AFTER_MS = 5000;
const KILL_GRACE_MS = 1000;
const BACKOFF_MIN_MS = 2000;
const BACKOFF_MAX_MS = 30000;
const BACKOFF_RESET_UPTIME_MS = 60000;
// "Risk: probe success but ssh auth fails on the LAN".
const LAN_FAIL_WINDOW_MS = 300000;
const LAN_FAIL_THRESHOLD = 3;
const LAN_FAIL_HOLD_MS = 600000;
const LEDGER_MAX_LINES = 2000;
const LEDGER_KEEP_LINES = 1000;
// A host suspension is detected from a tick gap on the wall
// clock, and a forward that lived through it is recycled once the LAN answers.
const SUSPEND_TICK_MS = 2000;
const SUSPEND_GAP_MS = 10000;
const WAKE_LAN_WAIT_MS = 10000;
const WAKE_LAN_RETRY_MS = 1000;

const AWAY_PROXY = 'proxy.sh';
const PROBE_PORT = 22;
const DEFAULT_AWAY_PATH_HOME = path.join(os.homedir(), '.config', 'ctm-away-path');
const DEFAULT_STATE_DIR = path.join(os.homedir(), '.memda', 'data', 'box-forward');
const DEFAULT_LAUNCH_AGENTS_DIR = path.join(os.homedir(), 'Library', 'LaunchAgents');
// The systemd --user unit directory, and the pool CLI's label namespace.
const DEFAULT_SYSTEMD_USER_DIR = path.join(os.homedir(), '.config', 'systemd', 'user');

// Two namespaces, one supervisor. `local.ctm-*` is the hub→box agent this file has always installed;
// `ctm-pool-forward-*` is the pool CLI's own (`ctm-pool route add`), so a pool-managed forward
// is never mistaken for a legacy agent — and `com.ctm.*` / `com.memda.*` stay refused.
const LABEL_RE = /^(?:local\.ctm-|ctm-pool-forward-)[a-z0-9-]+$/;
const UNIT_LABEL_RE = /^ctm-pool-forward-[a-z0-9-]+$/;
const FORWARD_RE = /^(\d+):127\.0\.0\.1:(\d+)$/;
const RESERVED_LOCAL_PORTS = new Set([3456, 3457]);
const VERBS = new Set(['run', 'status', 'install-agent', 'uninstall-agent', 'install-unit', 'uninstall-unit']);

const USAGE = [
  'Usage:',
  '  node bin/box-forward.js run           --label <label> --target <ssh-host> --lan <ipv4> --away-port <2201|2202>',
  '                                        --forward <lport>:127.0.0.1:<rport> [--forward ...]',
  '                                        [--user <login>] [--host-key-alias <alias>] [--away-path-home <dir>]',
  '                                        [--state-dir <dir>]',
  '  node bin/box-forward.js status        --label <label> [--state-dir <dir>]',
  '  node bin/box-forward.js install-agent <same args as run> [--launch-agents-dir <dir>] [--node <abs path>]',
  '  node bin/box-forward.js uninstall-agent --label <label> [--launch-agents-dir <dir>]',
  '  node bin/box-forward.js install-unit  <same args as run> [--unit-dir <dir>] [--node <abs path>]',
  '                                        (systemd --user unit; --label must be ctm-pool-forward-*)',
  '  node bin/box-forward.js uninstall-unit --label <label> [--unit-dir <dir>]',
  '',
  'Exits 64 on a usage error, 2 on a refused argument (nothing is spawned).',
].join('\n');

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 64;
  }
}

class RefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RefusedError';
    this.exitCode = 2;
  }
}

// --- Argument parsing ----------------------------------------------------

const FLAG_KEYS = new Map([
  ['--label', 'label'],
  ['--target', 'target'],
  ['--lan', 'lan'],
  ['--away-port', 'awayPort'],
  ['--forward', 'forward'],
  ['--user', 'user'],
  ['--host-key-alias', 'hostKeyAlias'],
  ['--away-path-home', 'awayPathHome'],
  ['--state-dir', 'stateDir'],
  ['--launch-agents-dir', 'launchAgentsDir'],
  ['--unit-dir', 'unitDir'],
  ['--node', 'node'],
]);

function emptyOpts(verb) {
  return {
    verb,
    label: null,
    target: null,
    lan: null,
    awayPort: null,
    forwards: [],
    user: null,
    hostKeyAlias: null,
    awayPathHome: null,
    stateDir: null,
    launchAgentsDir: null,
    unitDir: null,
    node: null,
  };
}

function requireFlags(raw, verb, names) {
  for (const name of names) {
    if (raw[name] === undefined || raw[name] === null || raw[name] === '') {
      throw new UsageError(`${verb} needs --${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
    }
  }
}

function refuseUnlessLabel(label) {
  if (!LABEL_RE.test(label)) {
    throw new RefusedError(
      `refusing label '${label}': must match ${LABEL_RE.source} (com.ctm.* / com.memda.* are never managed here)`,
    );
  }
  return label;
}

/** A systemd --user unit is only ever the pool CLI's, so its own prefix is required. */
function refuseUnlessUnitLabel(label) {
  if (!UNIT_LABEL_RE.test(label)) {
    throw new RefusedError(`refusing label '${label}': a systemd unit must match ${UNIT_LABEL_RE.source}`);
  }
  return label;
}

function refuseUnlessLan(lan) {
  const parts = String(lan).split('.');
  const ok = parts.length === 4
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  if (!ok) throw new RefusedError(`refusing --lan '${lan}': expected an IPv4 address`);
  return lan;
}

function refuseUnlessAwayPort(value) {
  if (!/^\d+$/.test(String(value)) || !['2201', '2202'].includes(String(value))) {
    throw new RefusedError(`refusing --away-port '${value}': must be 2201 or 2202`);
  }
  return Number(value);
}

function refuseUnlessForward(spec) {
  const match = FORWARD_RE.exec(String(spec));
  if (!match) {
    throw new RefusedError(
      `refusing --forward '${spec}': expected <lport>:127.0.0.1:<rport> (loopback only, never '-g' or '*'/'0.0.0.0')`,
    );
  }
  const localPort = Number(match[1]);
  if (RESERVED_LOCAL_PORTS.has(localPort)) {
    throw new RefusedError(`refusing to forward onto local CTM port ${localPort}`);
  }
  return String(spec);
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const verb = args.shift();
  if (verb === undefined || verb === '' || verb === '--help' || verb === '-h' || verb === 'help') {
    return emptyOpts('help');
  }
  if (!VERBS.has(verb)) throw new UsageError(`unknown verb '${verb}'`);

  const raw = { forwards: [] };
  while (args.length > 0) {
    const flag = args.shift();
    const key = FLAG_KEYS.get(flag);
    if (!key) throw new UsageError(`unknown option '${flag}'`);
    if (args.length === 0) throw new UsageError(`option '${flag}' needs a value`);
    const value = args.shift();
    if (key === 'forward') raw.forwards.push(value);
    else raw[key] = value;
  }

  // A bad label is refused before anything else: nothing may be spawned for a
  // label outside `local.ctm-*`, whatever else is wrong.
  if (raw.label !== undefined) refuseUnlessLabel(raw.label);

  if (verb === 'run' || verb === 'install-agent' || verb === 'install-unit') {
    requireFlags(raw, verb, ['label', 'target', 'lan', 'awayPort']);
    if (raw.forwards.length === 0) {
      throw new UsageError(`${verb} needs at least one --forward <lport>:127.0.0.1:<rport>`);
    }
    if (verb === 'install-unit') refuseUnlessUnitLabel(raw.label);
    const opts = emptyOpts(verb);
    opts.label = raw.label;
    opts.target = raw.target;
    opts.lan = refuseUnlessLan(raw.lan);
    opts.awayPort = refuseUnlessAwayPort(raw.awayPort);
    opts.forwards = raw.forwards.map(refuseUnlessForward);
    opts.user = raw.user ?? null;
    opts.hostKeyAlias = raw.hostKeyAlias ?? raw.target;
    opts.awayPathHome = raw.awayPathHome ?? DEFAULT_AWAY_PATH_HOME;
    opts.stateDir = raw.stateDir ?? DEFAULT_STATE_DIR;
    opts.launchAgentsDir = raw.launchAgentsDir ?? DEFAULT_LAUNCH_AGENTS_DIR;
    opts.unitDir = raw.unitDir ?? DEFAULT_SYSTEMD_USER_DIR;
    opts.node = raw.node ?? process.execPath;
    return opts;
  }

  if (verb === 'status') {
    requireFlags(raw, verb, ['label']);
    const opts = emptyOpts(verb);
    opts.label = raw.label;
    opts.stateDir = raw.stateDir ?? DEFAULT_STATE_DIR;
    return opts;
  }

  // uninstall-agent / uninstall-unit
  requireFlags(raw, verb, ['label']);
  if (verb === 'uninstall-unit') refuseUnlessUnitLabel(raw.label);
  const opts = emptyOpts(verb);
  opts.label = raw.label;
  opts.launchAgentsDir = raw.launchAgentsDir ?? DEFAULT_LAUNCH_AGENTS_DIR;
  opts.unitDir = raw.unitDir ?? DEFAULT_SYSTEMD_USER_DIR;
  return opts;
}

// --- ssh argv ------------------------------------------------------------

function buildSshArgv(opts, pathName) {
  if (pathName !== 'lan' && pathName !== 'away') {
    throw new UsageError(`unknown path '${pathName}' (expected 'lan' or 'away')`);
  }
  const alias = opts.hostKeyAlias || opts.target;
  const common = [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', `HostKeyAlias=${alias}`,
  ];
  for (const spec of opts.forwards) common.push('-L', spec);
  if (pathName === 'lan') {
    common.push('-o', 'ProxyCommand=none', '-o', `HostName=${opts.lan}`);
  } else {
    common.push('-o', `ProxyCommand=/bin/bash ${opts.awayPathHome}/${AWAY_PROXY} ${opts.awayPort}`);
  }
  common.push(opts.user ? `${opts.user}@${opts.target}` : String(opts.target));
  return common;
}

// --- The LAN probe ------------------------------------------------------

function probeSshBanner({ host, port = PROBE_PORT, timeoutMs = PROBE_TIMEOUT_MS, connect = net.connect } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let socket = null;
    let timer = null;
    let received = Buffer.alloc(0);

    const finish = (ok, reason) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (socket) {
        try {
          socket.destroy();
        } catch {
          /* expected: the socket is already gone */
        }
      }
      resolve({ ok, ms: Date.now() - startedAt, reason });
    };

    try {
      socket = connect({ host, port });
    } catch {
      finish(false, 'error');
      return;
    }

    timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);

    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < SSH_BANNER_PREFIX.length) return;
      if (received.subarray(0, SSH_BANNER_PREFIX.length).toString('latin1') === SSH_BANNER_PREFIX) {
        finish(true, '');
      } else {
        finish(false, 'not-ssh');
      }
    });
    socket.once('error', (err) => {
      finish(false, err && err.code === 'ECONNREFUSED' ? 'refused' : 'error');
    });
    socket.once('close', () => finish(false, 'error'));
  });
}

// --- State file + ledger ------------------------------------------------

function stateFilePath(stateDir, label) {
  return path.join(stateDir, `${label}.json`);
}

function ledgerFilePath(stateDir, label) {
  return path.join(stateDir, `${label}.jsonl`);
}

// Temp file plus rename: a reader never sees a half-written state.
function writeStateFile(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = stateFilePath(stateDir, state.label);
  const tmp = path.join(stateDir, `.${state.label}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

function capLedgerFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0;
    throw err;
  }
  if (text === '') return 0;
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length <= LEDGER_MAX_LINES) return lines.length;
  const kept = lines.slice(-LEDGER_KEEP_LINES);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${kept.join('\n')}\n`);
  fs.renameSync(tmp, file);
  return kept.length;
}

function appendLedgerLine(stateDir, label, line) {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = ledgerFilePath(stateDir, label);
  fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  capLedgerFile(file);
  return file;
}

function readState(stateDir, label) {
  const file = stateFilePath(stateDir, label);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    /* expected: a corrupt state file is reported as "no state" by status */
    return null;
  }
}

// --- The testable core ---------------------------------------------------

function createSupervisor(deps) {
  const options = deps || {};
  const opts = options.opts;
  if (!opts) throw new TypeError('createSupervisor: opts is required');
  for (const name of ['spawn', 'probe', 'writeState', 'appendLedger']) {
    if (typeof options[name] !== 'function') throw new TypeError(`createSupervisor: ${name} must be a function`);
  }
  const spawn = options.spawn;
  const probe = options.probe;
  const writeState = options.writeState;
  const appendLedger = options.appendLedger;
  const nowMs = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : (handle) => clearTimeout(handle);
  const repeatTimer = typeof options.setInterval === 'function'
    ? options.setInterval
    : (fn, ms) => setInterval(fn, ms);
  const clearRepeat = typeof options.clearInterval === 'function'
    ? options.clearInterval
    : (handle) => clearInterval(handle);
  const log = typeof options.log === 'function' ? options.log : () => {};
  // The stop seam. Production passes neither; the tests inject a spy.
  const killTreeSeam = typeof options.killTree === 'function' ? options.killTree : killTree;
  const requestShutdownSeam = typeof options.requestShutdown === 'function' ? options.requestShutdown : requestShutdown;
  const platform = options.platform || process.platform;

  const iso = (ms) => new Date(ms).toISOString();

  const state = {
    label: opts.label,
    path: 'down',
    pid: null,
    since: null,
    lastProbe: null,
    upgradeStreak: 0,
    restarts: 0,
    supervisorPid: opts.supervisorPid ?? process.pid,
    updatedAt: null,
  };

  let current = null; // { child, path, spawnedAtMs, pid, ended }
  let recheckTimer = null;
  let retryTimer = null;
  let suspendTimer = null;
  let suspendTicking = false;
  let lastTickMs = null;
  let resumeWait = null; // { deadlineMs } while a resume recycle cycle is running
  let resumeTimer = null;
  let resumeWake = null;
  let spawnedCount = 0;
  let backoffMs = BACKOFF_MIN_MS;
  let lanFailures = [];
  let holdAwayUntilMs = 0;
  let stopped = false;
  let started = false;
  const endedChildren = new WeakSet();
  const expectedExit = new WeakSet();

  function persist() {
    state.updatedAt = iso(nowMs());
    try {
      writeState({ ...state });
    } catch (err) {
      log(`box-forward: state write failed: ${err && err.message}`);
    }
  }

  function ledger(event, pathName, pid, reason, code = null, signal = null) {
    const line = {
      at: iso(nowMs()),
      event,
      path: pathName,
      pid: pid ?? null,
      reason,
      code: code ?? null,
      signal: signal ?? null,
    };
    try {
      appendLedger({ ...line });
    } catch (err) {
      log(`box-forward: ledger append failed: ${err && err.message}`);
    }
    return line;
  }

  // Every async entry point is wrapped so a rejected promise can never become an
  // unhandled rejection in the long-lived supervisor process.
  function safely(fn) {
    return (...args) => {
      Promise.resolve()
        .then(() => fn(...args))
        .catch((err) => log(`box-forward: ${(err && err.message) || err}`));
    };
  }

  function cancelRecheck() {
    if (recheckTimer !== null) {
      clearTimer(recheckTimer);
      recheckTimer = null;
    }
  }

  function cancelRetry() {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRecheck() {
    cancelRecheck();
    recheckTimer = setTimer(safely(onRecheck), RECHECK_MS);
  }

  function spawnPath(pathName, reason) {
    if (stopped) return;
    const argv = buildSshArgv(opts, pathName);
    const child = spawn(SSH_BIN, argv, { stdio: ['ignore', 'ignore', 'inherit'], ...attachedGroupOptions({ platform }) });
    spawnedCount += 1;
    current = { child, path: pathName, spawnedAtMs: nowMs(), pid: child.pid ?? null, ended: false };
    state.path = pathName;
    state.pid = current.pid;
    state.since = iso(current.spawnedAtMs);
    state.upgradeStreak = 0;
    state.restarts = Math.max(0, spawnedCount - 1);
    persist();
    ledger('spawn', pathName, current.pid, reason);
    log(`box-forward: ${pathName} pid ${current.pid} (${reason})`);
    child.once('exit', (code, signal) => onChildEnd(child, code ?? null, signal ?? null));
    child.once('error', (err) => {
      log(`box-forward: ssh error: ${err && err.message}`);
      onChildEnd(child, null, null);
    });
    if (pathName === 'away') scheduleRecheck();
    else cancelRecheck();
  }

  function onChildEnd(child, code, signal) {
    if (endedChildren.has(child)) return;
    endedChildren.add(child);
    // A child we no longer track (recycle/stop already detached it) must never
    // touch the live state: the new path's spawn owns it now.
    const entry = current && current.child === child ? current : null;
    if (!entry) return;
    entry.ended = true;
    current = null;
    if (expectedExit.has(child)) return; // recycle/stop owns this exit
    if (stopped) return;
    unexpectedExit(entry, code, signal);
  }

  function unexpectedExit(entry, code, signal) {
    cancelRecheck();
    const pathName = entry ? entry.path : state.path;
    const pid = entry ? entry.pid : null;
    const uptimeMs = entry ? Math.max(0, nowMs() - entry.spawnedAtMs) : 0;
    state.path = 'down';
    state.pid = null;
    state.since = iso(nowMs());
    state.upgradeStreak = 0;
    persist();
    ledger('exit', pathName, pid, 'ssh-exit', code, signal);
    log(`box-forward: ${pathName} pid ${pid} exited code=${code} signal=${signal}`);
    if (pathName === 'lan') noteLanFailure();
    scheduleRetry(uptimeMs);
  }

  function noteLanFailure() {
    const at = nowMs();
    lanFailures = lanFailures.filter((ts) => at - ts <= LAN_FAIL_WINDOW_MS);
    lanFailures.push(at);
    if (lanFailures.length < LAN_FAIL_THRESHOLD) return;
    lanFailures = [];
    holdAwayUntilMs = at + LAN_FAIL_HOLD_MS;
    log(`box-forward: ${LAN_FAIL_THRESHOLD} LAN spawn failures within ${LAN_FAIL_WINDOW_MS} ms; `
      + `holding on the away path until ${iso(holdAwayUntilMs)}`);
    ledger('recycle', 'away', null, 'lan-auth-failing');
  }

  function scheduleRetry(uptimeMs) {
    if (stopped) return;
    if (uptimeMs >= BACKOFF_RESET_UPTIME_MS) backoffMs = BACKOFF_MIN_MS;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
    log(`box-forward: retrying in ${delay} ms`);
    cancelRetry();
    retryTimer = setTimer(safely(() => beginCycle('ssh-exit')), delay);
  }

  async function probeLan() {
    const startedAt = nowMs();
    let result = null;
    try {
      result = await probe({ host: opts.lan, port: PROBE_PORT, timeoutMs: PROBE_TIMEOUT_MS });
    } catch (err) {
      log(`box-forward: probe threw: ${err && err.message}`);
      result = null;
    }
    const elapsed = Math.max(0, nowMs() - startedAt);
    const ms = result && typeof result.ms === 'number' ? result.ms : elapsed;
    const reason = (result && result.reason) || (result && result.ok ? '' : 'error');
    state.lastProbe = { at: iso(nowMs()), ok: !!(result && result.ok), ms, reason };
    persist();
    return { ok: !!(result && result.ok), ms, reason };
  }

  // Probe once, then spawn — never block startup on the LAN.
  async function beginCycle(reason) {
    if (stopped) return;
    if (nowMs() < holdAwayUntilMs) {
      log(`box-forward: LAN attempts held until ${iso(holdAwayUntilMs)} (lan-auth-failing)`);
      spawnPath('away', reason);
      return;
    }
    const result = await probeLan();
    if (stopped) return;
    spawnPath(result.ok ? 'lan' : 'away', reason);
  }

  // While on `away`, look for a better path.
  async function onRecheck() {
    recheckTimer = null;
    if (stopped) return;
    const entry = current;
    if (!entry || entry.path !== 'away') return;
    if (nowMs() < holdAwayUntilMs) {
      log(`box-forward: LAN probe held until ${iso(holdAwayUntilMs)} (lan-auth-failing)`);
      scheduleRecheck();
      return;
    }
    const result = await probeLan();
    if (stopped) return;
    if (!current || current !== entry || entry.path !== 'away') return;
    state.upgradeStreak = result.ok ? state.upgradeStreak + 1 : 0;
    persist();
    if (state.upgradeStreak >= UPGRADE_SUCCESSES) {
      await recycleTo('lan', 'lan-returned');
      return;
    }
    scheduleRecheck();
  }

  // Never two ssh children for the same loopback ports.
  function terminateChild() {
    const entry = current;
    if (!entry) return Promise.resolve();
    const child = entry.child;
    expectedExit.add(child);
    entry.ended = true;
    current = null;
    cancelRecheck();
    return new Promise((resolve) => {
      let settled = false;
      let killTimer = null;
      let graceTimer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer !== null) clearTimer(killTimer);
        if (graceTimer !== null) clearTimer(graceTimer);
        child.removeListener('exit', finish);
        resolve();
      };
      child.once('exit', finish);
      // Ask first (POSIX: child.kill('SIGTERM'), the whole stop there as before; win32:
      // the IPC request), then on win32 stop the tree through the seam, since ssh has no IPC channel.
      // The SIGKILL escalation below goes through the seam on both platforms.
      try {
        requestShutdownSeam(child, { platform });
        if (!supportsGracefulSignal({ platform })) killTreeSeam(child.pid, { signal: 'SIGTERM', platform });
      } catch (err) {
        log(`box-forward: SIGTERM failed: ${err && err.message}`);
      }
      killTimer = setTimer(() => {
        killTimer = null;
        try {
          killTreeSeam(child.pid, { signal: 'SIGKILL', platform });
        } catch (err) {
          log(`box-forward: SIGKILL failed: ${err && err.message}`);
        }
        graceTimer = setTimer(finish, KILL_GRACE_MS);
      }, KILL_AFTER_MS);
    });
  }

  async function recycleTo(pathName, reason) {
    const entry = current;
    ledger('recycle', pathName, entry ? entry.pid : null, reason);
    log(`box-forward: recycling to ${pathName} (${reason})`);
    await terminateChild();
    if (stopped) return;
    spawnPath(pathName, reason);
  }

  // --- A host suspension is a tick gap, not silence ---------------

  // A wall-clock gap far above the tick period means the process did not
  // run for that long, i.e. the host was suspended. A backward step only
  // re-bases the tick; it is never a resume.
  function suspendTick() {
    const at = nowMs();
    if (lastTickMs === null) {
      lastTickMs = at;
      return;
    }
    const gap = at - lastTickMs;
    lastTickMs = at;
    if (gap < 0) return; // expected: the clock was set back; only re-base
    if (gap < SUSPEND_GAP_MS) return;
    safely(onResume)(Math.max(0, gap - SUSPEND_TICK_MS));
  }

  function startSuspendTick() {
    if (suspendTicking || stopped) return;
    suspendTicking = true;
    lastTickMs = nowMs();
    const handle = repeatTimer(suspendTick, SUSPEND_TICK_MS);
    suspendTimer = handle === undefined ? null : handle;
    // A pending tick must never hold a short-lived process (a test, `status`)
    // open; the real Node handle supports unref, a fake one does not.
    if (handle && typeof handle.unref === 'function') {
      try {
        handle.unref();
      } catch {
        /* expected: a fake timer handle has no unref */
      }
    }
  }

  function cancelSuspendTick() {
    suspendTicking = false;
    if (suspendTimer !== null) {
      clearRepeat(suspendTimer);
      suspendTimer = null;
    }
  }

  function resumeSleep(ms) {
    return new Promise((resolve) => {
      resumeWake = resolve;
      resumeTimer = setTimer(() => {
        resumeTimer = null;
        resumeWake = null;
        resolve();
      }, ms);
    });
  }

  // stop() during the LAN wait aborts it: the sleep resolves at once and the
  // loop's `stopped` check ends it.
  function cancelResumeWait() {
    if (resumeTimer !== null) {
      clearTimer(resumeTimer);
      resumeTimer = null;
    }
    const wake = resumeWake;
    resumeWake = null;
    if (wake) wake();
  }

  // The network is often not ready in the wake callback. Probe every
  // WAKE_LAN_RETRY_MS until the banner arrives, and only then choose a path.
  async function waitForLan(wait, entry) {
    for (;;) {
      if (stopped) return;
      if (current !== entry) return; // the child was recycled or died elsewhere
      const result = await probeLan();
      if (stopped) return;
      if (current !== entry) return;
      if (result.ok) {
        await recycleTo('lan', 'resume');
        return;
      }
      if (nowMs() >= wait.deadlineMs) break;
      await resumeSleep(Math.min(WAKE_LAN_RETRY_MS, wait.deadlineMs - nowMs()));
      if (stopped) return;
    }
    // The LAN never answered inside the window: drop the child that lived
    // through the suspension and fall back to today's path choice.
    await terminateChild();
    if (stopped) return;
    await beginCycle('resume');
  }

  // One recycle per resume. A second resume while the wait is running
  // restarts the window; it never starts a second recycle.
  async function onResume(suspendedMs) {
    const entry = current;
    ledger('resume', entry ? entry.path : null, entry ? entry.pid : null, `suspended ${suspendedMs} ms`);
    log(`box-forward: resume after ${suspendedMs} ms suspended`);
    if (stopped) return;
    if (!entry) return; // nothing to recycle: an in-flight cycle or backoff continues
    if (resumeWait) {
      resumeWait.deadlineMs = nowMs() + WAKE_LAN_WAIT_MS;
      return;
    }
    const wait = { deadlineMs: nowMs() + WAKE_LAN_WAIT_MS };
    resumeWait = wait;
    try {
      await waitForLan(wait, entry);
    } finally {
      resumeWait = null;
    }
  }

  function start() {
    if (started || stopped) return;
    started = true;
    startSuspendTick();
    safely(() => beginCycle('start'))();
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    cancelRecheck();
    cancelRetry();
    cancelSuspendTick();
    cancelResumeWait();
    const entry = current;
    if (entry) ledger('exit', entry.path, entry.pid, 'stop', null, 'SIGTERM');
    await terminateChild();
    state.path = 'down';
    state.pid = null;
    state.since = iso(nowMs());
    state.upgradeStreak = 0;
    persist();
    log('box-forward: stopped');
  }

  return { start, stop, state: () => ({ ...state }) };
}

// --- launchd plist (mirrors the sibling forward helper script) ------------

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderPlist({ label, node, script, args, stderrLog }) {
  const program = [node, script, 'run', ...(args || [])];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
  ];
  for (const value of program) lines.push(`    <string>${xmlEscape(value)}</string>`);
  lines.push(
    '  </array>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(stderrLog)}</string>`,
    '</dict>',
    '</plist>',
  );
  return `${lines.join('\n')}\n`;
}

function plistArgs(opts) {
  const args = [
    '--label', opts.label,
    '--target', opts.target,
    '--lan', opts.lan,
    '--away-port', String(opts.awayPort),
  ];
  for (const spec of opts.forwards) args.push('--forward', spec);
  if (opts.user) args.push('--user', opts.user);
  if (opts.hostKeyAlias) args.push('--host-key-alias', opts.hostKeyAlias);
  args.push('--away-path-home', opts.awayPathHome);
  args.push('--state-dir', opts.stateDir);
  return args;
}

// --- systemd --user unit --------------------------------------

/**
 * One ExecStart word, quoted the way systemd's own parser expects (the words come from argv, so a
 * path with a space must survive). Everything this file emits is already validated — the label is
 * `^[a-z0-9-]+$` with a known prefix, `--lan` is an IPv4 literal, a port is a number, a forward spec
 * matches FORWARD_RE — so this is belt-and-braces, not the safety rail.
 */
function systemdQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9/_.:@+-]+$/.test(text)) return text;
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function unitFilePath(unitDir, label) {
  return path.join(unitDir, `${label}.service`);
}

function renderUnit({ label, node, script, args }) {
  const program = [node, script, 'run', ...(args || [])].map(systemdQuote).join(' ');
  return [
    '[Unit]',
    `Description=CTM pool forward ${label}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${program}`,
    // The supervisor already owns ssh-child restarts; this is for the supervisor itself.
    'Restart=always',
    'RestartSec=10',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * The systemd launcher. Injectable (`deps.launcher`), so a unit test drives the whole install through
 * a fake — the same seam tests/box-forward.test.js uses for launchd via BOX_FORWARD_LAUNCHCTL.
 * `argv` is the full argument list AFTER the binary: ['--user', 'daemon-reload', …].
 */
function systemctlBin() {
  return process.env.BOX_FORWARD_SYSTEMCTL || 'systemctl';
}

function spawnSystemctl(argv) {
  return childProcess.spawnSync(systemctlBin(), argv, { stdio: 'inherit' });
}

function systemctlArgv(words) {
  return ['--user', ...words];
}

/**
 * Write ~/.config/systemd/user/<label>.service and enable it. Returns the recorded launcher calls so
 * a caller (and a test) can assert exactly what was run. Throws on a launcher fault — the CLI turns
 * that into `exit 1` with the message, exactly as install-agent does.
 */
function installUnit(opts, deps = {}) {
  const fsImpl = deps.fs || fs;
  const launcher = deps.launcher || spawnSystemctl;
  fsImpl.mkdirSync(opts.unitDir, { recursive: true });
  const file = unitFilePath(opts.unitDir, opts.label);
  const text = renderUnit({
    label: opts.label,
    node: opts.node,
    script: deps.script || __filename,
    args: plistArgs(opts),
  });
  fsImpl.writeFileSync(file, text);

  const calls = [];
  const run = (words) => {
    const argv = systemctlArgv(words);
    calls.push(argv);
    const result = launcher(argv) || {};
    if (result.error) {
      throw new Error(`systemctl ${argv.join(' ')} failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`systemctl ${argv.join(' ')} exited ${result.status}`);
    }
  };
  run(['daemon-reload']);
  run(['enable', '--now', `${opts.label}.service`]);
  return { unitPath: file, calls, text };
}

/** Stop, forget and remove the unit. A failing `disable` is tolerated (idempotent uninstall). */
function uninstallUnit(opts, deps = {}) {
  const fsImpl = deps.fs || fs;
  const launcher = deps.launcher || spawnSystemctl;
  const file = unitFilePath(opts.unitDir, opts.label);
  const calls = [];
  try {
    const argv = systemctlArgv(['disable', '--now', `${opts.label}.service`]);
    calls.push(argv);
    const result = launcher(argv) || {};
    if (result.error) throw new Error(result.error.message);
  } catch (err) {
    process.stderr.write(`box-forward: systemctl disable failed: ${(err && err.message) || err}\n`);
  }
  fsImpl.rmSync(file, { force: true });
  try {
    const argv = systemctlArgv(['daemon-reload']);
    calls.push(argv);
    launcher(argv);
  } catch (err) {
    process.stderr.write(`box-forward: systemctl daemon-reload failed: ${(err && err.message) || err}\n`);
  }
  return { unitPath: file, calls };
}

// --- CLI ----------------------------------------------------------------------

function defaultDeps(opts) {
  return {
    spawn: (command, argv, options) => childProcess.spawn(command, argv, options),
    probe: probeSshBanner,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
    writeState: (state) => writeStateFile(opts.stateDir, state),
    appendLedger: (line) => appendLedgerLine(opts.stateDir, opts.label, line),
    log: (message) => process.stderr.write(`${message}\n`),
  };
}

function run(opts, deps) {
  const wired = deps || defaultDeps(opts);
  const supervisor = createSupervisor({
    opts,
    spawn: wired.spawn,
    probe: wired.probe,
    now: wired.now,
    setTimeout: wired.setTimeout,
    clearTimeout: wired.clearTimeout,
    setInterval: wired.setInterval,
    clearInterval: wired.clearInterval,
    writeState: wired.writeState,
    appendLedger: wired.appendLedger,
    log: wired.log,
  });
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    wired.log(`box-forward: ${signal} received; stopping the ssh forward`);
    supervisor.stop().then(
      () => process.exit(0),
      (err) => {
        wired.log(`box-forward: stop failed: ${err && err.message}`);
        process.exit(1);
      },
    );
  };
  // POSIX keeps the same two signals; win32 has no signal to deliver, so the seam's
  // `platform-shutdown` IPC message reaches shutdown() instead.
  onShutdownRequest(shutdown);
  supervisor.start();
  return supervisor;
}

function cmdStatus(opts) {
  const file = stateFilePath(opts.stateDir, opts.label);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    process.stderr.write(`box-forward: no state for ${opts.label} at ${file} (${(err && err.code) || 'error'})\n`);
    process.exit(1);
  }
  process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

function launchctlBin() {
  return process.env.BOX_FORWARD_LAUNCHCTL || 'launchctl';
}

function spawnLaunchctl(argv) {
  return childProcess.spawnSync(launchctlBin(), argv, { stdio: 'inherit' });
}

/**
 * Write the launchd plist and bootstrap it. Injectable (`deps.launcher`, `deps.fs`, `deps.script`),
 * so `ctm-pool route add` installs its pool forward through the SAME code path — and a unit test
 * drives it without launchd. Throws on a launcher failure; the CLI turns that into the exit code it
 * has always used.
 */
function installAgent(opts, deps = {}) {
  const fsImpl = deps.fs || fs;
  const launcher = deps.launcher || spawnLaunchctl;
  fsImpl.mkdirSync(opts.launchAgentsDir, { recursive: true });
  const plistPath = path.join(opts.launchAgentsDir, `${opts.label}.plist`);
  const stderrLog = path.join(os.homedir(), 'Library', 'Logs', `${opts.label}.log`);
  fsImpl.writeFileSync(plistPath, renderPlist({
    label: opts.label,
    node: opts.node,
    script: deps.script || __filename,
    args: plistArgs(opts),
    stderrLog,
  }));
  const argv = ['bootstrap', `gui/${process.getuid()}`, plistPath];
  const result = launcher(argv) || {};
  if (result.error) {
    const error = new Error(`launchctl bootstrap failed: ${result.error.message}`);
    error.launchctlError = result.error.message;
    error.exitCode = 1;
    throw error;
  }
  if (result.status !== 0) {
    const error = new Error(`launchctl bootstrap exited ${result.status}`);
    error.launchctlError = `launchctl bootstrap exited ${result.status}`;
    error.exitCode = result.status || 1;
    throw error;
  }
  return { plistPath, calls: [argv] };
}

/** Boot out the label and remove the plist. Tolerates "not loaded" — bootout is idempotent for us. */
function uninstallAgent(opts, deps = {}) {
  const fsImpl = deps.fs || fs;
  const launcher = deps.launcher || spawnLaunchctl;
  const argv = ['bootout', `gui/${process.getuid()}/${opts.label}`];
  try {
    const result = launcher(argv) || {};
    if (result.error) throw new Error(result.error.message);
  } catch (err) {
    process.stderr.write(`box-forward: launchctl bootout failed: ${err && err.message}\n`);
  }
  const plistPath = path.join(opts.launchAgentsDir, `${opts.label}.plist`);
  fsImpl.rmSync(plistPath, { force: true });
  return { plistPath, calls: [argv] };
}

/**
 * The script a CLI-installed agent/unit runs: the entry point the operator actually invoked. The
 * supervisor lives in packages/ctm/bin/ (so the shipped `ctm-pool route add` can load it), and
 * the repo-root bin/box-forward.js is a thin entry point to it; an install through that entry keeps
 * recording that stable path. A programmatic caller (ctm-pool) gets this module's own path.
 */
function cliEntryScript() {
  return (require.main && require.main.filename) || __filename;
}

function cmdInstallAgent(opts, deps) {
  let installed;
  try {
    installed = installAgent(opts, deps);
  } catch (err) {
    // The two messages (and exit codes) the inline version produced, verbatim.
    if (err && err.launchctlError) {
      process.stderr.write(`box-forward: ${err.launchctlError}\n`);
      process.exit(err.exitCode || 1);
    }
    process.stderr.write(`box-forward: install-agent failed: ${err && err.message}\n`);
    process.exit(1);
  }
  process.stdout.write(`box-forward: installed ${opts.label} (${installed.plistPath})\n`);
}

function cmdUninstallAgent(opts, deps) {
  uninstallAgent(opts, deps);
  process.stdout.write(`box-forward: removed ${opts.label}\n`);
}

function cmdInstallUnit(opts, deps) {
  let installed;
  try {
    installed = installUnit(opts, deps);
  } catch (err) {
    process.stderr.write(`box-forward: install-unit failed: ${(err && err.message) || err}\n`);
    process.exit(1);
  }
  process.stdout.write(`box-forward: installed ${opts.label} (${installed.unitPath})\n`);
}

function cmdUninstallUnit(opts, deps) {
  const removed = uninstallUnit(opts, deps);
  process.stdout.write(`box-forward: removed ${opts.label} (${removed.unitPath})\n`);
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    const code = err && err.exitCode ? err.exitCode : 64;
    process.stderr.write(`box-forward: ${(err && err.message) || err}\n`);
    if (code === 64) process.stderr.write(`${USAGE}\n`);
    process.exit(code);
  }
  switch (opts.verb) {
    case 'help':
      process.stdout.write(`${USAGE}\n`);
      return;
    case 'run':
      run(opts);
      return;
    case 'status':
      cmdStatus(opts);
      return;
    case 'install-agent':
      cmdInstallAgent(opts, { script: cliEntryScript() });
      return;
    case 'uninstall-agent':
      cmdUninstallAgent(opts);
      return;
    case 'install-unit':
      cmdInstallUnit(opts, { script: cliEntryScript() });
      return;
    case 'uninstall-unit':
      cmdUninstallUnit(opts);
      return;
    default:
      process.stderr.write(`${USAGE}\n`);
      process.exit(64);
  }
}

if (require.main === module) main();

module.exports = {
  SSH_BIN,
  SSH_BANNER_PREFIX,
  RECHECK_MS,
  UPGRADE_SUCCESSES,
  PROBE_TIMEOUT_MS,
  KILL_AFTER_MS,
  KILL_GRACE_MS,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
  BACKOFF_RESET_UPTIME_MS,
  LAN_FAIL_WINDOW_MS,
  LAN_FAIL_THRESHOLD,
  LAN_FAIL_HOLD_MS,
  LEDGER_MAX_LINES,
  LEDGER_KEEP_LINES,
  SUSPEND_TICK_MS,
  SUSPEND_GAP_MS,
  WAKE_LAN_WAIT_MS,
  WAKE_LAN_RETRY_MS,
  PROBE_PORT,
  AWAY_PROXY,
  DEFAULT_AWAY_PATH_HOME,
  DEFAULT_STATE_DIR,
  DEFAULT_LAUNCH_AGENTS_DIR,
  DEFAULT_SYSTEMD_USER_DIR,
  LABEL_RE,
  UNIT_LABEL_RE,
  FORWARD_RE,
  UsageError,
  RefusedError,
  parseArgs,
  buildSshArgv,
  probeSshBanner,
  createSupervisor,
  renderPlist,
  plistArgs,
  stateFilePath,
  ledgerFilePath,
  writeStateFile,
  capLedgerFile,
  appendLedgerLine,
  readState,
  run,
  main,
  xmlEscape,
  systemdQuote,
  unitFilePath,
  renderUnit,
  installUnit,
  uninstallUnit,
  installAgent,
  uninstallAgent,
};
