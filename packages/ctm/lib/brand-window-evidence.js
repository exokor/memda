'use strict';

// v46: THE LOCAL EVIDENCE
// ASSEMBLER. It supplies the three brand-window preconditions this tree owns a local source for, so
// a refusal becomes a MEASUREMENT of a real artefact instead of "cannot be established in this
// build":
//
//   proofReceipt()    the stage-1 scratch proof receipt, `<repo>/.memda/receipts/
//                     brand-window-stage1-proof.json`. Producer: the stage-1 proof runner
//                     (bin/brand-window-stage1-proof.js -> lib/brand-window-stage1-proof.js, which
//                     writes `{ ok, at, baseCommit, assertions }`).
//   harnessReceipt()  the cross-build harness receipt, `<repo>/.memda/receipts/
//                     fleet-cross-build.json`. Producer: the parity fleet's cross-build run
//                     (parity/fleet/index.js --cross-build -> parity/fleet/cross-build.js).
//   joinInFlight()    lib/memory-join.js#anyJoinInFlight(): true iff a member join is
//                     executing on THIS node right now.
//
// EACH RECEIPT CARRIES ITS PRODUCER'S OWN VERDICT, AND THIS MODULE READS THAT BOOLEAN. Both producers
// publish `ok` computed from the definition they own, and neither definition is restated here:
//
//   proofReceipt()    `ok` is the stage-1 runner's own verdict over its seven assertions
//                     (lib/brand-window-stage1-proof.js#buildReceipt: `ok: rows.every((row) =>
//                     row.ok === true)`).
//   harnessReceipt()  `ok` is the cross-build producer's fence verdict over the finished receipt
//                     (parity/fleet/cross-build.js#buildReceipt: `ok: receiptProblems(receipt).length
//                     === 0`; the same fence `writeReceipt` refuses on). `receiptProblems` stays the
//                     single definition of green -- the producer computes `ok` from it, and nothing
//                     here re-derives it.
//
// WHY THE VERDICT IS PUBLISHED RATHER THAN RE-DERIVED HERE: this module is product code inside
// packages/ctm/, and the public runtime closure REFUSES a relative load that leaves the
// contained payload (the build's own words: "relative load ../../../parity/fleet/cross-build does not
// resolve to a contained payload file"). So nothing here loads parity, and nothing here may: the
// reader reads the boolean the producer wrote. A reader that insisted on a field its producer does not
// write would read a genuinely green artefact as a permanent refusal -- the "unverifiable by
// construction" state this change removes, one layer down.
//
// The field name a producer uses for the commit differs (`baseCommit` in the stage-1 receipt,
// `commit` in the cross-build one); both are reported as `baseCommit`, which is what a refusal
// prints.
//
// READ-ONLY, NON-DIALING, NO TIMER, NO SOCKET. No node:http/https/net/tls/dns, no `fetch`, no probe:
// everything read here is a local file or local process state, and nothing is written, started,
// retried or held between calls. A read is a read.
//
// IT STAYS SYNCHRONOUS ON PURPOSE. Its only consumer is
// lib/brand-window-control.js#openBrandWindow, whose precondition rule calls a seam once,
// synchronously, and reads a Promise as a FAILED source (`callSeam`); a reader that answered
// asynchronously would turn every local source into a permanent refusal -- exactly the
// "unverifiable by construction" state this change removes. The cost is one `fs.readFileSync` of a
// small JSON document per receipt reader, which bin/main-thread-lint.js's owner-reviewed exemption
// ledger carries (a new main-thread sync site is ledgered, never hidden).
//
// FAIL CLOSED, NEVER OPTIMISTIC. A missing, unreadable, non-JSON, non-object or not-green receipt is
// `{ ok: false, reason }` with the file named -- never a throw, and never a `true`. The control
// plane reports that as a REAL refusal (not `unverifiable`), because the source exists and was read.

const fs = require('node:fs');
const path = require('node:path');

/** The stage-1 proof receipt, relative to the repository root (the runner's fixed interface). */
const PROOF_RECEIPT_RELATIVE_PATH = path.join('.memda', 'receipts', 'brand-window-stage1-proof.json');

/** The cross-build harness receipt, relative to the repository root (parity/fleet/cross-build.js). */
const HARNESS_RECEIPT_RELATIVE_PATH = path.join('.memda', 'receipts', 'fleet-cross-build.json');

/** A test-only override of the receipts directory, so a test never reads (or depends on) a receipt in
 *  a real checkout. `null` restores the derived path. Mirrors lib/memory-join.js's
 *  `_resetMemberJoinStateForTests` idiom: process-local, never persisted, never consulted by
 *  production, which passes nothing. */
let receiptsDirForTests = null;

/** A one-line reason from whatever was thrown. */
function message(error) {
  return String((error && error.message) || error || 'no reason given');
}

/** The repository root, by the sanctioned marker-walking resolver (never a rebuilt basename). */
function repoRoot() {
  try {
    return String(require('@memda/shared/repo-root').resolveRepoRoot(__dirname) || '');
  } catch (error) {
    return ''; // expected: a bare harness without the repo-root probe has no receipt path, which the readers report as unreadable rather than guessing one
  }
}

