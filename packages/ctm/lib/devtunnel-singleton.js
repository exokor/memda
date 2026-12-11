'use strict';

const { normalizeOrigin } = require('./canonical-origin');
// The platform seam's process inventory (win32) replaces `pgrep` + `ps` in the census.
const { listProcesses } = require('@memda/shared/platform/proc-info.js');

// Devtunnel singleton-by-census. Split out
// of lib/microsoft-dev-tunnel-setup.js because that file is at its
// file-size-lint ceiling (lint/file-size-baseline.json has zero headroom) --
// new growth belongs in a new file, not the frozen one. createDevTunnelSingleton
// binds the small set of host-process/state primitives that
// microsoft-dev-tunnel-setup.js already owns (injected once, at require
// time, so production and tests share the exact same functions) and returns
// the public surface that module re-exports unchanged.
//
// The host process itself is started detached+unref (URL/relay stability)
// and never torn down on shutdown -- that stays unchanged. But a pid-only
// liveness check can't establish native ownership from a command-line census.
// Census ambiguity and untracked matches therefore stop replacement and
// adoption; only a single host matching the saved PID and tunnel tuple is
// eligible for compatibility reuse.

function parseEtimeToSeconds(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  let days = 0;
  let rest = s;
  const dashIndex = s.indexOf('-');
  if (dashIndex !== -1) {
    if (!/^\d+$/.test(s.slice(0, dashIndex))) return NaN;
    days = Number(s.slice(0, dashIndex));
    rest = s.slice(dashIndex + 1);
  }
  const parts = rest.split(':');
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return NaN;
  const nums = parts.map(Number);
  let seconds;
  if (nums.length === 3) seconds = nums[0] * 3600 + nums[1] * 60 + nums[2];
  else if (nums.length === 2) seconds = nums[0] * 60 + nums[1];
  else seconds = nums[0];
  if (!Number.isFinite(days) || days < 0) return NaN;
  return days * 86400 + seconds;
}

function unknownCensusError() {
  const error = new Error('Could not verify Microsoft Dev Tunnel host processes. Retry before changing tunnel state.');
  error.code = 'CTM_TUNNEL_CENSUS_UNKNOWN';
  return error;
}

