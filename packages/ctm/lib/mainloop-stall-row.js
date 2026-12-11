'use strict';

// The main-loop stall ROW and the pure
// decisions behind it. Before this, a stall reached the database only as a per-minute summary on
// a typing rollup — so a stall in a minute with no keystroke left no row at all — and
// the watchdog thread's own JSONL line held the gap measured at record time, not the stall's
// length (the recorded gap clustered in a narrow band and did not track the stall's real length).
//
// This module is deliberately dependency-free and side-effect-free: the watchdog worker thread
// (workers/watchdog-worker.js) requires it, and every decision it makes (the class, the row
// shape, the hourly cap, the instance name and stall-log path) is a pure function of its input,
// so the unit tests drive it with fixture /proc text and injected clocks only.

const path = require('node:path');

const STALL_SCHEMA = 1;
// "A boot writes one row … cap 120 rows per hour per process (CTM_MAINLOOP_STALL_ROWS_PER_HOUR)".
const DEFAULT_ROWS_PER_HOUR = 120;
const STALL_LOG_FILE = 'ctm-main-stalls.jsonl';
const DEFAULT_CTM_PORT = 3456;
const HOUR_MS = 3600 * 1000;

// The watchdog thread's MEASURED stall
// spans are kept in an uncapped ring — uncapped by the 120/h ROW cap below — so the box's
// `mainLoopBlockedMs` can be summed from what the watchdog actually measured instead of a per-tick
// lateness sum, which saturates under steady load (a loop whose 50 ms timer ran 300 ms late booked
// 50,000 ms of a 60,000 ms window; the probe report is the deciding fact). The ring is bounded by
// TIME (spans older than the window are pruned) and by COUNT (at most 512 entries), never by the
// hourly row cap.
const STALL_SPAN_WINDOW_MS = 120 * 1000;
const MAX_STALL_SPANS = 512;

