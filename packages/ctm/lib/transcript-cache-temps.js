'use strict';

// Cache temp names and their reclaimer.
//
// A decoded frame is written to `<final>.tmp-<pid>-<threadId>-<hex>` and published with a rename, so a
// crash between the two strands a temp. The pid+THREAD pair is what makes one attributable: the read
// pool's worker threads share process.pid, and pool `worker.terminate()` stops a thread after its write
// and before its rename -- a dead-pid sweep alone cannot see that.
// Threads get their own module instance, so `threadId` here is this isolate's own id (0 = main thread).
// CACHE_TEMP_RE also matches the legacy `<final>.tmp-<pid>-<hex>` shape, which has no thread to blame.
//
// Extracted from lib/transcript-source.js (which was over its 1500-line new-file ceiling) and kept
// deliberately dependency-free: this module knows NOTHING about the data dir. Every entry point takes
// the cache root in `opts.cacheDir`, and transcript-source -- the one owner of the default root -- passes
// it. The only external dependency is the liveness probe, loaded lazily on first sweep.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { threadId } = require('node:worker_threads');

const CACHE_TEMP_RE = /\.bin\.tmp-(\d+)-(?:(\d+)-)?[0-9a-f]{8,16}$/;
const CACHE_TEMP_STALE_MS = 30 * 60_000;
const CACHE_TEMP_SWEEP_INTERVAL_MS = 5 * 60_000;
let _cacheTempSweptAt = 0; // per-isolate sweep throttle; 0 = never swept

function cacheTempPath(finalPath) {
  return `${finalPath}.tmp-${process.pid}-${threadId}-${crypto.randomBytes(8).toString('hex')}`;
}

/** The one cache-root rule here: the caller passes it. A missing root is a programming error, not a silent no-op. */
function _cacheRootOf(opts) {
  const root = opts && opts.cacheDir;
  if (typeof root !== 'string' || root === '') throw new TypeError('transcript-cache-temps: opts.cacheDir is required');
  return root;
}

function _cacheKeyDirPaths(root, dirs) {
  return dirs.filter((d) => d.isDirectory()).map((d) => path.join(root, d.name));
}

/** The `<key>` subdirectories of a cache root, or [] when the root does not exist yet. */
async function _cacheKeyDirsAsync(root) {
  let dirs;
  try {
    dirs = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return _cacheKeyDirPaths(root, dirs);
}

/** Every `*.bin.tmp-*` cache temp in `dir`: the one temp-shape rule (a published `.bin` never matches). */
function _cacheTempEntry(dir, name, match, st) {
  return {
    file: path.join(dir, name), pid: Number(match[1]),
    threadId: match[2] === undefined ? null : Number(match[2]), size: st.size, mtimeMs: st.mtimeMs,
  };
}

async function _cacheTempsInDirAsync(dir) {
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return []; // expected: a concurrent prune took the whole key dir
    throw err;
  }
  const temps = [];
  for (const name of names) {
    const match = CACHE_TEMP_RE.exec(name);
    if (!match) continue;
    let st;
    try {
      st = await fs.promises.stat(path.join(dir, name));
    } catch (err) {
      if (err && err.code === 'ENOENT') continue; // expected: another reclaimer unlinked this temp first
      throw err;
    }
    temps.push(_cacheTempEntry(dir, name, match, st));
  }
  return temps;
}

async function _unlinkCacheTempAsync(file) {
  try {
    await fs.promises.unlink(file);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false; // expected: a concurrent reclaimer won the race
    throw err;
  }
}

/** The per-temp sweep decision: a provably-gone OWNER, or simply age. The sweep calls only this. */
function _cacheTempIsReclaimable(temp, now, isProcessAlive) {
  const ownerGone = temp.pid !== process.pid && !isProcessAlive(temp.pid);
  return ownerGone || now - temp.mtimeMs >= CACHE_TEMP_STALE_MS;
}

/** The per-temp thread claim: a legacy name has no threadId, so no thread can claim it. */
function _cacheTempIsOwnedByThread(temp, pid, threadId_) {
  return temp.pid === pid && temp.threadId === threadId_;
}

/** The sweep throttle + its inputs: null when this isolate already swept inside the interval. */
function _cacheTempSweepState(opts) {
  const now = typeof opts.now === 'function' ? Number(opts.now())
    : (Number.isFinite(opts.now) ? Number(opts.now) : Date.now());
  if (!opts.force && now - _cacheTempSweptAt < CACHE_TEMP_SWEEP_INTERVAL_MS) return null;
  _cacheTempSweptAt = now;
  return {
    now,
    root: _cacheRootOf(opts),
    isProcessAlive: typeof opts.isProcessAlive === 'function'
      ? opts.isProcessAlive
      : require('./host-registry').isProcessAlive, // lazy: the probe is not needed on the decode path
  };
}

/**
 * The one reclaimer for stranded decode temps: a temp goes when its OWNER is provably
 * gone (dead pid -- the only evidence a terminated worker thread leaves behind) or when it is simply
 * old, whatever wrote it. Never touches a `.bin`; tolerates ENOENT races; throttled per isolate.
 *
 * ASYNC-only on purpose: a live cache can hold thousands of `<key>` dirs, so one walk can take
 * hundreds of milliseconds; a synchronous form would stall whatever loop called it. Every caller --
 * the read pool's exit listener -- can await, so no sync twin exists to drift from these rules.
 */
async function sweepStaleCacheTempsAsync(opts = {}) {
  const result = { removed: 0, bytes: 0 };
  const state = _cacheTempSweepState(opts);
  if (!state) return result;
  for (const dir of await _cacheKeyDirsAsync(state.root)) {
    for (const temp of await _cacheTempsInDirAsync(dir)) {
      if (!_cacheTempIsReclaimable(temp, state.now, state.isProcessAlive)) continue;
      if (await _unlinkCacheTempAsync(temp.file)) {
        result.removed += 1;
        result.bytes += temp.size;
      }
    }
  }
  return result;
}

/**
 * Reclaims what ONE dead thread left behind, by ownership (pid + threadId) instead of by age --
 * the thread is gone, so no grace period is needed. Async for the same reason as the sweep above.
 */
async function removeCacheTempsForThreadAsync(pid, threadId_, opts = {}) {
  const wantPid = Number(pid);
  const wantThreadId = Number(threadId_);
  let removed = 0;
  for (const dir of await _cacheKeyDirsAsync(_cacheRootOf(opts))) {
    for (const temp of await _cacheTempsInDirAsync(dir)) {
      if (!_cacheTempIsOwnedByThread(temp, wantPid, wantThreadId)) continue;
      if (await _unlinkCacheTempAsync(temp.file)) removed += 1;
    }
  }
  return removed;
}

module.exports = {
  CACHE_TEMP_RE,
  CACHE_TEMP_STALE_MS,
  CACHE_TEMP_SWEEP_INTERVAL_MS,
  cacheTempPath,
  sweepStaleCacheTempsAsync,
  removeCacheTempsForThreadAsync,
};
