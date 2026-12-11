'use strict';

// This watchdog runs on a SECOND
// thread of the same process, and that is the whole point of it. It is the only in-process
// observer that is frozen by a process suspension but NOT by a main-thread block, so:
//   1. Its own tick lateness measures suspension directly (`selfLateMs`), which replaces the
//      CPU-fraction inference (`likelySuspended = gap >= recordMs && cpuFrac < 0.1`). The
//      inference dropped every real off-CPU stall longer than `recordMs` (a main
//      thread blocked in one syscall burns ~0% CPU too, and it looks exactly like sleep).
//   2. It can take the native stack sample of the main thread WHILE the stall is open. A
//      sampler on the main thread can only ever fire after the stall has ended.
// A caveat that used to be folklore and is now load-bearing: `process.hrtime`,
// `performance.now` and `process.uptime` all read uv_hrtime (mach_continuous_time) and count
// through macOS sleep, so only thread lateness separates "this thread was blocked" from
// "every thread was frozen".
//
// The tick body is built by createWatchdogTicker() so tests can drive it with a fake clock;
// this module wires the real dependencies (and the interval) only when it IS the worker.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile: execFileReal } = require('node:child_process');
const { parentPort, workerData } = require('node:worker_threads');
const { buildStallRow, createHourlyCap, createStallSpanRing, stallInstance, stallLogPath, stallPort, DEFAULT_ROWS_PER_HOUR, STALL_SPAN_WINDOW_MS, MAX_STALL_SPANS, waitPeerKey, resolveWaitPeers } = require('../lib/mainloop-stall-row');
// The pure /proc readers moved out of this file
// into packages/shared/platform/main-thread-evidence.js, so Memda's watchdog worker can reuse them without requiring
// this file (which self-wires the ticker when it IS the worker). The two entry points this module
// exports are unchanged and behave identically; `module.exports` below is untouched.
const { linuxMainEvidence, linuxStallEvidence, newWaitAgg, linuxMainWaitSample, addWaitSample, waitEvidence } = require('@memda/shared/platform/main-thread-evidence');
// The procfs root comes from the platform seam, so this file spells no procfs path literal
// (platform-seam-lint pattern 15) -- exactly how lib/fd-evidence.js derives its limits path.
const { PROC_ROOT } = require('@memda/shared/platform/procfs');

// The sampling budget. Every tick for the
// first WAIT_SAMPLE_BUDGET samples, then every WAIT_SAMPLE_EVERYth tick -- so a 17 s stall costs about
// 40 + 80 samples, each a few small /proc reads.
const WAIT_SAMPLE_BUDGET = 40;
const WAIT_SAMPLE_EVERY = 4;

// A tick this late is not a missed beat: every thread in the process was frozen (macOS
// sleep, SIGSTOP, heavy paging). Below it, lateness is ordinary scheduling noise.
const SUSPEND_SELF_LATE_MS = 1000;
// Only sample while the worker itself is ticking promptly — a sample taken while the worker
// is behind captures the sampler's own lateness, not the main thread's stall.
const NATIVE_SAMPLE_MAX_SELF_LATE_MS = 250;
const NATIVE_SAMPLE_TIMEOUT_MS = 10000;
const NATIVE_SAMPLE_BINARY = '/usr/bin/sample';

