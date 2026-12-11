'use strict';

// The process
// inventory. One row per process; cwd is never present on win32, and no periodic
// sampler depends on this module.
//
// Node core only; every system call goes through the injected `run` (execFile shape).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const HANDOFF_DEADLINE_MS = 10_000;
const STATE_DEADLINE_MS = 2000;
// One process-facts read (one `ps` + one `lsof` on darwin) is a bounded local one-shot.
const FACTS_DEADLINE_MS = 5000;
const FACTS_MAX_BUFFER = 4 * 1024 * 1024;
// USER_HZ on Linux: the tick unit /proc/<pid>/stat counts utime/stime/starttime in.
const LINUX_CLOCK_TICKS = 100;

// One fixed, asynchronous PowerShell CIM query. It cannot return another process's working
// directory or open files, which is why the seam says so through capabilitiesOfProcInfo().
const CIM_SCRIPT = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,"
  + "@{n='Start';e={[DateTimeOffset]$_.CreationDate | ForEach-Object ToUnixTimeMilliseconds}},"
  + 'ExecutablePath,CommandLine | ConvertTo-Json -Compress';

const LISTEN_SCRIPT = 'Get-NetTCPConnection -State Listen -LocalPort $env:MEMDA_PORT | Select -Expand OwningProcess';

function defaultRun(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

// `ps -axo pid=,ppid=,lstart=,command=`: pid, ppid, then the five lstart fields, then the command.
function parsePsOutput(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    const parsedStart = Date.parse(match[3]);
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startTimeMs: Number.isNaN(parsedStart) ? null : parsedStart,
      exe: match[4].split(' ')[0],
      command: match[4],
    });
  }
  return rows;
}

function toArray(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function parseCimOutput(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text).trim() || '[]');
  } catch {
    return []; // expected: PowerShell wrote nothing (no processes readable)
  }
  return toArray(parsed).map((row) => ({
    pid: Number(row.ProcessId),
    ppid: Number(row.ParentProcessId),
    startTimeMs: row.Start === null || row.Start === undefined ? null : Number(row.Start),
    exe: row.ExecutablePath === undefined ? null : row.ExecutablePath,
    command: row.CommandLine === undefined ? null : row.CommandLine,
  }));
}

async function listProcesses({ platform = process.platform, run = defaultRun, timeoutMs = HANDOFF_DEADLINE_MS } = {}) {
  if (platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', CIM_SCRIPT], {
      windowsHide: true,
      timeout: timeoutMs,
    });
    return parseCimOutput(stdout);
  }
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,lstart=,command='], { timeout: timeoutMs });
  return parsePsOutput(stdout);
}

function uniq(numbers) {
  return [...new Set(numbers)];
}

function parseLsofOutput(text) {
  return uniq(String(text).split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0));
}

// `ss -ltnpH` rows: state, recv-q, send-q, local, peer, process. The local column carries the port.
function parseSsOutput(text, port) {
  const pids = [];
  for (const line of String(text).split('\n')) {
    const match = /:(\d+)\s/.exec(line);
    if (!match || Number(match[1]) !== Number(port)) continue;
    const users = /pid=(\d+)/g;
    let hit = users.exec(line);
    while (hit) {
      pids.push(Number(hit[1]));
      hit = users.exec(line);
    }
  }
  return uniq(pids);
}

function parseWindowsPids(text) {
  return uniq(String(text).split(/\s+/).map((token) => Number(token)).filter((pid) => Number.isInteger(pid) && pid > 0));
}

async function listeningPids(port, { platform = process.platform, run = defaultRun, env = process.env } = {}) {
  if (platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', LISTEN_SCRIPT], {
      windowsHide: true,
      env: { ...env, MEMDA_PORT: String(port) },
    });
    return parseWindowsPids(stdout);
  }
  if (platform === 'darwin') {
    const { stdout } = await run('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN', '-nP'], {});
    return parseLsofOutput(stdout);
  }
  const { stdout } = await run('ss', ['-ltnpH'], {});
  return parseSsOutput(stdout, port);
}

// ── Loopback peer attribution
// ──────────────────────────────────────────────────────────────────────────────────
// The darwin half of packages/ctm/lib/peer-process.js's loopback-peer attribution: `lsof` names
// the pid holding the CLIENT end of a loopback TCP connection, and `ps` names a pid's parent. The
// syscalls live HERE, in the seam, so the CTM
// daemon spells no POSIX primitive of its own. Linux needs neither (proc-info's caller walks
// /proc/net/tcp and /proc/<pid>/stat directly); these two are reached only on darwin.

