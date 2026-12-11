'use strict';

// Fd evidence primitive — design rules, measured facts.
//
// WHY THIS EXISTS. A box's CTM was alive but served nobody: at EMFILE the
// process resets every inbound LAN TLS connection in ~11 ms and emits no server event.
// The fault is invisible from inside unless something looks for it — and the
// obvious tools are all unavailable: `lsof` cannot spawn, a readdir of the process fd directory and an
// append throw EMFILE, and a loopback POST to /api/restart/ctm cannot open its socket. What DOES work
// at EMFILE is a `readlinkSync` of each fd link (needs no fd) and — after closing a single reserved fd
// — readdir and append. (`process.report.getReport()` also works, but it BLOCKS the main thread while
// a worker thread sits in a synchronous native call — the DB-owner quick_check runs for minutes on
// every boot — so this module never calls it.)
//
// This module is that in-process, dependency-free evidence primitive:
//   * openReserve/releaseReserve — a 16-fd /dev/null reserve. capture releases it
//     first so readdir/append have room to breathe; the caller reopens it (this module never
//     reopens the reserve on its own).
//   * limit/count/breakdown — fd limit, count and per-kind breakdown, all
//     in-process. The limit is read ONCE at construction (startLimitProbe): procfs on Linux, one async
//     `ulimit` where there is no procfs (darwin). Nothing spawns from this file.
//     breakdown() is a readdir+readlink of the fd directory (Linux) plus
//     `process.getActiveResourcesInfo()` on every platform — never process.report.getReport() — and
//     serves the last capture's cached result.
//   * isLocalErrno()/noteError()/recentErrors() — a 50-deep ring of process-local errno
//     observations (EMFILE/ENFILE/ENOBUFS/ENOMEM), the ones that can never be the network's
//     fault.
//   * capture({verdict,listeners,outbound,dataDir}) — the evidence JSON written to
//     <dataDir>/self-restart/evidence-<ISO>-<pid>.json (≤64 KiB, newest 10 kept) plus one
//     summary row appended to <dataDir>/self-restart/self-restart.jsonl.
//
// HARD RULES. No child-process require anywhere — a spawned shell is the first thing EMFILE
// takes away; the one darwin limit read is INJECTED (deps.execLimits) and started at construction,
// never launched here. No process.report.getReport() — it blocks the main thread while a worker
// thread is stuck in a synchronous native call. No timers. No environment reads. Nothing here ever
// throws: a sub-field that fails becomes null and its error string is recorded, because this runs
// while the process is already dying. (The unit test pins the first and third of these on the source.)

const path = require('path');
const { appendLifecycleLine } = require('./lifecycle-journal');
const { selfFdDir, selfFdLink } = require('@memda/shared/platform/procfs');

const FD_RESERVE = 16;
const EVIDENCE_MAX_BYTES = 64 * 1024;
const LOCAL_ERRNOS = Object.freeze(['EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM']);
const RECENT_ERRORS_MAX = 50;
const TOP_N = 20;
const KEEP_EVIDENCE_FILES = 10;
const FD_SCAN_CAP = 65536;

function errText(err) {
  if (err == null) return null;
  if (typeof err === 'string') return err;
  const code = err.code ? `${err.code}: ` : '';
  return `${code}${err.message || String(err)}`;
}

