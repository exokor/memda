'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildArtifactContext,
  buildArtifactInstruction,
  createArtifactRecord,
  validateArtifactAnswer,
} = require('../conversation/artifact-context');

test('artifact context detects scoped edits against the last assistant artifact', () => {
  const source = [
    'Hi Jordan,',
    '',
    'Thanks for the thoughtful note. I can make Thursday work.',
    '',
    'Best,',
    'Alex',
  ].join('\n');
  const context = buildArtifactContext({
    messages: [
      { role: 'user', content: 'draft a reply' },
      { role: 'assistant', content: source },
      { role: 'user', content: 'change "Thursday" to "Friday" and send the full copy' },
    ],
    currentMessage: 'change "Thursday" to "Friday" and send the full copy',
  });

  assert.equal(context.mode, 'full_copy');
  assert.match(buildArtifactInstruction(context), /Source artifact to edit/);
  assert.equal(validateArtifactAnswer(source.replace('Thursday', 'Friday'), context).ok, true);
  assert.equal(validateArtifactAnswer('Sure, changed to Friday.', context).ok, false);
});

test('artifact validator rejects omission placeholders for full-copy edits', () => {
  const context = {
    mode: 'full_copy',
    source: 'Line one\nLine two\nLine three\nLine four\nLine five\nLine six',
    request: 'give me the full copy',
    quotedTerms: [],
  };

  const result = validateArtifactAnswer('Line one\n... unchanged rest ...', context);
  assert.equal(result.ok, false);
  assert.equal(result.violations.some((v) => v.code === 'placeholder_ellipsis'), true);
});

test('artifact context carries persisted identity for style adjustment and approval finalization', () => {
  const source = 'Hi Jordan,\n\nI can make Thursday work.\n\nBest,\nAlex';
  const style = buildArtifactContext({
    messages: [{ id: 'assistant-draft', role: 'assistant', content: source }],
    currentMessage: 'same draft but warmer and more concise',
  });
  assert.equal(style.mode, 'style_adjustment');
  assert.equal(style.artifactId, 'artifact-assistant-draft');
  assert.equal(style.sourceMessageId, 'assistant-draft');
  assert.equal(style.content, source);
  assert.equal(style.format, 'text');
  assert.match(style.lastPatchSummary, /warmer/i);
  assert.match(buildArtifactInstruction(style), /tone/i);

  const approval = buildArtifactContext({
    messages: [{ id: 'assistant-draft', role: 'assistant', content: source }],
    currentMessage: 'LGTM. Finalize this as a complete copy/paste version.',
  });
  assert.equal(approval.mode, 'approval_finalize');
  assert.equal(validateArtifactAnswer(source, approval).ok, true);

  const record = createArtifactRecord({
    source,
    sourceMessageId: 'assistant-draft',
    request: 'same draft but warmer and more concise',
  });
  assert.deepEqual(record, {
    artifactId: 'artifact-assistant-draft',
    sourceMessageId: 'assistant-draft',
    content: source,
    format: 'text',
    lastPatchSummary: 'same draft but warmer and more concise',
  });
});

test('ordinary conversational answers are not routed as copyable artifacts', () => {
  const context = buildArtifactContext({
    messages: [{
      id: 'ordinary-answer',
      role: 'assistant',
      content: 'The local server is running on port 3000 and the smoke test passed without any browser errors.',
    }],
    currentMessage: 'make it warmer',
  });
  assert.equal(context, null);
});