// `lsof -Fp` prints one `p<pid>` field line per matching process, all other field lines starting with
// other letters. Pure. Not `parseLsofOutput` above, which reads the bare-number `-t` form.
function parseLsofFieldPids(text) {
  return uniq(String(text).split('\n')
    .map((line) => line.trim())
    .filter((line) => /^p\d+$/.test(line))
    .map((line) => Number(line.slice(1))));
}

/**
 * The pid at the CLIENT end of a loopback TCP connection whose client ephemeral port is `port`, on
 * darwin. `lsof` lists every process holding a socket on that port; the SERVER of the connection is
 * THIS process, and the caller is any other pid on that port ("pick the pid that is NOT this
 * process"). An empty list is `null`, never a throw — the caller degrades to `method:'none'`.
 *
 * @param {number} port the client's ephemeral port (`socket.remotePort`)
 * @param {{run?:Function, excludePid?:number, timeoutMs?:number}} [options]
 * @returns {Promise<number|null>}
 */
async function tcpPeerPid(port, { run = defaultRun, excludePid = process.pid, timeoutMs = FACTS_DEADLINE_MS } = {}) {
  const { stdout } = await run('lsof',
    ['-nP', `-iTCP@127.0.0.1:${Number(port)}`, '-sTCP:ESTABLISHED', '-Fp'],
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: FACTS_MAX_BUFFER });
  const pid = parseLsofFieldPids(stdout).find((candidate) => candidate !== Number(excludePid));
  return pid === undefined ? null : pid;
}

/**
 * The parent pid of `pid` on darwin (`ps -o ppid= -p <pid>`) — field 4 of the process's own `stat`
 * row, the same field procfs.js#processParentPid reads on Linux. A positive integer, or `null` when
 * the field cannot be read (a vanished pid, an empty row, a non-numeric reply — never pid 0, the
 * scheduler). A launch failure REJECTS (the caller ends the ancestor walk).
 *
 * @param {number} pid
 * @param {{run?:Function, timeoutMs?:number}} [options]
 * @returns {Promise<number|null>}
 */
async function processParentPidDarwin(pid, { run = defaultRun, timeoutMs = STATE_DEADLINE_MS } = {}) {
  const { stdout } = await run('ps', ['-o', 'ppid=', '-p', String(pid)],
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 });
  const ppid = Number(String(stdout == null ? '' : stdout).trim());
  return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

// Every transitive child of pid, from one inventory read. Used by boot-time orphan reaping.
async function descendantsOf(pid, opts = {}) {
  const rows = await listProcesses(opts);
  const byParent = new Map();
  for (const row of rows) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row.pid);
  }
  const found = [];
  const queue = [...(byParent.get(Number(pid)) || [])];
  const seen = new Set();
  while (queue.length > 0) {
    const next = queue.shift();
    if (seen.has(next)) continue;
    seen.add(next);
    found.push(next);
    queue.push(...(byParent.get(next) || []));
  }
  return found;
}

// A `stat` row cut at its LAST ')': the comm field may contain spaces and parentheses, so only the
// tokens after the final ')' are safe. Token 0 is field 3 (state), token 2 is field 5 (pgrp), token 11/12
// are utime/stime (fields 14/15) and token 19 is starttime (field 22). Null for anything that is not one.
function statTail(raw) {
  const text = String(raw || '');
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  return text.slice(close + 1).trim().split(/\s+/);
}

// One process's state letter and its lifetime-average CPU share, over `statTail`.
function parseLinuxStat(raw) {
  const tail = statTail(raw);
  if (!tail) return null;
  return {
    stat: String(tail[0] || ''),
    cpuTicks: (Number(tail[11]) || 0) + (Number(tail[12]) || 0),
    startTicks: Number(tail[19]) || 0,
  };
}

// An OPAQUE, exact identity token for WHEN a process started, so a pid reused between a claim and
// its later verification is refused. Two kinds, never compared across kinds: `ticks:<n>` (Linux
// field 22 starttime, in clock ticks since boot -- raw ticks and never epoch ms, because
// /proc/stat's btime moves when the clock is adjusted) and `lstart:<epoch seconds>` (darwin
// `ps -o lstart=`). null when the field cannot be read -- a value is never invented.
function ticksToken(raw) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  return /^\d+$/.test(text) ? `ticks:${text}` : null;
}

