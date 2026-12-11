'use strict';

// The SHARED CONSTANTS of the enforced
// final-review policy, in one module so every later file imports one definition rather than
// re-spelling a literal. Nothing here reads the environment: the two flags live in
// ./final-review-flag.js, the decision functions in the (later) ./final-review.js — this file is the
// numbers and the closed vocabularies only.

// The closed set of review policies a lane marker may carry.
const REVIEW_POLICIES = Object.freeze(['none', 'checkpoint', 'final', 'final2']);
// Review-level plan: the policies
// that use the final-review door. 'final2' is level L2: two fresh, blind final reviews per head, one in
// each reviewer slot; the lane lands only when BOTH slots approve the tip (or a patch-id-equal head).
const FINAL_POLICIES = Object.freeze(['final', 'final2']);
const REVIEWER_SLOTS = Object.freeze([1, 2]);
/** True for a policy that goes through the final-review door ('final' or 'final2'). */
function isFinalPolicy(policy) {
  return FINAL_POLICIES.includes(String(policy || ''));
}
/** The reviewer slots a policy needs approved: [1] for 'final', [1, 2] for 'final2', [] otherwise. */
function slotsFor(policy) {
  if (String(policy || '') === 'final2') return REVIEWER_SLOTS;
  return String(policy || '') === 'final' ? Object.freeze([1]) : Object.freeze([]);
}
/** Receipt file name for a head and slot: slot 1 keeps today's `<head>.json`; slot 2 is `<head>.s2.json`. */
function finalReceiptName(head, slot = 1) {
  return Number(slot) === 2 ? `${head}.s2.json` : `${head}.json`;
}
// A prior reviewer is resumed only within this window of its newest provider call; equal to
// lib/stop-compact.js's MAX_IDLE_MS (the repo's existing 1h-cache margin). The contract test pins
// the equality.
const REVIEWER_WARM_MS = 3000000;
// The carried-context ceiling above which a warm reviewer is retired in favour of a fresh one.
const REVIEWER_CONTEXT_MAX = 200000;
// Consecutive settled `request_changes` final reviews after which the lane's lead switches; equal
// to escalation.js's T4 streak. The contract test pins the equality.
const ESCALATE_CONSECUTIVE_RC = 2;
// The ACTIVE minutes a `reviewPolicy:'final'` lane may accumulate since its last progress
// event before the no-progress takeover (T7) hands it to the TL default. Counted one per distinct
// `usage_calls` minute of the lead + its non-reviewer workers, with any call inside an excluded interval
// dropped. No clean lane reached it in the observed sample.
const NO_PROGRESS_ACTIVE_MINUTES = 120;
// The trigger id T7 carries. T6 is RETIRED, never reused: historical `escalated_trigger:'T6'`
// rows keep their meaning.
const NO_PROGRESS_TRIGGER = 'T7';
// = checkpoint.js DIFF_MAX_BYTES: the biggest diff a final review will accept.
const FINAL_DIFF_MAX_BYTES = 400000;
// The
// fresh-takeover vocabulary. A T4/T7 boundary on a final lane launches a fresh strong-model worker
// (never switching the live lead's model) and appends ONE `program_events` row of kind `lane.stage`
// whose payload carries FRESH_TAKEOVER_REASON; `activeTakeover` reads the newest such row and the
// per-lane budget is FRESH_TAKEOVER_MAX_WORKERS launches. FRESH_TAKEOVER_EXHAUSTED_REASON is the
// payload of the single event recorded when a resume is refused and no launch is left to make.
const FRESH_TAKEOVER_MAX_WORKERS = 2;
const FRESH_TAKEOVER_REASON = 'fresh_takeover';
const FRESH_TAKEOVER_EXHAUSTED_REASON = 'fresh_takeover_exhausted';
// The final-review receipt directory and its `kind`.
const FINAL_RECEIPT_DIR = 'ctm-final-review';
const FINAL_RECEIPT_KIND = 'ctm-final-review-receipt';
// The closed set of per-round finding statuses.
const FINDING_STATUSES = Object.freeze(['new', 'persisting', 'fixed', 'introduced_by_fix']);
// Finding `text` is capped at this many characters by the store (lane_review_findings.text).
const FINDINGS_TEXT_MAX = 300;
// A full 40-hex commit id — the shape the door's HEAD / merge-base validation and the warm
// delta side file both accept. ONE definition, shared by ./final-review.js and ./warm-review.js.
const HEAD_RE = /^[0-9a-f]{40}$/;
// The closed vocabulary of a
// reviewer `doubts[]` row's `check` — and the CHECK the `lane_review_doubt_checks` table carries
// (lib/migrations/v90-lane-review-ledger.js). One definition, imported by the verdict parser.
const DOUBT_CHECKS = Object.freeze(['handled_ok', 'real_gap', 'not_a_gap']);
// The reviewer side file is read back whole; a report over this many bytes is refused as
// `too_large` rather than read into memory (the side file is a report, never the diff).
const LEDGER_MAX_BYTES = 256 * 1024;
// The cap on
// the `basis` a test-changing finding carries. Over the cap is `bad_finding`; it is NEVER truncated.
// The cap bites ONLY on a finding whose `changes_test` is true — on any
// other finding `basis` is unused, so an over-long value is ignored, never fatal (note-test.js).
const NOTE_TEST_BASIS_MAX = 200;
// The two FIXER-facing sentences every correction text and takeover brief
// gains when CTM_NOTE_TEST_PRECEDENCE is on. ONE literal, shared by reference by final-review.js
// (correctionText, renderTakeoverHandoff) and lib/handoff/fresh-brief.js (JOB_RULES), so the bytes
// cannot drift between the sites. (i) precedence + the `conflicts[]` row; (ii) the class.
const NOTE_TEST_PRECEDENCE_LINES = Object.freeze([
  'An existing test outranks a finding that contradicts it unless the finding carries a `basis`: keep the test and record a `conflicts[]` row in your work ledger with the finding id, the test, `kept_test`, and why.',
  'Fix the class this finding describes; its examples are a sample.',
]);
// The REVIEWER-facing sentence. The final brief's "Raised doubts" section and
// the warm re-review continuation tell the reviewer to rule on each conflict the ledger lists — and that a
// basis-less finding whose test was kept is not, by itself, a defect.
const REVIEW_CONFLICT_RULE_LINE = 'Rule on each conflict the ledger lists: a conflict whose finding carries no basis and whose test was kept is not a defect by itself. Set `changes_test` on a finding whose fix would change an existing test\'s expectation.';

