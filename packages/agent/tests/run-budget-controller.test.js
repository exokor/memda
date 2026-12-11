'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { RunBudgetController } = require('../runtime/run-budget-controller');

test('RunBudgetController is the sole revisioned owner of run counters and timing', () => {
  const budget = new RunBudgetController({
    deadlineMs: 2_000,
    now: () => 1_000,
    limits: { turns: 4, redriveTotal: 2, toolCount: 8 },
  });
  const initial = budget.snapshot({ turnsRemaining: 4 });
  assert.equal(Object.isFrozen(initial), true);
  assert.equal(initial.revision, 0);
  assert.equal(initial.remainingMs, 1_000);
  assert.equal(initial.counters.redriveTotal, 0);

  budget.increment('redriveTotal');
  budget.increment('toolCount', 2);
  budget.updateTiming({ activeMs: 25, blockedMs: 10, approvalWaitMs: 5 });
  budget.updateTiming({ activeMs: 5, blockedMs: 2, approvalWaitMs: 1 });
  const changed = budget.snapshot({ turnsRemaining: 3 });
  assert.equal(changed.revision, 4);
  assert.equal(changed.counters.redriveTotal, 1);
  assert.equal(changed.counters.toolCount, 2);
  assert.equal(changed.activeMs, 30);
  assert.equal(changed.blockedMs, 12);
  assert.equal(changed.approvalWaitMs, 6);
  assert.throws(() => { changed.counters.toolCount = 99; }, TypeError);
  assert.throws(() => budget.increment('mystery'), /unknown run budget counter/);
});

test('required follow-up fails closed with remaining work when budget is exhausted', () => {
  const budget = new RunBudgetController({ limits: { turns: 1, redriveTotal: 1 } });
  budget.increment('redriveTotal');
  const decision = budget.decideFollowUp({
    required: true,
    reason: 'completion_review',
    turnsRemaining: 0,
    remainingWork: ['verify the changed files'],
  });
  assert.equal(decision.value, false);
  assert.equal(decision.blocked.code, 'RUN_BUDGET_EXHAUSTED');
  assert.deepEqual(decision.blocked.remainingWork, ['verify the changed files']);
  assert.equal(decision.budgetSnapshot.counters.redriveTotal, 1);
});

test('counter resets are explicit mutations and produce a fresh snapshot revision', () => {
  const budget = new RunBudgetController();
  budget.increment('completionAuditRedrives', 2);
  const before = budget.snapshot();
  budget.reset('completionAuditRedrives');
  const after = budget.snapshot();
  assert.equal(after.counters.completionAuditRedrives, 0);
  assert.equal(after.revision, before.revision + 1);
});
