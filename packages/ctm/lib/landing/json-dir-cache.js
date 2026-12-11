'use strict';
// ONE shared
// per-directory JSON cache for the landing readers. This adds a
// DIRECTORY-MTIME GATE in front of the per-file walk: a `read` whose directory has not moved since a
// COMPLETE, non-racy scan returns the cached entries with NO `readdir` and NO per-file `stat`.
//
// Two readers on CTM's main thread re-read and `JSON.parse`d EVERY file in a landing directory on
// EVERY call — `lib/program/conflict-escalate.js#hasPendingResolve` over `<root>/jobs` and
// `lib/landing/fix-request.js#readFixRequests` over `<root>/fix-requests`. The cost of a call must
// track the files that CHANGED since the
// previous call, not the directory size.
//
// THE WRITER INVARIANT (why the gate is sound). Every writer to a cached directory creates or replaces
// its files by writing a SAME-DIRECTORY temp file and `rename`-ing it into place; POSIX `rename`
// updates the PARENT DIRECTORY's mtime/ctime, so an unchanged directory identity proves the listing is
// unchanged. The three atomic writers are `state.writeJsonAtomic` (lib/landing/state.js),
// `publication-store.writeDurableJson` (lib/landing/publication-store.js) and
// `fix-request.writeJsonAtomicAsync` (lib/landing/fix-request.js). An IN-PLACE overwrite (write to the
// same path without a rename) would NOT bump the directory mtime and would be INVISIBLE to the gate —
// no such writer exists today, and none may be added behind a cached directory.
//
// `createJsonDirCache(opts)` returns `{ read(dir, { isFinal, onSkip }) }` yielding, for every `*.json`
// file in `dir`, `{ name, record }`, sorted by name. Per directory it keeps:
//
//   * `files: Map<name, { ino, mtimeMs, size, record, final }>` — the per-file cache the gate falls
//     back to when the directory HAS moved.
//   * `{ dirIno, dirMtimeNs, dirCtimeNs, scanStartNs, racy, complete, entries }` — the directory
//     identity and the ordered `{ name, record }` list of the last scan.
//
// On EVERY call `read` first `stat`s the DIRECTORY itself (one syscall, `{ bigint: true }`):
//
//   * The directory is missing / unstattable: `[]`, and any state for it is dropped. (A `readdir`
//     failure is treated the same — an empty queue, never a throw.)
//   * `dirIno`, `dirMtimeNs` and `dirCtimeNs` all equal the last scan's values AND the last scan was
//     COMPLETE and NOT RACY: return the cached `entries` (a fresh array of `{ name, record }`, same
//     order) with NO `readdir` and NO per-file `stat`.
//   * Otherwise: one `readdir`, then the per-file walk below.
//
//   * `readdir` runs on every FULL scan: a NEW name is read, a REMOVED name leaves the map.
//   * A cached entry the caller's `isFinal(record)` declared FINAL is returned with NO `stat` and NO
//     read — the caller has proven the record can never change again. (Both callers today pass an
//     `isFinal` that never says final; see their own comments for why an unproven "final" is unsafe.)
//   * Every other cached name is re-validated with `fs.promises.stat`: it is re-read only when `ino`,
//     `mtimeMs` or `size` differ. Landing writes are an atomic tmp-file-then-rename, so a rewrite
//     changes the inode — the one check that makes a same-size, same-mtime rewrite still visible.
//   * An unreadable or torn file is NOT cached, so the next call retries it; `onSkip(file, error)` (when
//     supplied) lets each caller keep its own disposition for it (a silent `expected:` skip, or a
//     REPORT). A scan that skipped anything is marked INCOMPLETE (the file may become readable without
//     a directory change), so it never enables the gate. `read` itself never throws for a missing
//     directory or an unreadable file.
//
// THE RACY GUARD (git's "racy git" rule, https://git-scm.com/docs/racy-git). The directory mtime is
// trusted only when it is at least `RACY_WINDOW_NS` (1 s) OLDER than the scan start: two renames inside
// one coarse kernel timestamp tick could otherwise leave the directory mtime unchanged between our scan
// and a racing write. A racy scan never enables the gate; the next call does a full scan again. The
// clock is the wall clock as BigInt nanoseconds — `BigInt(now()) * 1000000n` — where `now` is
// injectable through `createJsonDirCache({ now })` (default `Date.now`) for tests.