// The EVIDENCE vocabulary. A finding
// and a `doubts[]` row carry the SAME four kinds; a missing `evidence_kind` parses as `reasoning`
// (conservative — the "backward compatible" rule). Nothing here reads the environment.
const EVIDENCE_KINDS = Object.freeze(['test_run', 'probe_run', 'code_read', 'reasoning']);
// A model `unsettleable` label — "unsettleable is a label, not a verdict". CTM itself sets
// `CTM_UNSETTLEABLE` (the door was down or the budget was spent), never a model, so the two sets are
// disjoint and only the first may be parsed from a verdict block.
const UNSETTLEABLE_REASONS = Object.freeze(['oracle_not_in_inputs', 'needs_network', 'nondeterministic', 'no_runtime']);
const CTM_UNSETTLEABLE = Object.freeze(['door_unavailable', 'budget_exhausted']);
// The receipt ids a checked `test_run`/`probe_run` cites — `PR-<12hex>` from the probe door and
// `T<round>-<k>` from the CTM importer receipt. GLOBAL: callers use matchAll, never .test().
const RECEIPT_ID_RE = /\b(PR-[0-9a-f]{12}|T\d+-\d+)\b/g;
// `tried` is space-separated receipt ids, ≤ 200 chars (a cap, never a silent truncation).
const TRIED_MAX = 200;
// `evidence` is capped at this many characters; over the cap the verdict is `bad_finding`,
// NEVER truncated. Equal to FINDINGS_TEXT_MAX — the same 300 the finding `text` uses (imported, not copied).
const EVIDENCE_MAX = FINDINGS_TEXT_MAX;
// The six reasons a receipt-lookup failure records (flag ON). The row is DOWNGRADED to
// `reasoning` with one of these; a downgrade never refuses by itself (the refusal is decided elsewhere).
const RECEIPT_DOWNGRADE_REASONS = Object.freeze([
  'no_receipt', 'receipt_unknown', 'receipt_other_lane',
  'receipt_stale_rev', 'receipt_outcome_mismatch', 'receipt_author_only',
]);
// The six reasons the flag-OFF regex path records (the companion's `evidence_downgraded`).
const REGEX_DOWNGRADE_REASONS = Object.freeze([
  'no_test_command', 'no_result', 'no_command', 'no_output', 'no_location', 'location_not_found',
]);

