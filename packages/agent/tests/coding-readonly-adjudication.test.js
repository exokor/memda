'use strict';

// Read-only turns gain real adjudication capability (reads count, not just
// owned file changes), a resolved coverage gap becomes its own successful
// 'partial_answer' outcome instead of forcing a redrive, and `verified`
// becomes a tri-state fed from the completion_audit gate/ledger instead of
// the legacy shell-command regex.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { EvidenceLedger, auditCompletion, extractRequirements } = require('../coding/completion-audit');
const { finalizeRun } = require('../coding/finalization-service');
const { deriveRunOutcome } = require('../coding-orchestrator');
const { deriveCodingOutcome, deriveVerifiedState } = require('../coding/coding-run-controller');
const { classifyMemdaTurnOutcome } = require('@memda/ctm/lib/memda-turn-terminal');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'ask-completion-red-sample.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

const noVerificationConfigured = async () => ({
  configured: false,
  pass: true,
  detail: 'not verified — read-only turn has no owned files',
  hooks: [],
});

// Replays LIST_B's ground truth from the fixture into a real EvidenceLedger
// (recordInventory/recordRead), optionally including the never-read tab so a
// single test can build both the "gap" and "fully covered" ledgers.
function buildSheetBLedger({ includeTabB2 = false } = {}) {
  const ledger = new EvidenceLedger();
  const sheetB = fixture.inventories.find((inv) => inv.source === 'LIST_B');
  const items = sheetB.items.map((raw) => String(raw).match(/^\S+/)[0]);
  ledger.recordInventory('LIST_B', items);
  const readSet = fixture.readSet.LIST_B;
  for (const item of readSet.readFull) ledger.recordRead('run_shell', `LIST_B:${item}`);
  if (includeTabB2) ledger.recordRead('run_shell', 'LIST_B:TAB_B2');
  return ledger;
}

function readEvidenceCountOf(ledger) {
  return ledger.entries.filter((e) => e.kind === 'read' || e.kind === 'inventory').length;
}

// A prompt whose ONLY extractable requirement is a coverage-kind one — so
// any adjudicated gap is a PURE coverage gap, isolating the new coverage-gap door
// from the pre-existing "genuine not_done" blocking path (which the
// fixture-shaped test in ask-completion-red-fixture.test.js already
// covers, since that prompt also yields two plain sentence requirements).
// No underscore in the noun phrase — QUANTIFIER_WORD_RE's character class
// doesn't include `_`, so a literal "LIST_B"-style token would silently
// fail to extract as coverage. coverageVerdict aggregates every ledger
// inventory regardless of which source the requirement text names (the
// documented simplification), so the prompt need not name LIST_B at all —
// the ledger built below is what supplies the LIST_B ground truth.
const COVERAGE_ONLY_PROMPT = 'Read all tabs in this workbook.';

// The `log` models the read tool calls this scenario implies. It is not
// decoration: read evidence only enters the EvidenceLedger via recordRead
// (coding-orchestrator.js:3648) inside recordCompletionEvidence, which is
// driven by real tool calls — so a turn with read coverage and an EMPTY log
// is unreachable in production. An empty log here also collides with the
// zero-work-replay guard (coding-run-controller.js: a 0-tool-call turn whose
// answer asserts completed work is 'answered_from_context'), which would
// otherwise intercept these fixtures and force verifiedState 'unverified'.
// Callers wanting a genuinely tool-free turn pass toolCalls: [].
function buildResult({ gate, changedFiles = [], toolCalls } = {}) {
  const calls = toolCalls === undefined
    ? [{ name: 'run_shell', input: { command: 'gws sheets values get --range TAB_B1' } }]
    : toolCalls;
  return {
    success: true,
    exitCode: 0,
    output: 'Analysis complete.',
    finalAnswerDelivered: true,
    changedFiles,
    finalization: { gates: [gate] },
    externalActionLedger: { actions: [] },
    outcome: deriveRunOutcome({ streamStatus: 'idle', completionAuditGate: gate }),
    log: calls.length ? [{ toolCalls: calls, toolResults: calls.map(() => ({ ok: true })) }] : [],
  };
}

// ──────────────────── A resolved coverage gap ───────────────────

