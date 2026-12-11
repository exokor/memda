'use strict';
// A read-only, per-file
// cached job snapshot for the two tick-path readers that only READ job records.
//
// WHY THIS EXISTS. `lib/landing/queue/parts/02-main-red.js#listJobs` re-reads and re-parses EVERY
// file in `landing/jobs/` on every call. That is thousands of job files read synchronously on the
// watchdog tick — profiling measured a large share in `readJob` → `readJsonSafe` through two
// read-only callers (`lib/api/fleet.js` one-off facts and `lib/lane-trial/guardrail.js#defaultListJobs`).
// Almost every landed job's bytes never change again, so re-reading them is pure waste.
//
// FULLY ASYNC. Every filesystem call here is `fs.promises`: this module never blocks CTM's main thread
// and it removes the two synchronous sites a sync version would have
// needed a main-thread-lint exemption for. Directory reads and identity stats run in bounded chunks
// (CHUNK files at a time via Promise.all), so a 4 000-file landing store never fans out 4 000 stat
// requests at once.
//
// A DIRECTORY-MTIME GATE sits in front of that per-file walk. Both job writers rename into `jobs/`
// (`state.writeJsonAtomic` at lib/landing/state.js:51–71 and `publication-store.writeDurableJson` at
// lib/landing/publication-store.js:82–99), and POSIX `rename()` updates the parent directory's mtime,
// so an unchanged directory mtime proves the listing is unchanged. When the cached scan is COMPLETE and
// the directory's (ino, mtimeMs) are unchanged, the whole answer is the frozen `jobs` array already in
// hand — one `stat`, zero per-file `stat`s, zero `readFile`s. This is what lets the one-off queue reader
// (`lib/oneoff/payload.js#readQueueJobs`) drop its own 512-entry cache, which thrashed against 4 010
// files (0% hit rate) and re-read all 4 010 every 5 s.
//
// THE RACY GUARD (git's racy-git rule). The directory mtime is trusted only when it is at least
// RACY_MS (2 000 ms) OLDER than the scan start: a mtime within RACY_MS of the readdir could belong to a
// write the readdir raced with, so such a directory is walked in full. An incomplete scan (any file
// skipped as torn/unparseable/unsupported-contract, or a file that vanished mid-scan) is never served
// by the gate either — the next call re-walks it.
//
// The per-file cache is keyed by the file IDENTITY `(ino, mtimeMs, size)`: `state.writeJsonAtomic`
// writes a new tmp file and renames it into place, so every rewrite changes `ino` and the new bytes are
// re-read. A record is returned DEEP-FROZEN, and so is the containing `jobs` array, because every caller
// is read-only; freezing turns any future in-place mutation on this path into a loud failure instead of
// a silently shared, mutated record.
//
// This module is a LEAF: it imports only `node:fs`, `node:path` and `./state` (test-reach-lint counts
// import edges), and it never writes. The queue's own `listJobs`, whose callers DO mutate and write
// records back, is deliberately unchanged.
//
// READ-ONLY CONTRACT (verified before wiring, and re-checked for the current callers):
// `lib/oneoff/progress.js#ownJobOf`, `lib/oneoff/payload.js#readQueueFactsFromRoot` and
// `lib/lane-trial/guardrail.js#readJobs`/`evaluateGuardrail` only read job fields
// (`submittedBy.session`, `timestamps`, `state`, `kind`, `branch`, `revertOf.jobId`,
// `progress.integrationOid`, `id`, `policySource`); none writes a job record or mutates the returned
// array (they `filter`/`map`, which build a new array).

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const state = require('./state');

// How many files one Promise.all wave touches. Bounds the fan-out over a large landing store.
const CHUNK = 64;

// The racy-git guard. The directory mtime is trusted only when it is at least this much
// older than the scan start; a mtime within RACY_MS of the readdir could belong to a write this scan
// raced with. Exported so callers (and tests) can reason about the window.
const RACY_MS = 2000;

// root -> { names: Map<name, { ino, mtimeMs, size, record }>, dir: { ino, mtimeMs } | null,
//           scanStartMs, jobs: frozen object[], complete: boolean }
// Process-local, never persisted: a restart simply re-reads once, which is correct.
const cache = new Map();