// The
// OPEN-QUESTION vocabulary — the companion's `open_questions[]` rows, which record a base-and-head
// finding as (`kind:'preexisting'`). One definition, shared by the parser and the
// settle's base-before-blame demotion.
const OPEN_QUESTION_KINDS = Object.freeze(['preexisting', 'scope', 'spec_conflict', 'unverifiable']);
const OPEN_QUESTIONS_MAX = 20;

// CTM's OWN two labels, named once here and read by
// ./finding-evidence.js#ctmDoorLabel — the leaf never re-spells a member of `CTM_UNSETTLEABLE`, so the
// set and the two labels cannot drift apart.
const DOOR_UNAVAILABLE = CTM_UNSETTLEABLE[0];
const BUDGET_EXHAUSTED = CTM_UNSETTLEABLE[1];
// The two correction-text headings. The
// reviewer-side public contract line, pinned by the docs' prose; ./final-review.js renders under them
// and ./finding-evidence.js decides which row belongs where (`./isUncheckedRow`).
const DOUBTS_TO_TEST_HEADING = 'Doubts to test (the reviewer could not verify these):';
const OPEN_QUESTIONS_HEADING = 'Open questions (answer each in your ledger):';

module.exports = {
  REVIEW_POLICIES,
  FINAL_POLICIES,
  REVIEWER_SLOTS,
  isFinalPolicy,
  slotsFor,
  finalReceiptName,
  REVIEWER_WARM_MS,
  REVIEWER_CONTEXT_MAX,
  ESCALATE_CONSECUTIVE_RC,
  NO_PROGRESS_ACTIVE_MINUTES,
  NO_PROGRESS_TRIGGER,
  FINAL_DIFF_MAX_BYTES,
  FRESH_TAKEOVER_MAX_WORKERS,
  FRESH_TAKEOVER_REASON,
  FRESH_TAKEOVER_EXHAUSTED_REASON,
  FINAL_RECEIPT_DIR,
  FINAL_RECEIPT_KIND,
  FINDING_STATUSES,
  FINDINGS_TEXT_MAX,
  HEAD_RE,
  DOUBT_CHECKS,
  LEDGER_MAX_BYTES,
  NOTE_TEST_BASIS_MAX,
  NOTE_TEST_PRECEDENCE_LINES,
  REVIEW_CONFLICT_RULE_LINE,
  EVIDENCE_KINDS,
  UNSETTLEABLE_REASONS,
  CTM_UNSETTLEABLE,
  RECEIPT_ID_RE,
  TRIED_MAX,
  EVIDENCE_MAX,
  RECEIPT_DOWNGRADE_REASONS,
  REGEX_DOWNGRADE_REASONS,
  OPEN_QUESTION_KINDS,
  OPEN_QUESTIONS_MAX,
  DOOR_UNAVAILABLE,
  BUDGET_EXHAUSTED,
  DOUBTS_TO_TEST_HEADING,
  OPEN_QUESTIONS_HEADING,
};
