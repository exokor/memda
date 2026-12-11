'use strict';
// The `.ctm.json#landing.refresh[]` pass on the MERGE-FIRST admission path.
//
// Every GATED landing runs `train.matchingRefreshEntries(config)` + `train.refreshTrain(...)` on its
// train BEFORE the gate: `bin/land.js#runJobInner` for one job (the block) and
// `batch-runner.js#runBatchOnce` for a batch. Merge-first admission had no such pass, and it is
// admitted on the proof of the TIP's own tree — so a derived, tree-bound file (the closure policy's
// `sourceBindings` digests, the broker protocol manifest, the docs INDEX, the route golden) went
// stale the moment a member touched a source the generator reads, and main advanced onto a tree no
// generator had ever seen — which turned the whole gate and the main verifier red.
//
// The rule this module states: run the SAME pass, in the train worktree, before any decision to
// land. One outcome is a refusal, never a landing —
//   * an entry FAILED (non-zero, or timed out): nothing about this train is proven while a generator
//     is red (`refresh_failed`).
// ...and it hands the job to the EXISTING gate-first path, which refreshes and gates for real.
//
// An owned path that CHANGED is no longer a refusal (superseding the first rule this module
// stated; the lead decided it). The pass remade the train as a NEW commit whose only differences from the
// merged train are the entries' declared paths — the generator ran, so the fresh tree is the one that
// SHOULD land, and sending it to a gate would pay a full gate for work the pass just did. So the caller's
// admission CONTINUES, on the refreshed train: `built` comes back for the lint pass, the landing CAS and
// the admission row, and the changed paths ride on the admitted row as `refreshPaths` (the evidence the
// landing regenerated what it had to). Nothing downstream may work from the merge-tree commit it was
// handed — the refreshed train is a COMMIT object, so every later step (the lint pass's own worktree
// included) addresses it by id; the probe worktree this pass used is removed in the `finally` below and is
// never what the landing is made from.
//
// A refresh that changed nothing leaves the merge-tree train byte for byte as it was, and the admission —
// the proof of the tree that lands — stands exactly as before.

const train = require('./train');
const { boolFlag } = require('../env-flags');

// The switch: on in source (`!== '0'`), read per call, so one test can turn it off for one runner
// start. `LAND_MERGE_FIRST_REFRESH=0` restores the pre-fix merge-first decision exactly: no refresh
// pass at all, and the proven tip's own merged tree lands.
function refreshEnabled() {
  return boolFlag('LAND_MERGE_FIRST_REFRESH', true);
}

const REFRESH_FAILED = 'refresh_failed';

// a refresh entry that could not RUN (`train.js#runEntriesInWorktree`'s
// `${label}_infra` — a spawn error, exit 126/127, or death by signal) judged no member, so it is a
// DIFFERENT refusal reason from a generator that ran and failed. The caller still routes the member
// gate-first; the singleton path's own infra hold is what keeps it from becoming a member verdict.
const REFRESH_INFRA = 'refresh_infra';

// The `job` shape `train.refreshTrain` reads (the `LAND_*` contract, the commit parents, the log
// line): the same object `batch-runner.batchJob` builds for a batch, so a refreshed train is made
// the same way whichever path refreshed it. `tip` is the TRAIN commit — never a member's branch tip
// — so a remade commit's parents stay `[base, train]`, exactly as the batch path writes them.
function trainJob(id, built, members) {
  return {
    id,
    tip: built.train,
    branch: `admit(${id})`,
    title: `${members.length} member(s)`,
  };
}

/**
 * One refresh pass over the already-built train worktree.
 *
 * Never throws for a refresh OUTCOME — a refusal is a verdict the caller routes on. A STOP is
 * rethrown: a stop is the operator's, not this pass's, and every landing loop turns `stopped` into
 * `canceled` at its own checkpoint.
 *
 * @returns {Promise<{ok: true, built: object, refreshPaths?: string[], skipped?: string}
 *                 | {ok: false, reason: string, detail?: string, status?: number|null}>}
 */
async function refreshAdmission({ workdir, config, trainsRoot, jobId, job, built, log = null, signal }) {
  if (!refreshEnabled()) return { ok: true, built, skipped: 'flag_off' };
  const entries = train.matchingRefreshEntries(config);
  // A repository with no `landing.refresh` entry has no derived tree — there is nothing to pass.
  if (!entries.length) return { ok: true, built, skipped: 'no_entries' };
  // The same directory the GATED path names for this train (`train.trainDirFor`), so a probe left
  // behind by a killed runner is prepared (pruned and re-added) by the gate-first run that follows —
  // and removed here, in the `finally`, for the merge-first landing that never reaches a gate: a
  // landing's worktree footprint is what it was before this pass existed.
  const dir = train.trainDirFor(trainsRoot, jobId);
  let refreshed;
  try {
    refreshed = await train.refreshTrain({
      cwd: workdir,
      dir,
      job,
      built,
      entries,
      log,
      signal,
    });
  } catch (error) {
    if (error && error.code === 'stopped') throw error; // the operator's stop, not this pass's verdict
    /* REPORT: a generator that exited non-zero (or timed out, or left unmerged paths) proves nothing
       about this train — the caller routes the job to the gate-first path under this code. An entry
       that could not RUN at all (`*_infra`) gets its own reason, so the runner that reaches it again
       on the gate-first path can tell "the queue is broken" from "the generator is red". */
    const code = error && typeof error.code === 'string' ? error.code : '';
    return {
      ok: false,
      reason: code.endsWith('_infra') ? REFRESH_INFRA : REFRESH_FAILED,
      detail: String((error && (error.message || error.code)) || 'refresh failed').slice(0, 300),
      status: error && Number.isInteger(error.status) ? error.status : null,
      run: (error && error.run) || null,
    };
  } finally {
    // Nothing downstream of this pass runs in the probe's worktree (the admission lints its own,
    // `land-admit-<jobId>`, and the gate-first path prepares its own), so it goes now. The refreshed
    // train the caller CONTINUES on (see the header) is a commit object, not this directory: every later
    // step addresses it by id, so removing the worktree cannot take it back.
    train.removeTrainWorktree(workdir, dir);
  }
  // `refreshed.refreshed` is what `runEntriesInWorktree` staged: exactly the owned paths the entries
  // changed. Non-empty means the pass remade the train commit, and the caller continues on it; empty
  // means the merge-tree train is byte-for-byte what it was and `built` is that same object.
  const paths = Array.isArray(refreshed.refreshed) ? refreshed.refreshed : [];
  return paths.length ? { ok: true, built: refreshed, refreshPaths: paths } : { ok: true, built: refreshed };
}

module.exports = {
  REFRESH_FAILED,
  REFRESH_INFRA,
  refreshEnabled,
  refreshAdmission,
  trainJob,
};
