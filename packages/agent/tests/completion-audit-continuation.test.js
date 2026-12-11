'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { extractRequirements, auditCompletion, EvidenceLedger } = require('../coding/completion-audit');

// Regression: a bare continuation instruction was extracted as a requirement,
// judged not_done (no artifact can ever prove "continue"), and stamped the
// turn stopped_early/completion_audit with ZERO unfinished todos.
test('a continuation-only prompt yields no checkable requirement', () => {
  for (const prompt of [
    'Please continue and finish your work.',
    'continue',
    'keep going',
    'Please carry on and complete the remaining work.',
    'resume where you left off',
    'finish your task',
  ]) {
    assert.deepEqual(extractRequirements(prompt), [], `must name no requirement: ${prompt}`);
  }
});

test('a prompt naming real work is still a requirement', () => {
  // The filter must fire ONLY when nothing substantive survives. These all
  // carry a concrete noun, so they must keep being audited.
  for (const prompt of [
    'finish the auth refactor',
    'continue the database migration',
    'complete the parser and add tests',
    'keep going on the scheduler bug',
  ]) {
    const reqs = extractRequirements(prompt);
    assert.ok(reqs.length > 0, `must remain a requirement: ${prompt}`);
  }
});

test('a continuation-only prompt leaves the audit with nothing to adjudicate', () => {
  // applicable:false is what lets finalization distinguish "nothing to check"
  // from "checked and failed" — the difference between a clean finish and
  // "Stopped early — needs you".
  const requirements = extractRequirements('Please continue and finish your work.');
  const audit = auditCompletion(requirements, new EvidenceLedger(), {
    finalAnswer: 'Done — the refactor landed.',
    todos: [],
  });
  assert.equal(audit.applicable, false, 'a continuation prompt must not be adjudicable');
  assert.deepEqual(audit.unproven, [], 'nothing can be unproven when nothing was checkable');
});
