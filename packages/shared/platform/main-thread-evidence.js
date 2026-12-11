'use strict';

// Linux /proc evidence readers for a stalled main thread. Extracted verbatim from
// packages/ctm/workers/watchdog-worker.js (extended for reuse) so
// Memda's watchdog worker can reuse exactly the same reader without requiring CTM's worker
// file (which self-wires into a ticker when it detects it IS the worker).
//
// On Linux the stall record names WHY the main thread was not running -- the blocking wait
// channel (`wchan`), the thread state and major page-fault count, the run-queue delay, the
// system pressure and how much of the process is swapped out (`VmSwap`). Only a worker thread
// can read it while the main thread is wedged, and a synchronous /proc read is allowed there.
//
// Every read is best-effort: a missing/denied path omits just that field, and a total failure
// returns null. It NEVER throws, so the caller's record is always written.
//
// Field numbering is proc(5)'s: /proc/<pid>/task/<tid>/stat field 3 is the state and field 12 is
// majflt; /proc/<pid>/task/<tid>/schedstat field 2 is the time spent waiting on a run queue, in
// nanoseconds; /proc/pressure/<kind> carries `some`/`full` lines whose avg10 is the 10 s average;
// /proc/<pid>/status carries a `VmSwap:  <kB> kB` line.

const fs = require('node:fs');
const os = require('node:os');
const { syscallName, takesFd } = require('./linux-syscall-names');

// The per-tick wait sampler. Where linuxMainEvidence takes ONE snapshot when the stall window opens,
// these fold MANY /proc samples over the window into a small histogram of what the main thread was
// blocked on, so a stall is attributed to a syscall+file rather than one unrepresentative instant
// (the `js-sync, anon_pipe_read` rows were one such instant).
const WAIT_MAX_KEYS = 16;   // At most 16 keys; the 17th distinct key increments otherSamples
const WAIT_TOP = 5;         // The row carries the top 5 keys by sample count
const WAIT_TARGET_MAX = 160; // A target is truncated to 160 chars

// A fresh window aggregate. `keys` is key-string -> {syscall, target?, wchan?, state?, samples};
// `total` counts every sample folded in (kept + other); `other` counts samples whose key was not kept.
function newWaitAgg() {
  return { keys: new Map(), total: 0, other: 0 };
}

// The readlink string with the user's home prefix folded to `~` and clipped to 160 chars. A
// socket/pipe/anon target (`socket:[n]`, `pipe:[n]`, `anon_inode:…`) has no home prefix, so it is
// kept verbatim. `/` alone is not treated as a home prefix (it would rewrite every absolute path).
function privacyTarget(raw, home) {
  let target = String(raw);
  if (home && home !== '/' && target.startsWith(home)) target = `~${target.slice(home.length)}`;
  return target.length > WAIT_TARGET_MAX ? target.slice(0, WAIT_TARGET_MAX) : target;
}

// One fd's target, resolved once per window. A `null` result is cached too, so a closed fd is
// not re-readlink'ed on every later tick of the same window.
function fdTarget(pid, fd, readlink, fdCache, home) {
  if (fdCache instanceof Map && fdCache.has(fd)) return fdCache.get(fd);
  let resolved = null;
  try {
    if (typeof readlink === 'function') resolved = privacyTarget(String(readlink(`/proc/${pid}/fd/${fd}`)), home);
  } catch {
    /* expected: the fd closed between the syscall read and readlink -- omit the target */
    resolved = null;
  }
  if (fdCache instanceof Map) fdCache.set(fd, resolved);
  return resolved;
}

// One wait sample of the main thread (tid == pid). Never throws. The syscall read is the one
// mandatory read: an unreadable/empty result yields null (no sample). wchan/state are best-effort,
// and a target is read only for an fd-taking syscall.
function linuxMainWaitSample(pid, io = {}) {
  const readFile = typeof io.readFile === 'function' ? io.readFile : fs.readFileSync;
  const readlink = typeof io.readlink === 'function' ? io.readlink : fs.readlinkSync;
  const arch = io.arch || process.arch;
  const home = io.home === undefined ? os.homedir() : io.home;
  const fdCache = io.fdCache;

  const taskDir = `/proc/${pid}/task/${pid}`;
  let raw;
  try {
    raw = String(readFile(`${taskDir}/syscall`, 'utf8')).trim();
  } catch {
    /* expected: /proc/<pid>/task/<pid>/syscall is unreadable (EPERM/ESRCH) -- no sample at all */
    return null;
  }
  if (!raw) return null;

  const parts = raw.split(/\s+/);
  const head = parts[0];
  let syscall;
  if (head === 'running') {
    // The thread is on the CPU right now.
    syscall = 'running';
  } else if (head === '-1') {
    // Blocked, but not inside a system call.
    syscall = 'not-in-syscall';
  } else {
    const nr = Number(head);
    if (!Number.isInteger(nr) || nr < 0) return null; // an undecodable first token is no sample
    syscall = syscallName(arch, nr) || `nr:${nr}`;
  }

  const sample = { syscall };
  if (takesFd(syscall)) {
    const fd = Number.parseInt(parts[1], 16);
    if (Number.isInteger(fd) && fd >= 0) {
      const target = fdTarget(pid, fd, readlink, fdCache, home);
      if (target) sample.target = target;
    }
  }
  const threadStat = parseThreadStat(readProc(readFile, `${taskDir}/stat`));
  if (threadStat && threadStat.state) sample.state = threadStat.state;
  let wchan = '';
  try {
    wchan = String(readFile(`${taskDir}/wchan`, 'utf8')).trim();
  } catch {
    /* expected: /proc/<pid>/wchan is unreadable or absent on this kernel -- omit the field */
  }
  if (wchan) sample.wchan = wchan;
  return sample;
}

