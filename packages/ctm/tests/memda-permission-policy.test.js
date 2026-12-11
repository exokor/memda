'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  isMemdaExternalActionTool,
  shouldConsultLearnedApprovalRuleForMemda,
} = require('../lib/memda-permission-policy');

test('Memda external action tools never consult learned approval rules', () => {
  const broadBashRule = {
    enabled: 1,
    pattern: 'gtimeout <num> node --test tests/example.test.js 2>&1 || true',
    label: 'Bash command',
    category: 'bash-command',
    command_signature: 'gtimeout <num> node --test tests/example.test.js 2>&1 || true',
  };

  assert.equal(isMemdaExternalActionTool('mail_send'), true);
  assert.equal(isMemdaExternalActionTool('mail_reply'), true);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(broadBashRule, 'mail_send'), false);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(broadBashRule, 'mail_reply'), false);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(broadBashRule, 'slack_send_message'), false);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(broadBashRule, 'calendar_create'), false);
});

test('learned approval rules stay scoped to compatible Memda tool families', () => {
  const bashRule = { label: 'Bash command', category: 'bash-command', pattern: '.*' };
  const editRule = { label: 'Edit operations', category: 'edit', pattern: 'Edit' };
  const readRule = { label: 'Read file contents', category: 'read-file', pattern: 'cat\\s' };

  assert.equal(shouldConsultLearnedApprovalRuleForMemda(bashRule, 'run_shell'), true);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(bashRule, 'edit_file'), false);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(editRule, 'edit_file'), true);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(editRule, 'run_shell'), false);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(readRule, 'read_file'), true);
  assert.equal(shouldConsultLearnedApprovalRuleForMemda(readRule, 'run_shell'), false);
});
