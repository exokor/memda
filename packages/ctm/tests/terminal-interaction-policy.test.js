'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyTerminalInteraction,
  selectionCardForViewport,
} = require('../lib/terminal-interaction-policy');

const codexModelSelector = [
  'Select Model',
  '',
  '  1. gpt-5.5',
  '> 2. gpt-5.6-sol',
  '  3. gpt-5.6-terra',
  '',
  'Press enter to confirm or esc to go back',
].join('\n');

const codexReasoningSelector = [
  'Select Reasoning Level for gpt-5.6-sol',
  '',
  '  1. Low              Fast responses with lighter reasoning',
  '  2. Medium (default) Balances speed and reasoning depth',
  '> 3. High             Greater reasoning depth for complex problems',
  '  4. Extra high       Extra high reasoning depth for complex problems',
  '  5. Max              Maximum reasoning depth for the hardest problems',
  '  6. Ultra            Maximum reasoning with automatic task delegation',
  '',
  'Press enter to confirm or esc to go back',
].join('\n');

const askUserQuestion = [
  'Which environment should I target?',
  '❯ 1. Staging',
  '  2. Production',
  'Enter to select - Esc to cancel',
].join('\n');

const claudeModelSelector = [
  'Select model',
  'Switch between Claude models. Your pick becomes the default for new sessions.',
  '1. Default (recommended)  Opus 4.8 · Our smartest model for complex tasks',
  '❯ 5. Haiku                  Haiku 4.5 · Fastest for quick answers',
  '● High effort (default) ←/→ to adjust',
  'Enter to set as default · s to use this session only · Esc to cancel',
].join('\n');

test('Codex model and reasoning selectors are provider-owned overlays', () => {
  for (const text of [codexModelSelector, codexReasoningSelector]) {
    assert.deepStrictEqual(classifyTerminalInteraction({ providerId: 'codex', viewportText: text }), {
      owner: 'provider',
      type: 'settings-selector',
    });
    assert.equal(selectionCardForViewport({ providerId: 'codex', viewportText: text }), null);
  }
});

test('the same words in prose are not treated as a provider overlay', () => {
  assert.deepStrictEqual(classifyTerminalInteraction({
    providerId: 'codex',
    viewportText: 'I will open Select Model after checking the current configuration.',
  }), { owner: 'none', type: 'none' });
});

test('an agent-authored question still receives selection-card convergence', () => {
  const card = selectionCardForViewport({ providerId: 'claude-code', viewportText: askUserQuestion });
  assert.equal(card.reason, 'choice');
  assert.match(card.fp, /^card-/);
  assert.equal(card.owner, 'agent');
});

test('the Claude /model settings selector is a provider-owned overlay (no card, no convergence)', () => {
  assert.deepStrictEqual(classifyTerminalInteraction({ providerId: 'claude-code', viewportText: claudeModelSelector }), {
    owner: 'provider',
    type: 'settings-selector',
  });
  assert.equal(selectionCardForViewport({ providerId: 'claude-code', viewportText: claudeModelSelector }), null);
});

test('an agent numbered question over Claude still receives a card', () => {
  const card = selectionCardForViewport({ providerId: 'claude-code', viewportText: askUserQuestion });
  assert.equal(card.reason, 'choice');
  assert.equal(card.owner, 'agent');
});

test('a real Codex permission remains an agent-owned approval card', () => {
  const text = [
    'Would you like to run the following command?',
    '> 1. Yes, proceed (y)',
    '  2. No, and tell Codex what to do differently (esc)',
    'Press enter to confirm or esc to cancel',
  ].join('\n');
  const card = selectionCardForViewport({ providerId: 'codex', viewportText: text });
  assert.equal(card.reason, 'approval');
  assert.equal(card.owner, 'agent');
  assert.match(card.fp, /^card-/);
});