// Fold one sample into a window aggregate. The KEY is `syscall|target|wchan|state`, so
// two ticks that name the same wait (a different fd offset, the same syscall on the same file) merge
// into one count. Past WAIT_MAX_KEYS distinct keys the sample is counted into `other` instead.
function waitKey(sample) {
  return `${sample.syscall}|${sample.target || ''}|${sample.wchan || ''}|${sample.state || ''}`;
}

function addWaitSample(agg, sample) {
  if (!agg || !sample || typeof sample.syscall !== 'string') return agg;
  agg.total += 1;
  const key = waitKey(sample);
  let entry = agg.keys.get(key);
  if (!entry) {
    if (agg.keys.size >= WAIT_MAX_KEYS) {
      agg.other += 1;
      return agg;
    }
    entry = { syscall: sample.syscall };
    if (sample.target) entry.target = sample.target;
    if (sample.wchan) entry.wchan = sample.wchan;
    if (sample.state) entry.state = sample.state;
    entry.samples = 0;
    agg.keys.set(key, entry);
  }
  entry.samples += 1;
  return agg;
}

// The row fields from an aggregate, or null when nothing was sampled. The top 5 keys are
// ordered by sample count (desc), ties broken by the key string so the output is deterministic.
function waitEvidence(agg) {
  if (!agg || !agg.total) return null;
  const entries = Array.from(agg.keys.entries());
  entries.sort((a, b) => (b[1].samples - a[1].samples) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    waits: entries.slice(0, WAIT_TOP).map(([, entry]) => entry),
    waitSamples: agg.total,
    otherSamples: agg.other,
  };
}

function readProc(readFile, file) {
  try {
    return String(readFile(file, 'utf8'));
  } catch {
    /* expected: /proc is best-effort -- an unreadable path omits only its own field */
    return null;
  }
}

// `pid (comm) state ppid ...` -- comm can contain spaces and parentheses, so the fields after it
// are counted from the LAST ')'.
function parseThreadStat(raw) {
  if (raw == null) return null;
  const close = raw.lastIndexOf(')');
  if (close < 0) return null;
  const fields = raw.slice(close + 1).trim().split(/\s+/);
  const state = fields[0] || '';
  const majflt = Number(fields[9]);
  return { state, majflt: Number.isFinite(majflt) ? majflt : null };
}

function parseSchedstat(raw) {
  if (raw == null) return null;
  const ns = Number(String(raw).trim().split(/\s+/)[1]);
  return Number.isFinite(ns) ? ns : null;
}

