'use strict';

// The process-wide HOST RESUME detector.
//
// Why a tick-gap and not a clock comparison: Node has no resume event (nodejs/node#47724), and the
// monotonic clock ADVANCES THROUGH SLEEP (`Date.now() − kern.boottime` and
// `process.hrtime.bigint()` agree after a sleep), so no monotonic-vs-wall offset can see the
// sleep. What a suspended host cannot fake is a timer that did not run: a 2 s interval whose
// wall-clock gap is far above its own period means THIS PROCESS was not running for that long, so
// everything the hub believes it observed in that window is unobserved. A gap below the threshold
// (an ordinary tick, or an event-loop stall) is not a resume; a NEGATIVE gap is a clock that moved
// backwards (an NTP step, a manual set) and only re-bases — never a resume, never a throw.
//
// One unref'd interval per process, started LAZILY by the first `onResume`/`lastResumeAt`/`checkNow`
// call, so
// a process (or a unit test) that never asks never pays for it and nothing holds the event loop
// open. Every detected resume logs ONE line (`[suspend-watch] resume suspendedMs=<n>`) — the
// measurement source — and is delivered SYNCHRONOUSLY to every listener; a throwing listener is
// REPORTed through lib/error-sink and never rethrown (a resume is the hub's recovery moment, so one
// bad subscriber must not stop the others). No flag: sleep is never silence.
//
// Every detected resume is ALSO recorded as one row in `<dataDir>/host-suspend-events.jsonl`
// (`{at, gapMs, onAc, keepAwakeHeld}`, newest 2000 rows kept), and `hostSleep24h()` folds that file
// into the 24 h census (`{suspends, asleepMs, longestMs, keepAwake}`) the diagnostics op serves as
// its `hostSleep24h` section — so "was the hub asleep, and who held it awake?" is one call away.
// Recording is fire-and-forget: it never throws out of `tick()` (the synchronous listener delivery
// above is unchanged and always happens first), never blocks the loop, and every fault is REPORTed
// through the same error sink. `tick()` returns the pending record promise so a test can await it.
// No flag.

const { createErrorSink } = require('./error-sink');
const fsp = require('node:fs').promises;
const path = require('node:path');

const TICK_MS = 2000;
// A gap this far above the period is a host suspension, not scheduling jitter: the hub was asleep
// for at least 8 s, which is longer than any probe timeout (3 s) or reconnect backoff (500 ms).
const SUSPEND_GAP_MS = 10000;

// The events file's base name, its row cap (newest wins) and the census window.
const SUSPEND_EVENTS_FILE = 'host-suspend-events.jsonl';
const SUSPEND_EVENTS_MAX_LINES = 2000;
const HOST_SLEEP_WINDOW_MS = 24 * 60 * 60 * 1000;
// The AC probe is darwin-only and bounded well under the 2 s diagnostics section budget.
const PMS_PS_TIMEOUT_MS = 2000;

/** REPORT sink for a throwing listener — a resume must never be lost to a subscriber's fault. */
const errorSink = createErrorSink({ name: 'host-suspend-watch' });

/**
 * Resolve the injected data dir (a string or a `() => string`), falling back to the canonical
 * `lib/data-dir.js` resolver LAZILY at call time (a data-dir migration or a re-pointed test dir is
 * honoured). A missing/unresolvable dir yields '' so the caller skips the write rather than guessing.
 */
function _resolveDataDir(injected) {
  let value = '';
  try {
    value = typeof injected === 'function' ? injected() : injected;
  } catch {
    value = ''; // expected: a faulting override falls back to the canonical data dir below
  }
  if (!value) {
    try {
      value = require('./data-dir').getDataDir();
    } catch {
      value = ''; // expected: an unresolvable data dir means no target — the write is skipped
    }
  }
  try {
    return value ? path.resolve(String(value)) : '';
  } catch {
    return ''; // expected: a non-string-ish dir that cannot be resolved is no target
  }
}

