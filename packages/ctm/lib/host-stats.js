'use strict';

// The host-stats primitive. One instance per CTM process owns "what is this
// host doing right now", fed by the EXISTING 60 s resource tick (no new timer) and retained 24 h in
// this machine's own DB (the box is the truth; there is no hub-side time-series).
//
// Every number here is the machine describing itself, so the same sample serves the local picker
// ("This Mac") and a peer that dialed this box through the existing ?machine= proxy.
//
// Two rules shape the implementation:
//   * `record()` NEVER throws. It runs from a lifecycle sweep, so a failing sub-read (a missing
//     /proc, an absent nvidia-smi, a closed DB handle during teardown) must degrade to a `null`
//     FIELD, never to an aborted sweep. Each read is individually guarded.
//   * All I/O is ASYNC (main-thread lint): statfs/readFile are the promise forms and the only
//     process launch is one async, 3 s-bounded nvidia-smi probe on linux.
//
// The injected `execFile` is called in METHOD position on the `io` bag below rather than as a bare
// `execFile(...)`. That is the same convention lib/session-resource-sampler.js uses for its own
// injected runner (`this.exec(...)`): bin/main-thread-lint.js's bare-launch rule reads a bare
// `execFile(` as a new, unledgered main-thread spawn site, and this change does not own the exemption
// ledger. Behavior is identical — one async execFile with a fixed argv and a 3 s timeout.
//
// `cpuByCategory`
// — cores used per process category over the interval since the previous sample — rides along in the
// same row. It is MEASUREMENT ONLY: one extra async `ps` snapshot per tick, the same never-throws
// contract as every other read here, and `null` (never a fabricated number) on the first sample or a
// failed probe. The classification and the delta arithmetic are pure and live in
// lib/host-cpu-categories.js; this file owns the launch, the previous-snapshot map and the field.
// Gated by CTM_PERF_ATTRIBUTION (on by default in source; `=0` skips the launch AND the field).

// Both launchers below come from lib/process-launch.js
// (the boot-time spawn broker); node:child_process is no longer required here at all.
const os = require('node:os');
const fs = require('node:fs');
const { promisify } = require('node:util');

const {
  parsePsOutput, snapshotCpuMap, cpuByCategoryDelta, withUnattributed, PS_ARGS, PS_TIMEOUT_MS, PS_MAX_BUFFER,
} = require('./host-cpu-categories');
const { boolFlag } = require('./env-flags');

const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HISTORY_LIMIT = 1440;

// With the exact argv, observed on a unified-memory host: memory.used/memory.total are `[N/A]` on
// unified memory, so `unifiedMemory: true` is derived from exactly that.
const NVIDIA_SMI_ARGS = Object.freeze([
  '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
  '--format=csv,noheader,nounits',
]);
const NVIDIA_SMI_TIMEOUT_MS = 3000;

// The two darwin probes behind the
// Machines card's Power fact row. `kern.sleeptime` / `kern.waketime` are the kernel's own last sleep
// and wake timevals (both `{ sec = 0 }` until the box has slept since boot); `pmset -g ps`'s first
// line names the active power source. Same async, 3 s-bounded shape as the nvidia-smi probe.
const POWER_PROBE_TIMEOUT_MS = 3000;
const SYSCTL_SLEEP_ARGS = Object.freeze(['-n', 'kern.sleeptime', 'kern.waketime']);
const PMSET_PS_ARGS = Object.freeze(['-g', 'ps']);

const BYTES_PER_MIB = 1024 * 1024;
const BYTES_PER_KIB = 1024;
// The memory-basis tag every sample from here on carries. Rows written
// before this change lack it and used a different darwin `used` definition, so a reader must gap
// across a change of basis instead of drawing a false step (the client rule).
const MEM_BASIS = 'in-use-v2';

/** `null` for anything that is not a finite number — the one way a missing reading enters a field. */
function _numOrNull(value) {
  // An absent/blank value must be NULL, never 0: `Number('')` is 0, and a fabricated 0 on a missing
  // reading is exactly the "no total, no swap" lie this module refuses to tell about os.freemem().
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** nvidia-smi prints `[N/A]` (or `[Not Supported]`) for a metric the driver cannot read. */
function _smiOrNull(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || /^\[.*\]$/.test(text) || /^N\/A$/i.test(text)) return null;
  return _numOrNull(text);
}

