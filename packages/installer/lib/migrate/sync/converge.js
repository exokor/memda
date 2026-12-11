'use strict';

// Convergence and the repeat loop for `migrate --sync`.
//
// A `--sync` pass has CONVERGED when it moved nothing at all: no changed page in any database (a database
// that fell back to a whole render counts as changed, because its page set is then unknown), no row the
// database migrators wrote, and no file the file applier copied, transformed, linked or deleted. Such a
// pass writes nothing to the target, keeps the base the last good pass promoted (its snapshots, its page
// artifacts and its `.base-id`), keeps the seal `state.json` recorded exactly as it was, and reports
// `nothing to sync (pages 0, rows 0, files 0)`. It still writes its own receipt under `<stage>/runs/`.
//
// The run's own bookkeeping INSIDE the target tree (the journal, the file manifest and the run receipt)
// is written by every pass, converged or not; a converged pass puts it back exactly as the previous pass
// left it, so the target tree is byte-identical across converged passes.
//
// `--until-idle` runs passes back to back until two consecutive passes report nothing to sync, exits 1 on
// the first failed pass, and exits 0 with `stopped: max passes` after `--max-passes`. Each pass takes and
// releases the stage's own sync lock (run.js), so the loop never holds the lock while it waits; `sleep` is
// a seam so a test runs with no real waits.
//
// Runs beside the rest of lib/migrate/sync/, so it requires only node: builtins and siblings.

const path = require('node:path');

const { removeTree } = require('../fs-writable');
const { clearTargetAhead, renameAtomic, writeState } = require('./state');

// The loop's own defaults (args.js validates the flags; run.js reads them off the options).
const DEFAULT_INTERVAL_S = 300;
const DEFAULT_MAX_PASSES = 48;
const DEFAULT_SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The file-applier counts that mean "this pass wrote or deleted a path". `syncApplied` (file-step.js)
// fills exactly these; every other count it reports is 0 on the incremental path and is not a write.
const WRITE_COUNTS = Object.freeze(['copied', 'transformed', 'linksRecreated', 'deleted']);

/**
 * What one pass moved. Counts only, never a cell value:
 *
 *   pages  the changed pages the page pass found, summed over the databases; a database that fell back to
 *          a whole render (or ran the full path, whose page set is unknown) counts as 1, so a pass that
 *          cannot be PROVEN page-idle never reads as converged.
 *   rows   the rows the database migrators wrote (inserted + updated, or all rows for a replaced table).
 *   files  the paths the file applier wrote, linked or deleted.
 *
 * @param {{ dbs?: object[], files?: object|null }} pass `result.sync.dbs` and `result.sync.files`.
 */
function passDelta({ dbs, files } = {}) {
  let pages = 0;
  let rows = 0;
  for (const db of dbs || []) {
    const page = db && db.page;
    pages += page && page.mode === 'page' ? Number(page.pagesChanged) || 0 : 1;
    rows += Number(db && db.rows) || 0;
  }
  const counts = files || {};
  const written = WRITE_COUNTS.reduce((n, key) => n + (Number(counts[key]) || 0), 0);
  return { pages, rows, files: written };
}

/** True when a pass moved nothing: the convergence verdict. */
function nothingToSync(delta) {
  return Boolean(delta) && delta.pages === 0 && delta.rows === 0 && delta.files === 0;
}

/** The one line a converged pass prints. */
function nothingToSyncLine(delta) {
  return `nothing to sync (pages ${delta.pages}, rows ${delta.rows}, files ${delta.files})`;
}

// The run's own bookkeeping files inside the target tree, the three a pass rewrites even when nothing
// changed. Each is named by its directory under the target root: the journal and the manifest live under
// `migrate/`, the run receipt at the root.
const BOOKKEEPING = Object.freeze([
  { dir: 'migrate', name: 'journal.json' },
  { dir: 'migrate', name: 'files-manifest.json' },
  { dir: '.', name: 'migrated-from.json' },
]);

/**
 * Move the previous pass's own bookkeeping aside (into this run's `runs/<id>/`) before the pipeline runs,
 * and return a handle that can put it back. Every pass moves it aside -- a `done` journal must never make
 * the next run skip its steps -- so the caller either keeps the run's fresh copies (a pass that changed
 * something) or calls `restore()` (a converged pass, whose target tree must not move).
 */
function stashTargetBookkeeping({ targetRoot, runsDir, fsImpl }) {
  const items = BOOKKEEPING.map(({ dir, name }) => {
    const from = dir === '.' ? path.join(targetRoot, name) : path.join(targetRoot, dir, name);
    let present = false;
    try { present = fsImpl.statSync(from).isFile(); } catch { present = false; } // HANDLE: no file (or a directory) is nothing to move aside
    const to = path.join(runsDir, name);
    if (present) renameAtomic(from, to, fsImpl);
    return { name, from, to: present ? to : null };
  });
  return {
    moved: items.filter((item) => item.to).map((item) => item.name),
    // Put the previous pass's bookkeeping back byte for byte; a file the previous pass did not have is
    // removed rather than left as this pass wrote it.
    restore() {
      for (const item of items) {
        if (item.to && fsImpl.existsSync(item.to)) { renameAtomic(item.to, item.from, fsImpl); continue; }
        fsImpl.rmSync(item.from, { force: true });
      }
    },
  };
}