/**
 * The default AC probe — darwin only, `pmset` with host-stats' own `PMSET_PS_ARGS` (2 s),
 * parsed by host-stats' `parsePmsetPs` (neither duplicated). Any other platform, a timed-out probe or a missing binary
 * answers `null` (unknown), never a fabricated boolean.
 */
function _defaultReadOnAc() {
  if (process.platform !== 'darwin') return null; // expected: power facts are darwin-only by design
  return new Promise((resolve) => {
    try {
      const { parsePmsetPs, PMSET_PS_ARGS } = require('./host-stats');
      // The launch goes through lib/process-launch.js (the one brokered launcher) and is called in
      // METHOD position on the bag — `launcher.execFile(` — never as a bare `execFile(`, which
      // bin/main-thread-lint.js reads as a new, unledgered main-thread spawn site (the same
      // convention lib/host-stats.js documents for its own nvidia-smi/pmset probes).
      const launcher = require('./process-launch');
      launcher.execFile('/usr/bin/pmset', [...PMSET_PS_ARGS], { timeout: PMS_PS_TIMEOUT_MS }, (error, stdout) => {
        resolve(error ? null : parsePmsetPs(stdout));
      });
    } catch (error) {
      errorSink.report('read-on-ac', error); // REPORT: a failed probe is unknown AC, never a throw
      resolve(null);
    }
  });
}

// The process-wide keep-awake reader (`() => {role, held, pid}`), INJECTED by the server
// (server/init/13.js passes box-keep-awake's `state()`) rather than required here, so this module
// stays the error-sink-only leaf the ~1,400 test files that reach it already load (test-reach lint).
// Unset (a unit test, a process with no keep-awake latch) reads as "nothing held".
let _keepAwakeReader = null;

/** Install the keep-awake reader the recording and the census default to. */
function setKeepAwakeReader(reader) {
  _keepAwakeReader = typeof reader === 'function' ? reader : null;
}

/** The default keep-awake read — the injected latch's `held`, guarded. */
function _defaultKeepAwakeHeld() {
  try {
    return !!(_keepAwakeReader && (_keepAwakeReader() || {}).held);
  } catch (error) {
    errorSink.report('keep-awake-held', error); // REPORT: no latch module reads as "not held"
    return false;
  }
}

/** The census's keepAwake block — the injected keep-awake `state()`. */
function _keepAwakeState(injected) {
  try {
    const read = typeof injected === 'function' ? injected : _keepAwakeReader;
    const state = (read && read()) || {};
    const role = state.role === 'hub' || state.role === 'box' ? state.role : null;
    const pid = state.pid == null ? null : Number(state.pid);
    return { role, held: !!state.held, pid: Number.isFinite(pid) ? pid : null };
  } catch (error) {
    errorSink.report('keep-awake-state', error); // REPORT: an unreadable latch is the fixed null shape
    return { role: null, held: false, pid: null };
  }
}

// One serialization chain for the appends, so a row can never interleave with another's
// read-trim-write (a resume is rare, so the chain is idle almost always). It never rejects.
let _appendChain = Promise.resolve();

/**
 * Append ONE row to the events file, keeping the newest SUSPEND_EVENTS_MAX_LINES lines.
 * Read-trim-write on the shared chain: the file is capped, so the read is bounded. Never throws —
 * an unreadable file is treated as empty, and the write fault rejects to the caller's REPORT tail.
 */
function _appendEvent(file, row) {
  const run = _appendChain.then(async () => {
    let text = '';
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch {
      text = ''; // expected: no events file yet — this row creates it
    }
    const lines = text.split('\n').filter((line) => line.length > 0);
    lines.push(JSON.stringify(row));
    const kept = lines.slice(-SUSPEND_EVENTS_MAX_LINES); // Newest wins
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, `${kept.join('\n')}\n`);
  });
  _appendChain = run.then(() => {}, () => {});
  return run;
}

/** A raw `readOnAc` answer -> the tri-state (`true`/`false`/`null`). */
function _normalizeOnAc(value) {
  return value === true || value === false ? value : null;
}