test('a resolved coverage gap (TAB_B2 missing) adjudicates as partial_answer, success:true, never a blocker', async () => {
  const requirements = extractRequirements(COVERAGE_ONLY_PROMPT);
  const coverageReqs = requirements.filter((req) => req.kind === 'coverage');
  assert.equal(coverageReqs.length, 1, 'sanity: this prompt must yield exactly one coverage requirement');

  const ledger = buildSheetBLedger({ includeTabB2: false });
  const readEvidenceCount = readEvidenceCountOf(ledger);
  assert.ok(readEvidenceCount > 0, 'sanity: the ledger must carry read/inventory evidence');

  const auditResult = auditCompletion(requirements, ledger, { finalAnswer: 'placeholder' });
  assert.equal(auditResult.ok, false, 'sanity: TAB_B2 missing must leave the audit unproven');

  const finalization = await finalizeRun({
    changedFiles: [],
    agentOwnedFiles: [],
    request: COVERAGE_ONLY_PROMPT,
    config: { require_changes: false },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
    auditResult,
    ownsTrackedSourceChanges: false,
    readEvidenceCount,
  });

  // success:true — a resolved coverage gap is NOT a finalization blocker.
  assert.equal(finalization.success, true, 'a coverage gap must not fail finalization or trigger a redrive');
  const gate = finalization.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate, 'completion_audit gate must be present');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, undefined, 'a resolved coverage gap is adjudicated, not amnestied');
  assert.ok(gate.coverage, 'gate must carry a coverage summary');
  assert.ok(
    gate.coverage.missing.includes('TAB_B2'),
    `gate.coverage.missing must name TAB_B2, got ${JSON.stringify(gate.coverage.missing)}`
  );

  const result = buildResult({ gate });
  assert.equal(result.outcome, 'partial_answer', 'runOutcome must be partial_answer, not verified/delivered_unverified');

  const codingOutcome = deriveCodingOutcome(result, { prompt: COVERAGE_ONLY_PROMPT });
  assert.equal(codingOutcome.status, 'partial_answer', 'coding_summary.status must carry the coverage-gap family');
  assert.equal(codingOutcome.success, true);
  assert.equal(codingOutcome.reason, 'coverage_gap');
  assert.ok(codingOutcome.coverage.missing.includes('TAB_B2'));
});

// ──────────────────────── Every item read ───────────────────────

test('every item read ⇒ verifiedState verified (and wire verified:true) for a read-only turn', async () => {
  const requirements = extractRequirements(COVERAGE_ONLY_PROMPT);
  const ledger = buildSheetBLedger({ includeTabB2: true }); // fully covered
  const readEvidenceCount = readEvidenceCountOf(ledger);

  const auditResult = auditCompletion(requirements, ledger, { finalAnswer: 'placeholder' });
  assert.equal(auditResult.ok, true, 'sanity: fully covered ⇒ a clean audit');

  const finalization = await finalizeRun({
    changedFiles: [],
    agentOwnedFiles: [],
    request: COVERAGE_ONLY_PROMPT,
    config: { require_changes: false },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
    auditResult,
    // Read-only turn: no owned changes. Before the change this was STRUCTURALLY
    // impossible to mark verified — the gate forced blanket notApplicable
    // amnesty regardless of what the audit found. The read-evidence
    // conjunct is what makes 'verified' reachable here.
    ownsTrackedSourceChanges: false,
    readEvidenceCount,
  });

  const gate = finalization.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, undefined);
  assert.deepEqual(gate.coverage.missing, []);

  const result = buildResult({ gate });
  assert.equal(result.outcome, 'verified', 'a fully-covered read-only turn must reach verified, not delivered_unverified');

  const codingOutcome = deriveCodingOutcome(result, { prompt: COVERAGE_ONLY_PROMPT });
  assert.equal(codingOutcome.verifiedState, 'verified');
  assert.equal(codingOutcome.verified, true, 'wire back-compat: boolean verified must stay === (verifiedState === "verified")');

  // deriveVerifiedState is exported and must agree in isolation too.
  assert.equal(deriveVerifiedState(gate, false), 'verified');
});

// ───────────────── partial_answer classification ────────────────

test('classifyMemdaTurnOutcome treats a partial_answer coding_summary as the completed/success family', () => {
  const outcome = classifyMemdaTurnOutcome({
    path: 'success',
    completionStatus: 'partial_answer',
    completionReason: 'coverage_gap',
  });
  // Message text is a later step's job — only the family/status matters here.
  assert.notEqual(outcome.status, 'failed', 'a coverage gap must never be classified as a failure');
  assert.equal(outcome.status, 'completed', 'partial_answer must land in the completed/success family');
});

// ─── Unknown-coverage-only replay ─────────────────────────────────────────

