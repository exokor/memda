'use strict';
// @test-inputs: ../coding/goal/goal-controller.js ../coding/goal/goal-controller/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

const {
  CodingRunController,
  deriveCodingOutcome,
} = require('../coding/coding-run-controller');
const { buildCompletionAuditGate } = require('../coding/finalization-service');

test('GoalController is the only semantic authority that requests completed', () => {
  const controller = require('./helpers/source-slice').readLogicalSource(path.join(ROOT, 'coding/goal/goal-controller.js'));
  const evaluator = read('coding/goal/completion-evaluator.js');
  const runController = read('coding/coding-run-controller.js');
  const finalizer = read('coding/finalization-service.js');
  const orchestrator = read('coding-orchestrator.js');

  assert.equal(
    (controller.match(/status:\s*GoalStatus\.COMPLETED/g) || []).length,
    1,
    'GoalController must have exactly one completed decision write',
  );
  assert.doesNotMatch(evaluator, /status:\s*GoalStatus\.COMPLETED/);
  assert.doesNotMatch(runController, /legacyVerified|hasVerificationTool/);
  assert.doesNotMatch(finalizer, /softAccepted|soft-accepted at redrive cap|reconcileAuditWithVerification/);
  assert.doesNotMatch(orchestrator, /auditSoftAccepted/);
  assert.doesNotMatch(evaluator, /modelTodos|modelTransitionProposal/);
});

test('a shell-like verification tool cannot synthesize verified without a proof gate', () => {
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Done.',
    changedFiles: ['app.js'],
    log: [{
      toolCalls: [{ name: 'run_shell', input: { command: 'npm test' } }],
      toolResults: [{ name: 'run_shell', ok: true, result: { exitCode: 0 } }],
    }],
    finalization: { gates: [] },
  });

  assert.equal(outcome.status, 'completed_with_changes');
  assert.equal(outcome.reason, 'changed_unverified');
  assert.equal(outcome.verified, false);
  assert.equal(outcome.verifiedState, 'unverified');
});

test('an inconclusive legacy audit stays failed even when a caller asks to soft-accept it', () => {
  const audit = {
    ok: false,
    applicable: true,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'ship it' }, verdict: 'not_done' }],
  };
  const gate = buildCompletionAuditGate(audit, {
    name: 'verification', pass: false, notApplicable: false,
  }, { softAccepted: true });

  assert.equal(gate.pass, false);
  assert.equal(gate.detail, 'unproven requirements');
});

test('durable goals default on and only explicit zero disables admission', () => {
  const prior = process.env.MEMDA_DURABLE_GOALS;
  try {
    delete process.env.MEMDA_DURABLE_GOALS;
    const enabled = new CodingRunController({ runAgentLoop: async () => ({ output: 'ok' }) });
    assert.equal(enabled.durableGoalsEnabled, true);

    process.env.MEMDA_DURABLE_GOALS = '0';
    const disabled = new CodingRunController({ runAgentLoop: async () => ({ output: 'ok' }) });
    assert.equal(disabled.durableGoalsEnabled, false);
  } finally {
    if (prior == null) delete process.env.MEMDA_DURABLE_GOALS;
    else process.env.MEMDA_DURABLE_GOALS = prior;
  }
});

// completion_audit mixture policy: unknown coverage + prose-derived not_done.
const VERIFICATION_GATE = { name: 'verification', pass: true, notApplicable: false };
const AUDIT_OPTIONS = {
  hasUnfinishedTodo: false,
  ownsTrackedSourceChanges: true,
  readEvidenceCount: 1,
  hasUnresolvedExecutionFailure: false,
};
const gateFor = (audit, overrides = {}) => (
  buildCompletionAuditGate(audit, VERIFICATION_GATE, { ...AUDIT_OPTIONS, ...overrides })
);
const auditOf = (unproven) => ({ ok: false, applicable: true, met: [], unproven });
const unknownCoverageItem = () => ({
  verdict: 'cannot_verify',
  requirement: { id: 'unknown', kind: 'coverage', text: 'every run of whitespace' },
});
const proseItem = () => ({
  verdict: 'not_done',
  requirement: { id: 'prose', kind: 'sentence', text: 'Do not commit' },
});
const mixedAudit = () => auditOf([unknownCoverageItem(), proseItem()]);
const MIXED_COVERAGE = {
  requirements: 1, covered: 0, missing: [], truncatedCount: 0,
};

test('completion_audit: unknown coverage + prose-derived not_done is notApplicable, not a failure', () => {
  const audit = mixedAudit();
  const gate = gateFor(audit);
  assert.equal(gate.name, 'completion_audit');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true);
  assert.equal(gate.evidence, audit);
  assert.deepEqual(gate.coverage, MIXED_COVERAGE);
});

test('completion_audit: the mixture gate leaves the run unverified', () => {
  const gate = gateFor(mixedAudit());
  const outcome = deriveCodingOutcome({
    success: true,
    exitCode: 0,
    output: 'Done with verification gap',
    finalAnswerAuthor: 'model',
    changedFiles: ['slug.js'],
    finalization: { gates: [gate] },
  });
  assert.equal(outcome.verified, false);
  assert.equal(outcome.verifiedState, 'unverified');
});

test('completion_audit: alone in its category, unknown coverage and prose stay notApplicable', () => {
  const unknownOnly = gateFor(auditOf([unknownCoverageItem()]));
  assert.equal(unknownOnly.pass, true);
  assert.equal(unknownOnly.notApplicable, true);

  const proseOnly = gateFor(auditOf([proseItem()]));
  assert.equal(proseOnly.pass, true);
  assert.equal(proseOnly.notApplicable, true);
});

test('completion_audit: an explicit unknown mixed with prose still fails', () => {
  const gate = gateFor(auditOf([
    { verdict: 'not_done', requirement: { id: 'unknown', kind: 'explicit', text: 'every run of whitespace' } },
    proseItem(),
  ]));
  assert.equal(gate.pass, false);
});

test('completion_audit: not_done coverage mixed with prose still fails', () => {
  const gate = gateFor(auditOf([
    { verdict: 'not_done', requirement: { id: 'unknown', kind: 'coverage', text: 'every run of whitespace' } },
    proseItem(),
  ]));
  assert.equal(gate.pass, false);
});

test('completion_audit: unfinished todo and unresolved execution failure still fail', () => {
  assert.equal(gateFor(mixedAudit(), { hasUnfinishedTodo: true }).pass, false);
  assert.equal(gateFor(mixedAudit(), { hasUnresolvedExecutionFailure: true }).pass, false);
});
