'use strict';

// One holder snapshot per run, plus a fresh reading before every
// removal (re-checked at act time). Linux reads /proc/<pid>/cwd and /proc/<pid>/fd/*
// (O(processes), no tree walk); darwin runs `lsof -nP -F pcn` once. A path is held
// when any target equals it or lies under it.
//
// Every entry also carries the holder's identity -- `{target, pid, comm}` -- so the
// report can name the leftover holder (e.g. an orphan `tail`) instead of just saying
// "held". Linux reads /proc/<pid>/comm; darwin takes lsof's `c` field.
//
// Fail closed: an agent sandbox shows ~5 processes in /proc, so a scan there
// wrongly finds no holder. `ok` is false when the Linux scan sees fewer than
// MIN_VISIBLE_PIDS, or lsof exits non-zero / times out. The caller exits 3 under
// --apply and removes nothing.

const fs = require('node:fs');
const path = require('node:path');

const { execFileSync } = require('node:child_process');

// A real host shows hundreds of pids; a bubblewrap sandbox shows ~5. Below this,
// the scan is not trustworthy and --apply refuses.
const MIN_VISIBLE_PIDS = 20;
const LSOF_TIMEOUT_MS = 30_000;
// A Linux /proc scan is cheap; within this age the act-time check may reuse one.
const FRESH_REUSE_MS = 5_000;
// Report detail: how many holders to name per held path.
const HOLDER_DETAIL_LIMIT = 5;

/** A `(deleted)` suffix on a /proc readlink target is not part of the path. */
function stripDeletedSuffix(target) {
  return target.replace(/ \(deleted\)$/, '');
}

/**
 * isHeld(absPath) over a fixed target list, verbatim: "A path is held if any
 * target equals it or starts with path + '/'". The direction matters and is deliberately
 * one-way: a process *inside* the tree holds it, but a process merely sitting in an
 * ancestor of it (a shell in the repo root, a daemon in $HOME) does NOT -- otherwise
 * every worktree under $HOME would be held forever. `holdersFor` below uses the same rule.
 */
function makeIsHeld(targets) {
  return function isHeld(absPath) {
    const wanted = path.resolve(absPath);
    const wantedPrefix = `${wanted}${path.sep}`;
    return targets.some((target) => target === wanted || target.startsWith(wantedPrefix));
  };
}

/**
 * Build the holder predicates over a fixed `{target, pid, comm}` entry list.
 *
 * `isHeld(p)` is the gate (a target equals `p` or lies under it). `holdersFor(p)`
 * names the first HOLDER_DETAIL_LIMIT holders whose own target is `p` or lies under it --
 * those are the processes whose cwd/fd keeps `p` alive, which is the actionable half of
 * "held".
 */
function makeHolders(entries) {
  const targets = entries.map((entry) => entry.target);
  return {
    isHeld: makeIsHeld(targets),
    holdersFor(absPath, limit = HOLDER_DETAIL_LIMIT) {
      const wanted = path.resolve(absPath);
      const wantedPrefix = `${wanted}${path.sep}`;
      const out = [];
      const seen = new Set();
      for (const entry of entries) {
        if (entry.target !== wanted && !entry.target.startsWith(wantedPrefix)) continue;
        if (seen.has(entry.pid)) continue;
        seen.add(entry.pid);
        out.push({ pid: entry.pid, comm: entry.comm });
        if (out.length >= limit) break;
      }
      return out;
    },
    targets,
    entries,
  };
}

/** An `ok:false` snapshot with no entries (a scan that must not be trusted). */
function failedSnapshot(reason, extra = {}) {
  return { ok: false, pids: 0, reason, ...makeHolders([]), ...extra };
}

/** Linux: /proc/<pid>/comm, empty on EACCES/ESRCH. */
function readComm(pidDir) {
  try {
    return fs.readFileSync(path.join(pidDir, 'comm'), 'utf8').trim();
  } catch {
 // expected: the process exited, or it is another user's -- no comm is fine.
    return null;
  }
}