// A limit value from report().userLimits is a number, or the string 'unlimited' — normalise
// to a number or null (the spec: "numbers or null").
function asLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Linux readlink targets: socket/pipe inodes and anon_inode kinds collapse to their kind,
// a real file path collapses to its parent directory. Everything else is left as-is.
function collapseTarget(target) {
  if (typeof target !== 'string') return String(target);
  if (/^socket:\[/.test(target)) return 'socket';
  if (/^pipe:\[/.test(target)) return 'pipe';
  const anon = /^anon_inode:\[([^\]]*)\]/.exec(target);
  if (anon) return anon[1] || 'anon_inode';
  if (target.startsWith('/')) return path.dirname(target);
  return target;
}

// The KIND of a readlink target, by prefix: `socket:`/`pipe:`/`anon_inode:` collapse to their kind,
// any filesystem path is a file, and everything else is `other`. The one readdir+readlink walk feeds
// both this and collapseTarget (the linuxTargets histogram), so it replaces the old fstat loop and the
// report()'s libuv handle types with data that needs no new fd and no worker thread.
function kindOfTarget(target) {
  const t = typeof target === 'string' ? target : String(target);
  if (t.startsWith('socket:')) return 'socket';
  if (t.startsWith('pipe:')) return 'pipe';
  if (t.startsWith('anon_inode:')) return 'anon_inode';
  if (t.startsWith('/')) return 'file';
  return 'other';
}

function topCounts(counts, keyName, limit = TOP_N) {
  const rows = [...counts.entries()]
    .map(([key, n]) => ({ [keyName]: keyName === 'port' ? Number(key) : key, n }))
    .sort((a, b) => (b.n - a.n) || String(a[keyName]).localeCompare(String(b[keyName])));
  return rows.slice(0, limit);
}

/**
 * createFdEvidence({ fs, platform, activeResources, execLimits, now, pid, memory, elu, append }) →
 *   { openReserve, releaseReserve, isLocalErrno, noteError, recentErrors,
 *     limit, count, breakdown, capture }
 *
 * @param {object}  [deps]
 * @param {object}  [deps.fs]        fs module (default: require('fs'))
 * @param {string}  [deps.platform]  process.platform (default: process.platform)
 * @param {Function}[deps.activeResources] => process.getActiveResourcesInfo() — the libuv resource
 *                                   census (default: process.getActiveResourcesInfo)
 * @param {Function}[deps.execLimits] => Promise<stdout> — the darwin fd-limit read (`ulimit -Sn;
 *                                   ulimit -Hn`), started ONCE at construction. Absent → limit() stays
 *                                   {soft:null,hard:null} on non-linux (never launched here).
 * @param {Function}[deps.now] => epoch-ms (default: Date.now)
 * @param {number}  [deps.pid]       process id (default: process.pid)
 */
function createFdEvidence(deps = {}) {
  const fs = deps.fs || require('fs');
  const platform = deps.platform || process.platform;
  const activeResources = deps.activeResources || (() => process.getActiveResourcesInfo());
  const execLimits = typeof deps.execLimits === 'function' ? deps.execLimits : null;
  const now = deps.now || Date.now;
  const pid = deps.pid != null ? deps.pid : process.pid;
  const memory = deps.memory || (() => process.memoryUsage());
  const elu = deps.elu || (() => {
    try {
      return performance.eventLoopUtilization();
    } catch {
      return null;
    }
  });
  const append = deps.append || appendLifecycleLine;

  const reserveFds = [];
  const errorRing = [];

  function openReserve() {
    while (reserveFds.length < FD_RESERVE) {
      try {
        reserveFds.push(fs.openSync('/dev/null', 'r'));
      } catch (err) {
        recordErr(err, 'openReserve');
        break;
      }
    }
    return reserveFds.length;
  }

  function releaseReserve() {
    const count = reserveFds.length;
    while (reserveFds.length) {
      const fd = reserveFds.pop();
      try {
        fs.closeSync(fd);
      } catch (err) {
        void err;
      }
    }
    return count;
  }

  function isLocalErrno(code) {
    return LOCAL_ERRNOS.includes(code);
  }

  function noteError(code, site) {
    if (!isLocalErrno(code)) return;
    errorRing.push({ at: now(), code, site: site == null ? null : String(site) });
    while (errorRing.length > RECENT_ERRORS_MAX) errorRing.shift();
  }

  function recentErrors() {
    return errorRing.slice();
  }

  function recordErr(err, site) {
    const code = err && err.code;
    if (code) noteError(code, site);
  }

  // incident: `process.report.getReport()` froze the main loop for ~10 minutes — exactly
  // where the watchdog calls limit() on EVERY 30 s tick (lib/self-restart-watchdog.js sampleFd). The
  // first fix made that ONE call; this one removes the call entirely, because report() also BLOCKS the
  // main thread while a worker thread sits in a synchronous native call (the DB-owner quick_check runs
  // for minutes on every boot) — which is exactly the window the watchdog captures in.
  //
  // Linux reads the limit from procfs ONCE at construction (startLimitProbe, below) — while fds are
  // free — and caches it, because at EMFILE a fresh readFileSync has no descriptor to open. darwin has
  // no procfs and Node exposes no rlimit API, so there the same construction probe serves ONE async
  // `ulimit -Sn; ulimit -Hn` (startLimitProbe) through an INJECTED launcher (deps.execLimits) — so no
  // spawned shell lives in this file (a spawned shell is the first thing EMFILE takes away). Both
  // reads happen at boot, never on the tick path, and neither blocks the main thread; on darwin until
  // the probe resolves, or if it fails, limit() answers {soft:null,hard:null} and pct is unknown.
  let cachedLimit = null;
  let asyncLimit = null; // non-linux: the construction probe's parsed answer; null until it resolves

  // `ulimit -Sn; ulimit -Hn` → "soft\nhard" (or the literal `unlimited`). Unknown fields → null.
  function parseUlimitValue(value) {
    if (value == null || value === '' || value === 'unlimited') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function parseUlimit(text) {
    const lines = String(text == null ? '' : text).split('\n');
    return { soft: parseUlimitValue((lines[0] || '').trim()), hard: parseUlimitValue((lines[1] || '').trim()) };
  }

  // The "Max open files" row of /proc/self/limits: `Max open files  <soft>  <hard>  files`, where a
  // value may be the literal `unlimited`.
  function parseProcLimits(text) {
    for (const line of String(text).split('\n')) {
      if (!line.startsWith('Max open files')) continue;
      const cols = line.trim().split(/\s+/);
      const soft = cols[3] === 'unlimited' ? null : Number(cols[3]);
      const hard = cols[4] === 'unlimited' ? null : Number(cols[4]);
      return { soft: asLimit(soft), hard: asLimit(hard) };
    }
    return null;
  }

  // Linux only: derive the limits path from the seam's own fd dir so this file carries no `/proc/`
  // literal (platform-seam-lint pattern 15) — selfFdDir names /proc/self/fd, whose parent is /proc/self.
  function readLimitFromProc() {
    if (platform !== 'linux') return null;
    const fdDir = selfFdDir(platform);
    if (!fdDir) return null;
    try {
      return parseProcLimits(fs.readFileSync(path.join(path.dirname(fdDir), 'limits'), 'utf8'));
    } catch (err) {
      recordErr(err, 'limit.proc');
      return null;
    }
  }

  // The fd limit is resolved ONCE, at construction. Linux reads procfs HERE, while fds are free, and
  // caches the parsed value — so the per-tick limit() (lib/self-restart-watchdog.js sampleFd) and a
  // capture at EMFILE serve it instead of opening a file, which is exactly what EMFILE has taken away:
  // a fresh readFileSync at EMFILE fails, and the report() fallback that used to cover that case is
  // gone (it blocked the main thread on a busy worker). Where there is no procfs (darwin) ONE async
  // `ulimit -Sn; ulimit -Hn` starts here through the injected launcher: fully async, the main thread
  // never waits on it, and a launcher that throws, or a rejected promise, both settle to "unknown".
  // Nothing is launched from this file.
  function startLimitProbe() {
    if (platform === 'linux') {
      cachedLimit = readLimitFromProc() || { soft: null, hard: null };
      return;
    }
    if (!execLimits) return; // no launcher injected → limit() stays unknown on this platform
    let pending;
    try {
      pending = execLimits();
    } catch (err) {
      recordErr(err, 'limit.probe');
      asyncLimit = { soft: null, hard: null };
      return;
    }
    Promise.resolve(pending).then(
      (stdout) => { asyncLimit = parseUlimit(stdout); },
      (err) => { recordErr(err, 'limit.probe'); asyncLimit = { soft: null, hard: null }; },
    );
  }

  function limit() {
    if (cachedLimit !== null) return cachedLimit;
    // Non-linux, until the construction probe resolves: unknown, and deliberately NOT memoised so a
    // later tick sees the resolved value.
    if (asyncLimit !== null) cachedLimit = asyncLimit;
    return asyncLimit !== null ? asyncLimit : { soft: null, hard: null };
  }

  function scanLimit() {
    const soft = limit().soft;
    return Math.min(typeof soft === 'number' && soft > 0 ? soft : FD_SCAN_CAP, FD_SCAN_CAP);
  }

  // fstatSync(n) for n = 0..min(soft, 65536): open fds stat successfully, closed ones throw
  // EBADF. Any other errno means the scan itself is broken → null (and the caller records it).
  function fstatScan() {
    const max = scanLimit();
    const fds = [];
    for (let fd = 0; fd <= max; fd += 1) {
      try {
        fs.fstatSync(fd);
        fds.push(fd);
      } catch (err) {
        if (err && err.code === 'EBADF') continue;
        recordErr(err, 'count.fstat-scan');
        return null;
      }
    }
    return fds;
  }

  // The fd numbers currently open. One readdir of procfs.selfFdDir (Linux procfs, darwin fdescfs);
  // any failure falls back to the fstat scan. Throws only if the fallback scan is broken.
  function listFds() {
    const dir = selfFdDir(platform);
    if (dir) {
      try {
        return fs.readdirSync(dir)
          .map((name) => Number(name))
          .filter((n) => Number.isInteger(n) && n >= 0);
      } catch (err) {
        recordErr(err, 'fd-list');
      }
    }
    const scanned = fstatScan();
    if (scanned == null) throw new Error('fd enumeration failed');
    return scanned;
  }

  // Linux >= 6.2 reports the number of open fds as the fd directory's own st_size (one stat(), no
  // directory walk). The watchdog counts on EVERY tick (lib/self-restart-watchdog.js sampleFd), and a
  // readdir costs one entry per open fd — measured on 6.17: 6.6 ms at 10k fds, 79.2 ms at
  // 100k, ~305 ms at 500k — all of it main-thread. stat() needs no descriptor, so this also keeps
  // working at EMFILE. An older kernel reports 0 here (a non-positive size is not this method's
  // answer), and a stat that fails for any other reason falls through to the readdir below.
  function statFdDirSize(dir) {
    try {
      const size = fs.statSync(dir).size;
      return Number.isInteger(size) && size > 0 ? size : null;
    } catch (err) {
      recordErr(err, 'count.stat');
      return null;
    }
  }

  function count() {
    const dir = selfFdDir(platform);
    const dirMethod = platform === 'darwin' ? 'devfd' : 'proc';
    if (dir) {
      if (platform === 'linux') {
        const size = statFdDirSize(dir);
        if (size != null) return { count: size, method: 'procfs-stat', error: null };
      }
      try {
        const n = fs.readdirSync(dir).length - 1;
        return { count: n < 0 ? 0 : n, method: dirMethod, error: null };
      } catch (err) {
        recordErr(err, 'count');
        const scanned = fstatScan();
        return { count: scanned == null ? null : scanned.length, method: 'fstat-scan', error: errText(err) };
      }
    }
    const scanned = fstatScan();
    return {
      count: scanned == null ? null : scanned.length,
      method: 'fstat-scan',
      error: scanned == null ? 'fd enumeration failed' : null,
    };
  }

  function emptyKinds() {
    return { socket: 0, pipe: 0, anon_inode: 0, file: 0, other: 0 };
  }

  // The fd walk runs at most ONCE per process: computeBreakdown is called by capture() — the one-time
  // capture — and its result is cached here so a diagnostics reader (server/init/13.js,
  // lib/api/diagnostics.js) calling breakdown() is served that cached breakdown and never walks again.
  let breakdownCache = null;

  function breakdown() {
    if (breakdownCache === null) breakdownCache = computeBreakdown();
    return breakdownCache;
  }

  // Linux: ONE readdir of the fd directory, then a readlink per entry, classified by prefix into
  // kinds and collapsed into the linuxTargets histogram. readlink needs no new fd, so this works at
  // EMFILE, and it replaces both the old fstat loop and the report()'s libuv handle types.
  function linuxFdBreakdown() {
    const fds = listFds();
    const kinds = emptyKinds();
    const counts = new Map();
    const limit = Math.min(fds.length, FD_SCAN_CAP);
    for (let i = 0; i < limit; i += 1) {
      let target;
      try {
        target = fs.readlinkSync(selfFdLink(fds[i], platform));
      } catch (err) {
        recordErr(err, 'breakdown.readlink');
        continue;
      }
      kinds[kindOfTarget(target)] += 1;
      const key = collapseTarget(target);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return { kinds, linuxTargets: topCounts(counts, 'target') };
  }

  // All platforms: the live libuv resource census by name (process.getActiveResourcesInfo) — the
  // worker-free replacement for the report()'s libuv handle table.
  function countActiveResources() {
    const counts = {};
    for (const name of activeResources()) {
      const key = typeof name === 'string' ? name : String(name);
      counts[key] = (counts[key] || 0) + 1;
    }
    return counts;
  }

  function computeBreakdown() {
    const out = {
      source: 'active-resources',
      kinds: null,
      linuxTargets: null,
      handles: null,
      tcpByRemotePort: null,
      errors: {},
    };

    if (platform === 'linux') {
      try {
        const linux = linuxFdBreakdown();
        out.kinds = linux.kinds;
        out.linuxTargets = linux.linuxTargets;
        out.source = 'procfs-readlink+active-resources';
      } catch (err) {
        recordErr(err, 'breakdown.fd');
        out.errors.kinds = errText(err);
        out.errors.linuxTargets = errText(err);
      }
    }

    try {
      out.handles = countActiveResources();
    } catch (err) {
      recordErr(err, 'breakdown.handles');
      out.errors.handles = errText(err);
    }

    // tcpByRemotePort (libuv tcp remote endpoints) had no worker-free replacement: readlink names a
    // socket INODE, not its peer port. It stays null, and buildEvidence keeps the key for shape.
    return out;
  }

  function uptimeMs() {
    try {
      return typeof process.uptime === 'function' ? Math.round(process.uptime() * 1000) : null;
    } catch {
      return null;
    }
  }

  function normalizeVerdict(verdict) {
    const v = verdict && typeof verdict === 'object' ? verdict : {};
    const ticks = Array.isArray(v.ticks) ? v.ticks.slice(-6) : null;
    return {
      cause: v.cause != null ? v.cause : null,
      streak: v.streak != null ? v.streak : null,
      firstAt: v.firstAt != null ? v.firstAt : null,
      ticks,
    };
  }

  function serversOf(listeners) {
    if (Array.isArray(listeners)) return listeners;
    if (listeners && Array.isArray(listeners.servers)) return listeners.servers;
    if (listeners && Array.isArray(listeners.listeners)) return listeners.listeners;
    return null;
  }

  function normalizeListeners(listeners) {
    const servers = serversOf(listeners);
    if (!servers) return null;
    return servers.map((s) => {
      const row = s && typeof s === 'object' ? s : {};
      return {
        id: row.id != null ? row.id : null,
        listening: row.listening != null ? row.listening : null,
        address: row.address != null ? row.address : null,
        connections: row.connections != null ? row.connections : null,
      };
    });
  }

  function normalizeLan(listeners) {
    const lan = listeners && typeof listeners === 'object' && Array.isArray(listeners.lan) ? listeners.lan : null;
    if (!lan) return null;
    return lan.map((row) => {
      const r = row && typeof row === 'object' ? row : {};
      return {
        ip: r.ip != null ? r.ip : null,
        port: r.port != null ? r.port : null,
        spkiShort: r.spkiShort != null ? r.spkiShort : (r.spki != null ? String(r.spki).slice(0, 16) : null),
      };
    });
  }

  function normalizeOutbound(outbound) {
    if (!Array.isArray(outbound)) return null;
    return outbound.map((row) => {
      const r = row && typeof row === 'object' ? row : {};
      return {
        kind: r.kind != null ? r.kind : null,
        state: r.state != null ? r.state : null,
        lastError: r.lastError != null ? r.lastError : null,
        lastErrorCode: r.lastErrorCode != null ? r.lastErrorCode : null,
        since: r.since != null ? r.since : null,
      };
    });
  }

  function eventLoop() {
    try {
      const u = elu();
      return { eluLastMin: u && typeof u.utilization === 'number' ? u.utilization : null, p99Ms: null };
    } catch (err) {
      recordErr(err, 'eventLoop');
      return { eluLastMin: null, p99Ms: null };
    }
  }

  function mem() {
    try {
      const m = memory();
      return { rss: m && m.rss != null ? m.rss : null, heapUsed: m && m.heapUsed != null ? m.heapUsed : null };
    } catch (err) {
      recordErr(err, 'memory');
      return { rss: null, heapUsed: null };
    }
  }

  function buildEvidence({ verdict, listeners, outbound, evidenceId, fdCount, lim, bd }) {
    const soft = lim.soft;
    const n = fdCount.count;
    const pct = typeof n === 'number' && typeof soft === 'number' && soft > 0
      ? Math.round((n / soft) * 1000) / 1000
      : null;
    return {
      v: 1,
      evidenceId,
      at: new Date(now()).toISOString(),
      pid,
      uptimeMs: uptimeMs(),
      verdict: normalizeVerdict(verdict),
      fd: {
        count: n,
        limit: { soft: lim.soft, hard: lim.hard },
        pct,
        method: fdCount.method,
        kinds: bd.kinds,
        linuxTargets: bd.linuxTargets,
        handles: bd.handles,
        tcpByRemotePort: bd.tcpByRemotePort,
      },
      recentErrors: recentErrors(),
      listeners: normalizeListeners(listeners),
      lan: normalizeLan(listeners),
      outbound: normalizeOutbound(outbound),
      eventLoop: eventLoop(),
      memory: mem(),
    };
  }

  // Trim the largest arrays (linuxTargets, tcpByRemotePort, recentErrors) until the encoded
  // evidence fits EVIDENCE_MAX_BYTES. Halving converges fast; overshooting below the cap is
  // fine (the file just carries less).
  function serializeWithinCap(evidence) {
    let json = JSON.stringify(evidence);
    if (Buffer.byteLength(json, 'utf8') <= EVIDENCE_MAX_BYTES) return json;
    const arrays = [
      () => evidence.fd && evidence.fd.linuxTargets,
      () => evidence.fd && evidence.fd.tcpByRemotePort,
      () => evidence.recentErrors,
    ];
    let guard = 0;
    while (Buffer.byteLength(json, 'utf8') > EVIDENCE_MAX_BYTES && guard < 4096) {
      guard += 1;
      let largest = null;
      for (const get of arrays) {
        const arr = get();
        if (Array.isArray(arr) && arr.length && (!largest || arr.length > largest.length)) largest = arr;
      }
      if (!largest) break;
      largest.length = Math.floor(largest.length / 2);
      json = JSON.stringify(evidence);
    }
    return json;
  }

  function pruneEvidence(dir) {
    try {
      const names = fs.readdirSync(dir).filter((name) => /^evidence-.+\.json$/.test(name));
      names.sort();
      const stale = names.slice(0, Math.max(0, names.length - KEEP_EVIDENCE_FILES));
      for (const name of stale) {
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch (err) {
          void err;
        }
      }
    } catch (err) {
      recordErr(err, 'pruneEvidence');
    }
  }

  function appendJournal(dir, evidence, bytes, filePath) {
    try {
      append(path.join(dir, 'self-restart.jsonl'), {
        v: 1,
        kind: 'self-restart-evidence',
        evidenceId: evidence.evidenceId,
        at: evidence.at,
        pid,
        cause: evidence.verdict.cause,
        streak: evidence.verdict.streak,
        fdCount: evidence.fd.count,
        fdLimit: evidence.fd.limit,
        fdPct: evidence.fd.pct,
        method: evidence.fd.method,
        bytes,
        path: filePath,
      });
    } catch (err) {
      recordErr(err, 'appendJournal');
    }
  }

  function capture({ verdict, listeners, outbound, dataDir } = {}) {
    const iso = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const evidenceId = `evidence-${iso}-${pid}`;
    let filePath = null;
    try {
      // The reserve is closed first so readdir/append have a free fd.
      releaseReserve();
      const fdCount = count();
      const lim = limit();
      // The one-time capture computes the breakdown fresh and stores it as the cache diagnostics
      // readers are then served from (see breakdown() above).
      const bd = computeBreakdown();
      breakdownCache = bd;
      const evidence = buildEvidence({ verdict, listeners, outbound, evidenceId, fdCount, lim, bd });
      const json = serializeWithinCap(evidence);
      const dir = path.join(dataDir, 'self-restart');
      fs.mkdirSync(dir, { recursive: true });
      filePath = path.join(dir, `${evidenceId}.json`);
      fs.writeFileSync(filePath, json);
      const bytes = Buffer.byteLength(json, 'utf8');
      pruneEvidence(dir);
      appendJournal(dir, evidence, bytes, filePath);
      return { evidenceId, bytes, path: filePath, error: null };
    } catch (err) {
      recordErr(err, 'capture');
      return { evidenceId, bytes: null, path: filePath, error: errText(err) };
    }
  }

  // The one darwin limit read starts here — at construction (boot), never on the tick path and never
  // at EMFILE — and resolves asynchronously; Linux returns immediately without spawning anything.
  startLimitProbe();

  return {
    openReserve,
    releaseReserve,
    isLocalErrno,
    noteError,
    recentErrors,
    limit,
    count,
    breakdown,
    capture,
  };
}

module.exports = {
  FD_RESERVE,
  EVIDENCE_MAX_BYTES,
  LOCAL_ERRNOS,
  KEEP_EVIDENCE_FILES,
  createFdEvidence,
};
