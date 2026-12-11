'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  isCodeReviewRequest,
  looksLikeContradictoryCleanReviewReply,
  snapshotIndicatesDirty,
} = require('../chat/code-review-context');

test('code review intent includes local working-tree wording', () => {
  const phrases = [
    'review local changes',
    'review my uncommitted changes',
    'inspect unstaged diff',
    'what changed',
    'show local changes',
    'check git status',
    'run git status',
  ];
  for (const phrase of phrases) {
    assert.equal(isCodeReviewRequest(phrase), true, phrase);
  }
});

test('dirty snapshots reject clean-tree review replies', () => {
  const dirtySnapshot = [
    '## Code Review Workspace Snapshot',
    'Project: /tmp/example',
    '',
    '### Git status',
    ' M app.js',
    '',
    '### Unstaged diff',
    'diff --git a/app.js b/app.js',
  ].join('\n');
  assert.equal(snapshotIndicatesDirty(dirtySnapshot), true);
  assert.equal(
    looksLikeContradictoryCleanReviewReply('The working tree is clean and there are no local changes.', dirtySnapshot),
    true,
  );
  assert.equal(
    looksLikeContradictoryCleanReviewReply('Finding: app.js has a null dereference.', dirtySnapshot),
    false,
  );
});

test('clean snapshots do not force contradiction repair', () => {
  const cleanSnapshot = [
    '## Code Review Workspace Snapshot',
    'Project: /tmp/example',
    '',
    '### Git status',
    '(clean)',
  ].join('\n');
  assert.equal(snapshotIndicatesDirty(cleanSnapshot), false);
  assert.equal(
    looksLikeContradictoryCleanReviewReply('The working tree is clean.', cleanSnapshot),
    false,
  );
});