// createWatchdogTicker(deps) -> { tick, state }
//
// deps (all optional; the defaults are the "no-op diagnostic" shape a test wants):
//   now()                -> ms wall clock (injectable fake clock)
//   readHeartbeat()      -> { wallMs, cpuMs }  the main thread's SharedArrayBuffer slots
//   readOpStamp()        -> { op, sessionId8, opStartedAtMs }  formatted op-stamp view
//   cpuMs()              -> this process's cumulative CPU ms
//   post(msg)            -> worker -> main thread message (stall-start/stall-record/
//                           stall-row/stall-end/suspended/native-sample)
//   writeRecord(row)     -> ctm-main-stalls.jsonl append of the stall row
//   writeStallFile(durationMs, cpuFrac, stallStartAt)
//   unlinkStallFile()
//   logPath              -> echoed back in the stall-record message
//   warn(line)           -> console.warn seam
//   execFile(file, args, opts, cb)  -> spawn seam for the native sampler
//   readFile(file, enc)  -> /proc read seam for the Linux stall evidence
//   platform, pid        -> darwin gate / target pid of the native sample and /proc reads
//   intervalMs, thresholdMs, recordMs
//   role, instance, port, rowsPerHour  -> stamped into the row
//   stallSpanWindowMs, maxStallSpans -> the measured-span ring bounds
//   nativeSample         -> { dir, minMs = 1000, seconds = 2 } (absent => never sample)
//   selfSlots            -> BigInt64Array(3) view of the caller's SharedArrayBuffer:
//                           [0] this tick's time, [1] suspendedFrom, [2] suspendedTo (0 none)
function createWatchdogTicker(deps = {}) {
  const {
    now = Date.now,
    readHeartbeat = () => ({ wallMs: 0, cpuMs: 0 }),
    readOpStamp = () => ({ op: 'none', sessionId8: 'none', opStartedAtMs: 0 }),
    cpuMs = () => 0,
    post = () => {},
    writeRecord = () => {},
    writeStallFile = () => {},
    unlinkStallFile = () => {},
    logPath = '',
    warn = () => {},
    execFile = null,
    readFile = fs.readFileSync,
    readlink = fs.readlinkSync,
    // The fd-table scan seam for wait-peer resolution (readdirSync + the procfs root). The
    // test drives it with the real fs; the procfs root comes from the platform seam.
    readdirSync = fs.readdirSync,
    procRoot = PROC_ROOT,
    platform = process.platform,
    arch = process.arch,
    home = os.homedir(),
    pid = process.pid,
    // While the row window is open on Linux, sample the main thread's blocked
    // syscall on every tick until the budget, then every 4th. Default ON; the server passes the
    // CTM_MAIN_WATCHDOG_WAIT_SAMPLES flag through workerData.
    waitSamples = true,
    intervalMs = 100,
    thresholdMs = 500,
    recordMs = 200,
    nativeSample = null,
    selfSlots = null,
    role = 'unknown',
    instance = 'primary',
    port = 0,
    rowsPerHour = DEFAULT_ROWS_PER_HOUR,
    stallSpanWindowMs = STALL_SPAN_WINDOW_MS,
    maxStallSpans = MAX_STALL_SPANS,
  } = deps;

  const tickIntervalMs = Math.max(25, Number(intervalMs) || 100);
  const tickThresholdMs = Math.max(tickIntervalMs * 2, Number(thresholdMs) || 500);
  // The ROW threshold is no longer clamped up to the stall latch's threshold --
  // rows are required from 200 ms while the console line and the stall file keep the 500 ms one.
  const tickRecordMs = Math.max(100, Number(recordMs) || 200);
  const sampleDir = nativeSample && nativeSample.dir ? String(nativeSample.dir) : '';
  const sampleMinMs = Math.max(1, Number(nativeSample && nativeSample.minMs) || 1000);
  const sampleSeconds = Math.max(1, Number(nativeSample && nativeSample.seconds) || 2);
  // At most CTM_MAINLOOP_STALL_ROWS_PER_HOUR rows per process per hour; the first row after
  // a suppressed stretch carries how many rows the cap swallowed.
  const cap = createHourlyCap({ limit: rowsPerHour, now });
  // The MEASURED stall spans, in a ring that the hourly ROW cap never touches. The main
  // thread reads this (over the worker's existing `post` channel) to answer "was the box blocked?"
  // from measurements instead of a per-tick lateness sum.
  const stallSpans = createStallSpanRing({ now, windowMs: stallSpanWindowMs, maxEntries: maxStallSpans });

  let lastTickAt = 0;
  // When the worker's own tick came back late, the process was frozen between
  // lastTickAt and now. The main gap is measured from max(hb.wallMs, resumedAt) so the
  // catch-up work the main thread does on wake cannot be read as a stall.
  let resumedAt = 0;
  let suspendedFrom = 0;
  let suspendedTo = 0;
  let stalled = false;
  let stallStart = 0;
  let lastLogAt = 0;
  let lastStallFileAt = 0;
  let nativeSampled = false;
  // The open row window, or null. See openRecordWindow/closeRecordWindow below.
  let recordWindow = null;

  function endStall(at) {
    stalled = false;
    post({ type: 'stall-end', at, durationMs: Math.max(0, at - stallStart) });
    unlinkStallFile();
  }

  // Take ONE wait sample of the main thread and fold it into the window aggregate.
  // linuxMainWaitSample() never throws, but a defensive try keeps the tick safe.
  function sampleWait(win) {
    if (!win || !win.waitAgg) return;
    try {
      const sample = linuxMainWaitSample(pid, {
        readFile, readlink, arch, home, fdCache: win.fdCache,
      });
      if (sample) {
        addWaitSample(win.waitAgg, sample);
        maybeResolvePeer(win, sample);
      }
    } catch {
      /* expected: the wait sampler is diagnostic-only -- it must never throw into the watchdog tick */
    }
  }

  // The fd the main thread is blocked on, from its own syscall line (arg0 of `read`). Read
  // here because linuxMainWaitSample does not hand the fd back; it runs at most once per distinct
  // pipe/socket inode per window (see the peerCache latch in maybeResolvePeer).
  function mainThreadWaitFd() {
    try {
      const raw = String(readFile(path.join(procRoot, String(pid), 'task', String(pid), 'syscall'), 'utf8')).trim();
      const parts = raw.split(/\s+/);
      if (!/^\d+$/.test(parts[0])) return null;
      const fd = Number.parseInt(parts[1], 16);
      return Number.isInteger(fd) && fd >= 0 ? fd : null;
    } catch {
      return null; // expected: the syscall line is unreadable (EPERM/ESRCH) -- no own fd to exclude
    }
  }

  // Resolve the peer(s) of a pipe/socket wait ONCE per distinct inode per row window, so the
  // row names the process holding the other end. Latches the cache BEFORE the scan, so a target seen
  // on many ticks is never re-scanned; any failure leaves the entry null and the wait entry without
  // `peer`. It never throws and never delays the row.
  function maybeResolvePeer(win, sample) {
    const key = waitPeerKey(sample && sample.target);
    if (!key || !win.peerCache || win.peerCache.has(key)) return;
    win.peerCache.set(key, null); // latch before the scan: one resolution per inode per window
    try {
      const children = win.linuxStart && Array.isArray(win.linuxStart.children)
        ? win.linuxStart.children.map((child) => child && child.pid)
        : [];
      const peers = resolveWaitPeers({
        target: sample.target,
        ownPid: pid,
        ownFd: mainThreadWaitFd(),
        pids: children,
        readDir: readdirSync,
        readLink: readlink,
        readFile,
        home,
        procRoot,
      });
      if (peers) win.peerCache.set(key, peers);
    } catch {
      /* expected: peer resolution is diagnostic-only -- a failure omits `peer`, never throws */
    }
  }

  // The per-tick budget. The opening tick is sample #1 (see openRecordWindow)
  // every later tick counts up and samples while under the budget, then every 4th.
  function sampleTick(win) {
    if (!win || !win.waitAgg) return;
    win.ticks += 1;
    if (win.waitAgg.total < WAIT_SAMPLE_BUDGET || win.ticks % WAIT_SAMPLE_EVERY === 0) sampleWait(win);
  }

  // The row window opens the first tick the main gap reaches the record
  // threshold. Its evidence -- the Linux /proc snapshot, the stamped op and the main thread's
  // cumulative CPU at that moment -- is captured ONCE here, then reused when the window closes.
  function openRecordWindow(hb, at, gapMs) {
    recordWindow = {
      startedAt: Math.max(Number(hb.wallMs) || 0, resumedAt),
      cpuStart: Number(hb.cpuMs) || 0,
      op: readOpStamp().op,
      linuxStart: platform === 'linux' ? linuxMainEvidence(pid, readFile) : null,
      // The wait histogram, the per-window fd -> target cache and the tick counter. The
      // histogram is null off Linux (or when the flag is off), which is what makes every later sample
      // a no-op -- no /proc read happens at all.
      waitAgg: platform === 'linux' && waitSamples ? newWaitAgg() : null,
      fdCache: new Map(),
      // Inode (`pipe:[n]` / `socket:[n]`) -> resolved peer list, or null once a lookup found
      // none. Resolving once per distinct inode per window keeps the fd-table scan off the hot path.
      peerCache: new Map(),
      ticks: 0,
    };
    post({ type: 'stall-record', at, startedAt: recordWindow.startedAt, gapMs, logPath });
    sampleWait(recordWindow); // the opening tick is sample #1
  }

  // ...and the row is written here, when the main heartbeat has caught up. `endedAt` is the main
  // thread's own resume stamp, so `blockedMs` is the stall's TRUE length -- not the gap at record
  // time, which is what the file held before (every row sat in [2000, 2119]).
  // `suspended` marks a window a measured process suspension cut short: every thread was frozen, so
  // the row is filed as 'suspended' rather than blaming the main thread.
  function closeRecordWindow(hb, endedAt, suspended) {
    const win = recordWindow;
    recordWindow = null;
    const startedAt = win.startedAt;
    const end = Math.max(startedAt, Number(endedAt) || startedAt);
    const blockedMs = end - startedAt;
    const cpuDelta = Math.max(0, (Number(hb && hb.cpuMs) || 0) - win.cpuStart);
    // The window's wait histogram rides additively on the linux object (the row's
    // `linux` field is passed through as-is, so no copy). When the snapshot read failed but samples
    // exist, the histogram alone becomes `linux`.
    let linux = platform === 'linux'
      ? linuxStallEvidence(win.linuxStart, linuxMainEvidence(pid, readFile))
      : null;
    const waits = waitEvidence(win.waitAgg);
    // Fold each wait entry's resolved peer (if any) onto the entry itself, keyed by the
    // pipe/socket object the wait was on. The field is additive; an entry with no peer is unchanged.
    if (waits && win.peerCache && win.peerCache.size) {
      for (const entry of waits.waits) {
        const key = waitPeerKey(entry && entry.target);
        const peers = key ? win.peerCache.get(key) : null;
        if (peers && peers.length) entry.peer = peers;
      }
    }
    if (waits) linux = linux ? Object.assign(linux, waits) : waits;
    // The MEASURED span goes into the uncapped ring and is pushed to the main thread
    // BEFORE the hourly row cap below -- the cap drops rows, never the measurement. A measured
    // process suspension is NOT main-loop blocked time (the incident store this read replaces
    // excludes it too, lib/mainloop-observability.js's `!_suspectedSleep` gate), so a suspended
    // window is not ringed. The window only opens at gap >= tickRecordMs, so `blockedMs` is at
    // least the record threshold; the guard makes that explicit.
    if (!suspended && blockedMs >= tickRecordMs) {
      stallSpans.note(startedAt, end);
      post({ type: 'stall-spans', at: end, spans: stallSpans.list(end), windowMs: stallSpanWindowMs });
    }
    const verdict = cap.admit(end, blockedMs);
    if (!verdict.ok) return; // over the hourly cap: dropped, and counted into the next row
    const row = buildStallRow({
      role,
      instance,
      port,
      pid,
      startedAt,
      endedAt: end,
      cpuFraction: blockedMs > 0 ? cpuDelta / blockedMs : 0,
      op: win.op,
      linux,
      suspended: !!suspended,
      suppressed: verdict.suppressed,
      suppressedMs: verdict.suppressedMs,
    });
    writeRecord(row);
    post({ type: 'stall-row', at: end, row });
  }

  // ONE native stack sample of the main thread per worker, taken while the
  // main heartbeat is still stale by >= minMs. Only the worker can do this during the
  // stall, and only when the worker itself is on time — otherwise the sample would be of
  // the sampler. Latch first: a failed spawn must not retry on every later tick.
  function maybeTakeNativeSample(gapMs, selfLateMs, at) {
    if (nativeSampled) return;
    if (!sampleDir || platform !== 'darwin' || typeof execFile !== 'function') return;
    if (!(gapMs >= sampleMinMs)) return;
    if (!(selfLateMs < NATIVE_SAMPLE_MAX_SELF_LATE_MS)) return;
    nativeSampled = true;
    try {
      const file = path.join(sampleDir, `main-stall-${new Date(at).toISOString().replace(/:/g, '-')}.txt`);
      execFile(NATIVE_SAMPLE_BINARY, [String(pid), String(sampleSeconds), '-mayDie', '-file', file], { timeout: NATIVE_SAMPLE_TIMEOUT_MS }, () => {
        /* expected: sampling is diagnostic-only — a missing/denied /usr/bin/sample is never actionable here */
      });
      post({ type: 'native-sample', file, gapMs });
    } catch (e) {
      /* expected: native sampling is best-effort and must never throw into the watchdog tick */
      warn(`[main-stall] native sample could not be spawned: ${e && e.message}`);
    }
  }

  function tick() {
    const at = now();
    const selfLateMs = lastTickAt ? Math.max(0, at - lastTickAt - tickIntervalMs) : 0;

    const suspendedNow = selfLateMs >= SUSPEND_SELF_LATE_MS;
    if (suspendedNow) {
      suspendedFrom = lastTickAt;
      suspendedTo = at;
      resumedAt = at;
      post({ type: 'suspended', fromMs: suspendedFrom, toMs: suspendedTo });
      if (stalled) endStall(at);
    }

    lastTickAt = at;
    if (selfSlots) {
      // 0 when there is no measurement, so the reader can tell "no suspension seen" from
      // "no watchdog at all".
      Atomics.store(selfSlots, 0, BigInt(lastTickAt));
      Atomics.store(selfSlots, 1, BigInt(suspendedFrom));
      Atomics.store(selfSlots, 2, BigInt(suspendedTo));
    }

    const hb = readHeartbeat();
    if (!hb || !hb.wallMs) return;
    const gap = at - Math.max(Number(hb.wallMs) || 0, resumedAt);
    const cpuDelta = Math.max(0, cpuMs() - (Number(hb.cpuMs) || 0));
    const cpuFrac = gap > 0 ? cpuDelta / gap : 0;

    maybeTakeNativeSample(gap, selfLateMs, at);

    // The row window is evaluated BEFORE the stall latch below, which returns early.
    // A stall that jumps straight from a healthy heartbeat to >= thresholdMs in one tick must
    // still open its window (and so be recorded), and the window must close on the first tick the
    // heartbeat has caught up — not on the stall latch's own 500 ms recovery.
    if (suspendedNow) {
      // Every thread was frozen: whatever window was open ended at the last pre-freeze tick.
      if (recordWindow) closeRecordWindow(hb, suspendedFrom, true);
    } else if (gap >= tickRecordMs) {
      // The window is already open -- this tick is the branch that used to do nothing.
      // Sample on the tick budget so the row sees the DOMINANT wait, not the open-time instant.
      if (!recordWindow) openRecordWindow(hb, at, gap);
      else sampleTick(recordWindow);
    } else if (recordWindow) {
      closeRecordWindow(hb, Number(hb.wallMs) || at, false);
    }

    if (gap >= tickThresholdMs) {
      if (!stalled) {
        stalled = true;
        // A stall that opens after a measured suspension starts at the resume, not before it.
        stallStart = Math.max(Number(hb.wallMs) || 0, resumedAt);
        lastStallFileAt = 0;
        const { op, sessionId8 } = readOpStamp();
        post({
          type: 'stall-start', at, gapMs: gap, cpuFrac,
          op, sessionId8,
        });
      }
      if (at - lastLogAt >= 500) {
        lastLogAt = at;
        warn(`[main-stall] main heartbeat delayed ${Math.round(gap)}ms pid=${pid} cpu=${Math.round(cpuFrac * 100)}%`);
      }
      if (at - lastStallFileAt >= tickRecordMs) {
        // Unchanged behaviour, and deliberately still keyed off recordMs: the session-host callers
        // pass recordMs 2000, so their stall file is rewritten no faster than before.
        lastStallFileAt = at;
        writeStallFile(at - stallStart, cpuFrac, stallStart);
      }
      return;
    }

    if (stalled) endStall(at);
  }

  return {
    tick,
    // `stallSpans()` is the measured-span ring as the worker sees it (pruned, bounded)
    // the same list rides the `stall-spans` message to the main thread.
    stallSpans: () => stallSpans.list(),
    state: () => ({ lastTickAt, resumedAt, suspendedFrom, suspendedTo, stalled, nativeSampled }),
  };
}

