'use strict';

/*
 * A REPORT-ONLY
 * identity watch for the live SQLite sidecar files (`<db>-wal` / `<db>-shm`).
 *
 * What it watches. A sidecar pair can be unlinked and re-created while a process still holds the
 * old files open, so the inode on disk is no longer the one a writer is using. Each pass samples
 * the inode of every sidecar (and reports a sidecar that is gone) and emits one report line per
 * observed change: a replacement is then visible in the logs as it happens, rather than surfacing
 * later as a reader failure on a stale pair.
 *
 * Why metadata-only. The observation is the inode number, so stat(2) is enough — and anything
 * heavier would perturb what is being measured:
 *   IT STATS ONLY. No open, no read, no copy, no unlink, no rename — ever.
 * On POSIX a close() of ANY fd on a file releases every POSIX advisory lock the process holds
 * on it (fcntl(2); SQLite "How To Corrupt An SQLite Database File"), so even a "harmless"
 * header read can change the state being watched. stat(2) opens no fd and takes no lock:
 * the inode number it returns is the whole observation. `fsImpl.promises.stat` is used rather
 * than a sync stat because a sync fs call in lib/ needs a new ledger entry in
 * lib/main-thread-lint-exemptions.json (bin/main-thread-lint.js) and a sync call lexically
 * inside a setInterval callback additionally trips bin/mainloop-sync-io-lint.js — neither
 * ledger is this module's to edit.
 *
 * Report-only: a replaced or missing sidecar is REPORTED and nothing else happens —
 * no reopen, no restart, no unlink, no retry. A watcher that healed would hide the cause.
 *
 * Log schema (one line per (domain, suffix, observed-value) transition):
 *   [db-sidecar] replaced domain=<domain> file=<suffix> was=<inode> now=missing pid=<pid> uptimeS=<seconds>
 *   [db-sidecar] stat failed domain=core file=-shm code=EACCES
 * plus, when the caller supplies `recordRuntimeEvent`, one call per replacement:
 *   recordRuntimeEvent('db-sidecar-replaced', { domain, file, was, now, pid })
 *
 * Flag: CTM_DB_SIDECAR_WATCH (opt-OUT, default ON in source) — see sidecarWatchEnabled().
 * Read through lib/env-flags.js, never as a raw process.env.CTM_* read (tools/flag-lint.js).
 *
 * Timer hygiene: the interval is unref()'d, so an armed watcher never holds a process (or a
 * test file's event loop) open, and stop() clears it (idempotent).
 */

const fs = require('node:fs');
const { boolFlag } = require('./env-flags');

const SIDECAR_WATCH_FLAG = 'CTM_DB_SIDECAR_WATCH';
const DEFAULT_INTERVAL_MS = 60_000;
// SQLite's WAL mode keeps exactly these two sidecars beside a live database
// (https://www.sqlite.org/wal.html).
const SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm']);
const MISSING_TEXT = 'missing';

// Opt-OUT, default ON in source (the flag exists to silence the watch, not to
// enable it). boolFlag's falsy tokens mean CTM_DB_SIDECAR_WATCH=0/false/no/off disables it;
// unset / '1' / 'true' / 'yes' / 'on' leaves it on.
function sidecarWatchEnabled() {
  return boolFlag(SIDECAR_WATCH_FLAG, true);
}

