'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isProviderGeneratedUserContextText } = require('../lib/provider-user-context');

test('provider-generated image metadata is not classified as human prompt text', () => {
  assert.equal(
    isProviderGeneratedUserContextText('[Image: original 400x3000, displayed at 267x2000. Multiply coordinates by 1.50 to map to original image.]'),
    true
  );
  assert.equal(
    isProviderGeneratedUserContextText('[Image: source: /Users/example-test/images/screenshot.png]'),
    true
  );
  assert.equal(
    isProviderGeneratedUserContextText('Please inspect [Image #1] and tell me what changed'),
    false
  );
  assert.equal(
    isProviderGeneratedUserContextText('The image is original 400x3000, please resize it.'),
    false
  );
});

test('provider-generated task notification is not classified as human prompt text', () => {
  assert.equal(
    isProviderGeneratedUserContextText('<task-notification>Subagent finished</task-notification>'),
    true
  );
  assert.equal(
    isProviderGeneratedUserContextText('Please review the task notification behavior'),
    false
  );
});

test('provider-generated continuation context is not classified as human prompt text', () => {
  assert.equal(
    isProviderGeneratedUserContextText([
      'This session is being continued from a previous conversation that ran out of context.',
      'The summary below covers the earlier portion of the conversation.',
      '',
      'Summary:',
      '1. Primary Request and Intent:',
    ].join('\n')),
    true
  );
  assert.equal(
    isProviderGeneratedUserContextText('Continue from where you left off from the compacted transcript.'),
    true
  );
  assert.equal(
    isProviderGeneratedUserContextText('Compacted conversation summary follows.'),
    true
  );
  assert.equal(
    isProviderGeneratedUserContextText('Please explain why this session continuation was duplicated.'),
    false
  );
});

// Claude Code
// stores a multi-line PTY write as ONE paste block, so a provider-injected envelope can sit behind the
// wrapper's opener and the anchored patterns above never see it. The SOLE BODY is the test then.
// Ids and texts are invented.
const WRAP = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

test('a wrapped provider envelope is still provider context', () => {
  assert.equal(isProviderGeneratedUserContextText(WRAP('<environment_context>\n<os>linux</os>\n</environment_context>')), true);
  assert.equal(isProviderGeneratedUserContextText(WRAP('Continue from where you left off')), true);
  assert.equal(isProviderGeneratedUserContextText(WRAP('Compacted\nsummary follows')), true);
  assert.equal(isProviderGeneratedUserContextText(WRAP('<task-notification>done</task-notification>')), true);
  assert.equal(isProviderGeneratedUserContextText(WRAP('[Image: source: /Users/test/images/screenshot.png]')), true);
});

test('a wrapped owner paste is not provider context, and text around the block is not a sole body', () => {
  assert.equal(isProviderGeneratedUserContextText(WRAP('fix the bug')), false);
  assert.equal(isProviderGeneratedUserContextText(WRAP('please read the environment_context doc')), false);
  // A word outside the block means the owner composed something — the raw text is what the
  // patterns see (and it does not match).
  assert.equal(isProviderGeneratedUserContextText('hi ' + WRAP('<environment_context>')), false);
  assert.equal(isProviderGeneratedUserContextText(WRAP('<environment_context>') + '\nthanks'), false);
});

test('above the scan cap the unwrap is skipped, so a giant row is never unwrapped', () => {
  const { SCAN_CAP_CHARS } = require('../lib/regex-scan-bound');
  const giant = WRAP('<environment_context>\n' + 'x'.repeat(SCAN_CAP_CHARS) + '\n</environment_context>');
  assert.ok(giant.length > SCAN_CAP_CHARS);
  assert.equal(isProviderGeneratedUserContextText(giant), false, 'the giant-message degradation stays "ordinary content"');
});