/** An injected or default `now` (a fn or a number) -> finite ms, else the real clock. */
function _nowMs(now) {
  try {
    const value = typeof now === 'function' ? Number(now()) : Number(now);
    if (Number.isFinite(value)) return value;
  } catch {
    /* expected: a faulting injected clock falls back to Date.now() below */
  }
  return Date.now();
}

/** Read the events file into `{at, gapMs}` rows, dropping malformed lines. Missing → []. */
async function _readEvents(file) {
  let text = '';
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    return []; // expected: a machine that never slept has no events file — the census is zeros
  }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // expected: a malformed line is dropped, never fatal to the census
    }
    if (!row || typeof row !== 'object') continue;
    const at = Number(row.at);
    const gapMs = Number(row.gapMs);
    if (!Number.isFinite(at) || !Number.isFinite(gapMs)) continue;
    events.push({ at, gapMs });
  }
  return events;
}

/**
 * Test seam: drive the detector by hand. `deps` may inject
 * `{ now, setInterval, clearInterval, log }` and, for recording, `{ dataDir, readOnAc,
 * keepAwakeHeld }` (see `createSuspendWatch`). Returns `{ start, stop, onResume, lastResumeAt, tick }`.
 */
function createSuspendWatch(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setIntervalFn = typeof deps.setInterval === 'function' ? deps.setInterval : setInterval;
  const clearIntervalFn = typeof deps.clearInterval === 'function' ? deps.clearInterval : clearInterval;
  const log = deps.log || console;
  // The recording seams — dataDir (string or fn, resolved at write time), the AC probe and the
  // keep-awake read. Defaults are the darwin `pmset -g ps` probe and the box-keep-awake latch.
  const dataDir = deps.dataDir;
  const readOnAc = typeof deps.readOnAc === 'function' ? deps.readOnAc : _defaultReadOnAc;
  const keepAwakeHeld = typeof deps.keepAwakeHeld === 'function' ? deps.keepAwakeHeld : _defaultKeepAwakeHeld;
  const listeners = new Set();
  let timer = null;
  let lastTickWall = 0;
  let resumedAt = 0;

  function emit(suspendedMs) {
    for (const listener of [...listeners]) {
      try {
        listener({ resumedAt, suspendedMs });
      } catch (error) {
        errorSink.report('listener', error); // REPORT: never rethrown (see the header)
      }
    }
  }

  /**
   * Record ONE resume row (`{at, gapMs, onAc, keepAwakeHeld}`) into the events file. Never
   * rejects and never throws out of `tick()` — the AC probe, the keep-awake read and the append are
   * all inside this promise tail, and a fault is REPORTed rather than rethrown.
   */
  function recordResume(at, gapMs) {
    let held = false;
    try {
      held = !!keepAwakeHeld(); // read NOW, before the async AC probe, so it is the wake-time state
    } catch (error) {
      errorSink.report('keep-awake-held', error); // REPORT: an unreadable latch records "not held"
    }
    return Promise.resolve()
      .then(() => readOnAc())
      .then((onAc) => ({ at, gapMs, onAc: _normalizeOnAc(onAc), keepAwakeHeld: held }))
      .then((row) => {
        const dir = _resolveDataDir(dataDir);
        if (!dir) return undefined; // no resolvable data dir — skip the write rather than guess
        return _appendEvent(path.join(dir, SUSPEND_EVENTS_FILE), row);
      })
      .catch((error) => {
        errorSink.report('record-resume', error); // REPORT: a recording fault never breaks the resume
      });
  }

  /**
   * One gap check. Listeners are delivered SYNCHRONOUSLY first (unchanged event semantics),
   * then the row is recorded asynchronously; the returned promise is the pending record (or `null`
   * when this tick was not a resume) so a test can await the write.
   */
  function tick() {
    const wall = Number(now()) || 0;
    const gap = wall - lastTickWall;
    lastTickWall = wall; // every branch re-bases: the next gap is measured from THIS tick
    if (!(gap >= SUSPEND_GAP_MS)) return null; // includes a negative gap (a backward clock step)
    resumedAt = wall;
    const suspendedMs = gap - TICK_MS; // the period that ran is not part of the suspension
    if (typeof log.log === 'function') log.log(`[suspend-watch] resume suspendedMs=${suspendedMs}`);
    emit(suspendedMs);
    return recordResume(wall, suspendedMs);
  }

  return {
    /** Idempotent: the first call arms the one unref'd interval (and re-bases the gap from here). */
    start() {
      if (timer) return;
      lastTickWall = Number(now()) || 0;
      timer = setIntervalFn(tick, TICK_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (!timer) return;
      clearIntervalFn(timer);
      timer = null;
    },
    /** Subscribe to a detected resume; returns the unsubscribe fn. */
    onResume(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Wall-clock ms of the most recent detected resume; 0 until this process sees one. */
    lastResumeAt() {
      return resumedAt;
    },
    tick, // exposed so a test drives the detector with its own clock and no real sleep
  };
}

// The process singleton. Built on first use (see the header) and never rebuilt, so every subscriber
// in the process shares ONE interval and ONE resume stamp.
let _singleton = null;

function _watch() {
  if (!_singleton) _singleton = createSuspendWatch({});
  return _singleton;
}

/** Starts the process singleton on its first call (unref'd interval). Returns an unsubscribe fn. */
function onResume(listener) {
  const watch = _watch();
  watch.start();
  return watch.onResume(listener);
}

/** Wall-clock ms of the most recent detected resume; 0 if none in this process. */
function lastResumeAt() {
  const watch = _watch();
  watch.start();
  return watch.lastResumeAt();
}

/**
 * Run the gap check NOW and
 * return the current resume stamp. A suspend cannot fake a timer that did not run, so ticking at the
 * moment the caller needs the answer sees the same gap the next 2 s interval would — which closes the
 * wake race where an overdue abort timer settles a sweep before the interval has stamped `resumedAt`
 * (the reason the deleted duration branch existed). A call right after an interval tick sees a tiny
 * gap (the interval re-bases every tick), so this can never invent a resume.
 */
function checkNow() {
  const watch = _watch();
  watch.start();
  watch.tick();
  return watch.lastResumeAt();
}

/** Test seam: drop the singleton (its interval with it), so the next call builds a fresh one. */
function _resetForTests() {
  if (_singleton) _singleton.stop();
  _singleton = null;
}

/**
 * The 24 h host-sleep census the
 * `hostSleep24h` diagnostics section serves — `{suspends, asleepMs, longestMs, keepAwake}`. Reads
 * `<dataDir>/host-suspend-events.jsonl`, drops rows older than the window and malformed lines, and
 * sums the rest. A missing file (a machine that never slept) is the zero census. `keepAwake` comes
 * from the reader `setKeepAwakeReader` installed (box-keep-awake `state()` in the server) unless a
 * caller passes `keepAwakeState`.
 *
 * `{ dataDir, now, keepAwakeState }` — all optional: `dataDir` a string or `() => string`, `now` a
 * function or a number (ms), `keepAwakeState` a `() => {role, held, pid}`.
 */
async function hostSleep24h({ dataDir, now, keepAwakeState } = {}) {
  const dir = _resolveDataDir(dataDir);
  const windowStart = _nowMs(now) - HOST_SLEEP_WINDOW_MS;
  let suspends = 0;
  let asleepMs = 0;
  let longestMs = 0;
  if (dir) {
    for (const event of await _readEvents(path.join(dir, SUSPEND_EVENTS_FILE))) {
      if (!(event.at >= windowStart)) continue; // Events older than 24 h are dropped
      suspends += 1;
      asleepMs += event.gapMs;
      if (event.gapMs > longestMs) longestMs = event.gapMs;
    }
  }
  return { suspends, asleepMs, longestMs, keepAwake: _keepAwakeState(keepAwakeState) };
}

module.exports = {
  onResume,
  lastResumeAt,
  checkNow,
  createSuspendWatch,
  _resetForTests,
  hostSleep24h,
  setKeepAwakeReader,
  TICK_MS,
  SUSPEND_GAP_MS,
  SUSPEND_EVENTS_FILE,
  SUSPEND_EVENTS_MAX_LINES,
  HOST_SLEEP_WINDOW_MS,
};