function parsePsi(raw, line) {
  if (raw == null) return null;
  const match = new RegExp(`^${line}\\s+avg10=([0-9.]+)`, 'm').exec(String(raw));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

// /proc/<pid>/status is `Key:  value unit` lines, and VmSwap is the process's
// swapped-out memory in kB. A kernel that has never swapped this process omits the line, so an
// absent line means "no swap measured" (the field is omitted), never zero.
function parseVmSwap(raw) {
  if (raw == null) return null;
  const match = /^VmSwap:[ \t]+(\d+)[ \t]*kB/m.exec(String(raw));
  if (!match) return null;
  const kb = Number(match[1]);
  return Number.isFinite(kb) ? kb : null;
}

function linuxMainEvidence(pid, readFile = fs.readFileSync) {
  if (typeof readFile !== 'function') return null;
  const taskDir = `/proc/${pid}/task/${pid}`;
  let wchan = '';
  let children = [];
  try {
    // The main thread's tid equals its pid, so task/<pid> is the main thread itself.
    wchan = String(readFile(`${taskDir}/wchan`, 'utf8')).trim();
  } catch {
    /* expected: /proc/<pid>/wchan is unreadable or absent on this kernel -- omit the field */
  }
  try {
    const kids = String(readFile(`${taskDir}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).slice(0, 8);
    for (const kid of kids) {
      try {
        const cmd = String(readFile(`/proc/${kid}/cmdline`)).split('\0').join(' ').trim().slice(0, 200);
        children.push({ pid: Number(kid), cmd });
      } catch {
        /* expected: the child exited between the children read and its cmdline read -- omit it */
      }
    }
  } catch {
    /* expected: /proc/<pid>/task/<pid>/children is unreadable -- omit the children list */
  }
  const threadStat = parseThreadStat(readProc(readFile, `${taskDir}/stat`));
  const runDelayNs = parseSchedstat(readProc(readFile, `${taskDir}/schedstat`));
  const vmSwapKb = parseVmSwap(readProc(readFile, `/proc/${pid}/status`));
  const psi = {};
  const cpuSome10 = parsePsi(readProc(readFile, '/proc/pressure/cpu'), 'some');
  const ioFull10 = parsePsi(readProc(readFile, '/proc/pressure/io'), 'full');
  const memFull10 = parsePsi(readProc(readFile, '/proc/pressure/memory'), 'full');
  if (cpuSome10 !== null) psi.cpuSome10 = cpuSome10;
  if (ioFull10 !== null) psi.ioFull10 = ioFull10;
  if (memFull10 !== null) psi.memFull10 = memFull10;

  const evidence = {};
  if (threadStat && threadStat.state) evidence.state = threadStat.state;
  if (wchan) evidence.wchan = wchan;
  if (runDelayNs !== null) evidence.runDelayNs = runDelayNs;
  if (threadStat && threadStat.majflt !== null) evidence.majflt = threadStat.majflt;
  if (vmSwapKb !== null) evidence.vmSwapKb = vmSwapKb;
  if (Object.keys(psi).length) evidence.psi = psi;
  if (children.length) evidence.children = children;
  return Object.keys(evidence).length ? evidence : null;
}

// The start/end pair collapses into the row's `linux` object -- the fields that
// are counts of work done DURING the stall are deltas (majflt, run-queue delay), the rest describe
// the moment the stall opened. `vmSwapKb` is a level, not a count: it is the END sample's value, the
// process's swapped-out kB at the moment the stall closed. A field whose start or end read failed is
// omitted, never guessed.
function linuxStallEvidence(start, end) {
  const s = start || {};
  const e = end || {};
  const evidence = {};
  if (s.state) evidence.state = s.state;
  if (s.wchan) evidence.wchan = s.wchan;
  if (Number.isFinite(s.runDelayNs) && Number.isFinite(e.runDelayNs)) {
    evidence.runDelayMs = Math.round(((e.runDelayNs - s.runDelayNs) / 1e6) * 1000) / 1000;
  }
  if (Number.isFinite(s.majflt) && Number.isFinite(e.majflt)) {
    evidence.majflt = Math.max(0, e.majflt - s.majflt);
  }
  if (Number.isFinite(e.vmSwapKb)) evidence.vmSwapKb = e.vmSwapKb;
  if (s.psi) evidence.psi = s.psi;
  if (Array.isArray(s.children) && s.children.length) evidence.children = s.children;
  return Object.keys(evidence).length ? evidence : null;
}

// One-shot snapshot of the main thread's
// kernel-level stall evidence. The main thread's tid equals the pid, so /proc/<pid>/task/<pid>
// IS the main thread. `runDelayNs` is reported as `runDelayMs`; the children list is not part of
// this record. Never throws -- a throwing readFile (or every read failing) yields null.
function readMainThreadEvidence(pid, readFile = fs.readFileSync) {
  if (typeof readFile !== 'function') return null;
  const taskDir = `/proc/${pid}/task/${pid}`;
  let wchan = '';
  try {
    wchan = String(readFile(`${taskDir}/wchan`, 'utf8')).trim();
  } catch {
    /* expected: /proc/<pid>/wchan is unreadable or absent on this kernel -- omit the field */
  }
  const threadStat = parseThreadStat(readProc(readFile, `${taskDir}/stat`));
  const runDelayNs = parseSchedstat(readProc(readFile, `${taskDir}/schedstat`));
  const vmSwapKb = parseVmSwap(readProc(readFile, `/proc/${pid}/status`));
  const psi = {};
  const cpuSome10 = parsePsi(readProc(readFile, '/proc/pressure/cpu'), 'some');
  const ioFull10 = parsePsi(readProc(readFile, '/proc/pressure/io'), 'full');
  const memFull10 = parsePsi(readProc(readFile, '/proc/pressure/memory'), 'full');
  if (cpuSome10 !== null) psi.cpuSome10 = cpuSome10;
  if (ioFull10 !== null) psi.ioFull10 = ioFull10;
  if (memFull10 !== null) psi.memFull10 = memFull10;

  const evidence = {};
  if (threadStat && threadStat.state) evidence.state = threadStat.state;
  if (wchan) evidence.wchan = wchan;
  if (runDelayNs !== null) evidence.runDelayMs = Math.round((runDelayNs / 1e6) * 1000) / 1000;
  if (threadStat && threadStat.majflt !== null) evidence.majflt = threadStat.majflt;
  if (vmSwapKb !== null) evidence.vmSwapKb = vmSwapKb;
  if (Object.keys(psi).length) evidence.psi = psi;
  return Object.keys(evidence).length ? evidence : null;
}

module.exports = {
  readProc,
  parseThreadStat,
  parseSchedstat,
  parsePsi,
  linuxMainEvidence,
  linuxStallEvidence,
  readMainThreadEvidence,
  // The per-tick wait sampler and its window aggregate.
  newWaitAgg,
  linuxMainWaitSample,
  addWaitSample,
  waitEvidence,
};
