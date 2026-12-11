'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyResumeViewport } = require('../lib/resume-viewport-classifier');

const TITLES = new Set(['Resume this session', 'Choose how to continue', 'Input required']);
const OPTIONS = [
  '\u276f 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  "  3. Don't ask me again",
  'Enter to confirm \u00b7 Esc to cancel',
];

test('resume-summary title stays canonical with adjacent agent prose', () => {
  const result = classifyResumeViewport({
    providerId: 'claude-code',
    viewportText: [
      'I finished the implementation and this prose must never become UI chrome.',
      ...OPTIONS,
    ].join('\n'),
  });
  assert.equal(result.prompt?.title, 'Resume this session');
});

test('prompt titles are restricted to the canonical three-string vocabulary', () => {
  for (let i = 0; i < 240; i += 1) {
    const prefix = Array.from({ length: i % 7 }, (_, row) =>
      `provider prose ${i}-${row} ${'x'.repeat((i + row) % 43)}`);
    const blankRows = Array.from({ length: i % 3 }, () => '');
    const result = classifyResumeViewport({
      providerId: 'claude-code',
      viewportText: [...prefix, ...blankRows, ...OPTIONS].join('\n'),
    });
    assert.equal(result.kind, 'waiting');
    assert.ok(TITLES.has(result.prompt?.title), `non-canonical title at frame ${i}: ${result.prompt?.title}`);
  }
});

test('unstructured prompts use the canonical input title', () => {
  const result = classifyResumeViewport({
    providerId: 'custom-agent',
    viewportText: 'Paste the recovery token:',
    detector: {
      detectWaitingInput: () => ({ reason: 'input' }),
      detectReadyComposer: () => false,
      detectActivelyGenerating: () => false,
      isRenderedFrameChunk: () => false,
    },
  });
  assert.equal(result.prompt?.title, 'Input required');
});
