'use strict';

// Platform adapter (CTM Go-Live Wizard).
//
// Answers three questions for darwin AND linux so the two tunnel libs
// (microsoft-dev-tunnel-setup.js, cloudflare-setup.js) don't have to scatter
// `platform === 'darwin'` guards that dead-end on Linux:
//   1. install(tool)     -> how to install a CLI (today: devtunnel)
//   2. supervise(process) -> launchd plist / systemd user unit / in-process
//   3. keepAwake()        -> caffeinate / systemd-inhibit / clean no-op
//
// This module contains no tunnel-, auth-, or Tailscale-specific logic — it
// only knows about operating systems. Callers own their own command args,
// state files, and business rules (e.g. "needs upgrade").
//
// Dependency injection follows the same convention as the libs that consume
// this module: options.{platform, arch, execFile, spawn, fs, env, homeDir}.

const { execFile: execFileCb, spawn: spawnCb } = require('child_process');
const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync } = require('../atomic-write');
// Command resolution is the platform seam's `where` (POSIX PATH lookup / win32
// PATH x PATHEXT), never a spawned `which`.
const { where: whereOnPath } = require('@memda/shared/platform/shell.js');
// The win32 supervisor's control endpoint (the handshake and the frame codec).
const {
  connectEndpoint,
  encodeFrame: encodeControlFrame,
  createFrameDecoder: createControlDecoder,
} = require('@memda/shared/platform/local-endpoint.js');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFileCb(file, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function defaultSpawn(file, args, options = {}) {
  const child = spawnCb(file, args, options);
  if (typeof child.unref === 'function') child.unref();
  return child;
}

function shellQuote(value) {
  const s = String(value == null ? '' : value);
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function command(file, args = []) {
  const argv = [file, ...args];
  return { file, args: [...args], argv, display: argv.map(shellQuote).join(' ') };
}

function resolvePlatform(options = {}) {
  return options.platform || process.platform;
}

function hostRuntimeInfo(options = {}) {
  const hostPlatform = resolvePlatform(options);
  const env = Object.prototype.hasOwnProperty.call(options, 'env') ? (options.env || {}) : process.env;
  const hasDisplay = !!String(env.DISPLAY || '').trim() || !!String(env.WAYLAND_DISPLAY || '').trim();
  return {
    host_platform: hostPlatform,
    host_headless: hostPlatform === 'linux' && !hasDisplay,
  };
}

function resolveArch(options = {}) {
  return options.arch || process.arch;
}

function resolveHomeDir(options = {}) {
  return path.resolve(
    options.homeDir
    || (options.env && options.env.HOME)
    || homeDir()
    || process.cwd(),
  );
}

// ---------------------------------------------------------------------------
// 1. Install
// ---------------------------------------------------------------------------

// Official Microsoft installer script. Handles linux x64/arm64 and installs
// to ~/bin/devtunnel. Verified working on aarch64 (CLI 1.0.1972).
const DEVTUNNEL_INSTALL_SCRIPT_URL = 'https://aka.ms/DevTunnelCliInstall';
const LINUX_DEVTUNNEL_ARCHES = new Set(['x64', 'arm64']);

function planDevTunnelInstall(options = {}) {
  const platform = resolvePlatform(options);
  const arch = resolveArch(options);

  if (platform === 'darwin') {
    return {
      supported: true,
      platform,
      arch,
      method: 'homebrew',
      command: command('brew', ['install', '--cask', 'devtunnel']),
      upgrade_command: command('brew', ['upgrade', '--cask', 'devtunnel']),
      binary_path: 'devtunnel',
      notes: 'Installed via Homebrew cask (requires brew on PATH); devtunnel then resolves from PATH.',
    };
  }

  if (platform === 'linux') {
    if (!LINUX_DEVTUNNEL_ARCHES.has(arch)) {
      return {
        supported: false,
        platform,
        arch,
        reason: `devtunnel has no published Linux build for arch "${arch}" (supported: x64, arm64).`,
      };
    }
    const homeDir = resolveHomeDir(options);
    const binaryPath = path.join(homeDir, 'bin', 'devtunnel');
    const installCommand = command('bash', ['-c', `curl -sL ${DEVTUNNEL_INSTALL_SCRIPT_URL} | bash`]);
    return {
      supported: true,
      platform,
      arch,
      method: 'script',
      command: installCommand,
      // The aka.ms script always installs the latest release; re-running it
      // is the upgrade path too (idempotent, no separate "upgrade" verb).
      upgrade_command: installCommand,
      binary_path: binaryPath,
      notes: 'Official Microsoft installer script (aka.ms/DevTunnelCliInstall); installs to ~/bin/devtunnel. Verified on aarch64 (CLI 1.0.1972).',
    };
  }

  return {
    supported: false,
    platform,
    arch,
    reason: `Automatic devtunnel install is not supported on platform "${platform}".`,
  };
}

function planCliInstall(tool, options = {}) {
  const name = String(tool || '').trim().toLowerCase();
  if (name === 'devtunnel') return planDevTunnelInstall(options);
  return {
    supported: false,
    platform: resolvePlatform(options),
    arch: resolveArch(options),
    reason: `No install plan is defined for CLI "${tool}".`,
  };
}

// ---------------------------------------------------------------------------
// 1b. Install-command confirmation
// ---------------------------------------------------------------------------
//
// A plan whose install method downloads and pipes a script into a shell
// (`bash -c 'curl … | bash'`) must never run unconfirmed. The caller shows
// `plan.command.display` verbatim, the user confirms it, and the request echoes
// that EXACT string back — anything else (missing, a different string, a
// re-planned command for another platform/arch) is refused before ssh/npm/curl
// runs, with the command on the refusal so the UI can render it.
//
// The package-manager plans (Homebrew cask/formula) are deliberately NOT gated:
// nothing is fetched and piped into a shell, which is the "prefer the package
// manager where one exists" half of the same rule. Gating them would also change
// behaviour on machines that already install through brew today.

// True when running this plan means executing a fetched script. The caller must
// then refuse unless installConfirmationRefusal() returns null.
function planNeedsInstallConfirmation(plan) {
  return !!plan && plan.supported === true && plan.method === 'script';
}

// null → the caller may run `plan.command` (argv array, no shell). Otherwise the
// refusal to answer with — and the caller must not start anything.
function installConfirmationRefusal(plan, confirmCommand) {
  if (!planNeedsInstallConfirmation(plan)) return null;
  const command = plan.command ? String(plan.command.display || '') : '';
  if (typeof confirmCommand === 'string' && confirmCommand === command) return null;
  return {
    code: 'install_confirm_required',
    command,
    error: `Installing ${plan.binary_path ? path.basename(plan.binary_path) : 'this tool'} requires confirming this exact command: ${command}`,
  };
}

// ---------------------------------------------------------------------------
// 2. Supervise
// ---------------------------------------------------------------------------

function systemdUnitName(name) {
  return String(name || 'ctm-service').replace(/\.service$/, '');
}

function systemdUnitPath(name, options = {}) {
  const homeDir = resolveHomeDir(options);
  return path.join(homeDir, '.config', 'systemd', 'user', `${systemdUnitName(name)}.service`);
}

function systemdUserUnitContent(spec = {}) {
  const {
    description = 'CTM managed process',
    binary,
    args = [],
    workingDir = '',
    env = {},
    restartSec = 5,
    // ON in source. A server unit never has its anonymous pages swapped out; a caller
    // passes `noSwap: false` ONLY for a non-server helper unit (nothing in this repo does today).
    noSwap = true,
  } = spec;
  const execStart = [binary, ...args].map(shellQuote).join(' ');
  const envLines = Object.entries(env)
    .filter(([, value]) => value != null && String(value) !== '')
    .map(([key, value]) => `Environment=${key}=${shellQuote(value)}`);
  const lines = [
    '[Unit]',
    `Description=${description}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
  ];
  // cgroup v2
  // `memory.swap.max=0` for THIS unit — the CTM server's anon pages are never swapped while the rest
  // of the box keeps its swap. Deliberately NO MemoryMax/MemoryHigh/MemoryLow: the server must not
  // gain an OOM-kill path it does not have today (a rule forbids it).
  if (noSwap) lines.push('MemorySwapMax=0');
  lines.push(`ExecStart=${execStart}`);
  if (workingDir) lines.push(`WorkingDirectory=${workingDir}`);
  lines.push('Restart=on-failure', `RestartSec=${restartSec}`);
  lines.push(...envLines);
  lines.push('', '[Install]', 'WantedBy=default.target', '');
  return lines.join('\n');
}

// On win32 the service is a
// per-user Task Scheduler task whose action runs `tools/memda-supervise.js`. The record names the task
// scheduler and the supervisor that owns the lifecycle; restart and status never signal the server
// directly — they dial the supervisor's control endpoint (supervisorStatus / supervisorRestart /
// supervisorStop). The task/scheduler name is the service's `label`, so a Windows plan requires one:
// an unlabelled call has no service to name and keeps the historical decline.
function planSupervisor(options = {}) {
  const platform = resolvePlatform(options);
  if (platform === 'darwin') return { supported: true, platform, method: 'launchd' };
  if (platform === 'linux') return { supported: true, platform, method: 'systemd-user' };
  const label = typeof options.label === 'string' ? options.label.trim() : '';
  if (platform === 'win32' && label) {
    return { supported: true, platform, method: 'task-scheduler', kind: 'task-scheduler', label, restart: 'supervisor' };
  }
  return {
    supported: false,
    platform,
    method: 'process',
    reason: platform === 'win32'
      ? 'No native process supervisor is defined for platform "win32" without a service label.'
      : `No native process supervisor is defined for platform "${platform}"; falls back to an unsupervised background process.`,
  };
}

// ---------------------------------------------------------------------------
// 2b. Supervisor control
// ---------------------------------------------------------------------------
//
// On win32 the supervisor (tools/memda-supervise.js) owns the server. restart, status and stop are
// control frames sent to the launch record's endpoint after the handshake; there is no signal
// to send and no pid to signal. The dialer is injectable, so the win32 record's restart/status paths
// are driven from a Linux test with no real pipe.

// <home>\.memda\service\<label>\launch.json
function supervisorLaunchPath(label, options = {}) {
  return path.join(resolveHomeDir(options), '.memda', 'service', String(label), 'launch.json');
}

async function readSupervisorLaunch(label, options = {}) {
  const fsImpl = options.fs || fs;
  const raw = await fsImpl.promises.readFile(supervisorLaunchPath(label, options), 'utf8');
  return JSON.parse(raw);
}

// Production dialer: connect to the endpoint (the seam completes the handshake on a pipe), send
// one frame and resolve its reply.
async function dialSupervisorEndpoint(endpoint, frame, options = {}) {
  const socket = await connectEndpoint(endpoint, { deadlineMs: options.deadlineMs });
  return new Promise((resolve, reject) => {
    const decoder = createControlDecoder({ onFrame: (reply) => { socket.end(); resolve(reply); }, onError: reject });
    socket.on('data', (chunk) => decoder.push(chunk));
    socket.on('error', reject);
    socket.write(encodeControlFrame(frame));
  });
}

async function supervisorControl(record, op, options = {}) {
  const dial = options.dial || dialSupervisorEndpoint;
  const launch = options.launch || await readSupervisorLaunch(record.label, options);
  return dial(launch.endpoint, { op }, options);
}

function supervisorStatus(record, options = {}) {
  return supervisorControl(record, 'status', options);
}

function supervisorRestart(record, options = {}) {
  return supervisorControl(record, 'restart', options);
}

function supervisorStop(record, options = {}) {
  return supervisorControl(record, 'stop', options);
}

async function installSystemdUserUnit(name, unitContent, options = {}) {
  const fsImpl = options.fs || fs;
  const unitPath = systemdUnitPath(name, options);
  // ctm-disable ctm/no-main-sync ledger:MT-PLATFORM-SERVICE-UNIT-INSTALL
  fsImpl.mkdirSync(path.dirname(unitPath), { recursive: true, mode: 0o700 });
  if (options.atomicWriteFileSync || fsImpl === fs) {
    (options.atomicWriteFileSync || atomicWriteFileSync)(unitPath, unitContent, { mode: 0o644 });
  } else {
    // ctm-disable ctm/no-main-sync ledger:MT-PLATFORM-SERVICE-UNIT-INSTALL
    fsImpl.writeFileSync(unitPath, unitContent, { mode: 0o644 });
  }
  try { fsImpl.chmodSync(unitPath, 0o644); } catch {}

  const execFile = options.execFile || defaultExecFile;
  const unitName = `${systemdUnitName(name)}.service`;
  await execFile('systemctl', ['--user', 'daemon-reload'], {
    encoding: 'utf8',
    timeout: options.timeoutMs || 10000,
    maxBuffer: 512 * 1024,
  });
  await execFile('systemctl', ['--user', 'enable', '--now', unitName], {
    encoding: 'utf8',
    timeout: options.timeoutMs || 10000,
    maxBuffer: 512 * 1024,
  });
  return { unit_path: unitPath, unit_name: unitName };
}

async function systemdUserUnitIsActive(name, options = {}) {
  const execFile = options.execFile || defaultExecFile;
  const unitName = `${systemdUnitName(name)}.service`;
  try {
    const result = await execFile('systemctl', ['--user', 'is-active', unitName], {
      encoding: 'utf8',
      timeout: options.statusTimeoutMs || options.timeoutMs || 5000,
      maxBuffer: 64 * 1024,
    });
    return String(result?.stdout || '').trim() === 'active';
  } catch (err) {
    // `systemctl is-active` exits non-zero for inactive/failed units but
    // still prints the state to stdout.
    return String(err?.stdout || '').trim() === 'active';
  }
}

async function stopSystemdUserUnit(name, options = {}) {
  const execFile = options.execFile || defaultExecFile;
  const unitName = `${systemdUnitName(name)}.service`;
  try {
    await execFile('systemctl', ['--user', 'disable', '--now', unitName], {
      encoding: 'utf8',
      timeout: options.timeoutMs || 10000,
      maxBuffer: 512 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 3. Keep-awake
// ---------------------------------------------------------------------------

// Memoized per binary for the DEFAULT lookup only: planKeepAwake runs on
// every tunnel availability check (30s watchdog), and resolving the same
// binary each tick forever is pointless — PATH availability of
// systemd-inhibit does not change at runtime. An injected `where` (tests)
// always probes fresh.
const _binaryOnPathCache = new Map();

// The sync `where(name)` of packages/shared/platform/shell.js replaces
// the spawned `which`; the async signature is kept for the callers. Injectable
// (`options.where`) with the seam as the production default.
async function detectBinaryOnPath(binary, options = {}) {
  const injected = typeof options.where === 'function';
  if (!injected && _binaryOnPathCache.has(binary)) return _binaryOnPathCache.get(binary);
  const whereFn = options.where || whereOnPath;
  let found = false;
  try {
    found = !!whereFn(binary, { platform: options.platform, env: options.env, fs: options.fs });
  } catch {
    found = false;
  }
  if (!injected) _binaryOnPathCache.set(binary, found);
  return found;
}

// Ties the inhibitor's lifetime to the CTM process the same way
// `caffeinate -w <pid>` does: `tail --pid=<pid> -f /dev/null` blocks until
// that pid exits (GNU coreutils), which is what releases the systemd-inhibit
// lock. This has not been hardware-verified the way the devtunnel install
// script has — flag for review if systemd-inhibit lifetime pinning misbehaves
// in the field.
function systemdInhibitArgs(options = {}) {
  const parentPid = Number(options.parentPid || process.pid);
  const args = [
    '--what=idle:sleep',
    '--who=ctm',
    `--why=${options.why || 'Keep the Dev Tunnel connection alive'}`,
    '--mode=block',
  ];
  if (Number.isFinite(parentPid) && parentPid > 0) {
    args.push('tail', `--pid=${parentPid}`, '-f', '/dev/null');
  } else {
    args.push('sleep', 'infinity');
  }
  return args;
}

async function planKeepAwake(options = {}) {
  const platform = resolvePlatform(options);
  if (platform === 'darwin') {
    return { supported: true, platform, method: 'caffeinate', binary: 'caffeinate' };
  }
  if (platform === 'linux') {
    const available = options.systemdInhibitAvailable != null
      ? !!options.systemdInhibitAvailable
      : await detectBinaryOnPath('systemd-inhibit', options);
    if (available) {
      return {
        supported: true,
        platform,
        method: 'systemd-inhibit',
        binary: 'systemd-inhibit',
        args: systemdInhibitArgs(options),
      };
    }
    // Clean, explicit no-op — NOT an error. Most Linux boxes running CTM are
    // headless servers with nothing that needs keeping awake, and no
    // systemd-inhibit to do it with even if they did. Reporting this as a
    // failure (as the pre-adapter code did for "any non-darwin platform")
    // is what produced repeated error state on a headless Linux server.
    return { supported: false, platform, method: 'none', reason: 'server' };
  }
  return { supported: false, platform, method: 'none', reason: 'server' };
}

module.exports = {
  command,
  shellQuote,
  defaultExecFile,
  defaultSpawn,
  resolvePlatform,
  hostRuntimeInfo,
  resolveArch,
  resolveHomeDir,
  planCliInstall,
  planNeedsInstallConfirmation,
  installConfirmationRefusal,
  planSupervisor,
  supervisorLaunchPath,
  readSupervisorLaunch,
  supervisorControl,
  supervisorStatus,
  supervisorRestart,
  supervisorStop,
  planKeepAwake,
  systemdUnitName,
  systemdUnitPath,
  systemdUserUnitContent,
  installSystemdUserUnit,
  systemdUserUnitIsActive,
  stopSystemdUserUnit,
  systemdInhibitArgs,
  detectBinaryOnPath,
  DEVTUNNEL_INSTALL_SCRIPT_URL,
};
