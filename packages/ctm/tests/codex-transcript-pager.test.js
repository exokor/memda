'use strict';

const assert = require('assert');
const test = require('node:test');
const {
  looksLikeCodexTranscriptPagerSnapshot,
} = require('../lib/codex-transcript-pager');

test('detects Codex transcript pager snapshots', () => {
  const snapshot = [
    '\x1b[2m/ T R A N S C R I P T / / / / / / / / / / / /\x1b[0m',
    '',
    '- Ran git status --short --branch',
    '  -> ## main...origin/main [ahead 11]',
    '',
    'j/k to scroll   pgup/pgdn to page   home/end to jump',
    'q to quit   esc/<- to edit prev   -> to edit next   enter to edit message',
  ].join('\r\n');

  assert.equal(looksLikeCodexTranscriptPagerSnapshot('codex', snapshot), true);
});

test('ignores ordinary Codex output that mentions transcript controls', () => {
  const snapshot = [
    '- Ran git diff -- packages/ctm/public/index.html',
    '  -> ... +9 lines (ctrl + t to view transcript)',
    '',
    '> Explain this codebase',
    'gpt-5.5 xhigh fast - ~/ws/project',
  ].join('\n');

  assert.equal(looksLikeCodexTranscriptPagerSnapshot('codex', snapshot), false);
});

test('ignores non-Codex transcript-looking screens', () => {
  const snapshot = [
    '/ T R A N S C R I P T / / /',
    'j/k to scroll   pgup/pgdn to page',
    'q to quit   enter to edit message',
  ].join('\n');

  assert.equal(looksLikeCodexTranscriptPagerSnapshot('claude', snapshot), false);
});