/**
 * The `state.json` a converged pass commits. The base did not move, so the base id, the per-DB
 * base paths and the seal the previous pass recorded are carried over EXACTLY; only the run counter and
 * the pass timestamp advance, so the next pass reads the same diff basis and `--from-staged` still sees
 * the same seal.
 */
function convergedState(prev, { files = null, at } = {}) {
  const runs = ((prev && prev.runs) || 0) + 1;
  return {
    ...(prev || {}),
    schema: 1,
    baseId: (prev && prev.baseId) || `${runs}-${at}`,
    runs,
    files: files || (prev && prev.files) || {},
    at,
  };
}

/**
 * Finish a converged pass: put the target's own bookkeeping back, drop `base.next` (it is never
 * promoted), clear a failed run's residue, and commit the carried-over state. Returns the state written.
 */
function finishConverged({ stage, prev, fileState, fsImpl, at, bookkeeping }) {
  if (bookkeeping && typeof bookkeeping.restore === 'function') bookkeeping.restore();
  removeTree(path.join(stage, 'base.next'), fsImpl);
  clearTargetAhead(stage, fsImpl);
  const state = convergedState(prev, { files: fileState, at });
  writeState(stage, state, fsImpl);
  return state;
}

/**
 * Finish a `--sync` pass the caller has decided CONVERGED: mark the verdict, carry the state, and
 * write the pass's own receipt. `writeReceipt`/`diskNow` are run.js's own (passed in, so this module never
 * requires run.js back). Returns the same `result` object, ready to return. Lives here, not in
 * `runSyncLocked`, so that function stays inside its own-lines budget (tools/function-size-lint.js).
 */
async function convergedResult({ stage, prev, fileState, bookkeeping, fsImpl, at, result, runsDir, runId, now, equal, writeReceipt, diskNow }) {
  result.sync.nothingToSync = true;
  const carried = finishConverged({ stage, prev, fileState, fsImpl, at, bookkeeping });
  result.sync.state = { baseId: carried.baseId, runs: carried.runs, dbs: Object.keys(carried.dbs || {}).length };
  result.sync.disk = diskNow();
  result.sync.receipt = await writeReceipt({ stage, runsDir, runId, startedAt: at, result, fsImpl, now, equal });
  result.ok = true;
  result.exitCode = 0;
  return result;
}

/**
 * The `--until-idle` repeat loop. `runPass()` is one whole `migrate --sync` pass (its own lock,
 * its own receipt); `sleep(ms)` is the wait between passes. Returns the last pass's result, with
 * `result.sync.loop = { passes, stopped, idleStreak, intervalS, maxPasses }` attached:
 *
 *   stopped: 'idle'        two consecutive passes reported nothing to sync (the normal exit, 0)
 *   stopped: 'max passes'  the pass ceiling was reached (0)
 *   stopped: 'failed'      the first failed pass (that pass's own exit code, 1)
 */
async function runUntilIdle({ runPass, sleep, intervalS, maxPasses, result } = {}) {
  const seconds = Number(intervalS);
  const intervalMs = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : DEFAULT_INTERVAL_S) * 1000));
  const cap = Number(maxPasses);
  const ceiling = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_PASSES;
  const wait = typeof sleep === 'function' ? sleep : DEFAULT_SLEEP;
  let passes = 0;
  let idleStreak = 0;
  let stopped = 'max passes';
  let last = null;
  for (;;) {
    last = await runPass();
    passes += 1;
    if (!last || last.ok !== true || last.exitCode !== 0) { stopped = 'failed'; break; }
    idleStreak = last.sync && last.sync.nothingToSync === true ? idleStreak + 1 : 0;
    if (idleStreak >= 2) { stopped = 'idle'; break; }
    if (passes >= ceiling) { stopped = 'max passes'; break; }
    if (intervalMs > 0) await wait(intervalMs);
  }
  if (last && last.sync) last.sync.loop = { passes, stopped, idleStreak, intervalS: intervalMs / 1000, maxPasses: ceiling };
  if (stopped !== 'failed' && last) {
    last.ok = true;
    last.exitCode = 0;
  }
  void result;
  return last;
}

module.exports = {
  DEFAULT_INTERVAL_S, DEFAULT_MAX_PASSES, BOOKKEEPING,
  passDelta, nothingToSync, nothingToSyncLine, stashTargetBookkeeping, convergedState, finishConverged,
  convergedResult, runUntilIdle,
};
