'use strict';

const { openMergeTreeScratch } = require('./landing/git');
const { resolveIntegrationBase, countAgainstBase } = require('./integration-base');

// Legacy worktree cards retain their patch-count API; this read-only helper pins revisions and keeps
// raw ancestry/merge effects distinct.
//
// `requestedBaseRef` may be null,
// and then the base is resolved through lib/integration-base.js — the fresher of local <T> and
// <T>'s upstream — instead of assuming local `main`. A forwarding box (local main behind
// origin/main) therefore stops reporting a stale local base, while an integrator box still counts
// its landed-but-unpublished commits. An explicit `requestedBaseRef` keeps the single-ref behaviour
// byte for byte (every legacy caller, and the tests that name a base).
//
// `resolvedBase` lets a per-worktree fan-out (lib/worktree-cwd.js / git-utils listRichWorktrees) pay
// for the resolution ONCE for the whole repo and hand the answer in; omitted, it is resolved here.
//
// Everything here is READ-ONLY: `git merge-base --is-ancestor` in integration-base.js is the only extra spawn, and
// nothing fetches, fast-forwards or writes a ref.
module.exports = function createWorktreeDivergence({ gitSafe, gitStrict, maximumAhead }) {
  // No count is invented when the comparison did not happen. The legacy shape's `ahead: 0` is
  // kept for source compatibility, but `comparisonState`/`rawAhead` say the count is not evidence.
  function unavailable(baseRef, extra = {}) {
    return {
      ahead: 0, behind: 0, rawAhead: null, rawBehind: null, unmergedCommits: 0,
      netContentDiffers: null, mergeEffect: 'unknown', comparisonState: 'unavailable',
      baseRef: baseRef || null, baseTarget: null, baseMode: null, baseOids: [],
      patchEquivalence: null, ...extra,
    };
  }

  // The same patch/merge-aware pair the legacy code ran, but for whatever single base it is handed.
  async function countSingleRef(worktreePath, branch, baseRef) {
    const baseOid = await gitSafe(worktreePath, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
    const headOid = await gitSafe(worktreePath, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
    if (!baseOid || !headOid) return unavailable(baseRef);
    const sym = `${baseOid}...${headOid}`;
    const raw = await gitSafe(worktreePath, ['rev-list', '--left-right', '--count', sym]);
    const rawParts = raw && raw.split(/\s+/).filter(Boolean);
    if (!rawParts || rawParts.length < 2) {
      return { ahead: 0, behind: 0, rawAhead: null, rawBehind: null, unmergedCommits: 0,
        netContentDiffers: null, mergeEffect: 'unknown', comparisonState: 'unknown',
        baseRef, baseTarget: null, baseMode: null, baseOids: [baseOid], patchEquivalence: true };
    }
    const rawBehind = parseInt(rawParts[0], 10) || 0;
    const rawAhead = parseInt(rawParts[1], 10) || 0;
    let ahead = 0, behind = 0;
    // One spawn: "behind<TAB>ahead<TAB>equivalent", patch- and merge-aware.
    const cm = await gitSafe(worktreePath, ['rev-list', '--count', '--cherry-mark', '--no-merges', '--left-right', sym]);
    if (cm) {
      const p = cm.split(/\s+/).filter(Boolean);
      if (p.length >= 2) { behind = parseInt(p[0], 10) || 0; ahead = parseInt(p[1], 10) || 0; }
    } else {
      // Fallback: raw symmetric count (older git / odd state).
      behind = rawBehind; ahead = rawAhead;
    }

    let netContentDiffers = false;
    let mergeEffect = 'unchanged';
    if (rawAhead > 0) {
      if (rawAhead > maximumAhead) {
        netContentDiffers = true; // perf guard — don't merge-tree a huge divergence
        mergeEffect = 'unknown';
      } else {
        const mainTree = await gitSafe(worktreePath, ['rev-parse', `${baseOid}^{tree}`]);
        // `git` allows stdout-on-error, so merge-tree's tree OID is still returned on a
        // conflicting merge (a conflict implies the merged tree differs from base anyway).
        // The spawn runs in the landing queue's scratch cwd (lib/landing/git.js): git's external
        // merge driver writes %O/%A/%B as relative `.merge_file_*` names in git's cwd and unlinks
        // them only on normal exit, so a worktree cwd can be littered by a git killed mid-driver.
        let mt = null;
        try {
          const scratch = openMergeTreeScratch(worktreePath);
          try {
            mt = await gitStrict(scratch.cwd, [...scratch.args, 'merge-tree', '--write-tree', baseOid, headOid])
              .then(s => String(s || '')).catch(error => error?.originalCode === 1 ? 'CONFLICT' : null);
          } finally {
            scratch.close();
          }
        } catch (error) {
          /* expected: a worktree the scratch plan cannot resolve (unreadable git dir) is reported
             as an unknown merge effect below, exactly like any other merge-tree failure */
        }
        const mergedTree = mt ? mt.split('\n')[0].trim() : '';
        if (mergedTree === 'CONFLICT') { netContentDiffers = true; mergeEffect = 'conflicts'; }
        else if (mainTree && mergedTree) { netContentDiffers = mergedTree !== mainTree; mergeEffect = netContentDiffers ? 'changes' : 'unchanged'; }
        else { netContentDiffers = null; mergeEffect = 'unknown'; }
      }
    }
    return { ahead, behind, rawAhead, rawBehind, unmergedCommits: ahead, netContentDiffers, mergeEffect,
      comparisonState: 'known', baseRef, baseTarget: null, baseMode: null, baseOids: [baseOid],
      patchEquivalence: true };
  }

  // The base is whatever resolveIntegrationBase picked. `mode:'both'` counts
  // `rev-list --count --no-merges HEAD --not L U` with patchEquivalence:false, and has no single
  // base tree, so its merge effect stays unknown rather than being computed against a base we did not pick.
  async function countResolvedBase(worktreePath, branch, resolvedBase) {
    let base = resolvedBase;
    if (!base) base = await resolveIntegrationBase({ cwd: worktreePath, git: gitStrict, target: null });
    if (!base || base.state !== 'known' || !base.bases.length) return unavailable(base ? base.label : null);
    const headOid = await gitSafe(worktreePath, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
    if (!headOid) return unavailable(base.label);
    const counts = await countAgainstBase({ cwd: worktreePath, git: gitStrict, headOid, base });
    const common = {
      baseRef: base.label, baseTarget: base.target || null, baseMode: base.mode,
      baseOids: base.bases.map(b => b.oid),
    };
    if (counts.state !== 'known') {
      return unavailable(base.label, { ...common, patchEquivalence: counts.patchEquivalence });
    }
    const ahead = counts.patchUniqueCommits === null ? 0 : counts.patchUniqueCommits;
    const behind = counts.patchBehind === null ? 0 : counts.patchBehind;
    if (base.bases.length !== 1) {
      return { ahead, behind, rawAhead: counts.rawAhead, rawBehind: counts.rawBehind, unmergedCommits: ahead,
        netContentDiffers: null, mergeEffect: 'unknown', comparisonState: 'known',
        ...common, patchEquivalence: counts.patchEquivalence };
    }
    const baseOid = base.bases[0].oid;
    const rawAhead = counts.rawAhead === null ? ahead : counts.rawAhead;
    let netContentDiffers = false;
    let mergeEffect = 'unchanged';
    if (rawAhead > 0) {
      if (rawAhead > maximumAhead) {
        netContentDiffers = true; // perf guard — don't merge-tree a huge divergence
        mergeEffect = 'unknown';
      } else {
        const mainTree = await gitSafe(worktreePath, ['rev-parse', `${baseOid}^{tree}`]);
        let mt = null;
        try {
          const scratch = openMergeTreeScratch(worktreePath);
          try {
            mt = await gitStrict(scratch.cwd, [...scratch.args, 'merge-tree', '--write-tree', baseOid, headOid])
              .then(s => String(s || '')).catch(error => error?.originalCode === 1 ? 'CONFLICT' : null);
          } finally {
            scratch.close();
          }
        } catch (error) {
          /* expected: a worktree the scratch plan cannot resolve (unreadable git dir) is reported
             as an unknown merge effect below, exactly like any other merge-tree failure */
        }
        const mergedTree = mt ? mt.split('\n')[0].trim() : '';
        if (mergedTree === 'CONFLICT') { netContentDiffers = true; mergeEffect = 'conflicts'; }
        else if (mainTree && mergedTree) { netContentDiffers = mergedTree !== mainTree; mergeEffect = netContentDiffers ? 'changes' : 'unchanged'; }
        else { netContentDiffers = null; mergeEffect = 'unknown'; }
      }
    }
    return { ahead, behind, rawAhead: counts.rawAhead, rawBehind: counts.rawBehind, unmergedCommits: ahead,
      netContentDiffers, mergeEffect, comparisonState: 'known',
      ...common, patchEquivalence: counts.patchEquivalence };
  }

  return async function computeWorktreeDivergence(worktreePath, branch, requestedBaseRef, resolvedBase) {
    const requested = typeof requestedBaseRef === 'string' && requestedBaseRef.trim() ? requestedBaseRef.trim() : null;
    if (requested) return countSingleRef(worktreePath, branch, requested);
    return countResolvedBase(worktreePath, branch, resolvedBase);
  };
};
