'use strict';

// the ONE read of the
// enforced-final-review flags, following the lib/program/lane-review-flag.js:29-53 pattern.
//
// The two booleans default ON in source — `registerFlag(... { kind:'bool', default:true })` read through
// lib/env-flags.js `boolFlag(name, true)`, so only an explicit '0'/'false'/'no'/'off' disables them.
// A raw `process.env.CTM_*` read is refused by ../../tools/flag-lint.js. The read is taken at CALL time
// (never memoized at module load), so a test can flip a flag per-process and a long-lived server picks
// up what the operator set before boot. An injected `env` is parsed by its OWN flags instance (the same
// parser, never a second reading of the same name).

const { boolFlag, intFlag, createEnvFlags, registerFlag } = require('../env-flags');

registerFlag('CTM_FINAL_REVIEW_POLICY', {
  kind: 'bool',
  default: true,
  desc: 'a non-trial lane whose resolved '
    + 'lead tier is `economy` gets `reviewPolicy:\'final\'` on its lane marker, so `land submit` gates '
    + 'it on an approve receipt and the final-review door is open to it. 0 restores the pre-change '
    + 'behaviour: every lane resolves to `reviewPolicy:\'none\'` and nothing is gated.',
});

registerFlag('CTM_FINAL_REVIEW_WARM', {
  kind: 'bool',
  default: true,
  desc: 'a re-review in the same lane '
    + 'resumes the lane\'s previous reviewer (generation + 1) when it is still warm, instead of starting '
    + 'a fresh worker. 0 is the kill switch: every final review starts a fresh reviewer.',
});

/** policy switch. True (the source default) = economy lanes resolve to `reviewPolicy:'final'`. */
function finalReviewPolicyEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_FINAL_REVIEW_POLICY', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_FINAL_REVIEW_POLICY', true);
}

// the review-level-by-work-type
// switch. Default ON in source, so only an explicit '0'/'false'/'no'/'off' disables it; disabled is
// today's `resolveReviewPolicy` behaviour EXACTLY (the marker and the resolved policy for every
// existing fixture are byte-for-byte what they were). Registered here — the ONE module the final-review
// family reads its flags through (tools/flag-lint.js refuses a raw `process.env.CTM_*` read).
registerFlag('CTM_REVIEW_BY_WORK_TYPE', {
  kind: 'bool',
  default: true,
  desc: 'a deepseek-led lane '
    + '(economy, or a staffing-default deepseek lead) declares `work_type` (and, for a writing type, a '
    + 'non-empty `scope_paths`), and `lib/program/lane-review-level.js` maps it to a review level (L0 '
    + 'none, L1 one final review, L2 two, L3 a strong-model lead) written to the lane marker. 0 '
    + 'restores the pre-change behaviour: no work_type is required and no reviewLevel is written.',
});

/** switch. True (the source default) = the review level is computed and written. */
function reviewByWorkTypeEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_REVIEW_BY_WORK_TYPE', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_REVIEW_BY_WORK_TYPE', true);
}

/** warm-reviewer switch. True (the source default) = a warm prior reviewer is resumed. */
function warmReviewerEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_FINAL_REVIEW_WARM', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_FINAL_REVIEW_WARM', true);
}

// (v30): the no-progress window, in ACTIVE minutes, for the T7 takeover. Registered here — the ONE
// module the final-review family reads its flags through (tools/flag-lint.js refuses a raw `process.env`
// read) — as an `int`, default 120 (lib/lane-review/constants.js#NO_PROGRESS_ACTIVE_MINUTES). `0` disables
// T7 (`noProgressVerdict`'s `fire` is `windowMin > 0 && …`), and a short value backs the live dev proof.
registerFlag('CTM_NO_PROGRESS_ACTIVE_MINUTES', {
  kind: 'int',
  default: 120,
  desc: 'The active minutes (distinct provider-call minutes of the lane lead plus its non-reviewer workers, '
    + 'outside every exclusion) a `reviewPolicy:\'final\'` lane may accumulate since its last progress event '
    + 'before the T7 no-progress takeover hands it to the TL default; 0 disables T7.',
});

// the fresh-takeover switch. Default ON in source. With it ON, a T4 (two consecutive request_changes final
// reviews) or T7 (no-progress) verdict on a `final`/`final2` lane launches a FRESH strong-model worker
// from a compact brief instead of switching the live lead's model; the lane lead keeps its own model.
// 0 is the kill switch: every T4/T7 boundary takes today's `switchLeadModel` path, byte-for-byte.
registerFlag('CTM_FRESH_TAKEOVER', {
  kind: 'bool',
  default: true,
  desc: 'a T4/T7 '
    + 'verdict on a final lane starts (or resumes) a fresh strong-model takeover worker from a compact '
    + 'brief, leaving the lane lead\'s own model unchanged. 0 restores the pre-change behaviour: the '
    + 'boundary switches the live lead\'s model exactly as before.',
});

