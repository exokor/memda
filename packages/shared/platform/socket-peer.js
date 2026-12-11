'use strict';

// The OS half of
// the local browser proof: attribute a loopback TCP connection to the PROCESS at its far end, and walk
// that process's ancestry. This file is platform seam: every POSIX primitive it needs lives here, so no
// caller outside `packages/shared/platform/` spells `/proc/`, `lsof` or `ps` (platform-seam ratchet,
// patterns 9 and 15). It decides no policy — the caller (packages/ctm/lib/local-browser-proof.js) owns
// the loopback guard, the deadline, the env-marker / browser tables and the verdict.
//
// Two readers, one contract (the seam already draws this line in procfs.js/proc-info.js):
//   * Linux is SYNC and kernel-only — procfs.js's tcp{,6} tables name the client socket's inode,
//     procfs.js's fd scan names its owner, procfs.js's stat reader names each ancestor's parent, and two
//     small `/proc/<pid>/{exe,environ}` readers below name the executable and the environment. No child
//     process, no `lsof` (a stock Ubuntu rootfs has none — procfs.js's own header).
//   * darwin is ASYNC through the injected `run` (proc-info.js's execFile shape): `lsof` for the socket
//     owner, `ps` for the ancestry and the environment.
//
// The Linux pass is synchronous, so a caller's `Promise.race` deadline cannot PREEMPT a single pass —
// it can only abandon its result. That is deliberate: the pass is bounded by the process count and does
// no waiting, not by I/O latency (observed ≈72 ms over ~900 processes), so it finishes well
// inside the caller's 500 ms and the deadline is a backstop for the async darwin path, not a
// cancellation mechanism.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { PROC_ROOT, NET_TABLES, pidsForInodes, processParentPid } = require('./procfs');

// Ancestry bound: a chain longer than this is a loop or a pathological tree, and the verdict only reads
// the first few hops anyway.
const DEFAULT_MAX_HOPS = 64;
// One fact read (`ps` row, `ps -E` environment, `lsof` socket list) is a bounded local one-shot, the
// same budget proc-info.js uses for its own facts reads.
const EXEC_TIMEOUT_MS = 4000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;

/** Report a routed failure. Never throws. */
function report(stage, error) {
  try {
    console.warn(`[socket-peer] ${stage}: ${(error && (error.message || error.code)) || String(error)}`);
  } catch { /* expected: a logger that itself throws must not become the call's verdict */ }
}

/**
 * The async execFile runner the darwin path uses: `run(file, args, options) -> Promise<{stdout, stderr}>`,
 * rejecting on a non-zero exit. Same shape as proc-info.js's `defaultRun` (which is not exported, so a
 * caller that wants its own runner — a test, or a host that must go through a proxy — injects `run`).
 */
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

/** The port of a `/proc/net/tcp{,6}` address column (`0100007F:1F90`), or -1. */
function parseHexPort(address) {
  const text = String(address || '');
  const index = text.lastIndexOf(':');
  if (index < 0) return -1;
  const value = parseInt(text.slice(index + 1), 16);
  return Number.isInteger(value) ? value : -1;
}

