'use strict';

// "Do not compact before a call that cannot succeed" — a caller-supplied
// occupancy figure (a persisted usage snapshot fed through
// opts.resumeContextTokens, see coding-run-controller.js:398) must never
// alone trigger compaction of a history our own `_estimateMessages` says is
// comfortably small. A stale/inflated persisted occupancy seed once compacted
// an already-under-budget history before the provider was ever contacted,
// growing the token count rather than shrinking it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { maybeCompactCodingContext } = require('../coding-orchestrator');
const { CompactionService } = require('../coding/compaction-service');

function summaryProvider(text) {
  return {
    async chat() {
      return { content: text };
    },
  };
}

test('a stale persisted-snapshot occupancy figure alone cannot compact a small history', async () => {
  const svc = new CompactionService({
    provider: summaryProvider('should never be called'),
    model: 'test',
    contextWindow: 200000,
    threshold: 0.75, // compacted budget 150,000; sanity floor 75,000
  });
  const messages = [
    { role: 'user', content: 'implement the login flow' },
    { role: 'assistant', content: 'done — implemented and tested' },
    { role: 'user', content: 'what are these tabs?' }, // ~43-token-scale history
  ];
  const before = JSON.parse(JSON.stringify(messages));

  const result = await maybeCompactCodingContext({
    messages,
    compactionService: svc,
    systemPrompt: 'sys',
    actualInputTokens: null,
    opts: { resumeContextTokens: 176000 }, // stale/inflated caller-supplied figure
  });

  assert.equal(result, null, 'a small, comfortably-under-budget history must not compact');
  assert.deepEqual(messages, before, 'the history must be left untouched — no token growth');
});

test('a persisted-snapshot seed still trusts genuinely large occupancy and compacts normally', async () => {
  const svc = new CompactionService({
    provider: summaryProvider('<compaction-summary>short</compaction-summary>'),
    model: 'test',
    contextWindow: 200000,
    threshold: 0.75, // compacted budget 150,000; sanity floor 75,000
  });
  // Text estimate alone (~80k tokens) sits above the sanity floor (75k) but
  // below the compaction budget (150k) — isolates "the seed adds enough to
  // legitimately cross the budget" from "the seed alone drove a tiny history
  // over the line".
  const messages = [
    { role: 'user', content: 'start the task' },
    { role: 'assistant', content: 'x'.repeat(320000) },
    { role: 'user', content: 'show me the file' },
  ];

  const result = await maybeCompactCodingContext({
    messages,
    compactionService: svc,
    systemPrompt: 'sys',
    actualInputTokens: null,
    opts: {
      resumeContextTokens: 176000,
      // This direct helper test has no durable transcript. Production callers
      // use the checkpoint transaction; the fixture must opt into the explicit
      // in-memory mode rather than silently pretending persistence exists.
      compactionDurability: 'ephemeral',
    }, // genuinely-trusted, over-budget occupancy
  });

  assert.ok(result?.compacted, 'a genuinely large persisted occupancy figure must still trigger compaction, unchanged');
});

test('under the enforced shrink guard, a result that GROWS an already-under-budget input is never accepted', async () => {
  // A pathological/misbehaving summarizer that returns far more text than it
  // was given — a summary grows an already-under-budget input. It must be a
  // well-formed structured summary (or the service discards it as a bad
  // response and falls back to a short summary, defeating the point of this
  // test) — just with one section bloated to blow the token budget.
  //
  // This is the guarded path `maybeCompactCodingContext` always uses
  // (`enforceShrinkGuard: true`, coding-orchestrator.js:~1488): when the
  // guard applies, growth is already arithmetically impossible to accept —
  // saving `requiredSavings` (15% of the context window) from a history
  // that started well under that many tokens can never happen — so any
  // growth attempt escalates through the full ladder and terminates in the
  // insufficient-shrink abort below, unmodified. This test locks that in.
  //
  // Callers that explicitly opt out of the guard (enforceShrinkGuard:false —
  // e.g. chat's manual `/compact`, tailMode:'continue') are NOT covered by
  // this invariant and must not be: real/legitimate
  // compaction paths must not be weakened to fix the empty-history case.
  const bloatedSummary = [
    '<compaction-summary>',
    '  <session-intent>Continue the active coding task.</session-intent>',
    `  <action-sequence>${'S'.repeat(500000)}</action-sequence>`,
    '  <artifact-trail>No artifacts were lost.</artifact-trail>',
    '  <breadcrumbs>Use the verbatim tail.</breadcrumbs>',
    '  <open-questions>Continue the current plan.</open-questions>',
    '</compaction-summary>',
  ].join('\n');
  const svc = new CompactionService({
    provider: summaryProvider(bloatedSummary),
    model: 'test',
    contextWindow: 200000,
    threshold: 0.75,
  });
  const messages = [];
  for (let i = 0; i < 6; i += 1) {
    messages.push({ role: 'user', content: `question ${i} ${'y'.repeat(5000)}` });
    messages.push({ role: 'assistant', content: `answer ${i} ${'y'.repeat(5000)}` });
  }
  const tokensBefore = svc._estimateMessages(messages);
  assert.ok(tokensBefore < svc.contextWindow * svc.threshold, 'fixture must start under budget');

  const result = await svc.compact(messages, { reason: 'token_pressure', enforceShrinkGuard: true });

  assert.equal(result.compacted, false, 'growth from an under-budget input must never be accepted under the guard');
  assert.equal(result.code, 'MEMDA_COMPACTION_INSUFFICIENT_SHRINK');
  assert.deepEqual(result.messages, messages, 'the original history is returned unmodified');
});
