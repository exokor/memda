#!/usr/bin/env node
'use strict';

// Cache-directory maintenance for tools/test-impact-graph.js.
//
// Split out of tools/test-impact-graph.js because that file is frozen
// (lint/file-size-freeze.json: 1797 lines, and freeze values only move down) and the
// bounded sweep below cannot fit its one-line headroom. Same seam, same reason, as
// tools/test-impact-graph-children.js and tools/test-impact-graph-logical.js.
//
// Why the sweep is bounded by WORK and not by elapsed time: the graph cache lives in
// ONE host-shared directory per user, and every cache write used to readdirSync + stat
// the whole thing. On a busy host that directory can hold six figures of
// entries, most of them ours, so a single write triggered tens of thousands of synchronous stat calls
// (native samples: the prune was almost entirely synchronous fs work) while the file it had
// just renamed in was seconds old. A sweep now inspects at most
// IMPACT_CACHE_SWEEP_LIMIT directory entries -- matches and non-matches alike -- issues
// at most that many stat calls, streams the directory (opendirSync/readSync, closed in
// a finally) instead of materializing it, and runs at most once per process per
// directory. Pruning is opportunistic housekeeping: a stale file this sweep does not
// reach is considered by the next process, and a cache file that outlives its
// usefulness costs one re-parse, never correctness.
//
// The DEFAULT namespace is private to this user -- `ctm-memda-impact-graphs-<uid>`
// under CTM_TEST_HOST_TMPDIR || os.tmpdir(), created 0700 and validated (not a symlink,
// owned by the current uid) before a byte is read or written through it: a shared temp
// root must not be able to hand the graph a poisoned cache. The cache FILENAME still
// keys on repository identity, so every git worktree of one repo keeps sharing one
// cache file. An explicitly supplied cachePath is the CALLER's directory: it is never
// created, validated, pruned or otherwise swept here.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The prune POLICY -- the two-family filename pattern, the 7-day age rule, the hourly throttle and
// the CAP256 bound -- is OWNED by tools/impact-cache-prune.js. This module re-exports its two data
// constants instead of keeping a second literal copy that could drift from the policy's own; the
// policy module imports only node builtins, so this require cannot create a cycle (and
// tools/test-impact-graph.js still reaches THIS module lazily).
const policy = require('./impact-cache-prune.js');

// The TWO cache filename shapes this one directory holds, because both graph caches live in it:
// ctm-memda-impact-graph-<repoKey>.json (repoKey is 16 hex chars of the repository identity -- see
// repoKey() in tools/test-impact-graph.js) and ctm-memda-impact-base-<tree key>.json (20 hex chars of
// the base tree identity -- tools/test-plan.js's per-base-tree base graph, which nothing ever pruned
// before). ONE pattern, one directory walk, one age rule.
const IMPACT_CACHE_FILE_RE = policy.IMPACT_CACHE_FILE_RE;
const IMPACT_CACHE_MAX_AGE_MS = policy.IMPACT_CACHE_MAX_AGE_MS;
// At most this many directory entries per sweep, and therefore at most this many stat
// calls. The position is deliberately not persisted: the bound is on the work one
// process does, and a later process starts a fresh bounded pass.
const IMPACT_CACHE_SWEEP_LIMIT = 128;
// The directory NAME is a literal, so the OSS brand rename ships ctm-memda-impact-graphs.
const IMPACT_CACHE_DIR_PREFIX = 'ctm-memda-impact-graphs';

// Directories this process has already swept, claimed by the FIRST attempt (successful
// or not: a failed open has already paid for itself in syscalls). Per process, never
// persisted -- a second pass would only re-stat what the first one already looked at.
const sweptImpactCacheDirs = new Set();

function hostTmpRoot(env = process.env, tmpdir = os.tmpdir()) {
  return env.CTM_TEST_HOST_TMPDIR || tmpdir;
}