// deps: { fs, path, boolFlag, pidIsRunning, setupDir, defaultExecFile,
//   loadManagedTunnelState, writeManagedTunnelState, managedStatePath }
// normalizeTunnelId / commandLooksLikeDevTunnelHost live HERE (moved from
// microsoft-dev-tunnel-setup.js) and are returned so that file can
// keep using them unchanged.
function createDevTunnelSingleton(deps) {
  const {
    fs,
    path,
    boolFlag,
    pidIsRunning,
    setupDir,
    defaultExecFile,
    loadManagedTunnelState,
    writeManagedTunnelState,
    managedStatePath,
  } = deps;
  const { createManagedTunnelLease } = require('./managed-tunnel-lease');
  const { withManagedTunnelLease } = createManagedTunnelLease({ fs, path, setupDir, boolFlag, probeOwner: deps.probeLeaseOwner });

  function commandHasHeaderPassthrough(commandLine) {
    const body = String(commandLine || '');
    return /--host-header(?:=|\s+)unchanged(?:\s|$)/.test(body)
      && /--origin-header(?:=|\s+)unchanged(?:\s|$)/.test(body);
  }

  // Moved verbatim from microsoft-dev-tunnel-setup.js: pure helpers the
  // census depends on, returned below so the setup module keeps re-using them.
  function normalizeTunnelId(value) {
    const id = String(value || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9-]{2,59}$/.test(id) ? id : '';
  }

  function commandLooksLikeDevTunnelHost(commandLine, tunnelId) {
    const id = normalizeTunnelId(tunnelId || '');
    const body = String(commandLine || '').trim();
    if (!id || !body || /[\\'"`]/.test(body)) return false;
    const argv = body.split(/\s+/);
    const executable = argv[0].split(/[\\/]/).pop();
    if (executable !== 'devtunnel' || argv[1] !== 'host' || !argv[2]) return false;
    return argv[2].toLowerCase() === id
      || new RegExp(`^${id}\\.[a-z][a-z0-9-]{0,31}$`, 'i').test(argv[2]);
  }

  function savedTupleMatchesTunnel(savedState, tunnelId) {
    const origin = savedState?.origin;
    const pid = savedState?.pid;
    return typeof origin === 'string'
      && !!origin.trim()
      && !/[\u0000-\u001f\u007f]/.test(origin)
      && !!normalizeOrigin(origin)
      && normalizeTunnelId(savedState?.tunnel_id || '') === normalizeTunnelId(tunnelId)
      && typeof pid === 'number'
      && Number.isSafeInteger(pid)
      && pid > 0;
  }

  async function inspectManagedTunnelProcess(state = {}, options = {}) {
    const pid = Number(state && state.pid);
    const pidRunning = pidIsRunning(pid);
    const base = {
      pid: Number.isFinite(pid) && pid > 0 ? pid : null,
      pid_running: pidRunning,
      running: false,
      process_verified: false,
      stale_pid: false,
      process_state: pidRunning ? 'unknown' : 'absent',
    };
    if (!pidRunning) return base;
    try {
      const result = await (options.execFile || defaultExecFile)('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8', timeout: options.processInspectTimeoutMs || 1500, maxBuffer: 64 * 1024,
      });
      const commandLine = String(result?.stdout || '').trim();
      const matches = commandLooksLikeDevTunnelHost(commandLine, state.tunnel_id);
      const headerPassthrough = matches && commandHasHeaderPassthrough(commandLine);
      return {
        ...base,
        running: matches,
        process_verified: matches,
        stale_pid: !matches,
        process_state: matches ? 'verified' : (commandLine ? 'unrelated' : 'absent'),
        header_passthrough: headerPassthrough,
        needs_restart_for_header_passthrough: matches && !headerPassthrough,
        process_command: commandLine.slice(0, 500),
      };
    } catch {
      return {
        ...base,
        process_state: 'unknown',
        process_error: 'Could not verify Microsoft Dev Tunnel process ownership. Retry before changing tunnel state.',
      };
    }
  }

  // Two calls, each proportional to the candidate hosts rather than to the
  // whole host: "pgrep -f 'devtunnel host'" names the candidate pids, then
  // "ps -o pid=,ppid=,etime=,command= -p <pids>" renders exactly those rows,
  // one process per line with the command as the remaining (space-containing)
  // tail. `devtunnel host` is a strict superset of what
  // commandLooksLikeDevTunnelHost accepts (argv[0] basename `devtunnel`,
  // argv[1] `host`); the per-line parse below stays the authority. Injectable
  // execFile; never runs real ps/pgrep outside production call sites.
  async function censusDevTunnelHosts(tunnelId, options = {}) {
    const platform = options.platform || process.platform;
    const trackedPid = Number(options.trackedPid);
    const hasTrackedPid = Number.isFinite(trackedPid) && trackedPid > 0;
    // win32 has no `pgrep` and no `ps`. ONE inventory read (the platform seam)
    // replaces both calls and is filtered by command text here; the POSIX two-call pgrep+ps
    // protocol below is unchanged.
    if (platform === 'win32') {
      const inventory = await (options.listProcesses || listProcesses)({ platform, run: options.run });
      const now = options.now ? options.now() : Date.now();
      const windowsHosts = [];
      for (const row of Array.isArray(inventory) ? inventory : []) {
        const command = String(row && row.command == null ? '' : row.command).trim();
        if (!command) continue;
        const pid = Number(row.pid);
        const ppid = Number(row.ppid);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) throw unknownCensusError();
        if (!commandLooksLikeDevTunnelHost(command, tunnelId)) continue;
        const startTimeMs = Number(row.startTimeMs);
        windowsHosts.push({
          pid,
          ppid,
          etimeSeconds: Number.isFinite(startTimeMs) ? Math.max(0, (now - startTimeMs) / 1000) : NaN,
          command,
          tracked: hasTrackedPid && pid === trackedPid,
        });
      }
      return windowsHosts;
    }
    const execFile = options.execFile || defaultExecFile;
    const timeout = options.censusTimeoutMs || 2000;
    let pidOutput = '';
    try {
      const result = await execFile('pgrep', ['-f', 'devtunnel host'], {
        encoding: 'utf8',
        timeout,
        maxBuffer: 64 * 1024,
      });
      pidOutput = String(result?.stdout || '');
    } catch (error) {
      // HANDLE: pgrep exits 1 with no stdout for "no process matched" -- a
      // proved-empty candidate set, not a census failure. Any other rejection
      // (exit 2/3, a signal, a spawn error) is unknown.
      if (error?.code === 1 && !String(error.stdout || '').trim()) return [];
      throw unknownCensusError();
    }
    const pids = pidOutput.split('\n').map((line) => line.trim()).filter(Boolean);
    // A candidate pid that is not a bare integer means pgrep answered with
    // something this parser cannot trust: fail closed rather than guess.
    for (const pid of pids) {
      if (!/^\d+$/.test(pid)) throw unknownCensusError();
    }
    if (!pids.length) return [];
    let stdout = '';
    try {
      const result = await execFile('ps', ['-o', 'pid=,ppid=,etime=,command=', '-p', pids.join(',')], {
        encoding: 'utf8',
        timeout,
        maxBuffer: 512 * 1024,
      });
      stdout = String(result?.stdout || '');
    } catch (error) {
      // HANDLE: every candidate exited between the two calls. macOS ps exits 1
      // with empty stdout when none of the -p pids exist -- a proved-empty
      // census, not unknown. Any other rejection is unknown.
      if (error?.code === 1 && !String(error.stdout || '').trim()) return [];
      throw unknownCensusError();
    }
    const hosts = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!match) throw unknownCensusError();
      const [, pidStr, ppidStr, etimeStr, cmd] = match;
      const pid = Number(pidStr);
      const ppid = Number(ppidStr);
      const etimeSeconds = parseEtimeToSeconds(etimeStr);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0
        || !Number.isFinite(etimeSeconds) || !cmd.trim()) throw unknownCensusError();
      if (!commandLooksLikeDevTunnelHost(cmd, tunnelId)) continue;
      hosts.push({
        pid,
        ppid,
        etimeSeconds,
        command: cmd,
        tracked: hasTrackedPid && pid === trackedPid,
      });
    }
    return hosts;
  }

  async function preflightDevTunnelHostCensus(tunnelId, savedState, options = {}) {
    if (!boolFlag('CTM_DEVTUNNEL_SINGLETON', true)) return [];
    const hosts = await censusDevTunnelHosts(tunnelId, {
      ...options,
      trackedPid: savedTupleMatchesTunnel(savedState, tunnelId) ? Number(savedState.pid) : null,
    });
    if (hosts.length && !(hosts.length === 1 && hosts[0].tracked
      && savedTupleMatchesTunnel(savedState, tunnelId))) {
      throw unknownCensusError();
    }
    return hosts;
  }

  // The single choke point: census the tunnel's host processes while holding
  // the managed lease. An empty census retains cold-spawn behavior. A
  // nonempty census is reusable only for one host matching the saved PID and
  // complete saved tunnel tuple; all other shapes fail closed.
  //
  // Returns { bypassed, adoptedPid, reaped, spawnNeeded, state }. "bypassed:
  // true" means CTM_DEVTUNNEL_SINGLETON is off -- callers must fall through
  // to the pre-split behavior unchanged. "spawnNeeded: true" means census
  // found zero live hosts for this tunnel id, so the caller's normal spawn
  // path should proceed.
  async function adoptOrReapTunnelHosts(state = {}, options = {}) {
    if (!boolFlag('CTM_DEVTUNNEL_SINGLETON', true)) {
      return { bypassed: true, adoptedPid: (state && state.pid) || null, reaped: [], spawnNeeded: false, state: state || null };
    }
    const tunnelId = normalizeTunnelId((state && state.tunnel_id) || options.tunnelId || '');
    if (!tunnelId) {
      return { bypassed: false, adoptedPid: null, reaped: [], spawnNeeded: true, state: state || null };
    }
    return withManagedTunnelLease(options, async (leasedOptions) => {
      options = leasedOptions;
      const persisted = loadManagedTunnelState(options) || state || {};
      const trackedPid = Number(persisted.pid) > 0 ? Number(persisted.pid) : null;
      const census = await censusDevTunnelHosts(tunnelId, { ...options, trackedPid });
      if (!census.length) {
        return { bypassed: false, adoptedPid: null, reaped: [], spawnNeeded: true, state: persisted };
      }
      if (!(census.length === 1 && census[0].tracked
        && savedTupleMatchesTunnel(persisted, tunnelId))) {
        throw unknownCensusError();
      }
      return {
        bypassed: false,
        adoptedPid: census[0].pid,
        reaped: [],
        spawnNeeded: false,
        state: persisted,
      };
    });
  }

  // Called from startMicrosoftDevTunnelHostAttempt BEFORE any spawn decision.
  // Returns the adopted managed-tunnel result object (spawn skipped) or null
  // when the caller should proceed with its normal spawn path.
  async function maybeAdoptDevTunnelHost(tunnelId, options = {}) {
    if (!boolFlag('CTM_DEVTUNNEL_SINGLETON', true)) return null;
    const existing = loadManagedTunnelState(options);
    if (!savedTupleMatchesTunnel(existing, tunnelId)) {
      const census = await censusDevTunnelHosts(tunnelId, options);
      if (census.length) throw unknownCensusError();
      return null;
    }
    const adoption = await adoptOrReapTunnelHosts({ ...existing, tunnel_id: tunnelId }, options);
    if (adoption.bypassed || adoption.spawnNeeded || !adoption.adoptedPid) return null;
    const adopted = adoption.state || existing;
    return {
      ...adopted,
      pid: adoption.adoptedPid,
      configured: true,
      running: true,
      started: false,
      adopted: true,
      state_path: managedStatePath(options),
    };
  }

  return { censusDevTunnelHosts, preflightDevTunnelHostCensus, adoptOrReapTunnelHosts, maybeAdoptDevTunnelHost, inspectManagedTunnelProcess, normalizeTunnelId, commandLooksLikeDevTunnelHost, withManagedTunnelLease };
}

module.exports = { createDevTunnelSingleton };