// One target per (domain, suffix). A target is a frozen {domain, suffix, filePath} — the
// caller's `files` entries are only ever read (never mutated).
function normalizeTargets(files) {
  const targets = [];
  const seen = new Set();
  for (const entry of Array.isArray(files) ? files : []) {
    const domain = String((entry && entry.domain) || '').trim();
    const dbPath = String((entry && entry.dbPath) || '').trim();
    if (!domain || !dbPath) continue;
    for (const suffix of SIDECAR_SUFFIXES) {
      const key = `${domain}\u0000${suffix}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(Object.freeze({ domain, suffix, filePath: `${dbPath}${suffix}` }));
    }
  }
  return targets;
}

function normalizeIntervalMs(intervalMs) {
  const value = Number(intervalMs);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_INTERVAL_MS;
  return Math.max(1, Math.floor(value));
}

function statErrorCode(err) {
  const code = err && (err.code || err.name);
  return String(code || 'unknown');
}

function errorMessage(err) {
  return String((err && err.message) || err || 'unknown');
}

/*
 * Start the watch. Returns { ready, targets, stop }:
 *   - ready:   resolves after the START-time baseline pass has recorded every target (the
 *              baseline is a stat, so it is asynchronous; tests await this instead of racing
 *              the first sample).
 *   - targets: the frozen {domain, suffix, filePath} list actually watched (diagnostics/tests).
 *   - stop():  clears the interval; idempotent.
 *
 * startSidecarWatch() never throws for a stat failure and its passes never reject (every target
 * is caught individually), because a diagnostics instrument must not be able to take down the
 * process that hosts it.
 *
 * `fsImpl` is injectable so tests can drive inode identities without touching the filesystem
 * (production default: node:fs — only `fsImpl.promises.stat` is ever read). `now` is accepted
 * for API parity only; the emitted line already carries process identity and uptime
 * and the runtime-event payload is fixed, so nothing here reads the clock directly.
 */
function startSidecarWatch({
  files = [],
  intervalMs = DEFAULT_INTERVAL_MS,
  recordRuntimeEvent = null,
  log = console.warn,
  fsImpl = fs,
  now = Date.now,
} = {}) {
  void now; // reserved: see the API comment above (no direct clock read on this path).
  const targets = normalizeTargets(files);
  // `${domain}\0${suffix}` -> last OBSERVED identity: an inode number, or null for "no such
  // file at the last look". A null baseline is never itself an event (a sidecar appearing is
  // normal SQLite behaviour, and a start-time miss is recorded as null, not a report).
  const observedInos = new Map();
  const reportedStatFailures = new Set();
  let stopped = false;
  let sampling = false;

  function report(line) {
    try {
      log(line);
    } catch {
      /* expected: the watcher's own sink is best-effort — a broken logger must not throw */
    }
  }

  function reportStatFailure(target, err) {
    const code = statErrorCode(err);
    const key = `${target.domain}\u0000${target.suffix}\u0000${code}`;
    if (reportedStatFailures.has(key)) return;
    reportedStatFailures.add(key);
    report(`[db-sidecar] stat failed domain=${target.domain} file=${target.suffix} code=${code}`);
  }

  function emitReplacement(target, was, current) {
    const nowText = current === null ? MISSING_TEXT : String(current);
    report(`[db-sidecar] replaced domain=${target.domain} file=${target.suffix} was=${was} now=${nowText} pid=${process.pid} uptimeS=${Math.round(process.uptime())}`);
    if (typeof recordRuntimeEvent !== 'function') return;
    try {
      recordRuntimeEvent('db-sidecar-replaced', {
        domain: target.domain,
        file: target.suffix,
        was,
        now: nowText,
        pid: process.pid,
      });
    } catch (err) {
      // REPORT: the runtime-event sink is a diagnostics path of its own (it can be a detached
      // owner-worker mutation); its failure is logged here and changes nothing.
      report(`[db-sidecar] event failed domain=${target.domain} file=${target.suffix} error=${errorMessage(err)}`);
    }
  }

  // stat ONLY: one fd-less syscall per sidecar per pass. Deliberately async — see the
  // header comment for why a sync stat is not available to this file.
  async function readIno(filePath) {
    const stat = await fsImpl.promises.stat(filePath);
    const ino = Number(stat && stat.ino);
    return Number.isFinite(ino) ? ino : null;
  }

  async function sampleTarget(target) {
    let current;
    try {
      current = await readIno(target.filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        current = null;
      } else {
        // HANDLE: a transient stat error is not a replacement — the baseline is kept and the
        // failure is reported once per (domain, suffix, code).
        reportStatFailure(target, err);
        return;
      }
    }
    const key = `${target.domain}\u0000${target.suffix}`;
    const previous = observedInos.has(key) ? observedInos.get(key) : null;
    observedInos.set(key, current);
    // Only a PREVIOUSLY-SEEN inode can be "replaced": null -> ino (the sidecar appearing) and
    // the very first sample are baselines, not incidents.
    if (typeof previous === 'number' && previous !== current) emitReplacement(target, previous, current);
  }

  async function sampleAll() {
    for (const target of targets) {
      if (stopped) return;
      try {
        // Serial on purpose: two sidecars of one domain belong to one incident, so their lines
        // should stay adjacent and in a stable order.
        // eslint-disable-next-line no-await-in-loop
        await sampleTarget(target);
      } catch (err) {
        // REPORT: sampleTarget catches its own stat failures; this is the belt-and-braces tail
        // so one bad target can never reject a pass (and so an unhandled rejection can never
        // escape the watcher into its host process).
        reportStatFailure(target, err);
      }
    }
  }

  async function runPass() {
    if (stopped || sampling) return;
    sampling = true;
    try {
      await sampleAll();
    } catch (err) {
      // REPORT: sampleAll() has its own per-target tail; this one keeps the pass promise from
      // ever rejecting into the process that hosts an unref'd diagnostic timer.
      report(`[db-sidecar] pass failed error=${errorMessage(err)}`);
    } finally {
      sampling = false;
    }
  }

  // The start-time baseline pass. `ready` is that pass (never rejects), so a caller that needs
  // the baseline recorded — a test, or a boot step that wants to log only post-boot transitions
  // — can await it instead of racing the timer.
  const ready = runPass();
  const timer = setInterval(() => { void runPass(); }, normalizeIntervalMs(intervalMs));
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    ready,
    targets,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

module.exports = {
  SIDECAR_WATCH_FLAG,
  SIDECAR_SUFFIXES,
  DEFAULT_INTERVAL_MS,
  sidecarWatchEnabled,
  startSidecarWatch,
};