// The SHARED temp roots this process must never turn a cache write into a walk of: the host tmp dir
// the per-user namespace sits in, and (when a runner child points CTM_TEST_HOST_TMPDIR at its own run
// root) os.tmpdir() itself. The sweep below refuses them outright.
function sharedHostTmpRoots(env = process.env, tmpdir = os.tmpdir()) {
  return [...new Set([env.CTM_TEST_HOST_TMPDIR, tmpdir].filter((root) => typeof root === 'string' && root !== ''))]
    .map((root) => path.resolve(root));
}

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

// The dedicated directory NAME (a pure function of the uid, so it is testable without
// touching a filesystem). No uid available (Windows) means no owner claim to make and
// no owner check to run -- the directory is still kept out of the shared temp root.
function impactCacheDirName(uid = currentUid()) {
  return uid === null ? IMPACT_CACHE_DIR_PREFIX : `${IMPACT_CACHE_DIR_PREFIX}-${uid}`;
}

function defaultImpactCacheDir({ env = process.env, tmpdir = os.tmpdir(), uid = currentUid() } = {}) {
  return path.join(hostTmpRoot(env, tmpdir), impactCacheDirName(uid));
}

// inspectCacheDir(dir) -> { ok, reason }. The owner check is skipped when the platform
// has no uid or the stat result does not carry one ("when available"): the point is to
// refuse a directory some OTHER user could have substituted, not to invent a check the
// filesystem cannot support.
function inspectCacheDir(dir, { fsImpl = fs, uid = currentUid() } = {}) {
  let stats;
  try {
    stats = fsImpl.lstatSync(dir);
  } catch (error) {
    return { ok: false, reason: error && error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (stats.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!stats.isDirectory()) return { ok: false, reason: 'not-directory' };
  if (uid !== null && typeof stats.uid === 'number' && stats.uid !== uid) return { ok: false, reason: 'foreign-owner' };
  // Ownership alone is not enough: a same-owner directory that is group/other accessible
  // could still be written by another process between this check and our read, so a
  // permissive POSIX mode is refused too (only when the platform reports a numeric mode;
  // on a uid-less platform there is neither an owner claim nor a mode claim to make).
  if (uid !== null && typeof stats.mode === 'number' && (stats.mode & 0o077) !== 0) return { ok: false, reason: 'permissive-mode' };
  return { ok: true, reason: null };
}

// Create the default namespace 0700 (if absent) and prove it is OURS before any caller
// reads or writes a cache through it. A directory that already exists as a symlink is
// refused rather than followed, so nothing this tool writes can be redirected into a
// path it did not choose.
function prepareCacheDir(dir, { fsImpl = fs, uid = currentUid() } = {}) {
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* expected: unwritable host tmpdir -- the caller degrades to a fresh graph */
    return { ok: false, reason: 'uncreatable' };
  }
  return inspectCacheDir(dir, { fsImpl, uid });
}

// No caller can raise the sweep above the cap: an omitted, non-integer, infinite or
// oversized `limit` becomes IMPACT_CACHE_SWEEP_LIMIT, and only a smaller non-negative
// integer lowers it (a caller's deterministic work budget).
function sweepEntryLimit(limit) {
  if (!Number.isInteger(limit) || limit < 0) return IMPACT_CACHE_SWEEP_LIMIT;
  return Math.min(limit, IMPACT_CACHE_SWEEP_LIMIT);
}

// One bounded sweep. Returns its own work counters ({ inspected, statted, removed,
// skipped }) so a test can assert the bound instead of a duration; production callers
// ignore the result. Every failure mode here is tolerated and none of them throws: a
// missing or unreadable directory, a directory that becomes unreadable mid-sweep, and a
// sibling that vanishes between the directory read and its stat.
function pruneStaleImpactCaches(dir, {
  now = Date.now(),
  fsImpl = fs,
  limit = IMPACT_CACHE_SWEEP_LIMIT,
  maxAgeMs = IMPACT_CACHE_MAX_AGE_MS,
  swept = sweptImpactCacheDirs,
} = {}) {
  const work = { inspected: 0, statted: 0, removed: 0, skipped: false };
  const budget = sweepEntryLimit(limit);
  // The SHARED host temp root is never swept (the dedicated directory is the only one
  // walked -- the host $TMPDIR held 107k entries, 3.5k of them cache files, and a write must not
  // stat them). The default namespace is `<host tmp>/ctm-memda-impact-graphs-<uid>`, i.e. a private
  // child of that root, so this refusal only ever fires for a caller that hands the module a root.
  // The refusal is reported as `refused: true` on the zero-work object; every other path returns the
  // pinned four-field shape.
  if (sharedHostTmpRoots().includes(path.resolve(dir))) {
    return { ...work, refused: true };
  }
  if (swept.has(dir)) {
    work.skipped = true;
    return work;
  }
  swept.add(dir);
  let handle;
  try {
    handle = fsImpl.opendirSync(dir);
  } catch {
    /* expected: the cache directory is missing or unreadable -- nothing to prune */
    return work;
  }
  try {
    while (work.inspected < budget) {
      let entry;
      try {
        entry = handle.readSync();
      } catch {
        /* expected: the directory became unreadable mid-sweep -- stop, never throw */
        break;
      }
      if (!entry) break; // end of directory
      work.inspected += 1; // every entry counts against the budget, matching or not
      if (!entry.isFile() || !IMPACT_CACHE_FILE_RE.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      work.statted += 1;
      try {
        if (now - fsImpl.statSync(full).mtimeMs > maxAgeMs) {
          fsImpl.rmSync(full, { force: true });
          work.removed += 1;
        }
      } catch {
        /* expected: the sibling vanished (or became unreadable) between read and stat */
      }
    }
  } finally {
    try {
      handle.closeSync();
    } catch {
      /* expected: the directory was already released */
    }
  }
  return work;
}

// The CAPACITY pass: the second maintenance story for the same directory -- main's throttled
// CAP256 policy (throttle stamp, 7-day age rule, two-family pattern, fresh-victim safeguard),
// owned by tools/impact-cache-prune.js and reached through THIS module so a caller keeps one import
// for both bounds. It runs only against a directory that is actually ours:
//   * the shared host temp root is refused outright (the policy must never walk $TMPDIR), and
//   * the directory on disk is inspected with the REAL fs: a missing, symlinked, foreign-owned or
//     group/other-writable namespace is refused, and nothing (no stamp, no cache file) is written
//     or removed through one.
// A refusal returns { ran:false, scanned:0, removed:0, refused:true, reason }; a permitted call
// returns the policy's own counters unchanged. There is deliberately no `fsImpl` seam here: an
// injected filesystem must not be able to vouch for a directory the real one would refuse.
function pruneImpactCacheCapacity(dir, options = {}) {
  if (sharedHostTmpRoots().includes(path.resolve(dir))) {
    return { ran: false, scanned: 0, removed: 0, refused: true, reason: 'shared-host-tmp-root' };
  }
  const inspected = inspectCacheDir(dir);
  if (!inspected.ok) return { ran: false, scanned: 0, removed: 0, refused: true, reason: inspected.reason };
  return policy.pruneStaleImpactCaches(dir, options);
}

module.exports = {
  IMPACT_CACHE_FILE_RE,
  IMPACT_CACHE_MAX_AGE_MS,
  IMPACT_CACHE_SWEEP_LIMIT,
  IMPACT_CACHE_DIR_PREFIX,
  sweptImpactCacheDirs,
  hostTmpRoot,
  sharedHostTmpRoots,
  currentUid,
  impactCacheDirName,
  defaultImpactCacheDir,
  inspectCacheDir,
  prepareCacheDir,
  pruneStaleImpactCaches,
  pruneImpactCacheCapacity,
};
