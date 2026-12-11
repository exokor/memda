'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { sampleCodingStep } = require('../coding/loop/sample-step');
const { RunBudgetController } = require('../runtime/run-budget-controller');

test('sampleCodingStep carries the shared controller snapshot into SamplingResult', async () => {
  const budget = new RunBudgetController({ limits: { turns: 3 } });
  budget.increment('toolCount');
  let recorded = null;
  const ctx = {
    sid: 'session-budget',
    opts: {
      runId: 'run-budget',
      mode: 'build',
      runBudgetController: budget,
      objectiveContract: { objectiveHash: 'a'.repeat(64) },
      turnRecorder: { recordSamplingResult: async (result) => { recorded = result; } },
    },
    turnAccounting: () => ({ total: 3 }),
    deadline: null,
    promptManifest: {},
    completionEvidenceLedger: { revision: 0, entries: [] },
    llm: { type: 'fake' },
    modelId: 'fake-1',
    turnEngine: { runTurn: async () => ({ status: 'finished', next: 'continue', toolCalls: [], toolResults: [] }) },
  };
  await sampleCodingStep(ctx, { messages: [], tools: [] }, { turnIndex: 1 });
  assert.equal(recorded.needsFollowUp.budgetSnapshot.revision, budget.snapshot().revision);
  assert.equal(recorded.needsFollowUp.budgetSnapshot.counters.toolCount, 1);
  assert.equal(recorded.needsFollowUp.budgetSnapshot.turnsRemaining, 2);
});