/** Linux: read /proc/<pid>/cwd and /proc/<pid>/fd/* readlinks (EACCES/ENOENT skipped). */
function procHolders(procDir = '/proc') {
  let names;
  try {
    names = fs.readdirSync(procDir);
  } catch (error) {
    return failedSnapshot(`proc-unreadable:${error.code || 'error'}`);
  }
  const entries = [];
  let pids = 0;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    pids += 1;
    const pidDir = path.join(procDir, name);
    const pid = Number(name);
    const comm = readComm(pidDir);
    const cwd = readlinkOrNull(path.join(pidDir, 'cwd'));
    if (cwd) entries.push({ target: cwd, pid, comm });
    let fds;
    try {
      fds = fs.readdirSync(path.join(pidDir, 'fd'));
    } catch {
 // expected: EACCES/ESRCH on another user's or a gone process -- skip it.
      continue;
    }
    for (const fd of fds) {
      const link = readlinkOrNull(path.join(pidDir, 'fd', fd));
      if (link) entries.push({ target: link, pid, comm });
    }
  }
  const ok = pids >= MIN_VISIBLE_PIDS;
  return { ok, pids, reason: ok ? undefined : 'too-few-pids', ...makeHolders(entries) };
}

function readlinkOrNull(target) {
  try {
    return stripDeletedSuffix(fs.readlinkSync(target));
  } catch {
 // expected: EACCES/ENOENT on a /proc link -- not a holder signal.
    return null;
  }
}

/** macOS: one `lsof -nP -F pcn` (field output: `p<pid>`, `c<comm>`, `n<name>` lines). */
function lsofHolders(exec) {
  const run = exec || ((file, args, options) => execFileSync(file, args, { encoding: 'utf8', ...options }));
  let out;
  try {
    out = run('lsof', ['-nP', '-F', 'pcn'], { timeout: LSOF_TIMEOUT_MS });
  } catch (error) {
    return failedSnapshot(`lsof-failed:${error.code || 'error'}`);
  }
  const entries = [];
  const pids = new Set();
  let pid = null;
  let comm = null;
  for (const line of String(out).split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1).trim());
      pids.add(line.slice(1).trim());
    } else if (line.startsWith('c')) {
      comm = line.slice(1).trim() || null;
    } else if (line.startsWith('n')) {
      entries.push({ target: line.slice(1).trim(), pid, comm });
    }
  }
  return { ok: true, pids: pids.size, ...makeHolders(entries) };
}

/**
 * @param {{platform?: string, exec?: Function, procDir?: string}} [options]
 * @returns {{ok: boolean, pids: number, reason?: string, isHeld: (p: string) => boolean,
 * holdersFor: (p: string, limit?: number) => Array<{pid: number, comm: string|null}>,
 * targets: string[], entries: Array<{target: string, pid: number, comm: string|null}>}}
 */
function snapshotHolders({ platform = process.platform, exec, procDir = '/proc' } = {}) {
  if (platform === 'linux') return procHolders(procDir);
  if (platform === 'darwin') return lsofHolders(exec);
  return failedSnapshot(`unsupported-platform:${platform}`);
}

/**
 * A source of holder readings. `initial()` is the run-start snapshot; `next()`
 * is a fresh reading taken immediately before each removal.
 *
 * - Linux: `next()` re-scans /proc, reusing a reading younger than FRESH_REUSE_MS.
 * - darwin: `next()` always runs one fresh `lsof` (a stale lsof is forbidden).
 * - `holders` / `holdersFactory` are injected fixtures (tests): a fixed snapshot and a
 * per-call factory respectively.
 *
 * @param {{holders?: object, holdersFactory?: Function, platform?: string,
 * exec?: Function, procDir?: string, now?: () => number}} options
 */
function holderSource({ holders, holdersFactory, platform = process.platform, exec, procDir = '/proc', now = () => Date.now() } = {}) {
  if (typeof holdersFactory === 'function') {
    return { initial: () => holdersFactory(), next: () => holdersFactory() };
  }
  if (holders) return { initial: () => holders, next: () => holders };
  if (platform === 'darwin') {
    const scan = () => snapshotHolders({ platform, exec });
    return { initial: scan, next: scan };
  }
  let cached = null;
  let cachedAt = 0;
  const scan = () => {
    const at = now();
    if (cached && at >= cachedAt && at - cachedAt < FRESH_REUSE_MS) return cached;
    cached = snapshotHolders({ platform, exec, procDir });
    cachedAt = at;
    return cached;
  };
  return { initial: scan, next: scan };
}

module.exports = {
  snapshotHolders,
  holderSource,
  makeIsHeld,
  makeHolders,
  MIN_VISIBLE_PIDS,
  LSOF_TIMEOUT_MS,
  FRESH_REUSE_MS,
  HOLDER_DETAIL_LIMIT,
};