function lstartToken(value) {
  const parsed = Date.parse(String(value || '').trim());
  return Number.isNaN(parsed) ? null : `lstart:${Math.floor(parsed / 1000)}`;
}

// The per-process reading the screen's "which side lost the keys" rows decorate: `{ stat, cpuPct }`.
// One async read, no child process on Linux (/proc/<pid>/stat directly, the same reason
// listProcesses avoids a sampler); darwin asks ps once through the injected `run`. Never throws --
// an unreadable, exited or unsupported pid is an empty reading, not an error.
async function processState(pid, { platform = process.platform, readFile = fs.promises.readFile, run = defaultRun } = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return { stat: '', cpuPct: 0 };
  try {
    if (platform === 'darwin') {
      const { stdout } = await run('ps', ['-o', 'stat=,pcpu=', '-p', String(numericPid)], {
        encoding: 'utf8',
        timeout: STATE_DEADLINE_MS,
        maxBuffer: 64 * 1024,
      });
      const [stat = '', cpuPct = ''] = String(stdout || '').trim().split(/\s+/);
      return { stat, cpuPct: Number(cpuPct) || 0 };
    }
    if (platform !== 'linux') return { stat: '', cpuPct: 0 };
    const raw = await readFile(`/proc/${numericPid}/stat`, 'utf8');
    const parsed = parseLinuxStat(raw);
    if (!parsed) return { stat: '', cpuPct: 0 };
    const elapsedSec = os.uptime() - parsed.startTicks / LINUX_CLOCK_TICKS;
    const cpuPct = elapsedSec > 0
      ? Math.round(((parsed.cpuTicks / LINUX_CLOCK_TICKS) / elapsedSec) * 1000) / 10
      : 0;
    return { stat: parsed.stat, cpuPct };
  } catch (error) {
    void error; // expected: a collected pid (ENOENT) or an unreadable /proc entry is "no reading", never a thrown row
    return { stat: '', cpuPct: 0 };
  }
}

// One process's process-group id (pgrp, field 5 of `stat`) — the boundary launchd kills a job's group
// by. One async read on Linux (/proc/<pid>/stat through the shared parseLinuxStat, no child process);
// darwin asks `ps -o pgid= -p <pid>` once through the injected `run`; win32 has no POSIX process group.
// Never throws -- an exited, malformed or unsupported pid is a classified reason, not an error.
async function processGroupId(pid, { platform = process.platform, readFile = fs.promises.readFile, run = defaultRun, timeoutMs = STATE_DEADLINE_MS } = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return { ok: false, pgid: null, reason: 'bad_pid' };
  if (platform === 'win32') return { ok: false, pgid: null, reason: 'unsupported' };
  if (platform === 'linux') {
    try {
      const tail = statTail(await readFile(`/proc/${numericPid}/stat`, 'utf8'));
      const pgid = tail ? Number(tail[2]) : NaN;
      if (!Number.isInteger(pgid) || pgid <= 0) return { ok: false, pgid: null, reason: 'parse_failed' };
      return { ok: true, pgid, reason: null };
    } catch (error) {
      return { ok: false, pgid: null, reason: `read_failed: ${String((error && error.message) || error).slice(0, 80)}` };
    }
  }
  let pending;
  try {
    pending = run('ps', ['-o', 'pgid=', '-p', String(numericPid)], { encoding: 'utf8', timeout: timeoutMs });
  } catch (error) {
    return { ok: false, pgid: null, reason: `exec_threw: ${String((error && error.message) || error).slice(0, 80)}` };
  }
  try {
    const { stdout } = await pending;
    const pgid = Number.parseInt(String(stdout || '').trim(), 10);
    if (!Number.isInteger(pgid) || pgid <= 0) return { ok: false, pgid: null, reason: 'parse_failed' };
    return { ok: true, pgid, reason: null };
  } catch (error) {
    return { ok: false, pgid: null, reason: `exec_failed: ${String((error && (error.code ?? error.message)) || error).slice(0, 80)}` };
  }
}

