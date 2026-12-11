'use strict';
// Land first, test after.
//
// Under merge-first admission (lib/landing/merge-first.js), a member whose branch merges cleanly onto
// the target LANDS AT ONCE — no proof chain and no merged-tree lint pass before the CAS. The existing
// single verifier then gates the newest target tip, which covers every landing since
// `refs/landing/validated/<target>` as one batch. Origin publishes and fleet syncs read that fence
// (lib/landing/fence.js), so they never see an unverified tip.
//
// Every switch here is ON in source (`!== '0'`) and read per call, never at load:
//   LAND_FIRST=0          today's merge-first admission, byte for byte (proof chain + merged-tree lints)
//   LAND_FIRST_LINT=0     land-first skips the merged-tree lint pass too (default ON — skipped lints
//                         skipped lints let ctm-lint/memda-lint reds reach main, and every session's
//                         pre-commit hook runs them; base-red failures still never block a member)
//   LAND_FIRST_REVERT=0   a red verify wakes the culprit's submitter (fix forward) without reverting
//
// Land-first only ever narrows WHAT merge-first admission checks, so `LAND_MERGE_FIRST=0` or
// `landing.admission: 'gate-first'` still restores the gate-first path whatever these flags say.

const { boolFlag } = require('../env-flags');

function landFirstEnabled() {
  return boolFlag('LAND_FIRST', true);
}

// The merged-tree lints (cached, minutes) run under land-first too, unless LAND_FIRST_LINT=0.
// With them skipped, land-first landings put ctm-lint/memda-lint reds on main within
// hours (main-thread, file-size, dependency orphans, layout-literal), and every session's pre-commit
// hook runs those lints, so one red blocked every hooked commit on the machine. A failure that already
// reproduces on main (base red) never blocks a member (classifyLintFailures). Tests stay after-landing.
function admissionLintsEnabled() {
  if (!landFirstEnabled()) return true;
  return boolFlag('LAND_FIRST_LINT', true);
}

// Under land-first, the proof chain is evidence recorded on the admission row, never a condition.
function proofRequired() {
  return !landFirstEnabled();
}

function autoRevertEnabled() {
  return landFirstEnabled() && boolFlag('LAND_FIRST_REVERT', true);
}

module.exports = {
  landFirstEnabled,
  admissionLintsEnabled,
  proofRequired,
  autoRevertEnabled,
};