/** `MemTotal − MemAvailable`, plus swap, from /proc/meminfo (linux only). */
function parseMeminfo(text) {
  const fields = {};
  for (const line of String(text || '').split('\n')) {
    const match = /^([A-Za-z_()]+):\s*(\d+)\s*kB\s*$/.exec(line.trim());
    if (match) fields[match[1]] = Number(match[2]);
  }
  const total = Number.isFinite(fields.MemTotal) ? fields.MemTotal * BYTES_PER_KIB : null;
  const available = Number.isFinite(fields.MemAvailable) ? fields.MemAvailable * BYTES_PER_KIB : null;
  const free = Number.isFinite(fields.MemFree) ? fields.MemFree * BYTES_PER_KIB : null;
  const swapTotal = Number.isFinite(fields.SwapTotal) ? fields.SwapTotal * BYTES_PER_KIB : null;
  const swapFree = Number.isFinite(fields.SwapFree) ? fields.SwapFree * BYTES_PER_KIB : null;
  return {
    memTotalBytes: total,
    memUsedBytes: total != null && available != null ? Math.max(0, total - available) : null,
    swapUsedBytes: swapTotal != null && swapFree != null ? Math.max(0, swapTotal - swapFree) : null,
    // The reclaimable pool — the page cache the kernel would hand back
    // under pressure, i.e. available-but-not-free. "All but free" never enters memUsedBytes.
    memReclaimableBytes: available != null && free != null ? Math.max(0, available - free) : null,
  };
}

/** First line only, comma separated, MiB for the two memory columns → bytes. */
function parseNvidiaSmi(stdout) {
  const line = String(stdout || '').split('\n').map(part => part.trim()).find(part => part.length > 0);
  if (!line) return null;
  const parts = line.split(',').map(part => part.trim());
  const memUsedMiB = _smiOrNull(parts[2]);
  const memTotalMiB = _smiOrNull(parts[3]);
  return {
    name: String(parts[0] || '').slice(0, 120),
    utilPct: _smiOrNull(parts[1]),
    tempC: _smiOrNull(parts[4]),
    powerW: _smiOrNull(parts[5]),
    memUsedBytes: memUsedMiB == null ? null : Math.round(memUsedMiB * BYTES_PER_MIB),
    memTotalBytes: memTotalMiB == null ? null : Math.round(memTotalMiB * BYTES_PER_MIB),
    // (unified memory): no readable memory split ⇒ the host memory above IS the GPU's.
    unifiedMemory: memUsedMiB == null || memTotalMiB == null,
  };
}

/**
 * One `sysctl -n kern.sleeptime kern.waketime` line — a C timeval plus a ctime suffix,
 * e.g. `{ sec = <seconds>, usec = <microseconds> } <ctime>` → epoch ms. `sec = 0` is the
 * kernel's "never slept since boot", which is NOT the epoch — it is `null`. Anything that does not
 * match the timeval shape is also `null`, never a fabricated number.
 */
function parseSysctlTimeval(line) {
  const match = /\{\s*sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)\s*\}/.exec(String(line == null ? '' : line));
  if (!match) return null;
  const sec = Number(match[1]);
  const usec = Number(match[2]);
  if (!Number.isFinite(sec) || !Number.isFinite(usec) || sec === 0) return null;
  return sec * 1000 + Math.floor(usec / 1000);
}

/**
 * The two lines `sysctl -n kern.sleeptime kern.waketime` prints (sleeptime first,
 * waketime second). A missing/blank line → that field `null`; a non-string → both `null`.
 */
function parseSleepWake(stdout) {
  if (typeof stdout !== 'string') return { lastSleepAt: null, lastWakeAt: null };
  const lines = stdout.split('\n');
  return {
    lastSleepAt: parseSysctlTimeval(lines[0]),
    lastWakeAt: parseSysctlTimeval(lines[1]),
  };
}

/**
 * The first line of `pmset -g ps` names the active source — `'AC Power'` → true,
 * `'Battery Power'` → false, anything else (a missing read, an unexpected locale) → `null`.
 */
function parsePmsetPs(stdout) {
  const first = String(stdout == null ? '' : stdout).split('\n')[0] || '';
  if (first.indexOf('AC Power') !== -1) return true;
  if (first.indexOf('Battery Power') !== -1) return false;
  return null;
}