// blockedMsWithin(spans, startMs, endMs) -> the total measured stall ms that overlaps [startMs,
// endMs], counting only each span's overlap with the window (a span that started 70 s ago and ended
// 50 s ago contributes 10,000 ms to a 60 s window, not its full 20,000 ms). Pure; never mutates.
function blockedMsWithin(spans, startMs, endMs) {
  const start = Number(startMs);
  const end = Number(endMs);
  if (!Array.isArray(spans) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  let total = 0;
  for (const span of spans) {
    const s = Number(span && span.startedAt);
    const e = Number(span && span.endedAt);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    const overlap = Math.min(e, end) - Math.max(s, start);
    if (overlap > 0) total += overlap;
  }
  return total;
}

// createStallSpanRing({ now, windowMs, maxEntries }) -> { note(startedAt, endedAt), list(atMs),
// blockedMsWithin(startMs, endMs, atMs), state() }
//
// The watchdog worker's ring of measured {startedAt, endedAt} spans. `note()` appends one span and
// then prunes: spans whose end is older than `windowMs` are dropped, and the ring is truncated to
// its `maxEntries` most recent entries. `list()` / `blockedMsWithin()` prune first, so a reader
// that never notes still sees a bounded ring. A span is recorded as given — the CALLER decides the
// record threshold (the worker only notes spans at or above its row recordMs).
function createStallSpanRing({ now = Date.now, windowMs = STALL_SPAN_WINDOW_MS, maxEntries = MAX_STALL_SPANS } = {}) {
  const window = Math.max(1, Number(windowMs) || STALL_SPAN_WINDOW_MS);
  const max = Math.max(1, Number(maxEntries) || MAX_STALL_SPANS);
  let spans = [];
  function prune(atMs) {
    const at = Number.isFinite(Number(atMs)) ? Number(atMs) : Number(now()) || 0;
    const cutoff = at - window;
    // Spans are appended in non-decreasing `endedAt` order (the clock moves forward), so a live
    // head means every entry is live too — the filter only has to run once the head has aged out.
    if (spans.length && spans[0].endedAt < cutoff) spans = spans.filter((s) => s.endedAt >= cutoff);
    if (spans.length > max) spans = spans.slice(spans.length - max);
    return spans;
  }
  return {
    note(startedAt, endedAt) {
      const s = Number(startedAt) || 0;
      const e = Math.max(s, Number(endedAt) || 0);
      spans.push({ startedAt: s, endedAt: e });
      prune(e);
      return { startedAt: s, endedAt: e };
    },
    list(atMs) {
      prune(atMs);
      return spans.map((s) => ({ startedAt: s.startedAt, endedAt: s.endedAt }));
    },
    blockedMsWithin(startMs, endMs, atMs) {
      prune(atMs == null ? endMs : atMs);
      return blockedMsWithin(spans, startMs, endMs);
    },
    state: () => ({ count: spans.length, windowMs: window, maxEntries: max }),
  };
}

// Ordered rules, evaluated top to bottom, first match wins. The caller supplies one flat
// sample — the watchdog thread reads the /proc half off the stall's evidence object.
//
// Classes, in rule order: suspended, stopped, swap-in, page-in, io-wait,
// runqueue, js-sync, syscall-other, unknown. 'swap-in' is new; before it, a fault-driven
// stall during which the process held swapped pages was booked as 'page-in' (or 'js-sync' when
// cpuFraction >= 0.5), so a heap swap-in was invisible in the daily census.
//
// NOTE: the `gc` rule ("the GC observer reported a pause covering >= 50 %
// of the stall") is NOT implemented. The only GC observer in the tree is lib/perf-tracker.js's
// PerformanceObserver on 'gc', which lives in the MAIN thread's module instance and is not
// readable from the watchdog thread without new main-thread work (a shared-memory hand-off), which
// is exactly the condition for leaving it out. Every other class is reachable.
function classifyStall(sample = {}) {
  const blockedMs = Number(sample.blockedMs);
  const state = typeof sample.state === 'string' ? sample.state : '';
  const wchan = typeof sample.wchan === 'string' ? sample.wchan : '';
  const majflt = Number.isFinite(sample.majflt) ? sample.majflt : null;
  const runDelayMs = Number.isFinite(sample.runDelayMs) ? sample.runDelayMs : null;
  const cpuFraction = Number.isFinite(sample.cpuFraction) ? sample.cpuFraction : null;
  const vmSwapKb = Number.isFinite(sample.vmSwapKb) ? sample.vmSwapKb : null;

  // 1. The suspension detector fired: every thread in the process was frozen, not just main.
  if (sample.suspended) return 'suspended';
  // 2. A job-control stop (SIGSTOP) or a traced thread.
  if (state === 'T' || state === 't') return 'stopped';
  // 3a. Swap-in: a major fault during the stall while the process itself holds
  //     swapped-out pages, so the fault brought the main thread's own heap back from swap. Ordered
  //     BEFORE rule 3 so a heap swap-in is not folded into code-page faults as 'page-in' -- and
  //     before rule 7, so being on the CPU while faulting is not misread as pure JS work ('js-sync').
  if (majflt != null && majflt > 0 && vmSwapKb != null && vmSwapKb > 0) return 'swap-in';
  // 3. Paging the image back in: a major fault during the stall, or a folio wait channel.
  if ((majflt != null && majflt > 0) || wchan.startsWith('folio_')) return 'page-in';
  // 4. Uninterruptible IO sleep.
  if (state === 'D') return 'io-wait';
  // 5. Runnable but never scheduled: it spent most of the stall waiting on a CPU. The 0.5 split
  //    matches lib/event-loop-incidents.js's busy/descheduled summarize().
  if (runDelayMs != null && blockedMs > 0 && runDelayMs >= 0.5 * blockedMs) return 'runqueue';
  // 6. (gc — omitted, see the note above.)
  // 7. On the CPU the whole time: a synchronous JavaScript block.
  if (cpuFraction != null && cpuFraction >= 0.5) return 'js-sync';
  // 8. Blocked in a syscall the kernel names but scheduled normally while waiting.
  if (wchan && wchan !== '0') return 'syscall-other';
  return 'unknown';
}

// buildStallRow(input) -> the row. `stack` / `captureLagMs` / `lateCapture` are the
// fields and are pinned to their "no capture" values here (out of scope).
function buildStallRow(input = {}) {
  const startedAt = Number(input.startedAt) || 0;
  const endedAt = Number(input.endedAt) || 0;
  const blockedMs = Math.max(0, endedAt - startedAt);
  const linux = input.linux && typeof input.linux === 'object' ? input.linux : null;
  const cpuFraction = Number.isFinite(input.cpuFraction) ? input.cpuFraction : 0;
  const op = typeof input.op === 'string' && input.op && input.op !== 'none' ? input.op : '';
  return {
    schema: STALL_SCHEMA,
    role: typeof input.role === 'string' && input.role ? input.role : 'unknown',
    instance: input.instance === 'dev' || input.instance === 'test' ? input.instance : 'primary',
    port: Number(input.port) || 0,
    pid: Number(input.pid) || 0,
    startedAt,
    endedAt,
    blockedMs,
    cpuFraction,
    op,
    class: classifyStall({
      suspended: !!input.suspended,
      state: linux && linux.state,
      wchan: linux && linux.wchan,
      majflt: linux && linux.majflt,
      runDelayMs: linux && linux.runDelayMs,
      vmSwapKb: linux && linux.vmSwapKb,
      blockedMs,
      cpuFraction,
    }),
    stack: null,
    captureLagMs: null,
    lateCapture: false,
    // The row's linux object is the evidence object itself, so it carries linuxStallEvidence()'s
    // `vmSwapKb` with no copy -- the field is additive and absent when no status
    // could be read. It adds `waits`/`waitSamples`/
    // `otherSamples` the same way: the worker merges waitEvidence() into this object, and the row
    // carries it through verbatim. No logic here changes.
    linux,
    suppressed: Math.max(0, Number(input.suppressed) || 0),
    // The cap drops ROWS, and the count alone hides how much blocked time they held.
    // `suppressedMs` is the summed blockedMs of the rows this row's `suppressed` count dropped.
    suppressedMs: Math.max(0, Number(input.suppressedMs) || 0),
  };
}

// A row already names WHAT the main thread was
// blocked on (`linux.waits[].target`, e.g. `pipe:[1410895629]`), but not WHO holds the other end.
// Over one 24 h window ~240 s of stalls were the main thread in `read` on a pipe (wchan
// `anon_pipe_read`), each on a DIFFERENT pipe, and 619 of 646 main-thread spawns go through the
// spawn broker -- so the peer could not be read back from the row. This resolves it: scan the CTM
// process's own fd table and its direct children's, readlink each fd, and keep the pids whose fd
// points at the SAME kernel object (`pipe:[<inode>]` / `socket:[<inode>]`), excluding the main
// thread's own fd. Bounded (64 children, 4096 fds), best-effort (never throws), Linux-only by the
// caller (the worker wires it only when platform === 'linux').
const PEER_MAX_CHILD_PIDS = 64;
const PEER_MAX_FDS = 4096;
const PEER_CMD_MAX = 160;

// The kernel object a wait target names, or null. Only the two shapes this resolves are matched;
// a regular file / anon_inode / `running` is not a peer-shaped wait.
function waitPeerKey(target) {
  const m = /^(?:pipe|socket):\[\d+\]$/.exec(typeof target === 'string' ? target.trim() : '');
  return m ? m[0] : null;
}

// A peer's command line: procfs `<pid>/cmdline`, NUL-separated, the home prefix folded to `~`,
// clipped to 160 chars. An unreadable/empty cmdline is '' (the pid is still reported).
function peerCmd(readFile, procRoot, pid, home) {
  let raw;
  try {
    raw = String(readFile(path.join(procRoot, String(pid), 'cmdline')));
  } catch {
    return ''; // expected: the peer exited between the readdir and its cmdline read -- report the pid anyway
  }
  let cmd = raw.split('\0').join(' ').trim();
  if (home && home !== '/' && cmd.startsWith(home)) cmd = `~${cmd.slice(home.length)}`;
  return cmd.length > PEER_CMD_MAX ? cmd.slice(0, PEER_CMD_MAX) : cmd;
}

// resolveWaitPeers(input) -> [{ pid, cmd }] | null
//
// input: { target, ownPid, ownFd, pids, readDir, readLink, readFile, home, procRoot } — the three
// readers are injected so this module stays a pure decision (the watchdog worker passes fs; a test
// passes fixtures). Returns the pids holding an fd whose readlink equals `target`, or null when
// there is none (a non-pipe target, an unreadable fd table, or a caller missing an io seam). It
// NEVER throws: any failure returns null so the caller's row is still written. `ownFd` is the main
// thread's own fd -- the one it is blocked on -- and is excluded so the reader is never its own peer.
function resolveWaitPeers(input = {}) {
  try {
    const target = waitPeerKey(input.target);
    if (!target) return null;
    const { readDir, readLink, readFile } = input;
    if (typeof readDir !== 'function' || typeof readLink !== 'function' || typeof readFile !== 'function') return null;
    const procRoot = input.procRoot == null ? '' : String(input.procRoot);
    if (!procRoot) return null;
    const home = input.home;
    const ownPid = Number(input.ownPid);
    const ownFd = Number(input.ownFd);
    const ownFdKnown = input.ownFd !== null && input.ownFd !== undefined
      && Number.isInteger(ownFd) && ownFd >= 0;
    // The CTM process itself is scanned only when its own blocked fd is known (so the reader's own
    // end is excluded); its direct children are always scanned.
    const scans = [];
    if (Number.isInteger(ownPid) && ownPid > 0 && ownFdKnown) {
      scans.push({ pid: ownPid, excludeFd: String(ownFd) });
    }
    const kids = Array.isArray(input.pids) ? input.pids.slice(0, PEER_MAX_CHILD_PIDS) : [];
    for (const raw of kids) {
      const kid = Number(raw);
      if (Number.isInteger(kid) && kid > 0 && kid !== ownPid) scans.push({ pid: kid, excludeFd: null });
    }
    const peers = [];
    const named = new Set(); // one entry per pid: a process with several fds on the same object is one peer
    let scanned = 0;
    for (const { pid, excludeFd } of scans) {
      if (scanned >= PEER_MAX_FDS) break;
      const fdDir = path.join(procRoot, String(pid), 'fd');
      let fds;
      try {
        fds = readDir(fdDir);
      } catch {
        continue; // expected: another user's process, or one that exited -- its fds are not ours
      }
      if (!Array.isArray(fds)) continue;
      for (const fd of fds) {
        if (scanned >= PEER_MAX_FDS) break;
        if (excludeFd !== null && String(fd) === excludeFd) continue;
        scanned += 1;
        let resolved;
        try {
          resolved = String(readLink(path.join(fdDir, String(fd))));
        } catch {
          continue; // expected: the descriptor closed between the readdir and the readlink
        }
        if (resolved !== target) continue;
        if (named.has(pid)) continue;
        named.add(pid);
        peers.push({ pid, cmd: peerCmd(readFile, procRoot, pid, home) });
      }
    }
    return peers.length ? peers : null;
  } catch {
    /* expected: peer resolution is diagnostic-only -- any failure omits `peer`, never throws */
    return null;
  }
}

// createHourlyCap({ limit, now }) -> { admit(atMs, blockedMs), state() }
//
// "cap 120 rows per hour per process". admit() is called once per candidate row, in time
// order; the first row admitted in a new hour carries `suppressed:` the number of rows skipped
// since the last admitted one, and `suppressedMs:` the summed blockedMs of those rows (
// the count alone hides how much blocked time the cap swallowed). A skipped row is dropped, never
// rewritten.
function createHourlyCap({ limit = DEFAULT_ROWS_PER_HOUR, now = Date.now } = {}) {
  const max = Math.max(1, Number(limit) || DEFAULT_ROWS_PER_HOUR);
  let hourStart = null;
  let admitted = 0;
  let skipped = 0;
  let skippedMs = 0;
  return {
    admit(atMs, blockedMs) {
      const at = Number.isFinite(atMs) ? atMs : Number(now()) || 0;
      const bucket = Math.floor(at / HOUR_MS) * HOUR_MS;
      if (hourStart === null || bucket !== hourStart) {
        // A new hour: the budget resets, and the FIRST row of it reports what the last hour's
        // cap swallowed (0 / 0 ms when nothing was swallowed).
        hourStart = bucket;
        admitted = 0;
      }
      if (admitted < max) {
        admitted += 1;
        const suppressed = skipped;
        const suppressedMs = skippedMs;
        skipped = 0;
        skippedMs = 0;
        return { ok: true, suppressed, suppressedMs };
      }
      skipped += 1;
      skippedMs += Math.max(0, Number(blockedMs) || 0);
      return { ok: false, suppressed: 0, suppressedMs: 0 };
    },
    state: () => ({ hourStart, admitted, skipped, skippedMs, limit: max }),
  };
}

// 'dev' when DEV_CTM_PORT is set (the signal lib/mainloop-observability.js:195
// already uses) or when CTM_INSTANCE_TAG names a dev instance, 'test' under the test runner,
// else 'primary'. The dev/test answer is checked FIRST on purpose: a dev instance started from
// inside a test process is a dev instance.
//
// `/^dev-/` on CTM_INSTANCE_TAG is the OTHER dev signal, and the one every dev child
// process actually carries. `tools/dev.sh` exports CTM_INSTANCE_TAG="dev-$DEV_CTM_PORT" (:601,
// :683) but keeps DEV_CTM_PORT shell-local ON PURPOSE (server/init/06.js:367-373), so a process
// started by a dev server — the session-host watchdog included — was labelled 'primary' and wrote
// its stall rows into the shared ~/.memda/logs/ctm-main-stalls.jsonl alongside the real primary.
// Checked after DEV_CTM_PORT (which still wins) and before the test branch.
function stallInstance(env = process.env) {
  if (env && env.DEV_CTM_PORT) return 'dev';
  if (env && /^dev-/.test(String(env.CTM_INSTANCE_TAG || ''))) return 'dev';
  if (env && (env.NODE_TEST_CONTEXT || env.CTM_TEST_HERMETIC === '1')) return 'test';
  return 'primary';
}

// Only the primary instance writes the SHARED log directory. A dev or test instance
// keeps its stall rows under its own data directory — a shared file mixes rows from every instance
// that ever ran on the machine, so which process was the live server could not be
// read back from it.
function stallLogPath({ instance, dataDir, logDir } = {}) {
  // No data directory known (a caller that passes none): fall back to the shared log directory
  // rather than a path relative to the process's working directory.
  const base = instance === 'primary' || !dataDir ? logDir : path.join(String(dataDir), 'logs');
  return path.join(String(base || ''), STALL_LOG_FILE);
}

// The CTM listen port of this process, from the environment (`port`).
function stallPort(env = process.env) {
  const port = Number(env && (env.CTM_PORT || env.DEV_CTM_PORT));
  return Number.isFinite(port) && port > 0 ? port : DEFAULT_CTM_PORT;
}

module.exports = {
  STALL_SCHEMA,
  DEFAULT_ROWS_PER_HOUR,
  STALL_LOG_FILE,
  STALL_SPAN_WINDOW_MS,
  MAX_STALL_SPANS,
  blockedMsWithin,
  createStallSpanRing,
  classifyStall,
  buildStallRow,
  // The wait-peer resolver and its bounds.
  PEER_MAX_CHILD_PIDS,
  PEER_MAX_FDS,
  PEER_CMD_MAX,
  waitPeerKey,
  resolveWaitPeers,
  createHourlyCap,
  stallInstance,
  stallLogPath,
  stallPort,
};