const fs = require('node:fs');
const path = require('node:path');

// The racy-git window: a directory whose mtime is younger than this many nanoseconds relative to the
// scan start is not trusted to gate the next call. 1 s as a BigInt.
const RACY_WINDOW_NS = 1000000n * 1000n;

function createJsonDirCache({ now = Date.now } = {}) {
  /**
   * @type {Map<string, {
   *   files: Map<string, {ino:number, mtimeMs:number, size:number, record:*, final:boolean}>,
   *   dirIno: bigint, dirMtimeNs: bigint, dirCtimeNs: bigint, scanStartNs: bigint,
   *   racy: boolean, complete: boolean, entries: Array<{name: string, record: *}>,
   * }>}
   */
  const dirs = new Map();

  const nowNs = () => BigInt(now()) * 1000000n;

  /**
   * @param {string} dir
   * @param {{isFinal?: (record: *) => boolean, onSkip?: (file: string, error: Error) => void}} [options]
   * @returns {Promise<Array<{name: string, record: *}>>}
   */
  async function read(dir, { isFinal = null, onSkip = null } = {}) {
    // One `stat` of the DIRECTORY gates the whole call. Taken before the (possible) `readdir`,
    // so the racy test compares the directory's mtime against the earliest instant this scan can
    // reflect.
    const scanStartNs = nowNs();
    let dirStat;
    try {
      dirStat = await fs.promises.stat(dir, { bigint: true });
    } catch {
      // expected: a directory no decision has ever written to (a repository with no landing state) has
      // nothing to yield; drop any stale state so a later re-created directory starts clean
      dirs.delete(dir);
      return [];
    }

    const previous = dirs.get(dir);
    if (previous && previous.complete === true && previous.racy === false
      && previous.dirIno === dirStat.ino
      && previous.dirMtimeNs === dirStat.mtimeNs
      && previous.dirCtimeNs === dirStat.ctimeNs) {
      // The directory identity is unchanged since a COMPLETE, non-racy scan whose writers all rename:
      // the frozen listing already in hand is the whole answer. No `readdir`, no per-file `stat`.
      // A fresh array of fresh wrappers, so a caller that sorts or splices its copy cannot disturb ours.
      return previous.entries.map(({ name, record }) => ({ name, record }));
    }

    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      // expected: a directory that cannot be listed (it vanished, or is unreadable) is an empty queue,
      // exactly as a missing one is — drop any stale state so a later re-created directory starts clean
      dirs.delete(dir);
      return [];
    }

    const prevFiles = previous ? previous.files : new Map();
    const kept = new Map();
    const out = [];
    let complete = true;
    for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
      const cached = prevFiles.get(name);
      if (cached && cached.final) {
        kept.set(name, cached);
        out.push({ name, record: cached.record });
        continue;
      }
      const file = path.join(dir, name);
      let stat;
      try {
        stat = await fs.promises.stat(file);
      } catch (error) {
        // expected: the file vanished (or is unreadable) between readdir and stat — not cached, so the
        // next call retries it, exactly as the reader's own skip does. An incomplete scan never gates.
        if (typeof onSkip === 'function') onSkip(file, error);
        complete = false;
        continue;
      }
      if (cached && cached.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        kept.set(name, cached);
        out.push({ name, record: cached.record });
        continue;
      }
      let record;
      try {
        record = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      } catch (error) {
        // expected: a torn/half-written file (or one that vanished at read) — not cached, so the next
        // call retries it; the caller's `onSkip` names it where it reports. An incomplete scan never
        // gates: the file may become readable without a directory change.
        if (typeof onSkip === 'function') onSkip(file, error);
        complete = false;
        continue;
      }
      const entry = {
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        record,
        final: typeof isFinal === 'function' ? Boolean(isFinal(record)) : false,
      };
      kept.set(name, entry);
      out.push({ name, record });
    }

    dirs.set(dir, {
      files: kept,
      dirIno: dirStat.ino,
      dirMtimeNs: dirStat.mtimeNs,
      dirCtimeNs: dirStat.ctimeNs,
      scanStartNs,
      racy: (scanStartNs - dirStat.mtimeNs) < RACY_WINDOW_NS,
      complete,
      entries: out,
    });
    return out;
  }

  return { read };
}

module.exports = { createJsonDirCache, RACY_WINDOW_NS };
