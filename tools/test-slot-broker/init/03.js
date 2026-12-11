'use strict';
const S = require('../state');
const projectObserved = require('../parts/01-project-observed');
const os = require('node:os');
const path = require('node:path');
const PORT_BASE = 30000;
const PORT_RANGE_END = 30999;
const PORT_BLOCK_SIZE = 64;
const MAX_PORT_SLOTS = 15;
const ADMISSION_EXIT_CODE = 3;

;

// An admission/infrastructure primary must never hide a recorded red. A
// wrapper that catches such a primary used to collapse EVERY one of them to
// ADMISSION_EXIT_CODE (3, graded INCONCLUSIVE "no test failed") -- even when the
// run had already recorded a genuine FAIL row, so the recorded failures were
// hidden behind "no test failed".
//
// The launcher attaches its partial receipt to the rethrown primary
// (`error.receipt`, tools/test-process-launcher.js), so this ONE shared
// predicate/helper lets every such catch site (the root launcher, the adapter
// CLI and the ctm project suite runner) agree: a recorded FAIL row wins with the
// FAIL exit (1); no readable receipt, or a receipt whose rows recorded no FAIL,
// keeps ADMISSION_EXIT_CODE exactly as before. Everything here is defensive -- an
// absent, malformed or hostile receipt records no FAIL row, never a throw.
function receiptRecordedFailRow(receipt) {
  try {
    if (!receipt || typeof receipt !== 'object') return false;
    const rows = Array.isArray(receipt.tests) ? receipt.tests
      : (Array.isArray(receipt.phases) ? receipt.phases : null);
    if (!rows) return false;
    for (const row of rows) {
      if (row && typeof row === 'object' && row.verdict === 'FAIL') return true;
    }
    return false;
  } catch {
    return false; // expected: an unreadable/hostile receipt records no FAIL row
  }
}

function failurePrimaryExitCode(error) {
  let receipt = null;
  try {
    receipt = error && typeof error === 'object' ? error.receipt : null;
  } catch {
    receipt = null; // expected: a throwing receipt accessor records no FAIL row
  }
  return receiptRecordedFailRow(receipt) ? 1 : ADMISSION_EXIT_CODE;
}


// Every runner/wrapper catch site that today collapses a
// coded admission error to an anonymous exit 1 uses this one predicate and
// constant instead of its own inline `error.code` prefix test.


// One shared formatter so every runner/wrapper
// entry point prints IDENTICAL text for an admission failure instead of each
// re-deriving its own shape. `error.details` (set only by acquire()'s own
// TIMEOUT throw -- see above) carries the full picture; a coded admission
// error with no `details` (QUEUE_FULL/QUEUE_CORRUPT, or a DelegatedSlotBroker
// rethrow that never attached one) still gets one line, just a shorter one.
//
// The terminal LOGICAL timeout (a coded admission error with NO `details`) is the one carrier
// of a retained diagnostic, minted by tools/test-slot-delegation.js. It is re-projected here
// FIELD BY FIELD through a version-1 allowlist -- the supplied object is never stringified
// wholesale and an unallowlisted field is never even read -- and appended to the EXISTING
// line. An invalid, missing or throwing diagnostic becomes the fixed token `unavailable`,
// never a second exception and never a raw value. The `details` (host admission) branch above
// keeps priority and stays byte-identical.