test('unknown-coverage-only replay ⇒ NOT partial_answer, NOT a failure ⇒ delivered_unverified (onlyCannotVerify door preserved)', async () => {
  const requirements = extractRequirements(COVERAGE_ONLY_PROMPT);
  assert.equal(requirements.filter((req) => req.kind === 'coverage').length, 1);

  // No inventory recorded at all ⇒ coverageVerdict.unknown === true ⇒
  // cannot_verify, not not_done. A read IS recorded (of something
  // unrelated) so this exercises the onlyCannotVerify door specifically —
  // not the noAdjudicationCapability door, which the update note
  // requires to still ride onlyCannotVerify (never met, never a false
  // failure).
  const ledger = new EvidenceLedger();
  ledger.recordRead('run_shell', 'UNRELATED:ITEM');
  const readEvidenceCount = readEvidenceCountOf(ledger);
  assert.ok(readEvidenceCount > 0);

  const auditResult = auditCompletion(requirements, ledger, { finalAnswer: 'placeholder' });
  assert.equal(auditResult.ok, false);
  const coverageEntry = auditResult.unproven.find((item) => item.requirement.kind === 'coverage');
  assert.equal(coverageEntry.verdict, 'cannot_verify', 'sanity: unresolved inventory must be cannot_verify, never not_done');

  const finalization = await finalizeRun({
    changedFiles: [],
    agentOwnedFiles: [],
    request: COVERAGE_ONLY_PROMPT,
    config: { require_changes: false },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
    auditResult,
    ownsTrackedSourceChanges: false,
    readEvidenceCount,
  });

  assert.equal(finalization.success, true, 'an unknown coverage verdict must never fail finalization');
  const gate = finalization.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true, 'unknown coverage must still ride the onlyCannotVerify/notApplicable door, unchanged by the read-evidence change');
  assert.equal(gate.detail, 'attempted, not verifiable here');

  const result = buildResult({ gate });
  assert.equal(result.outcome, 'delivered_unverified');
  assert.notEqual(result.outcome, 'partial_answer');
  assert.equal(result.success, true);
});

// ─── Flag off: MEMDA_ASK_COVERAGE='0' reproduces legacy behavior exactly ──

test('flag off (MEMDA_ASK_COVERAGE=0): no coverage requirements, no partial_answer, legacy notApplicable amnesty and legacy verified', async (t) => {
  const original = process.env.MEMDA_ASK_COVERAGE;
  process.env.MEMDA_ASK_COVERAGE = '0';
  t.after(() => {
    if (original === undefined) delete process.env.MEMDA_ASK_COVERAGE;
    else process.env.MEMDA_ASK_COVERAGE = original;
  });

  const requirements = extractRequirements(COVERAGE_ONLY_PROMPT);
  for (const req of requirements) {
    assert.ok(!('kind' in req), 'flag off: no requirement may carry the additive kind field');
  }

  // Legacy shape: no reads/inventory are ever harvested by the orchestrator
  // when the coverage flag is off (recordCompletionEvidence gates on it), so
  // a legacy read-only turn always threads readEvidenceCount:0.
  const auditResult = auditCompletion(requirements, new EvidenceLedger(), { finalAnswer: 'placeholder' });

  const finalization = await finalizeRun({
    changedFiles: [],
    agentOwnedFiles: [],
    request: COVERAGE_ONLY_PROMPT,
    config: { require_changes: false },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
    auditResult,
    ownsTrackedSourceChanges: false,
    readEvidenceCount: 0,
  });

  const gate = finalization.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true, 'legacy read-only amnesty must be byte-identical with the flag off');
  assert.equal(gate.coverage, undefined, 'no coverage field when no coverage-kind requirement ever existed');

  const result = buildResult({ gate });
  assert.equal(result.outcome, 'delivered_unverified');
  assert.notEqual(result.outcome, 'partial_answer', 'flag off: partial_answer must never be reachable');

  const codingOutcome = deriveCodingOutcome(result, { prompt: COVERAGE_ONLY_PROMPT });
  assert.notEqual(codingOutcome.status, 'partial_answer');
  // Wire shape unchanged: verified stays a plain boolean, sourced from the
  // legacy regex when the gate is notApplicable via the pre-existing (a)/(b)
  // doors — deriveVerifiedState degrades to 'not_applicable' here (no
  // coverage feature to attempt anything with), never 'verified' or a false
  // 'unverified'.
  assert.equal(typeof codingOutcome.verified, 'boolean');
  assert.equal(codingOutcome.verifiedState, 'not_applicable');
  assert.equal(codingOutcome.verified, false);
});