/** The directory both receipts live in: `<repoRoot>/.memda/receipts`, or the test override. `''` when
 *  no repository root could be resolved, which every reader reports as unreadable. */
function receiptsDir() {
  if (receiptsDirForTests !== null) return path.resolve(String(receiptsDirForTests));
  const root = repoRoot();
  return root ? path.join(root, '.memda', 'receipts') : '';
}

/** The absolute path of one receipt (`<receiptsDir>/<basename>`), or `''` when there is no receipts
 *  directory to read from. The `*_RELATIVE_PATH` constants are repo-root-relative -- they document
 *  WHERE the file lives -- and only their basename is joined here, since `receiptsDir()` already
 *  ends in `.memda/receipts`. */
function receiptFilePath(relativePath) {
  const dir = receiptsDir();
  return dir ? path.join(dir, path.basename(relativePath)) : '';
}

/** Point the readers at `dir` for the rest of this process (tests only); `null` restores the
 *  derived `<repoRoot>/.memda/receipts`. Never called by production code. */
function _setReceiptsDirForTests(dir) {
  receiptsDirForTests = dir === null || dir === undefined ? null : String(dir);
}

/**
 * Read one receipt and reduce it to the fixed verdict every consumer reads.
 *
 *   { ok: true, at, baseCommit }                 the file parsed to an object whose own `ok === true`
 *                                                -- i.e. its producer's published verdict is green
 *   { ok: false, reason }                        anything else -- missing, unreadable, not JSON, not
 *                                                an object, or a verdict that is not the boolean true
 *
 * The commit field is read as `baseCommit` (the stage-1 receipt's name) and falls back to `commit`
 * (the cross-build receipt's name), so one reader serves both producers. Neither field is required: a
 * green receipt with no commit still measures green, with `baseCommit: null`.
 *
 * NOTHING OUTSIDE THIS PROJECT IS LOADED: the only requires in this module are Node builtins, a
 * sibling `./` module and `../../shared/repo-root`, so the brand window's reader stays inside the
 * contained public payload the build's closure check enforces.
 *
 * @returns {{ ok: true, at: string|null, baseCommit: string|null } | { ok: false, reason: string }}
 */
function readReceipt(relativePath) {
  const file = receiptFilePath(relativePath);
  if (!file) {
    return { ok: false, reason: 'no repository root could be resolved, so the receipt has no path to read' };
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // expected: a missing (ENOENT), unreadable (EACCES/EISDIR) or otherwise unopenable receipt is a
    // reported non-green source -- never a throw on the control plane's synchronous open path
    return { ok: false, reason: `the receipt at ${file} could not be read (${message(error)})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // expected: a malformed receipt is reported as unreadable, never read as "no receipt"
    return { ok: false, reason: `the receipt at ${file} is not valid JSON (${message(error)})` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: `the receipt at ${file} is not a JSON object` };
  }
  if (parsed.ok !== true) {
    // The producer's own reason, when it wrote one, is carried through: it is the diagnostic that
    // makes the refusal actionable, and the control plane prints it verbatim.
    const why = typeof parsed.reason === 'string' && parsed.reason ? ` (${parsed.reason})` : '';
    return { ok: false, reason: `the receipt at ${file} reports ok ${JSON.stringify(parsed.ok)}, not true${why}` };
  }
  const commit = typeof parsed.baseCommit === 'string' && parsed.baseCommit
    ? parsed.baseCommit
    : (typeof parsed.commit === 'string' && parsed.commit ? parsed.commit : null);
  return { ok: true, at: typeof parsed.at === 'string' ? parsed.at : null, baseCommit: commit };
}

/** The stage-1 scratch proof receipt, judged by the verdict its producer publishes
 *  (`lib/brand-window-stage1-proof.js#buildReceipt`). Never throws. */
function proofReceipt() {
  return readReceipt(PROOF_RECEIPT_RELATIVE_PATH);
}

/** The cross-build harness receipt, judged by the very same rule: the verdict its producer
 *  publishes (`parity/fleet/cross-build.js#buildReceipt`, computed there from its own
 *  `receiptProblems` fence). Never throws. */
function harnessReceipt() {
  return readReceipt(HARNESS_RECEIPT_RELATIVE_PATH);
}

/** True iff a member join is executing on this node right now (lib/memory-join.js#anyJoinInFlight).
 *  Deliberately NOT caught: the control plane's `callSeam` reports a throwing source as a refusal,
 *  which is the fail-closed direction -- a join-state reader that cannot answer must never read as
 *  "no join running". */
function joinInFlight() {
  return require('./memory-join').anyJoinInFlight();
}

module.exports = {
  HARNESS_RECEIPT_RELATIVE_PATH,
  PROOF_RECEIPT_RELATIVE_PATH,
  _setReceiptsDirForTests,
  harnessReceipt,
  joinInFlight,
  proofReceipt,
  receiptsDir,
};