// ── other-process identity facts ──────────────────────────────
// ONE other process's identity facts — `{ uid, ppid, argv, cwd }` — for a lead CTM did not start,
// whose claim about its own process has to be verified before anything reads it. This is the reader
// `proc-info` owns for both patterns (`ps`/`lsof` and `/proc`): Linux reads the kernel's own
// `/proc/<pid>/{status,stat,cmdline,cwd}` entries asynchronously (no child process); darwin asks `ps`
// once and `lsof` once through the injected `run`, the same runner `listProcesses` uses. `null` means
// "no such process" (a vanished pid); a throw means an unreadable read. Any other platform throws with
// `code: 'platform_unsupported'` — never a fabricated row.
// Reads `/proc/<pid>/…` the way processState/processGroupId above do (no procfs.js require: that
// module would join proc-info's test reach and become a reach hub -- test-reach-lint).
async function readProcessFactsLinux(pid, { readFile = fs.promises.readFile, readlink = fs.promises.readlink, procRoot = null } = {}) {
  const base = procRoot ? path.join(procRoot, String(pid)) : `/proc/${pid}`;
  let status;
  try {
    status = String(await readFile(path.join(base, 'status'), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // no such process
    throw error;
  }
  const uidMatch = /^Uid:\s+(\d+)/m.exec(status);
  if (!uidMatch) return null;
  const [stat, cmdline, cwd] = await Promise.all([
    readFile(path.join(base, 'stat'), 'utf8'),
    readFile(path.join(base, 'cmdline'), 'utf8'),
    readlink(path.join(base, 'cwd')),
  ]);
  // The comm field may contain spaces and parens; `statTail` cuts at the LAST ')', so token 0 is field
  // 3 (state) and token 1 is field 4 (ppid). Token 19 is field 22 (starttime).
  const tail = statTail(stat);
  if (!tail) return null;
  return {
    uid: Number(uidMatch[1]),
    ppid: Number(tail[1]),
    argv: String(cmdline).split('\u0000').filter((part) => part.length > 0),
    cwd: String(cwd),
    startTime: ticksToken(tail[19]),
  };
}

async function readProcessFactsDarwin(pid, run) {
  // `ps -o uid=,ppid=,lstart=,args= -p <pid>`: two numeric columns, then the five fixed lstart
  // fields, then the command line (which may carry spaces, so only the leading columns are split
  // off). LC_ALL=C pins ps's own month/day spellings so `Date.parse` reads them the same way on
  // every host. lstart is one-second granularity -- enough to separate a naming from a later reuse.
  const ps = await run('ps', ['-o', 'uid=,ppid=,lstart=,args=', '-p', String(pid)], {
    encoding: 'utf8', timeout: FACTS_DEADLINE_MS, maxBuffer: FACTS_MAX_BUFFER, env: { ...process.env, LC_ALL: 'C' },
  });
  const row = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(String(ps && ps.stdout ? ps.stdout : '').trim());
  if (!row) return null; // no such process (ps printed no row for the pid)
  const lsof = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
    encoding: 'utf8', timeout: FACTS_DEADLINE_MS, maxBuffer: FACTS_MAX_BUFFER,
  });
  const cwdLine = String(lsof && lsof.stdout ? lsof.stdout : '').split('\n').find((line) => line.startsWith('n'));
  return {
    uid: Number(row[1]),
    ppid: Number(row[2]),
    argv: row[4].trim().split(/\s+/),
    cwd: cwdLine ? cwdLine.slice(1) : '',
    startTime: lstartToken(row[3]),
  };
}

async function readProcessFacts(pid, { platform = process.platform, run = defaultRun, readFile = fs.promises.readFile, readlink = fs.promises.readlink, procRoot = null } = {}) {
  const numericPid = Number(pid);
  if (platform === 'linux') {
    return Number.isInteger(numericPid) && numericPid > 0 ? readProcessFactsLinux(numericPid, { readFile, readlink, procRoot }) : null;
  }
  if (platform === 'darwin') {
    return Number.isInteger(numericPid) && numericPid > 0 ? readProcessFactsDarwin(numericPid, run) : null;
  }
  const error = new Error(`readProcessFacts: unsupported platform ${platform}`);
  error.code = 'platform_unsupported';
  throw error;
}

