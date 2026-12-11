'use strict';
// The PURE outcome classifier for the quarantine executor's per-ledger refusals.
//
// WHY THIS FILE EXISTS. `auto-quarantine.js#execute` builds ONE commit per ledger, so a single decision
// produces a LIST of outcomes — one per ledger — and today only the FIRST refusal is reported. Two live
// defects follow from reading a refusal as a bare string:
//
//   * `exists` says only "a ref with this name is already there". It is NOT proof the red is covered: the
//     job that ref belongs to may have failed, been canceled, or never existed at all — which is exactly
//     how many `quarantine_refused:exists` rows can pile up on one landed job whose ledger entry the runner
//     is not honouring. The caller looks the job up (`isCoveredJob`) and RE-QUARANTINES under a fresh
//     `-r<N>` suffix when it is not covered.
//   * `duplicate_entries` says the entries are ALREADY in the tip ledger — the strongest evidence there is
//     that the red is covered. That is an `already_quarantined` success, not a refusal, and the
//     caller reports the entries as `ledgerNotHonoured` (the gate named them red anyway, so a runner is
//     ignoring its own ledger).
//
// PURE by contract: no fs, no git, no clock. Its ONE import is the canonical landing-state vocabulary
// (`queue/init/01.js#TERMINAL_STATES`, reached through the queue facade), which is declared in exactly
// one place — re-spelling it here is what `bin/landing-state-vocab-lint.js` forbids. The queue does not
// require this module, so both `auto-quarantine.js` and `never-block-settle.js` can require it without a
// dependency cycle.
const { TERMINAL_STATES } = require('./queue');

// A quarantine JOB's NOT-COVERED states: the canonical TERMINAL set minus the one terminal state that IS
// an answer (`landed`). DERIVED, never re-spelled, so the vocabulary stays declared in one place.
// "Covered" is the opposite of this set, not a whitelist: a state this module has not heard of still
// counts as covered, because the conservative direction for a ref that exists is to LEAVE IT ALONE (an
// unhonoured duplicate is loud evidence; a needless second quarantine is a second commit and a second
// job for one red).
const FAILED_JOB_STATES = Object.freeze(TERMINAL_STATES.filter((state) => state !== 'landed'));

/**
 * Is the job that owns an existing quarantine ref COVERED — i.e. did it land, or is it still on its
 * way? A missing job (the ref exists but no record claims it) is NOT covered: the ref is orphaned proof.
 *
 * @param {object|null|undefined} job a job record from the landing root jobs directory
 * @returns {boolean}
 */
function isCoveredJob(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.state === 'landed') return true;
  return !FAILED_JOB_STATES.includes(job.state);
}

// A refusal that is itself PROOF of coverage, whatever the job lookup said.
const COVERED_REFUSALS = Object.freeze(['duplicate_entries']);

function isCoveredRefusal(refusal) {
  if (!refusal || typeof refusal !== 'object') return false;
  if (COVERED_REFUSALS.includes(refusal.skipped)) return true;
  return refusal.skipped === 'exists' && refusal.covered === true;
}

/**
 * Fold the per-ledger refusal list of ONE decision into a single outcome.
 *
 * `covered: true` — EVERY ledger group was either `duplicate_entries` or a covered `exists`: the red is
 * already quarantined, so the caller reports `already_quarantined` (never `fix_forward`) and carries the
 * union of `entryKeys` as `ledgerNotHonoured`. `covered: false` — the first genuinely-stuck group names
 * the reason (`quarantine_refused:<skipped>`), unchanged.
 *
 * @param {Array<{ledger?: string, skipped?: string, covered?: boolean, entryKeys?: string[]}>} refusals
 * @returns {{covered: boolean, entryKeys: string[], skipped: string|null}}
 */
function classifyQuarantineRefusals(refusals) {
  const list = (Array.isArray(refusals) ? refusals : []).filter(Boolean);
  if (!list.length) return { covered: false, entryKeys: [], skipped: 'nothing_built' };
  if (list.every(isCoveredRefusal)) {
    const entryKeys = [];
    for (const refusal of list) {
      for (const key of (Array.isArray(refusal.entryKeys) ? refusal.entryKeys : [])) {
        if (!entryKeys.includes(key)) entryKeys.push(key);
      }
    }
    return { covered: true, entryKeys, skipped: null };
  }
  const stuck = list.find((refusal) => !isCoveredRefusal(refusal));
  return { covered: false, entryKeys: [], skipped: (stuck && stuck.skipped) || 'build_failed' };
}

module.exports = {
  FAILED_JOB_STATES,
  isCoveredJob,
  isCoveredRefusal,
  classifyQuarantineRefusals,
};
