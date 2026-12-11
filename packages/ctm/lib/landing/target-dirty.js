'use strict';

// The two read-only pieces the runner loop needs
// while a PASSed job is HELD on a dirty target checkout. Kept out of bin/land.js (frozen size).

const train = require('./train');
const queue = require('./queue');
const { loadTargetLandingConfig } = require('./config');
const { intFlag } = require('../env-flags');

// The paths of the target checkout that are dirty right now (the same set `landTrain` refuses on), or
// null when the policy/target cannot be read this iteration.
function pathsOf(cwd) {
  try {
    return train.targetDirtyPaths(cwd, loadTargetLandingConfig(cwd).target);
  } catch (error) {
    /* REPORT: unreadable policy/target — no dirty probe this iteration; the job itself surfaces the error */
    return null;
  }
}

// How long the runner waits, with its lease held, for a human to clean the checkout its PASSed job is
// held on. Nothing else restarts a runner on a checkout that has just been cleaned, so exiting here
// can strand a PASSed job. One bounded poll per look, and the take is re-run
// in full when it returns — never a busy loop.
const POLL_MS = 30000;
function pollMs() {
  const value = intFlag('LAND_TARGET_DIRTY_POLL_MS', POLL_MS);
  return Number.isFinite(value) && value >= 50 ? Math.floor(value) : POLL_MS;
}

// The singleton path's whole `target_dirty` branch — the train
// PASSed and `landTrain` refused because a human's checkout has local changes overlapping it.
// `queue.resolveTargetDirty` HOLDS the job with its PASS and the paths git named (`=0` → the previous
// terminal `blocked/target_dirty` write). Nothing here cleans, stashes or resets that checkout — and a
// hold says so out loud, because "blocked" is exactly what makes a submitter resubmit a passing job.
// `progress` is bin/land.js's progress writer (this module stays free of CLI output plumbing).
function holdOrBlock(ctx, job, error, { jobVerdict, built, jobGateLog, gateTelemetry, gateSeconds }, progress) {
  const paths = error.paths;
  const where = paths.join(', ');
  progress(`job ${job.id}: target worktree has local changes overlapping the train (${where})`);
  const outcome = queue.resolveTargetDirty(ctx.root, job.id, { paths, verdict: jobVerdict, base: built.base, tree: built.tree, train: built.train, gateLog: jobGateLog, gate: gateTelemetry, gateSeconds });
  if (outcome.state === 'queued') progress(`job ${job.id}: held (target_dirty) — the PASS is cached, so it lands automatically, with no new gate run, once ${where} ${paths.length === 1 ? 'is' : 'are'} clean; do not resubmit`);
  return outcome;
}

// --- a land-first fallback is LOUD ----------------------------------------------------------
//
// Under land-first the admission tries the merge-first path FIRST, and a target checkout that is
// dirty makes `landTrain` refuse `target_dirty`; the members then silently take the gate-first path.
// That silent downgrade can hide a main checkout left dirty by a refused pull. This records
// the fallback as a DURABLE, VISIBLE signal, using the one mechanism
// `land status` already prints a line for: the main-red ledger (`queue.recordMainRed` /
// `queue.listMainRed` / `queue.mainRedLine` → `main-red: N file(s): …`).
//
// The record's key is the WHOLE dirty-path set, not a job, so two admissions blocked by the same set
// write ONE record (the second is an idempotent re-stamp: same sha256 key, `count` +1), and a clean
// checkout closes it (`queue.closeMainRed`). The sentence is stable and self-describing, so a reader of
// the status line sees `main checkout dirty: N paths (first 5 …) — land-first falling back to
// gate-first` without opening anything.
const FALLBACK_PREFIX = 'main checkout dirty:';
const FALLBACK_SHOWN = 5;

function fallbackKey(paths) {
  const shown = paths.slice(0, FALLBACK_SHOWN);
  const more = paths.length > shown.length ? ', …' : '';
  return `${FALLBACK_PREFIX} ${paths.length} path${paths.length === 1 ? '' : 's'} (${shown.join(', ')}${more}) — land-first falling back to gate-first`;
}

// Record the fallback for the dirty set `error.paths` names. Only a `target_dirty` refusal says anything
// about the checkout (a `cas_lost` is a lost race, not dirt), so every other code is a no-op. `null`
// when there was nothing to record (no paths) — never an error.
function noteFallback(root, { error, jobId = null } = {}) {
  if (!error || error.code !== 'target_dirty') return null;
  const list = [...new Set((Array.isArray(error.paths) ? error.paths : []).map(String).filter(Boolean))].sort();
  if (!list.length) return null;
  return queue.recordMainRed(root, { file: fallbackKey(list), jobId });
}

// The checkout was clean enough to admit (the train landed), so the fallback it recorded is over:
// close every fallback record. Async (`listMainRed` is `fs.promises`) so nothing blocks the main
// thread, and idempotent — `closeMainRed` is a no-op for a record that is not there.
async function clearFallback(root) {
  let records;
  try {
    records = await queue.listMainRed(root);
  } catch (error) {
    /* REPORT: it runs AFTER the ref already moved, so a failed read must never turn a landed train into
       a failure; the stale record (if any) is closed by the next clean admission */
    process.stderr.write(`land: could not read main-red records to clear a land-first fallback: ${(error && error.message) || error}\n`);
    return [];
  }
  const stale = records.filter((record) => record && typeof record.file === 'string' && record.file.startsWith(FALLBACK_PREFIX));
  const closed = [];
  for (const record of stale) {
    let done = null;
    try {
      done = await queue.closeMainRed(root, { file: record.file, closedBy: 'target-clean' }); // eslint-disable-line no-await-in-loop
    } catch (error) {
      /* REPORT: same rule as the read above: a landed train is never failed by this cleanup */
      process.stderr.write(`land: could not close main-red record ${record.file}: ${(error && error.message) || error}\n`);
    }
    if (done) closed.push(done);
  }
  return closed;
}

module.exports = { pathsOf, pollMs, holdOrBlock, noteFallback, clearFallback, fallbackKey, FALLBACK_PREFIX, POLL_MS };
