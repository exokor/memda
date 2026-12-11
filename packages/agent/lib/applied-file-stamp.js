'use strict';

// A file watcher can only be race-free if it compares the file
// against the stamp of the bytes it actually APPLIED — not against libuv's
// fs_poll baseline. fs_poll adopts its first successful stat silently
// (src/fs-poll.c: `busy_polling` starts at 0, so the callback runs only when
// `busy_polling != 0`), so any write landing between a watcher's read and its
// first stat is adopted as the baseline and never reported. Both Memda config
// watchers read before they armed, which is exactly that window
// (reproduced 3/3, scratchpad/probe-watch.js).
//
// This module supplies the two primitives that close it:
//   * `readStamped(path)` — one read, plus the `fstat` of the SAME fd, so the
//     stamp describes exactly the bytes returned. `ino` catches an
//     atomic rename; the ns mtimes/ctimes catch a same-size rewrite.
//   * `createStampPoller(...)` — a stat poll whose baseline is supplied by the
//     caller (`appliedStamp()`), reading the same fields off the path. A drift
//     between the two is a real, reportable change; the first stat is no
//     longer special.

const fs = require('fs');

// One string, comparable with `!==`, built from the fields an atomic
// rewrite (rename) or an in-place same-size rewrite must change.
function stampFromStats(stats) {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

// Read a file and the stamp of the exact bytes read. The fstat is taken on the
// open fd BEFORE the read, so a rename-over during the read cannot make the
// stamp describe a different file than `raw` came from.
function readStamped(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { raw: null, missing: true, stamp: 'missing' };
    throw error;
  }
  try {
    const stats = fs.fstatSync(fd, { bigint: true });
    const raw = fs.readFileSync(fd, 'utf8');
    return { raw, missing: false, stamp: stampFromStats(stats) };
  } finally {
    fs.closeSync(fd);
  }
}

// Async sibling of readStamped's stamp, off the PATH. Only ever used by the
// poller as a "has this path moved since the applied stamp?" probe — never as
// the source of the applied stamp itself.
function statStamp(filePath, cb) {
  fs.stat(filePath, { bigint: true }, (error, stats) => {
    if (error) {
      if (error.code === 'ENOENT') return cb(null, 'missing');
      return cb(error);
    }
    cb(null, stampFromStats(stats));
  });
}

// Same string as statStamp above, synchronously. Used to record an outcome for
// a read that FAILED (the file exists but could not be opened/read): the stamp
// of the path as it stands is what the poller will also see, so a persistently
// unreadable config is flagged once instead of being re-read every interval.
function statStampSync(filePath) {
  try {
    return stampFromStats(fs.statSync(filePath, { bigint: true }));
  } catch (error) {
    if (error && error.code === 'ENOENT') return 'missing';
    return `error:${(error && error.code) || 'unknown'}`;
  }
}

// A stat poll whose baseline is the caller's applied stamp rather than its own
// first stat. `onDrift` is called when the path's current stamp differs from
// `appliedStamp()` — once per distinct observed stamp, not once per tick: the
// caller only re-stamps after its own debounce fires, and a poll interval
// shorter than that debounce would otherwise reset the debounce on every tick
// and starve it forever.
function createStampPoller({ filePath, intervalMs, appliedStamp, onDrift }) {
  let inFlight = false;
  let lastSeen;
  const timer = setInterval(() => {
    // No overlapping stats: a slow stat must not queue a second one behind it.
    if (inFlight) return;
    inFlight = true;
    statStamp(filePath, (error, stamp) => {
      inFlight = false;
      if (error) return; // unreadable path: not a drift signal
      if (stamp === lastSeen) return; // nothing new on disk since the last tick
      lastSeen = stamp;
      if (stamp !== appliedStamp()) onDrift();
    });
  }, intervalMs);
  timer.unref?.();
  return {
    stop() { clearInterval(timer); },
  };
}

module.exports = { readStamped, statStamp, statStampSync, createStampPoller, stampFromStats };