/** takeover switch. True (the source default) = a T4/T7 verdict launches a fresh worker
 * instead of switching the lead's model.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function freshTakeover(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_FRESH_TAKEOVER', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_FRESH_TAKEOVER', true);
}

/** window. An injected `env` is parsed by its OWN flags instance (the same parser, never a second
 * reading of the same name); the process default is 120 active minutes.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {number} the window in active minutes; 0 disables T7
 */
function noProgressActiveMinutes(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return intFlag('CTM_NO_PROGRESS_ACTIVE_MINUTES', 120);
  return createEnvFlags({ env: source, warn: () => {} }).intFlag('CTM_NO_PROGRESS_ACTIVE_MINUTES', 120);
}

// the work-ledger contract switch. Default ON in source. With it ON, the implementation worker prompt and
// the fresh-takeover brief carry the four lines plus the request to end the report with exactly
// one fenced `work-ledger` block. 0 is the kill switch: those two renderers produce
// byte-identical output to the pre-change base commit. The two static delegate SKILL.md templates are
// plain text with no flag read — they always carry the lines.
registerFlag('CTM_WORK_LEDGER', {
  kind: 'bool',
  default: true,
  desc: 'the implementation '
    + 'worker prompt and the fresh-takeover brief carry the four contract lines plus the request for '
    + 'one fenced `work-ledger` JSON block. 0 restores the pre-change output byte-for-byte.',
});

