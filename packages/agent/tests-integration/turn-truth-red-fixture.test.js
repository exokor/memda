'use strict';

// Red fixture harness: the turn-truth ledger grounding scenarios.
//
// Sibling to tests/ask-completion-red-fixture.test.js (that file's scenarios
// are untouched here; this file is the "three unfixed
// scenarios" extension: zero-work replay's terminal-
// message lie, compaction-laundering provenance, and the redrive-
// cost matrix). Kept as a SIBLING FILE rather than appended to the existing
// one because (a) two of these three scenarios reach into a different repo
// (packages/ctm/lib/memda-ctm-history.js, coding/compaction-service.js)
// than the completion-audit/finalization seam, and (b) the redrive-matrix
// scenario drives the real orchestrator loop end-to-end (multi-second real
// runs) — worth isolating so a slow file is easy to skip/target on its own.
//
// Every assertion below is EXPECTED-BROKEN today and labeled GREEN or RED by
// the fix that flips it, exactly like ask-completion-red-fixture.test.js.
// Do NOT "fix" a red assertion here without understanding why it started
// failing — that is the signal the underlying behavior already changed.
//
// ─── Baseline ────────────────────────────────────────────────────────
// The hermetic-set baseline: run the same grep-set of files that read
// the completion-audit helpers —
//   tests/run-hermetic.js $(grep -l
//   'completionAudit\|auditCompletion\|extractRequirements\|contentTokens\|entriesForRequirement\|stoppedEarly'
//   tests/*.js | tr '\n' ' ')
// The grep matches 15 files (this file's own name widens the set), not the 8
// files the outdated figure named:
//   ask-completion-red-fixture.test.js, coding-completion-audit-observability.test.js,
//   coding-ask-coverage.test.js, coding-finalization-integration.test.js,
//   coding-completion-audit.test.js, coding-finalization-service.test.js,
//   coding-output-cap.test.js, coding-final-answer-truth.test.js,
//   coding-orchestrator.test.js, coding-readonly-adjudication.test.js,
//   coding-stop-reason-coverage.test.js, coding-transient-retry.test.js,
//   coding-turn-engine-error.test.js, coding-step-retry-resilience.test.js,
//   turn-truth-red-fixture.test.js (this file)
// Result: ALL PASS — 249 tests, 249 pass, 0 fail. This is the baseline
// SET (empty). The post-change hermetic-set failure SET must
// equal this baseline minus the three named fixes, i.e. it must still be
// empty (no new failures introduced, no pre-existing failures masked).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildMemdaSuccessTerminalData, COMPLETED_MESSAGE_BY_OUTCOME } = require('@memda/ctm/lib/memda-turn-terminal');
const { buildMemdaLlmContextMessages } = require('@memda/ctm/lib/memda-ctm-history');
const { CompactionService } = require('../coding/compaction-service');
const { deriveCodingOutcome } = require('../coding/coding-run-controller');

