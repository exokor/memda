'use strict';

// The self-restart FAULT SEAM
//
// WHY THIS EXISTS. The watchdog's whole premise is that at EMFILE the process is alive but serves
// nobody, and the ONLY detector is an active probe. Proving that end to end on a REAL process
// means being able to reproduce EMFILE on demand — so this module injects one,
// on purpose, but ONLY on a dev/test instance. It is the one place a deliberate fd exhaustion is
// allowed, and it is isolated from every real instance: on roles `primary` and `installed` it
// refuses with a single log line and opens nothing at all.
//
// WHAT IT DOES. After `bootGraceMs` it opens `/dev/null` descriptors until the OS answers EMFILE (or
// ENFILE) and HOLDS them for the life of the process — the exact wire signature the watchdog hunts
// (inbound TLS reset after accept, no server event). `mode: 'emfile-once'` additionally writes a
// `fault-fired` marker into the self-restart data dir the moment it fires, so the process the
// supervisor relaunches (exit 42 → launchd/systemd/dev-loop) does NOT re-inject: the marker is the
// one-shot latch. `mode: 'emfile-always'` never writes it.
//
// Everything is injected (`role`, `dataDir`, `fs`, `setTimeout`, `log`) so the unit test drives the
// whole thing with a fake fs and a captured timer and no real descriptors. It never throws: a refusal
// is a return value and a log line, and a failed open just ends the loop.

const path = require('path');

/** The two modes that actually inject; '' (or anything else) is "off". */
const FAULT_MODES = Object.freeze(['emfile-once', 'emfile-always']);
/** The roles this seam is allowed to run on; every other role is refused. */
const FAULT_ROLES = Object.freeze(['dev', 'test']);
const MARKER_NAME = 'fault-fired';
/** The local errnos that mean "no more descriptors" — the loop stops on the first one. */
const EXHAUSTED_ERRNOS = Object.freeze(['EMFILE', 'ENFILE']);
/**
 * How often the seam re-takes fds a LIVE process frees.
 *
 * The one-shot fill alone does not model a real leak: a running CTM frees 2–14 descriptors between
 * probes (probe sockets, report/readdir, timers), so `probeFdDefault` and the loopback `/livez` probe
 * keep finding headroom and no tick is ever `unhealthy`. A real leak keeps absorbing freed fds, so the
 * seam must too. 50 ms is far below the shortest probe cadence the dev/test role uses
 * (PROBE_INTERVAL_MS can be compressed to seconds) yet cheap — one failed `openSync` per tick once the
 * process is at its limit — and the interval is unref'd, so it never holds the process open.
 */
const TOP_UP_MS = 50;

function errText(err) {
  if (err == null) return null;
  if (typeof err === 'string') return err;
  return err.code ? `${err.code}: ${err.message || String(err)}` : (err.message || String(err));
}

/**
 * armSelfRestartFault({ mode, role, dataDir, bootGraceMs, fs, setTimeout, setInterval, log })
 *   → { armed, reason, stop, topUp, halt }
 *
 * Refused (one log line, opens nothing) unless `role` is 'dev' or 'test' AND `mode` is a known mode.
 * An 'emfile-once' run whose marker already exists on disk is also refused (it already fired once).
 * When armed, a timer fires after `bootGraceMs` and opens '/dev/null' until EMFILE, holding every fd;
 * from then on an unref'd interval (TOP_UP_MS) re-takes whatever a LIVE process frees, which is what
 * keeps the process genuinely exhausted instead of merely "exhausted once".
 *
 * @param {object}   o
 * @param {string}   [o.mode]         '' | 'emfile-once' | 'emfile-always'
 * @param {string}   [o.role]         resolveInstanceRole().role — only dev/test may inject
 * @param {string}   [o.dataDir]      CTM data dir; the marker lives under <dataDir>/self-restart/
 * @param {number}   [o.bootGraceMs]  delay before injecting (default 600000)
 * @param {object}   [o.fs]           fs module (default require('fs')) — injectable for tests
 * @param {Function} [o.setTimeout]   timer (default global setTimeout) — injectable for tests
 * @param {Function} [o.setInterval]  top-up interval (default global setInterval) — injectable for tests
 * @param {Function} [o.clearInterval] (default global clearInterval) — injectable for tests
 * @param {Function} [o.log]          (event, meta) => void
 * @returns {{ armed: boolean, reason: string, stop: Function, topUp?: Function, halt?: Function }}
 */
