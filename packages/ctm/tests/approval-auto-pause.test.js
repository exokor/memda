'use strict';

// A human paused auto-approve for this session (via the delivery_blocked
// chip's "Pause auto-approve" action) — handleApprovalCheck's fast path must
// check the session-scoped `approval_auto_paused` setting FIRST, ahead of the
// breaker/dedup/policy kernel, and fail closed with {handled:false,
// reasonCode:'auto_paused'} without ever reaching the policy kernel or
// sending a keystroke. Not session-scoped means other sessions are unaffected.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert');

let _settings = {};
const mockDb = {
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => [],
  addApprovalDecision: () => { throw new Error('policy kernel must not run while auto-paused'); },
  incrementApprovalRuleMatch: () => {},
  upsertApprovalRule: () => {},
  getSetting: (k, d) => (k in _settings ? _settings[k] : d),
  setSetting: (k, v) => { _settings[k] = v; },
};
const dbPath = require.resolve('../db');
const savedCache = require.cache[dbPath];
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

const approvalAgent = require('../approval-agent');

after(() => {
  if (savedCache) require.cache[dbPath] = savedCache;
  else delete require.cache[dbPath];
});

function makeSession() {
  return { ptyProcess: { write: () => {} } };
}

function bashApprovalText(command) {
  return [
    '',
    '  Bash',
    `  ${command}`,
    '',
    '  Run this command',
    '',
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. Yes, and don\'t ask again for Bash commands in this session',
    '  3. No, and tell Claude what to do differently (esc)',
    '',
  ].join('\n');
}

describe('approval-agent auto-pause fast path', () => {
  before(() => { _settings = {}; });

  test('isApprovalAutoPaused / setApprovalAutoPaused are session-scoped', async () => {
    assert.strictEqual(approvalAgent.isApprovalAutoPaused('sess-scope-1'), false);
    await approvalAgent.setApprovalAutoPaused('sess-scope-1', true);
    assert.strictEqual(approvalAgent.isApprovalAutoPaused('sess-scope-1'), true);
    assert.strictEqual(approvalAgent.isApprovalAutoPaused('sess-scope-2'), false, 'pause is per-session, not global');
    await approvalAgent.setApprovalAutoPaused('sess-scope-1', false);
    assert.strictEqual(approvalAgent.isApprovalAutoPaused('sess-scope-1'), false);
  });

  test('paused session: handleApprovalCheck returns not-handled auto_paused, never reaches the policy kernel', async () => {
    await approvalAgent.setApprovalAutoPaused('sess-paused', true);
    const broadcast = () => {};
    const result = await approvalAgent.handleApprovalCheck(
      'sess-paused', makeSession(), bashApprovalText('echo hi'), broadcast, 'claude-code', null,
    );
    assert.strictEqual(result.handled, false);
    assert.strictEqual(result.reasonCode, 'auto_paused');
  });

  test('unpaused session: handleApprovalCheck runs the policy kernel as normal', async () => {
    await approvalAgent.setApprovalAutoPaused('sess-unpaused', false);
    const broadcast = () => {};
    const result = await approvalAgent.handleApprovalCheck(
      'sess-unpaused', makeSession(), bashApprovalText('echo hi'), broadcast, 'claude-code', null,
    );
    assert.notStrictEqual(result.reasonCode, 'auto_paused');
  });
});