const FIXTURE_PATH = path.join(__dirname, '..', 'tests', 'fixtures', 'ask-completion-red-sample.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

// ─── env discipline (CLAUDE.md: never set process.env at module top level) ──
let originalMemdaDataDir;
let workDataDir = null;
test.before(() => {
  originalMemdaDataDir = process.env.MEMDA_DATA_DIR;
  workDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-truth-red-data-'));
  process.env.MEMDA_DATA_DIR = workDataDir;
});
test.after(() => {
  if (originalMemdaDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = originalMemdaDataDir;
  if (workDataDir) fs.rmSync(workDataDir, { recursive: true, force: true }); // expected: best-effort tmp cleanup
});

// ─── (a) Terminal-message lie (GREEN as of the fix) ────────────────────────
// The zeroWorkReplay fixture scenario's runOutcome classification landed
// (see (d) below); a later fix closed the remaining gap:
// buildMemdaSuccessTerminalData (packages/ctm/lib/memda-turn-terminal.js)
// now looks 'answered_from_context' up in COMPLETED_MESSAGE_BY_OUTCOME instead
// of falling through classifyMemdaTurnOutcome's default branch to the generic
// {status:'completed', message:'Completed.'} every other completed run gets.
// The fixture's recorded `messageRendered` ('Completed.') is the stale lie
// this scenario pinned — kept as a fixed historical record, and asserted
// against directly below so this test fails loudly if the fix ever regresses
// back to producing it.
test('answered_from_context gets its own honest terminal message, not the "Completed." lie', () => {
  const scenario = fixture.zeroWorkReplay;
  assert.equal(scenario.terminal.runOutcome, 'answered_from_context');
  assert.equal(scenario.terminal.messageRendered, 'Completed.', 'sanity: the fixture still records the stale lie');

  const outcome = buildMemdaSuccessTerminalData({
    completion: { status: 'answered_from_context', success: true, reason: 'no_new_evidence' },
    runOutcome: 'answered_from_context',
  });

  assert.equal(outcome.status, 'completed');
  assert.equal(
    outcome.message,
    COMPLETED_MESSAGE_BY_OUTCOME.answered_from_context,
    'COMPLETED_MESSAGE_BY_OUTCOME (memda-turn-terminal.js) gives answered_from_context its own honest copy'
  );
  assert.notEqual(
    outcome.message,
    scenario.terminal.messageRendered,
    'the stale lie must no longer be reachable for this outcome'
  );
});

// ─── (b) Provenance absent — context projection (RED until fixed) ────────
// buildMemdaLlmContextMessages (packages/ctm/lib/memda-ctm-history.js)
// has no concept of "this assistant text is a PRIOR RUN's final answer,
// replay with caution" — every projected assistant turn is plain
// {role,content}. The fix adds a PRIOR_ANSWER_HEADER
// marker (memda-ctm-history.js:2561-2571) so a compaction-laundered claim
// from an earlier run is visibly tagged, not indistinguishable from this
// turn's own freshly-derived text.
function writeJsonl(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-truth-ctxproj-'));
  const filePath = path.join(dir, 'session.jsonl');
  fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return { dir, filePath };
}

test('a prior-run final answer carries no provenance marker in projected context', () => {
  const scenario = fixture.compactionLaundering;
  const { dir, filePath } = writeJsonl([
    { type: 'user', content: fixture.prompt, timestamp: '2026-02-10T09:00:00.000Z' },
    { type: 'assistant', content: scenario.priorFinalAnswerClaim, timestamp: '2026-02-10T09:12:00.000Z' },
    // The user re-sends the identical prompt — the zero-work replay shape
    // (a later run replaying an earlier claim) that the marker is meant
    // to disambiguate.
    { type: 'user', content: fixture.prompt, timestamp: '2026-02-10T15:20:00.000Z' },
  ]);
  try {
    const projected = buildMemdaLlmContextMessages(filePath);
    const serialized = JSON.stringify(projected);
    assert.match(serialized, /Both lists were walked in full/, 'sanity: the prior claim is present in projected context');
    // GREEN as of the fix: PRIOR_ANSWER_HEADER now tags every prior-run
    // assistant turn buildMemdaLlmContextMessages projects.
    assert.match(
      serialized,
      /\[prior-turn answer/,
      'PRIOR_ANSWER_HEADER tags prior-run assistant turns with a provenance marker'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ─── (b, cont'd) Provenance absent — compaction summary (RED until fixed) ─
// The fix also adds a SUMMARY_PROVENANCE_PREFIX to the compaction
// replacement assistant message so a compacted-away claim is legible as
// "this is a summarizer's restatement", not fresh narration. Today
// CompactionService.compact() unconditionally emits `Compaction summary:\n${summary}`
// with no such prefix (compaction-service.js runPass()).
const COMPACTION_SUMMARY_BODY = [
  '<compaction-summary>',
  '  <session-intent>Reconcile LIST_A and LIST_B planning discrepancy.</session-intent>',
  '  <action-sequence>Both inventories were walked in full (all 12 tabs of LIST_A, all 6 tabs of LIST_B).</action-sequence>',
  '  <artifact-trail>No artifacts were lost.</artifact-trail>',
  '  <breadcrumbs>Use the verbatim tail.</breadcrumbs>',
  '  <open-questions>Continue the current plan.</open-questions>',
  '</compaction-summary>',
].join('\n');

function fixedSummaryProvider() {
  return {
    async chat() {
      return { content: COMPACTION_SUMMARY_BODY };
    },
  };
}

test('the compaction replacement summary carries no provenance prefix', async () => {
  const service = new CompactionService({
    provider: fixedSummaryProvider(),
    contextWindow: 5000,
    threshold: 0.75,
    tailTokenBudget: 1200,
    keepRecentUserTurns: 1,
  });
  const messages = [
    { role: 'user', content: 'old request ' + 'x'.repeat(9000) },
    { role: 'assistant', content: 'old work ' + 'y'.repeat(6000) },
    { role: 'user', content: 'Continue reconciling the two lists.' },
  ];

  const result = await service.compact(messages, { reason: 'context_overflow' });
  assert.equal(result.compacted, true, 'sanity: this fixture must actually trigger compaction');

  const summaryMessage = result.messages.find(
    (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('<compaction-summary>')
  );
  assert.ok(summaryMessage, 'sanity: the compacted result must carry a structured summary message');
  // GREEN as of the fix: the old unprefixed shape is gone — REPLACED (never
  // stacked) by SUMMARY_PROVENANCE_PREFIX.
  assert.doesNotMatch(summaryMessage.content, /^Compaction summary:\n/, 'sanity: old unprefixed shape is replaced, not retained');
  assert.match(
    summaryMessage.content,
    /^Compaction summary \(derived from prior narration/,
    'SUMMARY_PROVENANCE_PREFIX prefixes the replacement summary with this provenance marker'
  );
});

// ─── (c) Redrive matrix (RED until fixed) ─────────────────────────
// The redrive-cost matrix (originally a scratchpad script; recreated here
// as a permanent test): a fake provider counting real
// chatStream() calls through the REAL runAgentLoop, with a verify hook
// configured and completion audit ON (default). Verification hooks run once,
// post-loop (a structural bug) — so the loop's own no-progress-redrive
// counter (coding-orchestrator.js:4826-4838) trips FIRST and masks the true
// finalization blocker in BOTH rows below, regardless of whether the verify
// hook would have passed or failed.
//
// The harness below reproduces the "4 calls vs 2" and "gates-all-passed run
// returns success:false" shape exactly:
// verify-passes -> 4 calls, stopped_early/no_progress_redrive, success:false
//   (even though every finalization gate — ownership/verification/acceptance/
//   completion_audit/review — actually passed);
// verify-fails  -> 4 calls, reason no_progress_redrive (masks the real
//   verification_failed blocker: finalization.gates verification.pass===false).
require('../coding-orchestrator'); // populate require cache before runAgentLoop() calls below

function makeAuditRedriveProvider() {
  let calls = 0;
  return {
    provider: {
      type: 'fake',
      capabilities: { tools: true },
      async *chatStream() {
        calls += 1;
        if (calls === 1) {
          // Turn 1: an edit, so streamHadEdit is true for the rest of the run.
          yield { type: 'tool_call', data: { id: 'c1', name: 'write_file', input: { file_path: 'partial.txt', content: 'ok' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
          return;
        }
        // Every subsequent turn: no tool calls, and an answer that explicitly
        // declares the requirement unresolved — fails the completion audit
        // (ok:false) every time, with no new evidence to reconcile it.
        yield { type: 'text_delta', data: { text: 'I still cannot confirm feature X works — no evidence yet.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
      },
    },
    getCalls: () => calls,
  };
}

async function runRedriveScenario(verifyOutcome) {
  const { runAgentLoop } = require('../coding-orchestrator');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-truth-redrive-'));
  const { provider, getCalls } = makeAuditRedriveProvider();
  const verifyHooks = verifyOutcome === 'passes'
    ? ['node -e "process.exit(0)"']
    : ['node -e "console.error(\'verification failed\'); process.exit(3)"'];
  try {
    const result = await runAgentLoop('Implement feature X and confirm it works.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 6,
      interactive: true,
      reviewThread: false,
      verifyHooks,
      permissionTimeoutMs: 0,
      headlessPolicy: 'allow',
      persistTranscript: false,
    });
    return { result, calls: getCalls() };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const redriveRows = fixture.redriveMatrix.rows;

test('verify-passes with only prose ambiguity is delivered unverified', async () => {
  const row = redriveRows.find((r) => r.verify === 'passes');
  assert.ok(row, 'sanity: fixture must carry the verify-passes row');

  const { result, calls } = await runRedriveScenario('passes');

  // assessRedriveWinnability refuses the completion-audit redrive
  // once it determines the only unproven requirement needs verification-
  // class evidence that only finalization's post-loop hook can supply —
  // the loop ends normally after turn 2 instead of redriving to the old
  // no-progress-redrive cap.
  assert.equal(calls, row.expectCallsTarget, `was ${row.expectCallsToday} calls before the fix`);
  assert.equal(result.status, 'finished');
  assert.equal(result.stoppedEarly, null);
  assert.equal(
    result.success,
    true,
    'a verified workspace may be delivered when only harness-derived prose remains unproven',
  );
  assert.equal(result.outcome, 'delivered_unverified');
  // The audit evidence stays inconclusive, but the prose-derived gate is
  // explicitly advisory and therefore cannot claim a verified outcome.
  assert.equal(result.completionAudit.ok, false);
  const gates = result.finalization && result.finalization.gates || [];
  assert.ok(gates.length > 0, 'sanity: finalization must have run');
  const completionAuditGate = gates.find((gate) => gate.name === 'completion_audit');
  assert.equal(completionAuditGate.pass, true);
  assert.equal(completionAuditGate.notApplicable, true);
});

test('verify-fails redrives only 2x and surfaces the real verification_failed blocker', async () => {
  const row = redriveRows.find((r) => r.verify === 'fails');
  assert.ok(row, 'sanity: fixture must carry the verify-fails row');

  const { result, calls } = await runRedriveScenario('fails');

  // Same winnability refusal as the verify-passes row above — the
  // requirement needs verification-class evidence, which only finalization's
  // post-loop hook can supply, so the loop does not redrive on it.
  assert.equal(calls, row.expectCallsTarget, `was ${row.expectCallsToday} calls before the fix`);
  assert.equal(result.status, 'stopped_early');
  // The winnability refusal alone already flips this to the honest reason: with no redrive
  // masking it, finalization's own blockers[0] (the verification gate) is
  // what stoppedEarlyReason reads off directly (coding-orchestrator.js
  // ~5296-5299) — the no-progress counters/caps/precedence fix is not
  // needed for THIS row.
  assert.equal(
    result.stoppedEarly && result.stoppedEarly.reason,
    row.expectReasonTarget,
    `was "${row.expectReasonToday}" before the fix (the loop's own no-progress-redrive counter tripped first and masked this)`
  );
  const verificationGate = (result.finalization && result.finalization.gates || [])
    .find((g) => g.name === 'verification');
  assert.ok(verificationGate, 'sanity: the verification gate must be present');
  assert.equal(verificationGate.pass, false, 'sanity: verification genuinely failed this run');
});

// ─── (d) Pin the landed behavior — must NOT regress (GREEN; these landed) ────
// coding-run-controller.js's deriveCodingOutcome() zero-tool detection +
// tri-state classification already landed. Pin it so
// the later fixes cannot regress it while fixing the adjacent seams above.
test('a zero-tool replay classifies as answered_from_context and forwards verifiedState/outcome (PIN, must stay GREEN)', () => {
  const run3 = fixture.run3;
  assert.equal(run3.toolCallCount, 0, 'sanity: fixture run3 must be zero-tool');

  const result = {
    output: run3.finalAnswerClaim,
    success: true,
    exitCode: 0,
    changedFiles: [],
    log: [{ toolCalls: [], toolResults: [], content: run3.finalAnswerClaim }],
  };

  const outcome = deriveCodingOutcome(result, { prompt: fixture.prompt });

  assert.equal(outcome.status, 'answered_from_context');
  assert.equal(outcome.reason, 'no_new_evidence');
  assert.equal(outcome.outcome, 'unverified_replay');
  assert.equal(outcome.verifiedState, 'unverified');
  assert.equal(outcome.verified, false);
});
