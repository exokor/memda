'use strict';

// The TOOL-FREE half of the process inventory.
//
// `proc-info.js` beside this file answers "which processes exist / who owns this port" by RUNNING a
// program (`ps`, `ss`, `lsof`, PowerShell) through an injected async `run`. That is portable, and it is
// still the answer on macOS and win32. On Linux it is not enough: a stock Ubuntu rootfs ships no `lsof`
// at all, and `spawnSync lsof ENOENT` used to BECOME the verdict --
// `create-memda status` printed "Memda is not running" for a service that was answering 200,
// `create-memda stop` died on the raw ENOENT, and a second install on a healthy installation ended
// `failed-before-activation`, exit 1.
//
// Linux answers both questions from the kernel's OWN interfaces instead, which exist on every supported
// distribution: the tcp{,6} tables name a LISTENing port's socket inode, the per-process fd tables name
// its owner, and the per-process stat column carries liveness. Synchronous, Node core only, no child
// process — and every reader is injectable, so a caller's test runs against a fixture root and never
// the host's procfs.
//
// Contract, and how it differs from `proc-info.js`: that module is ASYNC and injects `run` (execFile
// shape); this one is SYNC and injects the fs readers. A caller needs one or the other, never both.

const fs = require('node:fs');
const path = require('node:path');

// The one place this seam spells the kernel interface it reads: the platform-seam ratchet counts a
// `/proc/...` literal outside `packages/shared/platform`, and a kernel interface belongs to the seam.
const PROC_ROOT = '/proc';
// The kernel's two TCP tables, below the procfs root. A namespace or kernel without IPv6 mounts no
// second one, and an unreadable table is never an error (see listenInodes).
const NET_TABLES = Object.freeze([path.join('net', 'tcp'), path.join('net', 'tcp6')]);
// include/net/tcp_states.h's TCP_LISTEN, as the tables' `st` column spells it.
const TCP_STATE_LISTEN = '0A';

/** The port as a positive integer, or null for anything that cannot be one (never throws). */
function validPort(port) {
  const value = Number(port);
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : null;
}

/**
 * The socket INODES in TCP LISTEN on `port`. Column 1 of a `tcp{,6}` row is `address:port` in the
 * kernel's own hex (the port zero-padded to four digits), column 3 the state, column 9 the inode.
 * An unreadable or absent table contributes no rows — the other one still answers.
 */
function listenInodes(port, { readFileSync = fs.readFileSync, procRoot = PROC_ROOT } = {}) {
  const value = validPort(port);
  if (value === null) return [];
  const wanted = value.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const table of NET_TABLES) {
    let text = '';
    try {
      text = String(readFileSync(path.join(procRoot, table), 'utf8'));
    } catch {
      continue; // expected: an IPv4-only host, an absent procfs, or a namespace without this table
    }
    const lines = text.split('\n');
    // Row 0 is the column header; every later row is `sl local_address rem_address st ... inode ...`.
    for (let index = 1; index < lines.length; index += 1) {
      const fields = lines[index].trim().split(/\s+/);
      if (fields.length < 10 || String(fields[3]).toUpperCase() !== TCP_STATE_LISTEN) continue;
      const local = String(fields[1]);
      if (local.slice(local.lastIndexOf(':') + 1).toUpperCase() !== wanted) continue;
      const inode = Number(fields[9]);
      if (Number.isSafeInteger(inode) && inode > 0) inodes.add(inode);
    }
  }
  return [...inodes];
}

/**
 * The pids holding one of `inodes` open, from the per-process fd tables' `socket:[N]` links. A process
 * whose fd table this user may not read (another user's, or one that exited mid-walk) contributes
 * nothing, and an unreadable procfs root is an empty inventory — never a throw.
 */
function pidsForInodes(inodes, { readdirSync = fs.readdirSync, readlinkSync = fs.readlinkSync, procRoot = PROC_ROOT } = {}) {
  const wanted = new Set(inodes);
  if (wanted.size === 0) return [];
  let entries;
  try { entries = readdirSync(procRoot); } catch {
    return []; // an unreadable procfs is an empty inventory, never a crashed stop
  }
  const pids = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const fdDir = path.join(procRoot, entry, 'fd');
    let fds;
    try { fds = readdirSync(fdDir); } catch {
      continue; // expected: another user's process, or one that exited — its fds are not ours to read
    }
    for (const fd of fds) {
      let target;
      try { target = String(readlinkSync(path.join(fdDir, fd))); } catch {
        continue; // expected: the descriptor closed between the readdir and the readlink
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && wanted.has(Number(match[1]))) { pids.push(Number(entry)); break; }
    }
  }
  return pids;
}

/** The pids listening on `port`: `listenInodes` then `pidsForInodes`, over one injected reader set. */
function listenerPids(port, options = {}) {
  return pidsForInodes(listenInodes(port, options), options);
}

/**
 * The process state letter from its own `stat` row — the field `ps -o stat=` prints, without procps.
 * The row reads `pid (comm) state ...`, and `comm` may contain spaces and parentheses, so it is split
 * at its LAST ')'. A missing row is '' ("cannot tell"), never a guess.
 */