// A SYNCHRONOUS start-time token, for the ONE caller that must name an
// outside-CTM lead inside a synchronous pass — packages/agent/llm/external-lead-identity.js runs in the MCP
// stdio proxy, whose per-message caller-context hook is synchronous. Same token shape as
// `readProcessFacts().startTime`: Linux reads `/proc/<pid>/stat` field 22 directly (no child
// process), darwin asks `ps -o lstart=` once. Syscalls live HERE, in the seam, so no caller spells
// a POSIX primitive of its own. Never throws: a vanished pid, an unreadable entry and an
// unsupported platform are all null — a token is never invented.
function readProcessStartTimeSync(pid, { platform = process.platform, readFileSync = fs.readFileSync, execFileSync: runSync = execFileSync } = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return null;
  try {
    if (platform === 'linux') {
      const tail = statTail(readFileSync(`/proc/${numericPid}/stat`, 'utf8'));
      return tail ? ticksToken(tail[19]) : null;
    }
    if (platform === 'darwin') {
      const stdout = runSync('ps', ['-o', 'lstart=', '-p', String(numericPid)], {
        encoding: 'utf8', timeout: FACTS_DEADLINE_MS, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' },
      });
      return lstartToken(String(stdout || '').trim());
    }
    return null;
  } catch {
    return null; /* expected: a collected pid or an unreadable /proc entry is "no token", never a fabricated one */
  }
}

// The ASYNC twin of readProcessStartTimeSync, for a caller that checks other processes inside a loop
// that must not block (packages/agent/llm/usage-delivery.js orphan recovery). Same token shape and the same
// sources: Linux `/proc/<pid>/stat` field 22 (no child process), darwin `ps -o lstart=` once through
// the injected `run`. Never throws: a vanished pid, an unreadable entry and an unsupported platform
// are all null -- a token is never invented.
async function readProcessStartTime(pid, { platform = process.platform, readFile = fs.promises.readFile, run = defaultRun } = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return null;
  try {
    if (platform === 'linux') {
      const tail = statTail(await readFile(`/proc/${numericPid}/stat`, 'utf8'));
      return tail ? ticksToken(tail[19]) : null;
    }
    if (platform === 'darwin') {
      const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(numericPid)], {
        encoding: 'utf8', timeout: FACTS_DEADLINE_MS, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' },
      });
      return lstartToken(String(stdout || '').trim());
    }
    return null;
  } catch (error) {
    void error; // expected: a collected pid (ps exits 1, /proc ENOENT) is "no token", never a fabricated one
    return null;
  }
}

// This boot's identity (Linux `/proc/sys/kernel/random/boot_id`), so a `ticks:` start token -- clock
// ticks since boot -- can be told apart from the same tick count in an EARLIER boot (a container or VM
// boots the same way every time, so pid and tick count can both repeat). darwin's `lstart:` token is
// an absolute time and needs none. null when unreadable or not Linux.
function readBootIdSync({ platform = process.platform, readFileSync = fs.readFileSync } = {}) {
  if (platform !== 'linux') return null;
  try {
    const text = String(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return /^[0-9a-f-]{8,64}$/i.test(text) ? text : null;
  } catch {
    return null; /* expected: a restricted /proc has no boot id -- "unknown", never invented */
  }
}

// What this platform's inventory can answer. Every consumer asks here, never by sniffing the OS.
function capabilitiesOfProcInfo({ platform = process.platform } = {}) {
  const posix = platform !== 'win32';
  return { cwd: posix, openFiles: posix, pgid: posix };
}

// Seam entries for a caller that brings its OWN launcher (a brokered execFile, a promisified
// execFile, a test stub) but must not spell the POSIX program name itself.
// Args, options and the callback pass
// through unchanged, and the launcher's own return value (a child, or a promise) is returned, so a
// callback launcher and a promise launcher both work.
function launchPs(launch, args, options, callback) {
  return callback === undefined ? launch('ps', args, options) : launch('ps', args, options, callback);
}

function launchLsof(launch, args, options, callback) {
  return callback === undefined ? launch('lsof', args, options) : launch('lsof', args, options, callback);
}

module.exports = {
  CIM_SCRIPT,
  LISTEN_SCRIPT,
  parsePsOutput,
  parseCimOutput,
  parseSsOutput,
  parseLinuxStat,
  parseLsofFieldPids,
  tcpPeerPid,
  processParentPidDarwin,
  processState,
  processGroupId,
  readProcessFacts,
  readProcessStartTimeSync,
  readProcessStartTime,
  readBootIdSync,
  listProcesses,
  listeningPids,
  descendantsOf,
  capabilitiesOfProcInfo,
  launchPs,
  launchLsof,
};
