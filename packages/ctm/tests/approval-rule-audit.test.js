'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createBroadRuleObservation,
  createDisabledNarrowCandidates,
  isBroadBashApprovalRule,
  normalizeApprovalActionFamily,
} = require('../lib/approval-rule-audit');

const broadRule = {
  id: 311,
  pattern: 'bash command',
  command_signature: 'bash command',
};

test('incident command shapes normalize to bounded families without payload text', () => {
  const cases = [
    ['PATH=/opt/notarized/bin:$PATH node packages/agent/tests/run-hermetic.js --help', 'node'],
    ['node -e "const source = require(\'node:fs\').readFileSync(\'secret\')"', 'node:inline'],
    ['git log -8 --format=%h --date-short -- tests/worktree-ui.test.js', 'git:log'],
  ];
  for (const [command, family] of cases) {
    const result = normalizeApprovalActionFamily({ toolName: 'Bash command', command });
    assert.equal(result, family);
    assert.doesNotMatch(result, /memda|secret|worktree-ui|\/|@/i);
  }
});

test('broad-rule matching uses semantic signature or pattern, never numeric id alone', () => {
  assert.equal(isBroadBashApprovalRule(broadRule), true);
  assert.equal(isBroadBashApprovalRule({ id: 311, pattern: '^git status$' }), false);
  assert.equal(isBroadBashApprovalRule({ id: 99, command_signature: '  Bash   Command ' }), true);
});

test('observation is bounded and contains no raw command, cwd, URL, or identity', () => {
  const observation = createBroadRuleObservation({
    rule: broadRule,
    context: {
      toolName: 'Bash command',
      command: 'git log -- https://private.example/user@example.com /Users/example-person/secret',
      cwd: '/Users/example-person/private',
    },
    hardFloorOutcome: 'pass',
    decision: 'allow',
  });
  assert.deepEqual(observation, {
    schemaVersion: 1,
    ruleId: 311,
    actionFamily: 'git:log',
    hardFloorOutcome: 'pass',
    decision: 'allow',
    humanApprovedEvidence: false,
    candidateEnabled: false,
  });
  assert.doesNotMatch(JSON.stringify(observation), /private|example|person|Users/i);
});

test('disabled narrow candidates require repeated human-approved evidence', () => {
  const base = createBroadRuleObservation({
    rule: broadRule,
    context: { toolName: 'Bash command', command: 'git log -8' },
    hardFloorOutcome: 'pass',
    decision: 'allow',
    humanApprovedEvidence: true,
  });
  assert.deepEqual(createDisabledNarrowCandidates([base, base]), []);
  const [candidate] = createDisabledNarrowCandidates([base, base, base]);
  assert.equal(candidate.actionFamily, 'git:log');
  assert.equal(candidate.evidenceCount, 3);
  assert.equal(candidate.enabled, false);
  assert.equal(candidate.activationRequired, true);
  assert.match(candidate.pattern, /^\^Bash command git/);
});

test('interpreter-inline and automatic decisions never become candidates', () => {
  const inline = createBroadRuleObservation({
    rule: broadRule,
    context: { toolName: 'Bash command', command: 'node -e "doAnything()"' },
    hardFloorOutcome: 'pass',
    decision: 'allow',
    humanApprovedEvidence: true,
  });
  const automatic = createBroadRuleObservation({
    rule: broadRule,
    context: { toolName: 'Bash command', command: 'git status' },
    hardFloorOutcome: 'pass',
    decision: 'allow',
  });
  assert.deepEqual(createDisabledNarrowCandidates([
    inline, inline, inline, automatic, automatic, automatic,
  ]), []);
});