// -----------------------------------------------------------------------------------------
// The worker wiring: real dependencies, real interval. Only runs inside the worker thread —
// `require()`ing this module from a test or from the main thread stays side-effect free.
// -----------------------------------------------------------------------------------------
if (parentPort && workerData && workerData.shared) {
  const heartbeat = new BigInt64Array(workerData.shared);
  const intervalMs = Math.max(25, Number(workerData.intervalMs || 100));
  const thresholdMs = Math.max(intervalMs * 2, Number(workerData.thresholdMs || 500));
  // No longer clamped up to thresholdMs -- the row threshold is its own knob.
  const recordMs = Math.max(100, Number(workerData.recordMs || 200));
  const pid = Number(workerData.pid || process.pid);
  const role = String(workerData.role || 'unknown').slice(0, 80);
  // A dev or test instance keeps its stall rows under its own data directory, so the
  // shared log no longer mixes every instance (and every short-lived test process) that ever ran.
  const instance = workerData.instance === 'dev' || workerData.instance === 'test' || workerData.instance === 'primary'
    ? workerData.instance
    : stallInstance(process.env);
  const port = Number(workerData.port) || stallPort(process.env);
  const rowsPerHour = Math.max(1, Number(workerData.rowsPerHour) || DEFAULT_ROWS_PER_HOUR);
  const logPath = workerData.logPath || stallLogPath({
    instance,
    dataDir: require('../lib/data-dir').getDataDir(),
    logDir: path.join(os.homedir(), '.memda', 'logs'),
  });

  // The stall-file path and the op table are both optional --
  // absent means exactly today's behaviour. When present, the shared buffer carries
  // two extra BigInt64 slots (op-started-at, packed sessionId32<<32|opCode) that the
  // main thread stamps immediately before running an op; this worker can read them
  // even while the main thread is wedged, since it's shared memory, not an IPC call.
  const stallFilePath = workerData.stallFilePath ? String(workerData.stallFilePath) : '';
  // The op table is MUTABLE and a COPY of workerData.opTable. The session host passes a
  // static table (and never messages); the server's ops are dynamic strings, so lib/perf-tracker.js
  // interns each name and posts `{ type: 'op-name', code, name }`, which the handler below writes
  // into this copy. Index IS the opCode (0 = 'none'), and 1024 is the intern ceiling — the same
  // MAX_OPS lib/perf-tracker.js enforces, so a malformed message can never grow the array without
  // bound.
  const MAX_OP_CODE = 1024;
  let opTable = Array.isArray(workerData.opTable) ? workerData.opTable.slice() : null;
  // The caller's third SharedArrayBuffer, 3 BigInt64 slots. Absent means
  // "nobody is reading my measured suspension" -- the tick still works.
  const selfSlots = workerData.selfShared ? new BigInt64Array(workerData.selfShared) : null;
  // { dir, minMs, seconds }. Absent means never sample -- the session-host
  // callers (lib/host-self-truth-watchdog.js) pass no nativeSample on purpose.
  const nativeSample = workerData.nativeSample && typeof workerData.nativeSample === 'object'
    ? workerData.nativeSample
    : null;

  function cpuMs() {
    const u = process.cpuUsage();
    return Math.round((u.user + u.system) / 1000);
  }

  function readHeartbeat() {
    return {
      wallMs: Number(Atomics.load(heartbeat, 0)),
      cpuMs: Number(Atomics.load(heartbeat, 1)),
    };
  }

  // hasOpSlots: the shared buffer only carries the op-stamp slots when the caller
  // allocated 32 bytes (4 int64 slots) instead of the original 16 (2 slots) --
  // reading slots 2/3 on a 2-slot buffer would throw a RangeError.
  const hasOpSlots = heartbeat.length >= 4;

  function opName(opCode) {
    if (!opTable) return 'none';
    return opTable[opCode] || 'none';
  }

  function sessionId8(sid32) {
    if (!sid32) return 'none';
    return (sid32 >>> 0).toString(16).padStart(8, '0');
  }

  function readOpStamp() {
    if (!hasOpSlots) return { op: 'none', sessionId8: 'none', opStartedAtMs: 0 };
    const opStartedAtMs = Number(Atomics.load(heartbeat, 2));
    const packed = Atomics.load(heartbeat, 3);
    const opCode = Number(packed & 0xffffffffn);
    const sid32 = Number((packed >> 32n) & 0xffffffffn) >>> 0;
    return { op: opName(opCode), sessionId8: sessionId8(sid32), opStartedAtMs };
  }

  // One `op-name` message per distinct op name, so a
  // stall that opens later resolves that code to the full name. A table-less caller (the server
  // passes none) grows one lazily on the first message; a static-table caller never sends any, so
  // its behaviour is unchanged.
  parentPort.on('message', (msg) => {
    if (!msg || msg.type !== 'op-name') return;
    const code = Number(msg.code);
    if (!Number.isInteger(code) || code <= 0 || code > MAX_OP_CODE) return;
    if (!opTable) opTable = [];
    opTable[code] = String(msg.name);
  });

  function writeStallFile(durationMs, cpuFrac, stallStartAt) {
    if (!stallFilePath) return;
    try {
      const { op, sessionId8: sid, opStartedAtMs } = readOpStamp();
      const payload = {
        pid,
        role,
        stallStartAt,
        durationMs,
        cpuFrac,
        op,
        sessionId8: sid,
        opStartedAt: opStartedAtMs,
      };
      fs.mkdirSync(path.dirname(stallFilePath), { recursive: true });
      const tmpPath = `${stallFilePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload));
      fs.renameSync(tmpPath, stallFilePath);
    } catch { /* expected: stall-file write must never throw into the watchdog tick */ }
  }

  function unlinkStallFile() {
    if (!stallFilePath) return;
    try {
      fs.unlinkSync(stallFilePath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') { /* expected: best-effort cleanup, never throw */ }
    }
  }

  // The row object itself — one line per stall, written at stall end.
  function writeRecord(row) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, JSON.stringify(row) + '\n');
    } catch { /* expected: the stall row write must never throw into the watchdog tick */ }
  }

  const ticker = createWatchdogTicker({
    now: Date.now,
    readHeartbeat,
    readOpStamp,
    cpuMs,
    post: (msg) => parentPort.postMessage(msg),
    writeRecord,
    writeStallFile,
    unlinkStallFile,
    logPath,
    warn: (line) => console.warn(line),
    execFile: execFileReal,
    readFile: fs.readFileSync,
    readlink: fs.readlinkSync,
    platform: process.platform,
    arch: process.arch,
    home: os.homedir(),
    pid,
    intervalMs,
    thresholdMs,
    recordMs,
    // Default ON unless the caller passed waitSamples:false. workerData.waitSamples
    // comes from lib/mainloop-observability.js's CTM_MAIN_WATCHDOG_WAIT_SAMPLES read.
    waitSamples: workerData.waitSamples !== false,
    nativeSample,
    selfSlots,
    role,
    instance,
    port,
    rowsPerHour,
  });

  setInterval(ticker.tick, intervalMs);
}

module.exports = { createWatchdogTicker, linuxMainEvidence, linuxStallEvidence, waitPeerKey, resolveWaitPeers };
