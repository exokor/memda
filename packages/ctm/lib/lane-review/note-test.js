'use strict';

// The
// test-over-note PRECEDENCE the verdict parser and the correction texts enforce — the three
// finding fields (`changes_test`, `test`, `basis`), the `test_change_without_basis` refusal and the
// correction-text suffix a `changes_test` finding carries. Extracted from lib/lane-review/final-review.js
// (that door hub is at its file-size cap) so the hub keeps
// ONE-LINE calls and this rule has its own small home.
//
// PURE AND DEPENDENCY-FREE. The only require is this package's constants (for `NOTE_TEST_BASIS_MAX`);
// nothing here reads `fs`, `path`, a database or the environment. Every entry point takes the door's
// already-read flag as `enabled`, so a caller owns the `lib/lane-review/final-review-flag.js` read and
// this module stays a pure table of the rule. With `enabled` false every function is the identity:
// `readNoteTestFields` writes nothing and answers '', `testChangeGap` answers '' and
// `findingNoteSuffix` answers '' — so a flag-off door is byte-identical to the output without this rule.

const { NOTE_TEST_BASIS_MAX } = require('./constants');

/** A trimmed non-empty string — the door's own predicate, kept local so this module has no peer require. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * PURE: apply a raw verdict finding's OPTIONAL `changes_test` / `test` / `basis` onto `finding`,
 * or refuse. `changes_test` is a boolean (a non-boolean is `bad_finding`); `test`/`basis` ride along
 * ONLY when the block declares them (so a finding without them keeps exactly the base key set) and
 * `basis` over `NOTE_TEST_BASIS_MAX` is `bad_finding`, never truncated.
 *
 * `test`/`basis` are read ONLY for a finding
 * whose `changes_test` is true — they exist to make a test-changing expectation stale. On any other
 * finding (changes_test false or absent) they are unused, so an over-long or off-shape `basis` is
 * IGNORED rather than fatal: the review is never thrown away over a free-text field nothing consumes.
 * The store then leaves `basis`/`test_ref` at their NULL defaults for that unused field.
 *
 * With `enabled` false all three are ignored and the finding is untouched.
 *
 * @param {object} raw the block's raw finding (already shape-checked by the door)
 * @param {object} finding the finding the door is building (mutated on success)
 * @param {boolean} enabled the CTM_NOTE_TEST_PRECEDENCE read
 * @returns {string} '' on success, else the door's refusal reason (`bad_finding`)
 */
function readNoteTestFields(raw, finding, enabled) {
  if (!enabled) return '';
  if (raw.changes_test !== undefined) {
    if (typeof raw.changes_test !== 'boolean') return 'bad_finding';
    finding.changesTest = raw.changes_test;
  }
  // `test`/`basis` matter only for a test-changing finding. Anything else ignores them whole,
  // so a stray or over-long free-text field cannot discard the verdict.
  if (raw.changes_test !== true) return '';
  if (raw.test !== undefined && raw.test !== null) {
    if (typeof raw.test !== 'string') return 'bad_finding';
    finding.testRef = raw.test;
  }
  if (raw.basis !== undefined && raw.basis !== null) {
    if (typeof raw.basis !== 'string') return 'bad_finding';
    if (raw.basis.length > NOTE_TEST_BASIS_MAX) return 'bad_finding';
    finding.basis = raw.basis;
  }
  return '';
}

/**
 * PURE: the `test_change_without_basis` refusal. With `enabled` true, a finding that declares
 * `changes_test:true` must ALSO carry a non-blank `test` AND `basis` (blank after trimming counts as
 * missing). Answers the refusal reason, or ''.
 *
 * @param {Array<{changesTest?:boolean, testRef?:string, basis?:string}>} findings the parsed findings
 * @param {boolean} enabled the CTM_NOTE_TEST_PRECEDENCE read
 * @returns {string} 'test_change_without_basis' or ''
 */
function testChangeGap(findings, enabled) {
  if (!enabled) return '';
  const rows = Array.isArray(findings) ? findings : [];
  return rows.some((row) => row.changesTest === true
    && (!nonEmptyString(row.testRef) || !nonEmptyString(row.basis)))
    ? 'test_change_without_basis' : '';
}

/**
 * PURE: the correction-listing suffix a `changes_test` finding carries — the `test` it would
 * change and the `basis` behind it, copied from the neighbouring `[severity] file:line — text` form.
 * Answers '' for any other finding, or with the flag off.
 *
 * @param {{changesTest?:boolean, testRef?:string, basis?:string}} finding
 * @param {boolean} enabled the CTM_NOTE_TEST_PRECEDENCE read
 * @returns {string}
 */
function findingNoteSuffix(finding, enabled) {
  if (!enabled || !finding || finding.changesTest !== true) return '';
  return ` — changes_test \`${finding.testRef || ''}\` (basis: ${finding.basis || ''})`;
}

module.exports = {
  readNoteTestFields,
  testChangeGap,
  findingNoteSuffix,
};