/** True for a file-absent error — the one read failure that means "this table/entry does not exist". */
function isMissing(error) {
  return !!error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/**
 * The inode of the CLIENT socket row in one `/proc/net/tcp{,6}` table: its LOCAL port is the port the
 * peer connected FROM (the server's `socket.remotePort`) and its REMOTE port is the server's own
 * (`socket.localPort`). 0 when no row matches.
 */
function inodeForPorts(text, clientPort, serverPort) {
  const lines = String(text || '').split('\n');
  for (let index = 1; index < lines.length; index += 1) {
    const fields = lines[index].trim().split(/\s+/);
    if (fields.length < 10) continue;
    if (parseHexPort(fields[1]) !== clientPort) continue;
    if (parseHexPort(fields[2]) !== serverPort) continue;
    const inode = Number(fields[9]);
    if (Number.isSafeInteger(inode) && inode > 0) return inode;
  }
  return 0;
}

/** The client socket's inode across both kernel TCP tables (an IPv4-only host mounts only the first). */
function clientSocketInode({ readFileSync, procRoot, clientPort, serverPort }) {
  for (const table of NET_TABLES) {
    let text = '';
    try {
      text = String(readFileSync(path.join(procRoot, table), 'utf8'));
    } catch (error) {
      if (isMissing(error)) continue; // expected: an IPv4-only host, or a namespace without this table
      throw error; // a real read failure is a lookup failure, never "no socket"
    }
    const inode = inodeForPorts(text, clientPort, serverPort);
    if (inode > 0) return inode;
  }
  return 0;
}

/** `readlink /proc/<pid>/exe`, or '' when it cannot be read (an exited process, or one unreadable). */
function readProcExe(pid, { readlinkSync, procRoot }) {
  try { return String(readlinkSync(path.join(procRoot, String(pid), 'exe'))); } catch {
    return ''; // expected: an exited process, or one this user may not read
  }
}

/** The marker keys present in a raw NUL-separated environ blob. */
function envKeys(raw) {
  const keys = new Set();
  for (const entry of String(raw || '').split('\0')) {
    const eq = entry.indexOf('=');
    if (eq > 0) keys.add(entry.slice(0, eq));
  }
  return keys;
}

/** 'marker' | 'clean' for a key set; 'unreadable' is the caller's answer for a read that failed. */
function classifyKeys(keys, markers) {
  for (const marker of markers) {
    if (keys.has(marker)) return 'marker';
  }
  return 'clean';
}

/**
 * 'marker' | 'clean' | 'unreadable' for a process's `/proc/<pid>/environ`. `markers` is the caller's
 * table of agent-session environment keys (passed in so this seam owns no policy).
 */
function readProcEnv(pid, { readFileSync, procRoot, markers }) {
  let raw;
  try { raw = String(readFileSync(path.join(procRoot, String(pid), 'environ'), 'utf8')); } catch {
    return 'unreadable'; // expected: the environment is not readable — the policy cannot speak for this pid
  }
  return classifyKeys(envKeys(raw), markers);
}

/** One chain row from an already-resolved pid. */
function procRowLinux(pid, { readFileSync, readlinkSync, procRoot, markers }) {
  const exe = readProcExe(pid, { readlinkSync, procRoot });
  return {
    pid,
    ppid: processParentPid(pid, { readFileSync, procRoot }),
    exe,
    name: exe ? path.basename(exe) : '',
    env: readProcEnv(pid, { readFileSync, procRoot, markers }),
  };
}

/** The Linux attribution: client socket inode → owning pid → parent chain (owner first). Synchronous. */
function attributeLinux({ fsImpl, procRoot, clientPort, serverPort, selfPid, maxHops, markers }) {
  const inode = clientSocketInode({ readFileSync: fsImpl.readFileSync, procRoot, clientPort, serverPort });
  if (inode <= 0) return { ok: false, reason: 'socket_not_found' };

  const owners = pidsForInodes([inode], {
    readdirSync: fsImpl.readdirSync,
    readlinkSync: fsImpl.readlinkSync,
    procRoot,
  });
  const owner = owners.find((pid) => pid !== selfPid);
  if (!owner) return { ok: false, reason: 'socket_not_found' };

  const chain = [];
  let pid = owner;
  for (let hops = 0; hops < maxHops && Number.isInteger(pid) && pid > 0; hops += 1) {
    const row = procRowLinux(pid, {
      readFileSync: fsImpl.readFileSync,
      readlinkSync: fsImpl.readlinkSync,
      procRoot,
      markers,
    });
    chain.push(row);
    if (pid === 1) break;
    pid = row.ppid;
  }
  return { ok: true, pid: owner, chain };
}

/** The `{pid, cmd}` rows of `lsof ... -Fpc` output. */
function parseLsof(text) {
  const rows = [];
  let current = null;
  for (const line of String(text || '').split('\n')) {
    const tag = line.slice(0, 1);
    const value = line.slice(1);
    if (tag === 'p') {
      current = { pid: Number(value), cmd: '' };
      rows.push(current);
    } else if (tag === 'c' && current) {
      current.cmd = value;
    }
  }
  return rows.filter((row) => Number.isInteger(row.pid) && row.pid > 0);
}

/** One `{pid, ppid, comm}` row from `ps -o pid=,ppid=,comm= -p <pid>`, or null. */
function parsePsRow(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  const fields = trimmed.split(/\s+/);
  const pid = Number(fields[0]);
  const ppid = Number(fields[1]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const comm = fields.slice(2).join(' ');
  return { pid, ppid: Number.isInteger(ppid) && ppid >= 0 ? ppid : null, comm };
}

/**
 * 'marker' | 'clean' | 'unreadable' for `ps -E -o command= -p <pid>` output: no `NAME=` token at all
 * means the environment was not readable, so the policy cannot speak for that pid.
 */
function classifyDarwinEnv(text, markers) {
  const value = String(text || '');
  if (!/\b[A-Za-z_][A-Za-z0-9_]*=/.test(value)) return 'unreadable';
  for (const marker of markers) {
    if (new RegExp(`\\b${marker}=`).test(value)) return 'marker';
  }
  return 'clean';
}

/** One darwin chain row at `pid` (two `ps` reads), or null when `ps` printed no row. */
async function darwinRow(pid, { run, markers }) {
  const row = parsePsRow((await run('ps', ['-o', 'pid=,ppid=,comm=', '-p', String(pid)], {
    encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER,
  })).stdout);
  if (!row) return null;
  const envText = (await run('ps', ['-E', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER,
  })).stdout;
  return {
    pid: row.pid,
    ppid: row.ppid,
    exe: row.comm,
    name: row.comm ? path.basename(row.comm) : '',
    env: classifyDarwinEnv(envText, markers),
  };
}

/** The darwin attribution: lsof → owning pid → ps parent chain (owner first). */
async function attributeDarwin({ run, clientPort, selfPid, remoteAddress, maxHops, markers }) {
  const ipv6 = String(remoteAddress || '').includes(':');
  const hosts = ipv6 ? ['127.0.0.1', '[::1]'] : ['127.0.0.1'];
  let owner = 0;
  for (const host of hosts) {
    const { stdout } = await run('lsof', ['-nP', `-iTCP@${host}:${clientPort}`, '-sTCP:ESTABLISHED', '-Fpc'], {
      encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, maxBuffer: EXEC_MAX_BUFFER,
    });
    const pick = parseLsof(stdout).find((row) => row.pid !== selfPid);
    if (pick) { owner = pick.pid; break; }
  }
  if (!owner) return { ok: false, reason: 'socket_not_found' };

  const chain = [];
  let pid = owner;
  for (let hops = 0; hops < maxHops && Number.isInteger(pid) && pid > 1; hops += 1) {
    const row = await darwinRow(pid, { run, markers });
    if (!row) break;
    chain.push(row);
    pid = row.ppid;
  }
  return { ok: true, pid: owner, chain };
}

/**
 * Attribute a loopback TCP connection to its peer process and walk the peer's ancestry.
 *
 * Reasons: 'unsupported_platform' (neither linux nor darwin), 'socket_not_found' (no table row, or no
 * process holds it), 'lookup_failed' (a read failed, or a required option is missing). Never throws.
 *
 * @param {object} options
 * @param {number} options.clientPort  the peer's local port (the server's `socket.remotePort`)
 * @param {number} options.serverPort  this server's local port (the server's `socket.localPort`)
 * @param {string} [options.remoteAddress]
 * @param {number} [options.selfPid]   never returned as the owner
 * @param {string} [options.platform]
 * @param {object} [options.fs]        sync fs readers (linux): {readFileSync, readdirSync, readlinkSync}
 * @param {Function} [options.run]     async execFile runner (darwin)
 * @param {string} [options.procRoot]
 * @param {number} [options.maxHops]
 * @param {string[]} options.markers   agent-session environment keys; required
 * @returns {Promise<{ok:true,pid:number,chain:Array<object>}|{ok:false,reason:string}>}
 */
async function socketPeerChain(options = {}) {
  const {
    clientPort,
    serverPort,
    remoteAddress,
    selfPid,
    platform = process.platform,
    fs: fsImpl = fs,
    run = defaultRun,
    procRoot = PROC_ROOT,
    maxHops = DEFAULT_MAX_HOPS,
    markers,
  } = options;

  if (platform !== 'linux' && platform !== 'darwin') return { ok: false, reason: 'unsupported_platform' };
  const client = Number(clientPort);
  if (!Number.isInteger(client) || client <= 0) return { ok: false, reason: 'socket_not_found' };
  // Fail closed: without the caller's marker table the policy cannot be evaluated, and "cannot tell" is
  // never "allow" — so this is a lookup failure, not an empty marker list.
  if (!Array.isArray(markers)) {
    report('options', 'markers is required');
    return { ok: false, reason: 'lookup_failed' };
  }

  try {
    if (platform === 'linux') {
      return attributeLinux({ fsImpl, procRoot, clientPort: client, serverPort: Number(serverPort), selfPid, maxHops, markers });
    }
    return await attributeDarwin({ run, clientPort: client, selfPid, remoteAddress, maxHops, markers });
  } catch (error) {
    report('lookup', error);
    return { ok: false, reason: 'lookup_failed' };
  }
}

module.exports = {
  socketPeerChain,
  DEFAULT_MAX_HOPS,
};