S.LOGICAL_DIAGNOSTIC_COUNTERS = [
  'waitedMs', 'polls', 'busyPolls', 'exhaustedPolls', 'requestedCpu', 'requestedMemoryBytes',
  'ancestorCpu', 'ancestorMemoryBytes', 'heldLoans', 'failedBorrows', 'retainedClaims', 'omittedSlots',
];
S.LOGICAL_DIAGNOSTIC_LAST_CODES = ['TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED', 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_BUSY'];
S.LOGICAL_DIAGNOSTIC_SLOT_STATES = ['absent', 'present', 'unreadable', 'nonregular', 'unknown'];

S.__module.exports = {
  HostSlotBroker: S.HostSlotBroker, PORT_BASE, PORT_RANGE_END, PORT_BLOCK_SIZE, MAX_PORT_SLOTS, isValidExclusiveToken: S.isValidExclusiveToken, resolveExclusiveToken: projectObserved.resolveExclusiveToken, worktreeRootOf: projectObserved.worktreeRootOf, hostPortBlockDir: projectObserved.hostPortBlockDir, UNREADABLE: S.UNREADABLE,
  // The disk-envelope decoder is part of this module's public surface so
  // the nested delegation reader adds it to its EXISTING broker destructure import (one line,
  // no new require edge from tools/test-slot-delegation.js).
  decodeBrokerRecord: S.decodeBrokerRecord,
  ADMISSION_EXIT_CODE, isAdmissionError: projectObserved.isAdmissionError, formatAdmissionFailure: projectObserved.formatAdmissionFailure,
  // The one shared "did this aborted run already record a FAIL row?" rule + its
  // FAIL-vs-INCONCLUSIVE exit mapping, so the root launcher, the adapter CLI and the ctm
  // project suite runner can never diverge on it.
  receiptRecordedFailRow, failurePrimaryExitCode,
  // The broker's EXISTING lease ceiling, so the grant log's reader
  // (packages/ctm/lib/landing/slot-grants.js) closes an unmatched open lease at this age
  // instead of copying the number.
  DEFAULT_MAX_LEASE_AGE_MS: S.DEFAULT_MAX_LEASE_AGE_MS,
};

if (S.__require.main === S.__module) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'status' || command === 'reap') {
    const requestedDir = args.find((arg) => !arg.startsWith('-')) || process.env.CTM_TEST_BROKER_DIR;
    // Matching the constructor's own default (init/02.js) and
    // tools/test-broker-context.js#defaultBrokerDir: this CLI is a HOST-side reader of
    // host-shared state, so a private TMPDIR (a hermetic child's own disposable run
    // root) must not move the directory it reads -- CTM_TEST_HOST_TMPDIR names the
    // real host temp dir whenever the runner set one.
    const dir = requestedDir || path.join(process.env.CTM_TEST_HOST_TMPDIR || os.tmpdir(), 'ctm-memda-test-slots');
    const defaults = requestedDir ? {} : new S.HostSlotBroker({ dir });
    const limits = { capacity: defaults.capacity, memoryBudgetBytes: defaults.memoryBudgetBytes };
    if (command === 'status') {
      const data = S.HostSlotBroker.status(dir, limits);
      if (args.includes('--json')) {
        process.stdout.write(`${JSON.stringify(args.includes('--reapable') ? { ...data, reapable: S.HostSlotBroker.reapable(dir, limits) } : data)}\n`);
      } else {
        process.stdout.write(`fairness: ${data.fairness}\nholders: ${data.holders.length}\nqueued: ${data.queue?.requests.length || 0}\n`);
        // A session waiting behind landing work should read why. The rows themselves
        // carry their own `role` (and `reason: LANDING_PRIORITY` for a held session row).
        if (data.landingQueued > 0) process.stdout.write(`landing: ${data.landingQueued} row(s) waiting — sessions held for landing\n`);
        if (args.includes('--reapable')) {
          for (const record of S.HostSlotBroker.reapable(dir, limits)) {
            if (record.reapability === 'LIVE') continue;
            process.stdout.write(`slot ${record.slot} pid=${record.pid} ${record.reapability} (${record.reason})\n`);
          }
        }
      }
    } else {
      // Reap is async -- an orphan-past-deadline holder is torn down
      // with SIGTERM, a cancelGraceMs wait, then SIGKILL before its dir is removed.
      void S.HostSlotBroker.reap(dir, limits).then((result) => {
        if (args.includes('--json')) process.stdout.write(`${JSON.stringify(result)}\n`);
        else {
          process.stdout.write(`reaped ${result.reaped.length} slot(s)\n`);
          for (const record of result.skipped) process.stdout.write(`skipped slot ${record.slot}: ${record.reapability} (${record.reason})\n`);
        }
      });
    }
  } else {
    process.stderr.write('usage: node tools/test-slot-broker.js status [--json] [--reapable] [broker-dir]\n'
      + '       node tools/test-slot-broker.js reap [--json] [broker-dir]\n'); process.exitCode = 2;
  }
}