/** ledger switch. True (the source default) = the worker prompt and fresh-takeover brief carry the
 * contract lines and the ledger request.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function workLedgerEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_WORK_LEDGER', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_WORK_LEDGER', true);
}

// the related-sites switch. Default ON in source, so only an explicit '0'/'false'/'no'/'off' disables it.
// With it OFF: the probe mount omits `--related-sites` (the shim lists no `related_sites` tool), the
// door route answers `related_sites_disabled`, line (f) is absent, no completeness block is written and
// no RS ids are required — the pre-change prompt and payloads, byte for byte. Registered here —
// the ONE module the final-review family reads its flags through (tools/flag-lint.js refuses a raw
// `process.env.CTM_*` read).
registerFlag('CTM_RELATED_SITES', {
  kind: 'bool',
  default: true,
  desc: 'related_sites tool, contract line (f), the ledger related[] array, '
    + 'the terminal completeness block and the RS reviewer rows. 0 restores the pre-change prompt and payloads byte-for-byte.',
});

/** related-sites switch. True (the source default) = the probe door and shim serve `related_sites`
 * and the downstream completeness/RS machinery is active.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function relatedSitesEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_RELATED_SITES', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_RELATED_SITES', true);
}

// the doubt-ledger switch. Default ON in source. With it ON, the final-review door collects every ledger of
// the lane (the lead's report via the request's optional `ledger_path`, plus each implementation
// worker's report) into a `<head12>[.s2].ledger.md` side file, names it in the brief, frames the
// reviewer as a defect-finder and requires one `doubts[]` row per side-file id. 0 is the kill
// switch: no ledger side file, `requiredDoubtIds=[]`, and the final brief and the warm re-review
// continuation render byte-identically to the pre-change base commit.
registerFlag('CTM_REVIEW_DOUBT_LEDGER', {
  kind: 'bool',
  default: true,
  desc: 'the final-review '
    + 'door writes the lane\'s work ledgers to a `<head12>[.s2].ledger.md` side file, the brief frames '
    + 'the reviewer as a defect-finder and requires a `doubts[]` row per side-file id. 0 restores the '
    + 'pre-change brief bytes and `requiredDoubtIds=[]`.',
});

/** doubt-ledger switch. True (the source default) = the ledger side file is written and the
 * verdict must row every required doubt id.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function reviewDoubtLedgerEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_REVIEW_DOUBT_LEDGER', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_REVIEW_DOUBT_LEDGER', true);
}

// the test-over-note precedence switch. Default ON in source. With it ON, a verdict finding may declare
// `changes_test` and must then carry `test` and `basis` (a missing/blank pair is refused
// `test_change_without_basis`), and every correction text, takeover brief and the fresh-takeover
// JOB_RULES carries the precedence + class lines. 0 is the kill switch: the parser ignores
// the three finding fields and those texts render byte-identically to the pre-change output.
registerFlag('CTM_NOTE_TEST_PRECEDENCE', {
  kind: 'bool',
  default: true,
  desc: 'a verdict '
    + 'finding may declare `changes_test` and must then carry `test` (<file>::<test name>) and `basis` '
    + '(<=200 chars); otherwise the verdict is refused `test_change_without_basis`. The correction, '
    + 'takeover and fresh-takeover texts carry the test-over-note precedence and class lines. 0 restores '
    + 'the pre-change parser and text bytes.',
});

/** test-over-note switch. True (the source default) = the parser reads the three finding fields
 * and the fixer/reviewer texts carry the precedence and class lines.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function noteTestPrecedenceEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_NOTE_TEST_PRECEDENCE', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_NOTE_TEST_PRECEDENCE', true);
}

// the CTM-run importer receipt. Default ON in source. With it ON, requesting a final review starts the
// repo's own importer-test run for merge-base..HEAD concurrently with the reviewer, re-runs every red at
// merge-base, and at settle turns each test red at head and green at merge-base into a CTM-authored
// `blocking` finding (source `ctm_test_receipt`, id `T<round>-<k>`) — which settles `request_changes` even
// when the reviewer approved. This is the ONE deliberate control-flow change. 0 is the
// kill switch: no receipt is started, no `.tests.md` side file is written, and the settle is exactly
// today's.
registerFlag('CTM_FINAL_REVIEW_TEST_RECEIPT', {
  kind: 'bool',
  default: true,
  desc: 'CTM runs the '
    + 'planner\'s importer tests for merge-base..HEAD concurrently with the reviewer, re-runs every red at '
    + 'merge-base, and records the result in a `<head12>[.s2].tests.md` side file. A test red at head and '
    + 'green at merge-base becomes a CTM-authored blocking finding and settles `request_changes`. 0 '
    + 'restores the pre-change settle: no receipt, no side file, the reviewer\'s verdict alone.',
});

/** receipt switch. True (the source default) = the importer receipt runs and can force
 * `request_changes`.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function finalReviewTestReceiptEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_FINAL_REVIEW_TEST_RECEIPT', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_FINAL_REVIEW_TEST_RECEIPT', true);
}

// the receipt-backed evidence check. Default ON in source. With it ON, a `test_run`/`probe_run` finding (or
// `doubts[]` row) counts as CHECKED only when every receipt id it cites passes the six lookups
// (lane, rev, outcome, attribution); any failure DOWNGRADES the row to `reasoning` with one recorded
// reason and never refuses. 0 is the kill switch: every `test_run`/`probe_run` is checked by the
// companion REGEX rules instead (`TEST_EVIDENCE_RE`+result, command+observed output), byte-for-byte
// the companion's behaviour. `code_read` and `reasoning` are checked the same way in both modes.
registerFlag('CTM_PROBE_RECEIPT_EVIDENCE', {
  kind: 'bool',
  default: true,
  desc: 'a `test_run`/`probe_run` finding or '
    + '`doubts[]` row is checked against the probe_receipts store (lane, rev, outcome, requester role) and '
    + 'downgraded to `reasoning` with a recorded reason when a cited receipt is missing, foreign, stale, '
    + 'outcome-mismatched or author-only. 0 restores the companion regex checks for those two kinds.',
});

/** receipt switch. True (the source default) = `test_run`/`probe_run` evidence is receipt-checked.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function probeReceiptEvidenceEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_PROBE_RECEIPT_EVIDENCE', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_PROBE_RECEIPT_EVIDENCE', true);
}

// the UNCHECKED-DECISIVE refusal. Default ON
// in source. With it ON, a verdict whose decisive reviewer belief (a blocking behaviour finding, or a
// dismissal `doubts[]` row) has `evidence_kind_effective === reasoning` and carries no `unsettleable`
// is refused `unchecked_decisive` through the EXISTING refusal path — but only when the probe door was
// available to that reviewer and the round's budget was not exhausted. The ONE
// deliberate control-flow change. 0 is the kill switch: nothing is refused, while every row keeps its
// CTM label (`door_unavailable` / `budget_exhausted`) and its downgrade reason.
registerFlag('CTM_UNCHECKED_DECISIVE_REFUSAL', {
  kind: 'bool',
  default: true,
  desc: 'a decisive reviewer belief whose '
    + 'final evidence kind is `reasoning` and which carries no `unsettleable` refuses the verdict '
    + '`unchecked_decisive` when the probe door was available and the round budget was not exhausted. 0 '
    + 'refuses nothing; rows stay labelled `unchecked: <reason>`.',
});

/** refusal switch. True (the source default) = an unchecked decisive belief is refused.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function uncheckedDecisiveRefusalEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_UNCHECKED_DECISIVE_REFUSAL', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_UNCHECKED_DECISIVE_REFUSAL', true);
}

// the tested-means-receipted
// switch. Default ON in source. With it ON, `packages/shared/work-ledger.js#doubtsRequiringCheck` ALSO requires a
// `tested` doubt whose evidence cites no valid receipt id, and a `handled` doubt that names a test but
// cites no receipt id (closing); the worker prompt and fresh-takeover JOB_RULES append the
// new line after the existing lines. 0 is the kill switch: `doubtsRequiringCheck` behaves exactly as before
// and those two renderers emit the lines only (byte-identical to base).
registerFlag('CTM_TESTED_NEEDS_RECEIPT', {
  kind: 'bool',
  default: true,
  desc: 'a `tested` doubt whose evidence '
    + 'cites no valid receipt id, and a `handled` doubt that names a test but cites no receipt id, are '
    + 'added to the reviewer\'s required ids; the worker prompt and JOB_RULES carry the line (e). '
    + '0 restores `doubtsRequiringCheck` and the two renderers to their pre-change output.',
});

/** receipt switch. True (the source default) = a `tested` doubt must cite a receipt and the
 * line (e) is appended to the worker prompt and JOB_RULES.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function testedNeedsReceiptEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_TESTED_NEEDS_RECEIPT', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_TESTED_NEEDS_RECEIPT', true);
}

// the REVIEWER-DOUBTS switch.
// Default ON in source. With it ON, an approve whose `doubts[]` row DISMISSES a doubt on `reasoning`
// evidence opens one R doubt per row (extending companion from findings to `doubts[]` rows);
// the count is written to `lane_final_reviews.doubts_open` and its ids to `reviewer_doubt_ids`. 0 is the
// kill switch: the settle is exactly today's and `doubts_open` is written as 0.
registerFlag('CTM_REVIEWER_DOUBTS', {
  kind: 'bool',
  default: true,
  desc: 'an approve whose '
    + '`doubts[]` row dismisses a doubt (`handled_ok`/`not_a_gap`) on `reasoning` evidence opens one R '
    + 'doubt per such row, recorded as `doubts_open` + `reviewer_doubt_ids` on the covering approve row. '
    + '0 restores the pre-change settle: no R source and `doubts_open` written as 0.',
});

/** reviewer-doubt switch. True (the source default) = an approve's reasoning-kind dismissals open
 * R doubts.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function reviewerDoubtsEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_REVIEWER_DOUBTS', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_REVIEWER_DOUBTS', true);
}

// (companion): the
// REVIEWER-DOUBT GATE switch. Default ON in source. With it ON, the landing gate refuses a tip whose
// covering approve row has open reviewer doubts (`doubts_open` − closures > 0) with the typed refusal
// `final_review_doubts_open`. 0 is the kill switch for the landing refusal ALONE: the gate ignores
// `doubts_open` and admits as today, while the settle still records the count.
registerFlag('CTM_REVIEWER_DOUBT_GATE', {
  kind: 'bool',
  default: true,
  desc: '`land submit` '
    + 'refuses a tip whose covering approve row has open reviewer doubts (doubts_open minus closures) '
    + 'with `final_review_doubts_open`. 0 is the kill switch for the landing refusal alone — the gate '
    + 'ignores doubts_open and admits as today.',
});

/** reviewer-doubt-gate switch. True (the source default) = the landing gate refuses open doubts.
 * @param {object} [env] the environment to read (defaults to `process.env`)
 * @returns {boolean}
 */
function reviewerDoubtGateEnabled(env) {
  const source = env && typeof env === 'object' ? env : process.env;
  if (source === process.env) return boolFlag('CTM_REVIEWER_DOUBT_GATE', true);
  return createEnvFlags({ env: source, warn: () => {} }).boolFlag('CTM_REVIEWER_DOUBT_GATE', true);
}

module.exports = { finalReviewPolicyEnabled, warmReviewerEnabled, noProgressActiveMinutes, reviewByWorkTypeEnabled, freshTakeover, workLedgerEnabled, relatedSitesEnabled, reviewDoubtLedgerEnabled, noteTestPrecedenceEnabled, finalReviewTestReceiptEnabled, probeReceiptEvidenceEnabled, uncheckedDecisiveRefusalEnabled, testedNeedsReceiptEnabled, reviewerDoubtsEnabled, reviewerDoubtGateEnabled };
