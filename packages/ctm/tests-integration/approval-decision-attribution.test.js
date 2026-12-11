'use strict';

// The approval ledger must record the REAL actor
// and the matching perm_rules row id. Before this change, 'user-allow' / 'rule' /
// 'read-only' / 'in-scope-write' / 'auto' all collapsed to decided_by='other'
// and the perm rule id was never stored.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const { withClonedDb } = require('../tests/helpers/temp-db');

function readDecision(id) {
  const [row] = db.getApprovalDecisionsByIds([id]);
  assert.ok(row, `approval_decisions row ${id} must exist`);
  return row;
}

test('addApprovalDecision stores the real decided_by, rule_id and perm_rule_id', async () => {
  await withClonedDb(async () => {
    const userAllowId = await db.addApprovalDecision({
      sessionId: 's', decision: 'approved', decidedBy: 'user-allow', permRuleId: 42, riskLevel: 'low',
    });
    const userAllow = readDecision(userAllowId);
    assert.equal(userAllow.decided_by, 'user-allow');
    assert.equal(userAllow.perm_rule_id, 42);
    assert.equal(userAllow.rule_id, null);

    const ruleId = await db.addApprovalDecision({
      sessionId: 's', decision: 'approved', decidedBy: 'rule', ruleId: 311, riskLevel: 'medium',
    });
    const ruleRow = readDecision(ruleId);
    assert.equal(ruleRow.decided_by, 'rule');
    assert.equal(ruleRow.rule_id, 311);
    assert.equal(ruleRow.perm_rule_id, null);

    const nonsenseId = await db.addApprovalDecision({
      sessionId: 's', decision: 'approved', decidedBy: 'nonsense', riskLevel: 'low',
    });
    assert.equal(readDecision(nonsenseId).decided_by, 'other');

    // The one-off queue policy is a real decider, so its
    // decidedBy keeps its own category instead of collapsing to 'other'.
    const queuePolicyId = await db.addApprovalDecision({
      sessionId: 's', decision: 'approved', decidedBy: 'queue_policy', riskLevel: 'low',
    });
    assert.equal(readDecision(queuePolicyId).decided_by, 'queue_policy');
  });
});
