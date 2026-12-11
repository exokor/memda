'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  stripSlashCommandPopupRows,
} = require('../public/js/codex-transient-restore-sanitize');

test('slash-command popup rows and footer hints are removed as one frame', () => {
  const input = [
    'settled answer remains',
    '\x1b[2mCommands\x1b[0m',
    '> /ide      Configure IDE integration',
    '  /keymap   Choose keyboard shortcuts',
    '  /vim      Toggle vim mode',
    '  /approve  Change approval policy',
    '↑↓ navigate  enter select  esc dismiss',
    'gpt-5.6-sol xhigh · ~/repo',
  ].join('\r\n');
  const result = stripSlashCommandPopupRows(input);
  assert.ok(result.removed >= 5);
  assert.match(result.data, /settled answer remains/);
  assert.match(result.data, /gpt-5\.6-sol/);
  assert.doesNotMatch(result.data, /\/(?:ide|keymap|vim|approve)/);
  assert.doesNotMatch(result.data, /navigate.*select/);
});

test('ordinary prose and isolated slash commands are preserved', () => {
  const input = [
    'Use /model to select a model.',
    '/status',
    'The /ide and /vim commands are discussed here, not in a menu.',
  ].join('\r\n');
  assert.deepEqual(stripSlashCommandPopupRows(input), { data: input, removed: 0 });
});
