'use strict';

// A zero-tool-call turn that replays a prior run's
// conclusions as freshly verified must NOT be indistinguishable from a
// genuine read-only answer. Today `deriveCodingOutcome` (coding-run-
// controller.js:203-228) falls through unconditionally to
// `read_only_answer` / `answer_delivered` for ANY non-empty output string,
// whether or not a single tool call backs it.
//
// This file is RED by design until a later change inserts the
// zero-work branch ahead of the fall-through. Do NOT "fix" the assertion
// to make it pass — that defeats the point of this fixture.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { deriveCodingOutcome } = require('../coding/coding-run-controller.js');

const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'ask-completion-red-sample.json');
const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

// ─── (MUST FAIL TODAY) ─────────────────────────────────────────────────
// Run 3: zero tool calls, a single final turn, a confident final-answer
// claim replaying runs 1-2's conclusions. deriveCodingOutcome reads only
// `result.log[].toolCalls`, `result.changedFiles`, `result.success`,
// `result.exitCode`, and `result.output`/`result.reply` (coding-run-
// controller.js:203-228) — build a `result` shaped exactly like that.
test('(RED): a zero-tool replay of a prior run\'s claim must NOT be classified as a fresh read_only_answer', () => {
  const run3 = fixture.run3;
  assert.equal(run3.toolCallCount, 0, 'sanity: fixture run3 must be zero-tool');

  const result = {
    output: run3.finalAnswerClaim,
    success: true,
    exitCode: 0,
    changedFiles: [],
    log: [
      { toolCalls: [], toolResults: [], content: run3.finalAnswerClaim },
    ],
  };

  const outcome = deriveCodingOutcome(result, { prompt: fixture.prompt });

  // Today (unfixed): outcome.status === 'read_only_answer', outcome.reason
  // === 'answer_delivered' — the same verdict a turn that actually did the
  // work would get. This assertion is the zero-work replay rule: a
  // zero-work replay must be distinguishable as 'answered_from_context' /
  // 'no_new_evidence', not silently merged into the honest read-only path.
  assert.equal(
    outcome.status,
    'answered_from_context',
    `expected status "answered_from_context" for a zero-tool replay, got "${outcome.status}" `
    + `(reason: "${outcome.reason}") — deriveCodingOutcome does not yet distinguish a zero-work `
    + 'replay from a genuine read-only answer (coding-run-controller.js:203-228)'
  );
  assert.equal(
    outcome.reason,
    'no_new_evidence',
    `expected reason "no_new_evidence" for a zero-tool replay, got "${outcome.reason}" `
    + `(status: "${outcome.status}")`
  );
});

// ─── (must pass today and after — no-regression guard) ─────────────────
test('turns that actually did work are unaffected — changed files still complete_with_changes, a modest read-only answer with tool calls still read_only_answer', () => {
  // A turn that changed files must remain completed_with_changes regardless
  // of the zero-work branch.
  const changedResult = {
    output: 'Updated the retry handler.',
    success: true,
    exitCode: 0,
    changedFiles: ['lib/retry.js'],
    log: [
      {
        toolCalls: [{ name: 'edit_file', input: { path: 'lib/retry.js' } }],
        toolResults: [{ ok: true }],
        content: '',
      },
      { toolCalls: [], toolResults: [], content: 'Updated the retry handler.' },
    ],
  };
  const changedOutcome = deriveCodingOutcome(changedResult, { prompt: 'fix the retry handler' });
  assert.equal(changedOutcome.status, 'completed_with_changes');
  assert.equal(changedOutcome.reason, 'changed_unverified');

  // A read-only answer backed by at least one real tool call (genuine
  // investigation, modest claim) must still land as read_only_answer —
  // the zero-work branch must not over-fire on turns that did real work
  // but made no file changes.
  const readOnlyResult = {
    output: 'The retry handler retries 3 times with exponential backoff.',
    success: true,
    exitCode: 0,
    changedFiles: [],
    log: [
      {
        toolCalls: [{ name: 'read_file', input: { path: 'lib/retry.js' } }],
        toolResults: [{ ok: true }],
        content: '',
      },
      {
        toolCalls: [],
        toolResults: [],
        content: 'The retry handler retries 3 times with exponential backoff.',
      },
    ],
  };
  const readOnlyOutcome = deriveCodingOutcome(readOnlyResult, { prompt: 'how does the retry handler work?' });
  assert.equal(readOnlyOutcome.status, 'read_only_answer');
  assert.equal(readOnlyOutcome.reason, 'answer_delivered');
});

// ─── (must pass today and after) ────────────────────────────────────────
// A zero-tool turn whose output makes NO completed-work assertion — a plain
// clarifying question — must never be penalized as a "replay". The zero-work
// branch is about false completion claims, not about tool-call count alone.
test('a zero-tool clarifying question is still read_only_answer — conversational replies are not penalized', () => {
  const result = {
    output: 'Which file did you want me to look at?',
    success: true,
    exitCode: 0,
    changedFiles: [],
    log: [
      { toolCalls: [], toolResults: [], content: 'Which file did you want me to look at?' },
    ],
  };

  const outcome = deriveCodingOutcome(result, { prompt: fixture.prompt });
  assert.equal(outcome.status, 'read_only_answer');
  assert.equal(outcome.reason, 'answer_delivered');
});