function armSelfRestartFault({
  mode = '',
  role = 'unknown',
  dataDir = null,
  bootGraceMs = 600_000,
  fs = require('fs'),
  setTimeout: setTimeoutFn = setTimeout,
  setInterval: setIntervalFn = setInterval,
  clearInterval: clearIntervalFn = clearInterval,
  log = () => {},
} = {}) {
  const stop = () => {};
  const refuse = (reason, extra = {}) => {
    log('self-restart.fault-refused', { level: 'warn', mode, role, reason, ...extra });
    return { armed: false, reason, stop };
  };

  if (!FAULT_ROLES.includes(role)) return refuse('role');
  if (!FAULT_MODES.includes(mode)) return refuse('mode');

  const dir = dataDir ? path.join(dataDir, 'self-restart') : null;
  const marker = dir ? path.join(dir, MARKER_NAME) : null;

  // 'emfile-once': the marker latched by the previous boot's fire is the one-shot guard
  // Read it now, before arming.
  if (mode === 'emfile-once' && marker) {
    try {
      if (fs.existsSync(marker)) return refuse('marker');
    } catch (err) {
      // A marker we cannot stat is treated as ABSENT — an unreadable latch must not silently disable
      // the seam on a dev machine (it would hide the fault, not cause a real one).
      log('self-restart.fault-marker-read-failed', { level: 'warn', error: errText(err) });
    }
  }

  const held = [];
  let fired = false;
  let halted = false;
  let stopped = false;
  let topUpTimer = null;
  const delay = Number.isFinite(Number(bootGraceMs)) && Number(bootGraceMs) >= 0 ? Number(bootGraceMs) : 0;

  /**
   * Take every free descriptor, stopping on the first exhaustion errno; returns how many were taken.
   * A non-exhaustion failure is reported and also ends the pass (the seam never throws).
   */
  const fillOnce = () => {
    let opened = 0;
    for (;;) {
      try {
        held.push(fs.openSync('/dev/null', 'r'));
        opened += 1;
      } catch (err) {
        const code = err && err.code;
        if (!EXHAUSTED_ERRNOS.includes(code)) {
          log('self-restart.fault-open-failed', { level: 'warn', error: errText(err), held: held.length });
        }
        break;
      }
    }
    return opened;
  };

  /** Re-exhaust: take back whatever a live process freed since the last pass. No-op before the fill. */
  const topUp = () => {
    if (!fired || halted || stopped) return 0;
    const opened = fillOnce();
    if (opened > 0) log('self-restart.fault-topped-up', { level: 'info', mode, held: held.length });
    return opened;
  };

  const timer = setTimeoutFn(() => {
    fired = true;
    if (dir) {
      try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { log('self-restart.fault-mkdir-failed', { level: 'warn', error: errText(err) }); }
    }
    if (mode === 'emfile-once' && marker) {
      try { fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), mode, pid: process.pid })); }
      catch (err) { log('self-restart.fault-marker-write-failed', { level: 'warn', error: errText(err) }); }
    }
    fillOnce();
    log('self-restart.fault-fired', { level: 'warn', mode, held: held.length });
    // Model the leak: a real one keeps absorbing freed fds, so re-exhaust on a cadence for as long as
    // the process lives. Unref'd, so an idle host is never held open by the seam.
    topUpTimer = setIntervalFn(() => { topUp(); }, TOP_UP_MS);
    if (topUpTimer && typeof topUpTimer.unref === 'function') topUpTimer.unref();
  }, delay);
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    armed: true,
    reason: 'armed',
    /** Test/diagnostic aid: one synchronous re-exhaust pass. */
    topUp,
    /**
     * teardown: STOP topping up but KEEP the held descriptors. The process is about to replace
     * itself, and the teardown must reclaim only what the fd-evidence reserve release frees — a seam
     * still grabbing fds mid-teardown would hand it an fd it cannot open.
     */
    halt: () => {
      halted = true;
      if (topUpTimer) {
        try { clearIntervalFn(topUpTimer); } catch { /* expected: an interval already cleared has nothing to clear */ }
        topUpTimer = null;
      }
      return { fired, held: held.length };
    },
    /** Test/teardown aid: clear every timer and release the held descriptors. */
    stop: () => {
      stopped = true;
      if (timer && typeof clearTimeout === 'function') { try { clearTimeout(timer); } catch { /* expected: a timer that already fired has nothing to clear */ } }
      if (topUpTimer) {
        try { clearIntervalFn(topUpTimer); } catch { /* expected: an interval already cleared has nothing to clear */ }
        topUpTimer = null;
      }
      while (held.length) {
        const fd = held.pop();
        try { fs.closeSync(fd); } catch { /* expected: a descriptor the OS already reclaimed cannot be closed */ }
      }
      return { fired };
    },
  };
}

module.exports = { armSelfRestartFault, FAULT_MODES, FAULT_ROLES, MARKER_NAME, TOP_UP_MS };
