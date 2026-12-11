'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const approvalAgent = require('../approval-agent');
const { validateProviderInteraction } = require('../lib/approval-admission');
const { getProvider } = require('../providers');

test('provider approval artifacts own commit semantics', () => {
  const codex = getProvider('codex').classifyInteraction([
    'Would you like to run the following command?',
    '$ git status',
    '› 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    'Press enter to confirm or esc to cancel',
  ].join('\n'));
  assert.equal(validateProviderInteraction(codex).valid, true);
  assert.deepEqual(codex.approval.options.find(option => option.scope === 'once').input.bytes, [0x79]);
  assert.deepEqual(codex.approval.options.find(option => option.scope === 'deny').input.bytes, [0x1b]);

  const claude = getProvider('claude-code').classifyInteraction([
    '⏺ Bash command',
    '  git status',
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. No',
    'Esc to cancel',
  ].join('\n'), 'claude-code');
  assert.equal(validateProviderInteraction(claude).valid, true);
  assert.deepEqual(claude.approval.options.find(option => option.scope === 'once').input.bytes, [0x31, 0x0d]);
  assert.deepEqual(claude.approval.options.find(option => option.scope === 'deny').input.bytes, [0x32, 0x0d]);
});

test('legacy browser prompt mappings are absent and prose cannot issue artifacts', () => {
  assert.equal(approvalAgent.verifiedPromptMapping, undefined);
  assert.equal(getProvider('codex').classifyInteraction('No prompt here.').approval, null);
  assert.equal(getProvider('claude-code').classifyInteraction([
    'Pick an agent', '❯ 1. Codex', '  2. Claude', 'Enter to select',
  ].join('\n')).approval, null);
});