/** Deep-freeze a JSON record (objects and arrays), leaving primitives untouched. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function jobsDir(root) {
  return path.join(root, 'jobs');
}

/**
 * Every job record under `root`'s `landing/jobs/`, in the same order as
 * `lib/landing/queue/parts/02-main-red.js#listJobs` (file names sorted, skipped reads dropped). A
 * missing `jobs/` directory is `[]`.
 *
 * Read-only and fully async. One `stat` of the directory gates the whole call: when the
 * cached scan is complete, the directory's `(ino, mtimeMs)` are unchanged, and its mtime is at least
 * `RACY_MS` older than the cached scan start, the cached FROZEN `jobs` array is returned with no
 * per-file work. Otherwise: one `readdir`, then one `stat` per `*.json` name in bounded chunks, then a
 * `readFile`+`JSON.parse`+`assertContract` only for names whose identity changed. A parse or contract
 * failure (or a file that vanished mid-scan) is skipped, NOT cached, and marks the scan incomplete so
 * the gate never serves it — the next call retries.
 *
 * @param {string} root the landing root (a repo's `$(git rev-parse --git-common-dir)/landing`)
 * @param {{now?: () => number}} [options] an injected clock (default `Date.now`), for tests
 * @returns {Promise<object[]>} frozen job records
 */
async function listJobsSnapshot(root, { now = Date.now } = {}) {
  const dir = jobsDir(root);

  let dirStat;
  try {
    dirStat = await fsp.stat(dir);
  } catch (error) {
    /* expected: no job has ever been submitted in this repository, so landing/jobs/ does not exist
       yet — an empty queue is the correct answer, never an error (the same disposition listJobs
       keeps). Any cache for this root is dropped, so a later call re-reads from scratch. */
    cache.delete(root);
    return [];
  }

  const entry = cache.get(root);
  if (entry && entry.complete === true && entry.dir
    && entry.dir.ino === dirStat.ino && entry.dir.mtimeMs === dirStat.mtimeMs
    && (entry.scanStartMs - dirStat.mtimeMs) >= RACY_MS) {
    // The directory has not moved since a COMPLETE walk whose start was well after the last write:
    // the frozen array already in hand is the whole answer. No job file is stat'd or read.
    return entry.jobs;
  }

  // The scan start is taken BEFORE the readdir, so the racy test compares the directory's mtime with
  // the earliest instant this listing can reflect.
  const scanStartMs = now();

  let names;
  try {
    names = await fsp.readdir(dir);
  } catch (error) {
    /* expected: a directory that cannot be listed is an empty queue, exactly as a missing one is */
    cache.delete(root);
    return [];
  }

  const previous = entry ? entry.names : new Map();
  const next = new Map();
  const jobs = [];
  let complete = true;
  const jsonNames = names.filter((n) => n.endsWith('.json')).sort();

  for (let start = 0; start < jsonNames.length; start += CHUNK) {
    const wave = jsonNames.slice(start, start + CHUNK);
    const entries = await Promise.all(wave.map(async (name) => {
      const file = path.join(dir, name);
      try {
        return { name, file, stat: await fsp.stat(file) };
      } catch (error) {
        /* expected: the name vanished between the directory listing and the identity stat (a job file
           was renamed away mid-call) — skip it and do not cache it, and mark the scan incomplete so
           the gate never serves a listing that is missing a name it saw */
        return { name, file, stat: null };
      }
    }));

    const misses = [];
    for (const item of entries) {
      if (!item.stat) { complete = false; continue; }
      const cached = previous.get(item.name);
      if (cached && cached.ino === item.stat.ino && cached.mtimeMs === item.stat.mtimeMs && cached.size === item.stat.size) {
        item.record = cached.record;
      } else {
        misses.push(item);
      }
    }

    // Only the changed names are re-read, still in bounded waves. A missing/torn/unparseable file or
    // one carrying a contract this build does not speak is skipped and NOT cached (retried next call),
    // and makes the scan incomplete so the gate never serves it.
    await Promise.all(misses.map(async (item) => {
      try {
        const text = await fsp.readFile(item.file, 'utf8');
        const raw = JSON.parse(text);
        state.assertContract(raw, { file: item.file });
        item.record = deepFreeze(raw);
      } catch (error) {
        /* expected: a missing, torn or unsupported-contract job file is skipped, never cached as a
           record — the next call retries it, and this scan is incomplete */
        item.record = undefined;
        complete = false;
      }
    }));

    for (const item of entries) {
      if (item.record === undefined) continue;
      next.set(item.name, { ino: item.stat.ino, mtimeMs: item.stat.mtimeMs, size: item.stat.size, record: item.record });
      jobs.push(item.record);
    }
  }

  cache.set(root, {
    names: next,
    dir: { ino: dirStat.ino, mtimeMs: dirStat.mtimeMs },
    scanStartMs: scanStartMs,
    jobs: Object.freeze(jobs),
    complete: complete,
  });
  return jobs;
}

/** Drop every cached record (test seam; also the honest "forget everything" for a caller that knows
 *  the store was rewritten out of band). */
function _resetJobSnapshotCache() {
  cache.clear();
}

module.exports = { listJobsSnapshot, _resetJobSnapshotCache, RACY_MS };