function processState(pid, { readFileSync = fs.readFileSync, procRoot = PROC_ROOT } = {}) {
  try {
    const text = String(readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8'));
    return text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/)[0] || '';
  } catch {
    return ''; // expected: no stat row — the process is gone
  }
}

/**
 * A process's own `ns/pid` namespace link, as the kernel spells it (`pid:[<inode>]`), or `null`.
 * Two processes compare these to decide whether a pid means the same thing to both: a stamp written
 * in one pid namespace names a process the OTHER namespace cannot resolve, so a reader that only has
 * the target string must treat two different ones as "cannot judge by pid". `pid` may be the literal
 * 'self'. An absent or unreadable entry (a non-Linux host, or a pid that is gone) is `null`.
 */
function pidNamespace(pid = 'self', { readlinkSync = fs.readlinkSync, procRoot = PROC_ROOT } = {}) {
  try {
    return String(readlinkSync(path.join(procRoot, String(pid), 'ns', 'pid'))).trim();
  } catch {
    return null; // expected: no procfs entry — another platform, or the pid is gone
  }
}

/**
 * The process START TIME — field 22 of its own `stat` row — the one value that tells a LIVE pid from
 * a REUSED one. The row reads `pid (comm) state ...`, and `comm` may itself contain spaces and
 * parentheses (so it cannot be split on whitespace), so everything up to the LAST `)` is dropped
 * first; the remaining tokens then start at field 3, making field 22 the one at index 19. A missing
 * row, or one with no `)`, is `null` ("cannot tell"), never a guess.
 */
function processStartTime(pid, { readFileSync = fs.readFileSync, procRoot = PROC_ROOT } = {}) {
  let text;
  try {
    text = String(readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8'));
  } catch {
    return null; // expected: no stat row — the process is gone
  }
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  return fields[19] || null; // field 22, 0-indexed from field 3
}

/**
 * The PARENT pid — field 4 of the process's own `stat` row — the field `ps -o ppid=` prints, without
 * procps. Parsed exactly like `processStartTime` above: `comm` may contain spaces and parentheses, so
 * everything up to the LAST `)` is dropped first, which makes the remaining tokens start at field 3
 * and ppid (field 4) the one at index 1. An integer >= 0, or `null` for anything that cannot be one
 * (a missing row, a row with no `)`, or a field that does not parse) — never a throw, never a guess.
 */
function processParentPid(pid, { readFileSync = fs.readFileSync, procRoot = PROC_ROOT } = {}) {
  let text;
  try {
    text = String(readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8'));
  } catch {
    return null; // expected: no stat row — the process is gone
  }
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]); // field 4, 0-indexed from field 3
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/**
 * The cgroup v2 `0::` line of a process's own `cgroup` file. The unified-hierarchy line is the only one
 * that names the unit/scope a process actually sits in, so callers compare two of these to decide
 * whether a host is inside CTM's own unit or in a scope of its own. `pid` may be the literal 'self'.
 * An absent or unreadable entry, or a reply with no `0::` line, is `null` ("cannot tell"), never a throw.
 */
function cgroupLine(pid, { readFileSync = fs.readFileSync, procRoot = PROC_ROOT } = {}) {
  try {
    const text = String(readFileSync(path.join(procRoot, String(pid), 'cgroup'), 'utf8'));
    const line = text.split('\n').find((candidate) => candidate.startsWith('0::'));
    return line ? line.trim() : null;
  } catch {
    return null; // expected: no cgroup entry — the process is gone or the file is unreadable
  }
}

/**
 * Is the process's fd table non-empty? FAIL-CLOSED: an unreadable table answers true, because a table
 * this user cannot read is not evidence that the process is gone.
 */
function hasOpenFiles(pid, { readdirSync = fs.readdirSync, procRoot = PROC_ROOT } = {}) {
  try {
    return readdirSync(path.join(procRoot, String(pid), 'fd')).length > 0;
  } catch {
    return true; // REPORT via fail-closed: "cannot tell" is never "it is gone"
  }
}

/**
 * The directory listing THIS process's open fds: procfs on Linux, the fdescfs mount on darwin, null
 * elsewhere. One readdir of it counts fds without a child process. Pure:
 * names a path, opens nothing.
 */
function selfFdDir(platform = process.platform, { procRoot = PROC_ROOT } = {}) {
  if (platform === 'linux') return path.join(procRoot, 'self', 'fd');
  if (platform === 'darwin') return path.join('/dev', 'fd');
  return null;
}

/** The procfs link naming what fd `fd` of this process points at (Linux only; null elsewhere). */
function selfFdLink(fd, platform = process.platform, { procRoot = PROC_ROOT } = {}) {
  return platform === 'linux' ? path.join(procRoot, 'self', 'fd', String(fd)) : null;
}

module.exports = {
  PROC_ROOT,
  selfFdDir,
  selfFdLink,
  NET_TABLES,
  TCP_STATE_LISTEN,
  listenInodes,
  pidsForInodes,
  listenerPids,
  processState,
  pidNamespace,
  processStartTime,
  processParentPid,
  cgroupLine,
  hasOpenFiles,
};
