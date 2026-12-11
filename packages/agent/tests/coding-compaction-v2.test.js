'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ensureStructuredSummary,
  applyPostCompactionGrounding,
  findLastRealUserTurn,
  CompactionService,
} = require('../coding/compaction-service');

test('ensureStructuredSummary wraps fallback summaries with required sections', () => {
  const summary = ensureStructuredSummary('Changed packages/agent/coding/foo.js and still need tests.');
  for (const tag of ['session-intent', 'action-sequence', 'artifact-trail', 'breadcrumbs', 'open-questions']) {
    assert.match(summary, new RegExp(`<${tag}>[\\s\\S]*<\\/${tag}>`));
  }
});

// The old 200000
// module-level default constant is deleted — the constructor never
// silently guesses 200000. A caller that
// leaks an unresolved 0/undefined window through fails loudly here, and a
// resolved window's source is stored for the compaction log/progress
// payloads that already carry tokensBeforeCompaction/tokensAfterCompaction.
test('CompactionService requires contextWindow > 0 and stores its source', () => {
  assert.throws(() => new CompactionService({ contextWindow: 0 }), /CompactionService requires contextWindow > 0 \(got 0\)/);
  assert.throws(() => new CompactionService({}), TypeError);
  assert.throws(() => new CompactionService({ contextWindow: -5 }), TypeError);
  const svc = new CompactionService({ contextWindow: 1000000, contextWindowSource: 'model-facts' });
  assert.equal(svc.contextWindow, 1000000);
  assert.equal(svc.contextWindowSource, 'model-facts');
  const svcNoSource = new CompactionService({ contextWindow: 200000 });
  assert.equal(svcNoSource.contextWindowSource, null);
});

test('applyPostCompactionGrounding inserts before last real user turn and replaces old grounding', () => {
  const messages = [
    { role: 'user', content: '[Compaction:x]' },
    { role: 'assistant', content: 'summary' },
    { role: 'user', content: 'real request' },
    { role: 'assistant', content: 'reply' },
  ];
  const once = applyPostCompactionGrounding(messages, '<env>cwd</env>');
  assert.equal(once[2]._memdaSynthetic, 'post-compaction-grounding');
  assert.equal(findLastRealUserTurn(once), 3);
  const twice = applyPostCompactionGrounding(once, '<env>cwd2</env>');
  assert.equal(twice.filter((m) => m._memdaSynthetic === 'post-compaction-grounding').length, 1);
  assert.match(twice.find((m) => m._memdaSynthetic === 'post-compaction-grounding').content, /cwd2/);
});
