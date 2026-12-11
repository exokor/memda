'use strict';
// A QUARANTINE TRAIN is a LEDGER-ONLY train, so its admission does not need the
// lint chain.
//
// A quarantine commit is built with plumbing and changes EXACTLY one path — a `tests/quarantine.json`
// ledger (`auto-quarantine.js#buildQuarantineCommit`, by construction). The admission lint chain is
// many scripts through a saturated slot broker (minutes) over the merged tree, and it
// exists to judge a member's CODE. For a train whose every member is a quarantine and whose every
// changed path is a `quarantine.json`, the chain has nothing to judge: the ledger the commit writes was
// already validated by the builder (`auto-quarantine.js#ledgerRefusalReason` → the shared
// `tools/quarantine-lib.js#validateQuarantine`, the same validator the lint chain's quarantine lint uses).
//
// This module owns ONE question — "is this train ledger-only quarantines?" — so `merge-first.js` (at its
// 1500-line cap) adds one call, not the rule. Post-merge verification is UNCHANGED: this only skips the
// ADMISSION pass, exactly as land-first already does (`land-first.js#admissionLintsEnabled`), and the
// verifier still runs the full suite after landing (the land-first contract).

const path = require('node:path');

const { runGitRaw } = require('./git');
const { boolFlag } = require('../env-flags');

// The ledger filename a quarantine commit changes. The project DIRECTORY is never spelled here — only
// the basename is compared, so any project's `tests/quarantine.json` qualifies (`tools/layout-literal-lint.js`
// forbids a directory literal, and the root ledger is the same basename).
const LEDGER_BASENAME = 'quarantine.json';

// Read per call: `LAND_QUARANTINE_FAST_ADMIT=0` restores today's admission lint pass byte for byte.
function fastAdmitEnabled() {
  return boolFlag('LAND_QUARANTINE_FAST_ADMIT', true);
}

// The paths `git diff --name-only <base> <train>` reports, or `null` when git cannot answer (an object
// missing, a worktree that vanished) — `null` is "cannot prove ledger-only", so the caller keeps the
// lint pass. `runGitRaw` is the file-local sync git the landing CLI already uses (never the CTM request
// path), and it is not a flagged sync API name (`bin/main-thread-lint.js`).
function changedPaths(workdir, base, train) {
  let res;
  try {
    res = runGitRaw(workdir, ['diff', '--name-only', `${base}..${train}`]);
  } catch (error) {
    /* HANDLE: a git that cannot be asked leaves the train UNPROVEN — `null` makes the caller run the lint pass */
    void error;
    return null;
  }
  if (!res || res.status !== 0) return null;
  return String(res.stdout || '').split('\n').map((line) => line.replace(/\r$/, '').trim()).filter(Boolean);
}

/**
 * Is this admission train a LEDGER-ONLY QUARANTINE train — every member a `kind: 'quarantine'`
 * job AND every path changed in `base..train` a `quarantine.json`? When so, the caller may skip the
 * admission lint pass (`noLints`); otherwise it runs the chain exactly as before.
 *
 * @param {{workdir?: string, base?: string, train?: string, inTrain?: object[]}} input `inTrain` are
 *   `admitTrain`'s drawn entries (`{ job, base, train, … }`); `train` is the built train COMMIT.
 * @returns {{skip: boolean, reason: string}} `reason` names the decision in one line (the caller logs it)
 */
function ledgerOnlyQuarantineTrain({ workdir, base, train, inTrain } = {}) {
  if (!fastAdmitEnabled()) return { skip: false, reason: 'fast admit disabled (LAND_QUARANTINE_FAST_ADMIT=0)' };
  const members = Array.isArray(inTrain) ? inTrain : [];
  if (!members.length) return { skip: false, reason: 'no members drawn' };
  const strangers = members.filter((entry) => !(entry && entry.job && entry.job.kind === 'quarantine'));
  if (strangers.length) return { skip: false, reason: `${strangers.length} member(s) are not quarantines` };
  if (!workdir || !base || !train) return { skip: false, reason: 'no base/train to diff' };
  const paths = changedPaths(workdir, base, train);
  if (paths === null) return { skip: false, reason: 'the train diff could not be read' };
  const offenders = paths.filter((file) => path.posix.basename(file) !== LEDGER_BASENAME);
  if (offenders.length) return { skip: false, reason: `${offenders.length} changed path(s) are not a quarantine ledger` };
  return { skip: true, reason: `${members.length} quarantine job(s), ${paths.length} ledger-only path(s)` };
}

module.exports = { ledgerOnlyQuarantineTrain };