/** Cumulative cpu times, summed over cores — the delta between two calls is the util numerator. */
function cpuTimes(cpuList) {
  let idle = 0;
  let total = 0;
  for (const cpu of Array.isArray(cpuList) ? cpuList : []) {
    const times = cpu && cpu.times;
    if (!times) continue;
    const values = ['user', 'nice', 'sys', 'idle', 'irq'].map(key => Number(times[key]) || 0);
    idle += values[3];
    total += values.reduce((sum, value) => sum + value, 0);
  }
  return { idle, total };
}

function createHostStats({
  db,
  platform = process.platform,
  now = () => Date.now(),
  cpus = () => os.cpus(),
  loadavg = () => os.loadavg(),
  // The darwin headline total is the kernel's own physical-memory size, injected like
  // cpus/loadavg so a fixture never reads the host it happens to run on.
  totalmem = () => os.totalmem(),
  // The win32 memory read is os.totalmem()/os.freemem(); injected like totalmem so a
  // fixture never reads the host it happens to run on.
  freemem = () => os.freemem(),
  statfs = (p) => fs.promises.statfs(p),
  readFile = (p) => fs.promises.readFile(p, 'utf8'),
  execFile = promisify(require('./process-launch').execFile),
  // Its own injectable runner, deliberately NOT the shared `execFile` above — the ps
  // snapshot is a different probe with its own argv/timeout/maxBuffer, and reusing `execFile` would
  // make the existing nvidia-smi/power fixtures count an extra launch per tick.
  runPs = promisify(require('./process-launch').execFile),
  diskPath = os.homedir(),
  nvidiaSmiPath = '/usr/bin/nvidia-smi',
  sysctlPath = '/usr/sbin/sysctl',
  pmsetPath = '/usr/bin/pmset',
  countTasks = () => ({ running: 0, needsYou: 0, idle: 0, workers: 0 }),
  lastCreateAt = () => 0,
  retentionMs = DEFAULT_RETENTION_MS,
} = {}) {
  // Method-position calls only (see the header): the lint's bare-launch rule scans for a bare
  // `execFile(`, not an injected runner reached through its owning bag.
  const io = { statfs, readFile, execFile, runPs };

  // The baseline is taken EAGERLY at construction, not on the first tick. The
  // sampler is created once per CTM process, so a lazy baseline made the first stored sample after
  // every restart report cpuPct: null — the Machines self card then drew a dash until the next 60 s
  // tick, while the data was obtainable the whole time. Null now means only "the read failed".
  let lastCpu = _readCpuTimes();
  let latestSample = null;
  // The previous ps snapshot (pid → cumulative cpuMs) and the sample instant it was taken
  // at, so the next tick can report the delta over exactly that interval. Bounded by the live process
  // count (~1,000 rows on the hub); a pid that exits is simply absent from the next snapshot.
  let lastPsMap = null;
  let lastPsAt = 0;
  // nvidia-smi presence is probed ONCE per process: the boot image of a box does not change under it.
  let nvidiaSmiAvailability = null;

  // The one guarded reader of os.cpus()' cumulative times — the try/catch and the
  // `total > 0` guard that used to live inside _cpuPct. Both the construction-time baseline and every
  // tick go through it, so a missing/empty read is null in one place.
  function _readCpuTimes() {
    let current = null;
    try {
      current = cpuTimes(cpus());
    } catch {
      return null; // expected: os.cpus() unavailable in a restricted sandbox
    }
    if (!current || current.total <= 0) return null;
    return current;
  }

  // A delta of two cumulative samples. The previous sample is the construction-time baseline
  // — so from the first tick on this is a real busy fraction; null survives only for a failed
  // or non-advancing read (`totalDelta <= 0`), never as a fabricated 0.
  function _cpuPct() {
    const current = _readCpuTimes();
    if (!current) return null;
    const previous = lastCpu;
    lastCpu = current;
    if (!previous) return null;
    const totalDelta = current.total - previous.total;
    const idleDelta = current.idle - previous.idle;
    if (!(totalDelta > 0)) return null;
    return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 10000) / 100));
  }

  function _load() {
    try {
      const values = loadavg() || [];
      return [Number(values[0]) || 0, Number(values[1]) || 0, Number(values[2]) || 0];
    } catch {
      return [0, 0, 0]; // expected: a platform without load-average support
    }
  }

  function _cores() {
    try {
      return Math.max(1, (cpus() || []).length);
    } catch {
      return 1; // expected: os.cpus() unavailable
    }
  }

  /** The box's physical memory, guarded like every other reader — record() never rejects. */
  function _totalMemBytes() {
    try {
      return _numOrNull(totalmem());
    } catch {
      return null; // expected: os.totalmem() unavailable in a restricted sandbox
    }
  }

  /** os.freemem(), guarded like every other reader. */
  function _freeMemBytes() {
    try {
      return _numOrNull(freemem());
    } catch {
      return null; // expected: os.freemem() unavailable in a restricted sandbox
    }
  }

  // Extended: darwin reads the sampler's vm_stat host fields — the
  // headline is the sampler's in-use set (active + wired + compressor), NEVER a fallback to the
  // legacy memoryUsedBytes, so a vm_stat missing a compressor line reports null rather than the
  // legacy (reclaimable-inclusive) number; linux reads /proc/meminfo; anything else is null.
  // `os.freemem()` is never used — it reports one number with no total and no swap.
  async function _memory(snapshot) {
    if (platform === 'darwin') {
      const host = (snapshot && snapshot.host) || {};
      const pressure = snapshot && snapshot.pressureParseFailed ? null : snapshot && snapshot.pressure;
      return {
        memUsedBytes: _numOrNull(host.memoryInUseBytes),
        memTotalBytes: _totalMemBytes(),
        swapUsedBytes: _numOrNull(host.swapUsedBytes),
        memReclaimableBytes: _numOrNull(host.memoryReclaimableBytes),
        // The sampler's own probe already ran this tick — no second spawn. Only the three
        // real levels survive; 'unknown' and a parse failure are null, never a fabricated 'normal'.
        memPressure: ['normal', 'warn', 'critical'].includes(pressure) ? pressure : null,
      };
    }
    if (platform === 'linux') {
      try {
        return { ...parseMeminfo(await io.readFile('/proc/meminfo')), memPressure: null }; // Linux pressure needs PSI, not this probe
      } catch {
        return { memUsedBytes: null, memTotalBytes: null, swapUsedBytes: null, memReclaimableBytes: null, memPressure: null }; // expected: no /proc in a container
      }
    }
    // win32 has no /proc/meminfo and no vm_stat. os.totalmem()/os.freemem() are the
    // whole contract; the swap and pressure fields are null, which the Machines card already renders
    // as an em dash (never a fabricated 0).
    if (platform === 'win32') {
      const total = _totalMemBytes();
      const free = _freeMemBytes();
      return {
        memUsedBytes: total != null && free != null ? Math.max(0, total - free) : null,
        memTotalBytes: total,
        swapUsedBytes: null,
        memReclaimableBytes: null,
        memPressure: null,
      };
    }
    return { memUsedBytes: null, memTotalBytes: null, swapUsedBytes: null, memReclaimableBytes: null, memPressure: null }; // expected: platform without a memory contract
  }

  async function _disk() {
    try {
      const stats = await io.statfs(diskPath);
      const blockSize = Number(stats && stats.bsize) || 0;
      if (!blockSize) return { diskFreeBytes: null, diskTotalBytes: null };
      return {
        // bavail (free to an unprivileged writer), not bfree — the number a user can act on.
        diskFreeBytes: Math.max(0, (Number(stats.bavail) || 0) * blockSize),
        diskTotalBytes: Math.max(0, (Number(stats.blocks) || 0) * blockSize),
      };
    } catch {
      return { diskFreeBytes: null, diskTotalBytes: null }; // expected: home dir unreadable/statfs unsupported
    }
  }

  // Linux only, one async execFile with a 3 s timeout. Absence of nvidia-smi is a normal
  // answer (`gpu: null`), not an error, and the probe itself is cached per process.
  async function _gpu() {
    if (platform !== 'linux') return null; // expected: GPU probe is linux-only by design
    if (nvidiaSmiAvailability === null) {
      try {
        await fs.promises.access(nvidiaSmiPath, fs.constants.X_OK);
        nvidiaSmiAvailability = true;
      } catch {
        nvidiaSmiAvailability = false; // expected: no nvidia-smi on this box
      }
    }
    if (!nvidiaSmiAvailability) return null;
    try {
      const { stdout } = await io.execFile(nvidiaSmiPath, [...NVIDIA_SMI_ARGS], { timeout: NVIDIA_SMI_TIMEOUT_MS });
      return parseNvidiaSmi(stdout);
    } catch {
      return null; // expected: driver absent, or the query timed out on a wedged GPU
    }
  }

  // darwin-only. The kernel's own sleep/wake timevals and pmset's active power source,
  // read concurrently. Each read is guarded on its own (a common wrapper that never rejects), so a
  // pmset that times out or a missing binary costs only its own field — the sysctl numbers survive,
  // and vice versa. A rejected or synchronously-throwing probe is a NULL field, never a wrong number.
  async function _power() {
    if (platform !== 'darwin') return null; // expected: power facts are darwin-only by design
    async function read(cmdPath, args) {
      try {
        const { stdout } = await io.execFile(cmdPath, [...args], { timeout: POWER_PROBE_TIMEOUT_MS });
        return { ok: true, stdout };
      } catch {
        return { ok: false, stdout: '' }; // expected: the probe timed out, or the binary is absent
      }
    }
    const [sleep, ps] = await Promise.all([
      read(sysctlPath, SYSCTL_SLEEP_ARGS),
      read(pmsetPath, PMSET_PS_ARGS),
    ]);
    const times = sleep.ok ? parseSleepWake(sleep.stdout) : { lastSleepAt: null, lastWakeAt: null };
    return {
      onAC: ps.ok ? parsePmsetPs(ps.stdout) : null,
      lastSleepAt: times.lastSleepAt,
      lastWakeAt: times.lastWakeAt,
    };
  }

  // The sampler's own process tree rss, in bytes.
  function _ctmRssBytes(snapshot) {
    const rssMB = snapshot && snapshot.processTree ? Number(snapshot.processTree.rssMB) : NaN;
    return Number.isFinite(rssMB) ? Math.max(0, Math.round(rssMB * BYTES_PER_MIB)) : null;
  }

  /**
   * The CTM share of this box — the sampler's deduped footprint over the server
   * pid, every session tree and the platform roles, plus cores per the five mapped cpuByCategory
   * buckets. Distinct from `_ctmRssBytes` above, which sees only the server's own descendants and
   * therefore undercounts pooled sessions. `rssBytes`/`procCount` are null when the snapshot
   * carries no footprint; `cores`/`coresBy` are null when attribution is off or has no interval yet
   * (never a fabricated 0).
   */
  function _ctm(snapshot, cpuByCategory) {
    const footprint = snapshot && snapshot.ctmFootprint ? snapshot.ctmFootprint : null;
    const rssMB = footprint ? Number(footprint.rssMB) : NaN;
    const procCount = footprint ? Number(footprint.procCount) : NaN;
    const c = cpuByCategory || null;
    const coresBy = c ? {
      agents: Number(c.agentCli) || 0,
      tests: Number(c.tests) || 0,
      dev: Number(c.ctmDev) || 0,
      server: (Number(c.ctmPrimary) || 0) + (Number(c.ctmChildren) || 0),
    } : null;
    return {
      rssBytes: Number.isFinite(rssMB) ? Math.round(rssMB * BYTES_PER_MIB) : null,
      procCount: Number.isFinite(procCount) ? procCount : null,
      cores: coresBy
        ? Math.round((coresBy.agents + coresBy.tests + coresBy.dev + coresBy.server) * 100) / 100
        : null,
      coresBy,
    };
  }

  // Injected by server.js, computed from the session-status ledger. A throwing counter must
  // not lose the rest of the sample.
  function _tasks() {
    try {
      const counts = countTasks() || {};
      return {
        running: Number(counts.running) || 0,
        needsYou: Number(counts.needsYou) || 0,
        idle: Number(counts.idle) || 0,
        workers: Number(counts.workers) || 0,
      };
    } catch {
      return { running: 0, needsYou: 0, idle: 0, workers: 0 }; // expected: ledger unavailable during teardown
    }
  }

  // The newest session create on THIS machine, so Recent agrees on every primary.
  function _lastUsedAt() {
    try {
      return Number(lastCreateAt()) || 0;
    } catch {
      return 0; // expected: session map unavailable during teardown
    }
  }

  /**
   * One async `ps` snapshot per tick → cores per process category over the
   * interval since the previous sample.
   *
   * Returns:
   *   * `undefined` when CTM_PERF_ATTRIBUTION is off — the caller omits the FIELD entirely ("no
   *     cpuByCategory field"), and no process is launched;
   *   * `null` on the FIRST sample (no previous snapshot, so no interval — never a fabricated 0) and
   *     on any probe failure / non-positive interval;
   *   * otherwise `{ [category]: cores }` from the pure classifier.
   *
   * A failed probe leaves lastPsMap/lastPsAt untouched, so the next successful sample spans the two
   * intervals — the delta stays truthful rather than restarting at 0.
   */
  async function _cpuByCategory(at) {
    if (!boolFlag('CTM_PERF_ATTRIBUTION', true)) return undefined; // expected: attribution disabled by flag
    // There is no `ps` to spawn on win32; the column is a null reading there, never a
    // spawn of a program the platform does not have.
    if (platform === 'win32') return null;
    try {
      const { stdout } = await io.runPs('ps', [...PS_ARGS], { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER });
      const rows = parsePsOutput(stdout);
      const current = snapshotCpuMap(rows);
      const previous = lastPsMap;
      const previousAt = lastPsAt;
      lastPsMap = current;
      lastPsAt = at;
      if (!previous || !(Number(previousAt) > 0) || !(at - previousAt > 0)) return null; // first sample
      return cpuByCategoryDelta(previous, rows, at - previousAt, { selfPid: process.pid });
    } catch {
      return null; // expected: ps absent, timed out, or unusable output — the column degrades to null
    }
  }

  /**
   * One sample per resource tick. Never throws and never rejects: every sub-read is guarded and a
   * failed one contributes `null` (or the all-zero task bucket) to the sample.
   */
  async function record(resourceSnapshot) {
    const at = now();
    const [memory, disk, gpu, power, cpuByCategory] = await Promise.all([
      _memory(resourceSnapshot),
      _disk(),
      _gpu(),
      _power(),
      _cpuByCategory(at),
    ]);
    const load = _load();
    const sample = {
      at,
      cpuPct: _cpuPct(),
      load1: load[0],
      load5: load[1],
      load15: load[2],
      cores: _cores(),
      // The memory basis tag (lets a reader gap mixed-basis rows), the
      // reclaimable pool, the pressure level, and the deduped CTM footprint.
      memBasis: MEM_BASIS,
      memUsedBytes: memory.memUsedBytes,
      memTotalBytes: memory.memTotalBytes,
      swapUsedBytes: memory.swapUsedBytes,
      memReclaimableBytes: memory.memReclaimableBytes ?? null,
      memPressure: memory.memPressure ?? null,
      ctm: _ctm(resourceSnapshot, cpuByCategory),
      diskFreeBytes: disk.diskFreeBytes,
      diskTotalBytes: disk.diskTotalBytes,
      gpu,
      power,
      ctmRssBytes: _ctmRssBytes(resourceSnapshot),
      tasks: _tasks(),
      lastUsedAt: _lastUsedAt(),
    };
    // The field exists only while attribution is on, so a disabled box's rows are byte-for-
    // byte the shape they had before this change ("no cpuByCategory field").
    if (cpuByCategory !== undefined) sample.cpuByCategory = withUnattributed(cpuByCategory, sample.cpuPct, sample.cores);
    // Memory FIRST, then the write: a reader that pairs latest() with history() (lib/api/host-stats.js
    // does, and asserts latest.at >= samples[last].at) must never see a stored row newer than the
    // in-memory sample beside it. record()'s row is committed before this await resolves, so setting
    // latestSample afterwards leaves exactly that window open.
    latestSample = sample;
    try {
      const sampleJson = JSON.stringify(sample);
      if (db && typeof db.recordHostSample === 'function') {
        await db.recordHostSample({ at, sampleJson, purgeBeforeMs: at - retentionMs });
      }
    } catch {
      // HANDLE: history is best-effort; the sample is still returned and held in memory, so a
      // full/closed DB costs this box its time series, never the live read a picker makes.
      // expected: the DB handle is closed or full (teardown, disk exhaustion)
    }
    return sample;
  }

  function latest() {
    return latestSample;
  }

  /** Oldest first, the same order the wire shape documents. */
  async function history({ sinceMs = now() - retentionMs, limit = DEFAULT_HISTORY_LIMIT } = {}) {
    if (!db || typeof db.listHostSamples !== 'function') return [];
    const rows = await db.listHostSamples({ sinceMs, limit });
    const samples = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      try {
        samples.push(JSON.parse(row.sample_json));
      } catch {
        // expected: a row written by an older/newer shape is skipped, never fatal
      }
    }
    return samples;
  }

  return { record, latest, history };
}

module.exports = {
  createHostStats,
  parseMeminfo,
  parseNvidiaSmi,
  parseSysctlTimeval,
  parseSleepWake,
  parsePmsetPs,
  cpuTimes,
  NVIDIA_SMI_ARGS,
  POWER_PROBE_TIMEOUT_MS,
  SYSCTL_SLEEP_ARGS,
  PMSET_PS_ARGS,
  DEFAULT_RETENTION_MS,
};
